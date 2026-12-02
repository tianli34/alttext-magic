/**
 * File: server/shopify/billing-adapter.types.ts
 * Purpose: 托管定价（Shopify App Pricing）下的计费适配器接口定义。
 *
 * ### 与旧版 Billing API 适配器的区别
 * 托管定价下应用不能创建/取消订阅：
 * - 没有 appSubscriptionCreate 的程序化等价物；
 * - 取消由商家在 Shopify 后台或托管方案页完成（需要时也可由 Partner API 取消）。
 *
 * 因此适配器只剩一个职责：读取 Partner API 的 activeSubscription。
 */

import type { PartnerActiveSubscription } from './partner-api.types.js';

// ============================================================================
// 通用
// ============================================================================

/** Adapter 类型标识 */
export type BillingAdapterType = 'shopify' | 'fake';

// ============================================================================
// getActiveSubscription 参数与返回值
// ============================================================================

/** 查询当前托管定价订阅的参数 */
export interface GetActiveSubscriptionParams {
  /** 店铺域名，如 `example.myshopify.com` */
  shopDomain: string;
}

/** 查询成功：subscription 为 null 表示该店铺当前没有订阅 */
export interface GetActiveSubscriptionSuccess {
  success: true;
  /** Partner API 返回的订阅合约；无订阅为 null */
  subscription: PartnerActiveSubscription | null;
  /** 店铺 GID（本地订阅主键的组成部分） */
  shopGid: string;
  /** 应用 GID（本地订阅主键的组成部分） */
  appGid: string;
}

/** 查询失败：本地状态必须保持不变，不得据此降级为 Free */
export interface GetActiveSubscriptionFailure {
  success: false;
  errorMessage: string;
  /** 错误分类（NOT_CONFIGURED / UNAUTHORIZED / RATE_LIMITED / GRAPHQL_ERROR / NETWORK / HTTP） */
  errorCode: string;
}

export type GetActiveSubscriptionResult =
  | GetActiveSubscriptionSuccess
  | GetActiveSubscriptionFailure;

// ============================================================================
// Adapter 接口
// ============================================================================

/**
 * 托管定价计费适配器。
 * 真实实现调用 Partner API，Fake 实现返回可控状态用于本地联调与测试。
 */
export interface ManagedPricingAdapter {
  /** 查询当前生效的托管定价订阅 */
  getActiveSubscription(
    params: GetActiveSubscriptionParams,
  ): Promise<GetActiveSubscriptionResult>;
}
