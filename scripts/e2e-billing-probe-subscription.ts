/**
 * File: scripts/e2e-billing-probe-subscription.ts
 * Purpose: 直查 Shopify 侧真实订阅与一次性购买，打印 `test` 标志，
 *          用于断言本次验证创建的是 test charge（不会真实扣款）。
 *
 *          为什么需要独立脚本：本地 BillingSubscription 表没有 test 列，
 *          subscription.service 的映射也不保留 test 字段，只能回查 Shopify。
 *
 * 用法：
 *   npx tsx scripts/e2e-billing-probe-subscription.ts [shopDomain]
 *   默认店铺：magic-ai-test-01.myshopify.com
 */
import 'dotenv/config';

import { getBillingAdapter, getBillingAdapterType } from '../server/shopify/billing-adapter.js';
import { getOfflineAccessTokenByDomain } from '../server/shopify/offline-admin.server.js';

const DEFAULT_SHOP = 'magic-ai-test-01.myshopify.com';

async function main(): Promise<void> {
  const shopDomain = process.argv[2] ?? process.env.TARGET_SHOP ?? DEFAULT_SHOP;

  console.log('================ Shopify 侧计费真值 ================');
  console.log('shop           :', shopDomain);
  console.log('BILLING_ADAPTER:', process.env.BILLING_ADAPTER ?? '(未设置)');
  console.log('adapterType    :', getBillingAdapterType());
  console.log('NODE_ENV       :', process.env.NODE_ENV ?? '(未设置)');

  const accessToken = await getOfflineAccessTokenByDomain(shopDomain);
  console.log('accessToken    :', `${accessToken.slice(0, 6)}...(${accessToken.length})`);

  const adapter = getBillingAdapter();

  const subs = await adapter.getCurrentAppSubscriptions({ shop: shopDomain, accessToken });
  console.log('\n---- activeSubscriptions ----');
  if (!subs.success) {
    console.log('查询失败:', subs.errorMessage);
  } else if (subs.subscriptions.length === 0) {
    console.log('(无活跃订阅)');
  } else {
    for (const s of subs.subscriptions) {
      console.log(
        `id=${s.id}\n  name=${s.name} status=${s.status} test=${s.test}` +
          ` interval=${s.interval ?? '-'} amount=${s.amount ?? '-'} ${s.currencyCode ?? ''}`,
      );
    }
    const allTest = subs.subscriptions.every((s) => s.test === true);
    console.log(`\n>>> 全部为 test charge: ${allTest ? 'YES' : 'NO'}`);
  }

  // 一次性购买：适配器只提供按 ID 查询，故以可选参数传入购买 GID
  const purchaseId = process.argv[3];
  if (purchaseId) {
    const purchase = await adapter.getOneTimePurchase({ shop: shopDomain, accessToken, purchaseId });
    console.log('\n---- oneTimePurchase ----');
    if (!purchase.success) {
      console.log('查询失败:', purchase.errorMessage);
    } else if (!purchase.purchase) {
      console.log('未查询到该购买:', purchaseId);
    } else {
      const p = purchase.purchase;
      console.log(`id=${p.id} name=${p.name} status=${p.status} test=${p.test}`);
      console.log(`>>> 该一次性购买为 test charge: ${p.test === true ? 'YES' : 'NO'}`);
    }
  }

  console.log('====================================================');
}

main().catch((err: unknown) => {
  console.error('探测失败:', err);
  process.exit(1);
});
