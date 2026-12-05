/**
 * File: server/modules/billing/credit/credit-ledger.server.ts
 * Purpose: 额度明细的只读查询服务 —— 为 /api/billing/ledger 提供「获得额度」与「消耗额度」两类视图。
 *
 * ### 两个视图及口径
 * - 获得额度：credit_ledger 中 GRANT 逐笔；「当前剩余」取所属额度桶的 remainingAmount，
 *   表示这笔发放现在还剩多少（含被冻结、被消耗、被过期作废影响后的结果）。
 * - 消耗额度：按生成任务批次聚合；消耗量取该批次预留单的 consumedAmount，
 *   它是该批次全部 CONSUME 之和，与逐笔写账在同一事务内维护。
 *
 * ### 为什么消耗要按批次而非逐笔
 * 生成任务每生成一条候选就写一条 CONSUME（delta -1），逐笔展示会把一次 50 条的任务
 * 拆成 50 行，商家无法与「一次任务」对上账；RESERVE 只是预占、RELEASE 只是退回，
 * 都不构成真实消耗；EXPIRE 是到期作废，不归属任何任务批次，故不出现在消耗列表。
 *
 * ### 批次的事实来源
 * 消耗只发生在生成任务上，而生成批次存在 generation_batch（job_batch 只承载写回 / 扫描），
 * 预留单的 batch_id 指向 generation_batch.id，两者之间没有外键关系，
 * 因此分页以「已消费的预留单」为准，批次状态与任务计数再按 batch_id 二次查询补齐。
 *
 * ### 提供能力
 * - listCreditGrants(shopId, options)             → 获得额度分页
 * - listCreditConsumptionBatches(shopId, options) → 消耗额度（按批次）分页
 * - toSourceView / toGrantView / toConsumptionBatchView → 纯函数，便于单测
 */

import type {
  CreditBucket,
  CreditLedger,
  GenerationBatch,
  GenerationBatchStatus,
  PrismaClient,
} from '@prisma/client';

import { createLogger } from '../../../utils/logger.js';
import type { CreditBucketType } from '../billing.types.js';

// ---------------------------------------------------------------------------
// Logger
// ---------------------------------------------------------------------------

const log = createLogger({ module: 'credit-ledger' });

// ---------------------------------------------------------------------------
// 常量：文案映射
// ---------------------------------------------------------------------------

/** 额度桶类型 → 展示名称 */
const BUCKET_TYPE_LABELS: Readonly<Record<CreditBucketType, string>> = {
  FREE_MONTHLY_INCLUDED: '免费月配额',
  MONTHLY_INCLUDED: '套餐月度配额',
  ANNUAL_INCLUDED: '套餐年度配额',
  WELCOME: '欢迎额度',
  /** 历史遗留：超额包已下线，仅在存量桶上可能出现，保留映射避免展示为未知类型 */
  OVERAGE_PACK: '超额包',
};

/** 生成任务批次类型展示名（当前只有生成任务会消耗额度） */
const CONSUMPTION_TASK_LABEL = '生成任务';

/** 生成批次状态 → 展示名称 */
const BATCH_STATUS_LABELS: Readonly<Record<GenerationBatchStatus, string>> = {
  IN_PROGRESS: '进行中',
  COMPLETED: '已完成',
  FAILED: '失败',
};

/** 批次记录缺失时的状态文案（预留单已消费，但批次行不可见） */
const BATCH_STATUS_UNKNOWN_LABEL = '已结算';

/** 单页最大条数 */
const MAX_PAGE_SIZE = 50;

/** 默认单页条数 */
const DEFAULT_PAGE_SIZE = 20;

// ---------------------------------------------------------------------------
// 类型定义
// ---------------------------------------------------------------------------

/** 单个额度桶的来源视图 */
export interface CreditSourceView {
  /** 桶 ID */
  bucketId: string;
  /** 桶类型 */
  bucketType: CreditBucketType;
  /** 桶类型展示名 */
  bucketLabel: string;
  /** 来源展示名（安装赠送 / 首次付费赠送 / 每月自动发放 …） */
  sourceLabel: string;
  /** 周期标识 */
  cycleKey: string | null;
  /** 桶状态（ACTIVE / EXPIRED …） */
  status: string;
  /** 发放总量 */
  granted: number;
  /** 已消耗总量 */
  consumed: number;
  /** 剩余可用（已到期或已作废时为 0） */
  remaining: number;
  /** 过期时间（ISO），null 表示不过期 */
  expiresAt: string | null;
  /** 是否已到期（按时间判断，与 status 解耦） */
  expired: boolean;
  /** 是否已作废（计划切换等原因，status 为 EXPIRED / CANCELED） */
  voided: boolean;
  /** 是否永不过期（过期时间为空） */
  neverExpires: boolean;
}

/** 获得额度明细的一行（即一笔发放） */
export interface CreditGrantView {
  /** 流水 ID */
  id: string;
  /** 发放时间（ISO） */
  eventAt: string;
  /** 本次发放额度（正数） */
  amount: number;
  /** 所属额度桶 ID */
  bucketId: string;
  /** 所属桶类型 */
  bucketType: CreditBucketType;
  /**
   * 所属桶的周期标识（如 `WELCOME:INSTALL`）。
   *
   * 下发给前端以支持前端按语言渲染来源文案：来源规则是展示逻辑，
   * 加多语言后 `sourceLabel` 只作为中文兜底，不能是唯一事实来源。
   */
  cycleKey: string | null;
  /** 所属桶类型展示名 */
  bucketLabel: string;
  /** 额度来源展示名（中文兜底） */
  sourceLabel: string;
  /** 该来源当前剩余额度（已到期或已作废时为 0） */
  remaining: number;
  /** 过期时间（ISO），null 表示不过期 */
  expiresAt: string | null;
  /** 是否已到期 */
  expired: boolean;
  /** 是否已作废 */
  voided: boolean;
  /** 是否永不过期 */
  neverExpires: boolean;
}

/** 消耗额度明细的一行（即一个任务批次） */
export interface CreditConsumptionBatchView {
  /** 任务批次 ID */
  batchId: string;
  /** 消耗时间（ISO，取批次创建时间） */
  eventAt: string;
  /** 任务类型展示名 */
  typeLabel: string;
  /** 批次状态，批次记录缺失时为 null */
  status: GenerationBatchStatus | null;
  /** 批次状态展示名 */
  statusLabel: string;
  /** 该批次消耗额度（正数） */
  consumed: number;
  /** 任务项总数 */
  total: number;
  /** 成功数 */
  success: number;
  /** 失败数 */
  failed: number;
  /** 跳过数 */
  skipped: number;
}

/** 获得额度分页结果 */
export interface CreditGrantPage {
  grants: CreditGrantView[];
  /** 下一页游标，null 表示没有更多 */
  nextCursor: string | null;
}

/** 消耗额度分页结果 */
export interface CreditConsumptionBatchPage {
  batches: CreditConsumptionBatchView[];
  /** 下一页游标，null 表示没有更多 */
  nextCursor: string | null;
}

/** 分页入参 */
export interface ListCreditLedgerOptions {
  /** 单页条数（默认 20，上限 50） */
  limit?: number;
  /** 游标（上一页返回的 nextCursor） */
  cursor?: string | null;
}

/** 来源查询所需的桶字段 */
type SourceBucketRow = Pick<
  CreditBucket,
  | 'id'
  | 'bucketType'
  | 'status'
  | 'cycleKey'
  | 'grantedAmount'
  | 'remainingAmount'
  | 'consumedAmount'
  | 'expiresAt'
>;

/** 发放流水行 + 所属桶信息 */
type GrantRow = Pick<CreditLedger, 'id' | 'eventAt' | 'deltaAmount'> & {
  bucket: SourceBucketRow;
};

/** 任务批次行 + 预留单消耗量 */
type ConsumptionBatchRow = {
  /** 批次 ID（取预留单的 batch_id） */
  batchId: string;
  /** 消耗时间 */
  eventAt: Date;
  /** 预留单请求量（批次记录缺失时作为任务总数兜底） */
  requestedAmount: number;
  /** 消耗额度（正数） */
  consumed: number;
  /** 生成批次记录（可能存在性缺失） */
  batch: Pick<
    GenerationBatch,
    'status' | 'totalCount' | 'completedCount' | 'failedCount' | 'skippedCount'
  > | null;
};

/** 桶字段的 Prisma select（来源汇总与发放流水共用） */
const SOURCE_BUCKET_SELECT = {
  id: true,
  bucketType: true,
  status: true,
  cycleKey: true,
  grantedAmount: true,
  remainingAmount: true,
  consumedAmount: true,
  expiresAt: true,
} as const;

// ---------------------------------------------------------------------------
// 纯函数：语义解释
// ---------------------------------------------------------------------------

/**
 * 解析额度桶的来源文案。
 *
 * ### 为什么只看桶而不看流水 metadata.source
 * 流水的 metadata.source 记录的是「这一次发放由哪个流程触发」，而非额度的真实来源：
 * 安装流程会同时发欢迎额度和当期免费月配额，两条流水的 source 都是 install；
 * 续发 / 补发也会沿用旧 source。若据此展示，免费月配额会被误标成「安装赠送」，
 * 让商家以为安装赠送发了多次。
 *
 * 桶的「类型 + 周期」才是额度来源的唯一事实：欢迎额度按 cycleKey 区分安装 / 首次付费，
 * 其余按桶类型归类（免费月配额 = 每月自动发放，套餐配额 = 订阅）。
 */
export function resolveBucketSourceLabel(
  bucketType: CreditBucketType,
  cycleKey: string | null,
): string {
  if (bucketType === 'WELCOME') {
    if (cycleKey === 'WELCOME:INSTALL') return '安装赠送';
    if (cycleKey === 'WELCOME:FIRST_PAID') return '首次付费赠送';
    return '欢迎赠送';
  }
  /** 历史遗留：超额包已下线，存量桶仍按购买来源展示 */
  if (bucketType === 'OVERAGE_PACK') return '超额包购买';
  if (bucketType === 'FREE_MONTHLY_INCLUDED') return '每月自动发放';
  return '订阅套餐';
}

/**
 * 额度桶 → 来源视图。
 *
 * ### 「剩余」的口径
 * 返回的是**当前可用**的剩余，与 credit-balance.getSpendableBuckets 对齐：
 * - 时间已过 expiresAt（作废扫描只写 EXPIRE 流水、不改 remainingAmount，桶里仍留着旧值）；
 * - 或桶已置为 EXPIRED / CANCELED（计划切换作废）；
 * 两种情况都视为 0 —— 否则明细会显示「已过期，当前剩余 41」这种自相矛盾的数字。
 *
 * @param bucket 桶记录（仅需展示字段）
 * @param now    判定是否到期的当前时间
 */
export function toSourceView(bucket: SourceBucketRow, now: Date): CreditSourceView {
  const bucketType = bucket.bucketType as CreditBucketType;
  const expiresAt = bucket.expiresAt;
  const expired = expiresAt ? expiresAt.getTime() <= now.getTime() : false;
  const voided = bucket.status === 'EXPIRED' || bucket.status === 'CANCELED';

  return {
    bucketId: bucket.id,
    bucketType,
    bucketLabel: BUCKET_TYPE_LABELS[bucketType],
    sourceLabel: resolveBucketSourceLabel(bucketType, bucket.cycleKey),
    cycleKey: bucket.cycleKey,
    status: bucket.status,
    granted: bucket.grantedAmount,
    consumed: bucket.consumedAmount,
    remaining: expired || voided ? 0 : bucket.remainingAmount,
    expiresAt: expiresAt ? expiresAt.toISOString() : null,
    expired,
    voided,
    neverExpires: expiresAt === null,
  };
}

/**
 * 发放流水 → 获得额度视图。
 *
 * 「当前剩余」取所属桶的剩余，而不是流水的 balance_after：同一桶后续被消耗、
 * 被冻结、被过期作废，商家看到的都应该是这笔发放「现在还剩下多少」；
 * 已到期 / 已作废的桶剩余按 0 展示，避免出现「已过期但还剩 41」的矛盾。
 *
 * @param row 发放流水（含所属桶展示字段）
 * @param now 判定是否到期的当前时间
 */
export function toGrantView(row: GrantRow, now: Date): CreditGrantView {
  const source = toSourceView(row.bucket, now);

  return {
    id: row.id,
    eventAt: row.eventAt.toISOString(),
    amount: Math.abs(row.deltaAmount),
    bucketId: source.bucketId,
    bucketType: source.bucketType,
    cycleKey: row.bucket.cycleKey,
    bucketLabel: source.bucketLabel,
    sourceLabel: resolveBucketSourceLabel(source.bucketType, row.bucket.cycleKey),
    remaining: source.remaining,
    expiresAt: source.expiresAt,
    expired: source.expired,
    voided: source.voided,
    neverExpires: source.neverExpires,
  };
}

/**
 * 任务批次 → 消耗额度视图。
 *
 * 消耗量取预留单 consumedAmount；批次记录可能在极端情况下不可见
 * （历史数据 / 批次被清理），此时任务计数退化为预留单请求量，状态显示「已结算」。
 */
export function toConsumptionBatchView(row: ConsumptionBatchRow): CreditConsumptionBatchView {
  const batch = row.batch;

  return {
    batchId: row.batchId,
    eventAt: row.eventAt.toISOString(),
    typeLabel: CONSUMPTION_TASK_LABEL,
    status: batch?.status ?? null,
    statusLabel: batch ? BATCH_STATUS_LABELS[batch.status] : BATCH_STATUS_UNKNOWN_LABEL,
    consumed: row.consumed,
    total: batch?.totalCount ?? row.requestedAmount,
    success: batch?.completedCount ?? 0,
    failed: batch?.failedCount ?? 0,
    skipped: batch?.skippedCount ?? 0,
  };
}

// ---------------------------------------------------------------------------
// 查询实现
// ---------------------------------------------------------------------------

/** 把 limit 收敛到合法区间 */
function normalizeLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isInteger(limit) || limit <= 0) {
    return DEFAULT_PAGE_SIZE;
  }
  return Math.min(limit, MAX_PAGE_SIZE);
}

/** 读取游标（空白视作首页） */
function normalizeCursor(cursor: string | null | undefined): string | null {
  return cursor?.trim() ? cursor.trim() : null;
}

/**
 * 查询店铺的「获得额度」明细（GRANT 逐笔，按时间倒序）。
 *
 * @param shopId  店铺 ID
 * @param options 分页参数
 * @param client  可选 PrismaClient（默认全局单例；测试可注入）
 */
export async function listCreditGrants(
  shopId: string,
  options: ListCreditLedgerOptions = {},
  client?: PrismaClient,
): Promise<CreditGrantPage> {
  if (!shopId) {
    throw new Error('[credit-ledger] shopId 不能为空');
  }

  const db = client ?? (await import('../../../db/prisma.server.js')).default;
  const limit = normalizeLimit(options.limit);
  const cursor = normalizeCursor(options.cursor);
  const now = new Date();

  const rows = await db.creditLedger.findMany({
    where: { shopId, type: 'GRANT' },
    // 多取一条用于判断是否还有下一页
    take: limit + 1,
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    orderBy: [{ eventAt: 'desc' }, { id: 'desc' }],
    select: {
      id: true,
      eventAt: true,
      deltaAmount: true,
      bucket: { select: SOURCE_BUCKET_SELECT },
    },
  });

  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const grants = pageRows.map((row) => toGrantView(row, now));
  const nextCursor = hasMore ? (pageRows[pageRows.length - 1]?.id ?? null) : null;

  log.debug({ shopId, grantCount: grants.length, hasMore }, '获得额度查询完成');

  return { grants, nextCursor };
}

/**
 * 查询店铺的「消耗额度」明细（按生成任务批次聚合，按批次时间倒序）。
 *
 * 以「已消费的预留单」为分页基准：预留单与生成批次一一对应（shopId + batchId 唯一），
 * 未产生消耗的批次（全部跳过 / 全部退回）不构成消耗，不应出现在列表里。
 *
 * @param shopId  店铺 ID
 * @param options 分页参数
 * @param client  可选 PrismaClient（默认全局单例；测试可注入）
 */
export async function listCreditConsumptionBatches(
  shopId: string,
  options: ListCreditLedgerOptions = {},
  client?: PrismaClient,
): Promise<CreditConsumptionBatchPage> {
  if (!shopId) {
    throw new Error('[credit-ledger] shopId 不能为空');
  }

  const db = client ?? (await import('../../../db/prisma.server.js')).default;
  const limit = normalizeLimit(options.limit);
  const cursor = normalizeCursor(options.cursor);

  const rows = await db.creditReservation.findMany({
    where: { shopId, consumedAmount: { gt: 0 }, batchId: { not: null } },
    // 多取一条用于判断是否还有下一页
    take: limit + 1,
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: {
      id: true,
      batchId: true,
      requestedAmount: true,
      consumedAmount: true,
      createdAt: true,
    },
  });

  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;

  // 批次 ID 去重后二次查询生成批次的状态与任务计数
  const batchIds = pageRows
    .map((row) => row.batchId)
    .filter((batchId): batchId is string => batchId !== null);

  const batchRows = batchIds.length
    ? await db.generationBatch.findMany({
        where: { shopId, id: { in: batchIds } },
        select: {
          id: true,
          status: true,
          totalCount: true,
          completedCount: true,
          failedCount: true,
          skippedCount: true,
        },
      })
    : [];

  const batchById = new Map(batchRows.map((batch) => [batch.id, batch]));

  const batches = pageRows
    .filter((row): row is typeof row & { batchId: string } => row.batchId !== null)
    .map((row) =>
      toConsumptionBatchView({
        batchId: row.batchId,
        eventAt: row.createdAt,
        requestedAmount: row.requestedAmount,
        consumed: row.consumedAmount,
        batch: batchById.get(row.batchId) ?? null,
      }),
    );

  const nextCursor = hasMore ? (pageRows[pageRows.length - 1]?.id ?? null) : null;

  log.debug({ shopId, batchCount: batches.length, hasMore }, '消耗额度查询完成');

  return { batches, nextCursor };
}
