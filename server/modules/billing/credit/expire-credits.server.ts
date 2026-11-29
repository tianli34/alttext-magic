/**
 * File: server/modules/billing/credit/expire-credits.server.ts
 * Purpose: 额度桶到期作废扫描 —— 把已过 expiresAt 且仍有剩余的桶置为 EXPIRED，
 *          并写入 EXPIRE 流水，让「过期」在额度明细里可见、可对账。
 *
 * ### 背景
 * 此前过期是「静默」的：查询按 expiresAt > now 过滤，桶的 status 永远是 ACTIVE，
 * EXPIRE 流水一条都不会产生，商家在明细里看不到「额度被作废」这一步。
 *
 * ### 设计要点
 * - 只处理 expiresAt 非空且已到期的桶：WELCOME 的 expires_at 恒为 NULL，天然不参与。
 * - 先写 EXPIRE 流水、再翻状态：流水是持久凭据，若状态更新失败，下次扫描会因
 *   P2002 跳过已存在的流水并重试状态迁移，不会丢记录也不会重复记账。
 * - 不修改 remainingAmount：保留「过期那一刻还剩多少」的原始值，
 *   作废数量记录在 EXPIRE 流水的 deltaAmount 中（负数）。
 * - 幂等：EXPIRE 流水 idempotencyKey = `${shopId}:${bucketId}:EXPIRE` 全局唯一。
 */

import { Prisma, type CreditBucket, type PrismaClient } from '@prisma/client';

import { createLogger } from '../../../utils/logger.js';

// ---------------------------------------------------------------------------
// Logger
// ---------------------------------------------------------------------------

const log = createLogger({ module: 'expire-credits' });

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------

/** Prisma 唯一约束冲突错误码 */
const PRISMA_UNIQUE_CONSTRAINT_VIOLATION = 'P2002';

/** 单轮扫描最多处理的桶数，避免一次拉爆内存 */
const BATCH_LIMIT = 500;

/** 允许被置为过期的状态（PENDING / CANCELED / EXPIRED 不再处理） */
const CLAIMABLE_STATUSES = ['ACTIVE', 'EXHAUSTED'] as const;

// ---------------------------------------------------------------------------
// 类型
// ---------------------------------------------------------------------------

/** 过期扫描结果 */
export interface ExpireDueBucketsResult {
  /** 命中「已到期且有剩余」的桶数 */
  scanned: number;
  /** 本次完成状态迁移的桶数 */
  expiredBuckets: number;
  /** 本次作废的额度总量 */
  expiredCredits: number;
  /** 已由其他调用处理（状态已被翻转或流水已存在）的桶数 */
  alreadyHandled: number;
  /** 失败明细（不影响其他桶） */
  failures: Array<{ bucketId: string; error: string }>;
}

/** 扫描所需的桶字段 */
type ExpiringBucketRow = Pick<
  CreditBucket,
  'id' | 'shopId' | 'bucketType' | 'cycleKey' | 'remainingAmount' | 'expiresAt'
>;

// ---------------------------------------------------------------------------
// 内部辅助
// ---------------------------------------------------------------------------

/** 判断是否为唯一约束冲突（流水已存在） */
function isUniqueViolation(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === PRISMA_UNIQUE_CONSTRAINT_VIOLATION
  );
}

/**
 * 为单个到期桶写 EXPIRE 流水。
 *
 * @returns true 表示本次新建了流水；false 表示流水已存在（幂等命中）
 */
async function writeExpireLedger(
  db: PrismaClient,
  bucket: ExpiringBucketRow,
  now: Date,
): Promise<boolean> {
  const expiredAt = bucket.expiresAt;

  try {
    await db.creditLedger.create({
      data: {
        shopId: bucket.shopId,
        bucketId: bucket.id,
        type: 'EXPIRE',
        deltaAmount: -bucket.remainingAmount,
        // 过期后该桶可用余额归零；桶自身 remainingAmount 保留原值用于对账
        balanceAfter: 0,
        reason: bucket.cycleKey ? `额度过期作废（${bucket.cycleKey}）` : '额度过期作废',
        metadata: {
          bucketType: bucket.bucketType,
          cycleKey: bucket.cycleKey,
          expiredAmount: bucket.remainingAmount,
          expiresAt: expiredAt ? expiredAt.toISOString() : null,
        } as Prisma.InputJsonObject,
        idempotencyKey: `${bucket.shopId}:${bucket.id}:EXPIRE`,
        eventAt: now,
      },
    });
    return true;
  } catch (error: unknown) {
    if (isUniqueViolation(error)) {
      return false;
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// 核心实现
// ---------------------------------------------------------------------------

/**
 * 扫描并作废所有已到期的额度桶。
 *
 * ### 处理流程
 * 1. 查出 `expiresAt <= now` 且 `remainingAmount > 0`、状态为 ACTIVE/EXHAUSTED 的桶
 * 2. 逐桶写 EXPIRE 流水（幂等）
 * 3. 条件更新 status → EXPIRED（守卫：仍是 ACTIVE/EXHAUSTED）
 * 4. 单桶失败只记录，不中断整轮扫描
 *
 * @param shopId 可选店铺 ID；不传则扫描全部店铺
 * @param client 可选 PrismaClient（默认全局单例；测试可注入）
 * @param now    可选的当前时间（默认 new Date()，测试可固定）
 */
export async function expireDueBuckets(
  shopId?: string,
  client?: PrismaClient,
  now: Date = new Date(),
): Promise<ExpireDueBucketsResult> {
  const db = client ?? (await import('../../../db/prisma.server.js')).default;

  const result: ExpireDueBucketsResult = {
    scanned: 0,
    expiredBuckets: 0,
    expiredCredits: 0,
    alreadyHandled: 0,
    failures: [],
  };

  // ---- 1. 查出已到期且仍有剩余的桶 ----
  const rows: ExpiringBucketRow[] = await db.creditBucket.findMany({
    where: {
      ...(shopId ? { shopId } : {}),
      status: { in: [...CLAIMABLE_STATUSES] },
      expiresAt: { lte: now },
      remainingAmount: { gt: 0 },
    },
    orderBy: { expiresAt: 'asc' },
    take: BATCH_LIMIT,
    select: {
      id: true,
      shopId: true,
      bucketType: true,
      cycleKey: true,
      remainingAmount: true,
      expiresAt: true,
    },
  });

  result.scanned = rows.length;

  if (rows.length === 0) {
    log.debug({ shopId }, '无到期待作废额度桶');
    return result;
  }

  // ---- 2. 逐桶作废 ----
  for (const bucket of rows) {
    try {
      const ledgerCreated = await writeExpireLedger(db, bucket, now);

      const { count } = await db.creditBucket.updateMany({
        where: {
          id: bucket.id,
          status: { in: [...CLAIMABLE_STATUSES] },
        },
        data: { status: 'EXPIRED' },
      });

      if (count === 0) {
        // 状态已被其他调用翻转（流水也已存在），不重复计数
        result.alreadyHandled++;
        continue;
      }

      if (ledgerCreated) {
        result.expiredBuckets++;
        result.expiredCredits += bucket.remainingAmount;
      } else {
        // 流水已存在但状态刚补翻：说明上一轮流水已写成功、状态更新失败
        result.expiredBuckets++;
      }

      log.info(
        {
          shopId: bucket.shopId,
          bucketId: bucket.id,
          bucketType: bucket.bucketType,
          expiredAmount: bucket.remainingAmount,
          expiresAt: bucket.expiresAt,
        },
        '额度桶过期作废完成',
      );
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      result.failures.push({ bucketId: bucket.id, error: message });
      log.error({ shopId: bucket.shopId, bucketId: bucket.id, err: error }, '额度桶过期作废失败');
    }
  }

  log.info(
    {
      shopId,
      scanned: result.scanned,
      expiredBuckets: result.expiredBuckets,
      expiredCredits: result.expiredCredits,
      alreadyHandled: result.alreadyHandled,
      failed: result.failures.length,
    },
    '额度过期扫描完成',
  );

  return result;
}
