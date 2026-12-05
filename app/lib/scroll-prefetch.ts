/**
 * File: app/lib/scroll-prefetch.ts
 * Purpose: 计算无限滚动哨兵「距离可视区底部还有多少像素」。
 *
 * 为什么不用 IntersectionObserver + rootMargin：
 * 当滚动发生在一个带 overflow 的祖先容器里时，浏览器会先把目标元素按祖先的
 * 裁剪区裁剪，再与「根矩形 + rootMargin」求交；rootMargin 只能扩展根（视口）
 * 矩形，扩不到被祖先裁掉的部分，提前量因此完全失效。
 * 实测（scripts/verify-prefetch-scroll.ts）：容器内滚动、rootMargin 1450px，
 * 触发时 scrollTop=4600（等同贴底）；改成直接比较几何距离后，触发点提前到
 * 3200，符合预期。
 *
 * 所以这里不做「相交判断」，只做几何测量：哨兵顶部 vs 最近可滚动祖先的可视底部。
 * getBoundingClientRect() 返回的是未裁剪的几何位置，不受祖先 overflow 影响。
 */

/** 找到最近的可滚动祖先；返回 null 表示由窗口（document）滚动 */
export function findScrollContainer(el: HTMLElement): HTMLElement | null {
  let node = el.parentElement;
  while (node) {
    const { overflowY } = getComputedStyle(node);
    if (
      (overflowY === "auto" || overflowY === "scroll") &&
      node.scrollHeight > node.clientHeight + 1
    ) {
      return node;
    }
    node = node.parentElement;
  }
  return null;
}

/**
 * 哨兵顶部距可视区底部的像素距离。
 * 正数 = 还在可视区下方（越大越远）；<= 0 = 已经进入可视区。
 */
export function getDistanceToVisibleBottom(el: HTMLElement): number {
  const viewportBottom = window.innerHeight;
  const container = findScrollContainer(el);
  // 容器可能比视口还高，此时真正的可视底是两者中更靠上的那个。
  const visibleBottom = container
    ? Math.min(container.getBoundingClientRect().bottom, viewportBottom)
    : viewportBottom;

  return el.getBoundingClientRect().top - visibleBottom;
}
