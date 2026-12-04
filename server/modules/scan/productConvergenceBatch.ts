/**
 * File: server/modules/scan/productConvergenceBatch.ts
 * Purpose: 批量版商品收敛。语义与 productConvergence.convergeProduct 完全等价，
 *          但把「每商品多次往返」压成「整批固定次数往返」。
 *
 * 背景（实测数据支撑）：
 *   生产 publish 阶段 `product_media_converge` 段 94 张图耗时 74.4s，按单次往返 68ms 换算
 *   约 1087 次串行往返，其中逐图写入仅 470 次，其余 616 次是「按商品重复执行的同构查询」
 *   （每商品 imageUsage.findMany / altTarget.findMany / updateMany 各一遍）。
 *   批量版把这些同构查询合并为整批一次，往返数与商品数解耦。
 *
 * 实现约定：
 *   - 新建行一律走 createMany（由 Prisma 生成 cuid），已存在行走参数化 $executeRaw
 *     的 `UPDATE ... FROM (VALUES ...)`；因此无需在应用层生成主键，也不改变 id 格式。
 *   - 不修改 convergeProduct：增量扫描与商品删除仍复用原实现。
 *   - 计数语义与原实现一一对应（publishedTargetCount / publishedUsageCount /
 *     candidateCount / projectionCount）。
 */
import {
  AltCandidateMissingReason,
  AltCandidateStatus,
  AltPlane,
  ImageUsageType,
  PresentStatus,
  Prisma,
} from "@prisma/client";
import type { ConvergeMediaImage, ConvergeProductResult } from "./productConvergence";
import {
  computeNextCandidateState,
  shouldDeactivateMarkOnAltFilled,
} from "./catalog/publish.service";
import { createLogger } from "../../utils/logger";

const logger = createLogger({ module: "product-convergence-batch" });

const DEFAULT_LOCALE = "default";

/** 单个商品的批量收敛输入 */
export interface ConvergeProductBatchItem {
  productId: string;
  mediaImages: ConvergeMediaImage[];
  productTitle: string | null;
  productHandle: string | null;
}

export interface ConvergeProductBatchInput {
  shopId: string;
  /** 发布场景必定已知；批量版不支持自动寻回，避免每商品一次 shop 查询 */
  scanJobId: string;
  /** 统一时间戳，替代原实现中每商品 new Date() 的抖动 */
  now: Date;
  items: ConvergeProductBatchItem[];
}

/** 收敛后被触及的目标摘要，字段与 publish.service 的 ImpactedTargetSummary 对齐 */
interface BatchTargetSummary {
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

/** 待写入的投影项（upsert 语义） */
interface ProjectionUpsertRow {
  altCandidateId: string;
  altTargetId: string;
  groupType: "PRODUCT_MEDIA" | "FILES";
  primaryUsageType: "PRODUCT" | "SELF";
  primaryUsageId: string;
  primaryTitle: string | null;
  primaryHandle: string | null;
  primaryPositionIndex: number | null;
  additionalUsageCount: number;
  usageCountPresent: number;
  impactScopeSummary: Prisma.InputJsonValue;
}

/**
 * 批量收敛入口：等价于对 items 中每个商品依次调用 convergeProduct。
 *
 * 往返次数（与商品数/图片数基本无关）：
 *   读已存在 target 1 + 补全元数据 1 + 建 target 1 + 回读 1 + 更新 target 1
 *   + 读 usage 1 + 建 usage 1 + 更新 usage 1 + sweep 1
 *   + 读 allUsages 1 + 分组更新 target 2
 *   + 读 impactedTargets 1 + 批量取消装饰标记 1
 *   + 读 candidate 1 + 建 candidate 1 + 更新 candidate 1 + 回读 candidate 1
 *   + 读 presentUsages 1 + 建 projection 1 + 更新 projection 1 + 删 projection 1
 *   ≈ 21 次
 */
export async function convergeProductsBatch(
  tx: Prisma.TransactionClient,
  input: ConvergeProductBatchInput,
): Promise<ConvergeProductResult> {
  const result: ConvergeProductResult = {
    publishedTargetCount: 0,
    publishedUsageCount: 0,
    candidateCount: 0,
    projectionCount: 0,
  };

  if (input.items.length === 0) {
    return result;
  }

  const { shopId, scanJobId, now } = input;

  // ── 1. 汇总本批全部图片（按 writeTargetId 去重，同一图不会跨商品） ──
  const imageById = new Map<string, ConvergeMediaImage>();
  for (const item of input.items) {
    for (const image of item.mediaImages) {
      imageById.set(image.id, image);
    }
  }
  const imageIds = [...imageById.keys()];
  const productIds = input.items.map((item) => item.productId);

  // ── 2. 元数据补全源：本批商品已有的 imageUsage 中的 title/handle ──
  //     原实现每商品发一次 imageUsage.findFirst，此处合并为一次。
  const metadataSource = new Map<string, { title: string | null; handle: string | null }>();
  if (input.items.some((item) => !item.productTitle || !item.productHandle)) {
    const rows = await tx.imageUsage.findMany({
      where: {
        shopId,
        usageType: ImageUsageType.PRODUCT,
        usageId: { in: productIds },
        OR: [{ title: { not: null } }, { handle: { not: null } }],
      },
      select: { usageId: true, title: true, handle: true },
    });
    for (const row of rows) {
      if (!metadataSource.has(row.usageId)) {
        metadataSource.set(row.usageId, { title: row.title, handle: row.handle });
      }
    }
  }

  // 每个商品解析出最终的 title/handle
  const productMeta = new Map<string, { title: string | null; handle: string | null }>();
  for (const item of input.items) {
    const fallback = metadataSource.get(item.productId);
    productMeta.set(item.productId, {
      title: item.productTitle ?? fallback?.title ?? null,
      handle: item.productHandle ?? fallback?.handle ?? null,
    });
  }

  // ── 3. 已存在的 FILE_ALT target ──
  const existingTargets =
    imageIds.length > 0
      ? await tx.altTarget.findMany({
          where: {
            shopId,
            altPlane: AltPlane.FILE_ALT,
            writeTargetId: { in: imageIds },
            locale: DEFAULT_LOCALE,
          },
          select: { id: true, writeTargetId: true },
        })
      : [];
  const targetIdByWriteTargetId = new Map<string, string>(
    existingTargets.map((row) => [row.writeTargetId, row.id]),
  );

  // ── 4. 新建缺失的 target（displayTitle/displayHandle 取所属商品） ──
  //     原 upsert 的 create 分支带 displayTitle/displayHandle，update 分支不带，此处保持一致。
  const imageOwnerMeta = new Map<string, { title: string | null; handle: string | null }>();
  for (const item of input.items) {
    const meta = productMeta.get(item.productId);
    if (!meta) {
      continue;
    }
    for (const image of item.mediaImages) {
      imageOwnerMeta.set(image.id, meta);
    }
  }

  const targetsToCreate = imageIds
    .filter((imageId) => !targetIdByWriteTargetId.has(imageId))
    .map((imageId) => {
      const image = imageById.get(imageId);
      const meta = imageOwnerMeta.get(imageId);
      return {
        shopId,
        altPlane: AltPlane.FILE_ALT,
        writeTargetId: imageId,
        locale: DEFAULT_LOCALE,
        displayTitle: meta?.title ?? null,
        displayHandle: meta?.handle ?? null,
        previewUrl: image?.url ?? null,
        currentAltText: image?.alt ?? null,
        currentAltEmpty: image?.alt === null || image?.alt === undefined || image?.alt === "",
        lastPublishedScanJobId: scanJobId,
        lastSeenAt: now,
        presentStatus: PresentStatus.PRESENT,
      };
    });

  if (targetsToCreate.length > 0) {
    await tx.altTarget.createMany({ data: targetsToCreate, skipDuplicates: true });
  }

  // ── 5. 回读本批全部 target id（新建的需要拿到 id 才能写 usage） ──
  if (targetsToCreate.length > 0) {
    const created = await tx.altTarget.findMany({
      where: {
        shopId,
        altPlane: AltPlane.FILE_ALT,
        writeTargetId: { in: targetsToCreate.map((row) => row.writeTargetId) },
        locale: DEFAULT_LOCALE,
      },
      select: { id: true, writeTargetId: true },
    });
    for (const row of created) {
      targetIdByWriteTargetId.set(row.writeTargetId, row.id);
    }
  }

  // ── 6. 更新已存在 target 的易变字段（原 upsert 的 update 分支） ──
  const existingWriteTargetIds = new Set(existingTargets.map((row) => row.writeTargetId));
  const targetUpdates = imageIds
    .filter((imageId) => existingWriteTargetIds.has(imageId))
    .map((imageId) => {
      const image = imageById.get(imageId);
      return {
        id: targetIdByWriteTargetId.get(imageId) as string,
        previewUrl: image?.url ?? null,
        currentAltText: image?.alt ?? null,
        currentAltEmpty:
          image?.alt === null || image?.alt === undefined || image?.alt === "",
      };
    });

  await updateAltTargetRows(tx, targetUpdates, scanJobId, now);
  result.publishedTargetCount = imageIds.filter((id) => targetIdByWriteTargetId.has(id)).length;

  // ── 7. 已存在的 imageUsage（本批商品维度） ──
  const existingUsages = await tx.imageUsage.findMany({
    where: {
      shopId,
      usageType: ImageUsageType.PRODUCT,
      usageId: { in: productIds },
    },
    select: { id: true, altTargetId: true, usageId: true },
  });
  const usageIdByKey = new Map<string, string>(
    existingUsages.map((row) => [usageKey(row.altTargetId, row.usageId), row.id]),
  );

  // ── 8. 构造本批应存在的 usage（每图 × 所属商品） ──
  interface PendingUsage {
    shopId: string;
    altTargetId: string;
    usageType: ImageUsageType;
    usageId: string;
    title: string | null;
    handle: string | null;
    positionIndex: number | null;
    lastPublishedScanJobId: string;
    lastSeenAt: Date;
    lastSeenScanJobId: string;
    presentStatus: PresentStatus;
  }

  const desiredUsages: PendingUsage[] = [];
  /** 每个商品当前应存在的 targetId 集合，供 sweep 使用 */
  const currentTargetIdsByProduct = new Map<string, Set<string>>();

  for (const item of input.items) {
    const meta = productMeta.get(item.productId);
    const currentTargetIds = new Set<string>();
    let positionIndex = 0;

    for (const image of item.mediaImages) {
      const altTargetId = targetIdByWriteTargetId.get(image.id);
      if (!altTargetId) {
        continue;
      }
      const resolvedPosition = image.positionIndex !== undefined ? image.positionIndex : positionIndex;
      positionIndex += 1;

      desiredUsages.push({
        shopId,
        altTargetId,
        usageType: ImageUsageType.PRODUCT,
        usageId: item.productId,
        title: meta?.title ?? null,
        handle: meta?.handle ?? null,
        positionIndex: resolvedPosition,
        lastPublishedScanJobId: scanJobId,
        lastSeenAt: now,
        lastSeenScanJobId: scanJobId,
        presentStatus: PresentStatus.PRESENT,
      });
      currentTargetIds.add(altTargetId);
    }

    currentTargetIdsByProduct.set(item.productId, currentTargetIds);
  }

  // ── 9. 新建缺失 usage ──
  const usagesToCreate = desiredUsages.filter(
    (row) => !usageIdByKey.has(usageKey(row.altTargetId, row.usageId)),
  );
  if (usagesToCreate.length > 0) {
    await tx.imageUsage.createMany({ data: usagesToCreate, skipDuplicates: true });
    const created = await tx.imageUsage.findMany({
      where: {
        shopId,
        usageType: ImageUsageType.PRODUCT,
        usageId: { in: productIds },
      },
      select: { id: true, altTargetId: true, usageId: true },
    });
    for (const row of created) {
      usageIdByKey.set(usageKey(row.altTargetId, row.usageId), row.id);
    }
  }

  // ── 10. 更新已存在 usage ──
  const usageUpdates = desiredUsages
    .map((row) => ({
      id: usageIdByKey.get(usageKey(row.altTargetId, row.usageId)),
      title: row.title,
      handle: row.handle,
      positionIndex: row.positionIndex,
    }))
    .filter((row): row is { id: string; title: string | null; handle: string | null; positionIndex: number | null } =>
      typeof row.id === "string",
    );

  await updateImageUsageRows(tx, usageUpdates, scanJobId, now);
  result.publishedUsageCount = desiredUsages.length;

  // ── 11. 陈旧 usage 清理（等价于原实现按商品逐个 sweep，合并为一次 updateMany） ──
  const sweptTargetIds = new Set<string>();
  const usageIdsToSweep: string[] = [];
  for (const usage of existingUsages) {
    const currentTargetIds = currentTargetIdsByProduct.get(usage.usageId);
    if (!currentTargetIds) {
      // 该 usage 属于本批未处理的商品，不应触碰
      continue;
    }
    if (!currentTargetIds.has(usage.altTargetId)) {
      usageIdsToSweep.push(usage.id);
      sweptTargetIds.add(usage.altTargetId);
    }
  }

  if (usageIdsToSweep.length > 0) {
    await tx.imageUsage.updateMany({
      where: { id: { in: usageIdsToSweep } },
      data: {
        presentStatus: PresentStatus.NOT_FOUND,
        lastPublishedScanJobId: scanJobId,
      },
    });
  }

  // ── 12. 被触及的目标集合 ──
  const impactedTargetIdList = [
    ...new Set([...currentTargetIdsByProduct.values()].flatMap((set) => [...set])),
    ...sweptTargetIds,
  ];

  if (impactedTargetIdList.length === 0) {
    return result;
  }

  // ── 13. 重算 presentStatus：查一次、按状态分两条 updateMany（与原实现一致） ──
  const allUsages = await tx.imageUsage.findMany({
    where: {
      altTargetId: { in: impactedTargetIdList },
      usageType: ImageUsageType.PRODUCT,
    },
    select: { altTargetId: true, presentStatus: true },
  });

  const hasPresentByTargetId = new Map<string, boolean>();
  for (const usage of allUsages) {
    if (usage.presentStatus === PresentStatus.PRESENT) {
      hasPresentByTargetId.set(usage.altTargetId, true);
    } else if (!hasPresentByTargetId.has(usage.altTargetId)) {
      hasPresentByTargetId.set(usage.altTargetId, false);
    }
  }

  const presentTargetIds: string[] = [];
  const absentTargetIds: string[] = [];
  for (const targetId of impactedTargetIdList) {
    if (hasPresentByTargetId.get(targetId) === true) {
      presentTargetIds.push(targetId);
    } else {
      absentTargetIds.push(targetId);
    }
  }

  if (presentTargetIds.length > 0) {
    await tx.altTarget.updateMany({
      where: { id: { in: presentTargetIds } },
      data: { presentStatus: PresentStatus.PRESENT, lastPublishedScanJobId: scanJobId },
    });
  }
  if (absentTargetIds.length > 0) {
    await tx.altTarget.updateMany({
      where: { id: { in: absentTargetIds } },
      data: { presentStatus: PresentStatus.NOT_FOUND, lastPublishedScanJobId: scanJobId },
    });
  }

  // ── 14. 读取被触及目标的完整摘要（含装饰标记与现有 candidate） ──
  const impactedTargets = (await tx.altTarget.findMany({
    where: { id: { in: impactedTargetIdList } },
    select: {
      id: true,
      altPlane: true,
      writeTargetId: true,
      displayTitle: true,
      displayHandle: true,
      currentAltEmpty: true,
      presentStatus: true,
      decorativeMark: { select: { isActive: true } },
      altCandidate: {
        select: { id: true, status: true, draft: { select: { expiresAt: true } } },
      },
    },
  })) as BatchTargetSummary[];

  // ── 15. 批量取消装饰标记（原实现逐 target 调用，此处合并为一条 updateMany） ──
  const markToDeactivate = impactedTargets
    .filter((target) => shouldDeactivateMarkOnAltFilled(target))
    .map((target) => target.id);

  if (markToDeactivate.length > 0) {
    await tx.decorativeMark.updateMany({
      where: { shopId, altTargetId: { in: markToDeactivate }, isActive: true },
      data: { isActive: false, unmarkedAt: now },
    });
    logger.info(
      { shopId, count: markToDeactivate.length, altTargetIds: markToDeactivate },
      "publish.decorative-mark-auto-deactivated",
    );
  }

  // ── 16. 批量写入 candidate ──
  const candidateStateByTargetId = new Map<
    string,
    { status: AltCandidateStatus; missingReason: AltCandidateMissingReason | null }
  >();
  for (const target of impactedTargets) {
    candidateStateByTargetId.set(
      target.id,
      computeNextCandidateState({
        target: {
          id: target.id,
          altPlane: target.altPlane,
          writeTargetId: target.writeTargetId,
          displayTitle: target.displayTitle,
          displayHandle: target.displayHandle,
          currentAltEmpty: target.currentAltEmpty,
          presentStatus: target.presentStatus,
          decorativeMark: target.decorativeMark,
          altCandidate: target.altCandidate,
        },
        now,
      }),
    );
  }

  const candidatesToCreate = impactedTargets
    .filter((target) => !target.altCandidate)
    .map((target) => {
      const state = candidateStateByTargetId.get(target.id);
      return {
        shopId,
        altTargetId: target.id,
        status: state?.status ?? AltCandidateStatus.INITIAL,
        missingReason: state?.missingReason ?? null,
        riskFlags: [] as Prisma.InputJsonValue,
        firstSeenAt: now,
        lastSeenAt: now,
        lastSeenScanJobId: scanJobId,
      };
    });

  if (candidatesToCreate.length > 0) {
    await tx.altCandidate.createMany({ data: candidatesToCreate, skipDuplicates: true });
  }

  const candidateUpdates = impactedTargets
    .filter((target) => target.altCandidate)
    .map((target) => {
      const state = candidateStateByTargetId.get(target.id);
      return {
        id: target.altCandidate?.id as string,
        status: state?.status ?? AltCandidateStatus.INITIAL,
        missingReason: state?.missingReason ?? null,
      };
    });

  await updateAltCandidateRows(tx, candidateUpdates, scanJobId, now);

  // 回读 candidate id（新建的未带回主键）
  const candidateRows = await tx.altCandidate.findMany({
    where: { altTargetId: { in: impactedTargetIdList } },
    select: { id: true, altTargetId: true },
  });
  const candidateIdByTargetId = new Map<string, string>(
    candidateRows.map((row) => [row.altTargetId, row.id]),
  );
  result.candidateCount = candidateIdByTargetId.size;

  // ── 17. 读取 present usages 并重建投影 ──
  const presentUsages = await tx.imageUsage.findMany({
    where: {
      altTargetId: { in: impactedTargetIdList },
      presentStatus: PresentStatus.PRESENT,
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

  const usagesByTargetId = new Map<string, typeof presentUsages>();
  for (const usage of presentUsages) {
    const list = usagesByTargetId.get(usage.altTargetId) ?? [];
    list.push(usage);
    usagesByTargetId.set(usage.altTargetId, list);
  }

  const projectionUpserts: ProjectionUpsertRow[] = [];
  /** groupType -> 需要删除的 altCandidateId */
  const projectionDeletes = new Map<string, Set<string>>();

  for (const target of impactedTargets) {
    const altCandidateId = candidateIdByTargetId.get(target.id);
    if (!altCandidateId) {
      continue;
    }

    const usages = usagesByTargetId.get(target.id) ?? [];
    const productUsages = usages
      .filter((usage) => usage.usageType === ImageUsageType.PRODUCT)
      .sort(compareProductUsage);
    const productCount = productUsages.length;

    if (productCount > 0) {
      const primary = productUsages[0];
      projectionUpserts.push({
        altCandidateId,
        altTargetId: target.id,
        groupType: "PRODUCT_MEDIA",
        primaryUsageType: "PRODUCT",
        primaryUsageId: primary.usageId,
        primaryTitle: primary.title ?? target.displayTitle,
        primaryHandle: primary.handle ?? target.displayHandle,
        primaryPositionIndex: primary.positionIndex ?? null,
        additionalUsageCount: productCount - 1,
        usageCountPresent: productCount,
        impactScopeSummary: { productUsageCountPresent: productCount },
      });
      // 有商品引用时，FILES 投影无意义
      addProjectionDelete(projectionDeletes, "FILES", altCandidateId);
      continue;
    }

    addProjectionDelete(projectionDeletes, "PRODUCT_MEDIA", altCandidateId);
    if (target.presentStatus === PresentStatus.PRESENT) {
      projectionUpserts.push({
        altCandidateId,
        altTargetId: target.id,
        groupType: "FILES",
        primaryUsageType: "SELF",
        primaryUsageId: target.writeTargetId,
        primaryTitle: target.displayTitle,
        primaryHandle: target.displayHandle,
        primaryPositionIndex: null,
        additionalUsageCount: 0,
        usageCountPresent: 0,
        impactScopeSummary: {},
      });
    } else {
      addProjectionDelete(projectionDeletes, "FILES", altCandidateId);
    }
  }

  // 同一 (altCandidateId, groupType) 若既 upsert 又 delete，以 upsert 为准
  for (const row of projectionUpserts) {
    projectionDeletes.get(row.groupType)?.delete(row.altCandidateId);
  }

  await upsertProjections(tx, shopId, projectionUpserts, scanJobId, now);
  await deleteProjections(tx, shopId, projectionDeletes);
  result.projectionCount = projectionUpserts.length;

  return result;
}

// ============================================================
// 内部工具
// ============================================================

function usageKey(altTargetId: string, usageId: string): string {
  return `${altTargetId}::${usageId}`;
}

function addProjectionDelete(
  bucket: Map<string, Set<string>>,
  groupType: string,
  altCandidateId: string,
): void {
  const set = bucket.get(groupType) ?? new Set<string>();
  set.add(altCandidateId);
  bucket.set(groupType, set);
}

/** 与 publish.service 的 compareProductUsage 保持一致 */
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

/** 批量更新已存在的 alt_target（原 upsert 的 update 分支字段集） */
async function updateAltTargetRows(
  tx: Prisma.TransactionClient,
  rows: Array<{
    id: string;
    previewUrl: string | null;
    currentAltText: string | null;
    currentAltEmpty: boolean;
  }>,
  scanJobId: string,
  now: Date,
): Promise<void> {
  if (rows.length === 0) {
    return;
  }

  const values = rows.map(
    (row) =>
      Prisma.sql`(${row.id}::text, ${row.previewUrl}::text, ${row.currentAltText}::text, ${row.currentAltEmpty}::boolean)`,
  );

  await tx.$executeRaw`
    UPDATE "alt_target" AS t
    SET "preview_url" = v.preview_url,
        "current_alt_text" = v.current_alt_text,
        "current_alt_empty" = v.current_alt_empty,
        "last_published_scan_job_id" = ${scanJobId}::text,
        "last_seen_at" = ${now}::timestamptz,
        "present_status" = 'PRESENT'::"PresentStatus",
        "updated_at" = ${now}::timestamptz
    FROM (VALUES ${Prisma.join(values)}) AS v(id, preview_url, current_alt_text, current_alt_empty)
    WHERE t."id" = v.id
  `;
}

/** 批量更新已存在的 image_usage */
async function updateImageUsageRows(
  tx: Prisma.TransactionClient,
  rows: Array<{
    id: string;
    title: string | null;
    handle: string | null;
    positionIndex: number | null;
  }>,
  scanJobId: string,
  now: Date,
): Promise<void> {
  if (rows.length === 0) {
    return;
  }

  const values = rows.map(
    (row) =>
      Prisma.sql`(${row.id}::text, ${row.title}::text, ${row.handle}::text, ${row.positionIndex}::integer)`,
  );

  await tx.$executeRaw`
    UPDATE "image_usage" AS u
    SET "title" = v.title,
        "handle" = v.handle,
        "position_index" = v.position_index,
        "last_published_scan_job_id" = ${scanJobId}::text,
        "last_seen_at" = ${now}::timestamptz,
        "last_seen_scan_job_id" = ${scanJobId}::text,
        "present_status" = 'PRESENT'::"PresentStatus",
        "updated_at" = ${now}::timestamptz
    FROM (VALUES ${Prisma.join(values)}) AS v(id, title, handle, position_index)
    WHERE u."id" = v.id
  `;
}

/** 批量更新已存在的 alt_candidate */
async function updateAltCandidateRows(
  tx: Prisma.TransactionClient,
  rows: Array<{
    id: string;
    status: AltCandidateStatus;
    missingReason: AltCandidateMissingReason | null;
  }>,
  scanJobId: string,
  now: Date,
): Promise<void> {
  if (rows.length === 0) {
    return;
  }

  const values = rows.map(
    (row) =>
      Prisma.sql`(${row.id}::text, ${row.status}::text, ${row.missingReason}::text)`,
  );

  await tx.$executeRaw`
    UPDATE "alt_candidate" AS c
    SET "status" = v.status::"AltCandidateStatus",
        "missing_reason" = v.missing_reason::"AltCandidateMissingReason",
        "last_seen_at" = ${now}::timestamptz,
        "last_seen_scan_job_id" = ${scanJobId}::text,
        "updated_at" = ${now}::timestamptz
    FROM (VALUES ${Prisma.join(values)}) AS v(id, status, missing_reason)
    WHERE c."id" = v.id
  `;
}

/** 批量 upsert 投影：先查已有，再 createMany 新增，最后批量 UPDATE 已有 */
async function upsertProjections(
  tx: Prisma.TransactionClient,
  shopId: string,
  rows: ProjectionUpsertRow[],
  scanJobId: string,
  now: Date,
): Promise<void> {
  if (rows.length === 0) {
    return;
  }

  const existing = await tx.candidateGroupProjection.findMany({
    where: {
      shopId,
      altCandidateId: { in: [...new Set(rows.map((row) => row.altCandidateId))] },
      groupType: { in: [...new Set(rows.map((row) => row.groupType))] },
    },
    select: { id: true, altCandidateId: true, groupType: true },
  });
  const idByKey = new Map<string, string>(
    existing.map((row) => [`${row.altCandidateId}::${row.groupType}`, row.id]),
  );

  const toCreate = rows.filter(
    (row) => !idByKey.has(`${row.altCandidateId}::${row.groupType}`),
  );
  if (toCreate.length > 0) {
    await tx.candidateGroupProjection.createMany({
      data: toCreate.map((row) => ({
        shopId,
        groupType: row.groupType,
        altCandidateId: row.altCandidateId,
        altTargetId: row.altTargetId,
        primaryUsageType: row.primaryUsageType,
        primaryUsageId: row.primaryUsageId,
        primaryTitle: row.primaryTitle,
        primaryHandle: row.primaryHandle,
        primaryPositionIndex: row.primaryPositionIndex,
        additionalUsageCount: row.additionalUsageCount,
        usageCountPresent: row.usageCountPresent,
        impactScopeSummary: row.impactScopeSummary,
        lastPublishedScanJobId: scanJobId,
      })),
      skipDuplicates: true,
    });
  }

  const toUpdate = rows
    .map((row) => ({
      id: idByKey.get(`${row.altCandidateId}::${row.groupType}`),
      ...row,
    }))
    .filter((row): row is typeof row & { id: string } => typeof row.id === "string");

  if (toUpdate.length === 0) {
    return;
  }

  const values = toUpdate.map(
    (row) =>
      Prisma.sql`(${row.id}::text, ${row.altTargetId}::text, ${row.primaryUsageType}::text, ${row.primaryUsageId}::text, ${row.primaryTitle}::text, ${row.primaryHandle}::text, ${row.primaryPositionIndex}::integer, ${row.additionalUsageCount}::integer, ${row.usageCountPresent}::integer, ${JSON.stringify(row.impactScopeSummary)}::jsonb)`,
  );

  await tx.$executeRaw`
    UPDATE "candidate_group_projection" AS p
    SET "alt_target_id" = v.alt_target_id,
        "primary_usage_type" = v.primary_usage_type::"CandidateGroupPrimaryUsageType",
        "primary_usage_id" = v.primary_usage_id,
        "primary_title" = v.primary_title,
        "primary_handle" = v.primary_handle,
        "primary_position_index" = v.primary_position_index,
        "additional_usage_count" = v.additional_usage_count,
        "usage_count_present" = v.usage_count_present,
        "impact_scope_summary" = v.impact_scope_summary,
        "last_published_scan_job_id" = ${scanJobId}::text,
        "updated_at" = ${now}::timestamptz
    FROM (VALUES ${Prisma.join(values)}) AS v(id, alt_target_id, primary_usage_type, primary_usage_id, primary_title, primary_handle, primary_position_index, additional_usage_count, usage_count_present, impact_scope_summary)
    WHERE p."id" = v.id
  `;
}

/** 批量删除投影：按 groupType 各一条 deleteMany */
async function deleteProjections(
  tx: Prisma.TransactionClient,
  shopId: string,
  deletes: Map<string, Set<string>>,
): Promise<void> {
  for (const [groupType, candidateIds] of deletes) {
    if (candidateIds.size === 0) {
      continue;
    }
    await tx.candidateGroupProjection.deleteMany({
      where: {
        shopId,
        groupType: groupType as never,
        altCandidateId: { in: [...candidateIds] },
      },
    });
  }
}
