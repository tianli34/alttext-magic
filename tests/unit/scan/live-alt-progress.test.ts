/**
 * File: tests/unit/scan/live-alt-progress.test.ts
 * Purpose: 解析阶段实时统计写入 Redis 的计数逻辑测试（addScanLiveAltBatch）。
 *
 * 后台口径约束（被本测试锁定）:
 * 1. 同一目标重复解析（含 batch 重试）不得重复计数 —— SADD 返回值驱动，天然幂等；
 * 2. 后出现的非空 alt 必须把目标从「缺 Alt」集合移除，否则分子只增不减；
 * 3. 装饰性图片走「非缺口」通道，只进分母不进分子；
 * 4. 进度键已被清理（不存在）时不得复活孤立键。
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

/** 断言当前 hash 里的两个实时计数 */
async function readCounters(): Promise<{
  scanned: number;
  missing: number;
}> {
  const data = await redis.hgetall(getScanProgressKey(SCAN_JOB_ID));
  return {
    scanned: Number(data.scannedImages ?? 0),
    missing: Number(data.missingAltImages ?? 0),
  };
}

describe("addScanLiveAltBatch", () => {
  beforeEach(async () => {
    redis.hashes.clear();
    redis.sets.clear();
    await redis.hset(getScanProgressKey(SCAN_JOB_ID), {
      totalImages: 0,
      scannedImages: 0,
      missingAltImages: 0,
    });
  });

  it("首批：分母按目标去重累加，分子只统计缺 Alt", async () => {
    await addScanLiveAltBatch(SCAN_JOB_ID, {
      nonMissingTargetIds: ["FILE_ALT:m2"],
      missingAltTargetIds: ["FILE_ALT:m1", "FILE_ALT:m3"],
    });

    expect(await readCounters()).toEqual({ scanned: 3, missing: 2 });
  });

  it("重复解析同一批（重试 / 跨资源重复出现）不重复计数", async () => {
    const batch = {
      nonMissingTargetIds: ["FILE_ALT:m2"],
      missingAltTargetIds: ["FILE_ALT:m1"],
    };

    await addScanLiveAltBatch(SCAN_JOB_ID, batch);
    await addScanLiveAltBatch(SCAN_JOB_ID, batch);

    expect(await readCounters()).toEqual({ scanned: 2, missing: 1 });
  });

  it("后出现的非空 alt 把目标从缺 Alt 中移除，分母不变", async () => {
    await addScanLiveAltBatch(SCAN_JOB_ID, {
      nonMissingTargetIds: [],
      missingAltTargetIds: ["FILE_ALT:m1"],
    });

    await addScanLiveAltBatch(SCAN_JOB_ID, {
      nonMissingTargetIds: ["FILE_ALT:m1"],
      missingAltTargetIds: [],
    });

    expect(await readCounters()).toEqual({ scanned: 1, missing: 0 });
  });

  it("装饰性图片只进分母不进分子", async () => {
    await addScanLiveAltBatch(SCAN_JOB_ID, {
      // 装饰性目标由调用方放进 nonMissing 组
      nonMissingTargetIds: ["COLLECTION_IMAGE_ALT:c1"],
      missingAltTargetIds: ["COLLECTION_IMAGE_ALT:c2"],
    });

    expect(await readCounters()).toEqual({ scanned: 2, missing: 1 });
  });

  it("进度键不存在时不写入，避免复活已清理的孤立键", async () => {
    redis.hashes.clear();

    await addScanLiveAltBatch(SCAN_JOB_ID, {
      nonMissingTargetIds: [],
      missingAltTargetIds: ["FILE_ALT:m1"],
    });

    expect(redis.sets.size).toBe(0);
    expect(await readCounters()).toEqual({ scanned: 0, missing: 0 });
  });
});
