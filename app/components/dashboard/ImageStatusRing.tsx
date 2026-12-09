/**
 * File: app/components/dashboard/ImageStatusRing.tsx
 * Purpose: 仪表盘图片状态环形图（唯一形态，不再按扫描状态切换图形）。
 *
 * 历史沿革：本组件原名 ImageStatusPie，扫描中渲染单值进度环、扫描结束后换成品实心饼图，
 * 两套几何实现并存。实心饼图已删除——扫描中只有「缺 Alt」一段随解析增长，扫描结束后
 * 同一位置长出「有 Alt」「装饰性」两段。因此不存在「结束后换成另一种图」的分支，
 * 环心焦点位（缺 Alt 占比与分母）在两种状态下也保持一致。
 *
 * 口径：三类互斥且互补，total = hasAlt + decorative + unprocessed。
 * 「缺 Alt」取 unprocessed：alt 为空且未被标记为装饰性，天然排除装饰性图片。
 *
 * 几何计算在 app/lib/ring-geometry.ts（纯函数，可单独验证）；本文件只负责渲染与文案。
 * 纯 SVG（circle + strokeDasharray），不依赖图表库。
 */

import { useLocale, useT } from "../../i18n/provider";
import { formatNumber } from "../../lib/format";
import {
  RING_CENTER,
  RING_RADIUS,
  RING_SIZE,
  RING_STROKE,
  buildRingSegments,
  type RingEntry,
} from "../../lib/ring-geometry";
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

/** 三类状态元信息（数组顺序即环上扇段顺序与图例顺序）；label 用 i18n key 而非硬编码文案 */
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

/** 缺 Alt 的扇段颜色（与 STATUS_META 第一项一致：扫描态与结果态同一段同一色） */
const MISSING_ALT_COLOR = STATUS_META[0].color;

/** 扫描期实时统计（来自 SSE / scan-status 的 Redis 实时计数） */
export interface LiveScanAltStats {
  /** 已扫到且缺 Alt 的图片数（已排除装饰性图片） */
  missingAlt: number;
  /** 已扫到的去重后图片总数 */
  totalImages: number;
}

interface ImageStatusRingProps {
  /** 各分组统计数据（来自 GET /api/dashboard） */
  groups: ImageGroupStats[];
  /** 是否正在全量扫描：为 true 时环上只有「缺 Alt」一段 */
  isScanning?: boolean;
  /**
   * 扫描期实时统计。有值时优先用它（解析阶段逐批增长）；
   * 实时数据尚未到达（仍为 0）时回退到已发布分组统计。
   */
  liveScan?: LiveScanAltStats | null;
}

export function ImageStatusRing({
  groups,
  isScanning = false,
  liveScan = null,
}: ImageStatusRingProps) {
  const t = useT();
  const locale = useLocale();

  // 汇总三类数量：缺 Alt（排除装饰性）/ 有 Alt / 装饰性
  const totals: Record<StatusKey, number> = {
    MISSING_ALT: 0,
    HAS_ALT: 0,
    DECORATIVE: 0,
  };
  for (const group of groups) {
    totals.MISSING_ALT += group.unprocessed;
    totals.HAS_ALT += group.hasAlt;
    totals.DECORATIVE += group.decorative;
  }
  const publishedTotal =
    totals.MISSING_ALT + totals.HAS_ALT + totals.DECORATIVE;

  // 扫描期优先用解析阶段的实时计数（逐批增长），实时数据未到达时回退到已发布统计
  const liveTotal = liveScan?.totalImages ?? 0;
  const useLive = isScanning && liveTotal > 0;

  const missingAlt = isScanning
    ? useLive
      ? (liveScan?.missingAlt ?? 0)
      : totals.MISSING_ALT
    : totals.MISSING_ALT;
  const total = isScanning
    ? useLive
      ? liveTotal
      : publishedTotal
    : publishedTotal;

  // 无数据兜底：已完成扫描但三类全为 0
  if (!isScanning && total === 0) {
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

  // 扫描中只画「缺 Alt」一段（其余两类的进度在扫描发布前没有可信口径）；
  // 扫描结束后同一位置补上「有 Alt」「装饰性」，分母都是图片总数。
  const entries: RingEntry[] = isScanning
    ? [
        {
          key: "MISSING_ALT",
          label: t("pie.status.missingAlt"),
          color: MISSING_ALT_COLOR,
          value: missingAlt,
        },
      ]
    : STATUS_META.map((meta) => ({
        key: meta.key,
        label: t(meta.labelKey),
        color: meta.color,
        value: totals[meta.key],
      }));

  const segments = buildRingSegments(entries, total);

  const hasData = total > 0;
  const percent = hasData ? Math.round((missingAlt / total) * 100) : 0;

  // 无障碍摘要：结果态拼三类百分比，扫描态只报缺 Alt 与总数
  const summary = segments
    .map((segment) => `${segment.label} ${segment.percent}%`)
    .join(t("common.listSeparator"));

  const ariaLabel = !hasData
    ? t("pie.scan.collectingA11y")
    : isScanning
      ? t("pie.scan.ariaLabel", {
          missing: formatNumber(missingAlt, locale),
          total: formatNumber(total, locale),
          percent,
        })
      : t("pie.ariaLabel", {
          summary,
          total: formatNumber(total, locale),
        });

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
          {/* 环形图 */}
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
              {/* 底环：扫描期露出「尚未扫到」的剩余弧；结果态被扇段完全覆盖，
                  只在段间隙处透出一条浅色细线，正好当分隔 */}
              <circle
                cx={RING_CENTER}
                cy={RING_CENTER}
                r={RING_RADIUS}
                fill="none"
                stroke="var(--p-color-bg-fill-secondary, #e3e4e8)"
                strokeWidth={RING_STROKE}
              />

              {segments.map((segment) =>
                segment.full ? (
                  // 单段占满整圈：用完整圆，避免 dasharray 在 100% 处留出一条假间隙
                  <circle
                    key={segment.key}
                    cx={RING_CENTER}
                    cy={RING_CENTER}
                    r={RING_RADIUS}
                    fill="none"
                    stroke={segment.color}
                    strokeWidth={RING_STROKE}
                  >
                    <title>
                      {t("pie.sliceTitle", {
                        label: segment.label,
                        count: formatNumber(segment.value, locale),
                        percent: 100,
                      })}
                    </title>
                  </circle>
                ) : (
                  <circle
                    key={segment.key}
                    cx={RING_CENTER}
                    cy={RING_CENTER}
                    r={RING_RADIUS}
                    fill="none"
                    stroke={segment.color}
                    strokeWidth={RING_STROKE}
                    transform={`rotate(-90 ${RING_CENTER} ${RING_CENTER})`}
                    style={{
                      strokeDasharray: segment.dashArray,
                      strokeDashoffset: segment.dashOffset,
                      // dash 值变化走过渡：扫描态逐批推进、扫描结束补上另两段都平滑
                      transition:
                        "stroke-dasharray 600ms ease, stroke-dashoffset 600ms ease",
                    }}
                  >
                    <title>
                      {t("pie.sliceTitle", {
                        label: segment.label,
                        count: formatNumber(segment.value, locale),
                        percent: segment.percent,
                      })}
                    </title>
                  </circle>
                ),
              )}
            </svg>

            {/* 环心焦点：缺 Alt 占比与分母。数字在 aria-label 里已完整播报，
                这里整体标 aria-hidden，避免读屏重复朗读 */}
            <div
              aria-hidden="true"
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
                      fontSize: "1.5rem",
                      fontWeight: 650,
                      lineHeight: 1.2,
                      color: MISSING_ALT_COLOR,
                    }}
                  >
                    {t("pie.scan.percent", { percent })}
                  </span>
                  <span
                    style={{
                      fontSize: "0.8125rem",
                      lineHeight: 1.2,
                      color: "var(--p-color-text-secondary, #6d7175)",
                      wordBreak: "break-word",
                    }}
                  >
                    {t("pie.scan.fraction", {
                      missing: formatNumber(missingAlt, locale),
                      total: formatNumber(total, locale),
                    })}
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

          {/* 图例：扫描中只有缺 Alt 一项，结果态三类 + 总计 */}
          <s-stack direction="block" gap="small">
            {segments.map((segment) => (
              <s-stack key={segment.key} direction="inline" gap="small">
                <span
                  aria-hidden="true"
                  style={{
                    display: "inline-block",
                    width: "0.75rem",
                    height: "0.75rem",
                    borderRadius: "2px",
                    background: segment.color,
                    flexShrink: 0,
                  }}
                />
                <s-text>{segment.label}</s-text>
                <s-text tone="neutral">
                  {t("pie.legendValue", {
                    count: formatNumber(segment.value, locale),
                    percent: segment.percent,
                  })}
                </s-text>
              </s-stack>
            ))}

            {/* 无数据时也给一条占位，避免图例区完全空白 */}
            {!hasData && (
              <s-stack direction="inline" gap="small">
                <s-text tone="neutral">{t("common.noData")}</s-text>
              </s-stack>
            )}

            {isScanning ? (
              <s-text tone="neutral">
                {useLive ? t("pie.scan.liveHint") : t("pie.scan.fallbackHint")}
              </s-text>
            ) : (
              <s-stack direction="inline" gap="small">
                <s-text tone="neutral">{t("pie.total")}</s-text>
                <s-text>{formatNumber(total, locale)}</s-text>
              </s-stack>
            )}
          </s-stack>
        </div>
      </s-stack>
    </s-box>
  );
}
