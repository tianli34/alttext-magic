/**
 * File: server/config/plans.ts
 * Purpose: 五档计费计划的完整配置常量、欢迎额度配置。
 *          数据来源：docs/Specs/4.9 计费与配额.md §4.9.1
 */

import type {
  InstallWelcomeConfig,
  PaidWelcomeConfig,
  PlanConfig,
  PlanKey,
} from '../modules/billing/billing.types';

// ============================================================================
// 欢迎额度
// ============================================================================

/** 安装欢迎额度配置（所有店铺通用） */
export const INSTALL_WELCOME: InstallWelcomeConfig = {
  credits: 50,
  cycleKeyTag: 'WELCOME:INSTALL',
} as const;

/** 首次付费欢迎额度（按计划分级，仅一次） */
export const PAID_WELCOME_MAP: Readonly<Record<Exclude<PlanKey, 'FREE'>, PaidWelcomeConfig>> = {
  STARTER: { credits: 200 },
  GROWTH: { credits: 500 },
  PRO: { credits: 1000 },
  MAX: { credits: 3000 },
} as const;

// ============================================================================
// 五档计划配置
// ============================================================================

/** 完整计划配置映射表 */
export const PLAN_CONFIGS: Readonly<Record<PlanKey, PlanConfig>> = {
  FREE: {
    planKey: 'FREE',
    displayName: 'Free',
    monthlyPriceCents: 0,
    annualMonthlyPriceCents: 0,
    monthlyQuota: 25,
    annualTotalCredits: 0,
    incrementalScanEnabled: false,
    isPublic: true,
  },

  STARTER: {
    planKey: 'STARTER',
    displayName: 'Starter',
    monthlyPriceCents: 499,
    annualMonthlyPriceCents: 349,
    monthlyQuota: 150,
    annualTotalCredits: 150 * 12, // 1800
    incrementalScanEnabled: true,
    isPublic: true,
    paidWelcome: PAID_WELCOME_MAP.STARTER,
  },

  GROWTH: {
    planKey: 'GROWTH',
    displayName: 'Growth',
    monthlyPriceCents: 999,
    annualMonthlyPriceCents: 699,
    monthlyQuota: 350,
    annualTotalCredits: 350 * 12, // 4200
    incrementalScanEnabled: true,
    isPublic: true,
    paidWelcome: PAID_WELCOME_MAP.GROWTH,
  },

  PRO: {
    planKey: 'PRO',
    displayName: 'Pro',
    monthlyPriceCents: 1499,
    annualMonthlyPriceCents: 1049,
    monthlyQuota: 800,
    annualTotalCredits: 800 * 12, // 9600
    incrementalScanEnabled: true,
    isPublic: true,
    paidWelcome: PAID_WELCOME_MAP.PRO,
  },

  MAX: {
    planKey: 'MAX',
    displayName: 'Max',
    monthlyPriceCents: 2499,
    annualMonthlyPriceCents: 1749,
    monthlyQuota: 2000,
    annualTotalCredits: 2000 * 12, // 24000
    incrementalScanEnabled: true,
    // MAX 为 private plan：Shopify 托管方案页不展示，仅存量商家可见
    isPublic: false,
    paidWelcome: PAID_WELCOME_MAP.MAX,
  },
} as const;

// ============================================================================
// 便捷导出：年付总价（美分）
// ============================================================================

/** 各计划年付总价（美分）= annualMonthlyPriceCents × 12 */
export const ANNUAL_TOTAL_PRICE_CENTS: Readonly<Record<PlanKey, number>> = {
  FREE: 0,
  STARTER: 349 * 12,   // 4188
  GROWTH: 699 * 12,    // 8388
  PRO: 1049 * 12,      // 12588
  MAX: 1749 * 12,      // 20988
} as const;

// ============================================================================
// 便捷导出：月付价格显示
// ============================================================================

/** 格式化美分价格为显示字符串，如 "$4.99" */
export function formatPriceCents(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}
