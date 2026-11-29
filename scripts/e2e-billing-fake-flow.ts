/**
 * File: scripts/e2e-billing-fake-flow.ts
 * Purpose: 本地 Fake Billing Adapter 端到端驱动脚本。
 *          在独立进程中复用与 dev server 相同的 Fake Adapter 状态文件
 *          （BILLING_FAKE_STATE_FILE），按顺序驱动各条计费路径，
 *          打印"Fake confirmation URL"，由调用方（本脚本或 shell）访问该 URL
 *          完成与浏览器顶层跳转等价的确认回流。
 *
 * ### 覆盖路径
 * - init-paid      : 发起付费计划变更（等价 Billing 页点击计划卡）
 * - downgrade-free : 发起 Free 降级（等价点击 Free 卡）
 * - purchase-pack  : 发起超额包购买（等价点击超额包卡）
 * - reset          : 清空 Fake 状态文件（联调前复位）
 *
 * 用法：
 *   npx tsx scripts/e2e-billing-fake-flow.ts reset
 *   npx tsx scripts/e2e-billing-fake-flow.ts init-paid STARTER MONTHLY
 *   npx tsx scripts/e2e-billing-fake-flow.ts init-paid GROWTH ANNUAL
 *   npx tsx scripts/e2e-billing-fake-flow.ts downgrade-free
 *   npx tsx scripts/e2e-billing-fake-flow.ts purchase-pack
 */

import 'dotenv/config';

import prisma from '../server/db/prisma.server.js';
import { getBillingAdapter } from '../server/shopify/billing-adapter.js';
import { changePlanToPaid, changePlanToFree } from '../server/modules/billing/plan-change.service.js';
import { initiateOveragePackPurchase } from '../server/modules/billing/overage-pack.service.js';
import { applySubscriptionChange } from '../server/modules/billing/apply-subscription-change.server.js';
import { getPlanConfig } from '../server/modules/billing/plan-config.js';
import type { BillingInterval, PlanKey } from '../server/modules/billing/billing.types.js';

const DEFAULT_SHOP = 'magic-ai-test-01.myshopify.com';
const APP_URL = process.env.SHOPIFY_APP_URL ?? 'http://localhost:3000';

/**
 * 构造 Shopify 嵌入式应用要求的 host 查询参数。
 *
 * host 取值规范为 base64("{shopDomain}/admin")，App Bridge 与 Admin 据此确定
 * 重定向落点。必须按当前目标店铺实时生成：硬编码其它店铺的 host 会让回调后的
 * 重定向落到错误的 admin 域。
 */
function buildHostParam(shopDomain: string): string {
  return Buffer.from(`${shopDomain}/admin`, 'utf8').toString('base64');
}

/** 打印用法 */
function usage(): void {
  console.log(
    '用法: npx tsx scripts/e2e-billing-fake-flow.ts <reset|init-paid|downgrade-free|purchase-pack> [plan] [interval]',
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

  const adapter = getBillingAdapter();

  if (command === 'reset') {
    // 仅 Fake 适配器具备 resetHistory；此处通过类型收窄调用
    const fake = adapter as unknown as { resetHistory?: () => void };
    fake.resetHistory?.();
    console.log('[e2e] Fake 状态已复位:', process.env.BILLING_FAKE_STATE_FILE ?? '(纯内存，无需复位)');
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

  if (command === 'init-paid') {
    const planKey = (process.argv[3] ?? '').toUpperCase() as PlanKey;
    const interval = (process.argv[4] ?? '').toUpperCase() as BillingInterval;

    if (!planKey || !interval) {
      console.error('[e2e] init-paid 需要 plan 与 interval，例如: init-paid STARTER MONTHLY');
      process.exit(1);
    }

    // changePlanToPaid 仅接受付费计划，FREE 走 downgrade-free
    if (planKey === 'FREE') {
      console.error('[e2e] init-paid 不接受 FREE，请使用 downgrade-free');
      process.exit(1);
    }

    const returnUrl = new URL(`${APP_URL}/api/billing/callback`);
    returnUrl.searchParams.set('shop', shop.shopDomain);
    returnUrl.searchParams.set('host', buildHostParam(shop.shopDomain));

    console.log('[e2e] 等价于 Billing 页点击计划卡:', planKey, interval);

    const result = await changePlanToPaid(
      {
        shopId: shop.id,
        shopDomain: shop.shopDomain,
        planKey,
        interval,
        returnUrl: returnUrl.toString(),
      },
      adapter,
    );

    console.log('CONFIRM_URL=' + result.confirmationUrl);
    return;
  }

  if (command === 'downgrade-free') {
    console.log('[e2e] 等价于 Billing 页点击 Free 卡');

    const result = await changePlanToFree(
      { shopId: shop.id, shopDomain: shop.shopDomain },
      adapter,
      prisma,
    );

    console.log('[e2e] 降级本地订阅已创建:', result.subscriptionId, '| 取消 Shopify 订阅:', result.cancelledSubscription);

    // 与 api.billing.change-plan 一致：降级后补发当月 Free 月配额
    const applied = await applySubscriptionChange({
      shopId: shop.id,
      subscriptionId: result.subscriptionId,
      planKey: 'FREE',
      interval: 'NONE',
    });

    console.log('[e2e] Free 月配额补发:', JSON.stringify(applied));
    return;
  }

  if (command === 'purchase-pack') {
    const currentPlan = shop.currentPlan as PlanKey;
    const planConfig = getPlanConfig(currentPlan);
    const pack = planConfig.overagePacks[0];

    if (!pack) {
      console.error('[e2e] 当前计划无超额包配置:', currentPlan);
      process.exit(1);
    }

    const returnUrl = new URL(`${APP_URL}/api/billing/purchase-callback`);
    returnUrl.searchParams.set('shop', shop.shopDomain);
    returnUrl.searchParams.set('host', buildHostParam(shop.shopDomain));

    console.log('[e2e] 等价于 Billing 页点击超额包卡:', pack.packCode);

    const result = await initiateOveragePackPurchase(
      {
        shopId: shop.id,
        shopDomain: shop.shopDomain,
        currentPlan,
        packCode: pack.packCode,
        returnUrl: returnUrl.toString(),
      },
      adapter,
      prisma,
    );

    console.log('CONFIRM_URL=' + result.confirmationUrl);
    return;
  }

  usage();
  process.exit(1);
}

main()
  .catch((err: unknown) => {
    console.error('[e2e] 执行失败:', err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
