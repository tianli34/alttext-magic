// 把 captions.en.srt 转成渲染页可直接读取的 cues.js（避免 file:// 下 fetch 被 CORS 拦截）
// 用法: node docs/screencast/render/build-cues.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const srtPath = path.join(here, '..', 'captions.en.srt');
const outPath = path.join(here, 'cues.js');

const raw = fs.readFileSync(srtPath, 'utf8').replace(/\r/g, '');
const toSec = (ts) => {
  const [h, m, rest] = ts.split(':');
  const [s, ms] = rest.split(',');
  return Number(h) * 3600 + Number(m) * 60 + Number(s) + Number(ms) / 1000;
};

const cues = [];
for (const block of raw.split(/\n\s*\n/)) {
  const lines = block.split('\n').filter(Boolean);
  const i = lines.findIndex((l) => l.includes('-->'));
  if (i === -1) continue;
  const [a, b] = lines[i].split('-->').map((x) => x.trim());
  const text = lines.slice(i + 1).join('\n').trim();
  if (!text) continue;
  cues.push({ s: +toSec(a).toFixed(3), e: +toSec(b).toFixed(3), t: text });
}

const body = 'window.CUES = [\n' + cues.map((c) => `  { s: ${c.s}, e: ${c.e}, t: ${JSON.stringify(c.t)} }`).join(',\n') + '\n];\n';
fs.writeFileSync(outPath, body, 'utf8');
console.log(`cues: ${cues.length} · 时长 ${cues[cues.length - 1].e}s → ${outPath}`);
