/**
 * File: server/modules/webhook/webhook-process.service.ts
 * Purpose: Worker 端消费 WebhookEvent 的业务处理入口。
 * 根据 topic 分发到对应的业务模块（scan / gdpr / scope / billing 等）。
 */
import prisma from "../../db/prisma.server";
import { createLogger } from "../../utils/logger";
import type { WebhookEvent } from "@prisma/client";
import {
  getWebhookTopicHandler,
  normalizeWebhookTopic,
} from "./webhook-topic-registry";
import { EMPTY_WEBHOOK_PAYLOAD } from "./webhook.types";

const logger = createLogger({ module: "webhook-process" });

/**
 * 处理单个 WebhookEvent。
 *
 * 1. 从 DB 读取事件
 * 2. 标记为 PROCESSING
 * 3. 按 topic 分发到对应业务模块
 * 4. 成功 → 标记 PROCESSED；失败 → 递增 attempts、记录 errorMessage
 */
export async function processWebhookEvent(webhookEventId: string): Promise<void> {
  const event = await prisma.webhookEvent.findUnique({
    where: { id: webhookEventId },
  });

  if (!event) {
    logger.warn({ webhookEventId }, "webhook.process.event_not_found");
    return;
  }

  const jobLogger = logger.withContext({
    shop_domain: event.shopDomain,
    job_item_id: event.id,
  });

  // 已处理或已合并的事件跳过
  if (event.status === "PROCESSED" || event.coalescedIntoEventId) {
    jobLogger.info(
      { webhookEventId, status: event.status },
      "webhook.process.skipped",
    );
    return;
  }

  // 标记为处理中
  await prisma.webhookEvent.update({
    where: { id: webhookEventId },
    data: {
      status: "PROCESSING",
      processingStartedAt: new Date(),
      attempts: { increment: 1 },
      lastAttemptAt: new Date(),
    },
  });

  try {
    await dispatchByTopic(event, jobLogger);

    await prisma.webhookEvent.update({
      where: { id: webhookEventId },
      data: {
        status: "PROCESSED",
        processedAt: new Date(),
        // 派发已在内存中消费完 payload，终态后无人再读，置空以释放 TOAST
        payload: EMPTY_WEBHOOK_PAYLOAD,
      },
    });

    jobLogger.info(
      { webhookEventId, topic: event.topic },
      "webhook.process.completed",
    );
  } catch (error) {
    const message =
      error instanceof Error ? error.message : String(error);

    await prisma.webhookEvent.update({
      where: { id: webhookEventId },
      data: {
        status: "PENDING",
        errorMessage: message,
      },
    });

    jobLogger.error(
      { webhookEventId, topic: event.topic, err: error, error_code: "WEBHOOK_PROCESS_FAILED", error_message: message },
      "webhook.process.failed",
    );

    throw error;
  }
}

/**
 * 根据 topic 从注册表分发到对应业务处理器。
 * 业务模块不在此处 import，由 worker 启动时调用 registerWebhookTopicHandlers 绑定。
 *
 * 注意：增量扫描（PRODUCTS_CREATE / PRODUCTS_UPDATE / COLLECTIONS_UPDATE）
 * 在 receive 层就被 debounce 路由分流，不会进入本队列。
 * 本队列当前已注册的处理器：
 * - BULK_OPERATIONS_FINISH → bulk 结果解析
 * - APP_SUBSCRIPTIONS_UPDATE → 订阅同步
 * - PRODUCTS_DELETE → 商品删除空收敛
 * 其余 topic（如 COLLECTIONS_CREATE / COLLECTIONS_DELETE / APP_SCOPES_UPDATE / GDPR 系列）
 * 尚未接入处理器，会以 no_handler 记录 error 日志后结束，避免无意义重试。
 */
async function dispatchByTopic(event: WebhookEvent, log: typeof logger): Promise<void> {
  const normalizedTopic = normalizeWebhookTopic(event.topic);

  log.info(
    {
      webhookEventId: event.id,
      topic: event.topic,
      shopDomain: event.shopDomain,
    },
    "webhook.process.dispatch",
  );

  const handler = getWebhookTopicHandler(normalizedTopic);

  if (!handler) {
    log.error(
      {
        webhookEventId: event.id,
        topic: event.topic,
        normalizedTopic,
        error_code: "WEBHOOK_NO_HANDLER",
        error_message: `未注册 topic 处理器: ${normalizedTopic}`,
      },
      "webhook.process.no-handler",
    );
    return;
  }

  await handler({
    shopDomain: event.shopDomain,
    payload: event.payload,
  });
}
