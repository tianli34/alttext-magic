/**
 * File: tests/unit/scan/scan-progress-heartbeat.test.ts
 * Purpose: 锁定「derive 落库」的两组约束：
 *
 * 1. touchScanProgress 只刷新 updatedAt（可选 message），且进度键已被清理时不复活孤立键；
 * 2. derive 落库必须是「按块批量写入」：每块固定 3 次往返（查已有 + createMany + UPDATE），
 *    与块内行数无关；且分块期间上报进度（末次必达终值），回调抛错不得中断落库。
 *
 * 背景（2026-12-08 生产事故）：PRODUCT_MEDIA 5503 张图的 derive 阶段耗时 13.5 分钟，
 * 全程没有 Redis 进度更新，被 scan-timeout 的 10 分钟无更新判定误杀；
 * 而慢的根因是结果层逐行 `upsert`（每行 2 次串行往返，共约 1.1 万次）。
 *
 * 说明：Redis / Prisma / logger 全部 mock，只验证心跳与写入批量语义。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

/** 内存版 Redis：只实现本用例用到的最小命令集 */
class FakeRedis {
  hashes = new Map<string, Record<string, string>>();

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

  async expire(): Promise<number> {
    return 1;
  }

  async del(key: string): Promise<number> {
    return this.hashes.delete(key) ? 1 : 0;
  }

  async hgetall(key: string): Promise<Record<string, string>> {
    return this.hashes.get(key) ?? {};
  }
}

const redis = new FakeRedis();

/** 假 tx：按表统计 createMany / UPDATE 的行数，用于验证「批量而非逐行」 */
interface WriteCounter {
  created: number;
  updated: number;
}

const targetWrites: WriteCounter = { created: 0, updated: 0 };
const usageWrites: WriteCounter = { created: 0, updated: 0 };

/** 每个 UPDATE 语句的参数个数（target 6 列 / usage 5 列），用于反推行数 */
const TARGET_UPDATE_COLUMNS = 6;
const USAGE_UPDATE_COLUMNS = 5;

let existingTargets: unknown[] = [];
let existingUsages: unknown[] = [];

const targetFindMany = vi.fn(async () => existingTargets);
const usageFindMany = vi.fn(async () => existingUsages);
const targetCreateMany = vi.fn(async ({ data }: { data: unknown[] }) => {
  targetWrites.created += data.length;
  return { count: data.length };
});
const usageCreateMany = vi.fn(async ({ data }: { data: unknown[] }) => {
  usageWrites.created += data.length;
  return { count: data.length };
});

const executeRaw = vi.fn(
  async (query: { text?: string; values?: unknown[] } | TemplateStringsArray) => {
    const text = "text" in query && typeof query.text === "string" ? query.text : "";
    const values = "values" in query && Array.isArray(query.values) ? query.values : [];

    if (text.includes('UPDATE "scan_result_target"')) {
      targetWrites.updated += values.length / TARGET_UPDATE_COLUMNS;
    } else if (text.includes('UPDATE "scan_result_usage"')) {
      usageWrites.updated += values.length / USAGE_UPDATE_COLUMNS;
    }
    return 0;
  },
);

const fakeTx = {
  scanResultTarget: { findMany: targetFindMany, createMany: targetCreateMany },
  scanResultUsage: { findMany: usageFindMany, createMany: usageCreateMany },
  $executeRaw: executeRaw,
};

vi.mock("../../../server/queues/connection", () => ({
  queueConnection: redis,
}));

vi.mock("../../../server/db/prisma.server", () => ({
  default: {
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(fakeTx),
  },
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
    withContext: () => fakeLogger,
  };
  return { createLogger: () => fakeLogger };
});

const { touchScanProgress, getScanProgressKey } = await import(
  "../../../server/sse/progress-publisher"
);
const {
  deriveAndPersistScanResults,
  resetDerivePersistenceForTests,
  setDerivePersistenceForTests,
} = await import("../../../server/modules/scan/catalog/derive.service");

const SCAN_JOB_ID = "scanjob_heartbeat_test";

describe("touchScanProgress", () => {
  beforeEach(() => {
    redis.hashes.clear();
  });

  it("刷新 updatedAt 并写入 message", async () => {
    const key = getScanProgressKey(SCAN_JOB_ID);
    await redis.hset(key, { updatedAt: "2026-12-08T04:00:00.000Z", message: "旧消息" });

    const touched = await touchScanProgress(SCAN_JOB_ID, "正在写入扫描结果…（100/5503）");

    expect(touched).toBe(true);
    const data = await redis.hgetall(key);
    expect(data.message).toBe("正在写入扫描结果…（100/5503）");
    expect(data.updatedAt).not.toBe("2026-12-08T04:00:00.000Z");
    expect(Date.parse(data.updatedAt)).not.toBeNaN();
  });

  it("不传 message 时只动 updatedAt，保留原消息", async () => {
    const key = getScanProgressKey(SCAN_JOB_ID);
    await redis.hset(key, { updatedAt: "2026-12-08T04:00:00.000Z", message: "保留我" });

    await touchScanProgress(SCAN_JOB_ID);

    const data = await redis.hgetall(key);
    expect(data.message).toBe("保留我");
    expect(data.updatedAt).not.toBe("2026-12-08T04:00:00.000Z");
  });

  it("进度键不存在时不写入，避免复活已清理的孤立键", async () => {
    const touched = await touchScanProgress(SCAN_JOB_ID, "不应写入");

    expect(touched).toBe(false);
    expect(redis.hashes.size).toBe(0);
  });
});

describe("derive 落库心跳与批量写入", () => {
  beforeEach(() => {
    redis.hashes.clear();
    targetWrites.created = 0;
    targetWrites.updated = 0;
    usageWrites.created = 0;
    usageWrites.updated = 0;
    existingTargets = [];
    existingUsages = [];
    targetFindMany.mockClear();
    targetCreateMany.mockClear();
    usageFindMany.mockClear();
    usageCreateMany.mockClear();
    executeRaw.mockClear();
  });

  /**
   * 构造 n 条 FILE_ALT target 的 staging。
   * FILES 路径最简单（无 usage），商品媒体路径另测。
   */
  async function deriveWithTargets(
    count: number,
    onPersistProgress?: (progress: {
      persistedTargets: number;
      totalTargets: number;
      persistedUsages: number;
      totalUsages: number;
    }) => void | Promise<void>,
  ): Promise<void> {
    setDerivePersistenceForTests({
      async findAttemptContext() {
        return {
          id: "attempt-hb",
          shopId: "shop-1",
          scanTaskId: "task-hb",
          attemptNo: 1,
          status: "SUCCESS",
          scanTask: {
            id: "task-hb",
            shopId: "shop-1",
            scanJobId: SCAN_JOB_ID,
            resourceType: "FILES",
            currentAttemptNo: 1,
            status: "RUNNING",
            successfulAttemptId: null,
          },
        };
      },
      async loadFileStaging() {
        return Array.from({ length: count }, (_, index) => ({
          mediaImageId: `gid://shopify/MediaImage/${index}`,
          alt: null,
          url: `https://cdn.example.com/${index}.jpg`,
        }));
      },
      async loadExistingFileAltTargets() {
        return [];
      },
    });

    await deriveAndPersistScanResults({
      scanTaskAttemptId: "attempt-hb",
      onPersistProgress,
    });
  }

  it("分块落库期间上报进度，末次上报为终值", async () => {
    const reports: Array<{ done: number; total: number }> = [];

    await deriveWithTargets(250, (progress) => {
      reports.push({
        done: progress.persistedTargets,
        total: progress.totalTargets,
      });
    });

    expect(targetWrites.created + targetWrites.updated).toBe(250);
    expect(reports.length).toBeGreaterThanOrEqual(2);
    expect(reports.at(-1)).toEqual({ done: 250, total: 250 });
  });

  it("250 行落在单块内：只查一次已有、只建一次（每块 2 次往返，而非 500 次）", async () => {
    await deriveWithTargets(250);

    expect(targetFindMany).toHaveBeenCalledTimes(1);
    expect(targetCreateMany).toHaveBeenCalledTimes(1);
    expect(targetCreateMany.mock.calls[0]?.[0]).toMatchObject({
      skipDuplicates: true,
    });
    expect(targetWrites.created).toBe(250);
    // 无已存在行时不需要 UPDATE
    expect(executeRaw).not.toHaveBeenCalled();
  });

  it("超过单块上限时按 500 行切块", async () => {
    await deriveWithTargets(1200);

    expect(targetFindMany).toHaveBeenCalledTimes(3);
    expect(targetCreateMany).toHaveBeenCalledTimes(3);
    expect(
      targetCreateMany.mock.calls.map(
        (call) => (call[0] as { data: unknown[] }).data.length,
      ),
    ).toEqual([500, 500, 200]);
  });

  it("已存在的 target 走批量 UPDATE 而不是重复建", async () => {
    existingTargets = [
      {
        id: "existing-1",
        shopId: "shop-1",
        scanJobId: SCAN_JOB_ID,
        altPlane: "FILE_ALT",
        writeTargetId: "gid://shopify/MediaImage/0",
        locale: "default",
      },
    ];

    await deriveWithTargets(3);

    expect(targetWrites.created).toBe(2);
    expect(targetWrites.updated).toBe(1);
    expect(executeRaw).toHaveBeenCalledTimes(1);
  });

  it("心跳回调抛错不中断落库", async () => {
    await expect(
      deriveWithTargets(120, () => {
        throw new Error("redis heartbeat down");
      }),
    ).resolves.toBeUndefined();

    expect(targetWrites.created + targetWrites.updated).toBe(120);
  });

  it("无回调时照常落库", async () => {
    await deriveWithTargets(50);

    expect(targetWrites.created + targetWrites.updated).toBe(50);
    expect(usageWrites.created + usageWrites.updated).toBe(0);
  });

  it("derive 完成后恢复默认依赖", () => {
    resetDerivePersistenceForTests();
    expect(true).toBe(true);
  });
});
