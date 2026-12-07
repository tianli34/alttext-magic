/**
 * File: app/components/dashboard/ImageStatusPie.tsx
 * Purpose: 仪表盘图片状态可视化，按扫描状态切换两种形态。
 *
 *  1. 扫描进行中（isScanning = true）
 *     —— 只渲染「缺 Alt 数 / 图片总数」的单值进度环（无需等扫描结束就能看到缺口规模）。
 *        「缺 Alt」取 unprocessed：alt 为空且未被标记为装饰性，
 *        与 hasAlt / decorative 互斥且互补（total = hasAlt + decorative + unprocessed），
 *        因此天然排除装饰性图片。
 *        有 Alt 与装饰性两类在扫描期间不展示进度——扫描未发布前它们没有可信的进度口径，
 *        展示只会给出「已扫到多少有 alt」的假进度。
 *
 *  2. 扫描结束
 *     —— 渲染「缺 Alt / 有 Alt / 装饰性」三分类饼图（合计 = 图片总数）。
 *
 * 纯 SVG 实现，不依赖图表库；文案与数字格式走 i18n。
 */

import { useMemo } from "react";

import { useLocale, useT } from "../../i18n/provider";
import { formatNumber } from "../../lib/format";
import type { MessageKey } from "../../i18n/messages/zh-CN";

/** 单分组统计（与 GET /api/dashboard 的 groups 元素字段对齐） */
export interface ImageGroupStats {
  groupType: string;
  total: number;
  hasAlt: number;
  altGap: number;
  decorative: number;
  /** 缺 Alt：alt 为空且未标记装饰性（不看 candidate 状态） */
  unprocessed: number;
  pending: number;
  generating: number;
  generated: number;
}

/** 饼图三类状态元信息（数组顺序即图例与扇区顺序）；label 用 i18n key 而非硬编码文案 */
const STATUS_META = [
  { key: "MISSING_ALT", labelKey: "pie.status.missingAlt", color: "#e58b00" },
  { key: "HAS_ALT", labelKey: "pie.status.hasAlt", color: "#50b83c" },
  { key: "DECORATIVE", labelKey: "pie.status.decorative", color: "#919eab" },
] as const satisfies ReadonlyArray<{
  key: string;
  labelKey: MessageKey;
  color: string;
}>;

type StatusKey = (typeof STATUS_META)[number]["key"];

/** 缺 Alt 的扇区/进度弧颜色（与 STATUS_META 第一项保持一致，扫描态与结果态视觉连续） */
const MISSING_ALT_COLOR = STATUS_META[0].color;

/** 扫描期实时统计（来自 SSE / scan-status 的 Redis 实时计数） */
export interface LiveScanAltStats {
  /** 已扫到且缺 Alt 的图片数（已排除装饰性图片） */
  missingAlt: number;
  /** 已扫到的去重后图片总数 */
  totalImages: number;
}

interface ImageStatusPieProps {
  /** 各分组统计数据（来自 GET /api/dashboard） */
  groups: ImageGroupStats[];
  /** 是否正在全量扫描：为 true 时只展示「缺 Alt 数 / 图片总数」进度环 */
  isScanning?: boolean;
  /**
   * 扫描期实时统计。有值时优先用它（解析阶段逐批增长）；
   * 实时数据尚未到达（仍为 0）时回退到已发布分组统计。
   */
  liveScan?: LiveScanAltStats | null;
}

/* ---------------------------------------------------------------- */
/*  SVG 饼图几何计算                                                  */
/* ---------------------------------------------------------------- */

const PIE_SIZE = 400;
const PIE_CENTER = PIE_SIZE / 2;
const PIE_RADIUS = 160;

/** 将比例（0~1）映射为圆上坐标，0 从 12 点方向开始顺时针 */
function pointOnCircle(
  cx: number,
  cy: number,
  r: number,
  fraction: number,
): { x: number; y: number } {
  const angle = fraction * 2 * Math.PI - Math.PI / 2;
  return { x: cx + r * Math.cos(angle), y: cy + r * Math.sin(angle) };
}

/** 生成单个扇区的 path 数据 */
function buildSlicePath(
  cx: number,
  cy: number,
  r: number,
  startFraction: number,
  endFraction: number,
): string {
  const start = pointOnCircle(cx, cy, r, startFraction);
  const end = pointOnCircle(cx, cy, r, endFraction);
  const largeArc = endFraction - startFraction > 0.5 ? 1 : 0;
  return [
    `M ${cx} ${cy}`,
    `L ${start.x} ${start.y}`,
    `A ${r} ${r} 0 ${largeArc} 1 ${end.x} ${end.y}`,
    "Z",
  ].join(" ");
}

/* ---------------------------------------------------------------- */
/*  扫描中的进度环几何                                                */
/* ---------------------------------------------------------------- */

const RING_SIZE = 220;
const RING_STROKE = 24;
const RING_CENTER = RING_SIZE / 2;
const RING_RADIUS = (RING_SIZE - RING_STROKE) / 2;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

/* ---------------------------------------------------------------- */
/*  扫描中：缺 Alt / 图片总数 进度环                                   */
/* ---------------------------------------------------------------- */

interface ScanProgressRingProps {
  /** 缺 Alt 数（已排除装饰性图片） */
  missingAlt: number;
  /** 图片总数 */
  total: number;
  /** 数值是否来自解析阶段实时统计（false 表示回退到已发布分组统计） */
  live: boolean;
}

/**
 * 扫描期间的单值进度环。
 *
 * 弧形占比 = 缺 Alt 数 / 图片总数，环心直接给出这两个数字与百分比；
 * 有 Alt、装饰性两类不参与（扫描未完成时不展示它们的进度）。
 */
function ScanProgressRing({ missingAlt, total, live }: ScanProgressRingProps) {
  const t = useT();
  const locale = useLocale();

  // 扫描首轮尚无已发布数据时，分母为 0：环留空并提示正在收集，不伪造百分比
  const hasData = total > 0;
  const fraction = hasData ? Math.min(1, missingAlt / total) : 0;
  const percent = Math.round(fraction * 100);
  const dashOffset = RING_CIRCUMFERENCE * (1 - fraction);

  const ariaLabel = hasData
    ? t("pie.scan.ariaLabel", {
        missing: formatNumber(missingAlt, locale),
        total: formatNumber(total, locale),
        percent,
      })
    : t("pie.scan.collectingA11y");

  return (
    <s-box padding="base" borderRadius="base" borderWidth="base">
      <s-stack direction="block" gap="base">
        <s-heading>{t("pie.title")}</s-heading>

        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            gap: "1.5rem",
            alignItems: "center",
          }}
        >
          {/* 进度环（纯 SVG，strokeDashoffset 变化走 CSS 过渡，数值刷新时平滑推进） */}
          <div
            style={{
              position: "relative",
              width: RING_SIZE,
              height: RING_SIZE,
              flexShrink: 0,
            }}
          >
            <svg
              width={RING_SIZE}
              height={RING_SIZE}
              viewBox={`0 0 ${RING_SIZE} ${RING_SIZE}`}
              role="img"
              aria-label={ariaLabel}
            >
              {/* 底环 */}
              <circle
                cx={RING_CENTER}
                cy={RING_CENTER}
                r={RING_RADIUS}
                fill="none"
                stroke="var(--p-color-bg-fill-secondary, #e3e4e8)"
                strokeWidth={RING_STROKE}
              />
              {/* 缺 Alt 弧：从 12 点方向顺时针，长度 = 缺 Alt 数 / 图片总数。
                  dashoffset 用内联样式而非 presentation attribute，
                  保证数值刷新时 CSS transition 能平滑推进（属性值不参与过渡） */}
              <circle
                cx={RING_CENTER}
                cy={RING_CENTER}
                r={RING_RADIUS}
                fill="none"
                stroke={MISSING_ALT_COLOR}
                strokeWidth={RING_STROKE}
                transform={`rotate(-90 ${RING_CENTER} ${RING_CENTER})`}
                style={{
                  strokeDasharray: RING_CIRCUMFERENCE,
                  strokeDashoffset: dashOffset,
                  transition: "stroke-dashoffset 600ms ease",
                }}
              />
            </svg>

            {/* 环心文案：缺 Alt 数 / 图片总数 */}
            <div
              style={{
                position: "absolute",
                inset: 0,
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                justifyContent: "center",
                gap: "0.125rem",
                textAlign: "center",
                padding: `${RING_STROKE}px`,
                boxSizing: "border-box",
              }}
            >
              <span
                style={{
                  fontSize: "0.8125rem",
                  lineHeight: 1.2,
                  color: "var(--p-color-text-secondary, #6d7175)",
                }}
              >
                {t("pie.status.missingAlt")}
              </span>
              {hasData ? (
                <>
                  <span
                    style={{
                      fontSize: "1.125rem",
                      fontWeight: 650,
                      lineHeight: 1.25,
                      color: "var(--p-color-text, #202223)",
                      wordBreak: "break-word",
                    }}
                  >
                    {t("pie.scan.fraction", {
                      missing: formatNumber(missingAlt, locale),
                      total: formatNumber(total, locale),
                    })}
                  </span>
                  <span
                    style={{
                      fontSize: "0.875rem",
                      lineHeight: 1.2,
                      color: MISSING_ALT_COLOR,
                      fontWeight: 600,
                    }}
                  >
                    {t("pie.scan.percent", { percent })}
                  </span>
                </>
              ) : (
                <span
                  style={{
                    fontSize: "0.875rem",
                    lineHeight: 1.2,
                    color: "var(--p-color-text-secondary, #6d7175)",
                  }}
                >
                  {t("scan.collecting")}
                </span>
              )}
            </div>
          </div>

          {/* 说明：扫描期间只有「缺 Alt」参与进度 */}
          <s-stack direction="block" gap="small">
            <s-stack direction="inline" gap="small">
              <span
                aria-hidden="true"
                style={{
                  display: "inline-block",
                  width: "0.75rem",
                  height: "0.75rem",
                  borderRadius: "2px",
                  background: MISSING_ALT_COLOR,
                  flexShrink: 0,
                }}
              />
              <s-text>{t("pie.status.missingAlt")}</s-text>
              <s-text tone="neutral">
                {hasData
                  ? t("pie.legendValue", {
                      count: formatNumber(missingAlt, locale),
                      percent,
                    })
                  : t("common.noData")}
              </s-text>
            </s-stack>
            <s-text tone="neutral">
              {live ? t("pie.scan.liveHint") : t("pie.scan.fallbackHint")}
            </s-text>
          </s-stack>
        </div>
      </s-stack>
    </s-box>
  );
}

/* ---------------------------------------------------------------- */
/*  饼状图组件                                                        */
/* ---------------------------------------------------------------- */

export function ImageStatusPie({
  groups,
  isScanning = false,
  liveScan = null,
}: ImageStatusPieProps) {
  const t = useT();
  const locale = useLocale();

  // 汇总三类数量：缺 Alt（排除装饰性）/ 有 Alt / 装饰性
  const totals = useMemo(() => {
    const acc: Record<StatusKey, number> = {
      MISSING_ALT: 0,
      HAS_ALT: 0,
      DECORATIVE: 0,
    };
    for (const g of groups) {
      acc.MISSING_ALT += g.unprocessed;
      acc.HAS_ALT += g.hasAlt;
      acc.DECORATIVE += g.decorative;
    }
    return acc;
  }, [groups]);

  const total =
    totals.MISSING_ALT + totals.HAS_ALT + totals.DECORATIVE;

  // 扫描进行中：只展示「缺 Alt 数 / 图片总数」进度，不渲染有 Alt 与装饰性的进度。
  // 数值优先取解析阶段的实时计数（逐批增长），实时数据未到达时回退到已发布分组统计。
  if (isScanning) {
    const liveTotal = liveScan?.totalImages ?? 0;
    const hasLiveStats = liveTotal > 0;
    return (
      <ScanProgressRing
        missingAlt={hasLiveStats ? liveScan?.missingAlt ?? 0 : totals.MISSING_ALT}
        total={hasLiveStats ? liveTotal : total}
        live={hasLiveStats}
      />
    );
  }

  // 无数据兜底
  if (total === 0) {
    return (
      <s-box
        padding="base"
        borderRadius="base"
        background="subdued"
        borderWidth="base"
      >
        <s-stack direction="block" gap="small">
          <s-heading>{t("pie.title")}</s-heading>
          <s-text tone="neutral">{t("pie.empty")}</s-text>
        </s-stack>
      </s-box>
    );
  }

  // 计算每个扇区的占比与 path（label 在这里翻译，供 aria 与图例共用）
  const slices = STATUS_META.map((meta) => {
    const value = totals[meta.key];
    return {
      ...meta,
      label: t(meta.labelKey),
      value,
      fraction: value / total,
    };
  });

  // 仅有一个非空分类时（占满 100%），用整圆绘制，避免单扇区 path 退化
  const nonZero = slices.filter((s) => s.value > 0);

  // 累计占比用「前面各项求和的纯函数」计算，避免渲染期改可变变量
  const paths = slices.map((slice, index) => {
    const startFraction = slices
      .slice(0, index)
      .reduce((sum, item) => sum + item.fraction, 0);
    const endFraction = startFraction + slice.fraction;
    return {
      ...slice,
      path: buildSlicePath(
        PIE_CENTER,
        PIE_CENTER,
        PIE_RADIUS,
        startFraction,
        endFraction,
      ),
    };
  });

  // 无障碍摘要文本
  const summary = slices
    .map((s) => `${s.label} ${Math.round(s.fraction * 100)}%`)
    .join(t("common.listSeparator"));

  return (
    <s-box padding="base" borderRadius="base" borderWidth="base">
      <s-stack direction="block" gap="base">
        <s-heading>{t("pie.title")}</s-heading>

        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            gap: "1.5rem",
            alignItems: "center",
          }}
        >
          {/* 饼状图 */}
          <svg
            width={PIE_SIZE}
            height={PIE_SIZE}
            viewBox={`0 0 ${PIE_SIZE} ${PIE_SIZE}`}
            role="img"
            aria-label={t("pie.ariaLabel", {
              summary,
              total: formatNumber(total, locale),
            })}
          >
            {nonZero.length === 1 ? (
              <circle
                cx={PIE_CENTER}
                cy={PIE_CENTER}
                r={PIE_RADIUS}
                fill={nonZero[0].color}
              >
                <title>
                  {t("pie.sliceTitle", {
                    label: nonZero[0].label,
                    count: formatNumber(nonZero[0].value, locale),
                    percent: 100,
                  })}
                </title>
              </circle>
            ) : (
              paths.map((p) => (
                <path
                  key={p.key}
                  d={p.path}
                  fill={p.color}
                  stroke="var(--p-color-bg-surface, #ffffff)"
                  strokeWidth={1.5}
                >
                  <title>
                    {t("pie.sliceTitle", {
                      label: p.label,
                      count: formatNumber(p.value, locale),
                      percent: Math.round(p.fraction * 100),
                    })}
                  </title>
                </path>
              ))
            )}
          </svg>

          {/* 图例 */}
          <s-stack direction="block" gap="small">
            {paths.map((p) => (
              <s-stack key={p.key} direction="inline" gap="small">
                <span
                  aria-hidden="true"
                  style={{
                    display: "inline-block",
                    width: "0.75rem",
                    height: "0.75rem",
                    borderRadius: "2px",
                    background: p.color,
                    flexShrink: 0,
                  }}
                />
                <s-text>{p.label}</s-text>
                <s-text tone="neutral">
                  {t("pie.legendValue", {
                    count: formatNumber(p.value, locale),
                    percent: Math.round(p.fraction * 100),
                  })}
                </s-text>
              </s-stack>
            ))}
            <s-stack direction="inline" gap="small">
              <s-text tone="neutral">{t("pie.total")}</s-text>
              <s-text>{formatNumber(total, locale)}</s-text>
            </s-stack>
          </s-stack>
        </div>
      </s-stack>
    </s-box>
  );
}
