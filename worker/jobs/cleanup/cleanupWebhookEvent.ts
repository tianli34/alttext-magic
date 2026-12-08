/**
 * File: worker/jobs/cleanup/cleanupWebhookEvent.ts
 * Purpose: 清理已终结的 WebhookEvent 记录。
 *
 * ### 删除口径（2026-12-08 修正）
 * ```sql
 * WHERE (processed_at IS NOT NULL OR status = 'COALESCED')
 *   AND created_at < NOW() - make_interval(days => $1)
 * ```
 * 旧实现只写 `processed_at IS NOT NULL`，导致 COALESCED（被 debounce 合并掉的事件）
 * 永远不满足条件 —— 生产实测 2,332 条 COALESCED 从 12-05 起永久驻留，单条 payload
 * 平均 90KB，是 48MB 表体积的主要来源之一。
 *
 * ### 为什么保留 PENDING / PROCESSING / FAILED
 * - PENDING：可能仍在 debounce 窗口（60s）或队列等待中；
 * - PROCESSING：由 lock-reaper 负责回收卡死；
 * - FAILED：需要保留现场供排查，超期未终结的数量由 backlog 统计告警。
 *
 * ### payload 与行的区别
 * 行要留（幂等索引 + 前端列表 + 重试载体），payload 不必留：
 * 处理终态时已被置空（见 webhook-event.service.ts 的 mark* 系列），
 * 因此这里的 DELETE 不会误删「还没被读过」的原始报文。
 */

import type { PrismaClient } from "@prisma/client";
import { env } from "../../../server/config/env.js";
import { createLogger } from "../../../server/utils/logger.js";
import {
  WEBHOOK_EVENT_DELETE_BATCH_SIZE,
  buildWebhookRetentionWhereSql,
  buildWebhookStaleBacklogSql,
  resolveWebhookRetentionDays,
} from "./webhook-retention.js";

const log = createLogger({ module: "cleanup-webhook-event" });

/** 单次子任务执行结果 */
export interface CleanupResult {
  /** 子任务名称 */
  task: string;
  /** 总删除行数 */
  deleted_rows: number;
  /** 执行耗时（毫秒） */
  duration_ms: number;
}

/**
 * 批量删除已终结且超过留存期的 WebhookEvent 记录。
 *
 * 采用 LIMIT 分批，避免一次 DELETE 产生大量死元组与 WAL 峰值。
 *
 * @param client PrismaClient 实例
 * @returns 删除行数与耗时
 */
export async function cleanupWebhookEvent(client: PrismaClient): Promise<CleanupResult> {
  const start = Date.now();
  const retentionDays = resolveWebhookRetentionDays(env.WEBHOOK_EVENT_RETENTION_DAYS);
  const whereSql = buildWebhookRetentionWhereSql();
  let totalDeleted = 0;

  while (true) {
    const result = await client.$executeRawUnsafe(
      `DELETE FROM webhook_events WHERE id IN (
        SELECT id FROM webhook_events
        WHERE ${whereSql}
        LIMIT $2
      )`,
      retentionDays,
      WEBHOOK_EVENT_DELETE_BATCH_SIZE,
    );
    totalDeleted += result;
    if (result < WEBHOOK_EVENT_DELETE_BATCH_SIZE) break;
  }

  // 观测：超期仍未终结的事件不会被上面的谓词删除，必须让它可见
  const backlogRows = await client.$queryRawUnsafe<
    Array<{ pending: number; processing: number; failed: number }>
  >(buildWebhookStaleBacklogSql(), retentionDays);
  const backlog = backlogRows[0];

  const duration_ms = Date.now() - start;
  log.info(
    {
      deleted_rows: totalDeleted,
      retention_days: retentionDays,
      stale_pending: backlog?.pending ?? 0,
      stale_processing: backlog?.processing ?? 0,
      stale_failed: backlog?.failed ?? 0,
      duration_ms,
    },
    "cleanup-webhook-event.done",
  );

  if (backlog && backlog.pending + backlog.processing + backlog.failed > 0) {
    log.warn(
      {
        stale_pending: backlog.pending,
        stale_processing: backlog.processing,
        stale_failed: backlog.failed,
        retention_days: retentionDays,
      },
      "cleanup-webhook-event.stale-backlog",
    );
  }

  return { task: "cleanupWebhookEvent", deleted_rows: totalDeleted, duration_ms };
}
