/**
 * File: tests/unit/billing/managed-pricing.test.ts
 * Purpose: 托管定价（Shopify App Pricing）映射规则单元测试。
 *
 * 覆盖：
 * - handle 归一化与计划识别（含大小写/下划线差异、未识别场景）
 * - 订阅主键派生（跨周期稳定，不依赖 legacySubscriptionId）
 * - 托管方案页 URL 构造
 * - Fake 适配器返回的订阅结构与真实 Partner API 结构一致
 */

import { describe, expect, it } from 'vitest';

import {
  buildPricingPlansUrl,
  deriveManagedSubscriptionId,
  getStoreHandle,
  isInTrial,
  normalizePlanHandle,
  resolvePlanFromHandle,
  resolvePlanFromSubscription,
} from '../../../server/modules/billing/managed-pricing';
import { FakeBillingAdapter } from '../../../server/shopify/billing-adapter.fake';
import type { PartnerActiveSubscription } from '../../../server/shopify/partner-api.types';

// ----------------------------------------------------------------------------
// 辅助
// ----------------------------------------------------------------------------

/** 构造一个托管定价订阅（默认单条固定费用项） */
function buildSubscription(
  overrides: Partial<PartnerActiveSubscription> = {},
): PartnerActiveSubscription {
  return {
    shop: { id: 'gid://shopify/Shop/123', myshopifyDomain: 'acme.myshopify.com' },
    billingPeriod: 'EVERY_30_DAYS',
    cancelAtEndOfCycle: false,
    trialEndsAt: null,
    currentBillingCycle: {
      startTime: '2026-12-01T00:00:00Z',
      endTime: '2026-12-31T00:00:00Z',
    },
    items: [
      {
        handle: 'starter-monthly',
        description: 'Starter plan',
        price: {
          __typename: 'FlatRatePrice',
          active: true,
          currency: 'USD',
          amount: '4.99',
        },
        discount: null,
        usage: null,
      },
    ],
    pendingUpdate: null,
    legacySubscriptionId: null,
    ...overrides,
  };
}

// ----------------------------------------------------------------------------
// handle 归一化 / 识别
// ----------------------------------------------------------------------------

describe('normalizePlanHandle', () => {
  it('把大小写、下划线、空格统一为连字符', () => {
    expect(normalizePlanHandle('Starter_Monthly')).toBe('starter-monthly');
    expect(normalizePlanHandle(' starter monthly ')).toBe('starter-monthly');
    expect(normalizePlanHandle('STARTER--ANNUAL')).toBe('starter-annual');
  });
});

describe('resolvePlanFromHandle', () => {
  it('精确命中 {plan}-{interval} 映射', () => {
    expect(resolvePlanFromHandle('growth_annual', 'ANNUAL')).toEqual({
      planKey: 'GROWTH',
      interval: 'ANNUAL',
    });
  });

  it('handle 只写计划名时用 billingPeriod 补齐周期', () => {
    expect(resolvePlanFromHandle('pro', 'ANNUAL')).toEqual({
      planKey: 'PRO',
      interval: 'ANNUAL',
    });
    expect(resolvePlanFromHandle('pro', 'EVERY_30_DAYS')).toEqual({
      planKey: 'PRO',
      interval: 'MONTHLY',
    });
  });

  it('free 计划固定映射为 NONE 周期', () => {
    expect(resolvePlanFromHandle('free', 'EVERY_30_DAYS')).toEqual({
      planKey: 'FREE',
      interval: 'NONE',
    });
  });

  it('MAX（private plan）同样能命中，存量商家不会退化为未识别', () => {
    expect(resolvePlanFromHandle('max-monthly', 'EVERY_30_DAYS')).toEqual({
      planKey: 'MAX',
      interval: 'MONTHLY',
    });
    expect(resolvePlanFromHandle('max-annual', 'ANNUAL')).toEqual({
      planKey: 'MAX',
      interval: 'ANNUAL',
    });
    // handle 只写计划名时按 billingPeriod 补齐
    expect(resolvePlanFromHandle('MAX', 'ANNUAL')).toEqual({
      planKey: 'MAX',
      interval: 'ANNUAL',
    });
  });

  it('每个可映射计划（含 MAX）都有 monthly/annual 两个 handle', () => {
    for (const plan of ['starter', 'growth', 'pro', 'max']) {
      expect(resolvePlanFromHandle(`${plan}-monthly`, 'EVERY_30_DAYS')).toEqual({
        planKey: plan.toUpperCase(),
        interval: 'MONTHLY',
      });
      expect(resolvePlanFromHandle(`${plan}-annual`, 'ANNUAL')).toEqual({
        planKey: plan.toUpperCase(),
        interval: 'ANNUAL',
      });
    }
  });

  it('未识别的 handle 返回 null（不得擅自降级）', () => {
    expect(resolvePlanFromHandle('enterprise-custom', 'ANNUAL')).toBeNull();
  });
});

describe('resolvePlanFromSubscription', () => {
  it('跳过无法识别的用量项，命中周期费项', () => {
    const subscription = buildSubscription({
      items: [
        {
          handle: 'alt-usage',
          description: 'Alt text usage',
          price: {
            __typename: 'TieredPrice',
            active: true,
            currency: 'USD',
            tiersMode: 'GRADUATED',
            tiers: [{ upTo: 100, amountPerUnit: '0.01', amount: '0' }],
          },
          discount: null,
          usage: { quantity: 20, cost: { amount: '0.20', currencyCode: 'USD' } },
        },
        {
          handle: 'starter-annual',
          description: 'Starter annual',
          price: {
            __typename: 'FlatRatePrice',
            active: true,
            currency: 'USD',
            amount: '41.88',
          },
          discount: null,
          usage: null,
        },
      ],
      billingPeriod: 'ANNUAL',
    });

    expect(resolvePlanFromSubscription(subscription)).toEqual({
      planKey: 'STARTER',
      interval: 'ANNUAL',
      handle: 'starter-annual',
    });
  });
});

describe('isInTrial', () => {
  it('试用期：currentBillingCycle 为 null 且 trialEndsAt 有值', () => {
    expect(
      isInTrial(
        buildSubscription({
          currentBillingCycle: null,
          trialEndsAt: '2026-12-15T00:00:00Z',
        }),
      ),
    ).toBe(true);
  });

  it('非试用期返回 false', () => {
    expect(isInTrial(buildSubscription())).toBe(false);
  });
});

// ----------------------------------------------------------------------------
// 订阅主键
// ----------------------------------------------------------------------------

describe('deriveManagedSubscriptionId', () => {
  it('同一店铺同一应用的主键稳定（续期/换档不变）', () => {
    const first = deriveManagedSubscriptionId('gid://shopify/Shop/1', 'gid://shopify/App/2');
    const second = deriveManagedSubscriptionId('gid://shopify/Shop/1', 'gid://shopify/App/2');

    expect(first).toBe(second);
    expect(first).toBe('managed:gid://shopify/Shop/1:gid://shopify/App/2');
  });

  it('不同店铺的主键不同', () => {
    expect(deriveManagedSubscriptionId('gid://shopify/Shop/1', 'gid://shopify/App/2')).not.toBe(
      deriveManagedSubscriptionId('gid://shopify/Shop/9', 'gid://shopify/App/2'),
    );
  });
});

// ----------------------------------------------------------------------------
// 托管方案页 URL
// ----------------------------------------------------------------------------

describe('buildPricingPlansUrl', () => {
  it('使用 store handle + app handle 构造定价页地址', () => {
    expect(buildPricingPlansUrl('acme.myshopify.com', 'alttext-magic')).toBe(
      'https://admin.shopify.com/store/acme/charges/alttext-magic/pricing_plans',
    );
  });

  it('非 myshopify 域名不追加后缀处理', () => {
    expect(getStoreHandle('shop.example.com')).toBe('shop.example.com');
  });
});

// ----------------------------------------------------------------------------
// Fake 适配器结构一致性
// ----------------------------------------------------------------------------

describe('FakeBillingAdapter', () => {
  it('未设置订阅时返回 success + null（而不是报错）', async () => {
    const fake = new FakeBillingAdapter();
    const result = await fake.getActiveSubscription({ shopDomain: 'no-sub.myshopify.com' });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.subscription).toBeNull();
    }
  });

  it('setSubscription 后返回可被映射的订阅结构', async () => {
    const fake = new FakeBillingAdapter();
    const shopDomain = 'fake-case.myshopify.com';

    fake.setSubscription({ shopDomain, planKey: 'GROWTH', interval: 'ANNUAL' });

    const result = await fake.getActiveSubscription({ shopDomain });
    expect(result.success).toBe(true);

    if (!result.success || !result.subscription) {
      throw new Error('fake 应返回订阅');
    }

    expect(result.subscription.billingPeriod).toBe('ANNUAL');
    expect(result.subscription.items[0]?.handle).toBe('growth-annual');
    expect(result.subscription.currentBillingCycle).not.toBeNull();

    expect(resolvePlanFromSubscription(result.subscription)).toEqual({
      planKey: 'GROWTH',
      interval: 'ANNUAL',
      handle: 'growth-annual',
    });
  });

  it('免费店铺的订阅映射为 FREE / NONE', async () => {
    const fake = new FakeBillingAdapter();
    const shopDomain = 'fake-free.myshopify.com';

    fake.setSubscription({ shopDomain, planKey: 'FREE', interval: 'MONTHLY' });
    const result = await fake.getActiveSubscription({ shopDomain });

    if (!result.success || !result.subscription) {
      throw new Error('fake 应返回订阅');
    }

    expect(resolvePlanFromSubscription(result.subscription)).toEqual({
      planKey: 'FREE',
      interval: 'NONE',
      handle: 'free',
    });
  });
});
