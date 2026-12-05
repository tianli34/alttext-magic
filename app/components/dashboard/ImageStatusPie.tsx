/**
 * File: app/components/dashboard/ImageStatusPie.tsx
 * Purpose: 仪表盘图片状态分布饼状图。
 *          汇总所有分组的 5 类图片数据：
 *            - PENDING_GENERATION（待生成）
 *            - GENERATING（生成中）
 *            - WRITEBACK_PENDING（待写回）
 *            - HAS_ALT（已有 Alt）
 *            - DECORATIVE_SKIPPED（装饰性跳过）
 *          以纯 SVG 饼状图展示各自占比，取代原分组统计卡片。
 *          不依赖任何图表库，完全自包含；文案与数字格式走 i18n。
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
  pending: number;
  generating: number;
  generated: number;
}

/** 5 类状态元信息（数组顺序即图例与扇区顺序）；label 用 i18n key 而非硬编码文案 */
const STATUS_META = [
  { key: "PENDING_GENERATION", labelKey: "pie.status.pending", color: "#ffc453" },
  { key: "GENERATING", labelKey: "pie.status.generating", color: "#8a5cf6" },
  { key: "WRITEBACK_PENDING", labelKey: "pie.status.writeback", color: "#2c6ecb" },
  { key: "HAS_ALT", labelKey: "pie.status.hasAlt", color: "#50b83c" },
  { key: "DECORATIVE_SKIPPED", labelKey: "pie.status.decorative", color: "#919eab" },
] as const satisfies ReadonlyArray<{
  key: string;
  labelKey: MessageKey;
  color: string;
}>;

type StatusKey = (typeof STATUS_META)[number]["key"];

interface ImageStatusPieProps {
  /** 各分组统计数据（来自 GET /api/dashboard） */
  groups: ImageGroupStats[];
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
/*  饼状图组件                                                        */
/* ---------------------------------------------------------------- */

export function ImageStatusPie({ groups }: ImageStatusPieProps) {
  const t = useT();
  const locale = useLocale();

  // 汇总 5 类数量
  const totals = useMemo(() => {
    const acc: Record<StatusKey, number> = {
      PENDING_GENERATION: 0,
      GENERATING: 0,
      WRITEBACK_PENDING: 0,
      HAS_ALT: 0,
      DECORATIVE_SKIPPED: 0,
    };
    for (const g of groups) {
      acc.PENDING_GENERATION += g.pending;
      acc.GENERATING += g.generating;
      acc.WRITEBACK_PENDING += g.generated;
      acc.HAS_ALT += g.hasAlt;
      acc.DECORATIVE_SKIPPED += g.decorative;
    }
    return acc;
  }, [groups]);

  const total =
    totals.PENDING_GENERATION +
    totals.GENERATING +
    totals.WRITEBACK_PENDING +
    totals.HAS_ALT +
    totals.DECORATIVE_SKIPPED;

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
