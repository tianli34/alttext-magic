/**
 * File: server/ai/resource-title.server.ts
 * Purpose: 资源标题清洗与解析（Prompt 引擎专用）。
 *
 * 背景：
 *   Shopify 店铺里普遍存在非产品语义的标题——测试商品、复制品（"Copy of ..."）、
 *   以及把后台字段态文案当成标题的脏数据（如 "Inventory Not Tracked"）。
 *   这类标题若原样进入 Prompt，模型会逐字抄进 Alt Text，产出对屏幕阅读器
 *   和 SEO 都是噪声的结果（真实案例：
 *   "The Inventory Not Tracked Snowboard in purple, with geometric graphics..."）。
 *
 * 因此上下文快照在序列化进 Prompt 之前必须清洗，而不是只在指令里口头约束模型：
 *   1. sanitizeResourceTitle  —— 剥离噪声词组、规整空白与残留分隔符、超长截断
 *   2. resolveResourceName    —— 按优先级取出可用标题（resourceTitle 为现行契约）
 *   3. sanitizeContextSnapshot —— 返回清洗后的快照副本，供 JSON 注入使用
 */

import type { ContextSnapshot } from "./ai.types";

/**
 * 标题可能出现的字段名，按优先级排列。
 * resourceTitle 是 ContextBuilderService 的现行契约；
 * 其余为历史 key，保留兼容，避免旧快照（含测试造数）静默失配。
 */
const TITLE_KEYS = [
  "resourceTitle",
  "productTitle",
  "collectionTitle",
  "articleTitle",
  "title",
] as const;

/**
 * 非产品语义的标题噪声，命中即剥离。
 * 只收录「出现在标题里就必然是脏数据」的词组：
 * 不收录 "test"、"draft" 等可能合法出现在商品名里的单词
 * （如 "Test Tube Rack"、"Draft Horse Figurine"），只匹配 "test product" 这类组合。
 */
const NOISE_PATTERNS: readonly RegExp[] = [
  /\binventory\s+(?:not\s+)?tracked\b/gi,
  /\bcopy\s+of\b/gi,
  /\buntitled\b/gi,
  /\bdefault\s+title\b/gi,
  /\bnew\s+product\b/gi,
  /\btest\s+product\b/gi,
  /\bsample\s+product\b/gi,
  /\bdraft\s+product\b/gi,
];

/** 剥离噪声后可能残留在首尾的分隔符与标点 */
const EDGE_SEPARATORS = /^[\s\-–—_|:,.·/\\]+|[\s\-–—_|:,.·/\\]+$/g;

/** 标题进入 Prompt 的长度上限（在单词边界截断） */
const MAX_TITLE_LENGTH = 120;

/**
 * 清洗单个资源标题。
 *
 * @returns 清洗后的标题；若清洗后不剩任何有效内容（或只剩数字/标点）则返回 null，
 *          调用方应据此降级为「无资源元数据」分支。
 */
export function sanitizeResourceTitle(raw: string): string | null {
  let title = raw.normalize("NFKC").trim();
  if (!title) return null;

  for (const pattern of NOISE_PATTERNS) {
    title = title.replace(pattern, " ");
  }

  title = title.replace(/\s+/g, " ").replace(EDGE_SEPARATORS, "").trim();

  if (!title) return null;

  // 只剩数字与标点（SKU、纯编号）对描述图片没有帮助
  if (!/\p{L}/u.test(title)) return null;

  if (title.length > MAX_TITLE_LENGTH) {
    const cut = title.slice(0, MAX_TITLE_LENGTH);
    const lastSpace = cut.lastIndexOf(" ");
    title = (lastSpace > MAX_TITLE_LENGTH * 0.6 ? cut.slice(0, lastSpace) : cut).trim();
  }

  return title;
}

/**
 * 从上下文快照中解析可用的资源名称（已清洗）。
 * 传入的应是 sanitizeContextSnapshot 的输出；重复清洗是幂等的，此处再兜一层。
 */
export function resolveResourceName(snapshot: ContextSnapshot): string | null {
  for (const key of TITLE_KEYS) {
    const value = snapshot[key];
    if (typeof value !== "string") continue;
    const clean = sanitizeResourceTitle(value);
    if (clean) return clean;
  }
  return null;
}

/**
 * 返回删除全部标题键后的快照副本。
 * 用于 FILE_NEUTRAL / SHARED_NEUTRAL：这两种模式的语义是「不得提及具体产品名」，
 * 光在指令里写「不要提」不够——标题只要还留在 JSON 块里，模型就有机会照抄。
 */
export function stripTitleKeys(snapshot: ContextSnapshot): ContextSnapshot {
  const next: ContextSnapshot = { ...snapshot };
  for (const key of TITLE_KEYS) {
    delete next[key];
  }
  return next;
}

/**
 * 返回清洗后的上下文快照副本（不修改入参）。
 * 清洗后为空的标题键会被整键删除——宁可让模型看不到，
 * 也不要把脏标题留在 JSON 里让它有东西可抄。
 */
export function sanitizeContextSnapshot(snapshot: ContextSnapshot): ContextSnapshot {
  const next: ContextSnapshot = { ...snapshot };

  for (const key of TITLE_KEYS) {
    const value = next[key];
    if (typeof value !== "string") continue;

    const clean = sanitizeResourceTitle(value);
    if (clean) {
      next[key] = clean;
    } else {
      delete next[key];
    }
  }

  return next;
}
