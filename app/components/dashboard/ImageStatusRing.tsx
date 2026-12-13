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
 * 汇总逻辑收敛在 computeStatusTotals（组件与 Hero 信息胶囊共用同一口径）。
 *
 * 几何计算在 app/lib/ring-geometry.ts（纯函数，可单独验证）；本文件只负责渲染与文案。
 * 视觉层（卡片 / 图例 / 环心排版 / 扇段辉光）在 ImageStatusRing.module.css，
 * 设计令牌（--ad-*）由 DashboardHome 的 .shell 提供。
 */

import type { CSSProperties, ReactNode } from "react";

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
import { ImagesIcon } from "./icons";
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

/**
 * 分组 → 文案 key 的映射（复用设置页的扫描范围文案，保持同一来源同一叫法）。
 * 未登记的 groupType 直接回落显示原始值，不吞数据。
 */
const GROUP_LABEL_KEYS: Partial<Record<string, MessageKey>> = {
  PRODUCT_MEDIA: "settings.scope.PRODUCT_MEDIA",
  FILES: "settings.scope.FILES",
  COLLECTION_IMAGE: "settings.scope.COLLECTION_IMAGE",
  ARTICLE_IMAGE: "settings.scope.ARTICLE_IMAGE",
};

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

/** 三类汇总结果（互斥且互补，total 为三类之和） */
export interface StatusTotals {
  MISSING_ALT: number;
  HAS_ALT: number;
  DECORATIVE: number;
  total: number;
}

/**
 * 汇总三类数量：缺 Alt（排除装饰性）/ 有 Alt / 装饰性。
 *
 * 扫描态取本次解析的实时三段计数（逐批增长），不回退到上一次发布结果——
 * 旧分布会让用户误以为本次扫描已经有结论；没有实时数据时（liveScan 为 null）
 * 三类与 total 均为 0，调用方据此进入占位态而不是展示 0。
 *
 * 组件与 Hero 信息胶囊共用本函数，保证两处数字永远同口径。
 */
export function computeStatusTotals(
  groups: ImageGroupStats[],
  isScanning: boolean,
  liveScan: LiveScanAltStats | null,
): StatusTotals {
  if (isScanning) {
    return {
      MISSING_ALT: liveScan?.missingAlt ?? 0,
      HAS_ALT: liveScan?.hasAlt ?? 0,
      DECORATIVE: liveScan?.decorative ?? 0,
      total: liveScan?.totalImages ?? 0,
    };
  }

  const totals: StatusTotals = {
    MISSING_ALT: 0,
    HAS_ALT: 0,
    DECORATIVE: 0,
    total: 0,
  };
  for (const group of groups) {
    totals.MISSING_ALT += group.unprocessed;
    totals.HAS_ALT += group.hasAlt;
    totals.DECORATIVE += group.decorative;
  }
  totals.total = totals.MISSING_ALT + totals.HAS_ALT + totals.DECORATIVE;
  return totals;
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
    <div className={styles.ringRow}>
      <div
        className={styles.ringWrap}
        style={{ width: RING_SIZE, height: RING_SIZE }}
      >
        {ring}
      </div>
      {side}
    </div>
  );
}

/** 卡片头：标题 + 扫描中时的 LIVE 徽标（占位态与实时态共用） */
function PanelHeader({ live }: { live: boolean }) {
  const t = useT();

  return (
    <div className={styles.panelHeader}>
      <h2 className={styles.panelTitle}>{t("pie.title")}</h2>
      {live && (
        <span className={styles.liveTag}>
          <span className={styles.liveTagDot} aria-hidden="true" />
          {t("dashboard.status.scanning")}
        </span>
      )}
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
    <section className={styles.panel}>
      <PanelHeader live />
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
              {/* 整体旋转靠 CSS 动画（CSS module 里定义）；逐段透明度阶梯让旋转可见。
                  刻度着色为品牌靛蓝的淡染（.tick），表达「品牌在为你工作」 */}
              <g className={styles.placeholderRing}>
                {Array.from({ length: PLACEHOLDER_TICKS }, (_, index) => (
                  <rect
                    key={index}
                    className={styles.tick}
                    x={RING_CENTER - PLACEHOLDER_TICK_WIDTH / 2}
                    y={tickY}
                    width={PLACEHOLDER_TICK_WIDTH}
                    height={PLACEHOLDER_TICK_LENGTH}
                    rx={1}
                    // 透明度从 0.3 线性升到 0.9，首尾相接的跳变就是拖尾头部
                    opacity={0.3 + (0.6 * index) / PLACEHOLDER_TICKS}
                    transform={`rotate(${tickAngle * index} ${RING_CENTER} ${RING_CENTER})`}
                  />
                ))}
              </g>
            </svg>

            {/* 环心文案：这里没有数字可报，只说状态；状态已由 svg 的 aria-label 播报 */}
            <div className={styles.center} aria-hidden="true">
              <span className={styles.phTitle}>
                {t("pie.scan.placeholderTitle")}
              </span>
              <span className={styles.phHint}>
                {t("pie.scan.placeholderHint")}
              </span>
            </div>
          </>
        }
        side={
          <p className={styles.sideHint}>
            {t("pie.scan.placeholderSideHint")}
          </p>
        }
      />
    </section>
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

  // 汇总口径统一走 computeStatusTotals（与 Hero 胶囊共用）
  const totals = computeStatusTotals(groups, isScanning, liveScan);
  const total = totals.total;
  const missingAlt = totals.MISSING_ALT;

  // 扫描中且解析阶段还没产出任何计数：占位刻度环
  if (isScanning && total === 0) {
    return <ScanningPlaceholder />;
  }

  // 已完成扫描但三类全为 0：明确告知没有数据，用空态而不是空环
  if (!isScanning && total === 0) {
    return (
      <section className={styles.panel}>
        <PanelHeader live={false} />
        <div className={styles.emptyState}>
          <span className={styles.emptyIcon} aria-hidden="true">
            <ImagesIcon size={20} />
          </span>
          <p className={styles.emptyText}>{t("pie.empty")}</p>
        </div>
      </section>
    );
  }

  // 三种状态同一组扇段（缺 Alt / 有 Alt / 装饰性），只是数据源不同：
  // 扫描期取实时计数，结束后取已发布统计。段落顺序与图例顺序恒定。
  const entries: RingEntry[] = STATUS_META.map((meta) => ({
    key: meta.key,
    label: t(meta.labelKey),
    color: meta.color,
    value: totals[meta.key as StatusKey],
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
    <section className={styles.panel}>
      <PanelHeader live={isScanning} />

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
              {/* 外缘发丝线：给环一圈极淡的「取景框」，增加完成度 */}
              <circle
                className={styles.ringHalo}
                cx={RING_CENTER}
                cy={RING_CENTER}
                r={RING_RADIUS + RING_STROKE / 2 + 7}
                fill="none"
              />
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
                    className={styles.segment}
                    cx={RING_CENTER}
                    cy={RING_CENTER}
                    r={RING_RADIUS}
                    fill="none"
                    stroke={segment.color}
                    strokeWidth={RING_STROKE}
                    style={
                      { "--seg-color": segment.color } as CSSProperties
                    }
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
                    className={styles.segment}
                    cx={RING_CENTER}
                    cy={RING_CENTER}
                    r={RING_RADIUS}
                    fill="none"
                    stroke={segment.color}
                    strokeWidth={RING_STROKE}
                    transform={`rotate(-90 ${RING_CENTER} ${RING_CENTER})`}
                    style={
                      {
                        strokeDasharray: segment.dashArray,
                        strokeDashoffset: segment.dashOffset,
                        // dash 值变化走过渡：扫描态逐批推进、扫描结束补上另两段都平滑
                        transition:
                          "stroke-dasharray 600ms ease, stroke-dashoffset 600ms ease",
                        "--seg-color": segment.color,
                      } as CSSProperties
                    }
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
            <div className={styles.center} aria-hidden="true">
              <span className={styles.centerLabel}>
                {t("pie.status.missingAlt")}
              </span>
              <span
                className={styles.centerValue}
                style={{ color: MISSING_ALT_COLOR }}
              >
                {t("pie.scan.percent", { percent })}
              </span>
              <span className={styles.centerSub}>
                {t("pie.scan.fraction", {
                  missing: formatNumber(missingAlt, locale),
                  total: formatNumber(total, locale),
                })}
              </span>
            </div>
          </>
        }
        side={
          <div className={styles.legend}>
            {segments.map((segment) => (
              <div key={segment.key} className={styles.legendRow}>
                <span
                  className={styles.legendDot}
                  aria-hidden="true"
                  style={{
                    background: segment.color,
                    boxShadow: `0 0 0 3.5px color-mix(in srgb, ${segment.color} 18%, transparent)`,
                  }}
                />
                <span className={styles.legendLabel}>{segment.label}</span>
                <span className={styles.legendValue}>
                  {t("pie.legendValue", {
                    count: formatNumber(segment.value, locale),
                    percent: segment.percent,
                  })}
                </span>
                {/* 每行一条份额条：与环上弧长同源（percent），扫视即可比较 */}
                <span className={styles.legendBar} aria-hidden="true">
                  <span
                    className={styles.legendBarFill}
                    style={{
                      width: `${segment.percent}%`,
                      background: segment.color,
                    }}
                  />
                </span>
              </div>
            ))}

            <div className={styles.legendFooter}>
              {isScanning ? (
                <span className={styles.legendHint}>
                  {t("pie.scan.liveHint")}
                </span>
              ) : (
                <>
                  <span className={styles.legendTotalLabel}>
                    {t("pie.total")}
                  </span>
                  <strong className={styles.legendTotalValue}>
                    {formatNumber(total, locale)}
                  </strong>
                </>
              )}
            </div>
          </div>
        }
      />

      {/* 按来源明细：卡片底部横向条带（仅结果态——扫描期实时计数没有分组维度）。
          数字口径 = 该分组缺 Alt / 该分组总计，与环形图同源 */}
      {!isScanning && groups.length > 0 && (
        <div className={styles.sourceBlock}>
          <div className={styles.sourceHead}>
            <span className={styles.sourceTitle}>{t("pie.bySource")}</span>
            <span className={styles.sourceHint}>{t("pie.bySourceHint")}</span>
          </div>
          <div className={styles.sourceGrid}>
            {groups.map((group) => {
              const labelKey = GROUP_LABEL_KEYS[group.groupType];
              return (
                <div key={group.groupType} className={styles.sourceRow}>
                  <span className={styles.sourceLabel}>
                    {labelKey ? t(labelKey) : group.groupType}
                  </span>
                  <span className={styles.sourceValue}>
                    <strong>{formatNumber(group.unprocessed, locale)}</strong>
                    <span className={styles.sourceTotal}>
                      {" / "}
                      {formatNumber(group.total, locale)}
                    </span>
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
}
