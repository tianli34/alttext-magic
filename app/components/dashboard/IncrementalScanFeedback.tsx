/**
 * File: app/components/dashboard/IncrementalScanFeedback.tsx
 * Purpose: Dashboard 增量扫描状态反馈卡。
 *          纯展示：折叠态给出一句结论 + 次要计数，展开可看最近 5 条活动明细；
 *          不提供开关、升级引导等操作。未启用增量扫描时不渲染。
 *          文案全部走 i18n，句中的数字用 CountFragment 单独高亮，保证翻译后语序仍成立。
 */
import { Fragment, useState, type ReactNode } from "react";
import type {
  IncrementalActivityOutcome,
  IncrementalScanActivity,
  IncrementalScanFeedback,
  IncrementalScanPhase,
} from "../../../shared/incremental-scan.types";
import { formatRelativeTime, formatTimeOfDay } from "../../lib/format";
import { useTimezone } from "../../lib/timezone";
import { useLocale, useT } from "../../i18n/provider";
import type { Translator } from "../../i18n";
import type { Locale } from "../../i18n/locales";
import type { MessageKey } from "../../i18n/messages/zh-CN";
import styles from "./IncrementalScanFeedback.module.css";

interface IncrementalScanFeedbackProps {
  feedback: IncrementalScanFeedback;
}

/** 整体状态 → 徽标文案（i18n key）与配色 */
const PHASE_META: Record<
  IncrementalScanPhase,
  {
    labelKey: MessageKey;
    pillClass: string;
    dotClass: string;
    accentClass: string;
  }
> = {
  SYNCED: {
    labelKey: "incremental.phase.synced",
    pillClass: styles.pillSuccess,
    dotClass: styles.dotSuccess,
    accentClass: styles.accentSynced,
  },
  SYNCING: {
    labelKey: "incremental.phase.syncing",
    pillClass: styles.pillInfo,
    dotClass: styles.dotInfo,
    accentClass: styles.accentSyncing,
  },
  PARTIAL_FAILED: {
    labelKey: "incremental.phase.partialFailed",
    pillClass: styles.pillCaution,
    dotClass: styles.dotCaution,
    accentClass: styles.accentPartialFailed,
  },
  IDLE: {
    labelKey: "incremental.phase.idle",
    pillClass: styles.pillNeutral,
    dotClass: styles.dotNeutral,
    accentClass: styles.accentIdle,
  },
};

/** 单条成果 → 右侧文案（i18n key）与配色 */
const OUTCOME_META: Record<
  IncrementalActivityOutcome,
  { textKey: MessageKey; className: string }
> = {
  ADDED: {
    textKey: "incremental.outcome.added",
    className: styles.outcomeAdded,
  },
  SYNCED: {
    textKey: "incremental.outcome.synced",
    className: styles.outcomeMuted,
  },
  NO_CHANGE: {
    textKey: "incremental.outcome.noChange",
    className: styles.outcomeMuted,
  },
  FAILED: {
    textKey: "incremental.outcome.failed",
    className: styles.outcomeFailed,
  },
  PROCESSING: {
    textKey: "incremental.outcome.processing",
    className: styles.outcomeProcessing,
  },
};

/**
 * 把「{count} 个商品」这类模板渲染成「<strong>数字</strong> + 其余文字」。
 * 模板本身不传 count 求值，所以 {count} 占位符会原样保留，用于定位高亮位置；
 * 这样无论目标语言把数字放在句首还是句尾，高亮都只落在数字上。
 */
function CountFragment({ template, count }: { template: string; count: number }) {
  const [before, after] = template.split("{count}");
  return (
    <>
      {before}
      <strong>{count}</strong>
      {after ?? ""}
    </>
  );
}

export function IncrementalScanFeedbackCard({
  feedback,
}: IncrementalScanFeedbackProps) {
  const timezone = useTimezone();
  const locale = useLocale();
  const t = useT();
  const [expanded, setExpanded] = useState(false);

  // Free 计划 / 未启用：整块不渲染，避免退化为升级引导
  if (!feedback.enabled) {
    return null;
  }

  const phaseMeta = PHASE_META[feedback.phase];
  const hasRecent = feedback.recent.length > 0;
  const showChips =
    hasRecent || feedback.noChangeCount > 0 || feedback.failedCount > 0;

  const subline =
    feedback.phase === "SYNCING"
      ? t("incremental.subline.syncing")
      : feedback.phase === "IDLE"
        ? t("incremental.subline.idle")
        : null;

  return (
    <div className={`${styles.card} ${phaseMeta.accentClass}`}>
      <div className={styles.header}>
        <div className={styles.titleRow}>
          <span
            className={`${styles.dot} ${phaseMeta.dotClass}`}
            aria-hidden="true"
          />
          <span className={styles.title}>{t("incremental.title")}</span>
          <span className={`${styles.pill} ${phaseMeta.pillClass}`}>
            {t(phaseMeta.labelKey)}
          </span>
        </div>
        {feedback.lastProcessedAt && (
          <span className={styles.meta}>
            {t("incremental.updatedAt", {
              time: formatRelativeTime(feedback.lastProcessedAt, timezone, locale),
            })}
          </span>
        )}
      </div>

      <p className={styles.sentence}>{renderSentence(feedback, t)}</p>
      {subline && <p className={styles.subline}>{subline}</p>}

      {showChips && (
        <div className={styles.footerRow}>
          {feedback.noChangeCount > 0 && (
            <span className={styles.chip}>
              {t("incremental.chip.noChange", { count: feedback.noChangeCount })}
            </span>
          )}
          {feedback.failedCount > 0 && (
            <span className={styles.chip}>
              {t("incremental.chip.failed", { count: feedback.failedCount })}
            </span>
          )}
          {hasRecent && (
            <button
              type="button"
              className={styles.expandButton}
              aria-expanded={expanded}
              onClick={() => setExpanded((prev) => !prev)}
            >
              {expanded ? t("common.collapse") : t("incremental.expand")}
            </button>
          )}
        </div>
      )}

      {expanded && hasRecent && (
        <div className={styles.activityList}>
          {feedback.recent.map((activity) => (
            <ActivityRow
              key={activity.id}
              activity={activity}
              timezone={timezone}
              locale={locale}
              t={t}
            />
          ))}
          <div className={styles.listFooter}>
            <span className={styles.meta}>
              {t("incremental.showingRecent", { count: feedback.recent.length })}
            </span>
            <button
              type="button"
              className={styles.expandButton}
              aria-expanded={expanded}
              onClick={() => setExpanded(false)}
            >
              {t("common.collapse")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/** 折叠态主结论句：优先回答「同步了什么、发现了什么」 */
function renderSentence(
  feedback: IncrementalScanFeedback,
  t: Translator,
): ReactNode {
  const { windowHours, phase } = feedback;
  const syncedCount =
    feedback.productSyncCount + feedback.collectionSyncCount;

  if (syncedCount > 0) {
    const parts: ReactNode[] = [];
    if (feedback.productSyncCount > 0) {
      parts.push(
        <CountFragment
          key="product"
          template={t("incremental.sentence.productCount")}
          count={feedback.productSyncCount}
        />,
      );
    }
    if (feedback.collectionSyncCount > 0) {
      parts.push(
        <CountFragment
          key="collection"
          template={t("incremental.sentence.collectionCount")}
          count={feedback.collectionSyncCount}
        />,
      );
    }

    return (
      <>
        {t("incremental.sentence.syncedPrefix", { hours: windowHours })}{" "}
        {parts.map((part, index) => (
          <Fragment key={index}>
            {index > 0 && t("incremental.sentence.join")}
            {part}
          </Fragment>
        ))}
        {feedback.newImageCount > 0
          ? t("incremental.sentence.syncedSuffixNew", {
              count: feedback.newImageCount,
            })
          : t("incremental.sentence.syncedSuffixNone")}
        {feedback.syncingCount > 0 && (
          <> {t("incremental.sentence.syncingMore", { count: feedback.syncingCount })}</>
        )}
      </>
    );
  }

  if (phase === "SYNCING") {
    return <CountFragment
      template={t("incremental.sentence.syncing")}
      count={feedback.syncingCount}
    />;
  }

  if (feedback.noChangeCount > 0) {
    return (
      <CountFragment
        template={t("incremental.sentence.noChange", { hours: windowHours })}
        count={feedback.noChangeCount}
      />
    );
  }

  if (feedback.failedCount > 0) {
    return (
      <CountFragment
        template={t("incremental.sentence.failed", { hours: windowHours })}
        count={feedback.failedCount}
      />
    );
  }

  return t("incremental.sentence.empty");
}

/** 单条活动明细 */
function ActivityRow({
  activity,
  timezone,
  locale,
  t,
}: {
  activity: IncrementalScanActivity;
  timezone: string;
  locale: Locale;
  t: Translator;
}) {
  const outcomeMeta = OUTCOME_META[activity.outcome];
  const typeLabel =
    activity.resourceType === "PRODUCT"
      ? t("incremental.resource.product")
      : t("incremental.resource.collection");
  const fallbackTitle =
    activity.resourceType === "PRODUCT"
      ? t("incremental.resourceUpdate.product")
      : t("incremental.resourceUpdate.collection");
  const title = activity.title ?? fallbackTitle;

  return (
    <div className={styles.activityRow}>
      <span className={styles.time}>
        {formatTimeOfDay(activity.occurredAt, timezone, locale)}
      </span>
      <span className={styles.typeTag}>{typeLabel}</span>
      <span className={styles.activityTitle} title={title}>
        {title}
      </span>
      <span className={`${styles.outcome} ${outcomeMeta.className}`}>
        {t(outcomeMeta.textKey, { count: activity.addedImages })}
      </span>
    </div>
  );
}
