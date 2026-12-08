/**
 * File: worker/processors/continuous-scan-debounce.processor.ts
 * Purpose: continuous-scan-debounce job 的处理器。
 *          延迟 job 到期后，从 Redis 取出最终 webhookEventId，
 *          按 topic 分发到 product / collection 增量扫描 job。
 *
 * 为什么需要数据库兜底：
 * Redis debounce key 有 TTL，而 delayed job 只有在 worker 存活时才会按时执行。
 * 容器空闲休眠、发布重启都会推迟 job，key 早已过期，consume() 返回 null ——
 * 若此时直接结束，事件永久停在 PENDING，Dashboard 反馈卡就会一直显示「同步中」。
 * 因此 key 失效时回查数据库中该资源最新一条仍未处理的事件继续投递。
 */
import prisma from "../../server/db/prisma.server";
import { consume } from "../../server/modules/scan/continuous/debounce.service";
import {
  resolveDebounceTarget,
  type DebounceTarget,
} from "../../server/modules/scan/continuous/debounce-topic";
import {
  enqueueProductScan,
  enqueueCollectionScan,
} from "../../server/queues/continuous-scan.queue";
import { createLogger } from "../../server/utils/logger";
import { EMPTY_WEBHOOK_PAYLOAD } from "../../server/modules/webhook/webhook.types";
import type { ContinuousScanDebouncePayload } from "../../server/queues/continuous-scan.types";

const logger = createLogger({ module: "continuous-scan-debounce-processor" });

/** 目标资源类型 → 相关 webhook topic（Redis key 失效时按此回查数据库） */
const TARGET_TOPICS: Readonly<Record<DebounceTarget, string[]>> = {
  PRODUCT: ["PRODUCTS_CREATE", "PRODUCTS_UPDATE"],
  COLLECTION: ["COLLECTIONS_UPDATE"],
};

/**
 * Redis key 失效时的兜底：取该资源最新一条 PENDING 事件。
 * 更早的 PENDING 事件会被合并到这条上，避免历史遗留事件永久停在 PENDING。
 *
 * @param shopId 店铺 ID
 * @param target 目标资源类型
 * @param resourceId 资源 GID
 * @returns 需要处理的事件 ID；无待处理事件时返回 null
 */
async function resolvePendingEventId(
  shopId: string,
  target: DebounceTarget,
  resourceId: string,
): Promise<string | null> {
  const pending = await prisma.webhookEvent.findMany({
    where: {
      shop: { id: shopId },
      topic: { in: TARGET_TOPICS[target] },
      resourceId,
      status: "PENDING",
    },
    orderBy: { receivedAt: "desc" },
    select: { id: true },
    take: 20,
  });

  const [head, ...stale] = pending;
  if (!head) {
    return null;
  }

  if (stale.length > 0) {
    await prisma.webhookEvent.updateMany({
      where: { id: { in: stale.map((row) => row.id) } },
      data: {
        status: "COALESCED",
        coalescedIntoEventId: head.id,
        // 被合并事件不会再被处理，原始报文无人读取，置空以释放 TOAST
        payload: EMPTY_WEBHOOK_PAYLOAD,
      },
    });
  }

  return head.id;
}

/**
 * 处理 debounce 合并窗口到期后的分发逻辑。
 *
 * 1. consume() 读取并删除 debounce key（拿到最终 webhookEventId）
 * 2. key 已失效（TTL 到期 / 容器休眠 / 重启）：回查数据库最新 PENDING 事件
 * 3. 按归一化 topic 解析目标资源类型，投递 continuous_scan_product 或 continuous_scan_collection
 */
export async function processContinuousScanDebounceJob(
  data: ContinuousScanDebouncePayload,
): Promise<void> {
  const { shopId, topic, resourceId } = data;

  logger.info({ shopId, topic, resourceId }, "debounce.processor.start");

  try {
    // 1. 优先走 Redis（窗口内被合并的事件以 key 中的最新 ID 为准）
    let latestWebhookEventId = await consume(shopId, topic, resourceId);

    const target = resolveDebounceTarget(topic);
    if (!target) {
      logger.error(
        { shopId, topic, resourceId },
        "debounce.processor.unknown_topic",
      );
      return;
    }

    // 2. key 失效：从数据库取仍未处理的最新事件，避免事件永久停在 PENDING
    if (!latestWebhookEventId) {
      latestWebhookEventId = await resolvePendingEventId(
        shopId,
        target,
        resourceId,
      );

      if (!latestWebhookEventId) {
        logger.warn(
          { shopId, topic, resourceId },
          "debounce.processor.key_not_found",
        );
        return;
      }

      logger.warn(
        { shopId, topic, resourceId, latestWebhookEventId },
        "debounce.processor.key_expired_recovered",
      );
    }

    // 3. 按资源类型投递增量扫描 job
    switch (target) {
      case "PRODUCT":
        await enqueueProductScan({
          shopId,
          productId: resourceId,
          latestWebhookEventId,
        });
        break;

      case "COLLECTION":
        await enqueueCollectionScan({
          shopId,
          collectionId: resourceId,
          latestWebhookEventId,
        });
        break;
    }

    logger.info(
      { shopId, topic, resourceId, latestWebhookEventId },
      "debounce.processor.completed",
    );
  } catch (error) {
    logger.error(
      { shopId, topic, resourceId, err: error },
      "debounce.processor.failed",
    );
    throw error;
  }
}
