/**
 * File: server/modules/webhook/resource-gid.ts
 * Purpose: 从 webhook payload 中稳定提取资源 GID（单一事实来源）。
 *
 * 背景（生产事故根因）：
 * Shopify 管理端 webhook（REST 形态）的数字主键是 number，例如
 *   products/create → { "id": 15536632889478, "admin_graphql_api_id": "gid://shopify/Product/15536632889478" }
 * 而本应用下游（GraphQL 查询、alt_target.write_target_id、image_usage.usage_id）全链路只认 GID。
 * 早期实现只接受「字符串且以 gid:// 开头」的 id，导致生产环境所有增量事件被判为
 * no_resource_id 后静默丢弃：事件停在 PENDING，Dashboard 反馈卡永久显示「同步中」。
 *
 * 约定：
 * - 优先使用 admin_graphql_api_id（已是 GID，且类型明确）；
 * - 兼容字符串 GID（部分 topic 只回传 gid）；
 * - 数字主键按资源类型补全 GID 前缀。
 */

/** 资源类型 → GID 前缀 */
const GID_PREFIX = {
  Product: "gid://shopify/Product/",
  Collection: "gid://shopify/Collection/",
} as const;

/** 支持的资源类型 */
export type ResourceKind = keyof typeof GID_PREFIX;

/** 纯数字主键（字符串形态） */
const NUMERIC_ID_PATTERN = /^\d+$/;

/**
 * 将单个候选值转换为指定类型的 GID。
 *
 * @param value 候选值（payload 中的字段）
 * @param prefix 目标资源类型的 GID 前缀
 * @returns 合法 GID；无法转换时返回 null
 */
function toGid(value: unknown, prefix: string): string | null {
  if (typeof value === "string") {
    // 已是 GID：仅当类型匹配时采用，避免把商品 GID 写进集合字段
    if (value.startsWith(prefix)) {
      return value;
    }
    // 字符串形态的数字主键
    if (NUMERIC_ID_PATTERN.test(value)) {
      return `${prefix}${value}`;
    }
    return null;
  }

  // 数字主键（Shopify REST webhook 的常态）
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
    return `${prefix}${value}`;
  }

  return null;
}

/**
 * 从 webhook payload 中提取资源 GID。
 *
 * 依次尝试 admin_graphql_api_id 与 id，任一可转换即返回；
 * 都不满足时返回 null，由调用方决定降级策略（禁止静默丢弃事件）。
 *
 * @param payload webhook 原始 payload
 * @param kind 期望的资源类型
 * @returns 资源 GID 或 null
 */
export function extractResourceGid(
  payload: unknown,
  kind: ResourceKind,
): string | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return null;
  }

  const record = payload as Record<string, unknown>;
  const prefix = GID_PREFIX[kind];

  return toGid(record.admin_graphql_api_id, prefix) ?? toGid(record.id, prefix);
}
