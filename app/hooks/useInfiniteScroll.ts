/**
 * File: app/hooks/useInfiniteScroll.ts
 * Purpose: 基于 IntersectionObserver 的无限滚动 Hook。
 *          两种触发方式共存于同一个观察器：
 *          1) 列表末尾哨兵（rootMargin 提前量，快速拖到底部时的兜底）；
 *          2) 提前锚点：倒数第 prefetchItems 个条目进入视口即加载，
 *             按条目数计距底距离，与行高无关（窗口缩放/行高变化都不影响）。
 */
import { useEffect, useRef, useState, type RefObject } from "react";

interface UseInfiniteScrollOptions {
  /** 是否还有更多数据可加载 */
  hasMore: boolean;
  /** 是否正在加载中 */
  loading: boolean;
  /** 触底回调 */
  onLoadMore: () => void;
  /**
   * 列表容器（条目为其直接子元素）。提供后启用「按条目数提前触发」：
   * 距列表末尾还剩 prefetchItems 个条目时即开始加载。
   */
  containerRef?: RefObject<HTMLElement | null>;
  /**
   * 当前已渲染的条目数。仅作为 effect 依赖使用——
   * 条目增删不会改变 containerRef 本身，observer 需要据此重新绑定锚点。
   */
  itemCount?: number;
  /** 距列表末尾多少个条目时提前加载（默认 5；<= 0 表示不启用） */
  prefetchItems?: number;
  /** IntersectionObserver 阈值（默认 0） */
  threshold?: number;
  /** 哨兵 IntersectionObserver rootMargin（默认 "200px" —— 提前触发） */
  rootMargin?: string;
}

/**
 * 返回一个回调 ref，挂载到用于观测的哨兵元素上。
 * 当哨兵或提前锚点进入视口且 hasMore && !loading 时自动调用 onLoadMore。
 *
 * 使用回调 ref（而非普通 ref）保证：每当哨兵 DOM 节点挂载/卸载时，
 * 观测器都会随 effect 重新建立。若不追踪节点本身，切换 scope/状态导致
 * 列表重渲染、nextCursor 恰好返回相同值时，effect 的依赖不变，新节点
 * 永远不会被观测，从而滚动到底部不再触发加载。
 */
export function useInfiniteScroll({
  hasMore,
  loading,
  onLoadMore,
  containerRef,
  itemCount,
  prefetchItems = 5,
  threshold = 0,
  rootMargin = "200px",
}: UseInfiniteScrollOptions) {
  // 用 ref 保存最新回调，避免 onLoadMore 身份变化（如依赖 nextCursor）时
  // 频繁断开/重建观测器。写入放在 effect 中：IntersectionObserver 的回调
  // 是异步触发的，等它真正执行时 ref 已更新为最新回调。
  const onLoadMoreRef = useRef(onLoadMore);
  useEffect(() => {
    onLoadMoreRef.current = onLoadMore;
  }, [onLoadMore]);

  // 哨兵节点本身作为状态依赖：节点挂载/卸载会触发 effect 重新建立观测。
  const [sentinel, setSentinel] = useState<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!hasMore || loading) return;

    const observer = new IntersectionObserver(
      (entries) => {
        // 哨兵与提前锚点共用观察器，任一命中即加载。
        if (entries.some((entry) => entry.isIntersecting)) {
          onLoadMoreRef.current();
        }
      },
      { threshold, rootMargin },
    );

    // 目标 1：末尾哨兵（兜底，按 rootMargin 提前量触发）。
    let hasTarget = false;
    if (sentinel) {
      observer.observe(sentinel);
      hasTarget = true;
    }

    // 目标 2：提前锚点 —— 倒数第 prefetchItems 个条目刚进入视口时，
    // 列表下方恰好还剩 prefetchItems 个条目。用条目数而非像素计距底距离，
    // 行高不均（缩略图尺寸差异、展开的影响范围面板）时依然准确。
    const container = containerRef?.current;
    const anchorIndex = (itemCount ?? 0) - prefetchItems;
    if (
      container &&
      prefetchItems > 0 &&
      anchorIndex >= 0 &&
      container.children.length > 0
    ) {
      const anchor = container.children.item(
        Math.min(anchorIndex, container.children.length - 1),
      );
      if (anchor && anchor !== sentinel) {
        observer.observe(anchor);
        hasTarget = true;
      }
    }

    if (!hasTarget) {
      observer.disconnect();
      return;
    }

    return () => {
      observer.disconnect();
    };
  }, [
    sentinel,
    hasMore,
    loading,
    threshold,
    rootMargin,
    containerRef,
    itemCount,
    prefetchItems,
  ]);

  return setSentinel;
}
