/**
 * 预览页自检：确认控件渲染正常、缩放正确、场景跳转可用、无 JS 报错。
 */
import { chromium } from 'playwright';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const url = 'http://127.0.0.1:4180/docs/screencast/render/index.html?preview=1';

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });

const errors = [];
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });

await page.goto(url, { waitUntil: 'load' });
await page.waitForFunction('window.READY === true', null, { timeout: 20000 });
await page.waitForTimeout(400);

const info = await page.evaluate(() => {
  const vp = document.getElementById('viewport');
  const bar = document.getElementById('pv-bar');
  const cs = getComputedStyle(vp);
  return {
    duration: window.DEMO.duration,
    scenes: window.DEMO.scenes.length,
    barHeight: bar ? bar.offsetHeight : null,
    sceneButtons: bar ? bar.querySelectorAll('#pv-scenes button').length : 0,
    transform: cs.transform,
    timeText: document.getElementById('pv-time')?.textContent,
  };
});
console.log('页面状态', JSON.stringify(info, null, 2));

await page.screenshot({ path: path.join(here, 'preview-00.png') });

await page.evaluate(() => {
  const b = document.querySelectorAll('#pv-scenes button')[8];
  b.click();
});
await page.waitForTimeout(500);
const afterJump = await page.evaluate(() => ({
  time: document.getElementById('pv-time').textContent,
  activeScene: document.querySelector('.scene.on')?.dataset.scene,
  activeBtn: document.querySelector('#pv-scenes button.on')?.textContent,
}));
console.log('跳转后', JSON.stringify(afterJump));
await page.screenshot({ path: path.join(here, 'preview-09.png') });

if (errors.length) {
  console.log('⚠ 报错：\n' + errors.join('\n'));
} else {
  console.log('✓ 无 JS 报错');
}

await browser.close();
