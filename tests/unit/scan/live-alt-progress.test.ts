/**
 * File: tests/unit/scan/live-alt-progress.test.ts
 * Purpose: 解析阶段实时三段落库逻辑测试（addScanLiveAltBatch）。
 *
 * 后台口径约束（被本测试锁定）:
 * 1. 三段互斥且互补：scannedImages 恒等于 hasAlt + decorative + missingAlt；
 * 2. 同一目标重复解析（含 batch 重试）不得重复计数 —— SADD 返回值驱动，天然幂等；
 * 3. 后出现的非空 alt 把目标从「缺 Alt」迁到「有 Alt」，分母不变；
 * 4. 已归入「有 Alt」的目标，后续批次的空 alt 不得把它降级回缺口（非空优先）；
 * 5. 装饰性只进装饰性段，既不进缺口也不进「有 Alt」；
 * 6. 进度键已被清理（不存在）时不得复活孤立键。
 *
 * 说明: Redis / Prisma / logger 全部 mock，测试只验证计数语义。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

/** 内存版 Redis：只实现本模块用到的最小命令集 */
class FakeRedis {
  hashes = new Map<string, Record<string, string>>();
  sets = new Map<string, Set<string>>();

  async exists(key: string): Promise<number> {
    return this.hashes.has(key) ? 1 : 0;
  }

  async hset(key: string, values: Record<string, unknown>): Promise<number> {
    const current = this.hashes.get(key) ?? {};
    for (const [field, value] of Object.entries(values)) {
      current[field] = String(value);
    }
    this.hashes.set(key, current);
    return 1;
  }

  async hincrby(key: string, field: string, by: number): Promise<number> {
    const current = this.hashes.get(key) ?? {};
    const next = Number(current[field] ?? 0) + by;
    current[field] = String(next);
    this.hashes.set(key, current);
    return next;
  }

  async sadd(key: string, ...members: string[]): Promise<number> {
    const set = this.sets.get(key) ?? new Set<string>();
    let added = 0;
    for (const member of members) {
      if (!set.has(member)) {
        set.add(member);
        added += 1;
      }
    }
    this.sets.set(key, set);
    return added;
  }

  async srem(key: string, ...members: string[]): Promise<number> {
    const set = this.sets.get(key);
    if (!set) return 0;
    let removed = 0;
    for (const member of members) {
      if (set.delete(member)) removed += 1;
    }
    return removed;
  }

  async smismember(key: string, ...members: string[]): Promise<number[]> {
    const set = this.sets.get(key);
    return members.map((member) => (set?.has(member) ? 1 : 0));
  }

  async expire(): Promise<number> {
    return 1;
  }

  async del(...keys: string[]): Promise<number> {
    let deleted = 0;
    for (const key of keys) {
      if (this.hashes.delete(key)) deleted += 1;
      this.sets.delete(key);
    }
    return deleted;
  }

  async hgetall(key: string): Promise<Record<string, string>> {
    return this.hashes.get(key) ?? {};
  }

  async hget(key: string, field: string): Promise<string | null> {
    return this.hashes.get(key)?.[field] ?? null;
  }
}

const redis = new FakeRedis();

vi.mock("../../../server/queues/connection", () => ({
  queueConnection: redis,
}));

vi.mock("../../../server/db/prisma.server", () => ({
  default: { generationBatch: { findUnique: vi.fn() } },
}));

vi.mock("../../../server/utils/logger", () => {
  const noop = () => undefined;
  const fakeLogger = {
    debug: noop,
    info: noop,
    warn: noop,
    error: noop,
    fatal: noop,
    trace: noop,
  };
  return { createLogger: () => fakeLogger };
});

const { addScanLiveAltBatch, getScanProgressKey } = await import(
  "../../../server/sse/progress-publisher"
);

const SCAN_JOB_ID = "scanjob_live_alt_test";

/** 断言当前 hash 里的四个实时计数，并校验三段之和等于分母 */
async function readCounters(): Promise<{
  scanned: number;
  hasAlt: number;
  decorative: number;
  missing: number;
}> {
  const data = await redis.hgetall(getScanProgressKey(SCAN_JOB_ID));
  const counters = {
    scanned: Number(data.scannedImages ?? 0),
    hasAlt: Number(data.hasAltImages ?? 0),
    decorative: Number(data.decorativeImages ?? 0),
    missing: Number(data.missingAltImages ?? 0),
  };
  expect(counters.scanned).toBe(
    counters.hasAlt + counters.decorative + counters.missing,
  );
  return counters;
}

/** 构造一批三段成员，缺省为空 */
function batch(input: {
  hasAlt?: string[];
  decorative?: string[];
  missing?: string[];
}) {
  return {
    hasAltTargetIds: input.hasAlt ?? [],
    decorativeTargetIds: input.decorative ?? [],
    missingAltTargetIds: input.missing ?? [],
  };
}

describe("addScanLiveAltBatch", () => {
  beforeEach(async () => {
    redis.hashes.clear();
    redis.sets.clear();
    await redis.hset(getScanProgressKey(SCAN_JOB_ID), {
      totalImages: 0,
      scannedImages: 0,
      hasAltImages: 0,
      decorativeImages: 0,
      missingAltImages: 0,
    });
  });

  it("首批：三段分别累加，分母按目标去重", async () => {
    await addScanLiveAltBatch(
      SCAN_JOB_ID,
      batch({
        hasAlt: ["FILE_ALT:m2"],
        decorative: ["FILE_ALT:m4"],
        missing: ["FILE_ALT:m1", "FILE_ALT:m3"],
      }),
    );

    expect(await readCounters()).toEqual({
      scanned: 4,
      hasAlt: 1,
      decorative: 1,
      missing: 2,
    });
  });

  it("重复解析同一批（重试 / 跨资源重复出现）不重复计数", async () => {
    const payload = batch({
      hasAlt: ["FILE_ALT:m2"],
      decorative: ["FILE_ALT:m4"],
      missing: ["FILE_ALT:m1"],
    });

    await addScanLiveAltBatch(SCAN_JOB_ID, payload);
    await addScanLiveAltBatch(SCAN_JOB_ID, payload);

    expect(await readCounters()).toEqual({
      scanned: 3,
      hasAlt: 1,
      decorative: 1,
      missing: 1,
    });
  });

  it("后出现的非空 alt 把目标从缺 Alt 迁到有 Alt，分母不变", async () => {
    await addScanLiveAltBatch(
      SCAN_JOB_ID,
      batch({ missing: ["FILE_ALT:m1"] }),
    );

    await addScanLiveAltBatch(SCAN_JOB_ID, batch({ hasAlt: ["FILE_ALT:m1"] }));

    expect(await readCounters()).toEqual({
      scanned: 1,
      hasAlt: 1,
      decorative: 0,
      missing: 0,
    });
  });

  it("已归入有 Alt 的目标，后续批次的空 alt 不会把它降级回缺口", async () => {
    await addScanLiveAltBatch(SCAN_JOB_ID, batch({ hasAlt: ["FILE_ALT:m1"] }));

    // 跨资源重复出现但该行 alt 为空（derive 合并时非空优先，最终仍算有 alt）
    await addScanLiveAltBatch(
      SCAN_JOB_ID,
      batch({ missing: ["FILE_ALT:m1"] }),
    );

    expect(await readCounters()).toEqual({
      scanned: 1,
      hasAlt: 1,
      decorative: 0,
      missing: 0,
    });
  });

  it("装饰性目标只进装饰性段，既不进缺口也不进有 Alt", async () => {
    await addScanLiveAltBatch(
      SCAN_JOB_ID,
      batch({
        decorative: ["COLLECTION_IMAGE_ALT:c1"],
        missing: ["COLLECTION_IMAGE_ALT:c2"],
      }),
    );

    expect(await readCounters()).toEqual({
      scanned: 2,
      hasAlt: 0,
      decorative: 1,
      missing: 1,
    });
  });

  it("先有 Alt 后判装饰性时原地换段，分母不重复累加", async () => {
    await addScanLiveAltBatch(SCAN_JOB_ID, batch({ hasAlt: ["FILE_ALT:m5"] }));
    await addScanLiveAltBatch(
      SCAN_JOB_ID,
      batch({ decorative: ["FILE_ALT:m5"] }),
    );

    expect(await readCounters()).toEqual({
      scanned: 1,
      hasAlt: 0,
      decorative: 1,
      missing: 0,
    });
  });

  it("进度键不存在时不写入，避免复活已清理的孤立键", async () => {
    redis.hashes.clear();

    await addScanLiveAltBatch(
      SCAN_JOB_ID,
      batch({ missing: ["FILE_ALT:m1"] }),
    );

    expect(redis.sets.size).toBe(0);
    expect(await readCounters()).toEqual({
      scanned: 0,
      hasAlt: 0,
      decorative: 0,
      missing: 0,
    });
  });
});
