/**
 * File: worker/processors/billing-sync.processor.ts
 * Purpose: billing-sync 队列的 Job 处理器。
 *          支持两种模式：
 *          - 单 shop 模式：shopDomain 存在时，调用 syncShopBilling 同步并在变更时应用。
 *          - 批量模式：shopDomain 为空时，调用 syncAllShopsBilling 批量同步所有店铺。
 *
 *          两种模式均复用 billing-sync.job.ts 的 syncShopBilling，保证单店同步
 *          与批量同步行为一致（同步成功且 changed=true 时必须 apply 发放额度）。
 */

import { createLogger } from "../../server/utils/logger";
import { syncShopBilling, syncAllShopsBilling } from "../jobs/billing-sync.job";
import type { BillingSyncJobData } from "../../server/queues/billing-sync.queue";
import prisma from "../../server/db/prisma.server";

const logger = createLogger({ module: "billing-sync-processor" });

/**
 * 处理 billing-sync 任务。
 * 根据 shopDomain 是否存在，分发到单 shop 同步或批量同步。
 */
export async function processBillingSyncJob(data: BillingSyncJobData): Promise<void> {
  const { shopDomain, source } = data;

  // ---- 批量模式：shopDomain 为空时同步所有店铺 ----
  if (!shopDomain) {
    logger.info({ source }, "billing-sync.processor.batch.start");

    const result = await syncAllShopsBilling();

    logger.info(
      {
        source,
        total: result.total,
        synced: result.synced,
        changed: result.changed,
        applied: result.applied,
        failed: result.failed,
      },
      "billing-sync.processor.batch.completed",
    );
    return;
  }

  // ---- 单 shop 模式：同步 + 发现变更时应用（与批量模式共用同一实现） ----
  logger.info({ shopDomain, source }, "billing-sync.processor.start");

  const shop = await prisma.shop.findUnique({
    where: { shopDomain },
    select: { id: true },
  });

  if (!shop) {
    logger.warn(
      { shopDomain, source },
      "billing-sync.processor.shop_not_found",
    );
    return;
  }

  // 与批量模式一致：同步失败计入 failure（抛出以触发 BullMQ 重试），
  // apply 失败不抛出，由下次同步幂等补偿。
  const result = await syncShopBilling(shop.id, shopDomain, prisma);

  if (!result.success) {
    logger.error(
      {
        shopDomain,
        source,
        errorMessage: result.errorMessage,
      },
      "billing-sync.processor.failed",
    );
    throw new Error(result.errorMessage ?? "billing-sync 单店同步失败");
  }

  logger.info(
    {
      shopDomain,
      source,
      changed: result.changed,
      applied: result.applied,
    },
    "billing-sync.processor.completed",
  );
}
