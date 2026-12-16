/**
 * File: server/modules/scan/catalog/publish-reaper.service.ts
 * Purpose: 收敛「derive 已终态但 publish 永远停在 PENDING」的僵尸扫描作业。
 *
 * 背景（2026-12-16 生产事故）：worker 内存受限时在 publish 阶段被 OOM 杀掉，
 * BullMQ 将任务判为 `job stalled more than allowable limit` 且作为 UnrecoverableError
 * 直接进 failed（不重试）。此时 scan_job.status 已是 SUCCESS，publishStatus 仍是
 * PENDING，Redis 进度 phase 停在 publish，于是：
 *   - scan_job 永远没有 PUBLISHED / NOT_PUBLISHED 终态；
 *   - 前端刷新后读到 phase=publish，一直显示「扫描中」；
 *   - /api/dashboard/process 被 PENDING 记录挡住。
 *
 * 处理策略：
 *   1. 若该店铺已有更新的扫描发布成功（发布快照已覆盖旧结果）→ 旧作业标记
 *      NOT_PUBLISHED 并补写 done 进度；
 *   2. 队列作业仍在排队/执行 → 跳过；
 *   3. 队列作业丢失或 stalled 失败 → 移除失败记录后重新入队（最多重试
 *      MAX_PUBLISH_RECOVERY_ATTEMPTS 次，用 Redis 计数防无限循环）；
 *   4. 超过重试上限 → 标记 NOT_PUBLISHED + 错误信息 + failed 进度，让页面退出扫描态。
 */
import {
  ScanJobPublishStatus,
  ScanJobStatus,
} from "@prisma/client";
import prisma from "../../../db/prisma.server";
import { createLogger } from "../../../utils/logger";
import {
  enqueuePublishScanResult,
  getPublishScanQueueJobSnapshot,
  removePublishScanQueueJob,
  type PublishScanJobData,
  type PublishScanQueueJobSnapshot,
} from "../../../queues/publish-scan.queue";
import { queueConnection } from "../../../queues/connection";
import {
  setScanProgressStatus,
  updateScanProgressPhase,
} from "../../../sse/progress-publisher";
import { SCAN_PHASE, type ScanPhase } from "../scan.constants";

const logger = createLogger({ module: "publish-reaper" });

/** 正常 publish 的宽限期：finishedAt 超过该时长仍 PENDING 才视为可疑 */
export const DEFAULT_PUBLISH_REAPER_THRESHOLD_MS = 2 * 60 * 1000;
/** 单个 scanJob 最多自动重排队的次数，防止 publish 持续崩溃导致无限循环 */
export const MAX_PUBLISH_RECOVERY_ATTEMPTS = 3;

const PUBLISH_REAPER_SWEEP_LIMIT = 50;
const RECOVERY_COUNTER_TTL_SECONDS = 60 * 60;
const RECOVERY_COUNTER_KEY_PREFIX = "publish-scan:recovery";
const SCAN_JOB_ERROR_MAX_LENGTH = 500;

/** 队列中仍在等待/执行的状态：这些不算僵尸，跳过 */
const IN_FLIGHT_QUEUE_STATES = new Set([
  "active",
  "waiting",
  "delayed",
  "prioritized",
  "waiting-children",
]);

export interface PublishReaperResult {
  checkedCount: number;
  supersededCount: number;
  requeuedCount: number;
  skippedActiveCount: number;
  abandonedCount: number;
  errorCount: number;
}

interface PendingPublishJob {
  id: string;
  shopId: string;
  status: string;
  finishedAt: Date;
  startedAt: Date;
}

interface PublishReaperDependencies {
  findStalePendingJobs(options: {
    cutoff: Date;
    limit: number;
  }): Promise<PendingPublishJob[]>;
  hasNewerPublishedJob(input: {
    shopId: string;
    excludeScanJobId: string;
    finishedAt: Date;
  }): Promise<boolean>;
  markSuperseded(scanJobId: string): Promise<number>;
  markAbandoned(scanJobId: string, errorMessage: string): Promise<number>;
  getQueueJobSnapshot(scanJobId: string): Promise<PublishScanQueueJobSnapshot>;
  removePublishJob(scanJobId: string): Promise<void>;
  enqueuePublishScanResult(data: PublishScanJobData): Promise<void>;
  incrementRecoveryCount(scanJobId: string): Promise<number>;
  updateScanProgressPhase(
    scanJobId: string,
    phase: ScanPhase,
    message?: string,
  ): Promise<void>;
  setScanProgressStatus(
    scanJobId: string,
    status: string,
    phase?: ScanPhase,
    messageOverride?: string,
  ): Promise<void>;
}

/** 判断 BullMQ 失败原因是否为 stalled 检测（worker 被杀/失联），而非业务异常 */
export function isStalledPublishJobFailure(reason: string | null): boolean {
  if (!reason) {
    return false;
  }
  return reason.toLowerCase().includes("stalled");
}

const defaultPublishReaperDependencies: PublishReaperDependencies = {
  async findStalePendingJobs({ cutoff, limit }) {
    return prisma.scanJob.findMany({
      where: {
        status: {
          in: [ScanJobStatus.SUCCESS, ScanJobStatus.PARTIAL_SUCCESS],
        },
        publishStatus: ScanJobPublishStatus.PENDING,
        // 明确失败过的发布（catch 已写 error）不自动重排
        error: null,
        finishedAt: { lte: cutoff },
      },
      orderBy: { finishedAt: "asc" },
      take: limit,
      select: {
        id: true,
        shopId: true,
        status: true,
        finishedAt: true,
        startedAt: true,
      },
    }) as Promise<PendingPublishJob[]>;
  },

  async hasNewerPublishedJob({ shopId, excludeScanJobId, finishedAt }) {
    const newer = await prisma.scanJob.findFirst({
      where: {
        shopId,
        id: { not: excludeScanJobId },
        status: {
          in: [ScanJobStatus.SUCCESS, ScanJobStatus.PARTIAL_SUCCESS],
        },
        publishStatus: ScanJobPublishStatus.PUBLISHED,
        publishedAt: { gt: finishedAt },
      },
      select: { id: true },
    });
    return newer !== null;
  },

  async markSuperseded(scanJobId) {
    const result = await prisma.scanJob.updateMany({
      where: {
        id: scanJobId,
        publishStatus: ScanJobPublishStatus.PENDING,
        status: {
          in: [ScanJobStatus.SUCCESS, ScanJobStatus.PARTIAL_SUCCESS],
        },
      },
      data: { publishStatus: ScanJobPublishStatus.NOT_PUBLISHED },
    });
    return result.count;
  },

  async markAbandoned(scanJobId, errorMessage) {
    const result = await prisma.scanJob.updateMany({
      where: {
        id: scanJobId,
        publishStatus: ScanJobPublishStatus.PENDING,
      },
      data: {
        publishStatus: ScanJobPublishStatus.NOT_PUBLISHED,
        error: errorMessage.slice(0, SCAN_JOB_ERROR_MAX_LENGTH),
      },
    });
    return result.count;
  },

  getQueueJobSnapshot: getPublishScanQueueJobSnapshot,
  removePublishJob: removePublishScanQueueJob,
  enqueuePublishScanResult,

  async incrementRecoveryCount(scanJobId) {
    const key = `${RECOVERY_COUNTER_KEY_PREFIX}:${scanJobId}`;
    const count = await queueConnection.incr(key);
    await queueConnection.expire(key, RECOVERY_COUNTER_TTL_SECONDS);
    return count;
  },

  updateScanProgressPhase(scanJobId, phase, message) {
    return updateScanProgressPhase(scanJobId, phase, message);
  },

  setScanProgressStatus(scanJobId, status, phase, message) {
    return setScanProgressStatus(scanJobId, status, phase, message);
  },
};

const publishReaperDependencies: PublishReaperDependencies = {
  ...defaultPublishReaperDependencies,
};

export function setPublishReaperDependenciesForTests(
  overrides: Partial<PublishReaperDependencies>,
): void {
  Object.assign(publishReaperDependencies, overrides);
}

export function resetPublishReaperDependenciesForTests(): void {
  Object.assign(publishReaperDependencies, defaultPublishReaperDependencies);
}

/**
 * 巡检僵尸 publish 作业并收敛。
 *
 * @param options.now 当前时间（测试注入）
 * @param options.thresholdMs finishedAt 后多久仍 PENDING 才处理
 * @param options.limit 单轮最多处理条数
 */
export async function reapStalePublishJobs(options?: {
  now?: Date;
  thresholdMs?: number;
  limit?: number;
}): Promise<PublishReaperResult> {
  const now = options?.now ?? new Date();
  const thresholdMs =
    options?.thresholdMs ?? DEFAULT_PUBLISH_REAPER_THRESHOLD_MS;
  const limit = options?.limit ?? PUBLISH_REAPER_SWEEP_LIMIT;
  const cutoff = new Date(now.getTime() - thresholdMs);

  const staleJobs =
    await publishReaperDependencies.findStalePendingJobs({ cutoff, limit });

  const result: PublishReaperResult = {
    checkedCount: staleJobs.length,
    supersededCount: 0,
    requeuedCount: 0,
    skippedActiveCount: 0,
    abandonedCount: 0,
    errorCount: 0,
  };

  for (const job of staleJobs) {
    try {
      // 1. 已有更新的发布结果覆盖该店铺 → 旧任务不再发布，直接收敛
      const superseded =
        await publishReaperDependencies.hasNewerPublishedJob({
          shopId: job.shopId,
          excludeScanJobId: job.id,
          finishedAt: job.finishedAt,
        });
      if (superseded) {
        const changed = await publishReaperDependencies.markSuperseded(job.id);
        if (changed > 0) {
          await publishReaperDependencies.setScanProgressStatus(
            job.id,
            job.status,
            SCAN_PHASE.DONE,
            "扫描完成（已有更新的发布结果）",
          );
          result.supersededCount += 1;
          logger.info(
            {
              scanJobId: job.id,
              shopId: job.shopId,
              finishedAt: job.finishedAt,
            },
            "publish-reaper.superseded-marked",
          );
        }
        continue;
      }

      // 2. 队列仍在执行/排队 → 不动
      const snapshot =
        await publishReaperDependencies.getQueueJobSnapshot(job.id);
      if (snapshot.state !== null && IN_FLIGHT_QUEUE_STATES.has(snapshot.state)) {
        result.skippedActiveCount += 1;
        continue;
      }

      if (snapshot.state === "completed") {
        // 队列已完成但 DB 仍 PENDING：不应发生；跳过避免重复发布
        result.skippedActiveCount += 1;
        logger.warn(
          { scanJobId: job.id, shopId: job.shopId },
          "publish-reaper.completed-but-pending-skipped",
        );
        continue;
      }

      if (
        snapshot.state === "failed" &&
        !isStalledPublishJobFailure(snapshot.failedReason)
      ) {
        // 真实业务异常：catch 已写 scan_job.error，不自动重排（下一轮候选查询也会被 error 过滤）
        result.skippedActiveCount += 1;
        logger.warn(
          {
            scanJobId: job.id,
            shopId: job.shopId,
            failedReason: snapshot.failedReason,
          },
          "publish-reaper.real-failure-skipped",
        );
        continue;
      }

      // 3. 作业丢失或 stalled 失败 → 计次后重排/放弃
      const attempts =
        await publishReaperDependencies.incrementRecoveryCount(job.id);
      if (attempts > MAX_PUBLISH_RECOVERY_ATTEMPTS) {
        const errorMessage =
          `[PUBLISH_FAILED] 发布任务连续中断 ${MAX_PUBLISH_RECOVERY_ATTEMPTS} 次，已停止自动重试`;
        const changed = await publishReaperDependencies.markAbandoned(
          job.id,
          errorMessage,
        );
        if (changed > 0) {
          await publishReaperDependencies.setScanProgressStatus(
            job.id,
            "FAILED",
            SCAN_PHASE.FAILED,
            "扫描结果发布失败：发布任务连续中断",
          );
          result.abandonedCount += 1;
          logger.error(
            {
              scanJobId: job.id,
              shopId: job.shopId,
              attempts,
              finishedAt: job.finishedAt,
            },
            "publish-reaper.abandoned",
          );
        }
        continue;
      }

      if (snapshot.state === "failed") {
        await publishReaperDependencies.removePublishJob(job.id);
      }

      await publishReaperDependencies.updateScanProgressPhase(
        job.id,
        SCAN_PHASE.PUBLISH,
        "正在重新发布扫描结果…",
      );
      await publishReaperDependencies.enqueuePublishScanResult({
        shopId: job.shopId,
        scanJobId: job.id,
      });
      result.requeuedCount += 1;
      logger.warn(
        {
          scanJobId: job.id,
          shopId: job.shopId,
          previousQueueState: snapshot.state,
          failedReason: snapshot.failedReason,
          recoveryAttempt: attempts,
          finishedAt: job.finishedAt,
        },
        "publish-reaper.requeued",
      );
    } catch (error) {
      result.errorCount += 1;
      logger.error(
        {
          scanJobId: job.id,
          shopId: job.shopId,
          err: error instanceof Error ? error.message : String(error),
        },
        "publish-reaper.item-failed",
      );
    }
  }

  return result;
}
