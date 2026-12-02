/**
 * File: server/shopify/partner-api.types.ts
 * Purpose: Shopify Partner API 中「Shopify App Pricing（托管定价）」相关类型定义。
 *
 * 说明：
 * - 托管定价下订阅由 Shopify 创建与续期，应用不再调用 appSubscriptionCreate。
 * - 订阅状态唯一权威来源是 Partner API 的 activeSubscription 查询。
 */

// ============================================================================
// 版本
// ============================================================================

/**
 * Partner API 版本。
 * 必须与 Admin API 版本保持一致，避免同一份代码出现版本漂移。
 * 参考：https://shopify.dev/docs/api/partner/{version}/active-subscription
 */
export const PARTNER_API_VERSION = '2026-07';

// ============================================================================
// 定价（Price 接口的两个具体成员）
// ============================================================================

/** 固定周期费用 */
export interface FlatRatePrice {
  __typename: 'FlatRatePrice';
  /** 该价格项是否生效（例如尚未开始的待生效项为 false） */
  active: boolean;
  /** 币种代码，如 USD */
  currency: string;
  /** 金额（十进制字符串，如 "4.99"） */
  amount: string;
}

/** 阶梯定价的单个阶梯 */
export interface TieredPriceTier {
  /** 本阶梯的用量上限；null 表示最后一档（无上限） */
  upTo: number | null;
  /** 本阶梯的单位价格（十进制字符串） */
  amountPerUnit: string;
  /** 本阶梯的固定金额（十进制字符串） */
  amount: string;
}

/** 用量/阶梯定价 */
export interface TieredPrice {
  __typename: 'TieredPrice';
  active: boolean;
  currency: string;
  /** 阶梯模式：VOLUME（按总量落入单档）/ GRADUATED（逐档累加） */
  tiersMode: 'VOLUME' | 'GRADUATED';
  tiers: TieredPriceTier[];
}

/** 订阅项价格（联合类型，按 __typename 区分） */
export type ManagedItemPrice = FlatRatePrice | TieredPrice;

// ============================================================================
// 订阅项
// ============================================================================

/** 订阅项折扣 */
export interface SubscriptionItemDiscount {
  /** 固定减免金额（十进制字符串） */
  amount: string | null;
  /** 折扣百分比（0-100） */
  percentage: number | null;
  /** 剩余折扣周期数 */
  remainingDiscountCycles: number | null;
}

/** 订阅项在本计费周期内的用量（仅用量定价项有值） */
export interface SubscriptionItemUsage {
  /** 本周期已上报的用量 */
  quantity: number | null;
  /** 本周期按用量计算出的费用 */
  cost: { amount: string; currencyCode: string } | null;
}

/** 订阅项：托管定价下的一个计费组成（周期费 / 用量费） */
export interface SubscriptionItem {
  /** 计划配置中的 handle，是识别「商家选了哪个方案」的权威标识 */
  handle: string;
  /** 展示描述 */
  description: string | null;
  /** 价格 */
  price: ManagedItemPrice;
  /** 折扣（无折扣为 null） */
  discount: SubscriptionItemDiscount | null;
  /** 用量信息（非用量定价项为 null） */
  usage: SubscriptionItemUsage | null;
}

// ============================================================================
// 待生效变更
// ============================================================================

/** 将在下一计费周期生效的变更（例如已预约的降级） */
export interface PendingSubscriptionUpdate {
  /** 下一周期的计费周期类型 */
  billingPeriod: AppPricingInterval;
  /** 下一周期生效的订阅项 */
  items: Array<{ handle: string }>;
}

// ============================================================================
// activeSubscription 响应
// ============================================================================

/** 计费周期类型（Partner API 的 AppPricingInterval） */
export type AppPricingInterval = 'EVERY_30_DAYS' | 'ANNUAL';

/** Partner API activeSubscription 返回的订阅合约 */
export interface PartnerActiveSubscription {
  /** 订阅所属店铺 */
  shop: { id: string; myshopifyDomain: string };
  /** 计费周期 */
  billingPeriod: AppPricingInterval;
  /** 是否将在本周期末取消 */
  cancelAtEndOfCycle: boolean;
  /** 试用结束时间；非试用期为 null */
  trialEndsAt: string | null;
  /**
   * 当前计费周期。
   * 试用期内为 null（此时 trialEndsAt 有值），试用结束后才填充。
   */
  currentBillingCycle: { startTime: string; endTime: string } | null;
  /** 订阅项（至少一项） */
  items: SubscriptionItem[];
  /** 待生效变更；无预约变更为 null */
  pendingUpdate: PendingSubscriptionUpdate | null;
  /**
   * 迁移自 Billing API 的订阅才会返回的 Admin API AppSubscription GID。
   * 原生在托管定价中创建的订阅为 null，且该字段长期可能移除，不得作为主键。
   */
  legacySubscriptionId: string | null;
}

/** activeSubscription 查询结果：无订阅时为 null（而非错误） */
export type PartnerActiveSubscriptionResult =
  | { ok: true; subscription: PartnerActiveSubscription | null }
  | { ok: false; code: PartnerApiErrorCode; message: string };

// ============================================================================
// 错误分类
// ============================================================================

/**
 * Partner API 调用失败分类。
 * 供上层区分「未配置 / 鉴权失败 / 限流 / 业务错误」，决定重试策略与告警级别。
 */
export type PartnerApiErrorCode =
  /** 缺少 Partner ID / Token / App GID 配置 */
  | 'NOT_CONFIGURED'
  /** 401：token 无效或已被撤销 */
  | 'UNAUTHORIZED'
  /** 429：超过 4 请求/秒限制 */
  | 'RATE_LIMITED'
  /** GraphQL 返回 errors（如非 public app、功能未开通） */
  | 'GRAPHQL_ERROR'
  /** 网络异常 / 超时 */
  | 'NETWORK'
  /** 其他非 2xx 响应 */
  | 'HTTP';
