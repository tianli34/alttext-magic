/**
 * File: app/components/dashboard/ScanProgressFloat.tsx
 * Purpose: 扫描进度浮窗组件（右下角固定，可最小化）。
 *          替代原独立进度页，在 Dashboard 上实时展示扫描进度、
 *          task 粒度状态、异常提示、停止扫描与重新扫描操作。
 *          整合 SSE 实时推送 + scan/status 刷新恢复（复用 useBatchProgress）。
 */
import { useState } from "react";
import { useBatchProgress } from "../../hooks/useBatchProgress";
import { ProgressBar } from "../common/ProgressBar";
import styles from "./ScanProgressFloat.module.css";
import { useLocale, useT } from "../../i18n/provider";
import { formatNumber } from "../../lib/format";
import type { Translator } from "../../i18n";
import type { MessageKey } from "../../i18n/messages/zh-CN";

interface ScanProgressFloatProps {
  /** 扫描任务 ID */
  scanJobId: string;
  /** 关闭浮窗回调（终态时可用） */
  onClose: () => void;
  /** 重新扫描回调，参数为新的 scanJobId */
  onRescan: (newScanJobId: string) => void;
  /** 扫描到达终态回调（同一任务仅触发一次，用于同步 Dashboard 统计与图表） */
  onTerminal?: () => void;
}

/** 资源类型 → 字典 key；未知类型直接显示原始码 */
const RESOURCE_LABEL_KEYS: Readonly<Record<string, MessageKey>> = {
  PRODUCT_MEDIA: "scan.resource.PRODUCT_MEDIA",
  FILES: "scan.resource.FILES",
  COLLECTION_IMAGE: "scan.resource.COLLECTION_IMAGE",
  ARTICLE_IMAGE: "scan.resource.ARTICLE_IMAGE",
};

/** 阶段码 → 字典 key；服务端出现新阶段码时回退显示原始码，不为翻译阻塞展示 */
const PHASE_LABEL_KEYS: Readonly<Record<string, MessageKey>> = {
  started: "scan.phase.started",
  bulk_submitted: "scan.phase.bulk_submitted",
  parsing: "scan.phase.parsing",
  derive: "scan.phase.derive",
  publish: "scan.phase.publish",
  done: "scan.phase.done",
  failed: "scan.phase.failed",
  unknown: "scan.phase.unknown",
};

/**
 * 剩余时间文案：粒度由展示层决定（不足 1 分钟 / N 分钟 / N 小时 M 分钟）。
 * Hook 只提供原始秒数，避免把「约 4 分钟」这类措辞写死在某一种语言里。
 */
function formatEtaLabel(t: Translator, etaSeconds: number | null): string {
  if (etaSeconds === null || etaSeconds <= 0) return "";
  if (etaSeconds < 60) return t("scan.eta.lessThanMinute");

  const minutes = Math.round(etaSeconds / 60);
  if (minutes < 60) return t("scan.eta.minutes", { minutes });

  const hours = Math.floor(minutes / 60);
  return t("scan.eta.hoursMinutes", { hours, minutes: minutes % 60 });
}

/** 资源类型固定展示顺序（与扫描调度顺序一致） */
const ALL_RESOURCE_TYPES_ORDER = [
  "PRODUCT_MEDIA",
  "FILES",
  "COLLECTION_IMAGE",
  "ARTICLE_IMAGE",
] as const;

/**
 * 扫描进度浮窗。
 */
export function ScanProgressFloat({
  scanJobId,
  onClose,
  onRescan,
  onTerminal,
}: ScanProgressFloatProps) {
  const t = useT();
  const locale = useLocale();
  const [minimized, setMinimized] = useState(false);

  const {
    progress,
    scanStatus,
    loading,
    isScanning,
    percent,
    imagePercent,
    imageFetchFailed,
    isDiscovering,
    discoveredObjects,
    etaSeconds,
    phase,
    isTerminal,
    sseError,
    handleRescan,
    rescanning,
    rescanError,
    canStop,
    handleStop,
    stopping,
    stopError,
  } = useBatchProgress(scanJobId, onTerminal);

  const message = progress?.message ?? "";
  const tasks = scanStatus?.tasks ?? [];
  /** 阶段展示文案：认识的阶段码走字典，未知码原样显示，便于发现服务端新增阶段 */
  const phaseKey = PHASE_LABEL_KEYS[phase];
  const phaseLabel = phaseKey ? t(phaseKey) : phase;
  const etaLabel = formatEtaLabel(t, etaSeconds);

  // 每类资源的图片处理进度（优先取实时 resourceTotals，按固定资源类型顺序展示）
  // 合并 task 级状态/错误，用于进度条色调与失败提示
  const resourceProgressList = ALL_RESOURCE_TYPES_ORDER.map((resourceType) => {
    const totals = progress?.resourceTotals?.[resourceType];
    const task = tasks.find((t) => t.resourceType === resourceType);
    const totalImages = totals?.totalImages ?? 0;
    const processedImages = totals?.processedImages ?? 0;
    const failedImages = totals?.failedImages ?? 0;
    // 该资源是否图片获取失败：终态却未统计到任何图片，不应伪造 100%
    const resourceFetchFailed =
      totalImages === 0 &&
      (imageFetchFailed || task?.status === "SUCCESS" || task?.status === "FAILED");
    const percent =
      totalImages > 0
        ? Math.min(100, Math.round((processedImages / totalImages) * 100))
        : resourceFetchFailed
          ? 0
          : 0;
    const resourceLabelKey = RESOURCE_LABEL_KEYS[resourceType];
    return {
      resourceType,
      label: resourceLabelKey ? t(resourceLabelKey) : resourceType,
      totalImages,
      processedImages,
      failedImages,
      percent,
      resourceFetchFailed,
      status: task?.status ?? "PENDING",
      error: task?.error ?? null,
    };
  });

  // 处理阶段优先用图片级百分比；发现阶段尚无图片数据时回退到任务级百分比
  const hasImageData = !!progress && (progress.totalImages ?? 0) > 0;
  const displayPercent = hasImageData ? imagePercent : percent;
  // [DEBUG] 终态进度排查
  if (process.env.NODE_ENV !== "production") {
    console.log("[DEBUG ScanProgressFloat]", {
      hasImageData,
      displayPercent,
      imageFetchFailed,
      progressTotalImages: progress?.totalImages ?? null,
      scanStatusProgressTotalImages: scanStatus?.progress?.totalImages ?? null,
      resourceProgressList: resourceProgressList.map((rp) => ({
        rt: rp.resourceType,
        totalImages: rp.totalImages,
        percent: rp.percent,
        resourceFetchFailed: rp.resourceFetchFailed,
        status: rp.status,
      })),
    });
  }
  const hasError =
    scanStatus?.scanJob?.status === "FAILED" || progress?.phase === "failed";

  // 标题栏状态图标与文案
  const statusIcon = isScanning ? "⏳" : hasError ? "❌" : "✅";
  const statusTone = isScanning ? "info" : hasError ? "critical" : "success";
  const title =
    loading && !progress
      ? t("scan.title.loading")
      : isScanning
        ? t("scan.title.scanning")
        : hasError
          ? t("scan.title.failed")
          : t("scan.title.done");

  return (
    <div className={styles.float}>
      {/* 标题栏 */}
      <div className={styles.header}>
        <div className={styles.headerTitle}>
          <s-text tone={statusTone}>{statusIcon}</s-text>
          <s-text>{title}</s-text>
          {minimized &&
            (isDiscovering ? (
              <s-text tone="neutral">{t("scan.collecting")}</s-text>
            ) : (
              <s-text tone="neutral">{percent}%</s-text>
            ))}
        </div>
        <div className={styles.headerActions}>
          <button
            type="button"
            className={styles.iconButton}
            onClick={() => setMinimized((prev) => !prev)}
            aria-label={minimized ? t("common.expand") : t("scan.minimize")}
          >
            {minimized ? "▢" : "—"}
          </button>
          {isTerminal && (
            <button
              type="button"
              className={styles.iconButton}
              onClick={onClose}
              aria-label={t("common.close")}
            >
              ✕
            </button>
          )}
        </div>
      </div>

      {/* 主体（最小化时隐藏） */}
      {!minimized && (
        <div className={styles.body}>
          <s-stack direction="block" gap="base">
            {/* 阶段描述 */}
            {message && <s-paragraph>{message}</s-paragraph>}

            {/* 进度条：发现阶段用不确定进度（无限滑动），处理阶段用精确百分比 */}
            <ProgressBar
              percent={displayPercent}
              animated={isScanning}
              size="large"
              indeterminate={isDiscovering}
            />

            {/* 发现阶段：不确定进度 + 已发现对象计数 */}
            {isDiscovering ? (
              <s-stack direction="inline" gap="small">
                <s-spinner size="base" accessibilityLabel={t("scan.collectImagesA11y")} />
                <s-text tone="neutral">
                  {t("scan.collectingDetail", {
                    count: formatNumber(discoveredObjects, locale),
                  })}
                </s-text>
              </s-stack>
                ) : (
                  /* 处理阶段：百分比 + 阶段标签 + 图片计数 */
                  <s-stack direction="inline" gap="small">
                    <s-text tone="neutral">{displayPercent}%</s-text>
                    <s-text tone="neutral">·</s-text>
                    <s-text tone="neutral">{phaseLabel}</s-text>
                    {progress && hasImageData && (
                      <>
                        <s-text tone="neutral">·</s-text>
                        <s-text tone="neutral">
                          {t("scan.analyzed", {
                            processed: formatNumber(progress.processedImages, locale),
                            total: formatNumber(progress.totalImages, locale),
                          })}
                        </s-text>
                        {etaLabel && (
                          <>
                            <s-text tone="neutral">·</s-text>
                            <s-text tone="neutral">{t("scan.eta", { eta: etaLabel })}</s-text>
                          </>
                        )}
                      </>
                    )}
                  </s-stack>
                )}

            {/* 图片获取失败提示：终态但始终未能解析出图片总数 */}
            {imageFetchFailed && (
              <s-box padding="small" borderRadius="base" background="strong">
                <s-text tone="critical">{t("scan.imageFetchFailed")}</s-text>
              </s-box>
            )}

            {/* SSE 连接错误提示 */}
            {sseError && (
              <s-box padding="small" borderRadius="base" background="strong">
                <s-text tone="caution">
                  {t("scan.sseError", { error: sseError })}
                </s-text>
              </s-box>
            )}

            {/* 每类资源独立进度条：展示该类真实的图片处理进度 */}
            <s-stack direction="block" gap="small">
              {resourceProgressList.map((rp) => {
                const tone =
                  rp.status === "FAILED"
                    ? "critical"
                    : rp.status === "SUCCESS"
                      ? "success"
                      : rp.status === "RUNNING" || rp.status === "PARSING"
                        ? "info"
                        : "neutral";
                const isFailed = rp.status === "FAILED";
                const showIndeterminate =
                  isDiscovering && (rp.status === "RUNNING" || rp.status === "PENDING" || rp.status === "PARSING");
                const metaText =
                  rp.totalImages > 0
                    ? t("scan.analyzed", {
                        processed: formatNumber(rp.processedImages, locale),
                        total: formatNumber(rp.totalImages, locale),
                      })
                    : rp.resourceFetchFailed
                      ? t("scan.resourceFetchFailed")
                      : rp.status === "SUCCESS"
                        ? t("scan.resourceDone")
                        : rp.status === "FAILED"
                          ? t("scan.resourceFailed")
                          : isDiscovering
                            ? t("scan.collecting")
                            : t("scan.resourceWaiting");
                return (
                  <div key={rp.resourceType} className={styles.resourceRow}>
                    <div className={styles.resourceHead}>
                      <s-text>{rp.label}</s-text>
                      <s-text tone={tone}>{rp.percent}%</s-text>
                    </div>
                    <ProgressBar
                      percent={rp.percent}
                      animated={rp.status === "RUNNING" || rp.status === "PARSING"}
                      size="small"
                      indeterminate={showIndeterminate}
                    />
                    <s-stack direction="inline" gap="small">
                      <s-text tone="neutral">{metaText}</s-text>
                      {isFailed && rp.error && (
                        <s-text tone="critical">{rp.error}</s-text>
                      )}
                    </s-stack>
                  </div>
                );
              })}
            </s-stack>

            {/* 扫描失败错误详情 */}
            {hasError && scanStatus?.scanJob?.error && (
              <s-box padding="small" borderRadius="base" background="strong">
                <s-text tone="critical">
                  {t("scan.errorDetail", { error: scanStatus.scanJob.error })}
                </s-text>
              </s-box>
            )}

            {/* 操作按钮：React 18 的 onClick/disabled 在 Polaris WC 上不可靠，用原生 div 包裹 */}
            {isTerminal && (
              <div
                onClick={
                  rescanning
                    ? undefined
                    : async () => {
                        const newScanJobId = await handleRescan();
                        if (newScanJobId) {
                          onRescan(newScanJobId);
                        }
                      }
                }
                style={{
                  display: "inline-block",
                  cursor: rescanning ? "not-allowed" : "pointer",
                }}
              >
                <s-button
                  variant="secondary"
                  {...(rescanning ? { disabled: true } : {})}
                  accessibilityLabel={t("scan.rescan")}
                >
                  {rescanning ? t("scan.rescanning") : t("scan.rescan")}
                </s-button>
              </div>
            )}

            {!isTerminal && canStop && (
              <div
                onClick={stopping ? undefined : handleStop}
                style={{ display: "inline-block" }}
              >
                <s-button
                  variant="secondary"
                  tone="critical"
                  {...(stopping ? { disabled: true } : {})}
                  accessibilityLabel={t("scan.stop")}
                >
                  {stopping ? t("scan.stopping") : t("scan.stop")}
                </s-button>
              </div>
            )}

            {/* 重新扫描错误 */}
            {rescanError && (
              <s-box padding="small" borderRadius="base" background="strong">
                <s-text tone="critical">{rescanError}</s-text>
              </s-box>
            )}

            {/* 停止扫描错误 */}
            {stopError && (
              <s-box padding="small" borderRadius="base" background="strong">
                <s-text tone="critical">{stopError}</s-text>
              </s-box>
            )}
          </s-stack>
        </div>
      )}
    </div>
  );
}
