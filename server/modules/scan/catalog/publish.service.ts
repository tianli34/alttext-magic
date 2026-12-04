/**
 * File: server/modules/scan/catalog/publish.service.ts
 * Purpose: 将 `scan_result_*` 原子发布到正式表，仅替换成功资源类型对应切片。
 */
import {
  AltCandidateMissingReason,
  AltCandidateStatus,
  AltPlane,
  CandidateGroupPrimaryUsageType,
  CandidateGroupType,
  ImageUsageType,
  PresentStatus,
  Prisma,
  ScanJobStatus,
  ScanResourceType,
} from "@prisma/client";
import prisma from "../../../db/prisma.server";
import { createLogger } from "../../../utils/logger";
import {
  chunkArray,
  chunkByWeight,
  runBatchesWithTimeoutSplit,
  withLongTransaction,
  type BatchSplitInfo,
} from "../../../utils/chunked-transaction";
import { recordMetric } from "../../../../shared/logger/metrics";
import { convergeProduct } from "../productConvergence";
import { convergeProductsBatch } from "../productConvergenceBatch";
import { convergeCollection } from "../collectionConvergence";

const logger = createLogger({ module: "publish-service" });

const DEFAULT_LOCALE = "default";

/** 发布阶段耗时采样：记录某一段的墙钟耗时与处理条数。 */
interface PublishPhaseSample {
  /** 段名，与代码分支一一对应 */
  name: string;
  /** 距上一次采样的耗时(毫秒) */
  durationMs: number;
  /** 该段处理的记录条数，用于换算单条成本 */
  items: number;
}

/**
 * 发布阶段计时器。
 *
 * 背景：publish 阶段此前只有 start / done 两端日志，线上出现「发布耗时异常」时
 * 无法判断时间落在哪个子阶段，只能靠代码结构反推。
 *
 * 采用「顺序打点」模型：每次 mark 记录距上一次 mark 的间隔，
 * 因此各段 durationMs 之和即阶段总耗时，无需维护起止配对，也不改变原有控制流。
 */
class PublishPhaseTimer {
  private readonly startedAt = Date.now();
  private lastMarkAt = this.startedAt;
  private readonly samples: PublishPhaseSample[] = [];

  mark(name: string, items = 0): void {
    const current = Date.now();
    this.samples.push({
      name,
      durationMs: current - this.lastMarkAt,
      items,
    });
    this.lastMarkAt = current;
  }

  get totalMs(): number {
    return Date.now() - this.startedAt;
  }

  snapshot(): PublishPhaseSample[] {
    return this.samples;
  }
}

/**
 * 单块事务的 SQL 往返预算(1 = 一次往返)。
 *
 * 历史: 原实现按"商品数"切块(100 个商品/块)。但单商品收敛的往返次数 = 6 × 图片数 + 6,
 * 100 个带 5 张图的商品 ≈ 3600 次串行往返, 单块实测超过 30s 事务上限,
 * 抛 "expired transaction" 整块回滚 —— 该超时与块大小无关, 与"块内往返次数"有关。
 * 现改为按往返次数估算切块: 400 次往返在本地库约 3s, 即使库延迟劣化 5 倍仍在 30s 内;
 * 若仍超时, runBatchesWithTimeoutSplit 会自动二分重试。
 */
const PUBLISH_QUERY_BUDGET = 400;

/**
 * 1a 批量收敛的单批图片数上限。
 *
 * 1a 已改为整块批量收敛(convergeProductsBatch), 往返次数与图片数/商品数基本无关
 * (固定约 21 次), 单批耗时只受批量 SQL 体积影响。因此不再按"估算往返次数"切块,
 * 改为按图片数切: 300 张图约对应 300 行 upsert, 单批耗时仍远低于 30s 事务上限。
 * 实测: 94 张图/56 个商品由 3 批降为 1 批。
 */
const PUBLISH_PRODUCT_MEDIA_BATCH_SIZE = 300;

/**
 * 单商品收敛的往返次数估算(与 productConvergence.convergeProduct 的语句一一对应):
 * 每张图 = altTarget.upsert + imageUsage.upsert + altCandidate.upsert
 *        + 分组投影 upsert + 分组投影 delete = 5 次;
 * 固定开销取 11(偏保守): 元数据补全查询 + 2 次 imageUsage 查询 + 最多 2 次
 * altTarget 状态批量更新 + altTarget 批量读取 + 事务本身的 BEGIN/COMMIT 等。
 */
function estimateProductConvergeRoundTrips(mediaCount: number): number {
  return mediaCount * 5 + 11;
}

/** 单个 Collection 收敛的往返次数估算(元数据补全 + 目标 upsert + candidate/投影) */
const COLLECTION_CONVERGE_ROUND_TRIPS = 12;

/** 单个受影响 Target 的 candidate/投影重建往返次数估算 */
const IMPACTED_TARGET_ROUND_TRIPS = 10;

/** 单人 sweep 的 updateMany 单次 IN 列表上限, 避免超长 SQL */
const ABSENT_SWEEP_CHUNK_SIZE = 500;
const FILE_ALT_RESOURCE_TYPES = new Set<ScanResourceType>([
  "PRODUCT_MEDIA",
  "FILES",
]);
const SUCCESSFUL_STATUSES = new Set<ScanJobStatus>([
  "SUCCESS",
  "PARTIAL_SUCCESS",
]);
const ALL_SCAN_RESOURCE_TYPES: ScanResourceType[] = [
  "PRODUCT_MEDIA",
  "FILES",
  "COLLECTION_IMAGE",
  "ARTICLE_IMAGE",
];

interface PublishScanJobRow {
  id: string;
  shopId: string;
  status: ScanJobStatus;
  publishStatus: "PENDING" | "PUBLISHED" | "NOT_PUBLISHED";
  scopeFlags: Prisma.JsonValue;
  successfulResourceTypes: Prisma.JsonValue;
}

interface ResultTargetRow {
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

export interface ImpactedTargetSummary {
  id: string;
  altPlane: AltPlane;
  writeTargetId: string;
  displayTitle: string | null;
  displayHandle: string | null;
  currentAltEmpty: boolean;
  presentStatus: PresentStatus;
  decorativeMark: { isActive: boolean } | null;
  altCandidate: {
    id: string;
    status: AltCandidateStatus;
    draft: { expiresAt: Date } | null;
  } | null;
}

interface PublishTransactionCounts {
  publishedTargetCount: number;
  publishedUsageCount: number;
  candidateCount: number;
  projectionCount: number;
}

export interface PublishExecutionResult extends PublishTransactionCounts {
  skipped: boolean;
  reason?:
    | "SCAN_JOB_NOT_FOUND"
    | "SHOP_MISMATCH"
    | "SCAN_JOB_NOT_TERMINAL"
    | "NO_SUCCESSFUL_RESOURCE_TYPES"
    | "ALREADY_PUBLISHED";
}

export interface PublishScanResultInput {
  shopId: string;
  scanJobId: string;
}

export async function publishScanResult(
  input: PublishScanResultInput,
): Promise<PublishExecutionResult> {
  const phaseTimer = new PublishPhaseTimer();

  const scanJob = await prisma.scanJob.findUnique({
    where: { id: input.scanJobId },
    select: {
      id: true,
      shopId: true,
      status: true,
      publishStatus: true,
      scopeFlags: true,
      successfulResourceTypes: true,
    },
  });

  if (!scanJob) {
    return skippedResult("SCAN_JOB_NOT_FOUND");
  }

  if (scanJob.shopId !== input.shopId) {
    return skippedResult("SHOP_MISMATCH");
  }

  if (!SUCCESSFUL_STATUSES.has(scanJob.status)) {
    if (scanJob.status === "FAILED" && scanJob.publishStatus !== "NOT_PUBLISHED") {
      await prisma.scanJob.update({
        where: { id: scanJob.id },
        data: { publishStatus: "NOT_PUBLISHED" },
      });
    }

    return skippedResult("SCAN_JOB_NOT_TERMINAL");
  }

  if (scanJob.publishStatus === "PUBLISHED") {
    return skippedResult("ALREADY_PUBLISHED");
  }

  const successfulResourceTypes = parseSuccessfulResourceTypes(
    scanJob.successfulResourceTypes,
  );

  if (successfulResourceTypes.length === 0) {
    await prisma.scanJob.update({
      where: { id: scanJob.id },
      data: { publishStatus: "NOT_PUBLISHED" },
    });

    return skippedResult("NO_SUCCESSFUL_RESOURCE_TYPES");
  }

  const [resultTargets, resultUsages] = await Promise.all([
    prisma.scanResultTarget.findMany({
      where: {
        shopId: scanJob.shopId,
        scanJobId: scanJob.id,
      },
      select: {
        shopId: true,
        scanJobId: true,
        resourceType: true,
        altPlane: true,
        writeTargetId: true,
        locale: true,
        displayTitle: true,
        displayHandle: true,
        previewUrl: true,
        currentAltText: true,
        currentAltEmpty: true,
      },
    }),
    prisma.scanResultUsage.findMany({
      where: {
        shopId: scanJob.shopId,
        scanJobId: scanJob.id,
        resourceType: { in: successfulResourceTypes },
      },
      select: {
        shopId: true,
        scanJobId: true,
        resourceType: true,
        altPlane: true,
        writeTargetId: true,
        locale: true,
        usageType: true,
        usageId: true,
        title: true,
        handle: true,
        positionIndex: true,
      },
    }),
  ]);

  phaseTimer.mark("load_scan_results", resultTargets.length + resultUsages.length);

  // [DEBUG] 诊断日志：追踪 derive 结果中的 PRODUCT_MEDIA 数据量
  logger.info(
    {
      shopId: scanJob.shopId,
      scanJobId: scanJob.id,
      successfulResourceTypes,
      resultTargetCount: resultTargets.length,
      resultTargetResourceTypes: [...new Set(resultTargets.map((t) => t.resourceType))],
      resultUsageCount: resultUsages.length,
      resultUsageResourceTypes: [...new Set(resultUsages.map((u) => u.resourceType))],
      productMediaUsageCount: resultUsages.filter((u) => u.resourceType === "PRODUCT_MEDIA").length,
    },
    "publish.derive-input-debug",
  );

  const resultTargetMap = new Map<string, ResultTargetRow>();
  for (const target of resultTargets) {
    resultTargetMap.set(buildTargetSliceKey(target.altPlane, target.writeTargetId, target.locale), target);
  }

  const now = new Date();

  // ── 分段提交 ──
  // 原实现把整批收敛包在单个交互式事务内，受 Prisma 默认 5s 事务上限约束，
  // 约 210 个商品即抛 "expired transaction"，使整批发布失败（不是变慢而是全挂）。
  // 现按块提交：所有写入均为按唯一键 upsert，重复执行幂等；publishStatus=PUBLISHED
  // 仍在最后一段写入，作为发布完成标记，中途失败后重试可从任意块安全续跑。
  const counts: PublishTransactionCounts = {
    publishedTargetCount: 0,
    publishedUsageCount: 0,
    candidateCount: 0,
    projectionCount: 0,
  };

  const createEmptyCounts = (): PublishTransactionCounts => ({
    publishedTargetCount: 0,
    publishedUsageCount: 0,
    candidateCount: 0,
    projectionCount: 0,
  });

  const accumulateCounts = (partial: PublishTransactionCounts): void => {
    counts.publishedTargetCount += partial.publishedTargetCount;
    counts.publishedUsageCount += partial.publishedUsageCount;
    counts.candidateCount += partial.candidateCount;
    counts.projectionCount += partial.projectionCount;
  };

  const impactedTargetIds = new Set<string>();
  const successfulSet = new Set(successfulResourceTypes);

  // 1. 处理 PRODUCT_MEDIA 类型的资源
  if (successfulSet.has("PRODUCT_MEDIA")) {
    const productMediaUsages = resultUsages.filter(
      (usage) => usage.resourceType === "PRODUCT_MEDIA",
    );

    const usagesByProductId = new Map<string, typeof productMediaUsages>();
    for (const usage of productMediaUsages) {
      const list = usagesByProductId.get(usage.usageId) || [];
      list.push(usage);
      usagesByProductId.set(usage.usageId, list);
    }

    // 1a. 逐商品收敛，分块提交（块内仍为单事务，保证商品维度原子性）
    //     切块依据是"估算往返次数"而非商品个数：块内耗时由往返次数决定，
    //     而单商品往返次数随其图片数放大，按个数切会让"大商品"批次必然超时。
    await runBatchesWithTimeoutSplit(
      chunkByWeight(
        [...usagesByProductId.entries()],
        PUBLISH_PRODUCT_MEDIA_BATCH_SIZE,
        ([, groupUsages]) => groupUsages.length,
      ),
      async (productBatch) => {
        const partial = await withLongTransaction(async (tx) => {
          const chunkCounts = createEmptyCounts();

          // 整块一次性批量收敛：把「每商品多次往返」压成「整批固定次数往返」。
          // 逐商品调用 convergeProduct 时，每商品都要重复执行 imageUsage/altTarget
          // 的同构查询，56 个商品约多出 600 次串行往返（实测单次往返约 68ms）。
          const items = productBatch.map(([productId, groupUsages]) => {
            const mediaImages = groupUsages.map((u) => {
              const target = resultTargetMap.get(
                buildTargetSliceKey("FILE_ALT", u.writeTargetId, DEFAULT_LOCALE),
              );
              return {
                id: u.writeTargetId,
                alt: target?.currentAltText ?? null,
                url: target?.previewUrl ?? "",
                positionIndex: u.positionIndex ?? undefined,
              };
            });

            const firstUsage = groupUsages[0];
            return {
              productId,
              mediaImages,
              productTitle: firstUsage?.title ?? null,
              productHandle: firstUsage?.handle ?? null,
            };
          });

          const convergeResult = await convergeProductsBatch(tx, {
            shopId: scanJob.shopId,
            scanJobId: scanJob.id,
            now,
            items,
          });

          chunkCounts.publishedTargetCount += convergeResult.publishedTargetCount;
          chunkCounts.publishedUsageCount += convergeResult.publishedUsageCount;
          chunkCounts.candidateCount += convergeResult.candidateCount;
          chunkCounts.projectionCount += convergeResult.projectionCount;

          return chunkCounts;
        });

        accumulateCounts(partial);
      },
      {
        onSplit: (info) =>
          logChunkSplit("PRODUCT_MEDIA", scanJob.shopId, scanJob.id, info),
      },
    );

    phaseTimer.mark("product_media_converge", productMediaUsages.length);

    // 1b. Sweep (缺席商品清理)
    // 找出数据库中已有 PRESENT 商品引用、但本次扫描结果未返回的商品，
    // 视为已从 Shopify 删除，对其实施空收敛以将其 usages / targets 标记为 NOT_FOUND
    const scannedProductIds = new Set(usagesByProductId.keys());
    const existingPresentProductUsageRows = await prisma.imageUsage.findMany({
      where: {
        shopId: scanJob.shopId,
        usageType: "PRODUCT",
        presentStatus: "PRESENT",
      },
      select: {
        usageId: true,
      },
    });

    const absentProductIds = [
      ...new Set(
        existingPresentProductUsageRows
          .map((row) => row.usageId)
          .filter((usageId) => !scannedProductIds.has(usageId)),
      ),
    ];

    // 缺席商品的图片数未知, 按"每个商品 5 张图"估算权重(典型店铺的图片数中位数);
    // 估算偏低时由 onSplit 的二分重试兜底。
    await runBatchesWithTimeoutSplit(
      chunkByWeight(
        absentProductIds,
        PUBLISH_QUERY_BUDGET,
        () => estimateProductConvergeRoundTrips(5),
      ),
      async (productBatch) => {
        const partial = await withLongTransaction(async (tx) => {
          const chunkCounts = createEmptyCounts();

          for (const productId of productBatch) {
            const convergeResult = await convergeProduct(tx, {
              shopId: scanJob.shopId,
              productId,
              mediaImages: [],
              scanJobId: scanJob.id,
            });

            chunkCounts.publishedTargetCount += convergeResult.publishedTargetCount;
            chunkCounts.publishedUsageCount += convergeResult.publishedUsageCount;
            chunkCounts.candidateCount += convergeResult.candidateCount;
            chunkCounts.projectionCount += convergeResult.projectionCount;
          }

          return chunkCounts;
        });

        accumulateCounts(partial);
      },
      {
        onSplit: (info) =>
          logChunkSplit("PRODUCT_MEDIA_ABSENT_SWEEP", scanJob.shopId, scanJob.id, info),
      },
    );

    phaseTimer.mark("product_media_absent_sweep", absentProductIds.length);
  }

  // 2. 处理 FILES 类型的资源（FILES 无 usage，直接基于 resultTargets）
  const fileTargetRows = resultTargets.filter(
    (target) => target.resourceType === "FILES",
  );
  const fileWriteTargetIds = new Set(
    fileTargetRows.map((t) => t.writeTargetId),
  );

  if (fileWriteTargetIds.size > 0) {
    const fileTargetsToPublish = dedupeTargets(
      [...fileWriteTargetIds]
        .map((writeTargetId) =>
          resultTargetMap.get(
            buildTargetSliceKey("FILE_ALT", writeTargetId, DEFAULT_LOCALE),
          ),
        )
        .filter(isNonNull),
    );

    await runBatchesWithTimeoutSplit(
      chunkByWeight(fileTargetsToPublish, PUBLISH_QUERY_BUDGET, () => 2),
      async (targetBatch) => {
        const impactedIds = await withLongTransaction(async (tx) => {
          const ids: string[] = [];
          for (const target of targetBatch) {
            const publishedTarget = await upsertPublishedTarget(tx, {
              ...target,
              lastPublishedScanJobId: scanJob.id,
              lastSeenAt: now,
              presentStatus: "PRESENT",
            });
            ids.push(publishedTarget.id);
          }
          return ids;
        });

        impactedIds.forEach((targetId) => impactedTargetIds.add(targetId));
        counts.publishedTargetCount += impactedIds.length;
      },
      {
        onSplit: (info) =>
          logChunkSplit("FILES", scanJob.shopId, scanJob.id, info),
      },
    );

    phaseTimer.mark("files", fileTargetsToPublish.length);
  }

  // 3. 处理 COLLECTION_IMAGE 类型的资源（通过 convergeCollection 共享收敛规则）
  if (successfulSet.has("COLLECTION_IMAGE")) {
    const collectionTargets = resultTargets.filter(
      (target) => target.resourceType === "COLLECTION_IMAGE",
    );

    // 3a. 构建本次扫描结果中包含的 collectionId 集合
    const scannedCollectionIds = new Set(
      collectionTargets.map((t) => t.writeTargetId),
    );

    // 3b. 对本次扫描到的每个 Collection 执行 upsert 收敛（分块提交）
    await runBatchesWithTimeoutSplit(
      chunkByWeight(
        collectionTargets,
        PUBLISH_QUERY_BUDGET,
        () => COLLECTION_CONVERGE_ROUND_TRIPS,
      ),
      async (targetBatch) => {
        const upsertedCount = await withLongTransaction(async (tx) => {
          let upserted = 0;
          for (const target of targetBatch) {
            const convergeResult = await convergeCollection(tx, {
              shopId: scanJob.shopId,
              collectionId: target.writeTargetId,
              image: target.previewUrl
                ? { url: target.previewUrl, alt: target.currentAltText }
                : null,
              collectionTitle: target.displayTitle,
              collectionHandle: target.displayHandle,
              scanJobId: scanJob.id,
            });
            if (convergeResult.upserted) {
              upserted += 1;
            }
          }
          return upserted;
        });
        counts.publishedTargetCount += upsertedCount;
      },
      {
        onSplit: (info) =>
          logChunkSplit("COLLECTION_IMAGE", scanJob.shopId, scanJob.id, info),
      },
    );

    // 3c. 找出数据库中已有但本次扫描未返回的 Collection，标记为 NOT_FOUND (不存在)
    const existingCollectionTargets = await prisma.altTarget.findMany({
      where: {
        shopId: scanJob.shopId,
        altPlane: "COLLECTION_IMAGE_ALT",
        presentStatus: "PRESENT",
      },
      select: {
        writeTargetId: true,
        displayTitle: true,
        displayHandle: true,
      },
    });

    const absentCollections = existingCollectionTargets.filter(
      (existing) => !scannedCollectionIds.has(existing.writeTargetId),
    );

    // 系列已不存在于最新扫描结果，执行 sweep (陈旧记录清理)
    await runBatchesWithTimeoutSplit(
      chunkByWeight(
        absentCollections,
        PUBLISH_QUERY_BUDGET,
        () => COLLECTION_CONVERGE_ROUND_TRIPS,
      ),
      async (collectionBatch) => {
        await withLongTransaction(async (tx) => {
          for (const existing of collectionBatch) {
            await convergeCollection(tx, {
              shopId: scanJob.shopId,
              collectionId: existing.writeTargetId,
              image: null,
              collectionTitle: existing.displayTitle,
              collectionHandle: existing.displayHandle,
              scanJobId: scanJob.id,
            });
          }
        });
      },
      {
        onSplit: (info) =>
          logChunkSplit("COLLECTION_IMAGE_ABSENT_SWEEP", scanJob.shopId, scanJob.id, info),
      },
    );

    phaseTimer.mark(
      "collection",
      collectionTargets.length + absentCollections.length,
    );
  }

  // 4. 处理 ARTICLE_IMAGE 类型的资源
  if (successfulSet.has("ARTICLE_IMAGE")) {
    const articleTargets = resultTargets.filter(
      (target) => target.resourceType === "ARTICLE_IMAGE",
    );
    const articleCurrentKeys = new Set<string>();

    await runBatchesWithTimeoutSplit(
      chunkByWeight(articleTargets, PUBLISH_QUERY_BUDGET, () => 2),
      async (targetBatch) => {
        const impacted = await withLongTransaction(async (tx) =>
          publishTargetsChunk(tx, {
            shopId: scanJob.shopId,
            scanJobId: scanJob.id,
            resultTargets: targetBatch,
            currentKeys: articleCurrentKeys,
            now,
          }),
        );
        impacted.forEach((targetId) => impactedTargetIds.add(targetId));
        counts.publishedTargetCount += impacted.length;
      },
      {
        onSplit: (info) =>
          logChunkSplit("ARTICLE_IMAGE", scanJob.shopId, scanJob.id, info),
      },
    );

    // 4b. Sweep：把本次扫描未出现的 ARTICLE_IMAGE 目标标记为 NOT_FOUND。
    // 必须等全部块写入完成后、基于全量 currentKeys 判定，因此不能放进分块循环内。
    const absentIds = await withLongTransaction(async (tx) =>
      sweepAbsentTargets(tx, {
        shopId: scanJob.shopId,
        scanJobId: scanJob.id,
        altPlane: "ARTICLE_IMAGE_ALT",
        currentKeys: articleCurrentKeys,
      }),
    );
    absentIds.forEach((targetId) => impactedTargetIds.add(targetId));
    counts.publishedTargetCount += absentIds.length;

    phaseTimer.mark("article", articleTargets.length);
  }

  // 5. 对 ARTICLE_IMAGE 和 FILES 类型的受影响 targets 进行 candidate/projection 更新计算
  //    注：PRODUCT_MEDIA 由 convergeProduct 内聚管理，COLLECTION_IMAGE 由 convergeCollection 内聚管理
  await runBatchesWithTimeoutSplit(
    chunkByWeight(
      [...impactedTargetIds],
      PUBLISH_QUERY_BUDGET,
      () => IMPACTED_TARGET_ROUND_TRIPS,
    ),
    async (idBatch) => {
      const partial = await withLongTransaction((tx) =>
        recomputeCandidateAndProjectionChunk(tx, {
          shopId: scanJob.shopId,
          scanJobId: scanJob.id,
          targetIds: [...idBatch],
          now,
        }),
      );

      accumulateCounts(partial);
    },
    {
      onSplit: (info) =>
        logChunkSplit("IMPACTED_TARGETS", scanJob.shopId, scanJob.id, info),
    },
  );

  phaseTimer.mark("impacted_targets", impactedTargetIds.size);

  // [DEBUG] 诊断日志：追踪 lastPublishedScopeFlags 写入值
  const scopeFlagsToWrite = normalizeJsonForPrisma(scanJob.scopeFlags);
  logger.info(
    {
      shopId: scanJob.shopId,
      scanJobId: scanJob.id,
      scopeFlags: scanJob.scopeFlags,
      successfulResourceTypes,
      projectionCount: counts.projectionCount,
    },
    "publish.last-published-scope-flags-debug",
  );

  // 收尾事务：写店铺发布快照 + 发布完成标记。
  // publishStatus=PUBLISHED 是整批发布的提交点，前面的分块写入全部幂等，
  // 中途失败时 retry 会从头重跑并收敛到同一结果。
  await withLongTransaction(async (tx) => {
    await tx.shop.update({
      where: { id: scanJob.shopId },
      data: {
        lastPublishedScanJobId: scanJob.id,
        lastPublishedAt: now,
        lastPublishedScopeFlags: scopeFlagsToWrite,
      },
    });

    await tx.scanJob.update({
      where: { id: scanJob.id },
      data: {
        publishStatus: "PUBLISHED",
        publishedAt: now,
      },
    });
  });

  phaseTimer.mark("finalize");

  // 分段耗时明细：用于定位 publish 阶段的实际瓶颈段，按执行顺序输出
  logger.info(
    {
      shopId: input.shopId,
      scanJobId: input.scanJobId,
      totalMs: phaseTimer.totalMs,
      samples: phaseTimer.snapshot(),
    },
    "publish.phase-timings",
  );

  logger.info(
    {
      shopId: input.shopId,
      scanJobId: input.scanJobId,
      successfulResourceTypes,
      ...counts,
    },
    "publish-scan.success",
  );

  // ── 指标埋点：扫描完成 ──
  const missingAltCount = resultTargets.filter((t) => t.currentAltEmpty).length;
  recordMetric("scan.rows_total", resultTargets.length, {
    shop_domain: await resolveShopDomain(input.shopId),
  });
  recordMetric("scan.rows_missing_alt", missingAltCount, {
    shop_domain: await resolveShopDomain(input.shopId),
  });

  return {
    skipped: false,
    ...counts,
  };
}

function skippedResult(reason: NonNullable<PublishExecutionResult["reason"]>): PublishExecutionResult {
  return {
    skipped: true,
    reason,
    publishedTargetCount: 0,
    publishedUsageCount: 0,
    candidateCount: 0,
    projectionCount: 0,
  };
}

function parseSuccessfulResourceTypes(value: Prisma.JsonValue): ScanResourceType[] {
  if (!Array.isArray(value)) {
    return [];
  }

  return value.filter((item): item is ScanResourceType => {
    return (
      typeof item === "string" &&
      ALL_SCAN_RESOURCE_TYPES.includes(item as ScanResourceType)
    );
  });
}

function dedupeTargets(targets: ResultTargetRow[]): ResultTargetRow[] {
  const result = new Map<string, ResultTargetRow>();

  for (const target of targets) {
    result.set(buildTargetSliceKey(target.altPlane, target.writeTargetId, target.locale), target);
  }

  return [...result.values()];
}

function buildTargetSliceKey(
  altPlane: AltPlane,
  writeTargetId: string,
  locale: string,
): string {
  return [altPlane, writeTargetId, locale].join("::");
}

async function upsertPublishedTarget(
  tx: Prisma.TransactionClient,
  input: ResultTargetRow & {
    lastPublishedScanJobId: string;
    lastSeenAt: Date;
    presentStatus: PresentStatus;
  },
) {
  return tx.altTarget.upsert({
    where: {
      shopId_altPlane_writeTargetId_locale: {
        shopId: input.shopId,
        altPlane: input.altPlane,
        writeTargetId: input.writeTargetId,
        locale: input.locale,
      },
    },
    create: {
      shopId: input.shopId,
      altPlane: input.altPlane,
      writeTargetId: input.writeTargetId,
      locale: input.locale,
      displayTitle: input.displayTitle,
      displayHandle: input.displayHandle,
      previewUrl: input.previewUrl,
      currentAltText: input.currentAltText,
      currentAltEmpty: input.currentAltEmpty,
      lastPublishedScanJobId: input.lastPublishedScanJobId,
      lastSeenAt: input.lastSeenAt,
      presentStatus: input.presentStatus,
    },
    update: {
      displayTitle: input.displayTitle,
      displayHandle: input.displayHandle,
      previewUrl: input.previewUrl,
      currentAltText: input.currentAltText,
      currentAltEmpty: input.currentAltEmpty,
      lastPublishedScanJobId: input.lastPublishedScanJobId,
      lastSeenAt: input.lastSeenAt,
      presentStatus: input.presentStatus,
    },
    select: {
      id: true,
    },
  });
}

async function recomputeFileAltPresentStatus(
  tx: Prisma.TransactionClient,
  input: {
    scanJobId: string;
    targetIds: string[];
  },
): Promise<void> {
  if (input.targetIds.length === 0) {
    return;
  }

  const usages = await tx.imageUsage.findMany({
    where: {
      altTargetId: { in: input.targetIds },
      usageType: "PRODUCT",
    },
    select: {
      altTargetId: true,
      presentStatus: true,
    },
  });

  const hasPresentByTargetId = new Map<string, boolean>();
  for (const usage of usages) {
    if (usage.presentStatus === "PRESENT") {
      hasPresentByTargetId.set(usage.altTargetId, true);
    } else if (!hasPresentByTargetId.has(usage.altTargetId)) {
      hasPresentByTargetId.set(usage.altTargetId, false);
    }
  }

  for (const targetId of input.targetIds) {
    await tx.altTarget.update({
      where: { id: targetId },
      data: {
        presentStatus: resolveFileAltPresentStatus(
          hasPresentByTargetId.get(targetId) ? ["PRESENT"] : ["NOT_FOUND"],
        ),
        lastPublishedScanJobId: input.scanJobId,
      },
    });
  }
}

/**
 * 单块目标写入：按唯一键 upsert 该 plane 的目标并标记 PRESENT。
 * currentKeys 由调用方跨块累积，供后续 sweep 判定"本次扫描未出现"的目标。
 */
async function publishTargetsChunk(
  tx: Prisma.TransactionClient,
  input: {
    shopId: string;
    scanJobId: string;
    resultTargets: readonly ResultTargetRow[];
    currentKeys: Set<string>;
    now: Date;
  },
): Promise<string[]> {
  const impactedTargetIds: string[] = [];

  for (const target of input.resultTargets) {
    const publishedTarget = await upsertPublishedTarget(tx, {
      ...target,
      lastPublishedScanJobId: input.scanJobId,
      lastSeenAt: input.now,
      presentStatus: "PRESENT",
    });
    impactedTargetIds.push(publishedTarget.id);
    input.currentKeys.add(
      buildTargetSliceKey(target.altPlane, target.writeTargetId, target.locale),
    );
  }

  return impactedTargetIds;
}

/**
 * 单块 candidate / 分组投影重建：
 * 按 target 重算 altCandidate 状态，并重建 candidateGroupProjection。
 * 与 FILES / ARTICLE 目标的发布解耦，避免一次事务内混入过多写入。
 */
async function recomputeCandidateAndProjectionChunk(
  tx: Prisma.TransactionClient,
  input: {
    shopId: string;
    scanJobId: string;
    targetIds: string[];
    now: Date;
  },
): Promise<PublishTransactionCounts> {
  const chunkCounts: PublishTransactionCounts = {
    publishedTargetCount: 0,
    publishedUsageCount: 0,
    candidateCount: 0,
    projectionCount: 0,
  };

  const impactedTargets = await tx.altTarget.findMany({
    where: {
      id: { in: input.targetIds },
    },
    select: {
      id: true,
      altPlane: true,
      writeTargetId: true,
      displayTitle: true,
      displayHandle: true,
      currentAltEmpty: true,
      presentStatus: true,
      decorativeMark: {
        select: {
          isActive: true,
        },
      },
      altCandidate: {
        select: {
          id: true,
          status: true,
          draft: {
            select: {
              expiresAt: true,
            },
          },
        },
      },
    },
  });

  const candidateByTargetId = new Map<string, string>();

  for (const target of impactedTargets) {
    // 若 alt 已非空而装饰标记仍激活,先同事务内自动取消标记,恢复互斥不变式
    await deactivateMarkIfAltFilled(tx, {
      shopId: input.shopId,
      target,
      now: input.now,
    });

    const nextCandidate = computeNextCandidateState({
      target,
      now: input.now,
    });
    const candidate = await tx.altCandidate.upsert({
      where: {
        altTargetId: target.id,
      },
      create: {
        shopId: input.shopId,
        altTargetId: target.id,
        status: nextCandidate.status,
        missingReason: nextCandidate.missingReason,
        riskFlags: [],
        firstSeenAt: input.now,
        lastSeenAt: input.now,
        lastSeenScanJobId: input.scanJobId,
      },
      update: {
        status: nextCandidate.status,
        missingReason: nextCandidate.missingReason,
        lastSeenAt: input.now,
        lastSeenScanJobId: input.scanJobId,
      },
      select: {
        id: true,
      },
    });
    candidateByTargetId.set(target.id, candidate.id);
    chunkCounts.candidateCount += 1;
  }

  const presentUsages = await tx.imageUsage.findMany({
    where: {
      altTargetId: { in: input.targetIds },
      presentStatus: "PRESENT",
    },
    select: {
      altTargetId: true,
      usageType: true,
      usageId: true,
      title: true,
      handle: true,
      positionIndex: true,
    },
    orderBy: [{ usageType: "asc" }, { positionIndex: "asc" }, { usageId: "asc" }],
  });

  const usagesByTargetId = groupPresentUsagesByTargetId(presentUsages);

  for (const target of impactedTargets) {
    const altCandidateId = candidateByTargetId.get(target.id);
    if (!altCandidateId) {
      continue;
    }

    chunkCounts.projectionCount += await rebuildTargetProjections(tx, {
      shopId: input.shopId,
      scanJobId: input.scanJobId,
      target,
      altCandidateId,
      presentUsages: usagesByTargetId.get(target.id) ?? [],
    });
  }

  return chunkCounts;
}

/**
 * 单块事务因超时被二分重试时记录告警。
 * 出现该日志不代表失败(已自动重试成功), 而是提示单块往返预算对该库延迟仍偏高。
 */
function logChunkSplit(
  phase: string,
  shopId: string,
  scanJobId: string,
  info: BatchSplitInfo,
): void {
  logger.warn(
    {
      phase,
      shopId,
      scanJobId,
      originalSize: info.originalSize,
      splitSizes: info.splitSizes,
    },
    "publish.chunk-split-on-timeout",
  );
}

/**
 * 把该 plane 下本次扫描未出现的目标标记为 NOT_FOUND。
 * 必须基于全量 currentKeys 执行，故需在全部写入块完成后再调用。
 */
async function sweepAbsentTargets(
  tx: Prisma.TransactionClient,
  input: {
    shopId: string;
    scanJobId: string;
    altPlane: AltPlane;
    currentKeys: Set<string>;
  },
): Promise<string[]> {
  const existingTargets = await tx.altTarget.findMany({
    where: {
      shopId: input.shopId,
      altPlane: input.altPlane,
    },
    select: {
      id: true,
      altPlane: true,
      writeTargetId: true,
      locale: true,
    },
  });

  const absentIds = existingTargets
    .filter(
      (target) =>
        !input.currentKeys.has(
          buildTargetSliceKey(target.altPlane, target.writeTargetId, target.locale),
        ),
    )
    .map((target) => target.id);

  for (const idBatch of chunkArray(absentIds, ABSENT_SWEEP_CHUNK_SIZE)) {
    await tx.altTarget.updateMany({
      where: {
        id: { in: idBatch },
      },
      data: {
        presentStatus: "NOT_FOUND",
        lastPublishedScanJobId: input.scanJobId,
      },
    });
  }

  return absentIds;
}

export function computeNextCandidateState(input: {
  target: ImpactedTargetSummary;
  now: Date;
}): {
  status: AltCandidateStatus;
  missingReason: AltCandidateMissingReason | null;
} {
  if (input.target.presentStatus === "NOT_FOUND") {
    return {
      status: "NOT_FOUND",
      missingReason: null,
    };
  }

  if (!input.target.currentAltEmpty) {
    return {
      status: "RESOLVED",
      missingReason: null,
    };
  }

  if (input.target.decorativeMark?.isActive) {
    return {
      status: "DECORATIVE_SKIPPED",
      missingReason: null,
    };
  }

  const hasActiveDraft =
    input.target.altCandidate?.draft !== null &&
    input.target.altCandidate?.draft !== undefined &&
    input.target.altCandidate.draft.expiresAt.getTime() > input.now.getTime();

  if (hasActiveDraft) {
    return {
      status:
        input.target.altCandidate?.status === "WRITEBACK_FAILED_RETRYABLE"
          ? "WRITEBACK_FAILED_RETRYABLE"
          : "GENERATED",
      missingReason: null,
    };
  }

  return {
    status:
      input.target.altCandidate?.status === "GENERATION_FAILED_RETRYABLE"
        ? "GENERATION_FAILED_RETRYABLE"
        : "INITIAL",
    missingReason: "EMPTY",
  };
}

/**
 * 判定是否需要自动取消装饰性标记:
 * alt 已非空(外部写入)且装饰标记仍激活时,互斥不变式被破坏,应清除标记。
 * 纯函数,便于单测。
 */
export function shouldDeactivateMarkOnAltFilled(target: {
  currentAltEmpty: boolean;
  decorativeMark: { isActive: boolean } | null;
}): boolean {
  return !target.currentAltEmpty && target.decorativeMark?.isActive === true;
}

/**
 * 在扫描收敛事务内,当 alt 已非空而装饰标记仍激活时自动 deactivate 标记,
 * 恢复 "有 alt" 与 "有装饰标记" 的互斥不变式。
 * 幂等:仅对 isActive=true 的记录生效;调用方需在事务内调用。
 */
export async function deactivateMarkIfAltFilled(
  tx: Prisma.TransactionClient,
  input: { shopId: string; target: ImpactedTargetSummary; now: Date },
): Promise<void> {
  if (!shouldDeactivateMarkOnAltFilled(input.target)) {
    return;
  }

  const result = await tx.decorativeMark.updateMany({
    where: {
      shopId: input.shopId,
      altTargetId: input.target.id,
      isActive: true,
    },
    data: {
      isActive: false,
      unmarkedAt: input.now,
    },
  });

  if (result.count > 0) {
    logger.info(
      {
        shopId: input.shopId,
        altTargetId: input.target.id,
      },
      "publish.decorative-mark-auto-deactivated",
    );
  }
}

export function resolveFileAltPresentStatus(
  presentStatuses: PresentStatus[],
): PresentStatus {
  return presentStatuses.includes("PRESENT") ? "PRESENT" : "NOT_FOUND";
}

function groupPresentUsagesByTargetId(
  usages: Array<{
    altTargetId: string;
    usageType: ImageUsageType;
    usageId: string;
    title: string | null;
    handle: string | null;
    positionIndex: number | null;
  }>,
) {
  const result = new Map<
    string,
    Array<{
      usageType: ImageUsageType;
      usageId: string;
      title: string | null;
      handle: string | null;
      positionIndex: number | null;
    }>
  >();

  for (const usage of usages) {
    const bucket = result.get(usage.altTargetId);
    const entry = {
      usageType: usage.usageType,
      usageId: usage.usageId,
      title: usage.title,
      handle: usage.handle,
      positionIndex: usage.positionIndex,
    };

    if (bucket) {
      bucket.push(entry);
    } else {
      result.set(usage.altTargetId, [entry]);
    }
  }

  return result;
}

export async function rebuildTargetProjections(
  tx: Prisma.TransactionClient,
  input: {
    shopId: string;
    scanJobId: string;
    target: ImpactedTargetSummary;
    altCandidateId: string;
    presentUsages: Array<{
      usageType: ImageUsageType;
      usageId: string;
      title: string | null;
      handle: string | null;
      positionIndex: number | null;
    }>;
  },
): Promise<number> {
  if (input.target.altPlane === "FILE_ALT") {
    const productUsages = input.presentUsages
      .filter((usage) => usage.usageType === "PRODUCT")
      .sort(compareProductUsage);
    const productCount = productUsages.length;
    let upsertCount = 0;

    if (productCount > 0) {
      const primary = productUsages[0];
      await upsertGroupProjection(tx, {
        shopId: input.shopId,
        scanJobId: input.scanJobId,
        groupType: "PRODUCT_MEDIA",
        altCandidateId: input.altCandidateId,
        altTargetId: input.target.id,
        primaryUsageType: "PRODUCT",
        primaryUsageId: primary.usageId,
        primaryTitle: primary.title ?? input.target.displayTitle,
        primaryHandle: primary.handle ?? input.target.displayHandle,
        primaryPositionIndex: primary.positionIndex ?? null,
        additionalUsageCount: productCount - 1,
        usageCountPresent: productCount,
        impactScopeSummary: {
          productUsageCountPresent: productCount,
        },
      });
      upsertCount += 1;
      // 有商品引用时，FILES 投影无意义
      await deleteGroupProjection(tx, input.shopId, input.altCandidateId, "FILES");
    } else {
      await deleteGroupProjection(tx, input.shopId, input.altCandidateId, "PRODUCT_MEDIA");

      // 无商品引用时，以 SELF 自引用保持 FILES 分组可见
      if (input.target.presentStatus === "PRESENT") {
        await upsertGroupProjection(tx, {
          shopId: input.shopId,
          scanJobId: input.scanJobId,
          groupType: "FILES",
          altCandidateId: input.altCandidateId,
          altTargetId: input.target.id,
          primaryUsageType: "SELF",
          primaryUsageId: input.target.writeTargetId,
          primaryTitle: input.target.displayTitle,
          primaryHandle: input.target.displayHandle,
          primaryPositionIndex: null,
          additionalUsageCount: 0,
          usageCountPresent: 0,
          impactScopeSummary: {},
        });
        upsertCount += 1;
      } else {
        await deleteGroupProjection(tx, input.shopId, input.altCandidateId, "FILES");
      }
    }

    return upsertCount;
  }

  if (input.target.altPlane === "COLLECTION_IMAGE_ALT") {
    if (input.target.presentStatus === "PRESENT") {
      await upsertGroupProjection(tx, {
        shopId: input.shopId,
        scanJobId: input.scanJobId,
        groupType: "COLLECTION",
        altCandidateId: input.altCandidateId,
        altTargetId: input.target.id,
        primaryUsageType: "SELF",
        primaryUsageId: input.target.writeTargetId,
        primaryTitle: input.target.displayTitle,
        primaryHandle: input.target.displayHandle,
        primaryPositionIndex: null,
        additionalUsageCount: 0,
        usageCountPresent: 1,
        impactScopeSummary: {},
      });
      return 1;
    }

    await deleteGroupProjection(tx, input.shopId, input.altCandidateId, "COLLECTION");
    return 0;
  }

  if (input.target.presentStatus === "PRESENT") {
    await upsertGroupProjection(tx, {
      shopId: input.shopId,
      scanJobId: input.scanJobId,
      groupType: "ARTICLE",
      altCandidateId: input.altCandidateId,
      altTargetId: input.target.id,
      primaryUsageType: "SELF",
      primaryUsageId: input.target.writeTargetId,
      primaryTitle: input.target.displayTitle,
      primaryHandle: input.target.displayHandle,
      primaryPositionIndex: null,
      additionalUsageCount: 0,
      usageCountPresent: 1,
      impactScopeSummary: {},
    });
    return 1;
  }

  await deleteGroupProjection(tx, input.shopId, input.altCandidateId, "ARTICLE");
  return 0;
}

function compareProductUsage(
  left: { positionIndex: number | null; usageId: string },
  right: { positionIndex: number | null; usageId: string },
): number {
  if (left.positionIndex === null && right.positionIndex === null) {
    return left.usageId.localeCompare(right.usageId);
  }

  if (left.positionIndex === null) {
    return 1;
  }

  if (right.positionIndex === null) {
    return -1;
  }

  if (left.positionIndex !== right.positionIndex) {
    return left.positionIndex - right.positionIndex;
  }

  return left.usageId.localeCompare(right.usageId);
}

async function upsertGroupProjection(
  tx: Prisma.TransactionClient,
  input: {
    shopId: string;
    scanJobId: string;
    groupType: CandidateGroupType;
    altCandidateId: string;
    altTargetId: string;
    primaryUsageType: CandidateGroupPrimaryUsageType;
    primaryUsageId: string;
    primaryTitle: string | null;
    primaryHandle: string | null;
    primaryPositionIndex: number | null;
    additionalUsageCount: number;
    usageCountPresent: number;
    impactScopeSummary: Prisma.JsonObject;
  },
): Promise<void> {
  await tx.candidateGroupProjection.upsert({
    where: {
      shopId_groupType_altCandidateId: {
        shopId: input.shopId,
        groupType: input.groupType,
        altCandidateId: input.altCandidateId,
      },
    },
    create: {
      shopId: input.shopId,
      groupType: input.groupType,
      altCandidateId: input.altCandidateId,
      altTargetId: input.altTargetId,
      primaryUsageType: input.primaryUsageType,
      primaryUsageId: input.primaryUsageId,
      primaryTitle: input.primaryTitle,
      primaryHandle: input.primaryHandle,
      primaryPositionIndex: input.primaryPositionIndex,
      additionalUsageCount: input.additionalUsageCount,
      usageCountPresent: input.usageCountPresent,
      impactScopeSummary: input.impactScopeSummary,
      lastPublishedScanJobId: input.scanJobId,
    },
    update: {
      altTargetId: input.altTargetId,
      primaryUsageType: input.primaryUsageType,
      primaryUsageId: input.primaryUsageId,
      primaryTitle: input.primaryTitle,
      primaryHandle: input.primaryHandle,
      primaryPositionIndex: input.primaryPositionIndex,
      additionalUsageCount: input.additionalUsageCount,
      usageCountPresent: input.usageCountPresent,
      impactScopeSummary: input.impactScopeSummary,
      lastPublishedScanJobId: input.scanJobId,
    },
  });
}

async function deleteGroupProjection(
  tx: Prisma.TransactionClient,
  shopId: string,
  altCandidateId: string,
  groupType: CandidateGroupType,
): Promise<void> {
  await tx.candidateGroupProjection.deleteMany({
    where: {
      shopId,
      altCandidateId,
      groupType,
    },
  });
}

function isNonNull<T>(value: T | null | undefined): value is T {
  return value !== null && value !== undefined;
}

function normalizeJsonForPrisma(
  value: Prisma.JsonValue,
): Prisma.InputJsonValue | Prisma.NullableJsonNullValueInput {
  return value === null ? Prisma.JsonNull : (value as Prisma.InputJsonValue);
}

async function resolveShopDomain(shopId: string): Promise<string> {
  const shop = await prisma.shop.findUnique({
    where: { id: shopId },
    select: { shopDomain: true },
  });
  return shop?.shopDomain ?? "unknown";
}
