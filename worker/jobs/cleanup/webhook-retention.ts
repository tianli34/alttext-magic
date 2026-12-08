/**
 * File: worker/jobs/cleanup/webhook-retention.ts
 * Purpose: WebhookEvent 留存策略（纯逻辑，不依赖 env / Prisma / 日志）。
 *
 * ### 为什么需要单独一层
 * `webhook_events` 单表曾占到 48MB，而 heap 仅 1.7MB —— 体积几乎全在 payload 的 TOAST。
 * 行的用途只有三个（幂等去重、前端「最近增量同步」列表、通用队列失败重试），
 * 而 payload 只被 BULK_OPERATIONS_FINISH / PRODUCTS_DELETE 消费；
 * debounce 类（PRODUCTS_CREATE/UPDATE、COLLECTIONS_UPDATE）全链路只用 webhookEventId。
 * 因此留存口径分两件事：行按时间收敛，payload 在处理终态时即置空（见 webhook-event.service.ts）。
 *
 * ### 可删条件
 * ```sql
 * (processed_at IS NOT NULL OR status = 'COALESCED')
 *   AND created_at < NOW() - make_interval(days => $1)
 * ```
 * - `processed_at` 覆盖 PROCESSED / SKIPPED_*（markProcessed / markSkipped 都会写它）；
 * - `COALESCED` 是被合并进 head 的事件，本身永远不会再被处理，但不写 processed_at，
 *   旧实现因此把它们永久留了下来（生产实测 2,332 条、最老 12-05）；
 * - PENDING / PROCESSING / FAILED 一律不删：前两者可能仍在 debounce 窗口或重试中，
 *   FAILED 需要保留现场供排查（超期未终结的数量由 backlog 统计单独告警）。
 */

/** 留存默认天数：前端「最近增量同步」窗口是 24 小时，2 天留一倍余量供排查 */
export const WEBHOOK_EVENT_RETENTION_DEFAULT_DAYS = 2;

/** 留存天数上限：再长就失去数据最小化意义（payload 大，单条可达 90KB） */
export const WEBHOOK_EVENT_RETENTION_MAX_DAYS = 30;

/** 每批删除行数上限（与其它 cleanup 子任务一致，避免长事务与 WAL 峰值） */
export const WEBHOOK_EVENT_DELETE_BATCH_SIZE = 1000;

/**
 * 归一化留存天数：缺省走默认值，越界做 clamp。
 *
 * @param raw 原始配置（可能来自 env，为 undefined / null / NaN）
 */
export function resolveWebhookRetentionDays(raw?: number | null): number {
  if (!Number.isFinite(raw)) return WEBHOOK_EVENT_RETENTION_DEFAULT_DAYS;
  return Math.min(
    WEBHOOK_EVENT_RETENTION_MAX_DAYS,
    Math.max(1, Math.trunc(raw as number)),
  );
}

/**
 * `webhook_events` 的删除谓词。
 *
 * 参数：`$1 = retentionDays (int)`。返回不含 WHERE 关键字的条件文本，
 * 直接嵌进 `DELETE ... WHERE id IN (SELECT id ... WHERE <此条件> LIMIT $2)`。
 */
export function buildWebhookRetentionWhereSql(): string {
  return `
    (processed_at IS NOT NULL OR status = 'COALESCED')
    AND created_at < NOW() - make_interval(days => $1)
  `;
}

/**
 * 超期仍未终结的事件统计（PENDING / PROCESSING / FAILED）。
 *
 * 这些行不会被上面的谓词删除，若长期堆积就是「永久驻留」—— 必须可见，
 * 否则「留存 N 天」的上界在失败事件上不成立。
 *
 * 参数：`$1 = retentionDays (int)`。返回列：`pending` / `processing` / `failed`。
 */
export function buildWebhookStaleBacklogSql(): string {
  return `
    SELECT
      count(*) FILTER (WHERE status = 'PENDING')::int AS pending,
      count(*) FILTER (WHERE status = 'PROCESSING')::int AS processing,
      count(*) FILTER (WHERE status = 'FAILED')::int AS failed
    FROM webhook_events
    WHERE status IN ('PENDING', 'PROCESSING', 'FAILED')
      AND created_at < NOW() - make_interval(days => $1)
  `;
}

/**
 * 终态事件的统一 payload 占位值。
 *
 * 定义在 `server/modules/webhook/webhook.types.ts`（server 层是写入方），
 * 这里只做转发，便于验证脚本与单测从同一处取值。
 */
export { EMPTY_WEBHOOK_PAYLOAD } from "../../../server/modules/webhook/webhook.types.js";
