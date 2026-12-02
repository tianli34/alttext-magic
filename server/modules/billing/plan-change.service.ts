/**
 * File: server/modules/billing/plan-change.service.ts
 * Purpose: 计划变更入口 —— 把「升级 / 降级 / 换周期」统一收敛为跳转 Shopify 托管的方案选择页。
 *
 * ### 为什么不再有代码侧变更逻辑
 * 托管定价（Shopify App Pricing）下：
 * - 订阅由 Shopify 在托管方案页创建，没有 appSubscriptionCreate 的程序化等价物；
 * - 应用不能代替商家选择方案，也没有必要在本地先改计划状态；
 * - 商家的选择结果由 Shopify 落库，应用在回跳后用 Partner API 读取真实状态。
 *
 * 因此这里只负责生成托管方案页 URL。任何「本地先行变更」都会造成
 * 本地状态与 Shopify 真实合约不一致，必须在设计上排除。
 */

import { env } from '../../config/env.js';
import { createLogger } from '../../utils/logger.js';
import { buildPricingPlansUrl } from './managed-pricing.js';

// ----------------------------------------------------------------------------
// Logger
// ----------------------------------------------------------------------------

const log = createLogger({ module: 'plan-change-service' });

// ----------------------------------------------------------------------------
// 错误类型
// ----------------------------------------------------------------------------

/** 计划变更失败原因分类 */
export type PlanChangeErrorCode =
  /** 缺少应用 handle 等必要配置，无法构造托管方案页地址 */
  | 'CONFIG_MISSING';

/**
 * 计划变更业务错误。
 * 路由层据此返回可读错误，而不是笼统的 500。
 */
export class PlanChangeError extends Error {
  readonly code: PlanChangeErrorCode;
  readonly detail?: unknown;

  constructor(code: PlanChangeErrorCode, message: string, detail?: unknown) {
    super(message);
    this.name = 'PlanChangeError';
    this.code = code;
    this.detail = detail;
  }
}

// ----------------------------------------------------------------------------
// 托管方案页
// ----------------------------------------------------------------------------

/**
 * 构造当前店铺的托管方案选择页 URL。
 *
 * 商家在该页面完成选择/换档/降级，Shopify 随即创建或更新订阅合约，
 * 并在完成后带 `plan_handle`（及外部重定向时的 `shop`）跳回应用。
 *
 * @param shopDomain 店铺域名（`acme.myshopify.com`）
 */
export function buildPlanSelectionUrl(shopDomain: string): string {
  const appHandle = env.SHOPIFY_APP_HANDLE;

  if (!appHandle) {
    log.error({ shopDomain }, '缺少 SHOPIFY_APP_HANDLE，无法构造托管方案页地址');
    throw new PlanChangeError(
      'CONFIG_MISSING',
      '应用未配置 SHOPIFY_APP_HANDLE，暂时无法打开 Shopify 方案页，请联系应用方',
    );
  }

  const url = buildPricingPlansUrl(shopDomain, appHandle);

  log.info({ shopDomain, url }, '生成托管方案选择页地址');

  return url;
}
