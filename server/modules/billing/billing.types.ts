/**
 * File: server/modules/billing/billing.types.ts
 * Purpose: 计费系统核心类型定义，与 Prisma 枚举 BillingPlanCode / BillingInterval / CreditBucketType 保持对齐
 */

// ---------------------------------------------------------------------------
// 计划标识 — 与 Prisma BillingPlanCode 枚举对齐
// ---------------------------------------------------------------------------

/** 五档计划唯一标识 */
export type PlanKey = 'FREE' | 'STARTER' | 'GROWTH' | 'PRO' | 'MAX';

/** 所有 PlanKey 的只读列表，用于运行时校验 */
export const PLAN_KEYS: readonly PlanKey[] = ['FREE', 'STARTER', 'GROWTH', 'PRO', 'MAX'] as const;

// ---------------------------------------------------------------------------
// 计费周期 — 与 Prisma BillingInterval 枚举对齐（不含 NONE）
// ---------------------------------------------------------------------------

/** 付费计划的计费周期 */
export type BillingInterval = 'MONTHLY' | 'ANNUAL';

/** 所有 BillingInterval 的只读列表 */
export const BILLING_INTERVALS: readonly BillingInterval[] = ['MONTHLY', 'ANNUAL'] as const;

// ---------------------------------------------------------------------------
// 额度桶类型 — 与 Prisma CreditBucketType 枚举对齐
// ---------------------------------------------------------------------------

export type CreditBucketType =
  | 'FREE_MONTHLY_INCLUDED'
  | 'MONTHLY_INCLUDED'
  | 'ANNUAL_INCLUDED'
  | 'WELCOME'
  /** 历史遗留：超额包已下线，代码不再产生该类型的桶，仅为与 Prisma 枚举对齐而保留 */
  | 'OVERAGE_PACK';

// ---------------------------------------------------------------------------
// 欢迎额度配置
// ---------------------------------------------------------------------------

/** 安装欢迎额度 */
export interface InstallWelcomeConfig {
  /** 安装赠送额度数量 */
  credits: number;
  /** cycle_key 后缀标识 */
  cycleKeyTag: string;
}

/** 首次付费欢迎额度（按计划分级，cycleKey 全局固定 `WELCOME:FIRST_PAID`） */
export interface PaidWelcomeConfig {
  /** 赠送额度数量 */
  credits: number;
}

// ---------------------------------------------------------------------------
// 计划配置主体
// ---------------------------------------------------------------------------

/** 单个计划的完整配置 */
export interface PlanConfig {
  /** 计划标识 */
  planKey: PlanKey;

  /** 显示名称 */
  displayName: string;

  /** 月付价格（美分），FREE 为 0 */
  monthlyPriceCents: number;

  /** 年付折算月价（美分），FREE 为 0 */
  annualMonthlyPriceCents: number;

  /** 月配额额度数 */
  monthlyQuota: number;

  /** 年付一次性发放总量 = 12 × monthlyQuota */
  annualTotalCredits: number;

  /** 是否启用自动增量扫描 */
  incrementalScanEnabled: boolean;

  /**
   * 是否为公开可购计划（是否出现在 Shopify 托管方案页）。
   *
   * MAX 为 private plan：Shopify 后台未公开，方案页不展示，商家无法自行购买；
   * 应用内计划列表必须据此隐藏，否则点击会跳到方案页却找不到对应档位。
   */
  isPublic: boolean;

  /** 首次付费欢迎额度（仅付费计划） */
  paidWelcome?: PaidWelcomeConfig;
}
