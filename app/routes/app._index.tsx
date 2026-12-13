/**
 * File: app/routes/app._index.tsx
 * Purpose: Dashboard 首页。
 *          展示仪表盘分组统计卡片、配额摘要占位、发布时间、
 *          扫描入口与重新扫描按钮（扫描进度统一由环形图 + 增量反馈卡呈现）。
 */
import type { LoaderFunctionArgs } from "react-router";
import { redirect, useLoaderData, useLocation, useNavigate } from "react-router";
import { useState, useEffect, useCallback } from "react";
import { useAppBridge } from "@shopify/app-bridge-react";
import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import { getBootstrapData } from "../../server/modules/bootstrap/bootstrap.service";
import { syncBillingOnAppOpen } from "../../server/modules/billing/sync-on-app-open.server";
import {
  ImageStatusRing,
  computeStatusTotals,
  type ImageGroupStats,
} from "../components/dashboard/ImageStatusRing";
import { QuotaSummary } from "../components/dashboard/QuotaSummary";
import { IncrementalScanFeedbackCard } from "../components/dashboard/IncrementalScanFeedback";
import { BrandMark } from "../components/dashboard/BrandMark";
import {
  AlertIcon,
  ClockIcon,
  ImagesIcon,
  ScanRadarIcon,
  SparklesIcon,
} from "../components/dashboard/icons";
import type { IncrementalScanFeedback } from "../../shared/incremental-scan.types";
// [TEMP-DEVTOOLS] 临时脚本入口面板：开发构建下常驻，生产构建下仅对白名单店铺渲染
import { ClearMediaAltPanel } from "../components/dashboard/ClearMediaAltPanel";
import { isDevToolsEnabled } from "../../server/modules/devtools/clear-media-alt-job.server";
import { GenerationFlow } from "../components/generation/GenerationFlow";
import { useGenerationFlow } from "../hooks/useGenerationFlow";
import { useBatchProgress } from "../hooks/useBatchProgress";
import { useSidePanelRail } from "../hooks/useSidePanelRail";
import { formatNumber, formatRelativeTime } from "../lib/format";
import { useTimezone } from "../lib/timezone";
import { useLocale, useT } from "../i18n/provider";
import { DEFAULT_SCOPE_FLAG_STATE } from "../lib/scope-utils";
import { extractResponseError, parseJsonResponse } from "../lib/http-error";
// 测量锚点样式独立成文件（useSidePanelRail 依赖其几何约定，见文件头注释）
import anchorStyles from "../components/dashboard/DashboardAnchor.module.css";
import styles from "../components/dashboard/DashboardHome.module.css";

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
        <s-section>
          {/* shell 提供 --ad-* 设计令牌与入场动效，notice 卡的渐变/描边依赖它 */}
          <div className={styles.shell}>
            <div className={styles.noticeWrap}>
              <div className={styles.noticeCard}>
                {/* 装饰层：与 Hero 同源的极光与顶部渐变条 */}
                <span className={styles.heroAura} aria-hidden="true" />
                <span className={styles.heroTopbar} aria-hidden="true" />
                <BrandMark size={44} className={styles.noticeMark} />
                <p className={styles.noticeTitle}>{t("dashboard.getStarted")}</p>
                <p className={styles.noticeHeadline}>
                  {t("dashboard.needNoticeAck")}
                </p>
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnPrimary}`}
                  onClick={() =>
                    navigate({
                      pathname: "/app/onboarding",
                      search: location.search,
                    })
                  }
                >
                  {t("dashboard.goConfirm")}
                </button>
              </div>
            </div>
          </div>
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
  /**
   * 本页刚提交、dashboard 还没回报的新扫描任务 id。
   *
   * 由来（2026-12-12）：点「扫描」后 POST 已经返回了新 jobId，但
   * `dashboardData.activeScanJobId` 要等这一轮 /api/dashboard 往返（生产可达 1~3s）才更新。
   * 这段空窗里 `setRescanning(false)` 已生效、`liveScanJobId` 仍指向**上一条已终态的任务**
   * ⇒ `scanInProgress` 变回 false ⇒ 环形图退回「已发布统计」，出现
   * 「刻度环（扫描中…）中间跳出上一次扫描结果」。新任务 id 明明已经在手里，
   * 不该再去等轮询补，直接用它接管这条实时进度流。
   */
  const [startedScanJobId, setStartedScanJobId] = useState<string | null>(null);
  const flow = useGenerationFlow();

  /** 左侧进度浮层是否可见（启动/生成/写回阶段） */
  const isProgressPanelActive =
    flow.phase === "STARTING" ||
    flow.phase === "GENERATING" ||
    flow.phase === "WRITEBACK";
  /** 左侧浮层停靠方案：测量左侧留白并计算仪表盘需要让出的宽度，避免重叠 */
  const sidePanelRail = useSidePanelRail(isProgressPanelActive);

  /**
   * 扫描实时进度（SSE + 状态轮询）的唯一数据源，直接挂在页面上。
   *
   * 环形图需要在解析阶段就看到「缺 Alt 数 / 图片总数」增长，因此这条流由页面持有；
   * 任务 ID 一律取后端报告的运行中 job（页面不再有独立的进度浮窗）。
   *
   * 优先级：本页刚提交的任务 id > dashboard 回报的运行中任务 id。前者是 POST 的直接
   * 返回值，dashboard 跟上之前就用它，避免「扫描中」空窗里退回上一次的已发布分布。
   */
  const liveScanJobId = startedScanJobId ?? dashboardData?.activeScanJobId ?? null;
  const scanLive = useBatchProgress(liveScanJobId, refreshDashboard);

  /**
   * dashboard 一旦回报了运行中任务 id，就交回它作为唯一来源（它可能已经切到更新的任务）。
   * 只在「有回报」时放手：扫描刚提交、dashboard 还是旧数据（activeScanJobId 为 null）时，
   * startedScanJobId 仍在位，扫描态不会中途掉回结果态。
   */
  useEffect(() => {
    if (!startedScanJobId) {
      return;
    }

    if ((dashboardData?.activeScanJobId ?? null) !== null) {
      setStartedScanJobId(null);
    }
  }, [dashboardData?.activeScanJobId, startedScanJobId]);

  /**
   * 扫描是否进行中（实时扫描流驱动）。
   *
   * 不能用 dashboardData.isScanning 作为唯一依据：dashboard 的 10 秒轮询
   * 以 isScanning 自身为启动条件（见下方 effect），而从本页启动扫描时
   * dashboardData 不会自动重新拉取，isScanning 停在 false ⇒ 轮询永不启动
   * ⇒ 按钮全程可点。2026-12-10 实测：点「重新扫描」后一键处理始终未禁用，
   * F5 刷新后才变灰。这里统一以「有扫描任务且未到终态」为准，
   * 供轮询条件、扫描/一键处理按钮禁用、饼图共用。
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
  /*  重新扫描 → 提取 scanJobId → 接入实时进度流                        */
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
        // 先接管新任务 id，再退出 rescanning：两件事在同一批里生效，
        // 中间不会出现「rescanning=false 但 liveScanJobId 仍指向上一条已终态任务」的一帧。
        setStartedScanJobId(result.scanJobId);
        setRescanning(false);
        // 立即重拉一次 dashboard：让 activeScanJobId 与新任务同步，
        // 否则环形图的扫描态与按钮禁用态都要等扫描终态才更新。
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
  // 扫描/一键处理按钮的禁用依据一律用实时扫描状态（scanInProgress），
  // 不用 dashboardData.isScanning：后者从本页启动扫描时不会自行更新，
  // 会让按钮在整轮扫描期间保持可点（见 scanInProgress 定义处注释）。
  const isScanButtonDisabled = scanInProgress;
  const isQuickProcessDisabled = scanInProgress || flow.phase !== "IDLE";

  // 加载中骨架屏：形状与首帧布局（Hero + 主栅格两列）一一对应，
  // 数据到达后原位填充，不产生回流；读屏由 role=status 播报 loading 文案
  if (loading && !dashboardData) {
    return (
      <s-page heading={t("dashboard.title")}>
        <s-section>
          <div className={styles.shell} role="status">
            <span className={styles.srOnly}>{t("dashboard.loading")}</span>
            <div className={`${styles.skeletonBlock} ${styles.skeletonHero}`} />
            <div className={styles.mainGrid}>
              <div className={`${styles.skeletonBlock} ${styles.skeletonPanel}`} />
              <div className={`${styles.skeletonBlock} ${styles.skeletonQuota}`} />
            </div>
          </div>
        </s-section>
      </s-page>
    );
  }

  // 加载错误
  if (fetchError && !dashboardData) {
    return (
      <s-page heading={t("dashboard.title")}>
        <s-section>
          <div className={styles.shell}>
            <div className={styles.errorBanner} role="alert">
              <AlertIcon size={17} className={styles.errorBannerIcon} />
              <div className={styles.errorBannerBody}>
                <span className={styles.errorBannerTitle}>
                  {t("dashboard.errorTitle")}
                </span>
                <p className={styles.errorMessage}>{fetchError}</p>
              </div>
              <div className={styles.errorBannerActions}>
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnSecondary} ${styles.btnSmall}`}
                  onClick={() => setRefreshKey((prev) => prev + 1)}
                >
                  {t("common.retry")}
                </button>
              </div>
            </div>
          </div>
        </s-section>
      </s-page>
    );
  }

  // Hero「总计」胶囊与环形图共用同一汇总口径（computeStatusTotals）；
  // rescanning / 扫描占位态下实时数据置 null → 汇总为 0 → 胶囊隐藏，
  // 遵守「占位态不显示任何数字」的既有规则
  const liveScanStats = rescanning
    ? null
    : {
        missingAlt: scanLive.missingAltImages,
        hasAlt: scanLive.hasAltImages,
        decorative: scanLive.decorativeImages,
        totalImages: scanLive.scannedImages,
      };
  const heroTotal = computeStatusTotals(
    groups,
    scanInProgress,
    liveScanStats,
  ).total;

  return (
    <s-page heading={t("dashboard.title")}>
      {/* 测量锚点：撑满仪表盘内容宽度，供浮层计算左侧可用留白；
          仪表盘内容本身不施加让位，左边缘始终保持原位 */}
      <div ref={sidePanelRail.anchorRef} className={anchorStyles.anchor}>
        <s-section>
          <div className={styles.shell}>
            {/* Hero 指挥区：品牌行 + 动态状态标题 + 信息胶囊 + 行动簇 */}
            <header className={styles.hero}>
              <span className={styles.heroAura} aria-hidden="true" />
              <span className={styles.heroTopbar} aria-hidden="true" />
              <div className={styles.heroMain}>
                <div className={styles.brandRow}>
                  <BrandMark size={26} className={styles.brandMark} />
                  <span className={styles.brandName}>
                    {t("dashboard.hero.brand")}
                  </span>
                </div>
                <p className={styles.heroHeadline}>
                  {scanInProgress
                    ? t("dashboard.hero.headlineScanning")
                    : t("dashboard.hero.headlineIdle")}
                </p>
                <div className={styles.chipRow}>
                  <span className={styles.chip}>
                    <ClockIcon size={14} />
                    {t("dashboard.lastFullScan")}
                    <strong className={styles.chipValue}>
                      {formatRelativeTime(lastPublishedAt, timezone, locale)}
                    </strong>
                  </span>
                  {heroTotal > 0 && (
                    <span className={styles.chip}>
                      <ImagesIcon size={14} />
                      {t("dashboard.hero.totalChip", {
                        count: formatNumber(heroTotal, locale),
                      })}
                    </span>
                  )}
                  {scanInProgress && (
                    <span className={`${styles.chip} ${styles.chipLive}`}>
                      <span className={styles.chipLiveDot} aria-hidden="true" />
                      {t("dashboard.status.scanning")}
                    </span>
                  )}
                </div>
              </div>

              {/* 行动簇：扫描（次） + 一键处理（主）；文案与禁用条件保持原逻辑 */}
              <div className={styles.heroActions}>
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnSecondary}`}
                  disabled={isScanButtonDisabled}
                  aria-label={t("dashboard.scan")}
                  onClick={isScanButtonDisabled ? undefined : handleRescan}
                >
                  {rescanning || scanInProgress ? (
                    <span className={styles.btnSpinner} aria-hidden="true" />
                  ) : (
                    <ScanRadarIcon size={16} />
                  )}
                  {rescanning
                    ? t("dashboard.startingScan")
                    : scanInProgress
                      ? t("dashboard.scanningButton")
                      : t("dashboard.scan")}
                </button>
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnPrimary}`}
                  disabled={isQuickProcessDisabled}
                  aria-label={t("dashboard.quickProcessA11y")}
                  onClick={
                    isQuickProcessDisabled ? undefined : handleQuickProcess
                  }
                >
                  <SparklesIcon size={16} />
                  {t("dashboard.quickProcess")}
                </button>
              </div>
            </header>

            {/* 重新扫描错误 */}
            {rescanError && (
              <div className={styles.errorBanner} role="alert">
                <AlertIcon size={17} className={styles.errorBannerIcon} />
                <div className={styles.errorBannerBody}>
                  <p className={styles.errorMessage}>{rescanError}</p>
                </div>
              </div>
            )}

            {/* 增量扫描状态反馈（未启用增量扫描时组件自行返回 null） */}
            {dashboardData?.incremental && (
              <IncrementalScanFeedbackCard
                feedback={dashboardData.incremental}
              />
            )}

            {/* 主栅格：图片状态环形图 + 额度卡。
                额度接口异常时 QuotaSummary 静默缺席，栅格由 :has() 退回单列。
                环形图三态（占位 / 实时 / 已发布）与原逻辑一致：
                rescanning 时实时数据置 null → 立即进入占位态，避免闪旧分布 */}
            <div className={styles.mainGrid}>
              <ImageStatusRing
                groups={groups}
                isScanning={scanInProgress}
                liveScan={liveScanStats}
              />
              <QuotaSummary />
            </div>

            {/* [TEMP-DEVTOOLS] 临时脚本入口：开发构建常驻，生产仅白名单店铺渲染 */}
            {(import.meta.env.DEV || devToolsEnabled) && (
              <ClearMediaAltPanel onFinished={refreshDashboard} />
            )}
          </div>
        </s-section>
      </div>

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
