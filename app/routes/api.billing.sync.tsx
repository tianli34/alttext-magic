/**
 * File: app/routes/api.billing.sync.tsx
 * Purpose: POST /api/billing/sync —— 主动同步当前店铺的托管定价订阅。
 *
 * ### 使用场景
 * - 商家从 Shopify 托管方案页回跳（URL 带 `plan_handle`）时由前端调用；
 * - 后台已切换托管定价，Shopify 不保证发送订阅变更 webhook，
 *   回跳同步是「商家主动变更」最及时的感知路径。
 *
 * ### 流程
 * 鉴权 → 查询 Partner API → 同步本地订阅 → 发现变更则立即发放额度 → 返回结果。
 */
import type { ActionFunctionArgs } from "react-router";
import { z } from "zod";

import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import { createLogger } from "../../server/utils/logger";
import { syncSubscriptionFromShopify } from "../../server/modules/billing/subscription.service";
import { applySubscriptionChangeFromSync } from "../../server/modules/billing/apply-subscription-change.server";

const logger = createLogger({ module: "api.billing.sync" });

// ============================================================================
// 请求体
// ============================================================================

const syncBodySchema = z.object({
  /** 回跳时 Shopify 附加的计划 handle，仅用于日志与排查 */
  planHandle: z.string().optional(),
});

// ============================================================================
// Action
// ============================================================================

export const action = async ({ request }: ActionFunctionArgs) => {
  if (request.method !== "POST") {
    return Response.json({ error: "Method not allowed" }, { status: 405 });
  }

  const { session } = await authenticate.admin(request);
  const shopDomain = session.shop;

  const shop = await prisma.shop.findUnique({
    where: { shopDomain },
    select: { id: true },
  });

  if (!shop) {
    logger.warn({ shopDomain }, "Shop not found for billing sync");
    return Response.json({ error: "Shop not found" }, { status: 404 });
  }

  let planHandle: string | undefined;
  try {
    planHandle = syncBodySchema.parse(await request.json()).planHandle;
  } catch {
    planHandle = undefined;
  }

  try {
    const result = await syncSubscriptionFromShopify(shopDomain);
    const applied = await applySubscriptionChangeFromSync(result);

    logger.info(
      {
        shopDomain,
        planHandle,
        changed: result.changed,
        planCode: result.planCode,
        applied,
      },
      "订阅同步完成",
    );

    return Response.json({
      success: true,
      changed: result.changed,
      planCode: result.planCode,
      status: result.status,
      applied,
    });
  } catch (error) {
    // Partner API 不可用时不能谎报成功：前端仍会展示本地状态，定时任务随后兜底
    logger.error({ shopDomain, planHandle, err: error }, "订阅同步失败");
    return Response.json(
      { error: "订阅同步失败，请稍后刷新重试" },
      { status: 503 },
    );
  }
};
