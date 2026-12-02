/**
 * File: tests/unit/billing/plans.test.ts
 * Purpose: 计费计划配置常量（server/config/plans.ts）不变量校验。
 *          防止后续调整价格/配额时破坏配置间的数学一致性。
 */
import { describe, expect, it } from 'vitest';

import {
  ANNUAL_TOTAL_PRICE_CENTS,
  INSTALL_WELCOME,
  PAID_WELCOME_MAP,
  PLAN_CONFIGS,
  formatPriceCents,
} from '../../../server/config/plans';
import { FREE_MONTHLY_CREDITS } from '../../../server/modules/billing/plan-config';
import { PLAN_KEYS } from '../../../server/modules/billing/billing.types';

/** 付费计划列表（排除 FREE） */
const PAID_PLAN_KEYS = PLAN_KEYS.filter((key) => key !== 'FREE');

describe('计划配置不变量', () => {
  it('付费计划年付发放总量 = 12 × 月配额', () => {
    for (const planKey of PAID_PLAN_KEYS) {
      const config = PLAN_CONFIGS[planKey];
      expect(config.annualTotalCredits, `${planKey}.annualTotalCredits`).toBe(config.monthlyQuota * 12);
    }
  });

  it('年付总价 = 年付折算月价 × 12', () => {
    for (const planKey of PLAN_KEYS) {
      const config = PLAN_CONFIGS[planKey];
      expect(ANNUAL_TOTAL_PRICE_CENTS[planKey], `${planKey} 年付总价`).toBe(
        config.annualMonthlyPriceCents * 12,
      );
    }
  });

  it('付费计划年付折算月价应低于月付价格（年付优惠）', () => {
    for (const planKey of PAID_PLAN_KEYS) {
      const config = PLAN_CONFIGS[planKey];
      expect(
        config.annualMonthlyPriceCents < config.monthlyPriceCents,
        `${planKey} 年付月价应低于月付价格`,
      ).toBe(true);
    }
  });

  it('FREE 计划价格为零且关闭自动增量扫描', () => {
    const free = PLAN_CONFIGS.FREE;
    expect(free.monthlyPriceCents).toBe(0);
    expect(free.annualMonthlyPriceCents).toBe(0);
    expect(free.incrementalScanEnabled).toBe(false);
  });

  it('付费计划必须配置首次付费欢迎额度，FREE 不得配置', () => {
    expect(PLAN_CONFIGS.FREE.paidWelcome).toBeUndefined();
    for (const planKey of PAID_PLAN_KEYS) {
      expect(PLAN_CONFIGS[planKey].paidWelcome, `${planKey} 缺少 paidWelcome`).toBeDefined();
      // 计划内嵌配置须与全局 PAID_WELCOME_MAP 一致
      expect(PLAN_CONFIGS[planKey].paidWelcome).toBe(PAID_WELCOME_MAP[planKey]);
    }
  });

  it('安装欢迎额度配置完整', () => {
    expect(INSTALL_WELCOME.credits).toBeGreaterThan(0);
    expect(INSTALL_WELCOME.cycleKeyTag).toBe('WELCOME:INSTALL');
  });

  it('MAX 是唯一 private plan，不进入公开可购列表', () => {
    const privatePlans = PLAN_KEYS.filter((key) => !PLAN_CONFIGS[key].isPublic);
    expect(privatePlans).toEqual(['MAX']);
  });

  it('Free 月配额只有计划配置一处来源', () => {
    expect(FREE_MONTHLY_CREDITS).toBe(PLAN_CONFIGS.FREE.monthlyQuota);
  });
});

describe('formatPriceCents', () => {
  it('常规美分价格格式化为美元字符串', () => {
    expect(formatPriceCents(499)).toBe('$4.99');
    expect(formatPriceCents(2499)).toBe('$24.99');
  });

  it('零价格格式化为 $0.00', () => {
    expect(formatPriceCents(0)).toBe('$0.00');
  });

  it('不足一美元的价格保留两位小数', () => {
    expect(formatPriceCents(5)).toBe('$0.05');
  });
});
