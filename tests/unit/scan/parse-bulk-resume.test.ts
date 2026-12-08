/**
 * File: tests/unit/scan/parse-bulk-resume.test.ts
 * Purpose: 锁定「worker 被 OOM/SIGKILL 打断后，重投的解析作业必须能续跑」这一约束。
 *
 * 背景（2026-12-08 19:14 生产事故，job cmxelq5ct000b16qg2wtquuhh）:
 * 容器内存 512MB 被 oom_kill 三次（/sys/fs/cgroup/memory.events oom_kill=3），
 * worker 在解析中途被 SIGKILL，attempt 停在 PARSING。BullMQ 于 11:14:50 把两个被
 * 中断的作业重投回来，但代码把「非 READY_TO_PARSE」一律当 not-ready 直接 return：
 * 作业「成功」结束、attempt 永远停在 PARSING、没有任何东西再驱动它，
 * 10 分钟后 scan-timeout 把整单判失败 —— 用户看到的就是 SCAN_STALE_TIMEOUT。
 *
 * 允许续跑的依据: staging 全部 `createMany({ skipDuplicates: true })`，重复解析幂等；
 * 行数/图片数在解析结束后重新统计，不重复累加。
 *
 * 说明: Prisma / Redis / 队列 / logger 全部 mock，只验证状态机分支。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const enqueueDeriveScan = vi.fn(async () => ({ id: "derive-job" }));

vi.mock("../../../server/db/prisma.server", () => ({
  default: {},
}));

vi.mock("../../../server/queues/derive-scan.queue", () => ({
  enqueueDeriveScan,
  DERIVE_SCAN_QUEUE_NAME: "derive-scan",
}));

vi.mock("../../../server/queues/parse-bulk.queue", () => ({
  PARSE_BULK_QUEUE_NAME: "parse-bulk",
}));

vi.mock("../../../server/queues/scan-start.queue", () => ({
  enqueueScanStart: vi.fn(),
  SCAN_START_QUEUE_NAME: "scan-start",
}));

vi.mock("../../../server/sse/progress-publisher", () => ({
  updateScanProgressPhase: vi.fn(async () => undefined),
  addScanTotalImages: vi.fn(async () => undefined),
  addScanResourceTotalImages: vi.fn(async () => undefined),
  touchScanProgress: vi.fn(async () => true),
}));

vi.mock("../../../server/modules/scan/catalog/scan-task.service", () => ({
  markScanTaskFailed: vi.fn(async () => undefined),
  resetScanTaskToPendingForRetry: vi.fn(async () => undefined),
}));

vi.mock("../../../server/modules/scan/catalog/scan-lifecycle.service", () => ({
  reconcileScanJobLifecycle: vi.fn(async () => undefined),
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
  processParseBulk,
  setParseBulkServiceDependenciesForTests,
  resetParseBulkServiceDependenciesForTests,
} = await import("../../../server/modules/scan/catalog/parse-bulk.service");

const JOB = {
  shopId: "shop-1",
  scanJobId: "job-1",
  scanTaskId: "task-1",
  scanTaskAttemptId: "attempt-1",
};

type AttemptStatus = "READY_TO_PARSE" | "PARSING" | "SUCCESS" | "FAILED";
type TaskStatus = "PENDING" | "RUNNING" | "SUCCESS" | "FAILED";

/** 构造 attempt 记录；默认是「被 SIGKILL 打断后停在 PARSING」的形状 */
function makeAttempt(input: {
  status: AttemptStatus;
  taskStatus: TaskStatus;
  bulkResultUrl?: string | null;
}) {
  return {
    id: JOB.scanTaskAttemptId,
    scanTaskId: JOB.scanTaskId,
    status: input.status,
    bulkResultUrl: input.bulkResultUrl === undefined ? "https://example.com/bulk.ndjson" : input.bulkResultUrl,
    attemptNo: 1,
    scanTask: {
      resourceType: "PRODUCT_MEDIA" as const,
      maxParseAttempts: 3,
      status: input.taskStatus,
      successfulAttemptId: null,
    },
  };
}

interface Harness {
  parseByResourceType: ReturnType<typeof vi.fn>;
  markAttemptSuccess: ReturnType<typeof vi.fn>;
  markAttemptParsing: ReturnType<typeof vi.fn>;
}

function installDeps(attempt: ReturnType<typeof makeAttempt>): Harness {
  const parseByResourceType = vi.fn(async () => undefined);
  const markAttemptSuccess = vi.fn(async () => undefined);
  const markAttemptParsing = vi.fn(async () => undefined);

  setParseBulkServiceDependenciesForTests({
    findAttempt: async () => attempt,
    markAttemptParsing,
    parseByResourceType,
    countStagingRows: async () => 42,
    countMediaImages: async () => 40,
    markAttemptSuccess,
    markAttemptFailed: async () => undefined,
    enqueueDeriveScan: enqueueDeriveScan as never,
    markScanTaskFailed: async () => undefined,
    resetScanTaskToPendingForRetry: async () => undefined,
    enqueueScanStartRetry: async () => undefined,
    reconcileScanJobLifecycle: async () => null,
  });

  return { parseByResourceType, markAttemptSuccess, markAttemptParsing };
}

describe("parse-bulk 崩溃后续跑", () => {
  beforeEach(() => {
    enqueueDeriveScan.mockClear();
    resetParseBulkServiceDependenciesForTests();
  });

  it("worker 被打断后 attempt 停在 PARSING：重投必须真正重新解析", async () => {
    const harness = installDeps(makeAttempt({ status: "PARSING", taskStatus: "RUNNING" }));

    await processParseBulk(JOB);

    expect(harness.parseByResourceType).toHaveBeenCalledTimes(1);
    expect(harness.markAttemptSuccess).toHaveBeenCalledTimes(1);
    expect(enqueueDeriveScan).toHaveBeenCalledTimes(1);
  });

  it("任务已被判失败（如超时收敛）时不得复活 PARSING", async () => {
    const harness = installDeps(makeAttempt({ status: "PARSING", taskStatus: "FAILED" }));

    await processParseBulk(JOB);

    expect(harness.parseByResourceType).not.toHaveBeenCalled();
    expect(enqueueDeriveScan).not.toHaveBeenCalled();
  });

  it("正常 READY_TO_PARSE 行为不变", async () => {
    const harness = installDeps(makeAttempt({ status: "READY_TO_PARSE", taskStatus: "RUNNING" }));

    await processParseBulk(JOB);

    expect(harness.parseByResourceType).toHaveBeenCalledTimes(1);
    expect(harness.markAttemptParsing).toHaveBeenCalledTimes(1);
    expect(enqueueDeriveScan).toHaveBeenCalledTimes(1);
  });

  it("已是成功 attempt 时不重复解析，只补投 derive", async () => {
    const harness = installDeps(
      makeAttempt({ status: "SUCCESS", taskStatus: "SUCCESS" }),
    );

    await processParseBulk(JOB);

    expect(harness.parseByResourceType).not.toHaveBeenCalled();
    expect(enqueueDeriveScan).toHaveBeenCalledTimes(1);
  });
});
