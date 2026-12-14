/**
 * File: app/components/generation/GenerationFlow.tsx
 * Purpose: 生成触发交互流程组件。
 *          包含预检确认 Modal、生成进度展示浮层、自动写回进度展示浮层、完成汇总 Modal。
 *          生成/写回/启动阶段为左侧固定浮层（无遮罩，停靠在仪表盘左侧留白，不与仪表盘重叠；
 *          任何视口宽度下均保持左侧停靠）；确认与汇总为居中 Modal。
 *          由外部传入 useGenerationFlow 返回值驱动渲染。
 */
import { useLocation, useNavigate } from "react-router";
import type { ReactNode, RefObject } from "react";
import styles from "./GenerationFlow.module.css";
import { buildAppPath } from "../../lib/app-navigation";
import {
  SIDE_PANEL_EDGE_INSET,
  SIDE_PANEL_WIDTH,
} from "../../hooks/useSidePanelRail";
import type {
  GenerationFlowPhase,
  PreflightResult,
  GenerationSummary,
} from "../../hooks/useGenerationFlow";
import type { GenerationProgressData } from "../../hooks/useGenerationSSE";
import type { WritebackProgressData } from "../../hooks/useWritebackSSE";
import type { WritebackTruthDebugEvent } from "../../hooks/useWritebackTruthDebug";
import { shouldShowConfirmAction } from "../../lib/confirm-action";
import { TruthCheckDebugModal } from "./TruthCheckDebugModal";
import { useT } from "../../i18n/provider";
import { RichMessage } from "../../i18n/rich-text";

// ============================================================================
// 类型定义
// ============================================================================

/**
 * 「未知」计数占位符。
 * 生成侧计数（成功/跳过/失败）是派生量而非服务端权威字段，
 * 刷新恢复路径回填失败时该值不存在，必须以此占位，不得兜底成 0。
 */
const UNKNOWN_COUNT_PLACEHOLDER = "—";

interface GenerationFlowProps {
  /** 当前阶段 */
  phase: GenerationFlowPhase;
  /** Preflight 结果 */
  preflightResult: PreflightResult | null;
  /** 总候选数（仅「需生成」部分，写回重试不计入） */
  totalCount: number;
  /** 本次流程随生成一并重试写回的已生成图片数（写回不消耗额度） */
  writebackCandidateCount?: number;
  /** SSE 进度数据 */
  progress: GenerationProgressData | null;
  /** 汇总数据 */
  summary: GenerationSummary | null;
  /** 错误信息 */
  error: string | null;
  /** Preflight 预检进行中 */
  preflightLoading: boolean;
  /** SSE 是否已连接 */
  connected: boolean;
  /** 进度百分比 0-100 */
  percent: number;
  /** 写回 SSE 实时进度数据 */
  writebackProgress: WritebackProgressData | null;
  /** 写回 SSE 是否已连接 */
  writebackConnected: boolean;
  /** 写回进度百分比 0-100 */
  writebackPercent: number;
  /** 写回 SSE 连接错误 */
  writebackError: string | null;
  /** 真值复核调试事件（仅 WRITEBACK_TRUTH_DEBUG=true 时有数据，调试专用） */
  truthDebugEvents: WritebackTruthDebugEvent[];
  /** 真值复核调试 SSE 是否已连接 */
  truthDebugConnected: boolean;
  /** 左侧浮层宽度（px，已按仪表盘左侧可用留白收敛，由 useSidePanelRail 计算） */
  sidePanelWidth?: number;
  /** 浮层元素 ref：供 useSidePanelRail 实测真实右边缘做闭环校正 */
  sidePanelRef?: RefObject<HTMLDivElement | null>;
  /** 确认并启动生成 */
  onConfirmAndStart: () => void;
  /** 取消 */
  onCancel: () => void;
  /** 关闭汇总并刷新列表 */
  onCloseSummary: () => void;
}

// ============================================================================
// 主组件
// ============================================================================

export function GenerationFlow({
  phase,
  preflightResult,
  totalCount,
  writebackCandidateCount = 0,
  progress,
  summary,
  error,
  preflightLoading,
  connected,
  percent,
  writebackProgress,
  writebackConnected,
  writebackPercent,
  writebackError,
  truthDebugEvents,
  truthDebugConnected,
  sidePanelWidth = SIDE_PANEL_WIDTH,
  sidePanelRef,
  onConfirmAndStart,
  onCancel,
  onCloseSummary,
}: GenerationFlowProps) {
  const t = useT();

  if (phase === "IDLE") {
    return null;
  }

  if (phase === "PREFLIGHT_LOADING") {
    return <QuickProcessPrepareModal error={error} onCancel={onCancel} />;
  }

  if (phase === "CONFIRMING") {
    return (
      <ConfirmModal
        preflightResult={preflightResult}
        totalCount={totalCount}
        writebackCandidateCount={writebackCandidateCount}
        error={error}
        preflightLoading={preflightLoading}
        onConfirm={onConfirmAndStart}
        onCancel={onCancel}
      />
    );
  }

  if (phase === "STARTING") {
    return (
      <SidePanel width={sidePanelWidth} panelRef={sidePanelRef}>
        <s-stack direction="block" gap="base">
          <s-heading>{t("flow.starting.title")}</s-heading>
          <s-text tone="neutral">{t("flow.starting.hint")}</s-text>
        </s-stack>
      </SidePanel>
    );
  }

  if (phase === "GENERATING") {
    return (
      <ProgressModal
        totalCount={totalCount}
        progress={progress}
        connected={connected}
        percent={percent}
        error={error}
        width={sidePanelWidth}
        panelRef={sidePanelRef}
      />
    );
  }

  if (phase === "WRITEBACK") {
    return (
      <>
        <WritebackProgressView
          progress={writebackProgress}
          connected={writebackConnected}
          percent={writebackPercent}
          error={writebackError}
          width={sidePanelWidth}
          panelRef={sidePanelRef}
        />
        {/* 调试弹窗：实时展示写回链路的真值复核结果（无事件/已关闭/开关关闭时不渲染） */}
        <TruthCheckDebugModal events={truthDebugEvents} connected={truthDebugConnected} />
      </>
    );
  }

  if (phase === "SUMMARY") {
    return (
      <SummaryModal
        summary={summary}
        onClose={onCloseSummary}
      />
    );
  }

  return null;
}

// ============================================================================
// 左侧浮层容器（启动/生成/写回进度：无遮罩，停靠在仪表盘左侧留白）
// ============================================================================

interface SidePanelProps {
  /** 浮层宽度（px），已按仪表盘左侧可用留白收敛 */
  width: number;
  /** 浮层元素 ref（供调用方实测真实右边缘做闭环校正） */
  panelRef?: RefObject<HTMLDivElement | null>;
  children: ReactNode;
}

function SidePanel({ width, panelRef, children }: SidePanelProps) {
  return (
    <div
      ref={panelRef}
      className={styles.sidePanel}
      style={{ left: SIDE_PANEL_EDGE_INSET, width }}
    >
      {children}
    </div>
  );
}

// ============================================================================
// 一键处理准备 Modal（统计候选 ID 期间的占位弹窗；统计失败/无候选时展示错误）
// ============================================================================

interface QuickProcessPrepareModalProps {
  /** 统计失败或无候选时的错误信息（null 表示仍在统计中） */
  error: string | null;
  /** 关闭弹窗（回到 IDLE） */
  onCancel: () => void;
}

function QuickProcessPrepareModal({ error, onCancel }: QuickProcessPrepareModalProps) {
  const t = useT();

  // 统计进行中不提供关闭入口：避免关闭后请求返回再次拉起弹窗造成状态混乱
  if (!error) {
    return (
      <div className={styles.overlay}>
        <div className={styles.modal}>
          <s-stack direction="block" gap="base">
            <s-heading>{t("flow.quickProcess.title")}</s-heading>
            <s-text tone="neutral">{t("flow.quickProcess.counting")}</s-text>
          </s-stack>
        </div>
      </div>
    );
  }

  return (
    // role="presentation"：遮罩只是鼠标端「点外部关闭」的便利，不承载交互语义；
    // 键盘用户经由弹窗内真实的「关闭」按钮退出
    <div className={styles.overlay} role="presentation" onClick={onCancel}>
      <div
        className={styles.modal}
        role="presentation"
        onClick={(e) => e.stopPropagation()}
      >
        <s-stack direction="block" gap="base">
          <s-heading>{t("flow.quickProcess.title")}</s-heading>
          <s-box padding="base" borderRadius="base" background="strong">
            <s-text tone="critical">{error}</s-text>
          </s-box>
          <div className={styles.actions}>
            <s-button
              variant="secondary"
              accessibilityLabel={t("common.close")}
              onClick={onCancel}
            >
              {t("common.close")}
            </s-button>
          </div>
        </s-stack>
      </div>
    </div>
  );
}

// ============================================================================
// 预检确认 Modal
// ============================================================================

interface ConfirmModalProps {
  preflightResult: PreflightResult | null;
  totalCount: number;
  writebackCandidateCount: number;
  error: string | null;
  preflightLoading: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

function ConfirmModal({
  preflightResult,
  totalCount,
  writebackCandidateCount,
  error,
  preflightLoading,
  onConfirm,
  onCancel,
}: ConfirmModalProps) {
  const t = useT();
  const location = useLocation();
  const navigate = useNavigate();
  const enough = preflightResult?.enough ?? false;
  const currentPlan = preflightResult?.currentPlan ?? "FREE";
  const isMaxPlan = currentPlan === "MAX";
  /**
   * 纯写回重试：没有需要生成的图片，也就没有额度预检与额度说明。
   * 该弹窗此时只在写回启动失败后出现（成功则直接进写回进度），
   * 因此文案按「重试写回」呈现，避免出现「为 0 张图片生成 Alt Text」。
   */
  const isWritebackOnly = totalCount === 0;

  /**
   * 主操作按钮的呈现时机：**预检结果落地前不渲染「生成」**。
   *
   * 打开确认弹窗即发起额度预检（preflight），结果返回前额度是否足够未知。
   * 若此时就渲染「生成」，额度不足的用户会看到按钮先出现、再被「余额不足」卡片
   * 挤掉——一个闪现的、点了也只会由后端返回 409 再落回同一张引导卡的可点击按钮。
   * 判定规则与理由见 app/lib/confirm-action.ts（有单元测试锁定）。
   */
  const showPrimaryAction = shouldShowConfirmAction({
    isWritebackOnly,
    enough: preflightResult === null ? null : enough,
    preflightLoading,
  });

  const handleUpgrade = () => {
    navigate(buildAppPath("/app/billing", location.search));
  };

  return (
    // role="presentation" 同上：遮罩/容器只做点击穿透，键盘用户走「取消」按钮
    <div className={styles.overlay} role="presentation" onClick={onCancel}>
      <div
        className={styles.modal}
        role="presentation"
        onClick={(e) => e.stopPropagation()}
      >
        <s-stack direction="block" gap="base">
          <s-heading>
            {isWritebackOnly
              ? t("flow.confirm.writebackHeading")
              : t("flow.confirm.generateHeading")}
          </s-heading>

          {isWritebackOnly ? (
            <s-text>
              <RichMessage
                text={t("flow.confirm.writebackOnlyBody", {
                  count: writebackCandidateCount,
                })}
              />
            </s-text>
          ) : (
            <>
              <s-text>
                <RichMessage
                  text={t("flow.confirm.generateBody", { count: totalCount })}
                />
              </s-text>

              {/* 已生成、只差写回的图片：随生成一并重试，不额外消耗额度 */}
              {writebackCandidateCount > 0 && (
                <s-text tone="neutral">
                  <RichMessage
                    text={t("flow.confirm.extraWriteback", {
                      count: writebackCandidateCount,
                    })}
                  />
                </s-text>
              )}
            </>
          )}

          {/* 预检进行中提示（仅生成流程有额度预检） */}
          {!isWritebackOnly && preflightLoading && (
            <s-text tone="neutral">{t("flow.confirm.checkingQuota")}</s-text>
          )}

          {/* 当前额度 */}
          {!isWritebackOnly && preflightResult && (
            <s-text>
              <RichMessage
                text={t("flow.confirm.currentQuota", {
                  remaining: preflightResult.totalRemaining,
                })}
              />
            </s-text>
          )}

          {/* 额度不足警告与引导 */}
          {!isWritebackOnly && preflightResult && !enough && (
            <s-box padding="base" borderRadius="base" background="strong">
              <s-stack direction="block" gap="base">
                <s-stack direction="inline" gap="small">
                  <s-heading>{t("flow.confirm.insufficientHeading")}</s-heading>
                </s-stack>
                <s-text tone="critical">
                  <RichMessage
                    text={t("flow.confirm.insufficientBody", {
                      remaining: preflightResult.totalRemaining,
                      count: totalCount,
                    })}
                  />
                </s-text>
                
                <s-stack direction="inline" gap="small">
                  {!isMaxPlan && (
                    <s-button
                      variant="primary"
                      accessibilityLabel={t("flow.confirm.upgrade")}
                      onClick={handleUpgrade}
                    >
                      {t("flow.confirm.upgrade")}
                    </s-button>
                  )}
                </s-stack>
                {!isMaxPlan && (
                  <s-text tone="neutral">
                    {t("flow.confirm.upgradeHint")}
                  </s-text>
                )}
              </s-stack>
            </s-box>
          )}

          {/* 错误信息 */}
          {error && (
            <s-box padding="base" borderRadius="base" background="strong">
              <s-text tone="critical">{error}</s-text>
            </s-box>
          )}

          {/* 操作按钮 */}
          <div className={styles.actions}>
            <s-button
              variant="secondary"
              accessibilityLabel={t("common.cancel")}
              onClick={onCancel}
            >
              {t("common.cancel")}
            </s-button>
            {showPrimaryAction && (
              <s-button
                variant="primary"
                accessibilityLabel={
                  isWritebackOnly
                    ? t("flow.confirm.actionRetryWriteback")
                    : t("flow.confirm.actionGenerate")
                }
                onClick={onConfirm}
              >
                {isWritebackOnly
                  ? t("flow.confirm.actionRetryWriteback")
                  : t("flow.confirm.actionGenerate")}
              </s-button>
            )}
          </div>
        </s-stack>
      </div>
    </div>
  );
}

// ============================================================================
// 进度展示 Modal
// ============================================================================

interface ProgressModalProps {
  totalCount: number;
  progress: GenerationProgressData | null;
  connected: boolean;
  percent: number;
  error: string | null;
  /** 浮层宽度（px） */
  width: number;
  /** 浮层元素 ref（供调用方实测真实右边缘做闭环校正） */
  panelRef?: RefObject<HTMLDivElement | null>;
}

function ProgressModal({
  totalCount,
  progress,
  connected,
  percent,
  error,
  width,
  panelRef,
}: ProgressModalProps) {
  const t = useT();
  const current = progress?.current ?? 0;
  const total = progress?.total ?? totalCount;

  return (
    <SidePanel width={width} panelRef={panelRef}>
      <s-stack direction="block" gap="base">
        <s-heading>{t("flow.generating.title")}</s-heading>

        {/* 进度条 */}
        <div className={styles.progressContainer}>
          <div className={styles.progressBarTrack}>
            <div
              className={`${styles.progressBarFill} ${
                percent >= 100 ? styles.progressBarFillComplete : ""
              }`}
              style={{ width: `${Math.max(0, Math.min(100, percent))}%` }}
            />
          </div>
          <div className={styles.progressCount}>
            <s-text tone="neutral">
              {connected ? t("flow.connected") : t("flow.connecting")}
            </s-text>
            <s-text>
              {t("flow.progressCount", { done: current, total })}
            </s-text>
          </div>
        </div>

        {/* 失败计数 */}
        {progress && progress.failed > 0 && (
          <s-text tone="critical">
            {t("flow.generating.failed", { count: progress.failed })}
          </s-text>
        )}

        {/* 跳过计数 */}
        {progress && progress.skipped > 0 && (
          <s-text tone="caution">
            {t("flow.generating.skipped", { count: progress.skipped })}
          </s-text>
        )}

        {/* 错误信息 */}
        {error && (
          <s-box padding="base" borderRadius="base" background="strong">
            <s-text tone="critical">{error}</s-text>
          </s-box>
        )}

        {/* 处理中提示 */}
        {!error && percent < 100 && (
          <s-text tone="neutral">
            {t("flow.generating.hint")}
          </s-text>
        )}
      </s-stack>
    </SidePanel>
  );
}

// ============================================================================
// 自动写回进度展示
// ============================================================================

interface WritebackProgressViewProps {
  progress: WritebackProgressData | null;
  connected: boolean;
  percent: number;
  error: string | null;
  /** 浮层宽度（px） */
  width: number;
  /** 浮层元素 ref（供调用方实测真实右边缘做闭环校正） */
  panelRef?: RefObject<HTMLDivElement | null>;
}

function WritebackProgressView({
  progress,
  connected,
  percent,
  error,
  width,
  panelRef,
}: WritebackProgressViewProps) {
  const t = useT();
  const total = progress?.total ?? 0;
  const done = (progress?.success ?? 0) + (progress?.fail ?? 0) + (progress?.skip ?? 0);

  return (
    <SidePanel width={width} panelRef={panelRef}>
      <s-stack direction="block" gap="base">
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <s-heading>{t("flow.writeback.title")}</s-heading>
          <s-box padding="small" borderRadius="base" background="subdued">
            <s-text tone="success">{t("flow.writeback.alignedBadge")}</s-text>
          </s-box>
        </div>

        {/* 进度条 */}
        <div className={styles.progressContainer}>
          <div className={styles.progressBarTrack}>
            <div
              className={`${styles.progressBarFill} ${
                percent >= 100 ? styles.progressBarFillComplete : ""
              }`}
              style={{ width: `${Math.max(0, Math.min(100, percent))}%` }}
            />
          </div>
          <div className={styles.progressCount}>
            <s-text tone="neutral">
              {connected ? t("flow.connected") : t("flow.connecting")}
            </s-text>
            <s-text>
              {t("flow.progressCount", { done, total })}
            </s-text>
          </div>
        </div>

        {/* 成功计数 */}
        {progress && progress.success > 0 && (
          <s-text tone="success">
            {t("flow.writeback.success", { count: progress.success })}
          </s-text>
        )}

        {/* 失败计数 */}
        {progress && progress.fail > 0 && (
          <s-text tone="critical">
            {t("flow.writeback.failed", { count: progress.fail })}
          </s-text>
        )}

        {/* 跳过计数 */}
        {progress && progress.skip > 0 && (
          <s-text tone="caution">
            {t("flow.writeback.skipped", { count: progress.skip })}
          </s-text>
        )}

        {/* 错误信息 */}
        {error && (
          <s-box padding="base" borderRadius="base" background="strong">
            <s-text tone="critical">{error}</s-text>
          </s-box>
        )}

        {/* 处理中提示 */}
        {!error && percent < 100 && (
          <s-text tone="neutral">
            {t("flow.writeback.hint")}
          </s-text>
        )}
      </s-stack>
    </SidePanel>
  );
}

// ============================================================================
// 完成汇总 Modal
// ============================================================================

interface SummaryModalProps {
  summary: GenerationSummary | null;
  onClose: () => void;
}

function SummaryModal({ summary, onClose }: SummaryModalProps) {
  const t = useT();
  const location = useLocation();
  const navigate = useNavigate();
  // 生成计数为派生量：刷新恢复路径回填失败时为 null，必须以占位符呈现，
  // 不得兜底成 0（否则会出现「生成成功 0 / 写回成功 94」这种自相矛盾的汇总）
  const succeeded = summary?.succeeded ?? null;
  const skipped = summary?.skipped ?? null;
  const failed = summary?.failed ?? null;
  // 「仅写回」的一键处理（无生成候选）全程没有生成阶段：生成侧三项本就不存在，
  // 既不渲染生成结果卡片，也不显示「计数未能取得」提示
  const generationRan = summary?.generationRan ?? true;
  const generationCountUnknown =
    generationRan && (succeeded === null || skipped === null || failed === null);
  const writeback = summary?.writeback ?? null;
  const writebackError = summary?.writebackError ?? null;
  // 未运行生成阶段时不以生成侧计数判定成败：那三项恒为 null，
  // 若沿用原判定，写回全部成功的「仅写回」流程会被拖成「已结束」
  const generationAllSuccess = !generationRan || (failed === 0 && skipped === 0);
  const allSuccess =
    generationAllSuccess && !writebackError && (writeback === null || writeback.fail === 0);
  const heading = allSuccess
    ? generationRan
      ? t("flow.summary.generationDone")
      : t("flow.summary.writebackDone")
    : generationRan
      ? t("flow.summary.generationEnded")
      : t("flow.summary.writebackEnded");

  const handleViewHistory = () => {
    navigate(buildAppPath("/app/history", location.search));
  };

  return (
    <div className={styles.overlay}>
      <div className={styles.modal}>
        <s-stack direction="block" gap="base">
          <div className={styles.modalHeader}>
            <s-heading>{heading}</s-heading>
            <button
              type="button"
              className={styles.closeButton}
              onClick={onClose}
              aria-label={t("common.close")}
              title={t("common.close")}
            >
              ×
            </button>
          </div>

          {/* 生成汇总统计卡片（仅写回的一键处理没有生成阶段，整段不渲染） */}
          {generationRan && (
            <>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                <s-text tone="neutral">{t("flow.summary.generationResult")}</s-text>
                <s-box padding="small" borderRadius="base" background="subdued">
                  <s-text tone="success">{t("flow.summary.countAlignedBadge")}</s-text>
                </s-box>
              </div>
              <div className={styles.summaryStats}>
                <div className={`${styles.statCard} ${styles.statCardSuccess}`}>
                  <span className={`${styles.statNumber} ${styles.statNumberSuccess}`}>
                    {succeeded ?? UNKNOWN_COUNT_PLACEHOLDER}
                  </span>
                  <span className={styles.statLabel}>{t("flow.summary.stat.succeeded")}</span>
                </div>
                <div className={`${styles.statCard} ${styles.statCardCaution}`}>
                  <span className={`${styles.statNumber} ${styles.statNumberCaution}`}>
                    {skipped ?? UNKNOWN_COUNT_PLACEHOLDER}
                  </span>
                  <span className={styles.statLabel}>{t("flow.summary.stat.skipped")}</span>
                </div>
                <div className={`${styles.statCard} ${styles.statCardCritical}`}>
                  <span className={`${styles.statNumber} ${styles.statNumberCritical}`}>
                    {failed ?? UNKNOWN_COUNT_PLACEHOLDER}
                  </span>
                  <span className={styles.statLabel}>{t("flow.summary.stat.failed")}</span>
                </div>
              </div>

              {/* 计数未知提示：刷新恢复路径回填失败时，生成侧计数以占位符呈现，明确标注而非显示 0 */}
              {generationCountUnknown && (
                <s-text tone="neutral">
                  {t("flow.summary.countUnknown", { placeholder: UNKNOWN_COUNT_PLACEHOLDER })}
                </s-text>
              )}
            </>
          )}

          {/* 自动写回结果 */}
          {writeback ? (
            <>
              <s-text tone="neutral">{t("flow.summary.writebackResult")}</s-text>
              <div className={styles.summaryStats}>
                <div className={`${styles.statCard} ${styles.statCardSuccess}`}>
                  <span className={`${styles.statNumber} ${styles.statNumberSuccess}`}>
                    {writeback.success}
                  </span>
                  <span className={styles.statLabel}>
                    {t("flow.summary.stat.writebackSuccess")}
                  </span>
                </div>
                <div className={`${styles.statCard} ${styles.statCardCaution}`}>
                  <span className={`${styles.statNumber} ${styles.statNumberCaution}`}>
                    {writeback.skip}
                  </span>
                  <span className={styles.statLabel}>{t("flow.summary.stat.skipped")}</span>
                </div>
                <div className={`${styles.statCard} ${styles.statCardCritical}`}>
                  <span className={`${styles.statNumber} ${styles.statNumberCritical}`}>
                    {writeback.fail}
                  </span>
                  <span className={styles.statLabel}>
                    {t("flow.summary.stat.writebackFailed")}
                  </span>
                </div>
              </div>
            </>
          ) : writebackError ? (
            <s-text tone="critical">
              {t("flow.summary.writebackNotStarted", { error: writebackError })}
            </s-text>
          ) : (
            <s-text tone="neutral">
              {t("flow.summary.noWritebackNeeded")}
            </s-text>
          )}

          {/* 失败提示 */}
          {(failed ?? 0) > 0 && (
            <s-text tone="neutral">
              {t("flow.summary.retryHint")}
            </s-text>
          )}
          {writeback && writeback.fail > 0 && (
            <s-text tone="neutral">
              {t("flow.summary.historyHint")}
            </s-text>
          )}

          {/* 操作按钮 */}
          <div className={styles.actions}>
            <s-button
              variant="secondary"
              accessibilityLabel={t("flow.summary.backToCandidates")}
              onClick={onClose}
            >
              {t("flow.summary.backToCandidates")}
            </s-button>
            <s-button
              variant="primary"
              accessibilityLabel={t("flow.summary.viewHistory")}
              onClick={handleViewHistory}
            >
              {t("flow.summary.viewHistory")}
            </s-button>
          </div>
        </s-stack>
      </div>
    </div>
  );
}
