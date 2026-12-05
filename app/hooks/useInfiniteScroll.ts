/**
 * File: app/hooks/useInfiniteScroll.ts
 * Purpose: 无限滚动 Hook —— 哨兵距可视区底部不足 thresholdPx 时触发加载。
 *
 * 实现要点：
 * 1) 不用 IntersectionObserver + rootMargin。滚动发生在内层 overflow 容器时，
 *    浏览器会先按祖先裁剪目标，rootMargin 只扩展视口矩形，提前量完全失效
 *    （实测见 scripts/verify-prefetch-scroll.ts）。
 * 2) 改为几何测量 + 滚动事件：在 document 上以捕获阶段监听 scroll，
 *    这样无论实际滚动的是窗口还是某个内层容器都能收到通知。
 * 3) 用 requestAnimationFrame 合并滚动回调，避免高频重算。
 */
import { useEffect, useRef, useState } from "react";
import { getDistanceToVisibleBottom } from "../lib/scroll-prefetch";

interface UseInfiniteScrollOptions {
  /** 是否还有更多数据可加载 */
  hasMore: boolean;
  /** 是否正在加载中 */
  loading: boolean;
  /** 触发加载的回调 */
  onLoadMore: () => void;
  /** 距可视区底部多少像素时触发（默认 200） */
  thresholdPx?: number;
  /**
   * 触发重新检查的额外依赖（通常传已加载条目数）。
   * 条目变化后布局会变，需要重新判断一次是否已进入触发区。
   */
  checkKey?: number;
}

/**
 * 返回一个回调 ref，挂载到哨兵元素上。
 * 当哨兵距可视区底部不足 thresholdPx 且 hasMore && !loading 时调用 onLoadMore。
 *
 * 使用回调 ref（而非普通 ref）保证：哨兵 DOM 节点挂载/卸载时，监听器与
 * 首次检查都会随 effect 重新建立。若不追踪节点本身，切换 scope 导致列表
 * 重渲染、nextCursor 恰好返回相同值时，effect 依赖不变，新节点不会被检查，
 * 滚动到底部也就不再触发加载。
 */
export function useInfiniteScroll({
  hasMore,
  loading,
  onLoadMore,
  thresholdPx = 200,
  checkKey,
}: UseInfiniteScrollOptions) {
  // 用 ref 保存最新回调，避免 onLoadMore 身份变化时反复重装监听。
  // 写入放在 effect 中：滚动回调是异步触发的，执行时 ref 已是最新值。
  const onLoadMoreRef = useRef(onLoadMore);
  useEffect(() => {
    onLoadMoreRef.current = onLoadMore;
  }, [onLoadMore]);

  // 哨兵节点本身作为状态依赖：节点挂载/卸载会触发 effect 重新建立检查。
  const [sentinel, setSentinel] = useState<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!sentinel || !hasMore || loading) return;

    let frame = 0;

    const check = () => {
      frame = 0;
      if (getDistanceToVisibleBottom(sentinel) <= thresholdPx) {
        onLoadMoreRef.current();
      }
    };

    const scheduleCheck = () => {
      if (frame === 0) frame = window.requestAnimationFrame(check);
    };

    // 捕获阶段监听：scroll 不冒泡，但在 document 上捕获可收到任意容器的滚动。
    document.addEventListener("scroll", scheduleCheck, { capture: true, passive: true });
    window.addEventListener("resize", scheduleCheck);

    // 立即检查一次：列表不足一屏、或刚追加完数据时，可能已经落在触发区内。
    check();

    return () => {
      document.removeEventListener("scroll", scheduleCheck, { capture: true });
      window.removeEventListener("resize", scheduleCheck);
      if (frame !== 0) window.cancelAnimationFrame(frame);
    };
  }, [sentinel, hasMore, loading, thresholdPx, checkKey]);

  return setSentinel;
}
