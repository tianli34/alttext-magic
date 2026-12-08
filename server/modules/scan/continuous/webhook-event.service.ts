/**
 * File: server/modules/scan/continuous/webhook-event.service.ts
 * Purpose: Webhook 事件的 debounce 路由逻辑 + 状态更新工具。
 * 所有 worker 通过本文件的 mark* 系列函数更新 webhook_event 状态，禁止直接写表。
 *
 * Debounce 路由（PRODUCTS_CREATE、PRODUCTS_UPDATE、COLLECTIONS_UPDATE）：
 * - 归一化 topic（统一为大写下划线形态，见 debounce-topic.ts）
 * - 解析 shopId（由 shopDomain 查询）和资源 GID（从 payload 提取，兼容数字主键）
 * - 通过 Redis debounce key 合并窗口期内的重复事件
 * - 首次事件投递 delayed job（60s）到 continuous-scan 队列
 * - 后续事件仅更新 debounce key 并标记旧事件为 COALESCED
 *
 * 状态更新工具（mark* 系列）：
 * - markCoalesced / markProcessed / markSkipped / markFailed
 * - 状态枚举与 Prisma schema 的 WebhookEventStatus 一致
 */
import prisma from "../../../db/prisma.server";
import type { WebhookEventStatus } from "@prisma/client";
import * as debounce from "./debounce.service";
import { enqueueDebounceDelayedJob } from "../../../queues/continuous-scan.queue";
import { resolveDebounceTarget, toCanonicalTopic } from "./debounce-topic";
import { extractResourceGid } from "../../webhook/resource-gid";
import { EMPTY_WEBHOOK_PAYLOAD } from "../../webhook/webhook.types";
import { createLogger } from "../../../utils/logger";

const logger = createLogger({ module: "webhook-event" });

/** Debounce 合并窗口（秒）：delayed job 的触发时刻 */
const DEBOUNCE_WINDOW_SEC = 60;

/**
 * debounce key 的 TTL（秒），必须显著大于窗口。
 * 若 TTL 与窗口相同，key 会在 delayed job 触发的同一时刻过期，
 * consume() 取不到 webhookEventId（生产表现为 debounce.processor.key_not_found），
 * 事件永久停在 PENDING、Dashboard 一直显示「同步中」。
 * 这里留 2 个窗口的宽限，覆盖 worker 重启、容器休眠导致的执行延迟。
 */
const DEBOUNCE_KEY_TTL_SEC = DEBOUNCE_WINDOW_SEC * 3;

export type SkipReason = "PLAN" | "SCOPE" | "NO_IMAGE_CHANGE";

const SKIP_STATUS_MAP: Record<SkipReason, WebhookEventStatus> = {
  PLAN: "SKIPPED_PLAN",
  SCOPE: "SKIPPED_SCOPE",
  NO_IMAGE_CHANGE: "SKIPPED_NO_IMAGE_CHANGE",
};

/**
 * 将 webhook_event 标记为 COALESCED，记录被合并到的最新事件 ID。
 *
 * 同时把 payload 置空：被合并的事件永远不会再被处理，原始报文无任何读取方，
 * 保留只会让 TOAST 持续膨胀（生产实测单表 48MB，heap 仅 1.7MB）。
 */
export async function markCoalesced(
  id: string,
  coalescedIntoEventId: string,
): Promise<void> {
  await prisma.webhookEvent.update({
    where: { id },
    data: {
      status: "COALESCED",
      coalescedIntoEventId,
      payload: EMPTY_WEBHOOK_PAYLOAD,
    },
  });
  logger.debug({ id, coalescedIntoEventId }, "webhook-event.mark_coalesced");
}

/**
 * 将 webhook_event 标记为 PROCESSING，记录开始处理时间。
 */
export async function markProcessing(id: string): Promise<void> {
  await prisma.webhookEvent.update({
    where: { id },
    data: {
      status: "PROCESSING",
      processingStartedAt: new Date(),
    },
  });
  logger.debug({ id }, "webhook-event.mark_processing");
}

/** 单次增量扫描的成果摘要（写入 webhook_events.result_summary） */
export interface IncrementalScanResultSummary {
  /** 本次同步中首次出现的图片数（此前不存在 AltTarget） */
  added: number;
  /** 本次同步涉及的图片总数 */
  total: number;
  /** 允许作为 Prisma JSON 值直接写入 */
  [key: string]: number;
}

/**
 * 将 webhook_event 标记为 PROCESSED，记录处理完成时间与可选成果摘要。
 *
 * 同时把 payload 置空：本次 dispatch 已在内存中消费完原始报文，
 * 之后只有幂等索引 / 前端列表 / resultSummary 会被读取，payload 无读取方。
 *
 * @param id webhook_event ID
 * @param summary 成果摘要；不传则保留原值（历史调用方无需改动）
 */
export async function markProcessed(
  id: string,
  summary?: IncrementalScanResultSummary,
): Promise<void> {
  await prisma.webhookEvent.update({
    where: { id },
    data: {
      status: "PROCESSED",
      processedAt: new Date(),
      payload: EMPTY_WEBHOOK_PAYLOAD,
      ...(summary ? { resultSummary: summary } : {}),
    },
  });
  logger.debug({ id, summary }, "webhook-event.mark_processed");
}

/**
 * 将 webhook_event 标记为跳过状态，理由为 PLAN / SCOPE / NO_IMAGE_CHANGE 之一。
 * 跳过即终态，payload 同时置空（同 markProcessed 的理由）。
 */
export async function markSkipped(
  id: string,
  reason: SkipReason,
): Promise<void> {
  const status = SKIP_STATUS_MAP[reason];
  await prisma.webhookEvent.update({
    where: { id },
    data: {
      status,
      processedAt: new Date(),
      payload: EMPTY_WEBHOOK_PAYLOAD,
    },
  });
  logger.debug({ id, reason }, "webhook-event.mark_skipped");
}

/**
 * 将 webhook_event 标记为 FAILED，记录异常信息。
 * 此函数自身不抛异常，调用方仍需 throw error 以触发 BullMQ 重试。
 */
export async function markFailed(id: string, error: unknown): Promise<void> {
  const errorMessage =
    error instanceof Error ? error.message : String(error);
  await prisma.webhookEvent
    .update({
      where: { id },
      data: {
        status: "FAILED",
        errorMessage,
      },
    })
    .catch((updateErr: unknown) => {
      logger.error(
        { id, err: updateErr },
        "webhook-event.mark_failed_update_err",
      );
    });
  logger.debug({ id, errorMessage }, "webhook-event.mark_failed");
}

/**
 * Debounce 路由入口：合并窗口期内的重复 webhook 事件。
 *
 * 流程：
 * 1. 解析资源类型与资源 GID（兼容数字主键，见 resource-gid.ts）
 * 2. 查询 shopId（从 shopDomain）
 * 3. 持久化 resourceId 到 webhook_event 行
 * 4. tryAcquire(shopId, topic, resourceId, webhookEventId)
 *    - acquired=true  → 投递 delayed job（60s），事件保持 PENDING
 *    - acquired=false → debounce.update 覆盖 webhookEventId，旧事件标 COALESCED
 *
 * 无法解析资源或店铺不存在时，事件永远不会被投递，必须直接落 FAILED：
 * 停在 PENDING 会让 Dashboard 反馈卡一直显示「同步中」。
 */
export async function routeDebounceWebhook(params: {
  shopDomain: string;
  topic: string;
  webhookEventId: string;
  payload: unknown;
}): Promise<void> {
  const { shopDomain, webhookEventId, payload } = params;
  // 统一为归一化形态（大写下划线）：debounce key、delayed job payload 全链路一致，
  // 避免 Shopify 返回的 PRODUCTS_UPDATE 与常量 products/update 形态不一致导致 key 分裂。
  const topic = toCanonicalTopic(params.topic);

  // 1. 解析目标资源类型与资源 GID
  const target = resolveDebounceTarget(topic);
  const resourceId = target
    ? extractResourceGid(payload, target === "PRODUCT" ? "Product" : "Collection")
    : null;
  if (!target || !resourceId) {
    logger.error(
      { shopDomain, topic, webhookEventId },
      "webhook-event-debounce.no_resource_id",
    );
    await markFailed(webhookEventId, new Error("debounce.no_resource_id"));
    return;
  }

  // 2. 查询 shopId
  const shop = await prisma.shop.findUnique({
    where: { shopDomain },
    select: { id: true },
  });
  if (!shop) {
    logger.error(
      { shopDomain, topic, webhookEventId },
      "webhook-event-debounce.shop_not_found",
    );
    await markFailed(webhookEventId, new Error("debounce.shop_not_found"));
    return;
  }
  const shopId = shop.id;

  // 3. 持久化 resourceId 到 webhook_event（便于后续查询与排障）
  await prisma.webhookEvent
    .update({
      where: { id: webhookEventId },
      data: { resourceId },
    })
    .catch((err: unknown) => {
      logger.warn(
        { webhookEventId, resourceId, err },
        "webhook-event-debounce.resource_id_update_failed",
      );
    });

  // 4. Debounce tryAcquire
  const result = await debounce.tryAcquire(
    shopId,
    topic,
    resourceId,
    webhookEventId,
    DEBOUNCE_KEY_TTL_SEC,
  );

  if (result.acquired) {
    // 首次事件：投递 delayed job（60s 后触发）
    await enqueueDebounceDelayedJob(
      {
        shopId,
        topic,
        resourceId,
        latestWebhookEventId: webhookEventId,
      },
      DEBOUNCE_WINDOW_SEC * 1000,
    );

    logger.info(
      { shopDomain, topic, resourceId, webhookEventId },
      "webhook-event-debounce.acquired",
    );
  } else {
    // 后续事件：更新 debounce key + 标记旧事件 COALESCED
    await debounce.update(
      shopId,
      topic,
      resourceId,
      webhookEventId,
      DEBOUNCE_KEY_TTL_SEC,
    );

    if (result.previousWebhookEventId) {
      await markCoalesced(result.previousWebhookEventId, webhookEventId);
    }

    logger.info(
      {
        shopDomain,
        topic,
        resourceId,
        coalescedEventId: result.previousWebhookEventId,
        latestEventId: webhookEventId,
      },
      "webhook-event-debounce.coalesced",
    );
  }
}
