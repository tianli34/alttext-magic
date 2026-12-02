/**
 * File: scripts/e2e-billing-fake-flow.ts
 * Purpose: 本地 Fake 计费适配器端到端驱动脚本（托管定价语义）。
 *
 * ### 与旧版的区别
 * 托管定价下应用不再创建订阅：商家在 Shopify 方案页选择方案，
 * 应用只负责「查询状态 → 同步本地 → 发放额度」。
 * 因此本脚本不再产出 confirmation URL，而是直接设置 Fake 侧的订阅状态，
 * 再走与线上完全相同的同步与发放链路。
 *
 * ### 用法
 *   npx tsx scripts/e2e-billing-fake-flow.ts reset
 *   npx tsx scripts/e2e-billing-fake-flow.ts select STARTER MONTHLY
 *   npx tsx scripts/e2e-billing-fake-flow.ts select GROWTH ANNUAL
 *   npx tsx scripts/e2e-billing-fake-flow.ts cancel
 *
 * 说明：Fake 状态通过 BILLING_FAKE_STATE_FILE 与 dev server 共享，
 * 未设置时仅作用于本进程内存。
 */

import 'dotenv/config';

import prisma from '../server/db/prisma.server.js';
import { getFakeBillingAdapter } from '../server/shopify/billing-adapter.js';
import { syncSubscriptionFromShopify } from '../server/modules/billing/subscription.service.js';
import { applySubscriptionChangeFromSync } from '../server/modules/billing/apply-subscription-change.server.js';
import type { BillingInterval, PlanKey } from '../server/modules/billing/billing.types.js';

const DEFAULT_SHOP = 'magic-ai-test-01.myshopify.com';

/** 打印用法 */
function usage(): void {
  console.log(
    '用法: npx tsx scripts/e2e-billing-fake-flow.ts <reset|select|cancel> [plan] [interval]',
  );
}

/** 入口 */
async function main(): Promise<void> {
  const command = process.argv[2];
  const shopDomain = process.env.TARGET_SHOP ?? DEFAULT_SHOP;

  if (!command) {
    usage();
    process.exit(1);
  }

  const fake = getFakeBillingAdapter();

  if (!fake) {
    console.error('[e2e] 当前 BILLING_ADAPTER 不是 fake，本脚本仅用于本地联调');
    process.exit(1);
  }

  if (command === 'reset') {
    fake.resetHistory();
    console.log(
      '[e2e] Fake 状态已复位:',
      process.env.BILLING_FAKE_STATE_FILE ?? '(纯内存，无需复位)',
    );
    return;
  }

  const shop = await prisma.shop.findUnique({
    where: { shopDomain },
    select: { id: true, shopDomain: true, currentPlan: true },
  });

  if (!shop) {
    console.error('[e2e] 店铺不存在:', shopDomain);
    process.exit(1);
  }

  console.log('[e2e] 店铺:', shop.shopDomain, '| 当前计划:', shop.currentPlan);

  if (command === 'select') {
    const planKey = (process.argv[3] ?? '').toUpperCase() as PlanKey;
    const interval = (process.argv[4] ?? '').toUpperCase() as BillingInterval;

    if (!planKey || !interval) {
      console.error('[e2e] select 需要 plan 与 interval，例如: select STARTER MONTHLY');
      process.exit(1);
    }

    console.log('[e2e] 模拟商家在托管方案页选择:', planKey, interval);
    fake.setSubscription({ shopDomain: shop.shopDomain, planKey, interval });
  } else if (command === 'cancel') {
    console.log('[e2e] 模拟订阅结束（无生效合约）');
    fake.clearSubscription(shop.shopDomain);
  } else {
    usage();
    process.exit(1);
  }

  // 走与线上一致的链路：Partner/适配器查询 → 本地同步 → 额度发放
  const result = await syncSubscriptionFromShopify(shop.shopDomain);
  console.log('[e2e] 同步结果:', JSON.stringify(result));

  const applied = await applySubscriptionChangeFromSync(result);
  console.log('[e2e] 是否执行额度发放:', applied);
}

main()
  .catch((err: unknown) => {
    console.error('[e2e] 执行失败:', err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
