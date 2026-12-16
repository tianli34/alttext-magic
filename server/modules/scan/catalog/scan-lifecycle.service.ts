/**
 * File: server/modules/scan/catalog/scan-lifecycle.service.ts
 * Purpose: 扫描作业生命周期编排。task 终态变化后的发布/进度/锁后续动作、
 * derive 作业编排与 publish 作业编排均收敛于此，worker 处理器仅薄壳调用。
 */
import { enqueuePublishScanResult } from "../../../queues/publish-scan.queue";
import type { PublishScanJobData } from "../../../queues/publish-scan.queue";
import type { DeriveScanJobData } from "../../../queues/derive-scan.queue";
import {
  updateScanProgressPhase,
  incrementScanProcessedImages,
  addScanResourceProcessedImages,
  setScanProgressStatus,
  touchScanProgress,
} from "../../../sse/progress-publisher";
import { releaseLockByType } from "../../lock/operation-lock.service";
import prisma from "../../../db/prisma.server";
import { SCAN_PHASE } from "../scan.constants";
import {
  finalizeScanJobIfTerminal,
  markScanTaskFailed,
  markScanTaskSucceeded,
  type FinalizeScanJobResult,
} from "./scan-task.service";
import { deriveAndPersistScanResults } from "./derive.service";
import { purgeAttemptStaging } from "./staging.service";
import { enqueueCleanup } from "../../../queues/cleanup.queue";
import {
  publishScanResult,
  type PublishExecutionResult,
} from "./publish.service";
import { createLogger } from "../../../utils/logger";

const logger = createLogger({ module: "scan-lifecycle-service" });

/** scan_job.error 落库长度上限，避免异常堆栈/长 SQL 撑爆列 */
const SCAN_JOB_ERROR_MAX_LENGTH = 500;

export async function reconcileScanJobLifecycle(input: {
  scanJobId: string;
  shopId: string;
}): Promise<FinalizeScanJobResult | null> {
  const result = await finalizeScanJobIfTerminal(input.scanJobId);

  if (!result?.transitioned) {
    return result;
  }

  if (result.status === "FAILED") {
    await setScanProgressStatus(input.scanJobId, result.status);
    await releaseLockByType(input.shopId, "SCAN");
    return result;
  }

  // 终态（done/SUCCESS）必须等 publish 把结果写入正式表之后才能上报：
  // scan_job.status 在这里已经是 SUCCESS/PARTIAL_SUCCESS，但 candidate_group_projection
  // 尚未更新。若此处调用 setScanProgressStatus(status) 会把 Redis phase 写成 done，
  // 前端立刻结束扫描态并拉取仪表盘，读到空/旧投影（首轮扫描即显示「暂无统计数据」），
  // 且之后不再轮询刷新（2026-12-16 生产复现：finalize 04:42:49.671 写 done，
  // publish 04:42:53.823 才写 done）。这里只推进到非终态的 publish 阶段，
  // 终态由 executePublishScan 在发布成功后写入。
  await updateScanProgressPhase(
    input.scanJobId,
    SCAN_PHASE.PUBLISH,
    "正在发布扫描结果…",
  );
  await enqueuePublishScanResult(input);
  return result;
}

/* ------------------------------------------------------------------ */
/*  derive 作业编排                                                      */
/* ------------------------------------------------------------------ */

interface DeriveFlowDependencies {
  deriveAndPersistScanResults: typeof deriveAndPersistScanResults;
  markScanTaskSucceeded: typeof markScanTaskSucceeded;
  markScanTaskFailed: typeof markScanTaskFailed;
  reconcileScanJobLifecycle: typeof reconcileScanJobLifecycle;
  purgeAttemptStaging: typeof purgeAttemptStaging;
  getTaskSuccessfulAttemptId(scanTaskId: string): Promise<string | null>;
  getAttemptTotalImages(scanTaskAttemptId: string): Promise<number>;
  getScanTaskResourceType(scanTaskId: string): Promise<string | null>;
}

const defaultDeriveFlowDependencies: DeriveFlowDependencies = {
  deriveAndPersistScanResults,
  markScanTaskSucceeded,
  markScanTaskFailed,
  reconcileScanJobLifecycle,
  purgeAttemptStaging,
  async getTaskSuccessfulAttemptId(scanTaskId) {
    const task = await prisma.scanTask.findUnique({
      where: { id: scanTaskId },
      select: {
        successfulAttemptId: true,
      },
    });

    return task?.successfulAttemptId ?? null;
  },
  async getAttemptTotalImages(scanTaskAttemptId) {
    const attempt = await prisma.scanTaskAttempt.findUnique({
      where: { id: scanTaskAttemptId },
      select: { totalImages: true },
    });

    return attempt?.totalImages ?? 0;
  },
  async getScanTaskResourceType(scanTaskId) {
    const task = await prisma.scanTask.findUnique({
      where: { id: scanTaskId },
      select: { resourceType: true },
    });

    return task?.resourceType ?? null;
  },
};

const deriveFlowDependencies: DeriveFlowDependencies = {
  ...defaultDeriveFlowDependencies,
};

export function setDeriveFlowDependenciesForTests(
  overrides: Partial<DeriveFlowDependencies>,
): void {
  Object.assign(deriveFlowDependencies, overrides);
}

export function resetDeriveFlowDependenciesForTests(): void {
  Object.assign(deriveFlowDependencies, defaultDeriveFlowDependencies);
}

/**
 * derive-scan 作业的完整编排:
 * 进度阶段 → derive 落库 → task 终态 → Redis 进度递增 → scan_job 生命周期收敛。
 */
export async function processDeriveScanTask(
  data: DeriveScanJobData,
): Promise<void> {
  const { shopId, scanJobId, scanTaskId, scanTaskAttemptId } = data;

  const jobLogger = logger.withContext({
    shop_domain: shopId,
    batch_id: scanJobId,
    job_item_id: scanTaskAttemptId,
  });

  jobLogger.info(
    { shopId, scanTaskId, scanTaskAttemptId },
    "derive-scan.start",
  );

  // 更新 Redis 进度阶段为 derive
  await updateScanProgressPhase(
    scanJobId,
    SCAN_PHASE.DERIVE,
    "正在推导扫描结果…",
  );

  try {
    const result = await deriveFlowDependencies.deriveAndPersistScanResults({
      scanTaskAttemptId,
      // 长任务心跳：derive 落库分块写入期间持续刷新 updatedAt，
      // 避免 scan-timeout（10 分钟无更新即判失败）把仍在正常写入的作业误杀。
      onPersistProgress: async (progress) => {
        const writingUsages =
          progress.persistedTargets >= progress.totalTargets &&
          progress.totalUsages > 0;
        const done = writingUsages
          ? progress.persistedUsages
          : progress.persistedTargets;
        const total = writingUsages
          ? progress.totalUsages
          : progress.totalTargets;

        await touchScanProgress(
          scanJobId,
          writingUsages
            ? `正在写入图片用途…（${done}/${total}）`
            : `正在写入扫描结果…（${done}/${total}）`,
        );
      },
    });

    if (result.skipped) {
      const successfulAttemptId =
        await deriveFlowDependencies.getTaskSuccessfulAttemptId(scanTaskId);

      if (successfulAttemptId !== scanTaskAttemptId) {
        jobLogger.warn(
          {
            shopId,
            scanJobId,
            scanTaskId,
            scanTaskAttemptId,
            reason: result.reason,
          },
          "derive-scan.skipped",
        );
      }

      return;
    }

    const finishedAt = new Date();
    await deriveFlowDependencies.markScanTaskSucceeded({
      scanTaskId,
      scanTaskAttemptId,
      finishedAt,
    });

    // staging 在 derive 落库成功后已无任何读取方（publish 只读 scan_result_*），
    // 立即删除本次 attempt 的 staging。否则单店一天内连续扫描会把 434MB 卷写满
    // （2026-12-09 事故：71k 行 staging ≈ 70MB 常驻 → derive 落库报 53100）。
    // 清理失败不改变 derive 语义，仅告警，由每日 cleanup 兜底。
    // purge 期间没有其它进度写入，先补一次心跳，避免大体量 attempt 的删除耗时
    // 落进「10 分钟无 updatedAt 更新即判超时」的盲区（见 RUNNING_SCAN_STALE_TIMEOUT_MS）。
    await touchScanProgress(scanJobId, "正在清理扫描中间数据…");

    try {
      await deriveFlowDependencies.purgeAttemptStaging(scanTaskAttemptId);
    } catch (cleanupError: unknown) {
      jobLogger.warn(
        {
          scanTaskAttemptId,
          err: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
        },
        "derive-scan.staging-purge.failed",
      );
    }

    // 递增 Redis 进度：任务数 + 已处理图片数
    const attemptTotalImages =
      await deriveFlowDependencies.getAttemptTotalImages(scanTaskAttemptId);
    await incrementScanProcessedImages(scanJobId, attemptTotalImages);
    const resourceType =
      result.resourceType ??
      (await deriveFlowDependencies.getScanTaskResourceType(scanTaskId));
    if (resourceType) {
      await addScanResourceProcessedImages(scanJobId, resourceType, attemptTotalImages);
    }

    await deriveFlowDependencies.reconcileScanJobLifecycle({ scanJobId, shopId });

    jobLogger.info(
      {
        shopId,
        scanJobId,
        scanTaskId,
        scanTaskAttemptId,
        resourceType: result.resourceType,
        targetCount: result.targetCount,
        usageCount: result.usageCount,
        warningCount: result.warnings.length,
      },
      "derive-scan.success",
    );
  } catch (error) {
    const finishedAt = new Date();
    const errorMessage =
      error instanceof Error ? error.message : String(error);

    await deriveFlowDependencies.markScanTaskFailed({
      scanTaskId,
      errorMessage: `[DERIVE_FAILED] ${errorMessage}`,
      finishedAt,
    });

    // 递增 Redis 进度（即使是失败的 task 也算"处理完毕"）
    const failedAttemptImages =
      await deriveFlowDependencies.getAttemptTotalImages(scanTaskAttemptId);
    await incrementScanProcessedImages(scanJobId, 0, failedAttemptImages);
    const failedResourceType =
      await deriveFlowDependencies.getScanTaskResourceType(scanTaskId);
    if (failedResourceType) {
      await addScanResourceProcessedImages(scanJobId, failedResourceType, 0, failedAttemptImages);
    }

    await deriveFlowDependencies.reconcileScanJobLifecycle({ scanJobId, shopId });

    throw error;
  }
}

/* ------------------------------------------------------------------ */
/*  publish 作业编排                                                     */
/* ------------------------------------------------------------------ */

interface PublishFlowDependencies {
  publishScanResult: typeof publishScanResult;
  releaseLockByType: typeof releaseLockByType;
}

const defaultPublishFlowDependencies: PublishFlowDependencies = {
  publishScanResult,
  releaseLockByType,
};

const publishFlowDependencies: PublishFlowDependencies = {
  ...defaultPublishFlowDependencies,
};

export function setPublishFlowDependenciesForTests(
  overrides: Partial<PublishFlowDependencies>,
): void {
  Object.assign(publishFlowDependencies, overrides);
}

export function resetPublishFlowDependenciesForTests(): void {
  Object.assign(publishFlowDependencies, defaultPublishFlowDependencies);
}

/**
 * 记录扫描作业级错误，供前端「错误详情」直接展示。
 *
 * 背景：publish 阶段的异常此前只写 Redis 进度且使用通用文案，
 * 前端只能看到「扫描失败，请检查或重试」，真实原因仅存在于 worker 日志中，
 * 线上排查代价极高。此处把首个错误落库，并保证只在作业尚无错误时写入。
 *
 * @param scanJobId scan_job 的主键
 * @param errorMessage 错误描述（含阶段前缀）
 */
async function recordScanJobError(
  scanJobId: string,
  errorMessage: string,
): Promise<void> {
  await prisma.scanJob.updateMany({
    where: { id: scanJobId, error: null },
    data: { error: errorMessage.slice(0, SCAN_JOB_ERROR_MAX_LENGTH) },
  });
}

/**
 * 清除扫描作业级错误。
 *
 * publish 作业失败后会由 BullMQ 自动重试，重试成功时若不清理，
 * 前端会在「扫描完成」的同时仍展示上一次失败的错误详情。
 *
 * @param scanJobId scan_job 的主键
 */
async function clearScanJobError(scanJobId: string): Promise<void> {
  await prisma.scanJob.updateMany({
    where: { id: scanJobId, error: { not: null } },
    data: { error: null },
  });
}

/**
 * publish_scan_result 作业的完整编排:
 * 进度阶段 → 发布 → 释放 SCAN 锁 → 终态进度（成功 DONE+SUCCESS / 失败 FAILED）。
 */
export async function executePublishScan(
  data: PublishScanJobData,
): Promise<PublishExecutionResult> {
  logger.info(data, "publish-scan.start");

  // 更新 Redis 进度阶段为 publish
  await updateScanProgressPhase(
    data.scanJobId,
    SCAN_PHASE.PUBLISH,
    "正在发布扫描结果…",
  );

  try {
    const result = await publishFlowDependencies.publishScanResult(data);

    await publishFlowDependencies.releaseLockByType(data.shopId, "SCAN");

    // 标记 Redis 进度为 done
    await updateScanProgressPhase(
      data.scanJobId,
      SCAN_PHASE.DONE,
      result.skipped
        ? result.reason ?? "发布跳过"
        : "扫描完成！结果已发布",
    );
    await setScanProgressStatus(data.scanJobId, "SUCCESS");

    // 重试成功的场景清理上一次失败写入的错误，避免终态仍展示旧错误
    await clearScanJobError(data.scanJobId);

    logger.info(
      {
        ...data,
        skipped: result.skipped,
        reason: result.reason,
        publishedTargetCount: result.publishedTargetCount,
        publishedUsageCount: result.publishedUsageCount,
        candidateCount: result.candidateCount,
        projectionCount: result.projectionCount,
      },
      "publish-scan.done",
    );

    // 发布完成后立即触发一次「仅留存清理」：把该店超出「最近 N 次」的 scan_result_* 删掉。
    // 只靠每日 02:00 UTC 的 cleanup 在单日高频扫描下会失效
    // （2026-12-09 事故：一天内 10 次扫描累积 130MB 明细 + 70MB staging，撑满 434MB 卷）。
    // 用 retention 模式而非 full：过期草稿 / 审计日志 / 失败 attempt / webhook 事件
    // 都是按天维护性质的，没必要跟着每次扫描放大十几倍。
    // 入队失败不影响发布结果，由每日 cleanup 兜底。
    try {
      await enqueueCleanup({ source: "post-publish", mode: "retention" });
    } catch (cleanupError: unknown) {
      logger.warn(
        { err: cleanupError instanceof Error ? cleanupError.message : String(cleanupError) },
        "publish-scan.cleanup-enqueue.failed",
      );
    }

    return result;
  } catch (error) {
    await publishFlowDependencies.releaseLockByType(data.shopId, "SCAN");

    const causeMessage = error instanceof Error ? error.message : String(error);
    const publishErrorMessage = `[PUBLISH_FAILED] ${causeMessage}`;

    logger.error(
      {
        ...data,
        err: causeMessage,
        stack: error instanceof Error ? error.stack : undefined,
        // 出现该日志时，扫描的分析阶段已全部完成，失败仅发生在结果发布阶段
        note: "derive 已全部完成，失败发生在发布落库阶段",
      },
      "publish-scan.failed",
    );

    // 发布失败原因必须落库并透出到进度消息：原先只置 FAILED + 通用文案，
    // 前端仅显示「扫描失败，请检查或重试」，230/230 全部分析完成却报失败时无从判断原因。
    await recordScanJobError(data.scanJobId, publishErrorMessage);
    await setScanProgressStatus(
      data.scanJobId,
      "FAILED",
      SCAN_PHASE.FAILED,
      `扫描结果发布失败：${causeMessage}`,
    );

    throw error;
  }
}
