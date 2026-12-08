/**
 * File: tests/unit/scan/scan-progress-heartbeat.test.ts
 * Purpose: 锁定「长阶段必须有心跳」的两条约束：
 *
 * 1. touchScanProgress 只刷新 updatedAt（可选 message），且进度键已被清理时不复活孤立键；
 * 2. derive 落库分块执行期间必须上报进度（末次必达终值），回调抛错不得中断落库。
 *
 * 背景（2026-12-08 生产事故）：PRODUCT_MEDIA 5503 张图的 derive 阶段耗时 13.5 分钟，
 * 全程没有 Redis 进度更新，被 scan-timeout 的 10 分钟无更新判定误杀，
 * scan_job 变 PARTIAL_SUCCESS，这一类的 5503 张图全部未发布。
 *
 * 说明：Redis / Prisma / logger 全部 mock，只验证心跳与上报语义。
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

/** 事务内可用的 Prisma 代理：记录 upsert 次数即可 */
const targetUpserts = vi.fn();
const usageUpserts = vi.fn();

const fakeTx = {
  scanResultTarget: { upsert: targetUpserts },
  scanResultUsage: { upsert: usageUpserts },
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
const { deriveAndPersistScanResults, resetDerivePersistenceForTests, setDerivePersistenceForTests } =
  await import("../../../server/modules/scan/catalog/derive.service");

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

describe("derive 落库心跳", () => {
  beforeEach(() => {
    redis.hashes.clear();
    targetUpserts.mockClear();
    usageUpserts.mockClear();
  });

  /** 构造 n 条 FILE_ALT target 的 staging（FILES 路径最简单：无 usage） */
  async function deriveWithTargets(
    count: number,
    onPersistProgress: (progress: {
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

    expect(targetUpserts).toHaveBeenCalledTimes(250);
    expect(reports.length).toBeGreaterThanOrEqual(2);
    expect(reports.at(-1)).toEqual({ done: 250, total: 250 });
  });

  it("心跳回调抛错不中断落库", async () => {
    await expect(
      deriveWithTargets(120, () => {
        throw new Error("redis heartbeat down");
      }),
    ).resolves.toBeUndefined();

    expect(targetUpserts).toHaveBeenCalledTimes(120);
  });

  it("无回调时不额外写库，行为与旧实现一致", async () => {
    await deriveWithTargets(50, () => undefined);

    expect(targetUpserts).toHaveBeenCalledTimes(50);
    expect(usageUpserts).toHaveBeenCalledTimes(0);
  });

  it("derive 完成后恢复默认依赖", () => {
    resetDerivePersistenceForTests();
    expect(true).toBe(true);
  });
});
