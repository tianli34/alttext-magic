/**
 * File: app/routes/api.billing.change-plan.tsx
 * Purpose: POST /api/billing/change-plan —— 返回 Shopify 托管方案选择页地址。
 *
 * ### 行为变更（托管定价）
 * 旧实现调用 Billing API 创建订阅并返回 confirmationUrl；
 * 托管定价下订阅只能由商家在 Shopify 方案页确认，因此本接口只返回跳转地址，
 * 由前端在顶层窗口打开。商家的选择结果由 Shopify 落库，
 * 回跳后由 callback 触发 Partner API 同步。
 *
 * 请求体: { plan?: PlanKey, interval?: BillingInterval }（仅用于日志，不再驱动计费）
 * 响应体: { redirectUrl: string }
 */
import type { ActionFunctionArgs } from "react-router";
import { z } from "zod";
import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import { createLogger } from "../../server/utils/logger";
import {
  buildPlanSelectionUrl,
  PlanChangeError,
} from "../../server/modules/billing/plan-change.service";

const logger = createLogger({ module: "api.billing.change-plan" });

// ============================================================================
// 请求体 Schema
// ============================================================================

const changePlanBodySchema = z.object({
  // 计划与周期不再驱动计费，仅用于日志与埋点；保持可选以兼容旧前端
  plan: z.string().optional(),
  interval: z.string().optional(),
});

// ============================================================================
// Action
// ============================================================================

export const action = async ({ request }: ActionFunctionArgs) => {
  // 1. 仅接受 POST
  if (request.method !== "POST") {
    return Response.json({ error: "Method not allowed" }, { status: 405 });
  }

  // 2. 鉴权 —— 确保 Shopify 登录态
  const { session } = await authenticate.admin(request);
  const shopDomain = session.shop;

  // 3. 查找 shop（确认店铺已安装）
  const shop = await prisma.shop.findUnique({
    where: { shopDomain },
    select: { id: true },
  });

  if (!shop) {
    logger.warn({ shopDomain }, "Shop not found for change-plan");
    return Response.json({ error: "Shop not found" }, { status: 404 });
  }

  // 4. 解析请求体（失败不阻断：字段只用于日志）
  let parsed: z.infer<typeof changePlanBodySchema> = {};
  try {
    parsed = changePlanBodySchema.parse(await request.json());
  } catch {
    parsed = {};
  }

  try {
    const redirectUrl = buildPlanSelectionUrl(shopDomain);

    logger.info(
      { shopId: shop.id, requestedPlan: parsed.plan, requestedInterval: parsed.interval },
      "已生成托管方案页地址",
    );

    return Response.json({ redirectUrl });
  } catch (err) {
    if (err instanceof PlanChangeError) {
      logger.error(
        { shopId: shop.id, code: err.code, detail: err.detail, err },
        "生成托管方案页失败",
      );
      return Response.json({ error: err.message, code: err.code }, { status: 503 });
    }

    logger.error({ shopId: shop.id, err }, "生成托管方案页失败（未预期异常）");
    return Response.json(
      { error: "无法打开 Shopify 方案页，请稍后重试", code: "INTERNAL" },
      { status: 500 },
    );
  }
};
