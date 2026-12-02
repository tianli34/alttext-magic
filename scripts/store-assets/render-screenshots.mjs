/**
 * AltText Magic — App Store 截图渲染器
 * ------------------------------------------------------------
 * 把 docs/store-assets/screenshots.html 的三个场景渲染成 Shopify App Store 要求的
 * 1600×900 PNG（desktop screenshots 至少 3 张）。
 *
 * 用法（PowerShell）：
 *   node scripts/store-assets/render-screenshots.mjs
 *   node scripts/store-assets/render-screenshots.mjs --only 2
 *   node scripts/store-assets/render-screenshots.mjs --scale 2
 *
 * 参数：
 *   --outdir  输出目录，默认 docs/store-assets
 *   --only    只渲染指定场景（1/2/3），默认全部
 *   --scale   设备像素比，默认 1（1 即真实 1600×900）
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');
const pagePath = path.join(root, 'docs', 'store-assets', 'screenshots.html');

const argv = process.argv.slice(2);
const arg = (name, dflt) => {
  const i = argv.indexOf('--' + name);
  return i === -1 ? dflt : argv[i + 1];
};
const OUTDIR = path.resolve(root, arg('outdir', 'docs/store-assets'));
const ONLY = arg('only', null);
const SCALE = Number(arg('scale', 1));
const W = 1600;
const H = 900;

/** 场景编号 → 输出文件名 */
const SCENES = [
  { n: 1, file: 'screenshot-1-scan-results.png' },
  { n: 2, file: 'screenshot-2-candidates.png' },
  { n: 3, file: 'screenshot-3-history.png' },
];

if (!fs.existsSync(pagePath)) {
  console.error(`[screenshots] 找不到版式源文件: ${pagePath}`);
  process.exit(1);
}

const targets = ONLY ? SCENES.filter((s) => String(s.n) === String(ONLY)) : SCENES;
if (!targets.length) {
  console.error(`[screenshots] --only 只接受 1/2/3，收到: ${ONLY}`);
  process.exit(1);
}

const browser = await chromium.launch({
  args: ['--force-device-scale-factor=1', '--hide-scrollbars', '--font-render-hinting=none'],
});
const ctx = await browser.newContext({
  viewport: { width: W, height: H },
  deviceScaleFactor: SCALE,
});

fs.mkdirSync(OUTDIR, { recursive: true });

let failed = 0;
for (const { n, file } of targets) {
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));

  const url = `${pathToFileURL(pagePath).href}?scene=${n}`;
  await page.goto(url, { waitUntil: 'load' });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(100);

  // 自检：内容不得溢出视口（溢出说明版式撑破了 1600×900）
  const overflow = await page.evaluate(() => ({
    w: document.documentElement.scrollWidth,
    h: document.documentElement.scrollHeight,
  }));
  if (overflow.w > W || overflow.h > H) {
    console.error(`[screenshots] 场景 ${n} 溢出: ${overflow.w}×${overflow.h} > ${W}×${H}`);
    failed += 1;
  }

  const out = path.join(OUTDIR, file);
  await page.screenshot({ path: out, clip: { x: 0, y: 0, width: W, height: H } });
  const kb = (fs.statSync(out).size / 1024).toFixed(0);
  console.log(`[screenshots] 场景 ${n} → ${path.relative(root, out)} (${W * SCALE}×${H * SCALE}, ${kb} KB)`);

  if (errors.length) {
    console.error(`[screenshots] 场景 ${n} 页面报错:`);
    for (const e of errors) console.error('  - ' + e);
    failed += 1;
  }
  await page.close();
}

await browser.close();
process.exit(failed ? 2 : 0);
