/**
 * File: server/modules/scan/collectionConvergenceBatch.ts
 * Purpose: 批量版 Collection 收敛。语义与逐条调用 collectionConvergence.convergeCollection 等价，
 *          但把「每系列约 9.5 次串行往返」压成整批固定约 18 次。
 *
 * 背景（实测支撑）：
 *   publish 阶段 `collection` 段 20 个系列耗时 13.0s，单条 649ms。除了逐条 upsert 之外，
 *   convergeCollection 的 altTarget.upsert 带嵌套 select（decorativeMark + altCandidate.draft），
 *   Prisma 会为每个关系再发查询，属于「看不见的往返」。
 *
 * 实现要点：
 *   - 目标写入复用 altTargetBatch.upsertAltTargetsBatch（同一套参数化 SQL）；
 *   - candidate / 投影重建复用 candidateProjectionBatch.recomputeCandidatesAndProjectionsBatch；
 *   - 因此本文件不含任何 raw SQL，只做「批量组装 + 一次读回摘要」。
 */

import { AltPlane, PresentStatus } from "@prisma/client";
import type { Prisma } from "@prisma/client";
import type { ImpactedTargetSummary } from "./catalog/publish.service";
import { upsertAltTargetsBatch } from "./altTargetBatch";
import { recomputeCandidatesAndProjectionsBatch } from "./candidateProjectionBatch";

const DEFAULT_LOCALE = "default";

/** 单个 Collection 的批量收敛输入 */
export interface ConvergeCollectionBatchItem {
  /** collectionId（对应 Shopify gid，也是 writeTargetId） */
  collectionId: string;
  /** 封面图；null 表示该系列无封面图（目标会被标记为 NOT_FOUND） */
  image: { url: string; alt: string | null } | null;
  collectionTitle: string | null;
  collectionHandle: string | null;
}

export interface ConvergeCollectionBatchInput {
  shopId: string;
  scanJobId: string;
  now: Date;
  items: ConvergeCollectionBatchItem[];
}

export interface ConvergeCollectionBatchResult {
  /** 被写入（新建或更新）的目标数，与输入条数一致 */
  upsertedCount: number;
  candidateCount: number;
  projectionCount: number;
}

/**
 * 批量收敛一批 Collection。
 *
 * 计数语义与原逐条实现一致：原实现每条都会置 upserted=true，
 * 因此 upsertedCount 等于 items.length（写入失败会直接抛错回滚，不会部分成功）。
 */
export async function convergeCollectionsBatch(
  tx: Prisma.TransactionClient,
  input: ConvergeCollectionBatchInput,
): Promise<ConvergeCollectionBatchResult> {
  const { shopId, scanJobId, now, items } = input;

  if (items.length === 0) {
    return { upsertedCount: 0, candidateCount: 0, projectionCount: 0 };
  }

  const collectionIds = items.map((item) => item.collectionId);

  // ── 1. 读已有目标：用于补全 title/handle（与原实现「防增量同步覆盖为 null」一致） ──
  const existing = await tx.altTarget.findMany({
    where: {
      shopId,
      altPlane: AltPlane.COLLECTION_IMAGE_ALT,
      writeTargetId: { in: collectionIds },
      locale: DEFAULT_LOCALE,
    },
    select: { writeTargetId: true, displayTitle: true, displayHandle: true },
  });
  const existingByWriteTargetId = new Map(
    existing.map((row) => [row.writeTargetId, row]),
  );

  // ── 2. 组装目标写入行 ──
  const rows = items.map((item) => {
    const previous = existingByWriteTargetId.get(item.collectionId);
    const hasImage = item.image !== null && item.image.url.length > 0;
    const alt = item.image?.alt ?? null;

    return {
      altPlane: AltPlane.COLLECTION_IMAGE_ALT,
      writeTargetId: item.collectionId,
      locale: DEFAULT_LOCALE,
      displayTitle: item.collectionTitle ?? previous?.displayTitle ?? null,
      displayHandle: item.collectionHandle ?? previous?.displayHandle ?? null,
      previewUrl: item.image?.url ?? null,
      currentAltText: alt,
      currentAltEmpty: !hasImage || alt === null || alt === "",
      presentStatus: hasImage ? PresentStatus.PRESENT : PresentStatus.NOT_FOUND,
    };
  });

  const targetIds = await upsertAltTargetsBatch(tx, {
    shopId,
    scanJobId,
    now,
    rows,
  });

  // ── 3. 一次读回完整摘要（含装饰标记与现有 candidate） ──
  const targets = (await tx.altTarget.findMany({
    where: { id: { in: targetIds } },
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
        select: {
          id: true,
          status: true,
          draft: { select: { expiresAt: true, finalText: true } },
        },
      },
    },
  })) as ImpactedTargetSummary[];

  // ── 4. candidate / 投影重建（批量） ──
  const batchResult = await recomputeCandidatesAndProjectionsBatch(tx, {
    shopId,
    scanJobId,
    now,
    targets,
  });

  return {
    upsertedCount: items.length,
    candidateCount: batchResult.candidateCount,
    projectionCount: batchResult.projectionCount,
  };
}
