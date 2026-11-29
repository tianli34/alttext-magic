/**
 * File: scripts/e2e-billing-approve.ts
 * Purpose: 用 Playwright 打开 Shopify 订阅/一次性购买确认页并点击批准。
 *
 *          为什么是脚本而不是 Playwright spec：确认页的 DOM 由 Shopify 控制，
 *          按钮文案可能变化，需要「先探测（打印标题/按钮文案/截图）再点击」，
 *          脚本形态便于逐步诊断与人工接管。
 *
 *          登录态复用 tests/e2e/.auth/admin.json（Firefox cookie 收割产物）。
 *          若会话过期，脚本会明确报错并提示先跑 scripts/harvest-auth.ts。
 *
 * 用法：
 *   npx tsx scripts/e2e-billing-approve.ts <confirmationUrl> [label]
 *   成功判据：最终 URL 落到 /api/billing/callback 或 /app/billing?sync=...
 */
import 'dotenv/config';

import { existsSync, mkdirSync } from 'node:fs';
import { chromium } from '@playwright/test';

const AUTH_STATE = 'tests/e2e/.auth/admin.json';
const SHOT_DIR = 'logs/e2e-shots';

/** 候选批准按钮文案（Shopify 确认页文案会随语言/版本变化） */
const APPROVE_PATTERNS = [
  /approve\s+subscription/i,
  /start\s+subscription/i,
  /approve\s+charge/i,
  /approve/i,
  /confirm/i,
  /subscribe/i,
  /accept/i,
  /批准/,
  /确认/,
  /开始订阅/,
];

async function main(): Promise<void> {
  const url = process.argv[2];
  const label = process.argv[3] ?? 'charge';

  if (!url) {
    console.error('用法: npx tsx scripts/e2e-billing-approve.ts <confirmationUrl> [label]');
    process.exit(1);
  }

  if (!existsSync(AUTH_STATE)) {
    console.error(`缺少登录态 ${AUTH_STATE}，请先运行: npx tsx scripts/harvest-auth.ts`);
    process.exit(1);
  }

  mkdirSync(SHOT_DIR, { recursive: true });

  const browser = await chromium.launch({
    channel: 'chrome',
    headless: false, // 真实 Chrome 有头模式：降低 Shopify 风控拦截概率
  });

  const context = await browser.newContext({
    storageState: AUTH_STATE,
    viewport: { width: 1600, height: 1000 },
  });
  const page = await context.newPage();

  try {
    console.log('[approve] 打开确认页:', url.slice(0, 120) + '...');
    // admin.shopify.com 有长连接，waitUntil:'load' 永不触发，必须用 domcontentloaded
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 });

    // admin.shopify.com 是客户端渲染 SPA：轮询等待按钮真正出现
    let candidates: Array<{ tag: string; text: string; value: string }> = [];
    for (let i = 0; i < 20; i += 1) {
      await page.waitForTimeout(2000);
      if (/login|signin|accounts\.shopify\.com/i.test(page.url())) break;
      candidates = await page.evaluate(() => {
        const nodes = Array.from(
          document.querySelectorAll('button, a[role="button"], input[type="submit"]'),
        );
        return nodes
          .map((n) => ({
            tag: n.tagName.toLowerCase(),
            text: (n.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 80),
            value: (n as HTMLInputElement).value ?? '',
          }))
          .filter((n) => n.text || n.value);
      });
      if (candidates.length > 0) break;
    }

    console.log('[approve] 当前 URL  :', page.url());
    console.log('[approve] 页面标题  :', await page.title());
    console.log('[approve] body 文本 :', (await page.innerText('body').catch(() => '')).slice(0, 400));

    if (/login|signin|accounts\.shopify\.com/i.test(page.url())) {
      console.error('[approve] ❌ 会话已失效，被重定向到登录页。请先运行: npx tsx scripts/harvest-auth.ts');
      process.exit(2);
    }

    console.log('[approve] 可点击元素:', JSON.stringify(candidates, null, 2));
    await page.screenshot({ path: `${SHOT_DIR}/${label}-before.png`, fullPage: true });

    // ── 点击批准 ──
    // Shopify admin 用 Polaris 自定义元素（shadow DOM），原生 button 选择器抓不到，
    // 必须先用「角色」选择器（Playwright 会穿透 shadow DOM），再退回文本/XPath。
    let clicked = false;
    const roleLocator = page.getByRole('button', { name: /批准|确认|开始订阅|approve|subscribe|confirm|accept/i });
    if ((await roleLocator.count()) > 0) {
      console.log('[approve] 命中 role=button:', await roleLocator.first().innerText().catch(() => '?'));
      await roleLocator.first().click({ timeout: 15_000 });
      clicked = true;
    }

    if (!clicked) {
      for (const pattern of APPROVE_PATTERNS) {
        const locator = page
          .locator('button, s-button, ui-button, a, [role="button"], input[type="submit"]')
          .filter({ hasText: pattern })
          .first();
        if ((await locator.count()) > 0) {
          console.log(`[approve] 命中元素（pattern=${pattern}）`);
          await locator.click({ timeout: 15_000 });
          clicked = true;
          break;
        }
      }
    }

    // 最后兜底：在页面内按文本精确定位并点击最近的可点击祖先
    if (!clicked) {
      clicked = await page.evaluate(() => {
        const targets = ['批准', '确认', 'Approve', 'Subscribe', 'Start subscription'];
        const all = Array.from(document.querySelectorAll('*')) as HTMLElement[];
        for (const el of all) {
          const text = (el.textContent ?? '').trim();
          if (!targets.includes(text)) continue;
          const clickable = el.closest('button, s-button, ui-button, a, [role="button"]') as HTMLElement | null;
          const node = clickable ?? el;
          node.click();
          return true;
        }
        return false;
      });
      if (clicked) console.log('[approve] 通过页面内文本定位兜底点击');
    }

    if (!clicked) {
      console.error('[approve] ❌ 未找到批准按钮，已截图，需人工确认页面文案');
      await page.screenshot({ path: `${SHOT_DIR}/${label}-no-button.png`, fullPage: true });
      process.exit(3);
    }

    // ── 等待回流到回调 / 计费页 ──
    console.log('[approve] 已点击，等待回流...');
    try {
      await page.waitForURL(/(\/api\/billing\/(purchase-)?callback|\/app\/billing)/, {
        timeout: 120_000,
      });
    } catch {
      console.warn('[approve] ⚠️ 超时未观察到目标 URL，当前 URL:', page.url());
    }

    const finalUrl = page.url();
    console.log('[approve] 最终 URL  :', finalUrl);
    await page.screenshot({ path: `${SHOT_DIR}/${label}-after.png`, fullPage: true });

    const ok = /\/api\/billing\/callback|\/app\/billing/.test(finalUrl);
    console.log(`[approve] 结果: ${ok ? '✅ 已回流到本应用' : '❌ 未回流'}`);
    process.exitCode = ok ? 0 : 4;
  } finally {
    await browser.close();
  }
}

main().catch((err: unknown) => {
  console.error('[approve] 执行失败:', err);
  process.exit(1);
});
