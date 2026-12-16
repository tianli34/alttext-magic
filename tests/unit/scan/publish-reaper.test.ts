/**
 * File: tests/unit/scan/publish-reaper.test.ts
 * Purpose: 锁定僵尸 publish 作业收敛策略——publish 停留在 PENDING 时不重排活跃任务、
 *          重复发布被更新结果覆盖的旧任务应标记 NOT_PUBLISHED、stalled/丢失任务
 *          有限次重排、超过上限标记失败，避免页面永久停在「扫描中」。
 */
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../server/queues/connection", () => ({
  queueConnection: {},
}));

vi.mock("../../../server/db/prisma.server", () => ({
  default: {},
}));

vi.mock("../../../server/queues/publish-scan.queue", () => ({
  enqueuePublishScanResult: vi.fn(),
  getPublishScanQueueJobSnapshot: vi.fn(),
  removePublishScanQueueJob: vi.fn(),
}));

vi.mock("../../../server/sse/progress-publisher", () => ({
  updateScanProgressPhase: vi.fn(),
  setScanProgressStatus: vi.fn(),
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

const {
  MAX_PUBLISH_RECOVERY_ATTEMPTS,
  isStalledPublishJobFailure,
  reapStalePublishJobs,
  resetPublishReaperDependenciesForTests,
  setPublishReaperDependenciesForTests,
} = await import(
  "../../../server/modules/scan/catalog/publish-reaper.service"
);

const NOW = new Date("2026-12-16T05:00:00.000Z");
const FINISHED_AT = new Date("2026-12-16T04:32:54.000Z");

function makeJob(overrides: Partial<{
  id: string;
  shopId: string;
  status: string;
  finishedAt: Date;
}> = {}) {
  return {
    id: "scan-job-1",
    shopId: "shop-1",
    status: "SUCCESS",
    finishedAt: FINISHED_AT,
    startedAt: new Date("2026-12-16T04:30:00.000Z"),
    ...overrides,
  };
}

function makeDeps(overrides: Partial<{
  hasNewer: boolean;
  queueState: string | null;
  failedReason: string | null;
  recoveryAttempt: number;
}> = {}) {
  const calls = {
    markSuperseded: vi.fn(async () => 1),
    markAbandoned: vi.fn(async () => 1),
    removePublishJob: vi.fn(async () => undefined),
    enqueue: vi.fn(async () => undefined),
    incrementRecoveryCount: vi.fn(async () => overrides.recoveryAttempt ?? 1),
    updateScanProgressPhase: vi.fn(async () => undefined),
    setScanProgressStatus: vi.fn(async () => undefined),
    hasNewerPublishedJob: vi.fn(async () => overrides.hasNewer ?? false),
  };

  setPublishReaperDependenciesForTests({
    findStalePendingJobs: vi.fn(async () => [makeJob()]),
    hasNewerPublishedJob: calls.hasNewerPublishedJob,
    markSuperseded: calls.markSuperseded,
    markAbandoned: calls.markAbandoned,
    getQueueJobSnapshot: vi.fn(async () => ({
      state: overrides.queueState === undefined ? null : overrides.queueState,
      failedReason: overrides.failedReason ?? null,
    })),
    removePublishJob: calls.removePublishJob,
    enqueuePublishScanResult: calls.enqueue,
    incrementRecoveryCount: calls.incrementRecoveryCount,
    updateScanProgressPhase: calls.updateScanProgressPhase,
    setScanProgressStatus: calls.setScanProgressStatus,
  });

  return calls;
}

afterEach(() => {
  resetPublishReaperDependenciesForTests();
});

describe("isStalledPublishJobFailure", () => {
  it("识别 BullMQ stalled 失败原因", () => {
    expect(
      isStalledPublishJobFailure("job stalled more than allowable limit"),
    ).toBe(true);
    expect(isStalledPublishJobFailure("some business error")).toBe(false);
    expect(isStalledPublishJobFailure(null)).toBe(false);
  });
});

describe("reapStalePublishJobs", () => {
  it("已有更新的发布结果覆盖时，旧作业标记 NOT_PUBLISHED 并补写 done 进度", async () => {
    const calls = makeDeps({ hasNewer: true });

    const result = await reapStalePublishJobs({ now: NOW });

    expect(result.supersededCount).toBe(1);
    expect(result.requeuedCount).toBe(0);
    expect(calls.markSuperseded).toHaveBeenCalledWith("scan-job-1");
    expect(calls.setScanProgressStatus).toHaveBeenCalledWith(
      "scan-job-1",
      "SUCCESS",
      "done",
      expect.any(String),
    );
    expect(calls.enqueue).not.toHaveBeenCalled();
  });

  it("队列任务丢失时重新入队并写回 publish 阶段", async () => {
    const calls = makeDeps({ queueState: null });

    const result = await reapStalePublishJobs({ now: NOW });

    expect(result.requeuedCount).toBe(1);
    expect(calls.removePublishJob).not.toHaveBeenCalled();
    expect(calls.updateScanProgressPhase).toHaveBeenCalledWith(
      "scan-job-1",
      "publish",
      expect.any(String),
    );
    expect(calls.enqueue).toHaveBeenCalledWith({
      shopId: "shop-1",
      scanJobId: "scan-job-1",
    });
  });

  it("stalled 失败的队列作业先移除再重新入队", async () => {
    const calls = makeDeps({
      queueState: "failed",
      failedReason: "job stalled more than allowable limit",
    });

    const result = await reapStalePublishJobs({ now: NOW });

    expect(result.requeuedCount).toBe(1);
    expect(calls.removePublishJob).toHaveBeenCalledWith("scan-job-1");
    expect(calls.enqueue).toHaveBeenCalledTimes(1);
  });

  it("队列仍在等待/执行时跳过，不重复入队", async () => {
    const calls = makeDeps({ queueState: "waiting" });

    const result = await reapStalePublishJobs({ now: NOW });

    expect(result.skippedActiveCount).toBe(1);
    expect(result.requeuedCount).toBe(0);
    expect(calls.incrementRecoveryCount).not.toHaveBeenCalled();
    expect(calls.enqueue).not.toHaveBeenCalled();
  });

  it("真实业务失败（非 stalled）跳过，不自动重排", async () => {
    const calls = makeDeps({
      queueState: "failed",
      failedReason: "some business error",
    });

    const result = await reapStalePublishJobs({ now: NOW });

    expect(result.skippedActiveCount).toBe(1);
    expect(result.requeuedCount).toBe(0);
    expect(calls.enqueue).not.toHaveBeenCalled();
  });

  it("超过重试上限后标记 NOT_PUBLISHED 并写 failed 进度", async () => {
    const calls = makeDeps({
      queueState: "failed",
      failedReason: "job stalled more than allowable limit",
      recoveryAttempt: MAX_PUBLISH_RECOVERY_ATTEMPTS + 1,
    });

    const result = await reapStalePublishJobs({ now: NOW });

    expect(result.abandonedCount).toBe(1);
    expect(result.requeuedCount).toBe(0);
    expect(calls.markAbandoned).toHaveBeenCalledWith(
      "scan-job-1",
      expect.stringContaining("[PUBLISH_FAILED]"),
    );
    expect(calls.setScanProgressStatus).toHaveBeenCalledWith(
      "scan-job-1",
      "FAILED",
      "failed",
      expect.any(String),
    );
    expect(calls.enqueue).not.toHaveBeenCalled();
  });

  it("单项异常不影响其它作业，计入 errorCount", async () => {
    const calls = makeDeps({ hasNewer: true });
    calls.markSuperseded.mockRejectedValueOnce(new Error("db down"));

    const result = await reapStalePublishJobs({ now: NOW });

    expect(result.errorCount).toBe(1);
    expect(result.supersededCount).toBe(0);
  });
});
