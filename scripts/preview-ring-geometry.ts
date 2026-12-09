/**
 * File: scripts/preview-ring-geometry.ts
 * Purpose: 用 app/lib/ring-geometry.ts 真实产出的 dash 参数生成一份自包含 HTML，
 *          供浏览器截图核对「段间隙是否均匀、起点是否在 12 点、极小占比段是否可见」。
 *
 * 为什么需要它：弧长算错时界面照样渲染，只是比例在骗人；断言只能证明数值，
 * 只有看图才能确认这些数值在 24px 厚的环上读起来是对的。
 *
 * 运行：npx tsx scripts/preview-ring-geometry.ts
 * 产物：.tmp-ring-preview.html（临时文件，不提交，看完即删）
 */

import { writeFileSync } from "node:fs";

import {
  RING_CENTER,
  RING_CIRCUMFERENCE,
  RING_RADIUS,
  RING_SIZE,
  RING_STROKE,
  buildRingSegments,
  type RingEntry,
} from "../app/lib/ring-geometry";

const MISSING = "#e58b00";
const HAS_ALT = "#50b83c";
const DECORATIVE = "#919eab";

const entry = (key: string, color: string, value: number): RingEntry => ({
  key,
  label: key,
  color,
  value,
});

/** 按组件的渲染方式输出一个环（底环 + 各段） */
function ringSvg(entries: RingEntry[], total: number): string {
  const segments = buildRingSegments(entries, total);
  const arcs = segments
    .map((segment) => {
      if (segment.full) {
        return `<circle cx="${RING_CENTER}" cy="${RING_CENTER}" r="${RING_RADIUS}" fill="none" stroke="${segment.color}" stroke-width="${RING_STROKE}"/>`;
      }
      return `<circle cx="${RING_CENTER}" cy="${RING_CENTER}" r="${RING_RADIUS}" fill="none" stroke="${segment.color}" stroke-width="${RING_STROKE}" transform="rotate(-90 ${RING_CENTER} ${RING_CENTER})" stroke-dasharray="${segment.dashArray}" stroke-dashoffset="${segment.dashOffset}"/>`;
    })
    .join("");

  return `<svg width="${RING_SIZE}" height="${RING_SIZE}" viewBox="0 0 ${RING_SIZE} ${RING_SIZE}">
  <circle cx="${RING_CENTER}" cy="${RING_CENTER}" r="${RING_RADIUS}" fill="none" stroke="#e3e4e8" stroke-width="${RING_STROKE}"/>
  ${arcs}
</svg>`;
}

const cases: Array<{ title: string; note: string; entries: RingEntry[]; total: number }> = [
  {
    title: "扫描中 · 缺 Alt 38%",
    note: "单段 + 底环留空；起点在 12 点",
    entries: [entry("MISSING_ALT", MISSING, 380)],
    total: 1000,
  },
  {
    title: "扫描结束 · 380 / 560 / 60",
    note: "三段占满整圈；间隙各 3px",
    entries: [
      entry("MISSING_ALT", MISSING, 380),
      entry("HAS_ALT", HAS_ALT, 560),
      entry("DECORATIVE", DECORATIVE, 60),
    ],
    total: 1000,
  },
  {
    title: "扫描结束 · 999 / 1",
    note: "装饰性 0.1% 被拉到最小可见弧，数字仍为 0",
    entries: [
      entry("HAS_ALT", HAS_ALT, 999),
      entry("DECORATIVE", DECORATIVE, 1),
    ],
    total: 1000,
  },
  {
    title: "扫描结束 · 有 Alt 占满",
    note: "单类 100% 退化为整圆，无假间隙",
    entries: [
      entry("MISSING_ALT", MISSING, 0),
      entry("HAS_ALT", HAS_ALT, 1000),
      entry("DECORATIVE", DECORATIVE, 0),
    ],
    total: 1000,
  },
];

const figures = cases
  .map(
    (item) => `<figure>
  <div class="ring">${ringSvg(item.entries, item.total)}</div>
  <figcaption><strong>${item.title}</strong><span>${item.note}</span></figcaption>
</figure>`,
  )
  .join("\n");

const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>环形几何预览</title>
<style>
  body { margin: 0; padding: 32px; background: #ffffff; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; }
  .row { display: flex; gap: 32px; align-items: flex-start; }
  figure { margin: 0; width: 220px; }
  .ring { position: relative; }
  figcaption { margin-top: 12px; font-size: 13px; line-height: 1.5; color: #6d7175; }
  figcaption strong { display: block; color: #202223; font-weight: 600; }
  .meta { margin-top: 20px; font-size: 12px; color: #8c9196; }
</style>
</head>
<body>
<div class="row">
${figures}
</div>
<p class="meta">周长 ${RING_CIRCUMFERENCE.toFixed(2)}px · 厚度 ${RING_STROKE}px · 参数由 app/lib/ring-geometry.ts 真实产出</p>
</body>
</html>`;

writeFileSync(".tmp-ring-preview.html", html, "utf8");
console.log("已生成 .tmp-ring-preview.html");
