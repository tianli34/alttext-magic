/**
 * File: server/modules/dashboard/dashboard.service.ts
 * Purpose: Dashboard 聚合服务 —— 基于已发布的 candidate_group_projection
 *          返回当前 effective_read_scope_flags 内的分组统计。
 */
import {
  CandidateGroupType,
  Prisma,
  ScanJobPublishStatus,
  ScanJobStatus,
} from "@prisma/client";
import {
  listEnabledScopeFlags,
  normalizeScopeFlagState,
} from "../../../app/lib/scope-utils";
import prisma from "../../db/prisma.server";
import { createLogger } from "../../utils/logger";
import { computeEffectiveReadScopeFlags } from "../shop/scope.service";
import type { ScanScopeFlags } from "../shop/shop.types";
import { PUBLISH_ACTIVE_WINDOW_MS } from "../scan/scan.constants";
import type { DashboardData, DashboardGroupStats } from "./dashboard.types";

const logger = createLogger({ module: "dashboard-service" });

interface DashboardShopRow {
  scanScopeFlags: unknown;
  lastPublishedScopeFlags: unknown;
  lastPublishedAt: Date | null;
}

interface DashboardGroupStatsRow {
  groupType: CandidateGroupType;
  total: number;
  hasAlt: number;
  altGap: number;
  decorative: number;
  pending: number;
  generating: number;
  generated: number;
  unprocessed: number;
}

export interface DashboardDataAccess {
  getShop(shopId: string): Promise<DashboardShopRow | null>;
  getGroupStats(
    shopId: string,
    allowedGroups: readonly CandidateGroupType[],
  ): Promise<DashboardGroupStatsRow[]>;
  /** 返回运行中扫描的 scanJobId，无则 null */
  getActiveScanJobId(shopId: string): Promise<string | null>;
}

const scopeFlagToGroupType: Record<keyof ScanScopeFlags, CandidateGroupType> = {
  PRODUCT_MEDIA: CandidateGroupType.PRODUCT_MEDIA,
  FILES: CandidateGroupType.FILES,
  COLLECTION_IMAGE: CandidateGroupType.COLLECTION,
  ARTICLE_IMAGE: CandidateGroupType.ARTICLE,
};

export function mapScopeFlagsToGroupTypes(
  effectiveReadScopeFlags: ScanScopeFlags,
): CandidateGroupType[] {
  return listEnabledScopeFlags(effectiveReadScopeFlags).map(
    (flag) => scopeFlagToGroupType[flag],
  );
}

export function buildDashboardGroupStatsQuery(
  shopId: string,
  allowedGroups: readonly CandidateGroupType[],
): Prisma.Sql {
  return Prisma.sql`
    SELECT
      cgp.group_type AS "groupType",
      COUNT(*)::integer AS "total",
      COUNT(*) FILTER (
        WHERE alt_target.current_alt_empty = false
          AND COALESCE(decorative_mark.is_active, false) = false
      )::integer AS "hasAlt",
      COUNT(*) FILTER (
        WHERE alt_target.current_alt_empty = true
          AND COALESCE(decorative_mark.is_active, false) = false
          AND alt_candidate.status <> 'NOT_FOUND'
      )::integer AS "altGap",
      COUNT(*) FILTER (
        WHERE decorative_mark.is_active = true
      )::integer AS "decorative",
      COUNT(*) FILTER (
        WHERE alt_target.current_alt_empty = true
          AND COALESCE(decorative_mark.is_active, false) = false
          AND alt_candidate.status = ANY(ARRAY['INITIAL','GENERATION_FAILED_RETRYABLE']::"AltCandidateStatus"[])
      )::integer AS "pending",
      COUNT(*) FILTER (
        WHERE alt_target.current_alt_empty = true
          AND COALESCE(decorative_mark.is_active, false) = false
          AND alt_candidate.status = 'GENERATING'
      )::integer AS "generating",
      COUNT(*) FILTER (
        WHERE alt_target.current_alt_empty = true
          AND COALESCE(decorative_mark.is_active, false) = false
          AND alt_candidate.status = ANY(ARRAY['GENERATED','WRITEBACK_FAILED_RETRYABLE','WRITEBACK_FAILED_PERMANENT']::"AltCandidateStatus"[])
      )::integer AS "generated",
      -- 未处理：只看「alt 是否为空 + 是否被标记装饰性」，不看 candidate 状态。
      -- 与 hasAlt（alt 非空且未标记）、decorative（标记激活）互斥且互补，
      -- 因此 total = hasAlt + decorative + unprocessed 恒成立（前提是同一 alt_target
      -- 不会同时「有 alt」又「有激活装饰标记」，该互斥由扫描收敛维护）。
      COUNT(*) FILTER (
        WHERE alt_target.current_alt_empty = true
          AND COALESCE(decorative_mark.is_active, false) = false
      )::integer AS "unprocessed"
    FROM candidate_group_projection AS cgp
    JOIN alt_target AS alt_target
      ON alt_target.id = cgp.alt_target_id
      AND alt_target.shop_id = cgp.shop_id
    LEFT JOIN decorative_mark AS decorative_mark
      ON decorative_mark.alt_target_id = cgp.alt_target_id
      AND decorative_mark.shop_id = cgp.shop_id
      AND decorative_mark.is_active = true
    LEFT JOIN alt_candidate AS alt_candidate
      ON alt_candidate.id = cgp.alt_candidate_id
      AND alt_candidate.shop_id = cgp.shop_id
    WHERE cgp.shop_id = ${shopId}
      AND cgp.group_type = ANY(ARRAY[${Prisma.join(allowedGroups)}]::"CandidateGroupType"[])
    GROUP BY cgp.group_type
    ORDER BY cgp.group_type
  `;
}

const prismaDashboardDataAccess: DashboardDataAccess = {
  async getShop(shopId) {
    return prisma.shop.findUnique({
      where: { id: shopId },
      select: {
        scanScopeFlags: true,
        lastPublishedScopeFlags: true,
        lastPublishedAt: true,
      },
    });
  },

  async getGroupStats(shopId, allowedGroups) {
    if (allowedGroups.length === 0) {
      return [];
    }

    return prisma.$queryRaw<DashboardGroupStatsRow[]>(
      buildDashboardGroupStatsQuery(shopId, allowedGroups),
    );
  },

  async getActiveScanJobId(shopId) {
    // status 在 derive 结束时就变为 SUCCESS/PARTIAL_SUCCESS，但结果要等 publish
    // 写入 candidate_group_projection 后才可读；publish 期间（publishStatus=PENDING）
    // 仍应视为扫描进行中，让刷新后的页面重新接上进度流而不是展示空/旧统计。
    //
    // 时间窗从 finishedAt 起算且只覆盖 PUBLISH_ACTIVE_WINDOW_MS（5 分钟）：
    // 曾经用 30 分钟窗口时，worker 被 OOM 杀导致 publish 任务 stalled 失败后，
    // scan_job 永久停在 SUCCESS+PENDING，页面刷新后会被当成「扫描中」长达半小时
    // （2026-12-16 生产复现：04:32 的僵尸任务让 04:58 的刷新一直停在扫描中）。
    // 超窗僵尸任务交给 publish-reaper 收敛；error 非空说明发布已明确失败，不算进行中。
    const pendingPublishCutoff = new Date(Date.now() - PUBLISH_ACTIVE_WINDOW_MS);
    const activeJob = await prisma.scanJob.findFirst({
      where: {
        shopId,
        OR: [
          { status: ScanJobStatus.RUNNING },
          {
            status: {
              in: [ScanJobStatus.SUCCESS, ScanJobStatus.PARTIAL_SUCCESS],
            },
            publishStatus: ScanJobPublishStatus.PENDING,
            error: null,
            finishedAt: { gte: pendingPublishCutoff },
          },
        ],
      },
      select: { id: true },
      orderBy: { startedAt: "desc" },
    });

    return activeJob?.id ?? null;
  },
};

function normalizeGroupStatsRows(
  rows: readonly DashboardGroupStatsRow[],
): DashboardGroupStats[] {
  return rows.map((row) => ({
    groupType: row.groupType,
    total: Number(row.total),
    hasAlt: Number(row.hasAlt),
    altGap: Number(row.altGap),
    decorative: Number(row.decorative),
    pending: Number(row.pending),
    generating: Number(row.generating),
    generated: Number(row.generated),
    unprocessed: Number(row.unprocessed),
  }));
}

export async function getDashboardData(
  shopId: string,
  dataAccess: DashboardDataAccess = prismaDashboardDataAccess,
): Promise<DashboardData> {
  const shop = await dataAccess.getShop(shopId);

  if (!shop) {
    logger.warn({ shopId }, "Shop not found, returning empty dashboard data");
    return {
      groups: [],
      lastPublishedAt: null,
      isScanning: false,
      activeScanJobId: null,
      scanScopeFlags: {},
    };
  }

  const scanScopeFlags = normalizeScopeFlagState(shop.scanScopeFlags);
  const lastPublishedScopeFlags = shop.lastPublishedScopeFlags
    ? normalizeScopeFlagState(shop.lastPublishedScopeFlags)
    : null;
  const effectiveReadScopeFlags = computeEffectiveReadScopeFlags(
    scanScopeFlags,
    lastPublishedScopeFlags,
  );
  const allowedGroups = mapScopeFlagsToGroupTypes(effectiveReadScopeFlags);


  const [groupRows, activeScanJobId] = await Promise.all([
    dataAccess.getGroupStats(shopId, allowedGroups),
    dataAccess.getActiveScanJobId(shopId),
  ]);

  return {
    groups: normalizeGroupStatsRows(groupRows),
    lastPublishedAt: shop.lastPublishedAt
      ? shop.lastPublishedAt.toISOString()
      : null,
    isScanning: activeScanJobId !== null,
    activeScanJobId,
    scanScopeFlags: scanScopeFlags as Record<string, boolean>,
  };
}
