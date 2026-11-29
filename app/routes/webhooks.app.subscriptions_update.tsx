/**
 * File: app/routes/webhooks.app.subscriptions_update.tsx
 * Purpose: APP_SUBSCRIPTIONS_UPDATE webhook handler。
 *          Shopify 在订阅状态变化时发送此 webhook。
 *
 * ### 流程
 *          鉴权 → 幂等持久化 → 入列 BullMQ → 返 200。
 *          实际业务逻辑由 Worker 端 webhook-process.service.ts 异步处理。
 *
 * ### 错误处理
 *          仅业务处理链路（幂等持久化 + 入列）包在 try/catch 内。
 *          鉴权失败必须原样抛出（由框架返回 401），不能被吞掉；
 *          处理失败返回 500，让 Shopify 按其重试策略重投。
 */
import type { ActionFunctionArgs } from "react-router";
import { receiveWebhook } from "../../server/modules/webhook/webhook-receive.service.js";
import { authenticate } from "../shopify.server";
import { webhookLogger } from "../../server/utils/logger.js";

export const action = async ({ request }: ActionFunctionArgs) => {
  const { payload, topic, shop, webhookId, apiVersion } =
    await authenticate.webhook(request);
  const log = webhookLogger.child({
    topic,
    shop,
    webhookId,
    apiVersion: apiVersion ?? undefined,
  });

  log.info("webhook.verified");

  // 鉴权之后的持久化 / 入列才是可安全捕获的范围：
  // 失败时记录结构化日志并返回 500，交由 Shopify 重投。
  try {
    const receipt = await receiveWebhook({
      shop,
      topic,
      webhookId,
      apiVersion,
      payload,
    });

    log.info(
      receipt.isNew
        ? "webhook.app_subscriptions_update.enqueued"
        : "webhook.app_subscriptions_update.duplicate_skipped",
      {
        eventId: receipt.eventId,
        isNew: receipt.isNew,
      },
    );
  } catch (error) {
    log.error(
      "webhook.app_subscriptions_update.persist_or_enqueue_failed",
      {
        err: error instanceof Error ? error.message : String(error),
      },
    );

    return new Response(null, { status: 500 });
  }

  return new Response(null, { status: 200 });
};
