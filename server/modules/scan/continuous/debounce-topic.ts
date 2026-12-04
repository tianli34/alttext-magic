/**
 * File: server/modules/scan/continuous/debounce-topic.ts
 * Purpose: 增量扫描的 topic 归一化与路由判定（单一事实来源）。
 *
 * 背景：
 * Shopify 经 authenticate.webhook 返回的 topic 为「大写下划线」形态（如 PRODUCTS_UPDATE），
 * 而业务侧常量习惯写「小写斜杠」形态（如 products/update）。
 * 历史实现直接用 Set.has(topic) 比较小写斜杠常量，导致生产环境永远判定失败，
 * 增量扫描链路从未被触发（事件被静默丢弃）。
 *
 * 约定：
 * - 本模块对外只接受任意形态的 topic，内部一律先归一化为大写下划线形态再比较；
 * - 下游（debounce key、job payload、processor 分发、scope 映射）统一使用归一化形态，
 *   避免同一商品因形态不同产生两个 debounce key 或落到 unknown_topic 分支。
 */
import { normalizeWebhookTopic } from "../../webhook/webhook-topic-registry";

/**
 * 需要走 debounce 路由（增量扫描）的归一化 topic 列表。
 * - PRODUCTS_UPDATE / COLLECTIONS_UPDATE：编辑现有资源
 * - PRODUCTS_CREATE：新建商品（带图）即时扫描，不依赖 Shopify 是否补发 update
 *
 * 导出为数组供聚合查询（SQL IN 条件）复用，避免各处重复硬编码主题字符串。
 */
export const DEBOUNCE_TOPIC_LIST = [
  "PRODUCTS_CREATE",
  "PRODUCTS_UPDATE",
  "COLLECTIONS_UPDATE",
] as const;

/** 需要走 debounce 路由（增量扫描）的归一化 topic 集合。 */
const DEBOUNCE_TOPICS: ReadonlySet<string> = new Set(DEBOUNCE_TOPIC_LIST);

/** 增量扫描目标资源类型。 */
export type DebounceTarget = "PRODUCT" | "COLLECTION";

/** 归一化 topic → 增量扫描目标资源类型。 */
const TOPIC_TARGET_MAP: Readonly<Record<string, DebounceTarget>> = {
  PRODUCTS_CREATE: "PRODUCT",
  PRODUCTS_UPDATE: "PRODUCT",
  COLLECTIONS_UPDATE: "COLLECTION",
};

/**
 * 判断 topic 是否需要走 debounce 路由（增量扫描）。
 * 入参可为任意形态（PRODUCTS_UPDATE / products/update），内部统一归一化后比较。
 */
export function isDebounceTopic(topic: string): boolean {
  return DEBOUNCE_TOPICS.has(normalizeWebhookTopic(topic));
}

/**
 * 解析 topic 对应的增量扫描目标资源类型。
 * 未纳入增量扫描的 topic 返回 null，由调用方记录 unknown_topic 并结束。
 */
export function resolveDebounceTarget(topic: string): DebounceTarget | null {
  return TOPIC_TARGET_MAP[normalizeWebhookTopic(topic)] ?? null;
}

/**
 * 将 topic 归一化为下游统一形态（大写下划线）。
 * 供 debounce key、job payload 与日志使用，保证全链路形态一致。
 */
export function toCanonicalTopic(topic: string): string {
  return normalizeWebhookTopic(topic);
}
