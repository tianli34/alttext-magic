/**
 * File: scripts/e2e-billing-probe-subscription.ts
 * Purpose: 直查 Shopify 侧真实托管定价订阅（Partner API activeSubscription），
 *          打印计划、周期、订阅项、折扣、待生效变更与订阅主键推导结果。
 *
 * ### 为什么需要它
 * 本地 billing_subscription 只是同步结果；排查「商家选了方案但本地没变」时，
 * 必须以 Shopify 侧真值为准。托管定价下该真值只能从 Partner API 取。
 *
 * 用法：
 *   npx tsx scripts/e2e-billing-probe-subscription.ts [shopDomain]
 *   默认店铺：magic-ai-test-01.myshopify.com
 */

import 'dotenv/config';

import { getBillingAdapterType, getManagedPricingAdapter } from '../server/shopify/billing-adapter.js';
import { isPartnerApiConfigured, getPartnerApiConfig } from '../server/shopify/partner-api.server.js';
import { resolveShopGid } from '../server/shopify/shop-gid.server.js';
import {
  deriveManagedSubscriptionId,
  resolvePlanFromSubscription,
} from '../server/modules/billing/managed-pricing.js';

const DEFAULT_SHOP = 'magic-ai-test-01.myshopify.com';

async function main(): Promise<void> {
  const shopDomain = process.argv[2] ?? process.env.TARGET_SHOP ?? DEFAULT_SHOP;

  console.log('================ Shopify 侧托管定价真值 ================');
  console.log('shop           :', shopDomain);
  console.log('BILLING_ADAPTER:', process.env.BILLING_ADAPTER ?? '(未设置)');
  console.log('adapterType    :', getBillingAdapterType());
  console.log('partnerApiReady:', isPartnerApiConfigured() ? 'YES' : 'NO');
  console.log('appGid         :', getPartnerApiConfig()?.appGid ?? '(未配置)');

  const shopGid = await resolveShopGid({ shopDomain });
  console.log('shopGid        :', shopGid);

  const adapter = getManagedPricingAdapter();
  const result = await adapter.getActiveSubscription({ shopDomain });

  if (!result.success) {
    console.error('\n查询失败:', result.errorCode, result.errorMessage);
    process.exit(1);
  }

  if (!result.subscription) {
    console.log('\n(无生效订阅 —— 商家当前没有通过托管定价或 Billing API 的合约)');
    console.log('========================================================');
    return;
  }

  const sub = result.subscription;
  console.log('\n---- activeSubscription ----');
  console.log('billingPeriod     :', sub.billingPeriod);
  console.log('cancelAtEndOfCycle:', sub.cancelAtEndOfCycle);
  console.log('trialEndsAt       :', sub.trialEndsAt ?? '-');
  console.log(
    'currentBillingCycle:',
    sub.currentBillingCycle
      ? `${sub.currentBillingCycle.startTime} → ${sub.currentBillingCycle.endTime}`
      : '(试用中)',
  );
  console.log('legacySubscriptionId:', sub.legacySubscriptionId ?? '(null，原生托管定价订阅)');
  console.log(
    'derivedId         :',
    deriveManagedSubscriptionId(result.shopGid, result.appGid),
  );

  console.log('\n---- items ----');
  for (const item of sub.items) {
    const price =
      item.price.__typename === 'FlatRatePrice'
        ? `${item.price.amount} ${item.price.currency}`
        : `${item.price.tiersMode} tiers=${item.price.tiers.length}`;
    console.log(
      `handle=${item.handle} | price=${price} | discount=${item.discount ? 'YES' : '-'} | usage=${item.usage ? 'YES' : '-'}`,
    );
  }

  if (sub.pendingUpdate) {
    console.log('\n---- pendingUpdate（下一周期生效）----');
    console.log('billingPeriod:', sub.pendingUpdate.billingPeriod);
    console.log('items        :', sub.pendingUpdate.items.map((item) => item.handle).join(', '));
  }

  const mapped = resolvePlanFromSubscription(sub);
  console.log('\n本地映射结果:', mapped ? `${mapped.planKey} / ${mapped.interval}` : '未识别（需补充 handle 映射表）');
  console.log('========================================================');
}

main().catch((err: unknown) => {
  console.error('探测失败:', err);
  process.exit(1);
});
