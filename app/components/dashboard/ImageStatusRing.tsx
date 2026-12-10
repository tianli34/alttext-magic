/**
 * File: app/components/dashboard/ImageStatusRing.tsx
 * Purpose: 仪表盘图片状态环形图（唯一形态，不再按扫描状态切换图形）。
 *
 * 三种状态，共用同一个 RingRow 布局（环槽位固定，右侧说明栏可有可无）：
 *  1. 扫描中且尚无实时统计 —— 刻度环占位（灰色短刻整体旋转 + 透明度阶梯），
 *     环心只说「扫描中 / 四类分组待生成」。这时**不显示任何数字**，也不回退到
 *     上一次发布结果：旧分布会被误读成「本次扫描已有结论」。
 *  2. 扫描中且实时统计已到达 —— 环上直接给「缺 Alt / 有 Alt / 装饰性」三段，
 *     随解析逐批增长。三段来自同一批 staging 行（alt 文本 + 装饰标记），
 *     不需要等 publish 后才拆分。
 *  3. 扫描结束 —— 同一组扇段改用已发布统计，环心给缺 Alt 占比与分母。
 *
 * 位置一致性由结构保证：三种状态都走 RingRow，环永远在卡片左侧同一坐标上。
 * 不要给某个状态单独写容器——曾经占位态用了居中容器，切换时环会横向跳一下。
 *
 * 历史沿革：本组件原名 ImageStatusPie，扫描结束后曾渲染实心饼图，与进度环是两套
 * 视觉语言。实心饼图已删除，不存在「结束后换成另一种图」的分支。
 *
 * 口径：三类互斥且互补，total = hasAlt + decorative + unprocessed。
 * 「缺 Alt」取 unprocessed：alt 为空且未被标记为装饰性，天然排除装饰性图片。
 *
 * 几何计算在 app/lib/ring-geometry.ts（纯函数，可单独验证）；本文件只负责渲染与文案。
 */

import type { ReactNode } from "react";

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
import styles from "./ImageStatusRing.module.css";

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
  /** 已扫到且有 Alt 的图片数（未标记装饰性） */
  hasAlt: number;
  /** 已扫到且被标记为装饰性的图片数 */
  decorative: number;
  /** 已扫到的去重后图片总数（= 三类之和） */
  totalImages: number;
}

interface ImageStatusRingProps {
  /** 各分组统计数据（来自 GET /api/dashboard） */
  groups: ImageGroupStats[];
  /** 是否正在全量扫描：为 true 时环上只有「缺 Alt」一段 */
  isScanning?: boolean;
  /**
   * 扫描期实时统计。为 0 或 null 表示解析阶段还没有产出任何计数，
   * 此时展示刻度环占位（不回退到已发布统计）。
   */
  liveScan?: LiveScanAltStats | null;
}

/* ---------------------------------------------------------------- */
/*  统一布局                                                         */
/* ---------------------------------------------------------------- */

/**
 * 环 + 右侧说明栏的统一布局，三种状态共用。
 *
 * 环的位置与尺寸由这一个容器决定，不在各状态里重复声明——重复声明就是位置漂移的
 * 来源（占位态曾经单独居中，切换时环横向跳一下）。右侧栏留空时环仍靠左，
 * 与有图例时完全同坐标。
 */
function RingRow({ ring, side }: { ring: ReactNode; side?: ReactNode }) {
  return (
    <div
      style={{
        display: "flex",
        flexWrap: "wrap",
        gap: "1.5rem",
        alignItems: "center",
      }}
    >
      <div
        style={{
          position: "relative",
          width: RING_SIZE,
          height: RING_SIZE,
          flexShrink: 0,
        }}
      >
        {ring}
      </div>
      {side}
    </div>
  );
}

/* ---------------------------------------------------------------- */
/*  无数据占位：刻度环                                                */
/* ---------------------------------------------------------------- */

/** 刻度数量：每 10° 一根 */
const PLACEHOLDER_TICKS = 36;
const PLACEHOLDER_TICK_WIDTH = 7;
/**
 * 刻度长度 = 环的径向厚度。
 * 占位环与数据环必须占据完全相同的环带（86~110px），否则切换时环看起来「细一圈」，
 * 像跳到了别的位置。填满环带后语义也更准：数据环就是这些刻度连成的实心弧。
 */
const PLACEHOLDER_TICK_LENGTH = RING_STROKE;

/**
 * 扫描中、尚无实时统计时的刻度环占位。
 *
 * 不用「底环 + 空扇段」表达这个状态：空环看起来像「0 张图片」，而实际是「还不知道」。
 * 旋转的刻度环明确表示「在跑」，且与数据环同尺寸同心——第一批统计到达时是原地
 * 从刻度环变成实心环，没有布局跳动。
 */
function ScanningPlaceholder() {
  const t = useT();

  const tickAngle = 360 / PLACEHOLDER_TICKS;
  // 刻度中心线落在环的厚度带中心（RING_RADIUS），长度等于厚度 ⇒ 外沿 110 / 内沿 86
  const tickY = RING_CENTER - RING_RADIUS - PLACEHOLDER_TICK_LENGTH / 2;

  return (
    <s-box padding="base" borderRadius="base" borderWidth="base">
      <s-stack direction="block" gap="base">
        <s-heading>{t("pie.title")}</s-heading>

        <RingRow
          ring={
            <>
              <svg
                width={RING_SIZE}
                height={RING_SIZE}
                viewBox={`0 0 ${RING_SIZE} ${RING_SIZE}`}
                role="img"
                aria-label={t("pie.scan.collectingA11y")}
              >
                {/* 整体旋转靠 CSS 动画（CSS module 里定义）；逐段透明度阶梯让旋转可见 */}
                <g className={styles.placeholderRing}>
                  {Array.from({ length: PLACEHOLDER_TICKS }, (_, index) => (
                    <rect
                      key={index}
                      x={RING_CENTER - PLACEHOLDER_TICK_WIDTH / 2}
                      y={tickY}
                      width={PLACEHOLDER_TICK_WIDTH}
                      height={PLACEHOLDER_TICK_LENGTH}
                      rx={1}
                      fill="var(--p-color-bg-fill-secondary, #e3e4e8)"
                      // 透明度从 0.3 线性升到 0.9，首尾相接的跳变就是拖尾头部
                      opacity={0.3 + (0.6 * index) / PLACEHOLDER_TICKS}
                      transform={`rotate(${tickAngle * index} ${RING_CENTER} ${RING_CENTER})`}
                    />
                  ))}
                </g>
              </svg>

              {/* 环心文案：这里没有数字可报，只说状态；状态已由 svg 的 aria-label 播报 */}
              <div
                aria-hidden="true"
                style={{
                  position: "absolute",
                  inset: 0,
                  display: "flex",
                  flexDirection: "column",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: "0.25rem",
                  textAlign: "center",
                  padding: `${RING_STROKE}px`,
                  boxSizing: "border-box",
                }}
              >
                <span
                  style={{
                    fontSize: "0.875rem",
                    fontWeight: 600,
                    lineHeight: 1.3,
                    color: "var(--p-color-text-secondary, #6d7175)",
                  }}
                >
                  {t("pie.scan.placeholderTitle")}
                </span>
                <span
                  style={{
                    fontSize: "0.75rem",
                    lineHeight: 1.3,
                    color: "var(--p-color-text-secondary, #6d7175)",
                  }}
                >
                  {t("pie.scan.placeholderHint")}
                </span>
              </div>
            </>
          }
          side={
            <s-stack direction="block" gap="small">
              <s-text tone="neutral">
                {t("pie.scan.placeholderSideHint")}
              </s-text>
            </s-stack>
          }
        />
      </s-stack>
    </s-box>
  );
}

/* ---------------------------------------------------------------- */
/*  环形图                                                            */
/* ---------------------------------------------------------------- */

export function ImageStatusRing({
  groups,
  isScanning = false,
  liveScan = null,
}: ImageStatusRingProps) {
  const t = useT();
  const locale = useLocale();

  // 汇总三类数量：缺 Alt（排除装饰性）/ 有 Alt / 装饰性
  const publishedTotals: Record<StatusKey, number> = {
    MISSING_ALT: 0,
    HAS_ALT: 0,
    DECORATIVE: 0,
  };
  for (const group of groups) {
    publishedTotals.MISSING_ALT += group.unprocessed;
    publishedTotals.HAS_ALT += group.hasAlt;
    publishedTotals.DECORATIVE += group.decorative;
  }
  const publishedTotal =
    publishedTotals.MISSING_ALT +
    publishedTotals.HAS_ALT +
    publishedTotals.DECORATIVE;

  // 扫描期直接用本次解析的实时三段计数（逐批增长），不回退到上一次发布结果——
  // 旧分布会让用户误以为本次扫描已经有结论；没有实时数据时由刻度环占位表达「在跑」。
  // 三段在解析阶段就是同一批数据里同时得出的，不必等 publish 才拆分。
  const totals: Record<StatusKey, number> = isScanning
    ? {
        MISSING_ALT: liveScan?.missingAlt ?? 0,
        HAS_ALT: liveScan?.hasAlt ?? 0,
        DECORATIVE: liveScan?.decorative ?? 0,
      }
    : publishedTotals;
  const total = isScanning ? (liveScan?.totalImages ?? 0) : publishedTotal;
  const missingAlt = totals.MISSING_ALT;

  // 扫描中且解析阶段还没产出任何计数：占位刻度环
  if (isScanning && total === 0) {
    return <ScanningPlaceholder />;
  }

  // 已完成扫描但三类全为 0：明确告知没有数据，用空态而不是空环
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

  // 三种状态同一组扇段（缺 Alt / 有 Alt / 装饰性），只是数据源不同：
  // 扫描期取实时计数，结束后取已发布统计。段落顺序与图例顺序恒定。
  const entries: RingEntry[] = STATUS_META.map((meta) => ({
    key: meta.key,
    label: t(meta.labelKey),
    color: meta.color,
    value: totals[meta.key],
  }));

  const segments = buildRingSegments(entries, total);

  const percent = Math.round((missingAlt / total) * 100);

  // 无障碍摘要：结果态拼三类百分比，扫描态只报缺 Alt 与总数
  const summary = segments
    .map((segment) => `${segment.label} ${segment.percent}%`)
    .join(t("common.listSeparator"));

  const ariaLabel = isScanning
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

        <RingRow
          ring={
            <>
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
              </div>
            </>
          }
          side={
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

              {isScanning ? (
                <s-text tone="neutral">{t("pie.scan.liveHint")}</s-text>
              ) : (
                <s-stack direction="inline" gap="small">
                  <s-text tone="neutral">{t("pie.total")}</s-text>
                  <s-text>{formatNumber(total, locale)}</s-text>
                </s-stack>
              )}
            </s-stack>
          }
        />
      </s-stack>
    </s-box>
  );
}
