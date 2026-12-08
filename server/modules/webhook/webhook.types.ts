/**
 * File: server/modules/webhook/webhook.types.ts
 * Purpose: Define types shared across webhook receive / process / queue layers.
 */
import type { WebhookEventStatus } from "@prisma/client";

/** Webhook 接收入参 — 由 Shopify authenticate.webhook() 解码而来 */
export interface ReceiveWebhookEnvelope {
  shop: string;
  topic: string;
  webhookId: string;
  apiVersion?: string | null;
  payload: unknown;
}

/** createWebhookEventIfAbsent 返回的幂等收据 */
export interface WebhookReceipt {
  /** 是否为新写入（true=首次, false=重复） */
  isNew: boolean;
  /** WebhookEvent 数据库 id */
  eventId: string;
}

/** BullMQ Job Data — 入队时携带的最小载荷 */
export interface WebhookQueueJobData {
  webhookEventId: string;
}

/** WebhookEvent 精简行（供内部查询使用） */
export interface WebhookEventRow {
  id: string;
  shopDomain: string;
  topic: string;
  status: WebhookEventStatus;
  attempts: number;
  shopifyWebhookId: string;
}

/**
 * 事件进入终态后的 payload 占位值。
 *
 * 为什么置空：`webhook_events.payload` 是原始报文（PRODUCTS_UPDATE 平均 90KB），
 * 但处理完成后全项目再无人读取 —— 通用队列的 handler 已在本次 dispatch 中消费完，
 * debounce 链路从头到尾只用 webhookEventId。持续保留会让 TOAST 无限膨胀
 * （生产实测单表 48MB / heap 仅 1.7MB）。
 *
 * 注意：`payload` 是 NOT NULL 的 Json 列，只能写 `{}`，不能写 NULL。
 */
export const EMPTY_WEBHOOK_PAYLOAD = {} as const;
