/**
 * File: app/routes/api.billing.summary.tsx
 * Purpose: GET /api/billing/summary —— 为 Billing 页面和 Dashboard 提供统一计费摘要。
 *
 * ### 返回数据
 * - 当前计划、计费周期、增量扫描开关
 * - 分组余额（included / welcome）
 * - 所有计划配置（供前端展示定价表）
 *
 * ### 兜底逻辑
 * - 新安装店铺若缺少 billing_subscription，使用 shop.currentPlan（默认 FREE）
 * - billingInterval 为 NONE 时（Free 计划），前端展示为 MONTHLY
 */
import type { LoaderFunctionArgs } from "react-router";
import prisma from "../db.server";
import { authenticate } from "../shopify.server";
import { createLogger } from "../../server/utils/logger";
import { getCreditBalance } from "../../server/modules/billing/credit/credit-balance.server";
import {
  syncBillingOnAppOpen,
  APP_OPEN_SYNC_MAX_WAIT_MS,
} from "../../server/modules/billing/sync-on-app-open.server";
import { PLAN_CONFIGS } from "../../server/config/plans";
import {
  buildPlanSelectionUrl,
  PlanChangeError,
} from "../../server/modules/billing/plan-change.service";
import type { PlanKey, BillingInterval } from "../../server/modules/billing/billing.types";

const logger = createLogger({ module: "api.billing.summary" });

// ============================================================================
// 响应类型
// ============================================================================

/** 计划配置摘要（前端展示用） */
interface PlanSummary {
  planKey: PlanKey;
  displayName: string;
  monthlyPriceCents: number;
  annualMonthlyPriceCents: number;
  monthlyQuota: number;
  annualTotalCredits: number;
  incrementalScanEnabled: boolean;
  /** 是否为公开可购计划：false 表示 private plan（如 MAX），商家中无法在 Shopify 方案页购买 */
  isPublic: boolean;
}

/** GET /api/billing/summary 响应体 */
export interface BillingSummaryResponse {
  currentPlan: PlanKey;
  billingInterval: BillingInterval;
  incrementalScanEnabled: boolean;
  includedRemaining: number;
  /** 当前生效周期 included 发放总量 */
  includedGranted: number;
  /** 全部有效额度桶（included + welcome）的发放总量，作为进度条分母 */
  totalGranted: number;
  includedPeriodType: string;
  welcomeRemaining: number;
  totalRemaining: number;
  plans: PlanSummary[];
  /**
   * Shopify 托管的方案选择页地址。
   *
   * 由服务端在本次请求内生成并下发，前端把「升级/降级」渲染成普通链接
   * （`target="_top"`），点击即完成顶层导航。这样做的原因：
   * 旧实现是「点击 → await fetch → window.open」，异步之后浏览器已丢失
   * 用户激活（user activation），顶层导航会被当成弹窗直接拦截，表现为
   * 「点了升级没有任何反应」，审核方无法进入 Shopify 审批页。
   *
   * 缺少应用 handle 等配置时为 null，前端回退到接口式变更入口。
   */
  planSelectionUrl: string | null;
}

// ============================================================================
// Loader（GET 请求）
// ============================================================================

export const loader = async ({
  request,
}: LoaderFunctionArgs): Promise<Response> => {
  // ---- 1. 鉴权 ----
  const { session } = await authenticate.admin(request);
  const shopDomain = session.shop;

  // ---- 1b. 进店复查 ----
  // 计费摘要展示的是「当前真实套餐」：本轮若能在等待上限内拿到 Shopify 侧最新状态，
  // 返回的就是同步后的数据；超时则先返回本地数据（复查在后台继续完成），
  // 避免 Partner API 排队把接口拖成秒级。
  await syncBillingOnAppOpen(shopDomain, { waitMs: APP_OPEN_SYNC_MAX_WAIT_MS });

  // ---- 2. 查找 shop ----
  const shop = await prisma.shop.findUnique({
    where: { shopDomain },
    select: { id: true, currentPlan: true },
  });

  if (!shop) {
    logger.warn({ shopDomain }, "Shop not found for billing summary");
    return Response.json({ error: "Shop not found" }, { status: 404 });
  }

  const shopId = shop.id;

  // ---- 3. 查询活跃订阅 ----
  const subscription = await prisma.billingSubscription.findFirst({
    where: { shopId, status: "ACTIVE" },
    select: {
      planCode: true,
      billingInterval: true,
      incrementalScanEnabled: true,
    },
  });

  // ---- 4. 确定当前计划信息 ----
  // 兜底：无活跃订阅时使用 shop.currentPlan（默认 FREE）
  const currentPlan = (subscription?.planCode ?? shop.currentPlan ?? "FREE") as PlanKey;
  const rawInterval = subscription?.billingInterval ?? "NONE";
  // Free 计划 interval 为 NONE，前端统一视为 MONTHLY
  const billingInterval: BillingInterval =
    rawInterval === "ANNUAL" ? "ANNUAL" : "MONTHLY";
  const incrementalScanEnabled = subscription?.incrementalScanEnabled ?? false;

  logger.debug(
    { shopId, currentPlan, billingInterval, incrementalScanEnabled },
    "计费摘要查询参数",
  );

  // ---- 5. 调用余额服务 ----
  const balance = await getCreditBalance(shopId);

  // ---- 6. 获取所有计划配置 ----
  // 注意：这里返回全部档位（含 private plan），因为当前计划可能是 MAX，
  // 前端「当前计划与配额」区块需要用它取展示名与配额；购买列表由前端按 isPublic 过滤。
  const plans: PlanSummary[] = Object.values(PLAN_CONFIGS).map((config) => ({
    planKey: config.planKey,
    displayName: config.displayName,
    monthlyPriceCents: config.monthlyPriceCents,
    annualMonthlyPriceCents: config.annualMonthlyPriceCents,
    monthlyQuota: config.monthlyQuota,
    annualTotalCredits: config.annualTotalCredits,
    incrementalScanEnabled: config.incrementalScanEnabled,
    isPublic: config.isPublic,
  }));

  // ---- 6b. 托管方案页地址 ----
  // 配置缺失不阻断摘要（页面仍要展示计划与额度），只是前端不给直达链接。
  let planSelectionUrl: string | null = null;
  try {
    planSelectionUrl = buildPlanSelectionUrl(shopDomain);
  } catch (err) {
    logger.warn(
      {
        shopId,
        code: err instanceof PlanChangeError ? err.code : "UNKNOWN",
      },
      "无法生成托管方案页地址，Billing 页将不提供直达升级链接",
    );
  }

  // ---- 7. 组装响应 ----
  const response: BillingSummaryResponse = {
    currentPlan,
    billingInterval,
    incrementalScanEnabled,
    includedRemaining: balance.includedRemaining,
    includedGranted: balance.includedGranted,
    totalGranted: balance.totalGranted,
    includedPeriodType: balance.includedPeriodType,
    welcomeRemaining: balance.welcomeRemaining,
    totalRemaining: balance.totalRemaining,
    plans,
    planSelectionUrl,
  };

  logger.info(
    {
      shopId,
      currentPlan,
      totalRemaining: balance.totalRemaining,
    },
    "计费摘要查询完成",
  );

  return Response.json(response);
};
