/**
 * File: server/modules/billing/managed-pricing.ts
 * Purpose: Shopify App Pricing（托管定价）与本地计划体系的映射规则唯一权威来源。
 *
 * ### 职责
 * 1. 把 Partner API 返回的订阅项 handle 映射为本地 PlanKey + BillingInterval；
 * 2. 生成稳定的本地订阅主键（不依赖 legacySubscriptionId）；
 * 3. 生成 Shopify 托管的方案选择页 URL（旧定价页重定向目标）。
 *
 * ### 为什么用 handle 而不是订阅名称
 * 托管定价下订阅由 Shopify 创建，名称/描述由后台配置决定，可能随文案调整而变化；
 * handle 是计划配置的稳定标识，官方推荐的识别方式即为「按 handle 匹配计划」。
 */

import type { AppPricingInterval, PartnerActiveSubscription } from '../../shopify/partner-api.types.js';
import type { BillingInterval, PlanKey } from './billing.types.js';

// ----------------------------------------------------------------------------
// handle 归一化
// ----------------------------------------------------------------------------

/**
 * 归一化计划 handle。
 * 把大小写、下划线、空格、连字符统一为单个连字符，避免后台填写风格差异导致匹配失败。
 * 例：`Starter_Monthly` / `starter monthly` / `starter-monthly` → `starter-monthly`
 */
export function normalizePlanHandle(handle: string): string {
  return handle
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

// ----------------------------------------------------------------------------
// handle → 计划映射
// ----------------------------------------------------------------------------

/** 计划标识（含计费周期） */
export interface ManagedPlanTarget {
  planKey: PlanKey;
  /** 托管定价订阅不使用 NONE；Free 计划同样有计费周期，但本地记为 NONE */
  interval: BillingInterval | 'NONE';
}

/**
 * 明确区间命名的 handle 映射表。
 *
 * 约定：key 为归一化后的 handle，必须与 Partner Dashboard 中配置的方案 handle 一致。
 * 若后台使用了不同命名，只需在此处补充映射，不需要改动同步逻辑。
 */
const PLAN_HANDLE_MAP: Readonly<Record<string, ManagedPlanTarget>> = {
  free: { planKey: 'FREE', interval: 'NONE' },
  'starter-monthly': { planKey: 'STARTER', interval: 'MONTHLY' },
  'starter-annual': { planKey: 'STARTER', interval: 'ANNUAL' },
  'growth-monthly': { planKey: 'GROWTH', interval: 'MONTHLY' },
  'growth-annual': { planKey: 'GROWTH', interval: 'ANNUAL' },
  'pro-monthly': { planKey: 'PRO', interval: 'MONTHLY' },
  'pro-annual': { planKey: 'PRO', interval: 'ANNUAL' },
  // MAX 为 private plan（后台不公开、方案页不展示），但存量商家仍持有该合约，
  // 必须能识别，否则每次同步都「保持本地现状」，currentPeriodEnd 永远不推进。
  'max-monthly': { planKey: 'MAX', interval: 'MONTHLY' },
  'max-annual': { planKey: 'MAX', interval: 'ANNUAL' },
};

/** 计划名 → PlanKey（用于 handle 未写周期时的退化匹配） */
const PLAN_NAME_TO_KEY: Readonly<Record<string, PlanKey>> = {
  free: 'FREE',
  starter: 'STARTER',
  growth: 'GROWTH',
  pro: 'PRO',
  max: 'MAX',
};

/** 托管定价计费周期 → 本地计费周期 */
function mapInterval(billingPeriod: AppPricingInterval): BillingInterval {
  return billingPeriod === 'ANNUAL' ? 'ANNUAL' : 'MONTHLY';
}

/**
 * 把单个订阅项 handle 解析为本地计划。
 *
 * 解析顺序：
 * 1. 精确命中 `{plan}-{interval}` 映射表；
 * 2. handle 只写了计划名（如 `starter`）时，用订阅的 billingPeriod 补齐周期；
 * 3. 无法识别返回 null（调用方必须保持本地现状，不得擅自降级为 Free）。
 *
 * @param handle        订阅项 handle
 * @param billingPeriod 订阅整体计费周期（用于补齐周期）
 */
export function resolvePlanFromHandle(
  handle: string,
  billingPeriod: AppPricingInterval,
): ManagedPlanTarget | null {
  const normalized = normalizePlanHandle(handle);

  const exact = PLAN_HANDLE_MAP[normalized];
  if (exact) {
    return exact;
  }

  const planKey = PLAN_NAME_TO_KEY[normalized];
  if (planKey) {
    if (planKey === 'FREE') {
      return { planKey, interval: 'NONE' };
    }
    return { planKey, interval: mapInterval(billingPeriod) };
  }

  return null;
}

/**
 * 从整个订阅合约解析当前计划。
 *
 * 取第一个可识别的订阅项：托管定价下每个方案对应一个周期费订阅项，
 * 用量计费项（TieredPrice）不作为计划识别依据。
 *
 * @returns 解析成功返回计划与命中的 handle；无法识别返回 null
 */
export function resolvePlanFromSubscription(
  subscription: PartnerActiveSubscription,
): (ManagedPlanTarget & { handle: string }) | null {
  for (const item of subscription.items) {
    const resolved = resolvePlanFromHandle(item.handle, subscription.billingPeriod);
    if (resolved) {
      return { ...resolved, handle: item.handle };
    }
  }

  return null;
}

/**
 * 判断订阅是否处于试用期。
 * 试用期内 currentBillingCycle 为 null 且 trialEndsAt 有值（官方文档明确行为）。
 */
export function isInTrial(subscription: PartnerActiveSubscription): boolean {
  return subscription.currentBillingCycle === null && subscription.trialEndsAt !== null;
}

// ----------------------------------------------------------------------------
// 订阅主键
// ----------------------------------------------------------------------------

/**
 * 生成稳定的本地订阅主键。
 *
 * 为什么不是 legacySubscriptionId：
 * - 该字段只对「从 Billing API 迁移过来的订阅」返回，原生托管定价订阅为 null；
 * - Shopify 明确说明该字段长期可能移除，不能作为长期标识。
 *
 * 为什么不用 Shopify 的订阅 ID：
 * - Partner API 的 activeSubscription 对象本身不暴露独立 id 字段；
 * - 同一店铺 + 同一应用的托管定价合约天然唯一，且跨续期/换档保持稳定，
 *   因此用 `managed:{shopGid}:{appGid}` 作为确定性主键是唯一可靠选择。
 *
 * 副作用（有意为之）：同一店铺换档（月付→年付）时主键不变，
 * 本地走「更新同一条订阅记录」而不是「作废旧记录 + 新建」，与托管定价的
 * 「合约持续、条款变更」语义一致。
 */
export function deriveManagedSubscriptionId(shopGid: string, appGid: string): string {
  return `managed:${shopGid}:${appGid}`;
}

// ----------------------------------------------------------------------------
// 托管方案选择页
// ----------------------------------------------------------------------------

/** 从 myshopify 域名取出 store handle（`acme.myshopify.com` → `acme`） */
export function getStoreHandle(shopDomain: string): string {
  const normalized = shopDomain.trim().toLowerCase();
  const suffix = '.myshopify.com';
  return normalized.endsWith(suffix) ? normalized.slice(0, -suffix.length) : normalized;
}

/**
 * 构造 Shopify 托管的方案选择页 URL。
 *
 * 形如：`https://admin.shopify.com/store/{store_handle}/charges/{app_handle}/pricing_plans`
 * 商家在该页面完成选择/变更/降级，订阅随即由 Shopify 创建，应用代码不再参与创建订阅。
 *
 * @param shopDomain 店铺域名（`acme.myshopify.com`）
 * @param appHandle  应用 handle（与 Partner Dashboard 中的应用 handle 一致）
 */
export function buildPricingPlansUrl(shopDomain: string, appHandle: string): string {
  const storeHandle = getStoreHandle(shopDomain);
  return `https://admin.shopify.com/store/${encodeURIComponent(storeHandle)}/charges/${encodeURIComponent(appHandle)}/pricing_plans`;
}
