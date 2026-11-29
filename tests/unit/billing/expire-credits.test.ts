/**
 * File: tests/unit/billing/expire-credits.test.ts
 * Purpose: 到期额度作废扫描的单元测试。
 *          重点校验：只命中已到期且有剩余的桶、EXPIRE 流水口径（-remaining / balanceAfter 0）、
 *          幂等（P2002 不抛错、重复扫描不重复计数）、单桶失败不影响整轮。
 */
import { Prisma, type PrismaClient } from '@prisma/client';
import { describe, expect, it } from 'vitest';

import { expireDueBuckets } from '../../../server/modules/billing/credit/expire-credits.server';

/** 固定的扫描时刻 */
const NOW = new Date('2026-11-29T08:00:00.000Z');

/** 到期桶行（仅测试所需字段） */
interface FakeRow {
  id: string;
  shopId: string;
  bucketType: string;
  cycleKey: string | null;
  remainingAmount: number;
  expiresAt: Date | null;
}

/** 扫描时使用的查询条件（断言用） */
interface CapturedWhere {
  status: { in: string[] };
  expiresAt: { lte: Date };
  remainingAmount: { gt: number };
  shopId?: string;
}

/** 构造一个只实现扫描所需方法的 Prisma 替身 */
function createFakeDb(options: {
  rows: FakeRow[];
  updateCount?: number;
  ledgerError?: unknown;
}): {
  db: PrismaClient;
  captured: { where?: CapturedWhere; created: Array<Record<string, unknown>> };
} {
  const captured: { where?: CapturedWhere; created: Array<Record<string, unknown>> } = {
    created: [],
  };

  const db = {
    creditBucket: {
      findMany: async (args: { where: CapturedWhere }) => {
        captured.where = args.where;
        return options.rows;
      },
      updateMany: async () => ({ count: options.updateCount ?? 1 }),
    },
    creditLedger: {
      create: async (args: { data: Record<string, unknown> }) => {
        if (options.ledgerError) throw options.ledgerError;
        captured.created.push(args.data);
        return args.data;
      },
    },
  } as unknown as PrismaClient;

  return { db, captured };
}

/** 已经过期但状态仍为 ACTIVE 的套餐月度配额桶 */
const EXPIRED_BUCKET: FakeRow = {
  id: 'bucket-1',
  shopId: 'shop-1',
  bucketType: 'MONTHLY_INCLUDED',
  cycleKey: 'STARTER:MONTHLY:2026-10',
  remainingAmount: 41,
  expiresAt: new Date('2026-11-01T00:00:00.000Z'),
};

describe('额度过期扫描', () => {
  it('只查询已到期、仍有剩余的 ACTIVE/EXHAUSTED 桶', async () => {
    const { db, captured } = createFakeDb({ rows: [] });

    await expireDueBuckets(undefined, db, NOW);

    expect(captured.where?.status.in).toEqual(['ACTIVE', 'EXHAUSTED']);
    expect(captured.where?.expiresAt.lte).toEqual(NOW);
    expect(captured.where?.remainingAmount.gt).toBe(0);
    // expiresAt: { lte } 天然排除 null，因此欢迎额度（expires_at 为空）不会被扫描
    expect(captured.where).not.toHaveProperty('shopId');
  });

  it('传 shopId 时只扫描该店铺', async () => {
    const { db, captured } = createFakeDb({ rows: [] });

    await expireDueBuckets('shop-1', db, NOW);

    expect(captured.where?.shopId).toBe('shop-1');
  });

  it('写 EXPIRE 流水：数量为剩余额度的负数，结余归零', async () => {
    const { db, captured } = createFakeDb({ rows: [EXPIRED_BUCKET] });

    const result = await expireDueBuckets(undefined, db, NOW);

    expect(result.scanned).toBe(1);
    expect(result.expiredBuckets).toBe(1);
    expect(result.expiredCredits).toBe(41);
    expect(result.failures).toHaveLength(0);

    const ledger = captured.created[0];
    expect(ledger.type).toBe('EXPIRE');
    expect(ledger.deltaAmount).toBe(-41);
    expect(ledger.balanceAfter).toBe(0);
    expect(ledger.bucketId).toBe('bucket-1');
    // 幂等键确定，重复扫描不会重复记账
    expect(ledger.idempotencyKey).toBe('shop-1:bucket-1:EXPIRE');

    const metadata = ledger.metadata as Record<string, unknown>;
    expect(metadata.expiredAmount).toBe(41);
    expect(metadata.cycleKey).toBe('STARTER:MONTHLY:2026-10');
  });

  it('流水已存在（P2002）时不抛错，仍补翻状态', async () => {
    const { db } = createFakeDb({
      rows: [EXPIRED_BUCKET],
      ledgerError: new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: 'test',
      }),
    });

    const result = await expireDueBuckets(undefined, db, NOW);

    expect(result.failures).toHaveLength(0);
    expect(result.expiredBuckets).toBe(1);
    // 流水不是本次新建的，不能重复累加作废额度
    expect(result.expiredCredits).toBe(0);
  });

  it('状态已被其他调用翻转时计入 alreadyHandled', async () => {
    const { db } = createFakeDb({ rows: [EXPIRED_BUCKET], updateCount: 0 });

    const result = await expireDueBuckets(undefined, db, NOW);

    expect(result.alreadyHandled).toBe(1);
    expect(result.expiredBuckets).toBe(0);
    expect(result.expiredCredits).toBe(0);
  });

  it('单桶失败只记录，不中断整轮', async () => {
    const { db } = createFakeDb({
      rows: [EXPIRED_BUCKET],
      ledgerError: new Error('db down'),
    });

    const result = await expireDueBuckets(undefined, db, NOW);

    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]?.bucketId).toBe('bucket-1');
    expect(result.expiredBuckets).toBe(0);
  });
});
