/**
 * AltText Magic — App Store 头图渲染器
 * ------------------------------------------------------------
 * 把 docs/store-assets/feature-image.html 渲染成 Shopify App Store 要求的
 * 1600×900 PNG（feature media 的 image 模式）。
 *
 * 用法（PowerShell）：
 *   node scripts/store-assets/render-feature-image.mjs
 *   node scripts/store-assets/render-feature-image.mjs --out docs/store-assets/x.png --scale 2
 *
 * 参数：
 *   --out    输出 PNG 路径，默认 docs/store-assets/feature-image-1600x900.png
 *   --scale  设备像素比，默认 1（1 即真实 1600×900，商店要求的就是这个尺寸）
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');
const pagePath = path.join(root, 'docs', 'store-assets', 'feature-image.html');

const argv = process.argv.slice(2);
const arg = (name, dflt) => {
  const i = argv.indexOf('--' + name);
  return i === -1 ? dflt : argv[i + 1];
};
const OUT = path.resolve(root, arg('out', 'docs/store-assets/feature-image-1600x900.png'));
const SCALE = Number(arg('scale', 1));
const W = 1600;
const H = 900;

if (!fs.existsSync(pagePath)) {
  console.error(`[feature-image] 找不到版式源文件: ${pagePath}`);
  process.exit(1);
}

const browser = await chromium.launch({
  args: ['--force-device-scale-factor=1', '--hide-scrollbars', '--font-render-hinting=none'],
});
const ctx = await browser.newContext({
  viewport: { width: W, height: H },
  deviceScaleFactor: SCALE,
});
const page = await ctx.newPage();

const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));

await page.goto(pathToFileURL(pagePath).href, { waitUntil: 'load' });
// 等字体就绪，避免首帧用回退字体截图
await page.evaluate(() => document.fonts.ready);
await page.waitForTimeout(120);

fs.mkdirSync(path.dirname(OUT), { recursive: true });
await page.screenshot({ path: OUT, clip: { x: 0, y: 0, width: W, height: H } });
await browser.close();

if (errors.length) {
  console.error('[feature-image] 页面报错:');
  for (const e of errors) console.error('  - ' + e);
  process.exit(2);
}

const kb = (fs.statSync(OUT).size / 1024).toFixed(0);
console.log(`[feature-image] OK → ${path.relative(root, OUT)} (${W * SCALE}×${H * SCALE}, ${kb} KB)`);
