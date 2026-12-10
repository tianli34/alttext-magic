/**
 * File: app/routes/app._index.tsx
 * Purpose: Dashboard 首页。
 *          展示仪表盘分组统计卡片、配额摘要占位、发布时间、
 *          扫描状态提示条与重新扫描按钮。
 */
import type { LoaderFunctionArgs } from "react-router";
import { redirect, useLoaderData, useLocation, useNavigate } from "react-router";
import { useState, useEffect, useCallback } from "react";
import { useAppBridge } from "@shopify/app-bridge-react";
import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import { getBootstrapData } from "../../server/modules/bootstrap/bootstrap.service";
import { syncBillingOnAppOpen } from "../../server/modules/billing/sync-on-app-open.server";
import { ImageStatusRing, type ImageGroupStats } from "../components/dashboard/ImageStatusRing";
import { QuotaSummary } from "../components/dashboard/QuotaSummary";
import { ScanProgressFloat } from "../components/dashboard/ScanProgressFloat";
import { IncrementalScanFeedbackCard } from "../components/dashboard/IncrementalScanFeedback";
import type { IncrementalScanFeedback } from "../../shared/incremental-scan.types";
// [TEMP-DEVTOOLS] 临时脚本入口面板：开发构建下常驻，生产构建下仅对白名单店铺渲染
import { ClearMediaAltPanel } from "../components/dashboard/ClearMediaAltPanel";
import { isDevToolsEnabled } from "../../server/modules/devtools/clear-media-alt-job.server";
import { GenerationFlow } from "../components/generation/GenerationFlow";
import { useGenerationFlow } from "../hooks/useGenerationFlow";
import { useBatchProgress } from "../hooks/useBatchProgress";
import { useSidePanelRail } from "../hooks/useSidePanelRail";
import { formatRelativeTime } from "../lib/format";
import { useTimezone } from "../lib/timezone";
import { useLocale, useT } from "../i18n/provider";
import { DEFAULT_SCOPE_FLAG_STATE } from "../lib/scope-utils";
import { extractResponseError, parseJsonResponse } from "../lib/http-error";
import styles from "../components/dashboard/DashboardAnchor.module.css";

/* ------------------------------------------------------------------ */
/*  类型定义                                                           */
/* ------------------------------------------------------------------ */

/** Loader 返回数据类型 */
interface DashboardLoaderData {
  /** 是否需要确认说明页 */
  needsNoticeAck: boolean;
  /** [TEMP-DEVTOOLS] 当前店铺是否放开临时工具（生产构建下用于决定面板是否渲染） */
  devToolsEnabled: boolean;
}

/** GET /api/dashboard 响应体（与 DashboardData 对齐） */
interface DashboardData {
  groups: ImageGroupStats[];
  lastPublishedAt: string | null;
  isScanning: boolean;
  /** 当前运行中的扫描任务 ID */
  activeScanJobId: string | null;
  /** 用户当前配置的扫描范围 */
  scanScopeFlags: Record<string, boolean>;
  /** 增量扫描状态反馈（未启用时 enabled=false，前端不渲染） */
  incremental: IncrementalScanFeedback;
}

/* ------------------------------------------------------------------ */
/*  Loader（服务端）                                                    */
/* ------------------------------------------------------------------ */

export const loader = async ({ request }: LoaderFunctionArgs) => {
  // 兜底：托管定价回跳若落在 application_url（`/app`）而不是 `/`，
  // `plan_handle` 会停在这里，必须转到计费页触发订阅同步，避免最长 6 小时的展示滞后。
  const requestUrl = new URL(request.url);
  if (requestUrl.searchParams.has("plan_handle")) {
    throw redirect(`/app/billing?${requestUrl.searchParams.toString()}`);
  }

  const { session } = await authenticate.admin(request);
  const shopDomain = session.shop;

  // 进店复查：账期末降级/取消真正生效时 Shopify 不再发 webhook，
  // 商家打开应用是成本最低的主动复查时机（5 分钟节流，见 sync-on-app-open）。
  // 故意不 await：Partner API 进程内串行，阻塞 loader 会把首屏拖到几秒。
  void syncBillingOnAppOpen(shopDomain);

  const shop = await prisma.shop.findUnique({
    where: { shopDomain },
    select: { id: true },
  });

  if (!shop) {
    return Response.json({ error: "Shop not found" }, { status: 404 });
  }

  const bootstrap = await getBootstrapData(shop.id);

  return Response.json({
    needsNoticeAck: bootstrap.needsNoticeAck,
    // 按店铺判定：本机开发全开，生产只放开 DEV_TOOLS_SHOPS 里的店
    devToolsEnabled: isDevToolsEnabled(shopDomain),
  });
};

/* ------------------------------------------------------------------ */
/*  Dashboard 主组件                                                    */
/* ------------------------------------------------------------------ */

export default function AppDashboardPage() {
  const t = useT();
  const loaderData = useLoaderData<typeof loader>();
  const location = useLocation();
  const navigate = useNavigate();
  const data = loaderData as DashboardLoaderData;

  // 需要确认说明页 → 跳转 onboarding
  if (data.needsNoticeAck) {
    return (
      <s-page heading={t("dashboard.firstScanTitle")}>
        <s-section heading={t("dashboard.getStarted")}>
          <s-stack direction="block" gap="base">
            <s-paragraph>{t("dashboard.needNoticeAck")}</s-paragraph>
            <div
              onClick={() =>
                navigate({
                  pathname: "/app/onboarding",
                  search: location.search,
                })
              }
              style={{ display: "inline-block", cursor: "pointer" }}
            >
              <button
                type="button"
                style={{
                  display: "inline-block",
                  padding: "0.625rem 1rem",
                  border: "none",
                  borderRadius: "0.75rem",
                  background: "var(--p-color-bg-fill-brand)",
                  color: "var(--p-color-text-brand-on-bg-fill)",
                  font: "inherit",
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                {t("dashboard.goConfirm")}
              </button>            </div>
          </s-stack>
        </s-section>
      </s-page>
    );
  }

  return <DashboardContent />;
}

/* ------------------------------------------------------------------ */
/*  Dashboard 内容组件（客户端数据获取）                                 */
/* ------------------------------------------------------------------ */

function DashboardContent() {
  const timezone = useTimezone();
  const locale = useLocale();
  const t = useT();
  // [TEMP-DEVTOOLS] 与 loader 同源：生产构建下仅白名单店铺渲染工具面板
  const devToolsEnabled = (
    useLoaderData<typeof loader>() as DashboardLoaderData
  ).devToolsEnabled;
  // fetch 请求显式携带会话令牌：嵌入 iframe 内 cookie 会话可能被拦，
  // 鉴权失败时服务端会重定向到 HTML 页，非 JSON 响应体会让 .json() 抛浏览器原生报错
  const shopify = useAppBridge();
  /** Dashboard API 数据 */
  const [dashboardData, setDashboardData] = useState<DashboardData | null>(null);
  /** 数据加载中 */
  const [loading, setLoading] = useState(true);
  /** 数据加载错误 */
  const [fetchError, setFetchError] = useState<string | null>(null);
  /** 刷新键（用于触发重新获取） */
  const [refreshKey, setRefreshKey] = useState(0);

  /** 刷新回调：临时工具任务结束 / 扫描到达终态时重新拉取 Dashboard 数据 */
  const refreshDashboard = useCallback(() => {
    setRefreshKey((prev) => prev + 1);
  }, []);

  /** 重新扫描状态 */
  const [rescanning, setRescanning] = useState(false);
  const [rescanError, setRescanError] = useState<string | null>(null);
  const flow = useGenerationFlow();

  /** 左侧进度浮层是否可见（启动/生成/写回阶段） */
  const isProgressPanelActive =
    flow.phase === "STARTING" ||
    flow.phase === "GENERATING" ||
    flow.phase === "WRITEBACK";
  /** 左侧浮层停靠方案：测量左侧留白并计算仪表盘需要让出的宽度，避免重叠 */
  const sidePanelRail = useSidePanelRail(isProgressPanelActive);

  /** 当前浮窗展示的扫描任务 ID（null 时不显示浮窗） */
  const [floatScanJobId, setFloatScanJobId] = useState<string | null>(null);
  /** 用户已手动关闭浮窗的扫描任务 ID（避免关闭后被 activeScanJobId 重新拉起） */
  const [dismissedScanJobId, setDismissedScanJobId] = useState<string | null>(null);

  /**
   * 扫描实时进度（SSE + 状态轮询）的唯一数据源。
   *
   * 浮窗与饼图共用同一份数据：饼图需要在解析阶段就看到「缺 Alt 数 / 图片总数」增长，
   * 而浮窗可能被用户最小化或关闭，因此这条流挂在页面上，
   * 扫描任务优先取浮窗正在展示的 job，浮窗关闭后回退到后端报告的运行中 job。
   */
  const liveScanJobId =
    floatScanJobId ?? dashboardData?.activeScanJobId ?? null;
  const scanLive = useBatchProgress(liveScanJobId, refreshDashboard);

  /**
   * 扫描是否进行中（实时扫描流驱动）。
   *
   * 不能用 dashboardData.isScanning 作为唯一依据：dashboard 的 10 秒轮询
   * 以 isScanning 自身为启动条件（见下方 effect），而从本页启动扫描时
   * dashboardData 不会自动重新拉取，isScanning 停在 false ⇒ 轮询永不启动
   * ⇒ 按钮全程可点。2026-12-10 实测：点「重新扫描」后一键处理始终未禁用，
   * F5 刷新后才变灰。这里统一以「有扫描任务且未到终态」为准，
   * 供轮询条件、扫描/一键处理按钮禁用、提示条与饼图共用。
   */
  const scanInProgress =
    rescanning || (liveScanJobId !== null && !scanLive.isTerminal);

  /* ---------------------------------------------------------------- */
  /*  获取 Dashboard 数据                                              */
  /* ---------------------------------------------------------------- */
  const fetchDashboard = useCallback(async (signal: AbortSignal) => {
    setLoading(true);
    setFetchError(null);

    try {
      const token = await shopify.idToken();
      const response = await fetch("/api/dashboard", {
        signal,
        headers: { Authorization: `Bearer ${token}` },
      });

      if (!response.ok) {
        throw new Error(await extractResponseError(response));
      }

      const result = await parseJsonResponse<DashboardData>(response);
      setDashboardData(result);
    } catch (err) {
      // 忽略取消请求的错误
      if (err instanceof DOMException && err.name === "AbortError") {
        return;
      }
      setFetchError(
        err instanceof Error ? err.message : t("common.loadFailed"),
      );
    } finally {
      setLoading(false);
    }
  }, [shopify, t]);

  useEffect(() => {
    const controller = new AbortController();
    fetchDashboard(controller.signal);

    return () => {
      controller.abort();
    };
  }, [fetchDashboard, refreshKey]);

  /* ---------------------------------------------------------------- */
  /*  当全量扫描进行中或增量扫描同步中时，定期轮询刷新                    */
  /* ---------------------------------------------------------------- */
  const incrementalSyncing = dashboardData?.incremental?.phase === "SYNCING";

  useEffect(() => {
    // 条件必须用实时扫描状态（scanInProgress），不能再用 dashboardData.isScanning：
    // 后者正是本 effect 要刷新的值，用它当开关会形成自锁（详见 scanInProgress 注释）。
    if (!scanInProgress && !incrementalSyncing) {
      return;
    }

    const intervalId = window.setInterval(() => {
      setRefreshKey((prev) => prev + 1);
    }, 10_000); // 10 秒轮询

    return () => {
      window.clearInterval(intervalId);
    };
  }, [scanInProgress, incrementalSyncing]);

  /* ---------------------------------------------------------------- */
  /*  存在进行中的扫描任务时自动拉起进度浮窗（刷新恢复 / onboarding 跳转）  */
  /* ---------------------------------------------------------------- */
  useEffect(() => {
    const activeId = dashboardData?.activeScanJobId ?? null;
    if (
      activeId &&
      activeId !== floatScanJobId &&
      activeId !== dismissedScanJobId
    ) {
      setFloatScanJobId(activeId);
    }
  }, [dashboardData?.activeScanJobId, floatScanJobId, dismissedScanJobId]);

  /* ---------------------------------------------------------------- */
  /* ---------------------------------------------------------------- */
  /*  重新扫描 → 提取 scanJobId → 导航到进度页                          */
  /* ---------------------------------------------------------------- */
  const handleRescan = useCallback(async () => {
    setRescanning(true);
    setRescanError(null);
    // 使用用户已保存的扫描范围，而非默认全选
    const scopeFlags = dashboardData?.scanScopeFlags ?? DEFAULT_SCOPE_FLAG_STATE;

    try {
      const token = await shopify.idToken();
      const response = await fetch("/api/scan/start", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          scopeFlags,
          noticeVersion: "1.3",
        }),
      });

      if (!response.ok) {
        setRescanError(await extractResponseError(response));
        setRescanning(false);
        return;
      }

      const result = await parseJsonResponse<{ scanJobId?: string }>(response);
      if (result.scanJobId) {
        // 拿到 scanJobId → 展示进度浮窗
        setDismissedScanJobId(null);
        setFloatScanJobId(result.scanJobId);
        setRescanning(false);
        // 立即重拉一次 dashboard：让 isScanning / activeScanJobId 与新任务同步，
        // 否则页面上的扫描提示条、按钮禁用态都要等扫描终态才更新。
        refreshDashboard();

        // 开发环境：将排查命令写入剪贴板，异常时可直接在终端粘贴运行
        if (import.meta.env.DEV) {
          const cmd1 = `npx tsx scripts/scan-progress-inspect.ts ${result.scanJobId}`;
          const cmd2 = `npx tsx scripts/scan-worker-logs.ts ${result.scanJobId}`;
          void navigator.clipboard?.writeText(cmd2).then(
            () => console.info(`[scan] worker 日志命令已复制到剪贴板: ${cmd2}`),
            () => console.info(`[scan] 命令1: ${cmd1}\n       命令2: ${cmd2}`),
          );
        }
      } else {
        // 兜底：无 scanJobId 时刷新 dashboard 数据
        setRescanning(false);
        setRefreshKey((prev) => prev + 1);
      }
    } catch {
      setRescanError(t("common.networkError"));
      setRescanning(false);
    }
  }, [dashboardData, refreshDashboard, shopify, t]);

  const handleQuickProcess = useCallback(async () => {
    // 立即弹出准备弹窗（PREFLIGHT_LOADING），候选统计请求在弹窗打开后发起，
    // 避免点击后长时间仅按钮转圈而无对话框反馈
    flow.openQuickProcessPrepare();
    try {
      const token = await shopify.idToken();
      const response = await fetch("/api/dashboard/process", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!response.ok) {
        throw new Error(await extractResponseError(response));
      }
      const result = await parseJsonResponse<{
        generationCandidateIds: string[];
        writebackCandidateIds: string[];
      }>(response);
      if (result.generationCandidateIds.length === 0 && result.writebackCandidateIds.length === 0) {
        // 停留准备弹窗展示提示，用户可关闭
        flow.failQuickProcessPrepare(t("dashboard.nothingToProcess"));
        return;
      }
      flow.openQuickProcess(result.generationCandidateIds, result.writebackCandidateIds);
      if (result.generationCandidateIds.length === 0) {
        void flow.confirmAndStart();
      }
    } catch (err) {
      flow.failQuickProcessPrepare(
        err instanceof Error ? err.message : t("dashboard.quickProcessFailed"),
      );
    }
  }, [flow, shopify, t]);

  const handleCloseSummary = useCallback(() => {
    flow.closeSummary();
    setRefreshKey((prev) => prev + 1);
  }, [flow]);
  /* ---------------------------------------------------------------- */
  /*  渲染                                                             */
  /* ---------------------------------------------------------------- */

  const groups = dashboardData?.groups ?? [];
  const lastPublishedAt = dashboardData?.lastPublishedAt ?? null;
  const activeScanJobId = dashboardData?.activeScanJobId ?? null;
  // 扫描/一键处理按钮的禁用依据一律用实时扫描状态（scanInProgress），
  // 不用 dashboardData.isScanning：后者从本页启动扫描时不会自行更新，
  // 会让按钮在整轮扫描期间保持可点（见 scanInProgress 定义处注释）。
  const isScanButtonDisabled = scanInProgress;
  const isQuickProcessDisabled = scanInProgress || flow.phase !== "IDLE";

  // 加载中骨架屏
  if (loading && !dashboardData) {
    return (
      <s-page heading={t("dashboard.title")}>
        <s-section heading={t("nav.dashboard")}>
          <s-stack direction="block" gap="base">
            <s-box
              padding="base"
              borderRadius="base"
              background="subdued"
              borderWidth="base"
            >
              <s-text tone="neutral">{t("dashboard.loading")}</s-text>
            </s-box>
          </s-stack>
        </s-section>
      </s-page>
    );
  }

  // 加载错误
  if (fetchError && !dashboardData) {
    return (
      <s-page heading={t("dashboard.title")}>
        <s-section heading={t("nav.dashboard")}>
          <s-box
            padding="base"
            borderRadius="base"
            background="strong"
          >
            <s-text tone="critical">{fetchError}</s-text>
          </s-box>
          <div
            onClick={() => setRefreshKey((prev) => prev + 1)}
            style={{ display: "inline-block", cursor: "pointer", marginTop: "0.75rem" }}
          >
            <s-button variant="secondary" accessibilityLabel={t("common.retry")}>
              {t("common.retry")}
            </s-button>
          </div>
        </s-section>
      </s-page>
    );
  }

  return (
    <s-page heading={t("dashboard.title")}>
      {/* 测量锚点：撑满仪表盘内容宽度，供浮层计算左侧可用留白；
          仪表盘内容本身不施加让位，左边缘始终保持原位 */}
      <div ref={sidePanelRail.anchorRef} className={styles.anchor}>
        <s-section heading={t("nav.dashboard")}>
          <s-stack direction="block" gap="large">
            {/* 扫描状态提示条 */}
            {scanInProgress && (
              <s-box
                padding="base"
                borderRadius="base"
                background="strong"
                borderWidth="base"
              >
                <s-stack direction="inline" gap="small">
                  <s-text tone="info">⏳</s-text>
                  <s-text>{t("dashboard.scanning")}</s-text>
                  <s-text tone="neutral">{t("dashboard.scanLagging")}</s-text>
                  {activeScanJobId && !floatScanJobId && (
                    <div
                      onClick={() => {
                        setDismissedScanJobId(null);
                        setFloatScanJobId(activeScanJobId);
                      }}
                      style={{ display: "inline-block", cursor: "pointer", marginLeft: "0.5rem" }}
                    >
                      <s-button
                        variant="secondary"
                        accessibilityLabel={t("dashboard.viewProgress")}
                      >
                        {t("dashboard.viewProgress")}
                      </s-button>
                    </div>
                  )}
                </s-stack>
              </s-box>
            )}

            {/* 重新扫描按钮 */}
            <s-stack direction="inline" gap="base">
              <div
                onClick={isScanButtonDisabled ? undefined : handleRescan}
                style={{
                  display: "inline-block",
                  cursor: isScanButtonDisabled ? "not-allowed" : "pointer",
                  opacity: isScanButtonDisabled ? 0.6 : 1,
                }}
              >
                <s-button
                  variant="primary"
                  {...(isScanButtonDisabled ? { disabled: true } : {})}
                  accessibilityLabel={t("dashboard.scan")}
                >
                  {rescanning
                    ? t("dashboard.startingScan")
                    : scanInProgress
                      ? t("dashboard.scanningButton")
                      : t("dashboard.scan")}
                </s-button>
              </div>
              <div
                onClick={isQuickProcessDisabled ? undefined : handleQuickProcess}
                style={{
                  display: "inline-block",
                  cursor: isQuickProcessDisabled ? "not-allowed" : "pointer",
                  opacity: isQuickProcessDisabled ? 0.6 : 1,
                }}
              >
                <s-button
                  variant="primary"
                  {...(isQuickProcessDisabled ? { disabled: true } : {})}
                  accessibilityLabel={t("dashboard.quickProcessA11y")}
                >
                  {t("dashboard.quickProcess")}
                </s-button>
              </div>
            </s-stack>

            {/* 重新扫描错误 */}
            {rescanError && (
              <s-box
                padding="small"
                borderRadius="base"
                background="strong"
              >
                <s-text tone="critical">{rescanError}</s-text>
              </s-box>
            )}

            {/* 增量扫描状态反馈（未启用增量扫描时组件自行返回 null） */}
            {dashboardData?.incremental && (
              <IncrementalScanFeedbackCard
                feedback={dashboardData.incremental}
              />
            )}

            {/* 上次发布时间 */}
            <s-stack direction="inline" gap="small">
              <s-text tone="neutral">{t("dashboard.lastFullScan")}</s-text>
              <s-text>
                {formatRelativeTime(lastPublishedAt, timezone, locale)}
              </s-text>
            </s-stack>

            {/* 图片状态：统一为环形图，扫描中即可给出「缺 Alt / 有 Alt / 装饰性」三段
                （解析阶段每批 staging 行同时带 alt 文本与装饰标记，三类同步增长），
                扫描结束后同一位置改用已发布统计。
                点击扫描到 dashboard 轮询刷新之间（rescanning）也先进入扫描态，
                避免出现「浮窗已在跑、环上还是旧分布」的错位 */}
            <ImageStatusRing
              groups={groups}
              isScanning={scanInProgress}
              // 点击扫描到新任务建立之间（rescanning）仍持有上一个任务的实时进度，
              // 传 null 让环立刻进入「扫描中」占位，避免闪一下上一次的分布
              liveScan={
                rescanning
                  ? null
                  : {
                      missingAlt: scanLive.missingAltImages,
                      hasAlt: scanLive.hasAltImages,
                      decorative: scanLive.decorativeImages,
                      totalImages: scanLive.scannedImages,
                    }
              }
            />

            {/* 当前额度卡片 */}
            <QuotaSummary />

            {/* [TEMP-DEVTOOLS] 临时脚本入口：开发构建常驻，生产仅白名单店铺渲染 */}
            {(import.meta.env.DEV || devToolsEnabled) && (
              <ClearMediaAltPanel onFinished={refreshDashboard} />
            )}
          </s-stack>
        </s-section>
      </div>

      {/* 扫描进度浮窗（右下角固定，可最小化）：复用页面级实时进度，不另开 SSE */}
      {floatScanJobId && (
        <ScanProgressFloat
          key={floatScanJobId}
          live={scanLive}
          onClose={() => {
            setDismissedScanJobId(floatScanJobId);
            setFloatScanJobId(null);
            // 刷新 dashboard 统计数据
            setRefreshKey((prev) => prev + 1);
          }}
          onRescan={(newScanJobId) => {
            setDismissedScanJobId(null);
            setFloatScanJobId(newScanJobId);
          }}
        />
      )}
      <GenerationFlow
        phase={flow.phase}
        preflightResult={flow.preflightResult}
        totalCount={flow.totalCount}
        writebackCandidateCount={flow.writebackCandidateCount}
        progress={flow.progress}
        summary={flow.summary}
        error={flow.error}
        preflightLoading={flow.preflightLoading}
        connected={flow.connected}
        percent={flow.percent}
        writebackProgress={flow.writebackProgress}
        writebackConnected={flow.writebackConnected}
        writebackPercent={flow.writebackPercent}
        writebackError={flow.writebackError}
        truthDebugEvents={flow.truthDebugEvents}
        truthDebugConnected={flow.truthDebugConnected}
        sidePanelWidth={sidePanelRail.panelWidth}
        sidePanelRef={sidePanelRail.panelRef}
        onConfirmAndStart={() => void flow.confirmAndStart()}
        onCancel={flow.cancel}
        onCloseSummary={handleCloseSummary}
      />
    </s-page>
  );
}
