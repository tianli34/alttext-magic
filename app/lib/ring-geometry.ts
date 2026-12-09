/**
 * File: app/lib/ring-geometry.ts
 * Purpose: 环形图（donut）几何计算——把各类计数换算成 SVG circle 的 dash 参数。
 *
 * 纯函数、零依赖，便于用 scripts/verify-ring-geometry.ts 直接跑真实代码做不变量校验。
 *
 * 为什么用 circle + strokeDasharray 而不是 path 画扇形：
 *  - 段间间隙只需从 dash 第一项里减一个像素值，不必计算内外弧交点；
 *  - 单类占满 100% 时退化成完整 circle，不需要 largeArc 边界判断；
 *  - dash 参数变化可走 CSS 过渡，弧长增长是连续推进而不是整图重绘。
 */

/** 环形画布边长（px） */
export const RING_SIZE = 220;
/** 环的径向厚度（px） */
export const RING_STROKE = 24;
export const RING_CENTER = RING_SIZE / 2;
export const RING_RADIUS = (RING_SIZE - RING_STROKE) / 2;
export const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;
/** 相邻两段之间的视觉间隙（沿弧长方向的像素） */
export const RING_GAP = 3;
/**
 * 小占比扇段的最小可见弧长。
 * 24px 厚的环上，占比 0.4% 的段不到 3px，读起来像「这一类是 0」，
 * 因此非零段至少占 1.5% 弧长。数字口径仍以真实计数为准（环心与图例）。
 */
export const RING_MIN_ARC = RING_CIRCUMFERENCE * 0.015;

/** 进入几何计算前的一类状态 */
export interface RingEntry {
  key: string;
  label: string;
  color: string;
  value: number;
}

/** 已解析出绘制参数的扇段 */
export interface RingSegment extends RingEntry {
  /** 真实占比（四舍五入百分数）。小占比段被拉伸到最小可见弧时，它与弧长不再一致 */
  percent: number;
  /** 单段占满整圈：用完整 circle 绘制，不留间隙 */
  full: boolean;
  /** full 为 true 时不使用 */
  dashArray?: string;
  dashOffset: number;
}

/**
 * 计算环上各段的 dash 参数。
 *
 * @param entries 各类计数（value 为 0 的段不绘制）
 * @param totalValue 圆周对应的分母。扫描态下它大于各段之和（尚未扫到的部分留空），
 *                   结果态下等于各段之和（三类严格占满整圈）。
 */
export function buildRingSegments(
  entries: RingEntry[],
  totalValue: number,
): RingSegment[] {
  if (totalValue <= 0) return [];

  const visibleCount = entries.filter((entry) => entry.value > 0).length;
  if (visibleCount === 0) return [];

  // 「最小可见弧」只在多段构成时启用：单段弧本身就是进度条，拉伸等于伪造进度。
  const minFraction = visibleCount > 1 ? RING_MIN_ARC / RING_CIRCUMFERENCE : 0;

  const fractions = entries.map((entry) =>
    entry.value > 0 ? Math.max(entry.value / totalValue, minFraction) : 0,
  );

  // 拉伸后总和可能超过整圈，从最大的段里按序扣回，保证三段仍严格占满 360°。
  // 扣减下限取 minFraction，避免把最大段扣成零或负数。
  let excess = fractions.reduce((sum, fraction) => sum + fraction, 0) - 1;
  if (excess > 1e-9) {
    const order = fractions
      .map((fraction, index) => ({ fraction, index }))
      .sort((a, b) => b.fraction - a.fraction);
    for (const { index } of order) {
      if (excess <= 1e-9) break;
      const room = Math.max(0, fractions[index] - minFraction);
      const take = Math.min(excess, room);
      fractions[index] -= take;
      excess -= take;
    }
  }

  const covered = fractions.reduce((sum, fraction) => sum + fraction, 0);
  const fullRing = visibleCount === 1 && covered >= 1 - 1e-9;

  const segments: RingSegment[] = [];
  let cursor = 0;

  entries.forEach((entry, index) => {
    const fraction = fractions[index];
    if (fraction <= 0) return;

    const arc = fraction * RING_CIRCUMFERENCE;
    const start = cursor;
    cursor += arc;

    segments.push({
      ...entry,
      percent: Math.round((entry.value / totalValue) * 100),
      full: fullRing,
      // 可见弧 = 整段减去间隙；第二项给足一个周长以上的空白，
      // 让 dash 模式在一个周期内只出现一次，绝不会绕回起点重复
      dashArray: fullRing
        ? undefined
        : `${Math.max(0.5, arc - RING_GAP)} ${RING_CIRCUMFERENCE}`,
      // 负向偏移把可见弧推到该段起点，再各让半个间隙，使间隙均匀落在两段之间
      dashOffset: fullRing ? 0 : -(start + RING_GAP / 2),
    });
  });

  return segments;
}
