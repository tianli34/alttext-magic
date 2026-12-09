/**
 * File: scripts/verify-ring-geometry.ts
 * Purpose: 直接跑 app/lib/ring-geometry.ts 的真实实现，验证环形图几何的不变量：
 *            1) 三段结果态：可见弧总和 = 整圈 - 段间间隙总和，起点单调顺时针推进
 *            2) 极小占比段被拉伸到最小可见弧，但 percent 仍是真实占比（不虚报）
 *            3) 单类占满 100% 退化为整圆（full=true，不用 dasharray）
 *            4) 扫描态单段未满：弧长 = 真实比例，剩余部分留给底环
 *            5) 空数据返回空数组；任何段都不会出现非正的可见弧
 *
 * 为什么需要它：环形图只有一个「看起来对」的口子——弧长算错时界面照样渲染，
 * 只是比例在骗人；单测缺失时只能靠肉眼判断截图。这里把几何结论量化成二值断言。
 *
 * 运行：npx tsx scripts/verify-ring-geometry.ts
 * 仅用于验证，不参与构建。
 */

import assert from "node:assert/strict";

import {
  RING_CIRCUMFERENCE,
  RING_GAP,
  RING_MIN_ARC,
  buildRingSegments,
  type RingEntry,
} from "../app/lib/ring-geometry";

/** dasharray 形如 "可见弧 空白"，取第一项 */
function visibleOf(dashArray: string | undefined): number {
  if (!dashArray) return 0;
  return Number.parseFloat(dashArray.split(" ")[0]);
}

/** 由 dashOffset 反推该段起点（deg 0 = 12 点方向的弧长位置） */
function startOf(dashOffset: number): number {
  return -dashOffset - RING_GAP / 2;
}

const CIRC = RING_CIRCUMFERENCE;
const near = (actual: number, expected: number, tolerance = 0.01) =>
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `期望 ${expected.toFixed(3)}，实际 ${actual.toFixed(3)}`,
  );

console.log(`环周长 ${CIRC.toFixed(2)}px，段间隙 ${RING_GAP}px，最小可见弧 ${RING_MIN_ARC.toFixed(2)}px\n`);

/* ---------- 1. 典型三段：380 / 560 / 60 ---------- */
const typical: RingEntry[] = [
  { key: "MISSING_ALT", label: "缺 Alt", color: "#e58b00", value: 380 },
  { key: "HAS_ALT", label: "已有 Alt", color: "#50b83c", value: 560 },
  { key: "DECORATIVE", label: "装饰性跳过", color: "#919eab", value: 60 },
];
const s1 = buildRingSegments(typical, 1000);

assert.equal(s1.length, 3);
assert.deepEqual(
  s1.map((s) => s.percent),
  [38, 56, 6],
  "percent 必须是真实占比",
);
assert.ok(s1.every((s) => !s.full), "三段都非零时不应走整圆分支");

const visible1 = s1.reduce((sum, s) => sum + visibleOf(s.dashArray), 0);
near(visible1, CIRC - 3 * RING_GAP);

const starts1 = s1.map((s) => startOf(s.dashOffset));
assert.ok(starts1[0] < starts1[1] && starts1[1] < starts1[2], "段起点必须顺时针递增");
near(starts1[0], 0);
near(starts1[1], 0.38 * CIRC);
near(starts1[2], 0.94 * CIRC);

console.log("1) 典型三段    可见弧合计", visible1.toFixed(2), "起点", starts1.map((v) => v.toFixed(1)).join(" / "));

/* ---------- 2. 极小占比：999 / 1，装饰性应被拉伸但不虚报 ---------- */
const skewed: RingEntry[] = [
  { key: "HAS_ALT", label: "已有 Alt", color: "#50b83c", value: 999 },
  { key: "DECORATIVE", label: "装饰性跳过", color: "#919eab", value: 1 },
];
const s2 = buildRingSegments(skewed, 1000);
const tiny = s2[1];

assert.ok(
  visibleOf(tiny.dashArray) >= RING_MIN_ARC - RING_GAP - 1e-6,
  "极小段必须被拉伸到最小可见弧",
);
assert.equal(tiny.percent, 0, "拉伸弧长不得改动真实百分比（1/1000 显示 0%）");
assert.ok(
  s2.reduce((sum, s) => sum + visibleOf(s.dashArray), 0) <= CIRC - 2 * RING_GAP + 0.01,
  "拉伸后总可见弧不得超出整圈",
);
const tinyStart = startOf(s2[1].dashOffset);
assert.ok(
  tinyStart > 0 && tinyStart < 0.999 * CIRC,
  "被拉伸的段由最大段让出弧长，起点必须早于真实占比位置",
);

console.log(
  "2) 999/1       装饰性可见弧",
  visibleOf(tiny.dashArray).toFixed(2),
  "px（真实 0.999px → 拉伸），percent 仍为",
  tiny.percent,
);

/* ---------- 3. 单类占满：整圆、无 dasharray ---------- */
const s3 = buildRingSegments(
  [
    { key: "MISSING_ALT", label: "缺 Alt", color: "#e58b00", value: 0 },
    { key: "HAS_ALT", label: "已有 Alt", color: "#50b83c", value: 1000 },
    { key: "DECORATIVE", label: "装饰性跳过", color: "#919eab", value: 0 },
  ],
  1000,
);
assert.equal(s3.length, 1);
assert.equal(s3[0].full, true);
assert.equal(s3[0].dashArray, undefined);
assert.equal(s3[0].percent, 100);

console.log("3) 单类占满    full =", s3[0].full, "percent =", s3[0].percent);

/* ---------- 4. 扫描态：单段未满，剩余留给底环 ---------- */
const s4 = buildRingSegments(
  [{ key: "MISSING_ALT", label: "缺 Alt", color: "#e58b00", value: 380 }],
  1000,
);
assert.equal(s4.length, 1);
assert.equal(s4[0].full, false, "扫描态 38% 不得退化成整圆");
near(visibleOf(s4[0].dashArray), 0.38 * CIRC - RING_GAP);
near(s4[0].dashOffset, -RING_GAP / 2, 1e-9);

console.log(
  "4) 扫描态 38%   可见弧",
  visibleOf(s4[0].dashArray).toFixed(2),
  "px，底环留空",
  (0.62 * CIRC).toFixed(2),
  "px",
);

/* ---------- 5. 空数据 ---------- */
assert.deepEqual(buildRingSegments(typical, 0), []);
assert.deepEqual(
  buildRingSegments([{ key: "X", label: "X", color: "#000", value: 0 }], 1000),
  [],
);

console.log("5) 空数据      返回空数组");

/* ---------- 6. 所有段可见弧必须为正 ---------- */
for (const segment of [...s1, ...s2, ...s4]) {
  assert.ok(visibleOf(segment.dashArray) > 0, `${segment.key} 出现非正的可见弧`);
}

console.log("6) 全部可见弧为正\n");
console.log("全部断言通过");
