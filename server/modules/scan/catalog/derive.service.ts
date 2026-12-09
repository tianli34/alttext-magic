/**
 * File: server/modules/scan/catalog/derive.service.ts
 * Purpose: 将 staging attempt 推导为待发布结果层 `scan_result_target` / `scan_result_usage`。
 *
 * 设计要点:
 * - derive 只消费单个成功 attempt 的 staging 数据
 * - `FILE_ALT` 需要在 `PRODUCT_MEDIA` / `FILES` 间共享 target，但 usage 需分别保留
 * - 按唯一键批量 upsert 保证重复执行稳定（每块 3 次往返，与行数无关，见 persistDerivedResults）
 * - 若同一 `FILE_ALT` 出现字段冲突，记录告警并按“非空优先、当前写入胜出”合并
 * - 无图片的项一律不产出 target / usage：解析器已跳过无图行，此处再做一层兜底，
 *   覆盖「改动前就已写入 staging 的无图行」（例如运行中重试的旧 attempt）
 */
import { Prisma } from "@prisma/client";
import type {
  AltPlane,
  ImageUsageType,
  ScanResourceType,
  ScanTaskAttemptStatus,
  ScanTaskStatus,
} from "@prisma/client";
import prisma from "../../../db/prisma.server";
import { createLogger } from "../../../utils/logger";
import { isHeapProbeEnabled, sampleHeap } from "../../../utils/heap-sample";
import { chunkArray, withLongTransaction } from "../../../utils/chunked-transaction";
import {
  buildResultTargetUpdateQuery,
  buildResultUsageUpdateQuery,
} from "./derive-batch.sql";

const logger = createLogger({ module: "derive-service" });

const DEFAULT_LOCALE = "default";

/**
 * derive 阶段堆占用采样日志。
 *
 * 用途：定位 worker 堆峰值是否落在 derive。derive 的三段各有独立内存特征——
 * `start` 是进入前的基线，`staging-loaded` 是「五个 staging 表全量 findMany +
 * 全量 targets/usages 数组构造完成」的瞬时占用，`persisted` 是落库结束后的残留。
 * 若 worker 因 `Reached heap limit` 崩溃，最后一条日志落在哪一段就说明峰值在哪一段。
 */
function logDeriveHeap(
  phase: "start" | "staging-loaded" | "persisted",
  extra: Record<string, unknown>,
): void {
  if (!isHeapProbeEnabled()) {
    return;
  }
  logger.info({ phase, ...sampleHeap(), ...extra }, "derive.heap-sample");
}

/**
 * persist 阶段的细粒度堆探针。
 *
 * 由来（2026-12-09）：上一轮打点只能把峰值夹在 `staging-loaded` 与 `persisted` 之间，
 * 实测该区间涨了约 28MB，但区间内有三个性质完全不同的分配源，无法区分：
 *   1) 全量 targets / usages 数组与去重 Map 的常驻 —— 但 `staging-loaded` 采样已包含它们，
 *      若增量为 0 则可排除；
 *   2) `chunkArray` 切片、`createMany` 的 data 数组、`UPDATE ... FROM (VALUES ...)` 的
 *      参数对象（每行一个 `Prisma.Sql` 实例）—— 这些是**每块新分配**的临时对象；
 *   3) 上述临时对象未被及时回收形成的累积（V8 在 144MB 上限下 GC 更懒）。
 *
 * 探针在每块的「事务前 / 查已有后 / 建缺失后 / SQL 构造后 / 事务后」各打一行，
 * 并带 `deltaMb`（相对上一条采样的增量）。曲线的形状直接区分结论：
 * - 阶梯单调上升且每块增量相近 ⇒ 临时对象累积（GC 懒），峰值随块数线性增长；
 * - 单块内 `sql-built` 突增、`batch-after` 回落 ⇒ 构造开销是瞬时尖峰，可被 GC 回收；
 * - `batch-after` 与 `batch-before` 持平 ⇒ 该块无泄漏。
 */
type PersistHeapPhase =
  | "begin"
  | "batch-before"
  | "after-load-existing"
  | "after-create"
  | "sql-built"
  | "batch-after";

interface PersistHeapProbe {
  log(phase: PersistHeapPhase, extra?: Record<string, unknown>): void;
}

function createPersistHeapProbe(
  context: Record<string, unknown>,
): PersistHeapProbe {
  // 关闭诊断时返回空探针：连采样都不做，省掉每块一次的内存快照
  if (!isHeapProbeEnabled()) {
    return {
      log() {
        /* 诊断未开启，不采样 */
      },
    };
  }

  let prevHeapUsedMb: number | null = null;

  return {
    log(phase, extra) {
      const sample = sampleHeap();
      const deltaMb =
        prevHeapUsedMb === null
          ? 0
          : Math.round((sample.heapUsedMb - prevHeapUsedMb) * 10) / 10;
      prevHeapUsedMb = sample.heapUsedMb;
      logger.info(
        { phase, ...sample, deltaMb, ...context, ...extra },
        "derive.persist-heap-sample",
      );
    },
  };
}

/**
 * 派生结果落库的分块大小。
 *
 * 每块固定 3 次往返（查已有 1 + createMany 1 + 批量 UPDATE 1），与块内行数无关。
 *
 * 取值 200（2026-12-09，原 500）：
 * - 动机是**内存**，不是耗时。生产实测 `after-create` 单块瞬时分配约 +7MB（500 行），
 *   14000 行量级下这一叠加速度叠加在 persist 阶段峰值上；200 行按行数外推约 +2.8MB。
 * - 代价是往返次数：7257 目标 + 7119 usage 由 30 个事务 / 90 次往返变成 73 个 / 219 次，
 *   按线上单次往返约 70ms 估算多花约 9 秒。derive 全流程实测 13.5 分钟（bulk 解析占绝对
 *   多数），这段增量的相对成本可忽略；且块更小意味着 P2028 事务过期时的重做面更小。
 * - 单条 SQL 体积：11 列 × 200 行 ≈ 2200 个绑定参数，远低于 65535 上限。
 *
 * 历史: 原实现逐行 `upsert`（每行 2 次往返），生产 5503 张图的 derive 耗时 13.5 分钟
 * （约 1.1 万次串行往返），并因此触发 scan-timeout 的 10 分钟无进度判定被误杀。
 */
const DERIVE_PERSIST_CHUNK_SIZE = 200;
const FILE_ALT_RESOURCE_TYPES = ["PRODUCT_MEDIA", "FILES"] as const;
type FileAltResourceType = (typeof FILE_ALT_RESOURCE_TYPES)[number];

interface AttemptContext {
  id: string;
  shopId: string;
  scanTaskId: string;
  attemptNo: number;
  status: ScanTaskAttemptStatus;
  scanTask: {
    id: string;
    shopId: string;
    scanJobId: string;
    resourceType: ScanResourceType;
    currentAttemptNo: number;
    status: ScanTaskStatus;
    successfulAttemptId: string | null;
  };
}

interface ExistingFileAltTarget {
  resourceType: ScanResourceType;
  writeTargetId: string;
  currentAltText: string | null;
  previewUrl: string | null;
  displayTitle: string | null;
  displayHandle: string | null;
}

interface FileTargetDraft {
  writeTargetId: string;
  previewUrl: string | null;
  currentAltText: string | null;
  displayTitle: string | null;
  displayHandle: string | null;
}

interface DerivedTargetRecord {
  shopId: string;
  scanJobId: string;
  resourceType: ScanResourceType;
  altPlane: AltPlane;
  writeTargetId: string;
  locale: string;
  displayTitle: string | null;
  displayHandle: string | null;
  previewUrl: string | null;
  currentAltText: string | null;
  currentAltEmpty: boolean;
}

interface DerivedUsageRecord {
  shopId: string;
  scanJobId: string;
  resourceType: ScanResourceType;
  altPlane: AltPlane;
  writeTargetId: string;
  locale: string;
  usageType: ImageUsageType;
  usageId: string;
  title: string | null;
  handle: string | null;
  positionIndex: number | null;
}

export interface DeriveWarning {
  code: "FILE_ALT_FIELD_CONFLICT";
  writeTargetId: string;
  field: "currentAltText" | "previewUrl";
  existingValue: string;
  incomingValue: string;
  existingResourceType: ScanResourceType;
  incomingResourceType: ScanResourceType;
}

export interface DeriveComputationResult {
  targets: DerivedTargetRecord[];
  usages: DerivedUsageRecord[];
  warnings: DeriveWarning[];
}

/**
 * 落库进度快照（供上层刷新 Redis 心跳 / 展示实时进度）。
 *
 * 只描述「已写入多少」，不参与任何结果计算；targets 与 usages 分阶段写入，
 * 因此前者的 completed 会先涨满、后者随后才开始累计。
 */
export interface DerivePersistProgress {
  persistedTargets: number;
  totalTargets: number;
  persistedUsages: number;
  totalUsages: number;
}

export type DerivePersistProgressReporter = (
  progress: DerivePersistProgress,
) => void | Promise<void>;

interface ProductStagingRow {
  productId: string;
  title: string;
  handle: string;
}

interface ProductMediaStagingRow {
  mediaImageId: string;
  parentProductId: string;
  alt: string | null;
  url: string;
  positionIndex: number | null;
}

interface FileStagingRow {
  mediaImageId: string;
  alt: string | null;
  url: string;
}

interface CollectionStagingRow {
  collectionId: string;
  title: string;
  handle: string;
  imageAltText: string | null;
  imageUrl: string | null;
}

interface ArticleStagingRow {
  articleId: string;
  title: string;
  handle: string;
  imageAltText: string | null;
  imageUrl: string | null;
}

interface DerivePersistence {
  findAttemptContext(scanTaskAttemptId: string): Promise<AttemptContext | null>;
  loadProductStaging(scanTaskAttemptId: string): Promise<ProductStagingRow[]>;
  loadProductMediaStaging(scanTaskAttemptId: string): Promise<ProductMediaStagingRow[]>;
  loadFileStaging(scanTaskAttemptId: string): Promise<FileStagingRow[]>;
  loadCollectionStaging(scanTaskAttemptId: string): Promise<CollectionStagingRow[]>;
  loadArticleStaging(scanTaskAttemptId: string): Promise<ArticleStagingRow[]>;
  loadExistingFileAltTargets(input: {
    shopId: string;
    scanJobId: string;
    writeTargetIds: string[];
  }): Promise<ExistingFileAltTarget[]>;
  persistDerivedResults(
    result: DeriveComputationResult,
    onProgress?: DerivePersistProgressReporter,
  ): Promise<void>;
}

const defaultPersistence: DerivePersistence = {
  async findAttemptContext(scanTaskAttemptId) {
    return prisma.scanTaskAttempt.findUnique({
      where: { id: scanTaskAttemptId },
      select: {
        id: true,
        shopId: true,
        scanTaskId: true,
        attemptNo: true,
        status: true,
        scanTask: {
          select: {
            id: true,
            shopId: true,
            scanJobId: true,
            resourceType: true,
            currentAttemptNo: true,
            status: true,
            successfulAttemptId: true,
          },
        },
      },
    });
  },
  async loadProductStaging(scanTaskAttemptId) {
    return prisma.stgProduct.findMany({
      where: { scanTaskAttemptId },
      select: {
        productId: true,
        title: true,
        handle: true,
      },
    });
  },
  async loadProductMediaStaging(scanTaskAttemptId) {
    return prisma.stgMediaImageProduct.findMany({
      where: { scanTaskAttemptId },
      select: {
        mediaImageId: true,
        parentProductId: true,
        alt: true,
        url: true,
        positionIndex: true,
      },
      orderBy: [
        { parentProductId: "asc" },
        { positionIndex: "asc" },
        { mediaImageId: "asc" },
      ],
    });
  },
  async loadFileStaging(scanTaskAttemptId) {
    return prisma.stgMediaImageFile.findMany({
      where: { scanTaskAttemptId },
      select: {
        mediaImageId: true,
        alt: true,
        url: true,
      },
      orderBy: { mediaImageId: "asc" },
    });
  },
  async loadCollectionStaging(scanTaskAttemptId) {
    return prisma.stgCollection.findMany({
      where: { scanTaskAttemptId },
      select: {
        collectionId: true,
        title: true,
        handle: true,
        imageAltText: true,
        imageUrl: true,
      },
      orderBy: { collectionId: "asc" },
    });
  },
  async loadArticleStaging(scanTaskAttemptId) {
    return prisma.stgArticle.findMany({
      where: { scanTaskAttemptId },
      select: {
        articleId: true,
        title: true,
        handle: true,
        imageAltText: true,
        imageUrl: true,
      },
      orderBy: { articleId: "asc" },
    });
  },
  async loadExistingFileAltTargets(input) {
    if (input.writeTargetIds.length === 0) {
      return [];
    }

    return prisma.scanResultTarget.findMany({
      where: {
        shopId: input.shopId,
        scanJobId: input.scanJobId,
        altPlane: "FILE_ALT",
        writeTargetId: {
          in: input.writeTargetIds,
        },
      },
      select: {
        resourceType: true,
        writeTargetId: true,
        currentAltText: true,
        previewUrl: true,
        displayTitle: true,
        displayHandle: true,
      },
    });
  },
  async persistDerivedResults(result, onProgress) {
    await persistDerivedResults(result, onProgress);
  },
};

const derivePersistence: DerivePersistence = {
  ...defaultPersistence,
};

export function setDerivePersistenceForTests(
  overrides: Partial<DerivePersistence>,
): void {
  Object.assign(derivePersistence, overrides);
}

export function resetDerivePersistenceForTests(): void {
  Object.assign(derivePersistence, defaultPersistence);
}

export interface DeriveAndPersistInput {
  scanTaskAttemptId: string;
  /**
   * 落库进度回调（可选）。
   *
   * 存在的唯一目的是长任务心跳：derive 在图片量大时（生产实测 5503 张图 13.5 分钟）
   * 全程没有 Redis 进度更新，会被 scan-timeout 兜底误判为卡死并整单标记失败。
   * 回调抛错不得中断落库，本模块内部已吞掉异常。
   */
  onPersistProgress?: DerivePersistProgressReporter;
}

export interface DeriveExecutionResult {
  skipped: boolean;
  reason?: "ATTEMPT_NOT_FOUND" | "ATTEMPT_NOT_SUCCESS" | "ATTEMPT_NOT_LATEST";
  resourceType?: ScanResourceType;
  targetCount: number;
  usageCount: number;
  warnings: DeriveWarning[];
}

export async function deriveAndPersistScanResults(
  input: DeriveAndPersistInput,
): Promise<DeriveExecutionResult> {
  const attempt = await derivePersistence.findAttemptContext(input.scanTaskAttemptId);

  if (!attempt) {
    return {
      skipped: true,
      reason: "ATTEMPT_NOT_FOUND",
      targetCount: 0,
      usageCount: 0,
      warnings: [],
    };
  }

  if (attempt.status !== "SUCCESS") {
    return {
      skipped: true,
      reason: "ATTEMPT_NOT_SUCCESS",
      resourceType: attempt.scanTask.resourceType,
      targetCount: 0,
      usageCount: 0,
      warnings: [],
    };
  }

  if (attempt.attemptNo !== attempt.scanTask.currentAttemptNo) {
    return {
      skipped: true,
      reason: "ATTEMPT_NOT_LATEST",
      resourceType: attempt.scanTask.resourceType,
      targetCount: 0,
      usageCount: 0,
      warnings: [],
    };
  }

  const resourceType = attempt.scanTask.resourceType;
  const shopId = attempt.shopId;
  const scanJobId = attempt.scanTask.scanJobId;

  logDeriveHeap("start", {
    scanTaskAttemptId: input.scanTaskAttemptId,
    scanJobId,
    resourceType,
  });

  let result: DeriveComputationResult;

  switch (resourceType) {
    case "PRODUCT_MEDIA": {
      const [products, mediaRows] = await Promise.all([
        derivePersistence.loadProductStaging(input.scanTaskAttemptId),
        derivePersistence.loadProductMediaStaging(input.scanTaskAttemptId),
      ]);
      const existingTargets = await derivePersistence.loadExistingFileAltTargets({
        shopId,
        scanJobId,
        writeTargetIds: uniqueValues(mediaRows.map((row) => row.mediaImageId)),
      });
      result = deriveProductMediaResults({
        shopId,
        scanJobId,
        products,
        mediaRows,
        existingTargets,
      });
      break;
    }

    case "FILES": {
      const fileRows = await derivePersistence.loadFileStaging(
        input.scanTaskAttemptId,
      );
      const existingTargets = await derivePersistence.loadExistingFileAltTargets({
        shopId,
        scanJobId,
        writeTargetIds: uniqueValues(fileRows.map((row) => row.mediaImageId)),
      });
      result = deriveFileResults({
        shopId,
        scanJobId,
        rows: fileRows,
        existingTargets,
      });
      break;
    }

    case "COLLECTION_IMAGE": {
      const rows = await derivePersistence.loadCollectionStaging(
        input.scanTaskAttemptId,
      );
      result = deriveCollectionResults({
        shopId,
        scanJobId,
        rows,
      });
      break;
    }

    case "ARTICLE_IMAGE": {
      const rows = await derivePersistence.loadArticleStaging(
        input.scanTaskAttemptId,
      );
      result = deriveArticleResults({
        shopId,
        scanJobId,
        rows,
      });
      break;
    }

    default: {
      const unsupported: never = resourceType;
      throw new Error(`Unsupported derive resource type: ${unsupported}`);
    }
  }

  logDeriveHeap("staging-loaded", {
    scanTaskAttemptId: input.scanTaskAttemptId,
    resourceType,
    targetCount: result.targets.length,
    usageCount: result.usages.length,
    warningCount: result.warnings.length,
  });

  await derivePersistence.persistDerivedResults(
    result,
    input.onPersistProgress,
  );

  logDeriveHeap("persisted", {
    scanTaskAttemptId: input.scanTaskAttemptId,
    resourceType,
    targetCount: result.targets.length,
    usageCount: result.usages.length,
  });

  for (const warning of result.warnings) {
    logger.warn(
      {
        scanTaskAttemptId: input.scanTaskAttemptId,
        ...warning,
      },
      "derive.file-alt-field-conflict",
    );
  }

  return {
    skipped: false,
    resourceType,
    targetCount: result.targets.length,
    usageCount: result.usages.length,
    warnings: result.warnings,
  };
}

export function deriveProductMediaResults(input: {
  shopId: string;
  scanJobId: string;
  products: ProductStagingRow[];
  mediaRows: ProductMediaStagingRow[];
  existingTargets: ExistingFileAltTarget[];
}): DeriveComputationResult {
  const productMap = new Map(
    input.products.map((product) => [product.productId, product] as const),
  );
  const groupedMedia = new Map<string, ProductMediaStagingRow[]>();

  // 无图（url 为空）的媒体行不产出任何结果：没有预览图就无法生成/写回，
  // 留到候选列表里只会是一个没有缩略图的条目。
  for (const row of input.mediaRows) {
    if (!hasImageUrl(row.url)) {
      continue;
    }
    const group = groupedMedia.get(row.mediaImageId);
    if (group) {
      group.push(row);
    } else {
      groupedMedia.set(row.mediaImageId, [row]);
    }
  }

  const existingByWriteTargetId = buildExistingFileTargetMap(input.existingTargets);
  const targets: DerivedTargetRecord[] = [];
  const usages: DerivedUsageRecord[] = [];
  const warnings: DeriveWarning[] = [];

  for (const [mediaImageId, rows] of groupedMedia) {
    const existing = existingByWriteTargetId.get(mediaImageId) ?? null;
    const canonicalResourceType = existing?.resourceType ?? "PRODUCT_MEDIA";
    let draft: FileTargetDraft = {
      writeTargetId: mediaImageId,
      previewUrl: existing?.previewUrl ?? null,
      currentAltText: existing?.currentAltText ?? null,
      displayTitle: existing?.displayTitle ?? null,
      displayHandle: existing?.displayHandle ?? null,
    };

    for (const row of rows) {
      const product = productMap.get(row.parentProductId);
      const merged = mergeFileTargetDraft({
        existingResourceType: existing?.resourceType ?? canonicalResourceType,
        incomingResourceType: "PRODUCT_MEDIA",
        current: draft,
        incoming: {
          writeTargetId: mediaImageId,
          previewUrl: row.url,
          currentAltText: row.alt,
          displayTitle: product?.title ?? null,
          displayHandle: product?.handle ?? null,
        },
      });
      draft = merged.draft;
      warnings.push(...merged.warnings);

      usages.push({
        shopId: input.shopId,
        scanJobId: input.scanJobId,
        resourceType: "PRODUCT_MEDIA",
        altPlane: "FILE_ALT",
        writeTargetId: mediaImageId,
        locale: DEFAULT_LOCALE,
        usageType: "PRODUCT",
        usageId: row.parentProductId,
        title: product?.title ?? null,
        handle: product?.handle ?? null,
        positionIndex: row.positionIndex ?? null,
      });
    }

    targets.push(toTargetRecord(input.shopId, input.scanJobId, canonicalResourceType, "FILE_ALT", draft));
  }

  return {
    targets: dedupeTargets(targets),
    usages: dedupeUsages(usages),
    warnings,
  };
}

export function deriveFileResults(input: {
  shopId: string;
  scanJobId: string;
  rows: FileStagingRow[];
  existingTargets: ExistingFileAltTarget[];
}): DeriveComputationResult {
  const existingByWriteTargetId = buildExistingFileTargetMap(input.existingTargets);
  const targets: DerivedTargetRecord[] = [];
  const warnings: DeriveWarning[] = [];

  for (const row of input.rows) {
    // 无图（url 为空）的文件行不产出 target，理由同上
    if (!hasImageUrl(row.url)) {
      continue;
    }

    const existing = existingByWriteTargetId.get(row.mediaImageId) ?? null;
    const canonicalResourceType = existing?.resourceType ?? "FILES";
    const merged = mergeFileTargetDraft({
      existingResourceType: existing?.resourceType ?? canonicalResourceType,
      incomingResourceType: "FILES",
      current: {
        writeTargetId: row.mediaImageId,
        previewUrl: existing?.previewUrl ?? null,
        currentAltText: existing?.currentAltText ?? null,
        displayTitle: existing?.displayTitle ?? null,
        displayHandle: existing?.displayHandle ?? null,
      },
      incoming: {
        writeTargetId: row.mediaImageId,
        previewUrl: row.url,
        currentAltText: row.alt,
        displayTitle: null,
        displayHandle: null,
      },
    });

    targets.push(
      toTargetRecord(
        input.shopId,
        input.scanJobId,
        canonicalResourceType,
        "FILE_ALT",
        merged.draft,
      ),
    );
    warnings.push(...merged.warnings);
  }

  return {
    targets: dedupeTargets(targets),
    usages: [],
    warnings,
  };
}

export function deriveCollectionResults(input: {
  shopId: string;
  scanJobId: string;
  rows: CollectionStagingRow[];
}): DeriveComputationResult {
  return {
    targets: dedupeTargets(
      input.rows
        // 无图的集合不产生目标（与 ARTICLE_IMAGE 同口径）
        .filter((row) => hasImageUrl(row.imageUrl))
        .map((row) =>
          toTargetRecord(
            input.shopId,
            input.scanJobId,
            "COLLECTION_IMAGE",
            "COLLECTION_IMAGE_ALT",
            {
              writeTargetId: row.collectionId,
              previewUrl: row.imageUrl,
              currentAltText: row.imageAltText,
              displayTitle: row.title,
              displayHandle: row.handle,
            },
          ),
        ),
    ),
    usages: [],
    warnings: [],
  };
}

export function deriveArticleResults(input: {
  shopId: string;
  scanJobId: string;
  rows: ArticleStagingRow[];
}): DeriveComputationResult {
  return {
    targets: dedupeTargets(
      input.rows
        .filter((row) => hasImageUrl(row.imageUrl))
        .map((row) =>
          toTargetRecord(
            input.shopId,
            input.scanJobId,
            "ARTICLE_IMAGE",
            "ARTICLE_IMAGE_ALT",
            {
              writeTargetId: row.articleId,
              previewUrl: row.imageUrl,
              currentAltText: row.imageAltText,
              displayTitle: row.title,
              displayHandle: row.handle,
            },
          ),
        ),
    ),
    usages: [],
    warnings: [],
  };
}

function buildExistingFileTargetMap(
  rows: ExistingFileAltTarget[],
): Map<string, ExistingFileAltTarget> {
  const result = new Map<string, ExistingFileAltTarget>();

  for (const row of rows) {
    const previous = result.get(row.writeTargetId);

    if (
      previous &&
      previous.resourceType !== row.resourceType &&
      isFileAltResourceType(previous.resourceType) &&
      isFileAltResourceType(row.resourceType)
    ) {
      logger.warn(
        {
          writeTargetId: row.writeTargetId,
          previousResourceType: previous.resourceType,
          nextResourceType: row.resourceType,
        },
        "derive.file-alt-duplicate-target-detected",
      );
    }

    result.set(row.writeTargetId, previous ?? row);
  }

  return result;
}

function isFileAltResourceType(
  resourceType: ScanResourceType,
): resourceType is FileAltResourceType {
  return resourceType === "PRODUCT_MEDIA" || resourceType === "FILES";
}

function mergeFileTargetDraft(input: {
  existingResourceType: ScanResourceType;
  incomingResourceType: ScanResourceType;
  current: FileTargetDraft;
  incoming: FileTargetDraft;
}): { draft: FileTargetDraft; warnings: DeriveWarning[] } {
  const warnings: DeriveWarning[] = [];
  const mergedAlt = mergeFieldWithWarning({
    currentValue: input.current.currentAltText,
    incomingValue: input.incoming.currentAltText,
    field: "currentAltText",
    writeTargetId: input.current.writeTargetId,
    existingResourceType: input.existingResourceType,
    incomingResourceType: input.incomingResourceType,
  });
  const mergedPreviewUrl = mergeFieldWithWarning({
    currentValue: input.current.previewUrl,
    incomingValue: input.incoming.previewUrl,
    field: "previewUrl",
    writeTargetId: input.current.writeTargetId,
    existingResourceType: input.existingResourceType,
    incomingResourceType: input.incomingResourceType,
  });
  warnings.push(...mergedAlt.warnings, ...mergedPreviewUrl.warnings);

  return {
    draft: {
      writeTargetId: input.current.writeTargetId,
      currentAltText: mergedAlt.value,
      previewUrl: mergedPreviewUrl.value,
      displayTitle: pickPreferIncomingNonEmpty(
        input.current.displayTitle,
        input.incoming.displayTitle,
      ),
      displayHandle: pickPreferIncomingNonEmpty(
        input.current.displayHandle,
        input.incoming.displayHandle,
      ),
    },
    warnings,
  };
}

function mergeFieldWithWarning(input: {
  currentValue: string | null;
  incomingValue: string | null;
  field: "currentAltText" | "previewUrl";
  writeTargetId: string;
  existingResourceType: ScanResourceType;
  incomingResourceType: ScanResourceType;
}): { value: string | null; warnings: DeriveWarning[] } {
  const current = normalizeOptionalText(input.currentValue);
  const incoming = normalizeOptionalText(input.incomingValue);

  if (incoming === null) {
    return {
      value: current,
      warnings: [],
    };
  }

  if (current === null) {
    return {
      value: incoming,
      warnings: [],
    };
  }

  if (current === incoming) {
    return {
      value: incoming,
      warnings: [],
    };
  }

  return {
    value: incoming,
    warnings: [
      {
        code: "FILE_ALT_FIELD_CONFLICT",
        writeTargetId: input.writeTargetId,
        field: input.field,
        existingValue: current,
        incomingValue: incoming,
        existingResourceType: input.existingResourceType,
        incomingResourceType: input.incomingResourceType,
      },
    ],
  };
}

function toTargetRecord(
  shopId: string,
  scanJobId: string,
  resourceType: ScanResourceType,
  altPlane: AltPlane,
  draft: FileTargetDraft,
): DerivedTargetRecord {
  return {
    shopId,
    scanJobId,
    resourceType,
    altPlane,
    writeTargetId: draft.writeTargetId,
    locale: DEFAULT_LOCALE,
    displayTitle: normalizeOptionalText(draft.displayTitle),
    displayHandle: normalizeOptionalText(draft.displayHandle),
    previewUrl: normalizeOptionalText(draft.previewUrl),
    currentAltText: normalizeOptionalText(draft.currentAltText),
    currentAltEmpty: isAltEmpty(draft.currentAltText),
  };
}

function dedupeTargets(targets: DerivedTargetRecord[]): DerivedTargetRecord[] {
  const result = new Map<string, DerivedTargetRecord>();

  for (const target of targets) {
    result.set(
      [
        target.shopId,
        target.scanJobId,
        target.resourceType,
        target.altPlane,
        target.writeTargetId,
        target.locale,
      ].join("::"),
      target,
    );
  }

  return [...result.values()];
}

function dedupeUsages(usages: DerivedUsageRecord[]): DerivedUsageRecord[] {
  const result = new Map<string, DerivedUsageRecord>();

  for (const usage of usages) {
    result.set(
      [
        usage.shopId,
        usage.scanJobId,
        usage.resourceType,
        usage.altPlane,
        usage.writeTargetId,
        usage.locale,
        usage.usageType,
        usage.usageId,
      ].join("::"),
      usage,
    );
  }

  return [...result.values()];
}

function uniqueValues<T>(values: readonly T[]): T[] {
  return [...new Set(values)];
}

function normalizeOptionalText(value: string | null | undefined): string | null {
  if (typeof value !== "string") {
    return null;
  }

  return value.length > 0 ? value : null;
}

/**
 * 判断一项是否带图片地址。
 *
 * 应用的处理对象是图片：没有 url 就没有预览、无法生成也无法写回，
 * 这类项不应产出 target / usage / 候选投影。
 */
function hasImageUrl(value: string | null | undefined): value is string {
  return typeof value === "string" && value.length > 0;
}

function pickPreferIncomingNonEmpty(
  currentValue: string | null,
  incomingValue: string | null,
): string | null {
  return normalizeOptionalText(incomingValue) ?? normalizeOptionalText(currentValue);
}

function isAltEmpty(value: string | null | undefined): boolean {
  return normalizeOptionalText(value) === null;
}

/**
 * 进度上报的最小间隔（毫秒）。
 *
 * 每 100 行一块都会落库完成，若每块都写一次 Redis，小店铺会产生大量无意义写入；
 * 按时间节流后仍远小于 scan-timeout 的 10 分钟判定窗口（导出见下）。
 */
const DERIVE_PROGRESS_REPORT_MIN_INTERVAL_MS = 3_000;

/**
 * 将派生结果分块批量写入结果层。
 *
 * 分块而非单事务的原因: Prisma 交互式事务默认 5s 超时, 大店铺(商品数上千)会抛
 * "expired transaction" 导致整批 derive 失败。所有写入均按唯一键 upsert 语义, 分块后
 * 重复执行幂等, 失败重试可安全重跑。
 *
 * onProgress 用于刷新扫描进度心跳: 生产实测 5503 张图的 derive 耗时 13.5 分钟,
 * 期间若无 updatedAt 更新会被 scan-timeout（10 分钟阈值）误杀。回调异常只记日志，
 * 不影响落库主链路。
 */
async function persistDerivedResults(
  result: DeriveComputationResult,
  onProgress?: DerivePersistProgressReporter,
): Promise<void> {
  let persistedTargets = 0;
  let persistedUsages = 0;
  let lastReportedAt = 0;

  const probe = createPersistHeapProbe({
    targetCount: result.targets.length,
    usageCount: result.usages.length,
    chunkSize: DERIVE_PERSIST_CHUNK_SIZE,
  });
  probe.log("begin");

  const report = async (final: boolean): Promise<void> => {
    if (!onProgress) {
      return;
    }

    const now = Date.now();
    if (!final && now - lastReportedAt < DERIVE_PROGRESS_REPORT_MIN_INTERVAL_MS) {
      return;
    }
    lastReportedAt = now;

    try {
      await onProgress({
        persistedTargets,
        totalTargets: result.targets.length,
        persistedUsages,
        totalUsages: result.usages.length,
      });
    } catch (error) {
      logger.warn(
        {
          err: error instanceof Error ? error.message : String(error),
          persistedTargets,
          persistedUsages,
        },
        "derive.progress-report-failed",
      );
    }
  };

  const targetBatches = chunkArray(result.targets, DERIVE_PERSIST_CHUNK_SIZE);
  for (let index = 0; index < targetBatches.length; index += 1) {
    const targetBatch = targetBatches[index];
    probe.log("batch-before", {
      kind: "target",
      batchIndex: index,
      batchCount: targetBatches.length,
      batchSize: targetBatch.length,
    });
    await withLongTransaction(async (tx) => {
      await upsertResultTargetsBatch(tx, targetBatch, probe, index);
    });
    persistedTargets += targetBatch.length;
    probe.log("batch-after", {
      kind: "target",
      batchIndex: index,
      persistedTargets,
    });
    await report(false);
  }

  const usageBatches = chunkArray(result.usages, DERIVE_PERSIST_CHUNK_SIZE);
  for (let index = 0; index < usageBatches.length; index += 1) {
    const usageBatch = usageBatches[index];
    probe.log("batch-before", {
      kind: "usage",
      batchIndex: index,
      batchCount: usageBatches.length,
      batchSize: usageBatch.length,
    });
    await withLongTransaction(async (tx) => {
      await upsertResultUsagesBatch(tx, usageBatch, probe, index);
    });
    persistedUsages += usageBatch.length;
    probe.log("batch-after", {
      kind: "usage",
      batchIndex: index,
      persistedUsages,
    });
    await report(false);
  }

  // 末次强制上报：保证上层看到终值（即使总量为 0 或最后一块被节流跳过）
  await report(true);
}

/** target 唯一键：与 schema `@@unique([shopId, scanJobId, altPlane, writeTargetId, locale])` 一致 */
function targetKeyOf(row: {
  shopId: string;
  scanJobId: string;
  altPlane: AltPlane;
  writeTargetId: string;
  locale: string;
}): string {
  return [
    row.shopId,
    row.scanJobId,
    row.altPlane,
    row.writeTargetId,
    row.locale,
  ].join("::");
}

/** usage 唯一键：与 schema `@@unique([shopId, scanJobId, resourceType, altPlane, writeTargetId, usageType, usageId])` 一致 */
function usageKeyOf(row: {
  shopId: string;
  scanJobId: string;
  resourceType: ScanResourceType;
  altPlane: AltPlane;
  writeTargetId: string;
  usageType: ImageUsageType;
  usageId: string;
}): string {
  return [
    row.shopId,
    row.scanJobId,
    row.resourceType,
    row.altPlane,
    row.writeTargetId,
    row.usageType,
    row.usageId,
  ].join("::");
}

/**
 * 批量 upsert scan_result_target。
 *
 * 语义等价于逐行 `scanResultTarget.upsert`（含「更新分支不回写 resourceType」），
 * 但把 2N 次串行往返压成固定 3 次：查已有 1 + 建缺失 1 + 批量更新已有 1。
 * 范式与 `server/modules/scan/altTargetBatch.ts` 一致（createMany 不回传主键，
 * 已有行走参数化 `UPDATE ... FROM (VALUES ...)`）。
 */
async function upsertResultTargetsBatch(
  tx: Prisma.TransactionClient,
  targets: readonly DerivedTargetRecord[],
  probe?: PersistHeapProbe,
  batchIndex?: number,
): Promise<void> {
  if (targets.length === 0) {
    return;
  }

  const idByKey = await loadExistingTargetIds(tx, targets);
  probe?.log("after-load-existing", {
    kind: "target",
    batchIndex,
    existingCount: idByKey.size,
  });

  const toCreate = targets.filter((row) => !idByKey.has(targetKeyOf(row)));

  if (toCreate.length > 0) {
    await tx.scanResultTarget.createMany({
      data: toCreate.map((row) => ({
        shopId: row.shopId,
        scanJobId: row.scanJobId,
        resourceType: row.resourceType,
        altPlane: row.altPlane,
        writeTargetId: row.writeTargetId,
        locale: row.locale,
        displayTitle: row.displayTitle,
        displayHandle: row.displayHandle,
        previewUrl: row.previewUrl,
        currentAltText: row.currentAltText,
        currentAltEmpty: row.currentAltEmpty,
      })),
      skipDuplicates: true,
    });
    probe?.log("after-create", {
      kind: "target",
      batchIndex,
      createdCount: toCreate.length,
    });
  }

  const toUpdate = targets
    .map((row) => ({ id: idByKey.get(targetKeyOf(row)), row }))
    .filter(
      (entry): entry is { id: string; row: DerivedTargetRecord } =>
        typeof entry.id === "string",
    );

  if (toUpdate.length === 0) {
    return;
  }

  const updateQuery = buildResultTargetUpdateQuery(toUpdate);
  probe?.log("sql-built", {
    kind: "target",
    batchIndex,
    updatedCount: toUpdate.length,
  });
  await tx.$executeRaw(updateQuery);
}

/**
 * 批量 upsert scan_result_usage。
 *
 * 语义等价于逐行 `scanResultUsage.upsert`（更新分支回写 locale/title/handle/positionIndex）。
 * 注意 usage 的唯一键**不含 locale**，locale 只作为可更新字段。
 * 调用方保证 target 已先行写入：usage 对 target 有 (shopId, scanJobId, altPlane,
 * writeTargetId, locale) 外键，顺序颠倒会直接外键冲突。
 */
async function upsertResultUsagesBatch(
  tx: Prisma.TransactionClient,
  usages: readonly DerivedUsageRecord[],
  probe?: PersistHeapProbe,
  batchIndex?: number,
): Promise<void> {
  if (usages.length === 0) {
    return;
  }

  const idByKey = await loadExistingUsageIds(tx, usages);
  probe?.log("after-load-existing", {
    kind: "usage",
    batchIndex,
    existingCount: idByKey.size,
  });

  const toCreate = usages.filter((row) => !idByKey.has(usageKeyOf(row)));

  if (toCreate.length > 0) {
    await tx.scanResultUsage.createMany({
      data: toCreate.map((row) => ({
        shopId: row.shopId,
        scanJobId: row.scanJobId,
        resourceType: row.resourceType,
        altPlane: row.altPlane,
        writeTargetId: row.writeTargetId,
        locale: row.locale,
        usageType: row.usageType,
        usageId: row.usageId,
        title: row.title,
        handle: row.handle,
        positionIndex: row.positionIndex,
      })),
      skipDuplicates: true,
    });
    probe?.log("after-create", {
      kind: "usage",
      batchIndex,
      createdCount: toCreate.length,
    });
  }

  const toUpdate = usages
    .map((row) => ({ id: idByKey.get(usageKeyOf(row)), row }))
    .filter(
      (entry): entry is { id: string; row: DerivedUsageRecord } =>
        typeof entry.id === "string",
    );

  if (toUpdate.length === 0) {
    return;
  }

  const updateQuery = buildResultUsageUpdateQuery(toUpdate);
  probe?.log("sql-built", {
    kind: "usage",
    batchIndex,
    updatedCount: toUpdate.length,
  });
  await tx.$executeRaw(updateQuery);
}

/**
 * 读取本批 target 已存在的行 id。
 *
 * 用 shopId/scanJobId/altPlane/writeTargetId/locale 的交叉笛卡尔条件做粗筛（走唯一索引），
 * 再在内存里按完整唯一键精确匹配 —— Prisma 无法用元组 IN 表达复合唯一键。
 */
async function loadExistingTargetIds(
  tx: Prisma.TransactionClient,
  targets: readonly DerivedTargetRecord[],
): Promise<Map<string, string>> {
  const existing = await tx.scanResultTarget.findMany({
    where: {
      shopId: { in: uniqueValues(targets.map((row) => row.shopId)) },
      scanJobId: { in: uniqueValues(targets.map((row) => row.scanJobId)) },
      altPlane: { in: uniqueValues(targets.map((row) => row.altPlane)) },
      writeTargetId: {
        in: uniqueValues(targets.map((row) => row.writeTargetId)),
      },
      locale: { in: uniqueValues(targets.map((row) => row.locale)) },
    },
    select: {
      id: true,
      shopId: true,
      scanJobId: true,
      altPlane: true,
      writeTargetId: true,
      locale: true,
    },
  });

  return new Map(existing.map((row) => [targetKeyOf(row), row.id]));
}

/** 读取本批 usage 已存在的行 id（粗筛 + 内存精确匹配，同 target） */
async function loadExistingUsageIds(
  tx: Prisma.TransactionClient,
  usages: readonly DerivedUsageRecord[],
): Promise<Map<string, string>> {
  const existing = await tx.scanResultUsage.findMany({
    where: {
      shopId: { in: uniqueValues(usages.map((row) => row.shopId)) },
      scanJobId: { in: uniqueValues(usages.map((row) => row.scanJobId)) },
      resourceType: { in: uniqueValues(usages.map((row) => row.resourceType)) },
      altPlane: { in: uniqueValues(usages.map((row) => row.altPlane)) },
      writeTargetId: {
        in: uniqueValues(usages.map((row) => row.writeTargetId)),
      },
      usageType: { in: uniqueValues(usages.map((row) => row.usageType)) },
    },
    select: {
      id: true,
      shopId: true,
      scanJobId: true,
      resourceType: true,
      altPlane: true,
      writeTargetId: true,
      usageType: true,
      usageId: true,
    },
  });

  return new Map(existing.map((row) => [usageKeyOf(row), row.id]));
}
