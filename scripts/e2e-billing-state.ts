/**
 * File: scripts/e2e-billing-state.ts
 * Purpose: 打印指定店铺的计费状态快照（计划/订阅/额度桶/超额包购买）。
 *          供本地 Fake Billing Adapter 端到端验证时前后对比使用。
 *
 * 用法：
 *   npx tsx scripts/e2e-billing-state.ts [shopDomain]
 *   默认店铺：magic-ai-test-01.myshopify.com
 */

import 'dotenv/config';

import prisma from '../server/db/prisma.server.js';
import { getCreditBalance } from '../server/modules/billing/credit/credit-balance.server.js';
import { getBillingAdapterType } from '../server/shopify/billing-adapter.js';

const DEFAULT_SHOP = 'magic-ai-test-01.myshopify.com';

/** 入口 */
async function main(): Promise<void> {
  const shopDomain = process.argv[2] ?? DEFAULT_SHOP;

  console.log('================ 计费状态快照 ================');
  console.log('shop            :', shopDomain);
  console.log('BILLING_ADAPTER :', process.env.BILLING_ADAPTER ?? '(未设置)');
  console.log('adapterType     :', getBillingAdapterType());

  const shop = await prisma.shop.findUnique({
    where: { shopDomain },
    select: {
      id: true,
      currentPlan: true,
      incrementalScanEnabled: true,
      firstPaidBonusGrantedAt: true,
    },
  });

  if (!shop) {
    console.error('店铺不存在:', shopDomain);
    process.exit(1);
  }

  console.log('currentPlan     :', shop.currentPlan);
  console.log('incrementalScan :', shop.incrementalScanEnabled);
  console.log('firstPaidBonus  :', shop.firstPaidBonusGrantedAt ?? '(未发放)');

  const subscriptions = await prisma.billingSubscription.findMany({
    where: { shopId: shop.id },
    orderBy: { activatedAt: 'desc' },
    select: {
      id: true,
      planCode: true,
      billingInterval: true,
      status: true,
      externalSubscriptionId: true,
      incrementalScanEnabled: true,
      currentPeriodEnd: true,
    },
  });

  console.log('\n---- BillingSubscription ----');
  for (const sub of subscriptions) {
    console.log(
      `${sub.planCode.padEnd(8)} ${String(sub.billingInterval).padEnd(8)} ${sub.status.padEnd(9)}` +
        ` incremental=${sub.incrementalScanEnabled} external=${sub.externalSubscriptionId ?? '-'}` +
        ` periodEnd=${sub.currentPeriodEnd?.toISOString() ?? '-'}`,
    );
  }

  const buckets = await prisma.creditBucket.findMany({
    where: { shopId: shop.id },
    orderBy: { createdAt: 'asc' },
    select: {
      bucketType: true,
      cycleKey: true,
      grantedAmount: true,
      remainingAmount: true,
      status: true,
      expiresAt: true,
    },
  });

  console.log('\n---- CreditBucket ----');
  for (const b of buckets) {
    console.log(
      `${b.bucketType.padEnd(22)} ${String(b.cycleKey).slice(0, 46).padEnd(48)}` +
        ` granted=${String(b.grantedAmount).padStart(5)} remaining=${String(b.remainingAmount).padStart(5)}` +
        ` ${b.status.padEnd(10)} expires=${b.expiresAt?.toISOString() ?? '-'}`,
    );
  }

  const balance = await getCreditBalance(shop.id, prisma);
  console.log('\n---- 可用余额 ----');
  console.log('includedRemaining :', balance.includedRemaining, `(周期类型 ${balance.includedPeriodType})`);
  console.log('includedGranted   :', balance.includedGranted);
  console.log('welcomeRemaining  :', balance.welcomeRemaining);
  console.log('overageRemaining  :', balance.overagePackRemaining);
  console.log('totalRemaining    :', balance.totalRemaining);

  const purchases = await prisma.overagePackPurchase.findMany({
    where: { shopId: shop.id },
    orderBy: { createdAt: 'desc' },
    take: 5,
    select: { packCode: true, status: true, grantedAmount: true, externalPurchaseId: true, fulfilledAt: true },
  });

  console.log('\n---- OveragePackPurchase(近 5 条) ----');
  for (const p of purchases) {
    console.log(
      `${p.packCode.padEnd(18)} ${p.status.padEnd(10)} amount=${p.grantedAmount}` +
        ` fulfilled=${p.fulfilledAt?.toISOString() ?? '-'} external=${p.externalPurchaseId ?? '-'}`,
    );
  }

  const ledgerCount = await prisma.creditLedger.count({ where: { shopId: shop.id } });
  const billingLedgerCount = await prisma.billingLedger.count({ where: { shopId: shop.id } });
  console.log('\ncreditLedger 条数 :', ledgerCount);
  console.log('billingLedger 条数:', billingLedgerCount);
  console.log('=============================================');
}

main()
  .catch((err: unknown) => {
    console.error('查询计费状态失败:', err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
