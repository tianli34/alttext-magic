/**
 * File: app/components/dashboard/IncrementalScanFeedback.tsx
 * Purpose: Dashboard 增量扫描状态反馈卡。
 *          纯展示：折叠态给出一句结论 + 次要计数，展开可看最近 5 条活动明细；
 *          不提供开关、升级引导等操作。未启用增量扫描时不渲染。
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
import styles from "./IncrementalScanFeedback.module.css";

interface IncrementalScanFeedbackProps {
  feedback: IncrementalScanFeedback;
}

/** 整体状态 → 徽标文案与配色 */
const PHASE_META: Record<
  IncrementalScanPhase,
  { label: string; pillClass: string; dotClass: string }
> = {
  SYNCED: {
    label: "已同步",
    pillClass: styles.pillSuccess,
    dotClass: styles.dotSuccess,
  },
  SYNCING: {
    label: "同步中",
    pillClass: styles.pillInfo,
    dotClass: styles.dotInfo,
  },
  PARTIAL_FAILED: {
    label: "部分失败",
    pillClass: styles.pillCaution,
    dotClass: styles.dotCaution,
  },
  IDLE: {
    label: "已开启",
    pillClass: styles.pillNeutral,
    dotClass: styles.dotNeutral,
  },
};

/** 单条成果 → 右侧文案与配色 */
const OUTCOME_META: Record<
  IncrementalActivityOutcome,
  { text: (addedImages: number) => string; className: string }
> = {
  ADDED: {
    text: (added) => `+${added} 张新图`,
    className: styles.outcomeAdded,
  },
  SYNCED: {
    text: () => "已同步，无新图",
    className: styles.outcomeMuted,
  },
  NO_CHANGE: {
    text: () => "无图片变化",
    className: styles.outcomeMuted,
  },
  FAILED: {
    text: () => "同步失败，待重试",
    className: styles.outcomeFailed,
  },
  PROCESSING: {
    text: () => "等待同步",
    className: styles.outcomeProcessing,
  },
};

export function IncrementalScanFeedbackCard({
  feedback,
}: IncrementalScanFeedbackProps) {
  const timezone = useTimezone();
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
      ? "完成后结果会补充到这里"
      : feedback.phase === "IDLE"
        ? "店铺商品或集合图片变动后，结果会显示在这里"
        : null;

  return (
    <div className={styles.card}>
      <div className={styles.header}>
        <div className={styles.titleRow}>
          <span
            className={`${styles.dot} ${phaseMeta.dotClass}`}
            aria-hidden="true"
          />
          <span className={styles.title}>自动增量扫描</span>
          <span className={`${styles.pill} ${phaseMeta.pillClass}`}>
            {phaseMeta.label}
          </span>
        </div>
        {feedback.lastProcessedAt && (
          <span className={styles.meta}>
            最近更新 {formatRelativeTime(feedback.lastProcessedAt, timezone)}
          </span>
        )}
      </div>

      <p className={styles.sentence}>{renderSentence(feedback)}</p>
      {subline && <p className={styles.subline}>{subline}</p>}

      {showChips && (
        <div className={styles.footerRow}>
          {feedback.noChangeCount > 0 && (
            <span className={styles.chip}>
              {feedback.noChangeCount} 次无图片变化
            </span>
          )}
          {feedback.failedCount > 0 && (
            <span className={styles.chip}>
              {feedback.failedCount} 次未完成
            </span>
          )}
          {hasRecent && (
            <button
              type="button"
              className={styles.expandButton}
              aria-expanded={expanded}
              onClick={() => setExpanded((prev) => !prev)}
            >
              {expanded ? "收起" : "展开明细"}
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
            />
          ))}
          <div className={styles.listFooter}>
            <span className={styles.meta}>
              仅显示最近 {feedback.recent.length} 条
            </span>
            <button
              type="button"
              className={styles.expandButton}
              aria-expanded={expanded}
              onClick={() => setExpanded(false)}
            >
              收起
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/** 折叠态主结论句：优先回答「同步了什么、发现了什么」 */
function renderSentence(feedback: IncrementalScanFeedback): ReactNode {
  const { windowHours, phase } = feedback;
  const syncedCount =
    feedback.productSyncCount + feedback.collectionSyncCount;

  if (syncedCount > 0) {
    const parts: ReactNode[] = [];
    if (feedback.productSyncCount > 0) {
      parts.push(
        <Fragment key="product">
          <strong>{feedback.productSyncCount}</strong> 个商品
        </Fragment>,
      );
    }
    if (feedback.collectionSyncCount > 0) {
      parts.push(
        <Fragment key="collection">
          <strong>{feedback.collectionSyncCount}</strong> 个集合
        </Fragment>,
      );
    }

    return (
      <>
        过去 {windowHours} 小时同步了{" "}
        {parts.map((part, index) => (
          <Fragment key={index}>
            {index > 0 && "、"}
            {part}
          </Fragment>
        ))}
        的更新，
        {feedback.newImageCount > 0 ? (
          <>
            发现 <strong>{feedback.newImageCount}</strong> 张新图片。
          </>
        ) : (
          "未发现新图片。"
        )}
        {feedback.syncingCount > 0 && (
          <> 另有 {feedback.syncingCount} 个更新进行中。</>
        )}
      </>
    );
  }

  if (phase === "SYNCING") {
    return (
      <>
        正在同步 <strong>{feedback.syncingCount}</strong> 个更新…
      </>
    );
  }

  if (feedback.noChangeCount > 0) {
    return (
      <>
        过去 {windowHours} 小时检查了{" "}
        <strong>{feedback.noChangeCount}</strong> 次更新，未发现图片变化。
      </>
    );
  }

  if (feedback.failedCount > 0) {
    return (
      <>
        过去 {windowHours} 小时有 <strong>{feedback.failedCount}</strong>{" "}
        次同步未完成，正在自动重试。
      </>
    );
  }

  return "暂无增量记录";
}

/** 单条活动明细 */
function ActivityRow({
  activity,
  timezone,
}: {
  activity: IncrementalScanActivity;
  timezone: string;
}) {
  const outcomeMeta = OUTCOME_META[activity.outcome];
  const typeLabel = activity.resourceType === "PRODUCT" ? "商品" : "集合";
  const title =
    activity.title ?? (activity.resourceType === "PRODUCT" ? "商品更新" : "集合更新");

  return (
    <div className={styles.activityRow}>
      <span className={styles.time}>
        {formatTimeOfDay(activity.occurredAt, timezone)}
      </span>
      <span className={styles.typeTag}>{typeLabel}</span>
      <span className={styles.activityTitle} title={title}>
        {title}
      </span>
      <span className={`${styles.outcome} ${outcomeMeta.className}`}>
        {outcomeMeta.text(activity.addedImages)}
      </span>
    </div>
  );
}
