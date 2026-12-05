/**
 * File: server/modules/scan/candidateProjectionBatch.ts
 * Purpose: 批量版 alt_candidate / candidate_group_projection 重建。
 *
 * 语义等价于「逐 target 调用 deactivateMarkIfAltFilled → altCandidate.upsert →
 * rebuildTargetProjections」这条链，但把按 target 的串行往返合并为整批固定 9 次：
 *   批量取消装饰标记 1 + 建 candidate 1 + 更新 candidate 1 + 回读 candidate 1
 *   + 读 present usages 1 + 查已有投影 1 + 建投影 1 + 更新投影 1 + 删投影 1
 *
 * 背景（实测支撑）：
 *   publish 阶段 `impacted_targets` 段 119 个 target 耗时 26.0s，按单次往返 68ms 换算
 *   约 359 次串行往返（每个 target 3 次）。批量后该段与 target 数解耦。
 *
 * 覆盖三种平面：FILE_ALT（含商品引用分支）、COLLECTION_IMAGE_ALT、ARTICLE_IMAGE_ALT。
 *
 * 约定：
 *   - 新建行一律 createMany（由 Prisma 生成 cuid），已存在行走参数化 $executeRaw 的
 *     `UPDATE ... FROM (VALUES ...)`，因此不在应用层生成主键、不改 id 格式。
 *   - 不修改 rebuildTargetProjections 等原实现，逐条路径（增量扫描等）保持原样。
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
} from "@prisma/client";
import {
  computeNextCandidateState,
  shouldDeactivateMarkOnAltFilled,
  shouldDiscardWrittenDraft,
} from "./catalog/publish.service";
import type { ImpactedTargetSummary } from "./catalog/publish.service";
import { createLogger } from "../../utils/logger";

const logger = createLogger({ module: "candidate-projection-batch" });

export interface RecomputeCandidatesBatchInput {
  shopId: string;
  scanJobId: string;
  /** 统一时间戳，避免批内各 target 时间不一致 */
  now: Date;
  /** 已读取完整摘要的目标（含装饰标记与现有 candidate） */
  targets: ImpactedTargetSummary[];
}

export interface RecomputeCandidatesBatchResult {
  candidateCount: number;
  projectionCount: number;
}

/** 待写入的投影项（upsert 语义） */
interface ProjectionUpsertRow {
  altCandidateId: string;
  altTargetId: string;
  groupType: CandidateGroupType;
  primaryUsageType: CandidateGroupPrimaryUsageType;
  primaryUsageId: string;
  primaryTitle: string | null;
  primaryHandle: string | null;
  primaryPositionIndex: number | null;
  additionalUsageCount: number;
  usageCountPresent: number;
  impactScopeSummary: Prisma.InputJsonValue;
}

/**
 * 批量重建一批 target 的 candidate 与分组投影。
 *
 * 计数语义与原逐条实现一致：
 *   candidateCount  = 成功取得 candidate 的 target 数
 *   projectionCount = 实际 upsert 的投影条数（删除不计）
 */
export async function recomputeCandidatesAndProjectionsBatch(
  tx: Prisma.TransactionClient,
  input: RecomputeCandidatesBatchInput,
): Promise<RecomputeCandidatesBatchResult> {
  const { shopId, scanJobId, now } = input;
  const result: RecomputeCandidatesBatchResult = {
    candidateCount: 0,
    projectionCount: 0,
  };

  if (input.targets.length === 0) {
    return result;
  }

  const targets = input.targets;
  const targetIds = targets.map((target) => target.id);

  // ── 1. 批量取消装饰标记：alt 已非空却仍有激活标记的目标，一条 updateMany 处理 ──
  const markToDeactivate = targets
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

  // ── 2. 计算每个 target 的目标 candidate 状态 ──
  const candidateStateByTargetId = new Map<
    string,
    { status: AltCandidateStatus; missingReason: AltCandidateMissingReason | null }
  >();
  for (const target of targets) {
    candidateStateByTargetId.set(
      target.id,
      computeNextCandidateState({ target, now }),
    );
  }

  // ── 3. 新建缺失的 candidate（skipDuplicates 兜住并发重复） ──
  const candidatesToCreate = targets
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
    await tx.altCandidate.createMany({
      data: candidatesToCreate,
      skipDuplicates: true,
    });
  }

  // ── 4. 更新已存在的 candidate（状态与时间戳） ──
  const candidateUpdates = targets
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

  // ── 4.5 作废「已写回、但线上 Alt 被商家清空」的草稿 ──
  // 这些候选在上面已被推导为 INITIAL；草稿如果留着，下一次收敛会翻回 GENERATED。
  const candidateIdsToDiscard = targets
    .filter((target) => shouldDiscardWrittenDraft(target))
    .map((target) => target.altCandidate?.id)
    .filter((id): id is string => typeof id === "string");

  if (candidateIdsToDiscard.length > 0) {
    const discarded = await tx.altDraft.deleteMany({
      where: { shopId, altCandidateId: { in: candidateIdsToDiscard } },
    });
    logger.info(
      {
        shopId,
        count: discarded.count,
        altCandidateIds: candidateIdsToDiscard,
      },
      "scan.written-alt-cleared",
    );
  }

  // ── 5. 回读 candidate id（新建行未带回主键，投影需要它） ──
  const candidateRows = await tx.altCandidate.findMany({
    where: { altTargetId: { in: targetIds } },
    select: { id: true, altTargetId: true },
  });
  const candidateIdByTargetId = new Map<string, string>(
    candidateRows.map((row) => [row.altTargetId, row.id]),
  );
  result.candidateCount = candidateIdByTargetId.size;

  // ── 6. 读取 present usages，按 target 分组 ──
  const presentUsages = await tx.imageUsage.findMany({
    where: {
      altTargetId: { in: targetIds },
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

  // ── 7. 按平面推导投影：upsert 与 delete 分别汇总 ──
  const projectionUpserts: ProjectionUpsertRow[] = [];
  /** groupType -> 需要删除的 altCandidateId */
  const projectionDeletes = new Map<CandidateGroupType, Set<string>>();

  for (const target of targets) {
    const altCandidateId = candidateIdByTargetId.get(target.id);
    if (!altCandidateId) {
      continue;
    }

    const usages = usagesByTargetId.get(target.id) ?? [];

    if (target.altPlane === AltPlane.FILE_ALT) {
      const productUsages = usages
        .filter((usage) => usage.usageType === ImageUsageType.PRODUCT)
        .sort(compareProductUsage);
      const productCount = productUsages.length;

      if (productCount > 0) {
        const primary = productUsages[0];
        projectionUpserts.push({
          altCandidateId,
          altTargetId: target.id,
          groupType: CandidateGroupType.PRODUCT_MEDIA,
          primaryUsageType: CandidateGroupPrimaryUsageType.PRODUCT,
          primaryUsageId: primary.usageId,
          primaryTitle: primary.title ?? target.displayTitle,
          primaryHandle: primary.handle ?? target.displayHandle,
          primaryPositionIndex: primary.positionIndex ?? null,
          additionalUsageCount: productCount - 1,
          usageCountPresent: productCount,
          impactScopeSummary: { productUsageCountPresent: productCount },
        });
        // 有商品引用时，FILES 投影无意义
        addProjectionDelete(
          projectionDeletes,
          CandidateGroupType.FILES,
          altCandidateId,
        );
        continue;
      }

      addProjectionDelete(
        projectionDeletes,
        CandidateGroupType.PRODUCT_MEDIA,
        altCandidateId,
      );
      if (target.presentStatus === PresentStatus.PRESENT) {
        // 无商品引用时，以 SELF 自引用保持 FILES 分组可见
        projectionUpserts.push({
          altCandidateId,
          altTargetId: target.id,
          groupType: CandidateGroupType.FILES,
          primaryUsageType: CandidateGroupPrimaryUsageType.SELF,
          primaryUsageId: target.writeTargetId,
          primaryTitle: target.displayTitle,
          primaryHandle: target.displayHandle,
          primaryPositionIndex: null,
          additionalUsageCount: 0,
          usageCountPresent: 0,
          impactScopeSummary: {},
        });
      } else {
        addProjectionDelete(
          projectionDeletes,
          CandidateGroupType.FILES,
          altCandidateId,
        );
      }
      continue;
    }

    if (target.altPlane === AltPlane.COLLECTION_IMAGE_ALT) {
      if (target.presentStatus === PresentStatus.PRESENT) {
        projectionUpserts.push({
          altCandidateId,
          altTargetId: target.id,
          groupType: CandidateGroupType.COLLECTION,
          primaryUsageType: CandidateGroupPrimaryUsageType.SELF,
          primaryUsageId: target.writeTargetId,
          primaryTitle: target.displayTitle,
          primaryHandle: target.displayHandle,
          primaryPositionIndex: null,
          additionalUsageCount: 0,
          usageCountPresent: 1,
          impactScopeSummary: {},
        });
      } else {
        addProjectionDelete(
          projectionDeletes,
          CandidateGroupType.COLLECTION,
          altCandidateId,
        );
      }
      continue;
    }

    // ARTICLE_IMAGE_ALT 及后续平面：按 ARTICLE 分组处理
    if (target.presentStatus === PresentStatus.PRESENT) {
      projectionUpserts.push({
        altCandidateId,
        altTargetId: target.id,
        groupType: CandidateGroupType.ARTICLE,
        primaryUsageType: CandidateGroupPrimaryUsageType.SELF,
        primaryUsageId: target.writeTargetId,
        primaryTitle: target.displayTitle,
        primaryHandle: target.displayHandle,
        primaryPositionIndex: null,
        additionalUsageCount: 0,
        usageCountPresent: 1,
        impactScopeSummary: {},
      });
    } else {
      addProjectionDelete(
        projectionDeletes,
        CandidateGroupType.ARTICLE,
        altCandidateId,
      );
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

function addProjectionDelete(
  bucket: Map<CandidateGroupType, Set<string>>,
  groupType: CandidateGroupType,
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
    .filter(
      (row): row is typeof row & { id: string } => typeof row.id === "string",
    );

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

/** 批量删除投影：合并为一条带 OR 分支的 deleteMany */
async function deleteProjections(
  tx: Prisma.TransactionClient,
  shopId: string,
  deletes: Map<CandidateGroupType, Set<string>>,
): Promise<void> {
  const branches = [...deletes.entries()]
    .filter(([, candidateIds]) => candidateIds.size > 0)
    .map(([groupType, candidateIds]) => ({
      groupType,
      altCandidateId: { in: [...candidateIds] },
    }));

  if (branches.length === 0) {
    return;
  }

  await tx.candidateGroupProjection.deleteMany({
    where: { shopId, OR: branches },
  });
}
