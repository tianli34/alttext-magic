/**
 * File: app/components/dashboard/QuotaSummary.tsx
 * Purpose: Dashboard 当前额度卡片（主栅格右列）。
 *          从 /api/billing/summary 获取真实数据，以「大数字 + 本期份额条 +
 *          计费入口」的卡片形态呈现。三种状态：
 *          - 加载中：渲染等高骨架占位，保证主栅格首帧即为两列、数据到达不回流；
 *          - 接口异常：沿用「静默不渲染」策略（不留错误占位，栅格由
 *            DashboardHome 的 :has() 规则退回单列，避免右侧留洞）；
 *          - 正常：额度大数字 + 本期包含额度份额条 + 计费详情入口。
 */
import { useLocation } from "react-router";
import { useBillingSummary } from "../../hooks/useBillingSummary";
import { buildAppPath } from "../../lib/app-navigation";
import { formatNumber } from "../../lib/format";
import { useLocale, useT } from "../../i18n/provider";
import { ArrowRightIcon, GaugeIcon } from "./icons";
import styles from "./QuotaSummary.module.css";

export function QuotaSummary() {
  const { data, loading, error } = useBillingSummary();
  const location = useLocation();
  const t = useT();
  const locale = useLocale();

  // 接口异常：静默缺席（与历史行为一致）
  if (error) {
    return null;
  }

  // 加载中（或数据未到）：等高骨架，保持栅格两列不回流
  if (loading || !data) {
    return (
      <section className={styles.slot} data-quota-slot aria-busy="true">
        <div className={`${styles.skeletonLine} ${styles.skeletonLabel}`} />
        <div className={`${styles.skeletonLine} ${styles.skeletonValue}`} />
        <div className={`${styles.skeletonLine} ${styles.skeletonMeter}`} />
      </section>
    );
  }

  // 本期份额条：included 桶（发放总量为分母）；发放总量为 0 时不渲染份额条
  const meterPercent =
    data.includedGranted > 0
      ? Math.max(
          0,
          Math.min(
            100,
            Math.round((data.includedRemaining / data.includedGranted) * 100),
          ),
        )
      : null;
  const meterCaption = t("quota.meterCaption", {
    remaining: formatNumber(data.includedRemaining, locale),
    granted: formatNumber(data.includedGranted, locale),
  });

  return (
    <section className={styles.slot} data-quota-slot>
      <div className={styles.header}>
        <span className={styles.icon} aria-hidden="true">
          <GaugeIcon size={15} />
        </span>
        <span className={styles.label}>{t("quota.current")}</span>
      </div>

      <strong className={styles.value}>
        {formatNumber(data.totalRemaining, locale)}
      </strong>

      {meterPercent !== null && (
        <>
          <div
            className={styles.meter}
            role="img"
            aria-label={meterCaption}
          >
            <div
              className={styles.meterFill}
              style={{ width: `${meterPercent}%` }}
            />
          </div>
          <p className={styles.meterCaption}>{meterCaption}</p>
        </>
      )}

      <a
        className={styles.link}
        href={buildAppPath("/app/billing", location.search)}
      >
        {t("quota.details")}
        <ArrowRightIcon size={13} />
      </a>
    </section>
  );
}
