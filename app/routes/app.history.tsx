/**
 * File: app/routes/app.history.tsx
 * Purpose: 写回审计历史页面。
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router";
import styles from "../components/history/HistoryPage.module.css";
import { useTimezone } from "../lib/timezone";
import { formatDateTime, formatNumber } from "../lib/format";
import { parseJsonResponse } from "../lib/http-error";
import { useLocale, useT } from "../i18n/provider";
import type { Translator } from "../i18n";
import type { MessageKey } from "../i18n/messages/zh-CN";

type AltPlane = "FILE_ALT" | "COLLECTION_IMAGE_ALT" | "ARTICLE_IMAGE_ALT";
type HistoryCategoryFilter = "" | "PRODUCT" | AltPlane;

interface HistoryItem {
  id: string;
  altPlane: AltPlane;
  oldAltText: string | null;
  newAltText: string;
  modelUsed: string;
  writtenAt: string;
  altTarget: {
    shopifyGid: string;
    thumbnailUrl: string | null;
    primaryUsage: {
      type: string;
      id: string;
      title: string | null;
      handle: string | null;
      positionIndex: number | null;
    } | null;
  };
}

interface HistoryResponse {
  items: HistoryItem[];
  meta: {
    total: number;
    page: number;
    pageSize: number;
    totalPages: number;
  };
}

/** 图片类型筛选项（label 用 i18n key，渲染时再翻译） */
const HISTORY_CATEGORY_OPTIONS: Array<{ value: HistoryCategoryFilter; labelKey: MessageKey }> = [
  { value: "", labelKey: "history.filter.allTypes" },
  { value: "PRODUCT", labelKey: "history.type.product" },
  { value: "FILE_ALT", labelKey: "history.type.file" },
  { value: "COLLECTION_IMAGE_ALT", labelKey: "history.type.collection" },
  { value: "ARTICLE_IMAGE_ALT", labelKey: "history.type.article" },
];

function getHistoryPlaneLabel(item: HistoryItem, t: Translator): string {
  const altPlane = item.altPlane;
  if (altPlane === "FILE_ALT") {
    return item.altTarget.primaryUsage?.type === "PRODUCT"
      ? t("history.type.product")
      : t("history.type.file");
  }
  if (altPlane === "COLLECTION_IMAGE_ALT") return t("history.type.collection");
  if (altPlane === "ARTICLE_IMAGE_ALT") return t("history.type.article");
  return altPlane;
}

function normalizeHistoryCategory(value: string | null): HistoryCategoryFilter {
  if (
    value === "PRODUCT" ||
    value === "FILE_ALT" ||
    value === "COLLECTION_IMAGE_ALT" ||
    value === "ARTICLE_IMAGE_ALT"
  ) {
    return value;
  }

  return "";
}

function normalizePage(value: string | null): number {
  const parsed = Number.parseInt(value ?? "1", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
}

function formatUsage(item: HistoryItem, t: Translator): string {
  const usage = item.altTarget.primaryUsage;
  if (!usage) return t("history.usage.none");
  const title = usage.title ?? usage.handle ?? usage.id;
  return usage.positionIndex === null
    ? title
    : t("history.usage.withPosition", { title, position: usage.positionIndex });
}

export default function AppHistoryPage() {
  const timezone = useTimezone();
  const t = useT();
  const locale = useLocale();
  const [searchParams, setSearchParams] = useSearchParams();
  const selectedCategory = normalizeHistoryCategory(searchParams.get("category"));
  const selectedPage = normalizePage(searchParams.get("page"));
  const pageSize = 20;

  const [items, setItems] = useState<HistoryItem[]>([]);
  const [meta, setMeta] = useState<HistoryResponse["meta"]>({
    total: 0,
    page: 1,
    pageSize,
    totalPages: 1,
  });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const setFilter = useCallback(
    (next: { category?: HistoryCategoryFilter; page?: number }) => {
      const params = new URLSearchParams(searchParams);
      const category = next.category ?? selectedCategory;
      const page = next.page ?? 1;

      if (category) params.set("category", category);
      else params.delete("category");

      if (page > 1) params.set("page", String(page));
      else params.delete("page");

      setSearchParams(params);
    },
    [searchParams, selectedCategory, setSearchParams],
  );

  useEffect(() => {
    const controller = new AbortController();

    async function load() {
      setLoading(true);
      setError(null);

      try {
        const params = new URLSearchParams();
        params.set("page", String(selectedPage));
        params.set("pageSize", String(pageSize));
        // 历史 API 只按 altPlane 筛选，"商品"需客户端过滤
        if (selectedCategory && selectedCategory !== "PRODUCT") {
          params.set("altPlane", selectedCategory);
        }

        const response = await fetch(`/api/history?${params.toString()}`, {
          signal: controller.signal,
        });
        if (!response.ok) {
          throw new Error(
            t("history.loadFailedWithStatus", { status: response.status }),
          );
        }

        const data = await parseJsonResponse<HistoryResponse>(response);
        let filteredItems = data.items;
        if (selectedCategory === "PRODUCT") {
          filteredItems = data.items.filter(
            (item) => item.altTarget.primaryUsage?.type === "PRODUCT",
          );
        }
        setItems(filteredItems);
        setMeta((prev) => ({
          ...prev,
          total: filteredItems.length,
          totalPages: Math.max(Math.ceil(filteredItems.length / pageSize), 1),
        }));
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") return;
        setError(err instanceof Error ? err.message : t("history.loadFailed"));
      } finally {
        setLoading(false);
      }
    }

    void load();

    return () => controller.abort();
  }, [selectedCategory, selectedPage, t]);

  const pageInfo = useMemo(
    () => `${formatNumber(meta.page, locale)} / ${formatNumber(meta.totalPages, locale)}`,
    [meta.page, meta.totalPages, locale],
  );

  return (
    <s-page heading={t("history.title")}>
      <s-section heading={t("history.filter")}>
        <div className={styles.toolbar}>
          <label className={styles.field}>
            <s-text tone="neutral">{t("history.filter.imageType")}</s-text>
            <select
              className={styles.select}
              value={selectedCategory}
              onChange={(event) =>
                setFilter({ category: event.currentTarget.value as HistoryCategoryFilter })
              }
            >
              {HISTORY_CATEGORY_OPTIONS.map((option) => (
                <option key={option.value || "ALL"} value={option.value}>
                  {t(option.labelKey)}
                </option>
              ))}
            </select>
          </label>
          <s-text tone="neutral">
            {t("history.filter.summary", { count: formatNumber(meta.total, locale) })}
          </s-text>
        </div>
      </s-section>

      <s-section heading={t("history.records")}>
        {error && (
          <div className={styles.errorBox}>
            <s-text tone="critical">{error}</s-text>
          </div>
        )}

        {loading ? (
          <div className={styles.emptyBox}>
            <s-text tone="neutral">{t("history.loading")}</s-text>
          </div>
        ) : items.length === 0 ? (
          <div className={styles.emptyBox}>
            <s-stack direction="block" gap="small">
              <s-heading>{t("history.empty.title")}</s-heading>
              <s-text tone="neutral">{t("history.empty.hint")}</s-text>
            </s-stack>
          </div>
        ) : (
          <>
            <div className={styles.tableWrap}>
              <table className={styles.table}>
                <thead>
                  <tr>
                    <th>{t("history.table.thumbnail")}</th>
                    <th>{t("history.table.position")}</th>
                    <th>{t("history.table.type")}</th>
                    <th>{t("history.table.oldAlt")}</th>
                    <th>{t("history.table.newAlt")}</th>
                    <th>{t("history.table.model")}</th>
                    <th>{t("history.table.writtenAt")}</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((item) => (
                    <tr key={item.id}>
                      <td>
                        {item.altTarget.thumbnailUrl ? (
                          <img
                            className={styles.thumbnail}
                            src={item.altTarget.thumbnailUrl}
                            alt=""
                            loading="lazy"
                          />
                        ) : (
                          <div className={styles.thumbnailFallback}>
                            {t("history.noImage")}
                          </div>
                        )}
                      </td>
                      <td className={styles.textCell}>{formatUsage(item, t)}</td>
                      <td>
                        <span className={styles.badge}>
                          {getHistoryPlaneLabel(item, t)}
                        </span>
                      </td>
                      <td className={styles.textCell}>
                        {item.oldAltText || t("common.none")}
                      </td>
                      <td className={styles.textCell}>{item.newAltText}</td>
                      <td>{item.modelUsed}</td>
                      <td>{formatDateTime(item.writtenAt, timezone, locale)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className={styles.pagination}>
              <button
                type="button"
                className={styles.button}
                disabled={meta.page <= 1}
                onClick={() => setFilter({ page: meta.page - 1 })}
              >
                {t("common.previousPage")}
              </button>
              <s-text tone="neutral">{pageInfo}</s-text>
              <button
                type="button"
                className={styles.button}
                disabled={meta.page >= meta.totalPages}
                onClick={() => setFilter({ page: meta.page + 1 })}
              >
                {t("common.nextPage")}
              </button>
            </div>
          </>
        )}
      </s-section>
    </s-page>
  );
}
