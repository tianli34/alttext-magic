/**
 * File: app/hooks/useInfiniteScroll.ts
 * Purpose: 基于 IntersectionObserver 的无限滚动 Hook。
 *          哨兵元素进入「视口 + rootMargin 扩展区」时触发回调。
 *          提前量由调用方以 rootMargin 像素值传入（页面侧按实测行高把
 *          「距底部 N 个条目」换算成像素，见 app.candidates.tsx）。
 */
import { useEffect, useRef, useState } from "react";

interface UseInfiniteScrollOptions {
  /** 是否还有更多数据可加载 */
  hasMore: boolean;
  /** 是否正在加载中 */
  loading: boolean;
  /** 触底回调 */
  onLoadMore: () => void;
  /** IntersectionObserver 阈值（默认 0） */
  threshold?: number;
  /**
   * IntersectionObserver rootMargin（默认 "200px" —— 提前触发）。
   * 需要「距底部 N 个条目就加载」时，由调用方按实测行高换算后传入，
   * 例如 "0px 0px 1450px 0px"。
   */
  rootMargin?: string;
}

/**
 * 返回一个回调 ref，挂载到用于观测的哨兵元素上。
 * 当哨兵进入「视口 + rootMargin」且 hasMore && !loading 时自动调用 onLoadMore。
 *
 * 使用回调 ref（而非普通 ref）保证：每当哨兵 DOM 节点挂载/卸载时，
 * 观测器都会随 effect 重新建立。若不追踪节点本身，切换 scope/状态导致
 * 列表重渲染、nextCursor 恰好返回相同值时，effect 的依赖不变，新节点
 * 永远不会被观测，从而滚动到底部不再触发加载。
 *
 * 注意：这里只观测哨兵这一个元素，不去观测列表里的条目元素。
 * 早先的实现把「倒数第 N 个条目」当作观测目标，实测在 Polaris 自定义元素
 * 行上不产生交集回调（触发点始终停在列表末尾），提前量配置因此形同虚设；
 * 哨兵是普通 div，布局盒稳定，配合 rootMargin 才能可靠控制触发距离。
 */
export function useInfiniteScroll({
  hasMore,
  loading,
  onLoadMore,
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
    if (!sentinel) return;
    if (!hasMore || loading) return;

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          onLoadMoreRef.current();
        }
      },
      { threshold, rootMargin },
    );

    observer.observe(sentinel);

    return () => {
      observer.disconnect();
    };
  }, [sentinel, hasMore, loading, threshold, rootMargin]);

  return setSentinel;
}
