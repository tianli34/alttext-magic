/**
 * File: server/modules/scan/catalog/live-alt-stats.service.ts
 * Purpose: 解析阶段（parse-bulk）的「有 Alt / 装饰性 / 缺 Alt / 已扫图片数」实时统计。
 *
 * 背景：扫描期环形图需要边解析边增长的三段分布，而不是等 publish 结束（只有那时才写
 * candidate_group_projection）。解析 flush 时 staging 行里就同时有 alt 文本与
 * （扫描前读入的）装饰性标记，因此三类可以逐批同时得出；publish 完成后前端会自动
 * 切回已发布口径。
 *
 * 口径（与 derive / dashboard 对齐）：
 * - 目标 ID 用 `${altPlane}:${writeTargetId}` 表示，与 alt_target / scan_result_target 主键口径一致；
 * - 三类互斥且互补：total = hasAlt + decorative + missingAlt；
 * - 装饰性优先于「有 alt」：dashboard SQL 的 decorative 只看 decorative_mark.is_active，
 *   不看 alt 是否为空，实时口径必须同样先判装饰性；
 * - 「缺 Alt」= alt 为空且未被标记为装饰性；
 * - alt 为空的判定与 derive 的 isAltEmpty 完全一致（null / undefined / ""，纯空格算非空）；
 * - 文章 / 集合行若无图片（imageUrl 为空）不产生目标：发布时它们 presentStatus=NOT_FOUND，
 *   不会进入分组统计，跳过才能保证扫描期数字与发布后的环形图一致。
 */

import type { AltPlane, ScanResourceType } from "@prisma/client";
import prisma from "../../../db/prisma.server";
import { createLogger } from "../../../utils/logger";
import {
  addScanLiveAltBatch,
  getScanProgress,
} from "../../../sse/progress-publisher";
import type {
  ProductMediaFlushItem,
  StgArticleRow,
  StgCollectionRow,
  StgMediaImageFileRow,
} from "./parsers/staging.types";

const logger = createLogger({ module: "live-alt-stats" });

/** 资源类型 → 目标所在 alt 平面（与 derive 的 toTargetRecord 调用一致） */
const ALT_PLANE_BY_RESOURCE: Record<ScanResourceType, AltPlane> = {
  PRODUCT_MEDIA: "FILE_ALT",
  FILES: "FILE_ALT",
  COLLECTION_IMAGE: "COLLECTION_IMAGE_ALT",
  ARTICLE_IMAGE: "ARTICLE_IMAGE_ALT",
};

/** 拼装目标去重键（Set 成员），与 alt_target 的唯一键口径一致 */
export function toLiveTargetKey(
  altPlane: AltPlane,
  writeTargetId: string,
): string {
  return `${altPlane}:${writeTargetId}`;
}

/**
 * alt 是否为空。
 *
 * 必须与 derive.service 的 normalizeOptionalText 判定保持一致：
 * 非字符串 / 空串为空，纯空格不算空。
 */
function isAltEmpty(value: string | null | undefined): boolean {
  return typeof value !== "string" || value.length === 0;
}

/** 解析批次（按资源类型区分行结构） */
export type LiveAltBatch =
  | { resourceType: "PRODUCT_MEDIA"; rows: readonly ProductMediaFlushItem[] }
  | { resourceType: "FILES"; rows: readonly StgMediaImageFileRow[] }
  | { resourceType: "COLLECTION_IMAGE"; rows: readonly StgCollectionRow[] }
  | { resourceType: "ARTICLE_IMAGE"; rows: readonly StgArticleRow[] };

/**
 * 单批统计结果：三类互斥目标的去重键。
 *
 * 三类与 dashboard 已发布口径（hasAlt / decorative / unprocessed）一一对应，
 * 合计即「已扫到的图片数」。解析阶段每一行都同时具备 alt 文本与装饰标记，
 * 因此三者天然可以同时得出，不必等 publish 后才拆分。
 */
export interface LiveAltBatchResult {
  /** 有 alt 且未被标记装饰性 */
  hasAltTargetIds: string[];
  /** 被标记为装饰性的目标（不管 alt 是否为空） */
  decorativeTargetIds: string[];
  /** alt 为空且未被标记装饰性 */
  missingAltTargetIds: string[];
}

/**
 * 把一批 staging 行分类成「有 Alt / 装饰性 / 缺 Alt」三组目标键。
 *
 * 纯函数，便于单测覆盖跨资源去重口径与空值判定。
 *
 * @param batch 已 flush 的一批 staging 行
 * @param decorativeKeys 当前店铺激活的装饰性目标键集合
 */
export function classifyLiveAltBatch(
  batch: LiveAltBatch,
  decorativeKeys: ReadonlySet<string>,
): LiveAltBatchResult {
  const altPlane = ALT_PLANE_BY_RESOURCE[batch.resourceType];
  const hasAltTargetIds: string[] = [];
  const decorativeTargetIds: string[] = [];
  const missingAltTargetIds: string[] = [];

  const push = (writeTargetId: string, altText: string | null): void => {
    const key = toLiveTargetKey(altPlane, writeTargetId);
    // 装饰性优先：与 dashboard SQL 的 decorative 口径一致（只看 is_active，
    // 不看 alt 是否非空），否则「已标记装饰性但仍有 alt」的目标在实时三段里
    // 会落到「有 Alt」，publish 后突然改判为装饰性。
    if (decorativeKeys.has(key)) {
      decorativeTargetIds.push(key);
      return;
    }
    if (!isAltEmpty(altText)) {
      hasAltTargetIds.push(key);
      return;
    }
    missingAltTargetIds.push(key);
  };

  switch (batch.resourceType) {
    case "PRODUCT_MEDIA":
      for (const item of batch.rows) {
        if (item.kind !== "media") continue;
        push(item.data.mediaImageId, item.data.alt);
      }
      break;

    case "FILES":
      for (const row of batch.rows) {
        push(row.mediaImageId, row.alt);
      }
      break;

    case "COLLECTION_IMAGE":
      for (const row of batch.rows) {
        // 无图片的集合发布时 presentStatus=NOT_FOUND，不会进入分组统计，
        // 这里同样跳过，保证扫描期数字与发布后的饼图口径一致
        if (row.imageUrl === null) continue;
        push(row.collectionId, row.imageAltText);
      }
      break;

    case "ARTICLE_IMAGE":
      for (const row of batch.rows) {
        // 无图片的文章不产生目标（derive 同样过滤）
        if (row.imageUrl === null) continue;
        push(row.articleId, row.imageAltText);
      }
      break;

    default: {
      const unsupported: never = batch;
      throw new Error(
        `Unsupported live alt batch: ${JSON.stringify(unsupported)}`,
      );
    }
  }

  return { hasAltTargetIds, decorativeTargetIds, missingAltTargetIds };
}

/* ------------------------------------------------------------------ */
/*  装饰性目标键                                                       */
/* ------------------------------------------------------------------ */

/** 装饰性目标键的数据访问（供单测注入） */
export interface LiveAltStatsDataAccess {
  loadActiveDecorativeTargetKeys(
    shopId: string,
  ): Promise<Array<{ altPlane: AltPlane; writeTargetId: string }>>;
}

const prismaLiveAltStatsDataAccess: LiveAltStatsDataAccess = {
  async loadActiveDecorativeTargetKeys(shopId) {
    return prisma.altTarget.findMany({
      where: { shopId, decorativeMark: { isActive: true } },
      select: { altPlane: true, writeTargetId: true },
    });
  },
};

let liveAltStatsDataAccess: LiveAltStatsDataAccess =
  prismaLiveAltStatsDataAccess;

export function setLiveAltStatsDataAccessForTests(
  overrides: LiveAltStatsDataAccess,
): void {
  liveAltStatsDataAccess = overrides;
}

export function resetLiveAltStatsDataAccessForTests(): void {
  liveAltStatsDataAccess = prismaLiveAltStatsDataAccess;
}

/**
 * 读取店铺当前激活的装饰性目标键集合。
 *
 * 每次 parse attempt 开始时读一次，解析过程中逐批比对；
 * 解析期间新增的装饰标记不会反映到本次扫描（标记动作只在扫描间隙发生）。
 */
export async function loadActiveDecorativeTargetKeys(
  shopId: string,
): Promise<Set<string>> {
  const rows = await liveAltStatsDataAccess.loadActiveDecorativeTargetKeys(
    shopId,
  );
  return new Set(
    rows.map((row) => toLiveTargetKey(row.altPlane, row.writeTargetId)),
  );
}

/* ------------------------------------------------------------------ */
/*  记录                                                               */
/* ------------------------------------------------------------------ */

/**
 * 记录一批解析结果的实时统计。
 *
 * 统计失败不应影响扫描主流程（结果会由 publish 后的已发布口径覆盖），
 * 因此这里只告警不抛出，但保留完整上下文便于排查。
 */
export async function recordLiveAltBatch(input: {
  scanJobId: string;
  batch: LiveAltBatch;
  decorativeKeys: ReadonlySet<string>;
}): Promise<void> {
  try {
    const result = classifyLiveAltBatch(input.batch, input.decorativeKeys);
    await addScanLiveAltBatch(input.scanJobId, result);
  } catch (error) {
    logger.warn(
      {
        scanJobId: input.scanJobId,
        resourceType: input.batch.resourceType,
        rowCount: input.batch.rows.length,
        err: error instanceof Error ? error.message : String(error),
      },
      "live-alt-stats.record-failed",
    );
  }
}

/**
 * 读取当前扫描的实时统计（供调试脚本 / 兜底展示使用）。
 */
export async function readLiveAltStats(scanJobId: string): Promise<{
  scannedImages: number;
  hasAltImages: number;
  decorativeImages: number;
  missingAltImages: number;
} | null> {
  const progress = await getScanProgress(scanJobId);
  if (!progress) return null;

  return {
    scannedImages: progress.scannedImages,
    hasAltImages: progress.hasAltImages,
    decorativeImages: progress.decorativeImages,
    missingAltImages: progress.missingAltImages,
  };
}
