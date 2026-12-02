/**
 * AltText Magic — Screencast 渲染器
 * ------------------------------------------------------------
 * 把 docs/screencast/render/index.html 的时间轴逐帧截取，用 ffmpeg 编码为成片。
 * 逐帧（而非实时录屏）的好处：时长精确、无掉帧、可无限重跑、可只渲染片段。
 *
 * 用法（PowerShell）：
 *   node scripts/screencast/render-video.mjs --out docs/screencast/out/demo.mp4
 *   node scripts/screencast/render-video.mjs --start 82 --end 122 --out clip.mp4
 *   node scripts/screencast/render-video.mjs --stills 0,20,60,150 --outdir docs/screencast/qa
 *
 * 参数：
 *   --fps      帧率，默认 15（界面类演示 15 足够，30 会让渲染时间翻倍）
 *   --start    起始秒，默认 0
 *   --end      结束秒，默认全片时长
 *   --crf      x264 质量，默认 18
 *   --preset   x264 preset，默认 medium
 *   --ffmpeg   ffmpeg 可执行文件路径（默认读环境变量 FFMPEG，再读临时目录）
 *   --stills   改为导出静帧：逗号分隔的时间点（秒）
 *   --scale    输出缩放，默认 1（1920×1080）
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');
const pagePath = path.join(root, 'docs', 'screencast', 'render', 'index.html');

/* ---------- 参数 ---------- */
const argv = process.argv.slice(2);
const arg = (name, dflt) => {
  const i = argv.indexOf('--' + name);
  return i === -1 ? dflt : argv[i + 1];
};
const FPS = Number(arg('fps', 15));
const CRF = String(arg('crf', 18));
const PRESET = arg('preset', 'medium');
const SCALE = Number(arg('scale', 1));
const STILLS = arg('stills', null);
const OUTDIR = arg('outdir', path.join(root, 'docs', 'screencast', 'qa'));
const STILL_W = 1920, STILL_H = 1080;

function findFfmpeg() {
  if (process.env.FFMPEG && fs.existsSync(process.env.FFMPEG)) return process.env.FFMPEG;
  const exe = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const bases = [
    path.join(os.tmpdir(), 'ffmpeg-bin'),
    path.join(process.env.LOCALAPPDATA || '', 'ms-playwright'),
  ];
  for (const b of bases) {
    if (!b || !fs.existsSync(b)) continue;
    const stack = [b];
    while (stack.length) {
      const dir = stack.pop();
      let ents;
      try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
      for (const e of ents) {
        const p = path.join(dir, e.name);
        if (e.isFile() && e.name === exe) return p;
        if (e.isDirectory() && !e.name.startsWith('.')) stack.push(p);
      }
    }
  }
  return null;
}

/* ---------- 浏览器 ---------- */
const browser = await chromium.launch({
  args: ['--force-device-scale-factor=1', '--hide-scrollbars', '--font-render-hinting=none'],
});
const ctx = await browser.newContext({
  viewport: { width: STILL_W, height: STILL_H },
  deviceScaleFactor: 1,
});
const page = await ctx.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });

await page.goto(pathToFileURL(pagePath).href);
await page.waitForFunction('window.READY === true', null, { timeout: 20000 });
await page.evaluate(() => document.fonts?.ready);
await page.waitForTimeout(300);

if (errors.length) {
  console.log('⚠ 页面报错：\n' + errors.join('\n'));
  process.exitCode = 1;
  await browser.close();
  process.exit(1);
}

const duration = await page.evaluate(() => window.DEMO.duration);
console.log(`时间轴时长 ${duration}s · 场景 ${await page.evaluate(() => window.DEMO.scenes.length)} 个`);

/* ---------- 静帧模式 ---------- */
if (STILLS) {
  fs.mkdirSync(OUTDIR, { recursive: true });
  for (const s of STILLS.split(',').map(Number)) {
    await page.evaluate((t) => window.DEMO.seek(t), s);
    await page.waitForTimeout(60);
    const file = path.join(OUTDIR, `still-${String(s).padStart(4, '0')}.png`);
    await page.screenshot({ path: file });
    console.log('✓ ' + file);
  }
  await browser.close();
  process.exit(0);
}

/* ---------- 视频模式 ---------- */
const START = Number(arg('start', 0));
const END = Number(arg('end', duration));
const OUT = path.resolve(arg('out', path.join(root, 'docs', 'screencast', 'out', 'alttext-magic-demo-1080p.mp4')));
fs.mkdirSync(path.dirname(OUT), { recursive: true });

const ffmpeg = findFfmpeg();
if (!ffmpeg) {
  console.error('找不到 ffmpeg。请设置环境变量 FFMPEG，或把 ffmpeg 放到临时目录。');
  process.exit(1);
}

const totalFrames = Math.round((END - START) * FPS);
// 输入是 screenshot 出的 JPEG（full range），统一转到 TV range，
// 否则输出会带 yuvj420p 标记，部分播放器/审核工具会报色彩范围异常。
const clean = 'in_range=full:out_range=tv';
const vfArgs = SCALE === 1
  ? ['-vf', `scale=${STILL_W}:${STILL_H}:${clean}`]
  : ['-vf', `scale=${Math.round(STILL_W * SCALE)}:${Math.round(STILL_H * SCALE)}:flags=lanczos:${clean}`];
const ffArgs = [
  '-y', '-hide_banner', '-loglevel', 'error',
  '-f', 'image2pipe', '-framerate', String(FPS), '-i', '-',
  '-c:v', 'libx264', '-preset', PRESET, '-crf', CRF,
  '-pix_fmt', 'yuv420p', '-profile:v', 'high', '-level', '4.1',
  '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv',
  ...vfArgs,
  '-movflags', '+faststart',
  OUT,
];
console.log(`ffmpeg: ${ffmpeg}`);
console.log(`输出: ${OUT} · ${FPS}fps · ${totalFrames} 帧 · ${(END - START).toFixed(1)}s`);

const ff = spawn(ffmpeg, ffArgs, { stdio: ['pipe', 'inherit', 'inherit'] });
ff.stdin.setMaxListeners(0);
const write = (buf) => new Promise((res, rej) => {
  const onErr = (e) => rej(e);
  ff.stdin.once('error', onErr);
  const done = () => { ff.stdin.off('error', onErr); res(); };
  if (ff.stdin.write(buf)) return done();
  ff.stdin.once('drain', done);
});

const t0 = Date.now();
for (let i = 0; i < totalFrames; i++) {
  const t = START + i / FPS;
  await page.evaluate((tt) => window.DEMO.seek(tt), t);
  const shot = await page.screenshot({ type: 'jpeg', quality: 94 });
  await write(shot);
  if (i % (FPS * 10) === 0 || i === totalFrames - 1) {
    const el = (Date.now() - t0) / 1000;
    const eta = (el / (i + 1)) * (totalFrames - i - 1);
    process.stdout.write(`\r帧 ${i + 1}/${totalFrames} · t=${t.toFixed(1)}s · 已用 ${el.toFixed(0)}s · 剩余 ~${eta.toFixed(0)}s   `);
  }
}
ff.stdin.end();
await new Promise((res, rej) => ff.on('close', (c) => (c === 0 ? res() : rej(new Error('ffmpeg exit ' + c)))));

console.log(`\n✓ 完成 ${OUT} · ${((Date.now() - t0) / 1000).toFixed(0)}s · ${(fs.statSync(OUT).size / 1048576).toFixed(1)} MB`);
await browser.close();
