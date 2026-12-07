/**
 * File: server/modules/scan/continuous/incremental-feedback.service.ts
 * Purpose: 增量扫描状态反馈聚合 —— 汇总 24 小时内 webhook 驱动的增量扫描成果，
 *          供 Dashboard 反馈卡展示「同步了什么、发现了什么、有没有失败」。
 *
 * 数据来源：webhook_events（topic/status/resource_id/result_summary）
 * - 同步数：按 resource_id 去重的 PROCESSED 事件
 * - 新图数：PROCESSED 事件 result_summary.added 之和（由 worker 写入）
 * - 跳过数：SKIPPED_NO_IMAGE_CHANGE
 * - 失败数：FAILED（BullMQ 会自动重试）
 *
 * 设计约束：纯展示，不提供开关与升级引导；未启用增量扫描的店铺直接返回
 * enabled=false，且不发起任何查询（避免 Free 计划产生额外成本）。
 */
import {
  AltPlane,
  ImageUsageType,
  Prisma,
  WebhookEventStatus,
} from "@prisma/client";
import prisma from "../../../db/prisma.server";
import { createLogger } from "../../../utils/logger";
import type {
  IncrementalActivityOutcome,
  IncrementalResourceType,
  IncrementalScanActivity,
  IncrementalScanFeedback,
  IncrementalScanPhase,
} from "../../dashboard/dashboard.types";
import {
  DEBOUNCE_TOPIC_LIST,
  resolveDebounceTarget,
  toCanonicalTopic,
} from "./debounce-topic";

const logger = createLogger({ module: "incremental-feedback" });

/** 统计窗口：24 小时 */
export const INCREMENTAL_WINDOW_HOURS = 24;
/** 明细条数上限 */
export const INCREMENTAL_RECENT_LIMIT = 5;

/** 商品类增量 topic（与 DEBOUNCE_TOPIC_LIST 同源，避免硬编码漂移） */
const PRODUCT_DEBOUNCE_TOPICS = DEBOUNCE_TOPIC_LIST.filter((topic) =>
  topic.startsWith("PRODUCTS"),
);

const WINDOW_MS = INCREMENTAL_WINDOW_HOURS * 60 * 60 * 1000;

/**
 * PENDING 事件的有效期：debounce 窗口 60s，超过 10 分钟仍未进入 PROCESSING
 * 视为异常滞留，不计入「同步中」，避免反馈卡永久停在同步态。
 */
const PENDING_FRESH_MS = 10 * 60 * 1000;

/** 明细中需要展示的事件状态（COALESCED 为被合并事件，不属于成果） */
const RECENT_STATUSES: readonly WebhookEventStatus[] = [
  WebhookEventStatus.PROCESSING,
  WebhookEventStatus.PROCESSED,
  WebhookEventStatus.FAILED,
  WebhookEventStatus.SKIPPED_NO_IMAGE_CHANGE,
];

/* ------------------------------------------------------------------ */
/*  数据类型                                                            */
/* ------------------------------------------------------------------ */

/** 聚合查询返回行（SQL 已 ::integer 转换，驱动侧为 number） */
export interface IncrementalSummaryRow {
  productSyncCount: number;
  collectionSyncCount: number;
  newImageCount: number;
  noChangeCount: number;
  failedCount: number;
  syncingCount: number;
  lastProcessedAt: Date | null;
}

/** 最近活动查询返回行 */
export interface IncrementalRecentEventRow {
  id: string;
  topic: string;
  resourceId: string | null;
  status: WebhookEventStatus;
  receivedAt: Date;
  resultSummary: Prisma.JsonValue | null;
}

export interface IncrementalFeedbackDataAccess {
  getSummary(input: {
    shopDomain: string;
    since: Date;
    pendingSince: Date;
  }): Promise<IncrementalSummaryRow>;
  getRecentEvents(input: {
    shopDomain: string;
    limit: number;
    pendingSince: Date;
  }): Promise<IncrementalRecentEventRow[]>;
  getProductTitles(shopId: string, resourceIds: string[]): Promise<Map<string, string>>;
  getCollectionTitles(shopId: string, resourceIds: string[]): Promise<Map<string, string>>;
}

export interface GetIncrementalScanFeedbackParams {
  shopId: string;
  shopDomain: string;
  /** 店铺当前计划是否启用增量扫描 */
  enabled: boolean;
  /** 注入当前时间，便于测试 */
  now?: Date;
}

/* ------------------------------------------------------------------ */
/*  纯函数：状态与成果映射                                              */
/* ------------------------------------------------------------------ */

/**
 * 从 result_summary 读取新增图片数；结构非法或历史数据为 null 时按 0 处理。
 */
export function readAddedImageCount(summary: Prisma.JsonValue | null): number {
  if (!summary || typeof summary !== "object" || Array.isArray(summary)) {
    return 0;
  }
  const added = (summary as Record<string, unknown>).added;
  if (typeof added !== "number" || !Number.isFinite(added)) {
    return 0;
  }
  return Math.max(0, Math.trunc(added));
}

/**
 * 将事件状态 + 新增数映射为明细成果类型。
 */
export function resolveActivityOutcome(
  status: WebhookEventStatus,
  addedImages: number,
): IncrementalActivityOutcome {
  if (status === WebhookEventStatus.PENDING || status === WebhookEventStatus.PROCESSING) {
    return "PROCESSING";
  }
  if (status === WebhookEventStatus.FAILED) {
    return "FAILED";
  }
  if (status === WebhookEventStatus.SKIPPED_NO_IMAGE_CHANGE) {
    return "NO_CHANGE";
  }
  return addedImages > 0 ? "ADDED" : "SYNCED";
}

/**
 * 解析反馈卡整体状态。
 * 优先级：同步中 > 部分失败 > 有成果 > 空闲。
 */
export function resolveIncrementalPhase(summary: IncrementalSummaryRow): IncrementalScanPhase {
  if (summary.syncingCount > 0) {
    return "SYNCING";
  }
  if (summary.failedCount > 0) {
    return "PARTIAL_FAILED";
  }
  const hasActivity =
    summary.productSyncCount > 0 ||
    summary.collectionSyncCount > 0 ||
    summary.newImageCount > 0 ||
    summary.noChangeCount > 0;
  return hasActivity ? "SYNCED" : "IDLE";
}

/** 未启用 / 无数据时的空反馈（数值全 0，明细为空） */
export function emptyIncrementalScanFeedback(
  enabled: boolean,
): IncrementalScanFeedback {
  return {
    enabled,
    windowHours: INCREMENTAL_WINDOW_HOURS,
    phase: "IDLE",
    productSyncCount: 0,
    collectionSyncCount: 0,
    newImageCount: 0,
    noChangeCount: 0,
    failedCount: 0,
    syncingCount: 0,
    lastProcessedAt: null,
    recent: [],
  };
}

/* ------------------------------------------------------------------ */
/*  SQL                                                                 */
/* ------------------------------------------------------------------ */

/**
 * 构建 24 小时聚合查询。
 * - 同步数按 resource_id 去重，避免同一商品多次更新被重复计数
 * - 新图数只累加 PROCESSED 的 result_summary.added
 * - syncingCount 合并排队中（PENDING）与处理中（PROCESSING）
 * - lastProcessedAt 必须同样限定增量 topic：webhook_events 里还有
 *   BULK_OPERATIONS_FINISH（每次全量扫描的 Bulk 查询完成）、APP_SUBSCRIPTIONS_UPDATE、
 *   PRODUCTS_DELETE 等通用事件，它们也会被置为 PROCESSED。若不过滤 topic，
 *   一次全量扫描就会把反馈卡的「最近更新」顶成「刚刚」，语义变成「最近有 webhook 被处理」。
 */
export function buildIncrementalSummaryQuery(
  shopDomain: string,
  since: Date,
  pendingSince: Date,
): Prisma.Sql {
  return Prisma.sql`
    SELECT
      COUNT(DISTINCT resource_id) FILTER (
        WHERE status = 'PROCESSED'
          AND topic IN (${Prisma.join(PRODUCT_DEBOUNCE_TOPICS)})
      )::integer AS "productSyncCount",
      COUNT(DISTINCT resource_id) FILTER (
        WHERE status = 'PROCESSED'
          AND topic = 'COLLECTIONS_UPDATE'
      )::integer AS "collectionSyncCount",
      COALESCE(
        SUM(COALESCE((result_summary->>'added')::integer, 0)) FILTER (
          WHERE status = 'PROCESSED'
        ),
        0
      )::integer AS "newImageCount",
      COUNT(*) FILTER (WHERE status = 'SKIPPED_NO_IMAGE_CHANGE')::integer AS "noChangeCount",
      COUNT(*) FILTER (WHERE status = 'FAILED')::integer AS "failedCount",
      COUNT(*) FILTER (
        WHERE topic IN (${Prisma.join(DEBOUNCE_TOPIC_LIST)})
          AND (
            status = 'PROCESSING'
            OR (status = 'PENDING' AND received_at >= ${pendingSince})
          )
      )::integer AS "syncingCount",
      MAX(processed_at) FILTER (
        WHERE status = 'PROCESSED'
          AND topic IN (${Prisma.join(DEBOUNCE_TOPIC_LIST)})
      ) AS "lastProcessedAt"
    FROM webhook_events
    WHERE shop_domain = ${shopDomain}
      AND received_at >= ${since}
  `;
}

/** 空聚合行（无数据时避免 null 判断散落各处） */
function emptySummaryRow(): IncrementalSummaryRow {
  return {
    productSyncCount: 0,
    collectionSyncCount: 0,
    newImageCount: 0,
    noChangeCount: 0,
    failedCount: 0,
    syncingCount: 0,
    lastProcessedAt: null,
  };
}

/* ------------------------------------------------------------------ */
/*  默认数据访问（Prisma）                                              */
/* ------------------------------------------------------------------ */

const prismaIncrementalDataAccess: IncrementalFeedbackDataAccess = {
  async getSummary({ shopDomain, since, pendingSince }) {
    const rows = await prisma.$queryRaw<IncrementalSummaryRow[]>(
      buildIncrementalSummaryQuery(shopDomain, since, pendingSince),
    );
    return rows[0] ?? emptySummaryRow();
  },

  async getRecentEvents({ shopDomain, limit, pendingSince }) {
    return prisma.webhookEvent.findMany({
      where: {
        shopDomain,
        topic: { in: [...DEBOUNCE_TOPIC_LIST] },
        OR: [
          { status: { in: [...RECENT_STATUSES] } },
          {
            status: WebhookEventStatus.PENDING,
            receivedAt: { gte: pendingSince },
          },
        ],
      },
      orderBy: { receivedAt: "desc" },
      take: limit,
      select: {
        id: true,
        topic: true,
        resourceId: true,
        status: true,
        receivedAt: true,
        resultSummary: true,
      },
    });
  },

  async getProductTitles(shopId, resourceIds) {
    if (resourceIds.length === 0) return new Map();
    const rows = await prisma.imageUsage.findMany({
      where: {
        shopId,
        usageType: ImageUsageType.PRODUCT,
        usageId: { in: resourceIds },
        title: { not: null },
      },
      select: { usageId: true, title: true },
    });
    const titles = new Map<string, string>();
    for (const row of rows) {
      if (row.title && !titles.has(row.usageId)) {
        titles.set(row.usageId, row.title);
      }
    }
    return titles;
  },

  async getCollectionTitles(shopId, resourceIds) {
    if (resourceIds.length === 0) return new Map();
    const rows = await prisma.altTarget.findMany({
      where: {
        shopId,
        altPlane: AltPlane.COLLECTION_IMAGE_ALT,
        writeTargetId: { in: resourceIds },
        displayTitle: { not: null },
      },
      select: { writeTargetId: true, displayTitle: true },
    });
    const titles = new Map<string, string>();
    for (const row of rows) {
      if (row.displayTitle && !titles.has(row.writeTargetId)) {
        titles.set(row.writeTargetId, row.displayTitle);
      }
    }
    return titles;
  },
};

/* ------------------------------------------------------------------ */
/*  公开 API                                                            */
/* ------------------------------------------------------------------ */

/**
 * 汇总店铺最近 24 小时的增量扫描成果。
 *
 * @param params 店铺标识、增量扫描开关与当前时间
 * @param dataAccess 可注入数据访问（测试用）
 */
export async function getIncrementalScanFeedback(
  params: GetIncrementalScanFeedbackParams,
  dataAccess: IncrementalFeedbackDataAccess = prismaIncrementalDataAccess,
): Promise<IncrementalScanFeedback> {
  const { shopId, shopDomain, enabled } = params;

  // Free 计划 / 未启用：不查询，直接返回隐藏态
  if (!enabled) {
    return emptyIncrementalScanFeedback(false);
  }

  const now = params.now ?? new Date();
  const since = new Date(now.getTime() - WINDOW_MS);
  const pendingSince = new Date(now.getTime() - PENDING_FRESH_MS);

  try {
    const [summary, recentRows] = await Promise.all([
      dataAccess.getSummary({ shopDomain, since, pendingSince }),
      dataAccess.getRecentEvents({
        shopDomain,
        limit: INCREMENTAL_RECENT_LIMIT,
        pendingSince,
      }),
    ]);

    const productIds = new Set<string>();
    const collectionIds = new Set<string>();
    for (const row of recentRows) {
      if (!row.resourceId) continue;
      const target = resolveDebounceTarget(row.topic);
      if (target === "PRODUCT") productIds.add(row.resourceId);
      if (target === "COLLECTION") collectionIds.add(row.resourceId);
    }

    const [productTitles, collectionTitles] = await Promise.all([
      dataAccess.getProductTitles(shopId, [...productIds]),
      dataAccess.getCollectionTitles(shopId, [...collectionIds]),
    ]);

    const recent: IncrementalScanActivity[] = recentRows.flatMap((row) => {
      const resourceType = resolveResourceType(row.topic);
      if (!resourceType) return [];
      const addedImages = readAddedImageCount(row.resultSummary);
      return [
        {
          id: row.id,
          resourceType,
          title: resolveTitle(row, resourceType, productTitles, collectionTitles),
          outcome: resolveActivityOutcome(row.status, addedImages),
          addedImages,
          occurredAt: row.receivedAt.toISOString(),
        },
      ];
    });

    return {
      enabled: true,
      windowHours: INCREMENTAL_WINDOW_HOURS,
      phase: resolveIncrementalPhase(summary),
      productSyncCount: summary.productSyncCount,
      collectionSyncCount: summary.collectionSyncCount,
      newImageCount: summary.newImageCount,
      noChangeCount: summary.noChangeCount,
      failedCount: summary.failedCount,
      syncingCount: summary.syncingCount,
      lastProcessedAt: summary.lastProcessedAt
        ? summary.lastProcessedAt.toISOString()
        : null,
      recent,
    };
  } catch (error) {
    // 反馈卡属于辅助信息，任何查询异常都不应影响 Dashboard 主数据渲染
    logger.error({ shopId, err: error }, "incremental-feedback.query_failed");
    return emptyIncrementalScanFeedback(true);
  }
}

/** topic → 资源类型（复用 debounce-topic 的归一化映射） */
function resolveResourceType(topic: string): IncrementalResourceType | null {
  return resolveDebounceTarget(toCanonicalTopic(topic));
}

/** 资源标题：商品取 image_usage.title，集合取 alt_target.display_title */
function resolveTitle(
  row: IncrementalRecentEventRow,
  resourceType: IncrementalResourceType,
  productTitles: Map<string, string>,
  collectionTitles: Map<string, string>,
): string | null {
  if (!row.resourceId) return null;
  const map = resourceType === "PRODUCT" ? productTitles : collectionTitles;
  return map.get(row.resourceId) ?? null;
}
