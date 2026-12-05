/**
 * File: app/routes/app.candidates.tsx
 * Purpose: 候选列表页面。
 *          展示 scope 内候选图片，支持 group/status 过滤、usage 展开和游标分页。
 *          支持 装饰性标记 / 取消标记 交互，含确认弹窗、loading 态和错误 Toast。
 *          支持候选选择 → 预检确认 → 生成进度 → 完成汇总的完整交互流程。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router";
import styles from "../components/candidates/CandidateListPage.module.css";
import genStyles from "../components/generation/GenerationFlow.module.css";
import { useGenerationFlow } from "../hooks/useGenerationFlow";
import { useInfiniteScroll } from "../hooks/useInfiniteScroll";
import { GenerationFlow } from "../components/generation/GenerationFlow";
import { formatNumber, formatRelativeTime } from "../lib/format";
import { useTimezone } from "../lib/timezone";
import { useLocale, useT } from "../i18n/provider";
import type { Translator } from "../i18n";
import type { MessageKey } from "../i18n/messages/zh-CN";
import {
  extractResponseError,
  parseJsonResponse,
} from "../lib/http-error";
import {
  getCandidateRetryKind,
  isWritebackRetryStatus,
  splitRetrySelection,
} from "../lib/candidate-retry";

type GroupType = "PRODUCT_MEDIA" | "FILES" | "COLLECTION" | "ARTICLE";
type CandidateStatus =
  | "INITIAL"
  | "PENDING"
  | "HAS_ALT"
  | "DECORATIVE_SKIPPED"
  | "GENERATION_FAILED_RETRYABLE"
  | "GENERATED"
  | "GENERATING"
  | "WRITEBACK_FAILED_RETRYABLE"
  | "WRITEBACK_FAILED_PERMANENT"
  | "WRITTEN"
  | "RESOLVED"
  | "NOT_FOUND"
  | "SKIPPED_ALREADY_FILLED";
type StatusFilter = "" | "PENDING" | "HAS_ALT" | "DECORATIVE_SKIPPED";
type ContextMode = "SHARED" | "SINGLE" | string;

interface DashboardGroup {
  groupType: GroupType;
  total: number;
  hasAlt: number;
  altGap: number;
  decorative: number;
  pending: number;
  generated: number;
  /** 未处理：alt 为空且未标记装饰性（不区分 candidate 状态）—— Pending tab 的口径 */
  unprocessed: number;
}

interface DashboardResponse {
  groups: DashboardGroup[];
  lastPublishedAt: string | null;
  isScanning: boolean;
}

interface CandidatePrimaryUsage {
  type: string;
  id: string;
  title: string | null;
  handle: string | null;
  positionIndex: number | null;
}

interface CandidateItem {
  id: string;
  altCandidateId: string;
  thumbnailUrl: string | null;
  groupType: GroupType;
  primaryUsage: CandidatePrimaryUsage;
  additionalUsageCount: number;
  usageCountPresent: number;
  contextMode: ContextMode | null;
  status: CandidateStatus;
  currentAlt: string | null;
  draftAlt: string | null;
  draftCreatedAt: string | null;
  impactScopeSummary: unknown;
}

interface CandidateListResponse {
  items: CandidateItem[];
  nextCursor: string | null;
}

interface UsageDetail {
  usageType: string;
  usageId: string;
  title: string | null;
  handle: string | null;
  positionIndex: number | null;
  currentAlt: string | null;
  shopifyAdminUrl: string;
}

interface UsageListResponse {
  usages: UsageDetail[];
}

interface UsageState {
  loading: boolean;
  error: string | null;
  usages: UsageDetail[];
}

/** 分组类型 → 展示名：key 由 groupType 拼出，新增分组类型却漏翻译会在编译期报错 */
function groupLabel(t: Translator, groupType: GroupType): string {
  return t(`candidates.group.${groupType}`);
}

/** 候选状态 → 展示名（同上，按 status 拼 key） */
function statusLabel(t: Translator, status: CandidateStatus): string {
  return t(`candidates.status.${status}`);
}

/** 影响范围的资源类型：usageType 是服务端字符串，未知值原样显示 */
const USAGE_TYPE_LABEL_KEYS: Readonly<Record<string, MessageKey>> = {
  PRODUCT: "candidates.usage.type.PRODUCT",
  FILE: "candidates.usage.type.FILE",
  FILES: "candidates.usage.type.FILES",
  COLLECTION: "candidates.usage.type.COLLECTION",
  ARTICLE: "candidates.usage.type.ARTICLE",
};

function usageTypeLabel(t: Translator, usageType: string): string {
  const key = USAGE_TYPE_LABEL_KEYS[usageType];
  return key ? t(key) : usageType;
}

const STATUS_OPTIONS: Array<{ value: StatusFilter; labelKey: MessageKey }> = [
  { value: "", labelKey: "candidates.statusFilter.all" },
  { value: "PENDING", labelKey: "candidates.statusFilter.PENDING" },
  { value: "HAS_ALT", labelKey: "candidates.statusFilter.HAS_ALT" },
  {
    value: "DECORATIVE_SKIPPED",
    labelKey: "candidates.statusFilter.DECORATIVE_SKIPPED",
  },
];

/** 距列表末尾还剩多少个条目时就开始加载下一页（提前触发，不等滚到底） */
const PREFETCH_ITEMS = 11;

/**
 * 单行步长（行高 + 行间距）的兜底估计值，仅在首次渲染、还没测量到真实
 * 行高时用于换算预加载距离；真实值由下方 effect 按列表实际高度算出。
 */
const DEFAULT_ROW_STEP_PX = 140;

function normalizeStatusFilter(value: string | null): StatusFilter {
  if (value === "ALL") return "";

  // 独立审阅页已砍掉：GENERATED 为瞬态中间态，不再作为筛选条件，历史参数回落为全部。
  if (value === "GENERATED") return "";

  if (
    value === "PENDING" ||
    value === "HAS_ALT" ||
    value === "DECORATIVE_SKIPPED"
  ) {
    return value;
  }

  if (value === "DECORATIVE") {
    return "DECORATIVE_SKIPPED";
  }

  return "PENDING";
}

function isGroupType(value: string | null): value is GroupType {
  return (
    value === "PRODUCT_MEDIA" ||
    value === "FILES" ||
    value === "COLLECTION" ||
    value === "ARTICLE"
  );
}

function getStatusToneClass(status: CandidateStatus): string {
  if (status === "INITIAL" || status === "PENDING") return styles.badgeCritical;
  if (status === "HAS_ALT") return styles.badgeSuccess;
  if (status === "DECORATIVE_SKIPPED") return styles.badgeCaution;
  return "";
}

/** 主图序位：「第 n 张 / 共 m 张」，序位只对商品媒体有意义 */
function formatPosition(
  t: Translator,
  positionIndex: number,
  usageCount: number,
): string {
  return t("candidates.row.position", {
    position: positionIndex,
    count: usageCount,
  });
}

/** 单个使用位置的序位；服务端未给序位时说明未知，而不是显示「第 0 张」 */
function formatUsagePosition(t: Translator, positionIndex: number | null): string {
  return positionIndex === null
    ? t("candidates.row.positionUnknown")
    : t("candidates.row.usagePosition", { position: positionIndex });
}

function buildCandidateQuery(
  group: GroupType | "",
  status: StatusFilter,
  cursor?: string,
): string {
  const params = new URLSearchParams();
  params.set("limit", "20");
  if (group) params.set("group", group);
  if (status) params.set("status", status);
  if (cursor) params.set("cursor", cursor);
  return params.toString();
}

function mergeUniqueItems(
  currentItems: readonly CandidateItem[],
  nextItems: readonly CandidateItem[],
): CandidateItem[] {
  const seen = new Set(currentItems.map((item) => item.id));
  const merged = [...currentItems];

  for (const item of nextItems) {
    if (!seen.has(item.id)) {
      merged.push(item);
      seen.add(item.id);
    }
  }

  return merged;
}

export default function AppCandidatesPage() {
  const timezone = useTimezone();
  const t = useT();
  const locale = useLocale();
  const [searchParams, setSearchParams] = useSearchParams();
  const selectedGroup = isGroupType(searchParams.get("group"))
    ? searchParams.get("group") as GroupType
    : "";
  const selectedStatus = normalizeStatusFilter(searchParams.get("status"));

  const [groups, setGroups] = useState<DashboardGroup[]>([]);
  const [items, setItems] = useState<CandidateItem[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [usageByCandidateId, setUsageByCandidateId] = useState<Record<string, UsageState>>({});
  const [markingIds, setMarkingIds] = useState<Set<string>>(new Set());
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [toast, setToast] = useState<{ message: string; visible: boolean }>({
    message: "",
    visible: false,
  });

  /* ---- 生成流程状态机 ---- */
  const flow = useGenerationFlow();

  /* ---- 候选选择状态 ---- */
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());

  // 当筛选条件变化时清空选择
  const clearSelection = useCallback(() => {
    setSelectedIds(new Set());
  }, []);

  // 可操作的候选（当前已加载的 items 中）：需生成 + 可重试写回
  const selectableItems = useMemo(
    () => items.filter((item) => getCandidateRetryKind(item) !== null),
    [items],
  );

  // 是否正在生成/写回中（禁用选择交互）
  const isGenerating = flow.phase === "STARTING" || flow.phase === "GENERATING" || flow.phase === "WRITEBACK";

  const toggleSelect = useCallback(
    (id: string) => {
      if (isGenerating) return;
      setSelectedIds((prev) => {
        const next = new Set(prev);
        if (next.has(id)) {
          next.delete(id);
        } else {
          next.add(id);
        }
        return next;
      });
    },
    [isGenerating],
  );

  const selectAll = useCallback(() => {
    if (isGenerating) return;
    setSelectedIds(new Set(selectableItems.map((item) => item.altCandidateId)));
  }, [isGenerating, selectableItems]);

  const deselectAll = useCallback(() => {
    if (isGenerating) return;
    setSelectedIds(new Set());
  }, [isGenerating]);

  const selectedCount = selectedIds.size;

  /**
   * 选中项按重试类型分流（规则见 app/lib/candidate-retry.ts，含按 altCandidateId 去重）。
   * 有有效草稿的一律走写回，避免同一候选既写回又重复生成。
   */
  const retrySelection = useMemo(
    () => splitRetrySelection(items, selectedIds),
    [items, selectedIds],
  );

  const canProcess =
    selectedCount > 0 &&
    !isGenerating &&
    (retrySelection.generateIds.length > 0 || retrySelection.writebackIds.length > 0);

  /** 主按钮文案随选中构成变化：纯写回不生成，文案必须如实反映（否则像是在重复消耗额度） */
  const processLabel = useMemo(() => {
    const base =
      retrySelection.generateIds.length > 0 && retrySelection.writebackIds.length > 0
        ? t("candidates.action.generateAndWriteback")
        : retrySelection.writebackIds.length > 0
          ? t("candidates.action.retryWriteback")
          : t("candidates.action.generateAlt");

    return selectedCount > 0
      ? t("candidates.action.withCount", { label: base, count: selectedCount })
      : base;
  }, [retrySelection, selectedCount, t]);

  const selectedGroupValue = selectedGroup || "";

  const updateFilter = useCallback(
    (next: { group?: GroupType | ""; status?: StatusFilter }) => {
      const params = new URLSearchParams(searchParams);
      const group = next.group ?? selectedGroup;
      const status = next.status ?? selectedStatus;

      if (group) params.set("group", group);
      else params.delete("group");

      if (status) params.set("status", status);
      else params.set("status", "ALL");

      setSearchParams(params);
      setExpandedId(null);
      setUsageByCandidateId({});
      clearSelection();
    },
    [searchParams, selectedGroup, selectedStatus, setSearchParams, clearSelection],
  );

  const fetchCandidates = useCallback(
    async (signal: AbortSignal, cursor?: string) => {
      const query = buildCandidateQuery(selectedGroup, selectedStatus, cursor);
      const response = await fetch(`/api/candidates?${query}`, { signal });

      if (!response.ok) {
        throw new Error(await extractResponseError(response));
      }

      return await parseJsonResponse<CandidateListResponse>(response);
    },
    [selectedGroup, selectedStatus],
  );

  useEffect(() => {
    const controller = new AbortController();

    async function loadInitialData() {
      setLoading(true);
      setError(null);

      try {
        const [dashboardResponse, candidateResponse] = await Promise.all([
          fetch("/api/dashboard", { signal: controller.signal }),
          fetchCandidates(controller.signal),
        ]);

        if (!dashboardResponse.ok) {
          throw new Error(await extractResponseError(dashboardResponse));
        }

        const dashboard = await parseJsonResponse<DashboardResponse>(dashboardResponse);
        const candidates = candidateResponse;

        setGroups(dashboard.groups);
        setItems(candidates.items);
        setNextCursor(candidates.nextCursor);
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") return;
        setError(err instanceof Error ? err.message : t("common.loadFailed"));
      } finally {
        setLoading(false);
      }
    }

    loadInitialData();

    return () => {
      controller.abort();
    };
  }, [fetchCandidates, t]);

  const groupOptions = useMemo(() => groups, [groups]);

  /** 按当前筛选的 group 汇总各状态计数 */
  const filterCounts = useMemo(() => {
    const activeGroups = selectedGroup
      ? groups.filter((g) => g.groupType === selectedGroup)
      : groups;
    const sum = (
      ...keys: Array<"total" | "hasAlt" | "altGap" | "decorative" | "pending" | "unprocessed">
    ) => keys.reduce((s, key) => s + activeGroups.reduce((sg, g) => sg + g[key], 0), 0);
    return {
      all: sum("total"),
      // Pending tab 用 unprocessed 口径（alt 空且未标记装饰性，不区分 candidate 状态），
      // 这样 All = Has Alt + Decorative + Pending，不会把待写回/已写回/异常行漏掉。
      pending: sum("unprocessed"),
      hasAlt: sum("hasAlt"),
      decorative: sum("decorative"),
    };
  }, [groups, selectedGroup]);

  const handleLoadMore = useCallback(async () => {
    if (!nextCursor || loadingMore) return;

    const controller = new AbortController();
    setLoadingMore(true);
    setError(null);

    try {
      const response = await fetchCandidates(controller.signal, nextCursor);
      setItems((current) => mergeUniqueItems(current, response.items));
      setNextCursor(response.nextCursor);
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      setError(err instanceof Error ? err.message : t("common.loadMoreFailed"));
    } finally {
      setLoadingMore(false);
    }
  }, [fetchCandidates, loadingMore, nextCursor, t]);

  const toggleUsages = useCallback(
    async (item: CandidateItem) => {
      if (expandedId === item.id) {
        setExpandedId(null);
        return;
      }

      setExpandedId(item.id);
      if (usageByCandidateId[item.altCandidateId]) {
        return;
      }

      setUsageByCandidateId((current) => ({
        ...current,
        [item.altCandidateId]: { loading: true, error: null, usages: [] },
      }));

      try {
        const response = await fetch(
          `/api/candidates/${encodeURIComponent(item.altCandidateId)}/usages`,
        );

        if (!response.ok) {
          throw new Error(await extractResponseError(response));
        }

        const data = await parseJsonResponse<UsageListResponse>(response);
        setUsageByCandidateId((current) => ({
          ...current,
          [item.altCandidateId]: { loading: false, error: null, usages: data.usages },
        }));
      } catch (err) {
        setUsageByCandidateId((current) => ({
          ...current,
          [item.altCandidateId]: {
            loading: false,
            error: err instanceof Error ? err.message : t("candidates.usage.loadFailed"),
            usages: [],
          },
        }));
      }
    },
    [expandedId, usageByCandidateId, t],
  );

  /* ---- Toast helper ---- */
  const showToast = useCallback((message: string) => {
    setToast({ message, visible: true });
    window.setTimeout(() => setToast({ message: "", visible: false }), 4000);
  }, []);

  // 生成流程错误 → Toast 显示（IDLE 阶段才有反馈）
  useEffect(() => {
    if (flow.phase === "IDLE" && flow.error) {
      showToast(flow.error);
    }
  }, [flow.phase, flow.error, showToast]);

  /* ---- 装饰性标记 / 取消标记 ---- */
  /** 重新拉取分组计数：tab 上的数字来自 /api/dashboard，不会随列表局部更新而变 */
  const refreshGroupCounts = useCallback(async () => {
    try {
      const response = await fetch("/api/dashboard");
      if (!response.ok) return;
      const dashboard = await parseJsonResponse<DashboardResponse>(response);
      setGroups(dashboard.groups);
    } catch {
      // 计数刷新失败不影响主流程，下一次整页加载会自愈
    }
  }, []);

  const handleDecorativeConfirm = useCallback(
    async (item: CandidateItem, action: "mark" | "unmark") => {
      setConfirmId(null);
      setMarkingIds((prev) => {
        const next = new Set(prev);
        next.add(item.altCandidateId);
        return next;
      });

      try {
        const endpoint =
          action === "mark" ? "/api/decorative/mark" : "/api/decorative/unmark";
        const response = await fetch(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ altCandidateId: item.altCandidateId }),
        });

        if (!response.ok) {
          throw new Error(await extractResponseError(response));
        }

        const data = await parseJsonResponse<{
          candidate: { status: CandidateStatus };
        }>(response);
        const nextStatus = data.candidate.status as CandidateStatus;

        // 标记/取消后该行可能不再属于当前筛选（Pending ↔ Decorative）：
        // 就地移除，避免「筛选结果里仍有一条已不符合条件的行」。
        const leavesCurrentFilter =
          (action === "mark" && selectedStatus === "PENDING") ||
          (action === "unmark" && selectedStatus === "DECORATIVE_SKIPPED");

        // 实时更新列表（无需整页刷新）
        setItems((current) =>
          leavesCurrentFilter
            ? current.filter((i) => i.altCandidateId !== item.altCandidateId)
            : current.map((i) =>
                i.altCandidateId === item.altCandidateId
                  ? { ...i, status: nextStatus }
                  : i,
              ),
        );

        // tab 计数同步刷新，否则标记后 Pending / Decorative 数字停在旧值
        void refreshGroupCounts();
      } catch (err) {
        showToast(err instanceof Error ? err.message : t("common.operationFailed"));
      } finally {
        setMarkingIds((prev) => {
          const next = new Set(prev);
          next.delete(item.altCandidateId);
          return next;
        });
      }
    },
    [showToast, selectedStatus, refreshGroupCounts, t],
  );

  /* ---- 无限滚动（瀑布流） ---- */
  // 列表容器：仅用于测量单行步长，把「距底部 N 个条目」换算成像素。
  const listRef = useRef<HTMLDivElement | null>(null);
  const [prefetchMarginPx, setPrefetchMarginPx] = useState(
    PREFETCH_ITEMS * DEFAULT_ROW_STEP_PX,
  );

  // 用实测行高换算预加载距离：列表高度 = n 行 + (n-1) 个 gap，
  // 故单行步长（行高 + gap）= (列表高度 + gap) / n。
  // 不用固定的像素值，是因为行高会随缩略图、展开的影响范围面板变化。
  useEffect(() => {
    const list = listRef.current;
    if (!list || items.length === 0) return;

    const gap = Number.parseFloat(getComputedStyle(list).rowGap) || 0;
    const height = list.getBoundingClientRect().height;
    const measured = (height + gap) / items.length;

    // 夹在合理区间内，避免测量异常（列表未布局、被隐藏）时算出离谱的提前量。
    if (!Number.isFinite(measured)) return;
    const step = Math.min(Math.max(measured, 60), 400);

    setPrefetchMarginPx(Math.round(step * PREFETCH_ITEMS));
  }, [items.length]);

  const sentinelRef = useInfiniteScroll({
    hasMore: nextCursor !== null,
    loading: loadingMore,
    onLoadMore: handleLoadMore,
    thresholdPx: prefetchMarginPx,
    checkKey: items.length,
  });

  /* ---- 处理流程触发 ---- */
  /**
   * 按选中构成分流提交：
   * - 需生成项 → /api/generation/start（弹确认，耗额度）；
   * - 可重试写回项 → /api/writeback/start（不耗额度）。
   * 两类混合时由 useGenerationFlow 先启动写回、再启动生成，与 Dashboard 一键处理同一条链路。
   * 纯写回没有额度可确认，直接启动，不再多弹一层确认框。
   */
  const handleProcessClick = useCallback(() => {
    if (!canProcess) return;

    const { generateIds, writebackIds } = retrySelection;
    flow.openQuickProcess(generateIds, writebackIds);

    if (generateIds.length === 0) {
      void flow.confirmAndStart();
    }
  }, [canProcess, retrySelection, flow]);

  /* ---- 生成完成后刷新列表及分组计数 ---- */
  // 独立审阅页已砍掉：汇总已包含自动写回结果，关闭后统一刷新列表及分组计数。
  const handleCloseSummary = useCallback(() => {
    flow.closeSummary();
    clearSelection();

    // 重新加载候选列表 + 分组计数以反映最新状态
    const controller = new AbortController();

    async function reload() {
      try {
        const query = buildCandidateQuery(selectedGroup, selectedStatus);
        const [candidateResponse, dashboardResponse] = await Promise.all([
          fetch(`/api/candidates?${query}`, { signal: controller.signal }),
          fetch("/api/dashboard", { signal: controller.signal }),
        ]);

        if (candidateResponse.ok) {
          const data = await candidateResponse.json() as CandidateListResponse;
          setItems(data.items);
          setNextCursor(data.nextCursor);
        }
        if (dashboardResponse.ok) {
          const dashboard = await dashboardResponse.json() as DashboardResponse;
          setGroups(dashboard.groups);
        }
      } catch {
        // 刷新失败不影响用户体验
      }
    }

    void reload();
  }, [flow, clearSelection, selectedGroup, selectedStatus]);

  // 判断是否所有可选项都已选中
  const allSelectableSelected = selectableItems.length > 0 &&
    selectableItems.every((item) => selectedIds.has(item.altCandidateId));

  return (
    <>
    <s-page heading={t("candidates.title")}>
      <s-section heading={t("candidates.filter")}>
        <s-stack direction="block" gap="base">
          <div className={styles.toolbar}>
            <label className={styles.field}>
              <s-text tone="neutral">{t("candidates.filter.group")}</s-text>
              <select
                className={styles.select}
                value={selectedGroupValue}
                onChange={(event) =>
                  updateFilter({ group: event.currentTarget.value as GroupType | "" })
                }
              >
                <option value="">{t("candidates.filter.groupAll")}</option>
                {groupOptions.map((group) => (
                  <option key={group.groupType} value={group.groupType}>
                    {groupLabel(t, group.groupType)}
                  </option>
                ))}
              </select>
            </label>

            <div className={styles.field}>
              <s-text tone="neutral">{t("candidates.filter.status")}</s-text>
              <div
                className={styles.tabs}
                role="tablist"
                aria-label={t("candidates.filter.statusAria")}
              >
                {STATUS_OPTIONS.map((option) => {
                  const countKey = option.value === "" ? "all"
                    : option.value === "DECORATIVE_SKIPPED" ? "decorative"
                    : option.value === "HAS_ALT" ? "hasAlt"
                    : option.value.toLowerCase() as "all" | "pending" | "hasAlt" | "decorative";
                  const count = filterCounts[countKey];
                  return (
                    <button
                      key={option.value || "ALL"}
                      type="button"
                      className={`${styles.tabButton} ${
                        selectedStatus === option.value ? styles.tabButtonActive : ""
                      }`}
                      onClick={() => updateFilter({ status: option.value })}
                    >
                      {t(option.labelKey)}
                      {count > 0 && (
                        <span className={styles.tabCount}> ({formatNumber(count, locale)})</span>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          {error && (
            <s-box padding="base" borderRadius="base" background="strong">
              <s-text tone="critical">{error}</s-text>
            </s-box>
          )}
        </s-stack>
      </s-section>

      <s-section heading={t("candidates.section.images")}>
        {loading ? (
          <s-box padding="base" borderRadius="base" background="subdued" borderWidth="base">
            <s-text tone="neutral">{t("candidates.loading")}</s-text>
          </s-box>
        ) : items.length === 0 ? (
          <s-box padding="base" borderRadius="base" background="subdued" borderWidth="base">
            <s-stack direction="block" gap="small">
              <s-heading>{t("candidates.empty.title")}</s-heading>
              <s-text tone="neutral">{t("candidates.empty.hint")}</s-text>
            </s-stack>
          </s-box>
        ) : (
          <s-stack direction="block" gap="base">
            {/* ---- 批量选择工具栏 ---- */}
            {selectableItems.length > 0 && (
              <div className={genStyles.selectionToolbar}>
                <div className={genStyles.toolbarLeft}>
                  <button
                    type="button"
                    className={genStyles.toolbarBtn}
                    onClick={allSelectableSelected ? deselectAll : selectAll}
                    disabled={isGenerating}
                  >
                    {allSelectableSelected
                      ? t("candidates.bulk.deselectAll")
                      : t("candidates.bulk.selectAll")}
                  </button>
                  <span className={genStyles.toolbarText}>
                    {t("candidates.bulk.selectedCount", { count: selectedCount })}
                  </span>
                </div>
                <div className={genStyles.toolbarRight}>
                  <div
                    onClick={canProcess ? handleProcessClick : undefined}
                    style={{ display: "inline-block", cursor: canProcess ? "pointer" : "default" }}
                  >
                    <s-button
                      variant="primary"
                      accessibilityLabel={processLabel}
                      {...(canProcess ? {} : { disabled: true })}
                    >
                      {processLabel}
                    </s-button>
                  </div>
                </div>
              </div>
            )}

            <div className={styles.list} ref={listRef}>
              {items.map((item) => {
                const usageState = usageByCandidateId[item.altCandidateId];
                const isExpanded = expandedId === item.id;
                const isSelectable = getCandidateRetryKind(item) !== null;
                const isSelected = selectedIds.has(item.altCandidateId);
                // 草稿已过 30 天 TTL：写回必被拒，需重新扫描后再生成，给出可读原因
                const draftExpired =
                  isWritebackRetryStatus(item.status) && !item.draftAlt;

                return (
                  <s-box
                    key={item.id}
                    padding="base"
                    borderRadius="base"
                    borderWidth="base"
                  >
                    <div className={styles.row}>
                      {/* ---- 复选框 ---- */}
                      <div className={genStyles.checkboxCell}>
                        <input
                          type="checkbox"
                          className={genStyles.checkboxInput}
                          checked={isSelected}
                          disabled={!isSelectable || isGenerating}
                          onChange={() => toggleSelect(item.altCandidateId)}
                          title={draftExpired ? t("candidates.row.draftExpired") : undefined}
                          aria-label={t("candidates.row.selectAria", {
                            title: item.primaryUsage.title ?? t("common.unnamedResource"),
                          })}
                        />
                      </div>

                      {item.thumbnailUrl ? (
                        <img
                          className={styles.thumbnail}
                          src={item.thumbnailUrl}
                          alt=""
                          loading="lazy"
                        />
                      ) : (
                        <div className={styles.thumbnailFallback}>{t("candidates.noImage")}</div>
                      )}

                      <s-stack direction="block" gap="small">
                        <div className={styles.meta}>
                          <span className={styles.badge}>{groupLabel(t, item.groupType)}</span>
                          <span className={`${styles.badge} ${getStatusToneClass(item.status)}`}>
                            {statusLabel(t, item.status)}
                          </span>
                          {item.contextMode && (
                            <span className={styles.badge}>{item.contextMode}</span>
                          )}
                        </div>

                        <s-heading>
                          {item.primaryUsage.title ??
                            item.primaryUsage.handle ??
                            t("common.unnamedResource")}
                        </s-heading>

                        <s-stack direction="inline" gap="base">
                          {item.primaryUsage.positionIndex !== null && (
                            <s-text tone="neutral">
                              {formatPosition(
                                t,
                                item.primaryUsage.positionIndex,
                                item.usageCountPresent,
                              )}
                            </s-text>
                          )}
                          <s-text tone="neutral">
                            {t("candidates.row.totalUsages", {
                              count: formatNumber(item.usageCountPresent, locale),
                            })}
                          </s-text>
                        </s-stack>

                        {item.draftAlt && (
                          <>
                            <s-text tone="neutral">
                              {item.draftAlt}
                            </s-text>
                            {item.draftCreatedAt && (
                              <span style={{ fontSize: "0.8125rem", color: "var(--text-subdued)" }}>
                                {t("candidates.row.draftCreatedAt", {
                                  time: formatRelativeTime(item.draftCreatedAt, timezone, locale),
                                })}
                              </span>
                            )}
                          </>
                        )}

                        <button
                          type="button"
                          className={styles.linkButton}
                          onClick={() => void toggleUsages(item)}
                        >
                          {item.additionalUsageCount > 0
                            ? t("candidates.row.moreUsages", {
                                count: formatNumber(item.additionalUsageCount, locale),
                              })
                            : t("candidates.row.viewImpact")}
                        </button>
                      </s-stack>

                      <div className={styles.rowAction}>
                        {/* 装饰性标记 / 取消标记 */}
                        {(item.status === "INITIAL" ||
                          item.status === "PENDING" ||
                          item.status === "DECORATIVE_SKIPPED") && (
                          <>
                            {confirmId === item.altCandidateId ? (
                              <div className={styles.confirmRow}>
                                <span style={{ fontSize: "0.8125rem" }}>
                                  {t("candidates.decorative.confirmPrompt")}
                                </span>
                                <button
                                  type="button"
                                  className={styles.confirmYes}
                                  onClick={() =>
                                    void handleDecorativeConfirm(
                                      item,
                                      item.status === "PENDING" || item.status === "INITIAL"
                                        ? "mark"
                                        : "unmark",
                                    )
                                  }
                                >
                                  {t("common.confirm")}
                                </button>
                                <button
                                  type="button"
                                  className={styles.confirmNo}
                                  onClick={() => setConfirmId(null)}
                                >
                                  {t("common.cancel")}
                                </button>
                              </div>
                            ) : (
                              <button
                                type="button"
                                className={`${styles.decorativeBtn} ${
                                  item.status === "DECORATIVE_SKIPPED"
                                    ? styles.decorativeBtnActive
                                    : ""
                                }`}
                                disabled={markingIds.has(item.altCandidateId)}
                                onClick={() =>
                                  setConfirmId(item.altCandidateId)
                                }
                              >
                                {markingIds.has(item.altCandidateId)
                                  ? t("candidates.decorative.processing")
                                  : item.status === "PENDING" || item.status === "INITIAL"
                                    ? t("candidates.decorative.mark")
                                    : t("candidates.decorative.unmark")}
                              </button>
                            )}
                          </>
                        )}
                        <button
                          type="button"
                          className={styles.linkButton}
                          onClick={() => void toggleUsages(item)}
                        >
                          {isExpanded ? t("common.collapse") : t("common.expand")}
                        </button>
                      </div>
                    </div>

                    {isExpanded && (
                      <div className={styles.usagePanel}>
                        {usageState?.loading ? (
                          <s-text tone="neutral">{t("candidates.usage.loading")}</s-text>
                        ) : usageState?.error ? (
                          <s-text tone="critical">{usageState.error}</s-text>
                        ) : usageState && usageState.usages.length > 0 ? (
                          <div className={styles.usageList}>
                            {usageState.usages.map((usage) => (
                              <div
                                key={`${usage.usageType}-${usage.usageId}-${usage.positionIndex ?? "none"}`}
                                className={styles.usageItem}
                              >
                                <s-stack direction="inline" gap="small">
                                  <span className={styles.badge}>
                                    {usageTypeLabel(t, usage.usageType)}
                                  </span>
                                  <s-link href={usage.shopifyAdminUrl} target="_blank">
                                    {usage.usageId}
                                  </s-link>
                                </s-stack>
                                {usage.usageType === "PRODUCT" && (
                                  <s-text tone="neutral">
                                    {formatUsagePosition(t, usage.positionIndex)}
                                  </s-text>
                                )}
                              </div>
                            ))}
                          </div>
                        ) : (
                          <s-text tone="neutral">{t("candidates.usage.empty")}</s-text>
                        )}
                      </div>
                    )}
                  </s-box>
                );
              })}
            </div>

            {/* 瀑布流哨兵 —— 进入「视口 + rootMargin 提前量」即自动加载更多。
                data-* 仅用于排查：DevTools 里可读出当前生效的条目数与像素提前量。 */}
            {nextCursor && (
              <div
                ref={sentinelRef}
                className={styles.loadMore}
                data-prefetch-items={PREFETCH_ITEMS}
                data-prefetch-margin={prefetchMarginPx}
              />
            )}
          </s-stack>
        )}
      </s-section>
    </s-page>

    {/* 生成流程 Modal / Progress / Summary */}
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
      onConfirmAndStart={flow.confirmAndStart}
      onCancel={flow.cancel}
      onCloseSummary={handleCloseSummary}
    />

    {/* 加载更多提示：固定在视口底部。预加载发生在离底部还有 N 个条目时，
        提示若留在列表末尾就永远看不见，等于没有反馈。 */}
    {loadingMore && (
      <div className={styles.loadingPill} role="status">
        <s-text tone="neutral">{t("candidates.loadingMore")}</s-text>
      </div>
    )}

    {/* 错误 Toast */}
    {toast.visible && (
      <div className={styles.toast}>
        <s-text tone="critical">{toast.message}</s-text>
      </div>
    )}
  </>
);
}
