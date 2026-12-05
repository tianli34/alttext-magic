/**
 * File: app/hooks/useCreditLedger.ts
 * Purpose: 额度明细两个选项卡的数据源 —— 获得额度（grants）与消耗额度（consumptions）各自分页。
 *
 * 两个列表独立请求、独立游标：切换选项卡不需要重新拉取，也不会互相影响「加载更多」。
 */
import { useCallback, useEffect, useState } from 'react';
import type {
  BillingConsumptionsResponse,
  BillingGrantsResponse,
  CreditConsumptionBatchView,
  CreditGrantView,
  CreditLedgerTabKey,
} from '../components/billing/types';
import {
  extractResponseError,
  parseJsonResponse,
} from '../lib/http-error';
import { useT } from '../i18n/provider';

/** 单页条数 */
const PAGE_SIZE = 20;

/** 分页列表的对外状态 */
export interface PagedLedgerState<T> {
  /** 已加载的数据（时间倒序） */
  items: T[];
  /** 首屏加载中 */
  loading: boolean;
  /** 加载更多中 */
  loadingMore: boolean;
  /** 错误信息 */
  error: string | null;
  /** 是否还有下一页 */
  hasMore: boolean;
  /** 加载下一页 */
  loadMore: () => void;
  /** 重新拉取（回到第一页） */
  refresh: () => void;
}

/** 接口响应到列表项的映射结果 */
interface PageSlice<T> {
  items: T[];
  nextCursor: string | null;
}

/** 获得额度的响应映射 */
function pickGrants(response: BillingGrantsResponse): PageSlice<CreditGrantView> {
  return { items: response.grants, nextCursor: response.nextCursor };
}

/** 消耗额度的响应映射 */
function pickConsumptions(
  response: BillingConsumptionsResponse,
): PageSlice<CreditConsumptionBatchView> {
  return { items: response.batches, nextCursor: response.nextCursor };
}

/**
 * 通用分页拉取。
 *
 * @param view 视图标识（同时作为请求参数与错误文案来源）
 * @param pick 响应映射（必须是稳定引用，模块级常量）
 */
function usePagedLedger<TResponse, TItem>(
  view: CreditLedgerTabKey,
  pick: (response: TResponse) => PageSlice<TItem>,
): PagedLedgerState<TItem> {
  const t = useT();
  const [items, setItems] = useState<TItem[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);

  const endpoint = `/api/billing/ledger?view=${view}`;

  // 首屏加载
  const fetchFirstPage = useCallback(
    async (signal: AbortSignal) => {
      setLoading(true);
      setError(null);

      try {
        const response = await fetch(`${endpoint}&limit=${PAGE_SIZE}`, { signal });

        if (!response.ok) {
          throw new Error(await extractResponseError(response));
        }

        const payload = await parseJsonResponse<TResponse>(response);
        const page = pick(payload);
        setItems(page.items);
        setNextCursor(page.nextCursor);
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          return;
        }
        setError(err instanceof Error ? err.message : t('billing.ledger.loadFailed'));
      } finally {
        setLoading(false);
      }
    },
    [endpoint, pick, t],
  );

  useEffect(() => {
    const controller = new AbortController();
    fetchFirstPage(controller.signal);

    return () => {
      controller.abort();
    };
  }, [fetchFirstPage, refreshKey]);

  // 加载下一页
  const loadMore = useCallback(() => {
    if (!nextCursor || loadingMore || loading) return;

    setLoadingMore(true);
    setError(null);

    void (async () => {
      try {
        const response = await fetch(
          `${endpoint}&limit=${PAGE_SIZE}&cursor=${encodeURIComponent(nextCursor)}`,
        );

        if (!response.ok) {
          throw new Error(await extractResponseError(response));
        }

        const payload = await parseJsonResponse<TResponse>(response);
        const page = pick(payload);
        setItems((prev) => [...prev, ...page.items]);
        setNextCursor(page.nextCursor);
      } catch (err) {
        setError(err instanceof Error ? err.message : t('common.loadMoreFailed'));
      } finally {
        setLoadingMore(false);
      }
    })();
  }, [endpoint, nextCursor, loadingMore, loading, pick, t]);

  const refresh = useCallback(() => {
    setRefreshKey((prev) => prev + 1);
  }, []);

  return {
    items,
    loading,
    loadingMore,
    error,
    hasMore: nextCursor !== null,
    loadMore,
    refresh,
  };
}

/** 额度明细两个选项卡的数据 */
export interface UseCreditLedgerResult {
  /** 获得额度（逐笔发放） */
  grants: PagedLedgerState<CreditGrantView>;
  /** 消耗额度（按任务批次） */
  consumptions: PagedLedgerState<CreditConsumptionBatchView>;
}

export function useCreditLedger(): UseCreditLedgerResult {
  const grants = usePagedLedger<BillingGrantsResponse, CreditGrantView>(
    'grants',
    pickGrants,
  );
  const consumptions = usePagedLedger<BillingConsumptionsResponse, CreditConsumptionBatchView>(
    'consumptions',
    pickConsumptions,
  );

  return { grants, consumptions };
}
