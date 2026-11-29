/**
 * File: scripts/e2e-webhook-forge.ts
 * Purpose: 以 Shopify 官方 HMAC 签名方式向本机（经隧道）投递一条
 *          app_subscriptions/update webhook，用于验证「入站 → 鉴权 →
 *          幂等持久化 → 入列 → Worker 同步」链路。
 *
 *          ⚠️ 这是**降级验证手段**：它证明不了 Shopify 真的投递了 webhook，
 *          只能证明我们这条处理链路是通的。只有在阶段 4 真 webhook 收不到时才用。
 *
 * 用法：
 *   npx tsx scripts/e2e-webhook-forge.ts                       # 用新的 webhookId
 *   npx tsx scripts/e2e-webhook-forge.ts <固定的 webhookId>    # 复现同一条，验证幂等
 */
import 'dotenv/config';

import { createHmac, randomUUID } from 'node:crypto';

const APP_URL = process.env.SHOPIFY_APP_URL ?? '';
const SECRET = process.env.SHOPIFY_API_SECRET ?? '';
const SHOP = process.argv[2] ?? process.env.TARGET_SHOP ?? 'magic-ai-test-01.myshopify.com';
const WEBHOOK_ID = process.argv[3] ?? randomUUID();

const BODY = JSON.stringify({
  app_subscription: {
    admin_graphql_api_id: 'gid://shopify/AppSubscription/e2e-forge-1',
    name: 'E2E Forge Subscription',
    status: 'ACTIVE',
  },
});

async function main(): Promise<void> {
  if (!APP_URL || !SECRET) {
    console.error('缺少 SHOPIFY_APP_URL 或 SHOPIFY_API_SECRET');
    process.exit(1);
  }

  const hmac = createHmac('sha256', SECRET).update(BODY, 'utf8').digest('base64');
  const url = `${APP_URL}/webhooks/app/subscriptions_update`;

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Shopify-Topic': 'app_subscriptions/update',
      'X-Shopify-Shop-Domain': SHOP,
      'X-Shopify-Webhook-Id': WEBHOOK_ID,
      'X-Shopify-Api-Version': '2026-07',
      'X-Shopify-Hmac-Sha256': hmac,
    },
    body: BODY,
  });

  const text = await res.text();
  console.log('POST', url);
  console.log('webhookId  :', WEBHOOK_ID);
  console.log('HTTP       :', res.status);
  console.log('body       :', text.slice(0, 500) || '(空)');
}

main().catch((err: unknown) => {
  console.error('投递失败:', err);
  process.exit(1);
});
