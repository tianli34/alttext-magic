/**
 * File: server/modules/scan/catalog/parse-bulk.service.ts
 * Purpose: parse_bulk_to_staging 作业的业务编排（worker 处理器仅薄壳调用本模块）。
 *
 * 流程:
 * 1. 从 scan_task_attempt 读取 bulkResultUrl
 * 2. 根据 resourceType 选择对应的 parser callback
 * 3. 调用通用流式 NDJSON 解析器（fetch → 逐行解析 → 批量 flush）
 * 4. flush 回调将 staging 行写入数据库
 * 5. 更新 attempt 的 parsedRows 和状态、Redis 进度
 * 6. 投递 derive job；失败时按分类决定重试（回退 PENDING 重新入列 scan_start）或终态收敛
 */
import { createLogger } from "../../../utils/logger";
import prisma from "../../../db/prisma.server";
import type { ParseBulkJobData } from "../../../queues/parse-bulk.queue";
import { streamNdjsonFromUrl } from "./parsers/ndjson-stream-parser";
import { createArticleRowHandler } from "./parsers/article.parser";
import { createCollectionRowHandler } from "./parsers/collection.parser";
import { createFilesRowHandler } from "./parsers/files.parser";
import { createProductMediaRowHandler } from "./parsers/product-media.parser";
import {
  flushArticleStaging,
  flushCollectionStaging,
  flushMediaFileStaging,
  flushProductMediaStaging,
  countStagingRows,
  countMediaImages,
} from "./staging.service";
import { enqueueDeriveScan } from "../../../queues/derive-scan.queue";
import type { ProductMediaFlushItem } from "./parsers/staging.types";
import type { ScanResourceType, ScanTaskAttemptStatus } from "@prisma/client";
import { enqueueScanStart } from "../../../queues/scan-start.queue";
import { markScanTaskFailed, resetScanTaskToPendingForRetry } from "./scan-task.service";
import { reconcileScanJobLifecycle } from "./scan-lifecycle.service";
import {
  updateScanProgressPhase,
  addScanTotalImages,
  addScanResourceTotalImages,
  touchScanProgress,
} from "../../../sse/progress-publisher";
import {
  loadActiveDecorativeTargetKeys,
  recordLiveAltBatch,
} from "./live-alt-stats.service";
import { SCAN_PHASE } from "../scan.constants";

const logger = createLogger({ module: "parse-bulk-service" });

type ParseFailureCategory =
  | "BULK_URL_EXPIRED"
  | "BULK_URL_NOT_FOUND"
  | "BULK_DOWNLOAD_TIMEOUT"
  | "BULK_DOWNLOAD_FETCH_FAILED"
  | "PARSE_FATAL";

interface ParseAttemptRecord {
  id: string;
  scanTaskId: string;
  status: ScanTaskAttemptStatus;
  bulkResultUrl: string | null;
  attemptNo: number;
  scanTask: {
    resourceType: ScanResourceType;
    maxParseAttempts: number;
    status: "PENDING" | "RUNNING" | "SUCCESS" | "FAILED";
    successfulAttemptId: string | null;
  };
}

interface ParseBulkServiceDependencies {
  findAttempt(scanTaskAttemptId: string): Promise<ParseAttemptRecord | null>;
  markAttemptParsing(scanTaskAttemptId: string): Promise<void>;
  parseByResourceType(
    shopId: string,
    scanTaskAttemptId: string,
    resourceType: ScanResourceType,
    bulkResultUrl: string,
    scanJobId: string,
  ): Promise<void>;
  countStagingRows(
    scanTaskAttemptId: string,
    resourceType: ScanResourceType,
  ): Promise<number>;
  countMediaImages(
    scanTaskAttemptId: string,
    resourceType: ScanResourceType,
  ): Promise<number>;
  markAttemptSuccess(input: {
    scanTaskAttemptId: string;
    parsedRows: number;
    totalImages: number;
    finishedAt: Date;
  }): Promise<void>;
  markAttemptFailed(input: {
    scanTaskAttemptId: string;
    errorMessage: string;
    finishedAt: Date;
  }): Promise<void>;
  enqueueDeriveScan: typeof enqueueDeriveScan;
  markScanTaskFailed: typeof markScanTaskFailed;
  resetScanTaskToPendingForRetry: typeof resetScanTaskToPendingForRetry;
  enqueueScanStartRetry(input: {
    shopId: string;
    scanJobId: string;
  }): Promise<void>;
  reconcileScanJobLifecycle: typeof reconcileScanJobLifecycle;
}

const defaultDependencies: ParseBulkServiceDependencies = {
  async findAttempt(scanTaskAttemptId) {
    return prisma.scanTaskAttempt.findUnique({
      where: { id: scanTaskAttemptId },
      select: {
        id: true,
        scanTaskId: true,
        status: true,
        bulkResultUrl: true,
        attemptNo: true,
        scanTask: {
          select: {
            resourceType: true,
            maxParseAttempts: true,
            status: true,
            successfulAttemptId: true,
          },
        },
      },
    });
  },
  async markAttemptParsing(scanTaskAttemptId) {
    await prisma.scanTaskAttempt.update({
      where: { id: scanTaskAttemptId },
      data: { status: "PARSING" },
    });
  },
  parseByResourceType,
  countStagingRows,
  countMediaImages,
  async markAttemptSuccess(input) {
    await prisma.scanTaskAttempt.update({
      where: { id: input.scanTaskAttemptId },
      data: {
        status: "SUCCESS",
        parsedRows: input.parsedRows,
        totalImages: input.totalImages,
        finishedAt: input.finishedAt,
        lastParseError: null,
      },
    });
  },
  async markAttemptFailed(input) {
    await prisma.scanTaskAttempt.update({
      where: { id: input.scanTaskAttemptId },
      data: {
        status: "FAILED",
        lastParseError: input.errorMessage,
        finishedAt: input.finishedAt,
      },
    });
  },
  enqueueDeriveScan,
  markScanTaskFailed,
  resetScanTaskToPendingForRetry,
  async enqueueScanStartRetry({ shopId, scanJobId }) {
    // 重试提交交由 scan_start 作业统一负责: 读取 scanJob 的 scopeFlags 后入列
    const scanJob = await prisma.scanJob.findUnique({
      where: { id: scanJobId },
      select: { scopeFlags: true },
    });
    await enqueueScanStart({
      shopId,
      scanJobId,
      scopeFlags: (scanJob?.scopeFlags ?? {}) as Record<string, boolean>,
    });
  },
  reconcileScanJobLifecycle,
};

const parseBulkServiceDependencies: ParseBulkServiceDependencies = {
  ...defaultDependencies,
};

export function setParseBulkServiceDependenciesForTests(
  overrides: Partial<ParseBulkServiceDependencies>,
): void {
  Object.assign(parseBulkServiceDependencies, overrides);
}

export function resetParseBulkServiceDependenciesForTests(): void {
  Object.assign(parseBulkServiceDependencies, defaultDependencies);
}

/**
 * 处理 parse_bulk_to_staging Job。
 *
 * @param data - Job 数据（shopId, scanJobId, scanTaskId, scanTaskAttemptId）
 */
export async function processParseBulk(
  data: ParseBulkJobData,
): Promise<void> {
  const { shopId, scanJobId, scanTaskId, scanTaskAttemptId } = data;

  const jobLogger = logger.withContext({
    shop_domain: shopId,
    batch_id: scanJobId,
    job_item_id: scanTaskAttemptId,
  });

  jobLogger.info({ shopId, scanTaskId, scanTaskAttemptId }, "parse-bulk.start");

  // 1. 读取 attempt 信息，获取 bulkResultUrl 和 resourceType
  const attempt = await parseBulkServiceDependencies.findAttempt(scanTaskAttemptId);

  if (!attempt) {
    throw new Error(`ScanTaskAttempt not found: ${scanTaskAttemptId}`);
  }

  if (
    attempt.status === "SUCCESS" &&
    attempt.scanTask.successfulAttemptId === scanTaskAttemptId
  ) {
    jobLogger.warn(
      {
        attemptId: scanTaskAttemptId,
        status: attempt.status,
        taskStatus: attempt.scanTask.status,
        successfulAttemptId: attempt.scanTask.successfulAttemptId,
      },
      "parse-bulk.attempt-already-derived",
    );
    return;
  }

  if (attempt.status === "SUCCESS") {
    await parseBulkServiceDependencies.enqueueDeriveScan({
      shopId,
      scanJobId,
      scanTaskId,
      scanTaskAttemptId,
    });

    jobLogger.info(
      { shopId, scanTaskId, scanTaskAttemptId },
      "parse-bulk.derive-reenqueued",
    );

    return;
  }

  // 断点续跑：容器/worker 被 OOM(或平台 SIGKILL) 中断时，attempt 会停留在 PARSING。
  // BullMQ 会把被中断的作业重投回来，但若按「非 READY_TO_PARSE 一律跳过」处理，
  // attempt 就永远停在 PARSING、没有任何作业再驱动它，只能等 scan-timeout 在 10 分钟后
  // 把整单判为失败（2026-12-08 19:14 生产 job cmxelq5ct000b16qg2wtquuhh 的实际链路：
  // worker 三次 oom_kill → 11:14:50 两次重投 → 均 attempt-not-ready 直接 return → 超时）。
  //
  // 允许重入的依据：staging 写入全部为 `createMany({ skipDuplicates: true })`，
  // 重复解析同一份 bulk 结果幂等；行数与图片数在解析结束后由 countStagingRows /
  // countMediaImages 重新统计，不会重复累加。
  //
  // 仅在任务仍处于 RUNNING 时续跑：任务已被判失败（如超时收敛）后不得复活。
  const resumableFromParsing =
    attempt.status === "PARSING" && attempt.scanTask.status === "RUNNING";

  if (attempt.status !== "READY_TO_PARSE" && !resumableFromParsing) {
    jobLogger.warn(
      {
        attemptId: scanTaskAttemptId,
        status: attempt.status,
        taskStatus: attempt.scanTask.status,
      },
      "parse-bulk.attempt-not-ready",
    );
    return;
  }

  if (resumableFromParsing) {
    jobLogger.warn(
      {
        scanTaskAttemptId,
        resourceType: attempt.scanTask.resourceType,
        attemptNo: attempt.attemptNo,
      },
      "parse-bulk.resume-after-interruption",
    );
  }

  if (!attempt.bulkResultUrl) {
    throw new Error(
      `ScanTaskAttempt ${scanTaskAttemptId} has no bulkResultUrl`,
    );
  }

  const resourceType = attempt.scanTask.resourceType as ScanResourceType;

  // 2. 标记 attempt 为 PARSING
  await parseBulkServiceDependencies.markAttemptParsing(scanTaskAttemptId);

  // 更新 Redis 进度阶段为 parsing
  await updateScanProgressPhase(
    scanJobId,
    SCAN_PHASE.PARSING,
    `正在解析 ${resourceType} 数据…`,
  );

  try {
    // 3. 根据资源类型选择 parser 并执行流式解析
    await parseBulkServiceDependencies.parseByResourceType(
      shopId,
      scanTaskAttemptId,
      resourceType,
      attempt.bulkResultUrl,
      scanJobId,
    );

    // 4. 统计已写入行数 + 图片（原料）总数
    const parsedRows = await parseBulkServiceDependencies.countStagingRows(
      scanTaskAttemptId,
      resourceType,
    );
    const totalImages = await parseBulkServiceDependencies.countMediaImages(
      scanTaskAttemptId,
      resourceType,
    );
    const finishedAt = new Date();

    // 5. 累加图片总数到 Redis 进度（供图片级百分比使用）
    await addScanTotalImages(scanJobId, totalImages);
    // 5.1 按资源类型累加图片总数（供每类独立进度条使用）
    await addScanResourceTotalImages(scanJobId, resourceType, totalImages);

    // 6. 标记 attempt 为 SUCCESS
    await parseBulkServiceDependencies.markAttemptSuccess({
      scanTaskAttemptId,
      parsedRows,
      totalImages,
      finishedAt,
    });

    jobLogger.info(
      { shopId, scanTaskId, scanTaskAttemptId, resourceType, parsedRows },
      "parse-bulk.success",
    );

    // 6. 投递 derive job（staging → 候选目标推导）
    await parseBulkServiceDependencies.enqueueDeriveScan({
      shopId,
      scanJobId,
      scanTaskId,
      scanTaskAttemptId,
    });

    jobLogger.info(
      { shopId, scanTaskId, scanTaskAttemptId },
      "parse-bulk.derive-enqueued",
    );
  } catch (error) {
    const failure = classifyParseFailure(error);
    const finishedAt = new Date();
    const errorMessage = `[${failure.category}] ${failure.message}`;

    await parseBulkServiceDependencies.markAttemptFailed({
      scanTaskAttemptId,
      errorMessage,
      finishedAt,
    });

    jobLogger.error(
      {
        shopId,
        scanJobId,
        scanTaskId,
        scanTaskAttemptId,
        resourceType,
        attemptNo: attempt.attemptNo,
        maxParseAttempts: attempt.scanTask.maxParseAttempts,
        errorCategory: failure.category,
        error: failure.message,
        retryable: failure.retryable,
      },
      "parse-bulk.error",
    );

    if (
      failure.retryable &&
      attempt.attemptNo < attempt.scanTask.maxParseAttempts
    ) {
      // 重试不直接重新提交 bulk query: 回退 PENDING 后交由 scan_start 作业
      // 统一负责提交与槽位调度(其内部含终态收敛 reconcileScanJobLifecycle)
      await parseBulkServiceDependencies.resetScanTaskToPendingForRetry({
        scanTaskId,
      });

      await parseBulkServiceDependencies.enqueueScanStartRetry({
        shopId,
        scanJobId,
      });

      jobLogger.warn(
        {
          shopId,
          scanJobId,
          scanTaskId,
          scanTaskAttemptId,
          previousAttemptNo: attempt.attemptNo,
          nextAttemptNo: attempt.attemptNo + 1,
          maxParseAttempts: attempt.scanTask.maxParseAttempts,
          errorCategory: failure.category,
        },
        "parse-bulk.retry-requeued-scan-start",
      );

      return;
    }

    await parseBulkServiceDependencies.markScanTaskFailed({
      scanTaskId,
      errorMessage,
      finishedAt,
    });
    await parseBulkServiceDependencies.reconcileScanJobLifecycle({ scanJobId, shopId });
  }
}

function classifyParseFailure(error: unknown): {
  category: ParseFailureCategory;
  message: string;
  retryable: boolean;
} {
  const rawMessage = error instanceof Error ? error.message : String(error);
  const message = rawMessage.trim().length > 0 ? rawMessage.trim() : "Unknown parse error";
  const normalizedMessage = message.toLowerCase();

  if (
    normalizedMessage.includes("403") ||
    normalizedMessage.includes("forbidden") ||
    normalizedMessage.includes("expired")
  ) {
    return {
      category: "BULK_URL_EXPIRED",
      message,
      retryable: true,
    };
  }

  if (
    normalizedMessage.includes("404") ||
    normalizedMessage.includes("not found")
  ) {
    return {
      category: "BULK_URL_NOT_FOUND",
      message,
      retryable: true,
    };
  }

  if (
    normalizedMessage.includes("timeout") ||
    normalizedMessage.includes("timed out") ||
    normalizedMessage.includes("abort")
  ) {
    return {
      category: "BULK_DOWNLOAD_TIMEOUT",
      message,
      retryable: true,
    };
  }

  if (
    normalizedMessage.includes("fetch failed") ||
    normalizedMessage.includes("response body is null") ||
    normalizedMessage.includes("econnreset") ||
    normalizedMessage.includes("enotfound") ||
    normalizedMessage.includes("socket hang up")
  ) {
    return {
      category: "BULK_DOWNLOAD_FETCH_FAILED",
      message,
      retryable: true,
    };
  }

  return {
    category: "PARSE_FATAL",
    message,
    retryable: false,
  };
}

/* ------------------------------------------------------------------ */
/*  按资源类型分发解析                                                   */
/* ------------------------------------------------------------------ */

async function parseByResourceType(
  shopId: string,
  scanTaskAttemptId: string,
  resourceType: ScanResourceType,
  bulkResultUrl: string,
  scanJobId: string,
): Promise<void> {
  // 解析期实时统计：装饰性目标键每个 attempt 读一次，逐批比对即可
  const decorativeKeys = await loadDecorativeKeysSafely(shopId, scanJobId);

  // 解析阶段心跳：每 flush 一批（500 行）刷新一次 Redis updatedAt。
  // scan-timeout 兜底以 updatedAt 判断作业是否还在推进，大店铺解析可能远超 10 分钟，
  // 没有心跳会被误判卡死。心跳失败只记日志，不影响解析主链路。
  let flushedRows = 0;
  const heartbeat = async (batchRowCount: number): Promise<void> => {
    flushedRows += batchRowCount;
    try {
      await touchScanProgress(
        scanJobId,
        `正在解析 ${resourceType} 数据…（已处理 ${flushedRows} 行）`,
      );
    } catch (error) {
      logger.warn(
        {
          shopId,
          scanJobId,
          scanTaskAttemptId,
          resourceType,
          flushedRows,
          err: error instanceof Error ? error.message : String(error),
        },
        "parse-bulk.heartbeat-failed",
      );
    }
  };

  switch (resourceType) {
    case "ARTICLE_IMAGE": {
      const handler = createArticleRowHandler();
      await streamNdjsonFromUrl(bulkResultUrl, {
        batchSize: 500,
        handleRow: handler,
        onFlush: async (rows) => {
          await flushArticleStaging(shopId, scanTaskAttemptId, rows);
          await recordLiveAltBatch({
            scanJobId,
            batch: { resourceType, rows },
            decorativeKeys,
          });
          await heartbeat(rows.length);
        },
        onProgress: (stats) => {
          logger.debug(
            {
              shopId,
              scanTaskAttemptId,
              resourceType,
              totalLines: stats.totalLines,
              flushedBatches: stats.flushedBatches,
            },
            "parse-bulk.article.progress",
          );
        },
      });
      break;
    }

    case "COLLECTION_IMAGE": {
      const handler = createCollectionRowHandler();
      await streamNdjsonFromUrl(bulkResultUrl, {
        batchSize: 500,
        handleRow: handler,
        onFlush: async (rows) => {
          await flushCollectionStaging(shopId, scanTaskAttemptId, rows);
          await recordLiveAltBatch({
            scanJobId,
            batch: { resourceType, rows },
            decorativeKeys,
          });
          await heartbeat(rows.length);
        },
      });
      break;
    }

    case "FILES": {
      const handler = createFilesRowHandler();
      await streamNdjsonFromUrl(bulkResultUrl, {
        batchSize: 500,
        handleRow: handler,
        onFlush: async (rows) => {
          await flushMediaFileStaging(shopId, scanTaskAttemptId, rows);
          await recordLiveAltBatch({
            scanJobId,
            batch: { resourceType, rows },
            decorativeKeys,
          });
          await heartbeat(rows.length);
        },
      });
      break;
    }

    case "PRODUCT_MEDIA": {
      const pmHandler = createProductMediaRowHandler();
      await streamNdjsonFromUrl<ProductMediaFlushItem>(bulkResultUrl, {
        batchSize: 500,
        handleRow: pmHandler.handleRow,
        onFlush: async (rows) => {
          await flushProductMediaStaging(shopId, scanTaskAttemptId, rows);
          await recordLiveAltBatch({
            scanJobId,
            batch: { resourceType, rows },
            decorativeKeys,
          });
          await heartbeat(rows.length);
        },
        onProgress: (stats) => {
          logger.debug(
            {
              shopId,
              scanTaskAttemptId,
              resourceType,
              totalLines: stats.totalLines,
              flushedBatches: stats.flushedBatches,
              cachedProducts: pmHandler.getProductCache().size,
            },
            "parse-bulk.product-media.progress",
          );
        },
      });
      pmHandler.dispose();
      break;
    }

    default:
      throw new Error(`Unsupported resourceType: ${resourceType}`);
  }
}

/**
 * 读取装饰性目标键，失败时降级为空集合。
 *
 * 实时统计只影响扫描期饼图的分母/分子，读失败不应中断解析；
 * 降级后装饰性图片会被暂时计入「缺 Alt」，扫描结束后由已发布口径纠正。
 */
async function loadDecorativeKeysSafely(
  shopId: string,
  scanJobId: string,
): Promise<ReadonlySet<string>> {
  try {
    return await loadActiveDecorativeTargetKeys(shopId);
  } catch (error) {
    logger.warn(
      {
        shopId,
        scanJobId,
        err: error instanceof Error ? error.message : String(error),
      },
      "parse-bulk.decorative-keys-failed",
    );
    return new Set();
  }
}
