/**
 * File: worker/jobs/cleanup/cleanupJob.ts
 * Purpose: Cleanup 主 handler —— 按 mode 串行调用子任务，汇总记录每个子任务的 deleted_rows 与 duration_ms。
 *
 * ### 两种执行范围
 * - `full`（每日 02:00 UTC 定时任务）：跑下面全部 5 个子任务
 * - `retention`（扫描发布完成后即时触发）：只跑 cleanupStaging，让「每店最近 N 次」
 *   在每次扫描后收敛，而不是等下一次每日清理 —— 2026-12-09 磁盘写满事故的直接对策
 *
 * ### 子任务列表
 * 1. cleanupAltDraft     — 清理过期 AltDraft
 * 2. cleanupAuditLog     — 清理 90 天前的审计日志
 * 3. cleanupStaging      — 清理 staging 表与 scan_result 表（每店保留最近 N 次 + 30 天兜底）
 * 4. cleanupFailedAttempt — 清理失败 attempt（7 天）
 * 5. cleanupWebhookEvent — 清理已终结的 webhook 事件（默认 2 天，含 COALESCED）
 */

import type { PrismaClient } from "@prisma/client";
import type { CleanupMode } from "../../../server/queues/cleanup.queue.js";
import { createLogger } from "../../../server/utils/logger.js";
import { cleanupAltDraft } from "./cleanupAltDraft.js";
import { cleanupAuditLog } from "./cleanupAuditLog.js";
import { cleanupStaging } from "./cleanupStaging.js";
import { cleanupFailedAttempt } from "./cleanupFailedAttempt.js";
import { cleanupWebhookEvent } from "./cleanupWebhookEvent.js";

const log = createLogger({ module: "cleanup-job" });

/** 单个子任务的执行结果 */
export interface SubTaskResult {
  /** 子任务名称 */
  task: string;
  /** 总删除行数 */
  deleted_rows: number;
  /** 执行耗时（毫秒） */
  duration_ms: number;
}

/** 整体 Cleanup Job 的执行结果 */
export interface CleanupJobResult {
  /** 触发来源 */
  source: string;
  /** 执行范围 */
  mode: CleanupMode;
  /** 总耗时（毫秒） */
  total_duration_ms: number;
  /** 各子任务结果 */
  subtasks: SubTaskResult[];
}

/** 子任务签名 */
type CleanupSubTask = (client: PrismaClient) => Promise<SubTaskResult>;

/**
 * `full` 模式：全部 5 个子任务（每日 02:00 UTC 定时任务使用）。
 */
const FULL_TASK_LIST: Array<{ name: string; fn: CleanupSubTask }> = [
  { name: "cleanupAltDraft", fn: cleanupAltDraft },
  { name: "cleanupAuditLog", fn: cleanupAuditLog },
  { name: "cleanupStaging", fn: cleanupStaging },
  { name: "cleanupFailedAttempt", fn: cleanupFailedAttempt },
  { name: "cleanupWebhookEvent", fn: cleanupWebhookEvent },
];

/**
 * `retention` 模式：只跑扫描留存清理（扫描发布完成后即时触发）。
 *
 * 为什么要单独一个模式：另外四个子任务是「按天维护」性质的（过期草稿、90 天审计日志、
 * 失败 attempt、webhook 事件），每店高频扫描时会被放大成每天十几次全表批量清理，
 * 纯属浪费；而发布后真正需要立即收敛的只有 scan_result_* / stg_* 的留存上界。
 */
const RETENTION_TASK_LIST: Array<{ name: string; fn: CleanupSubTask }> = [
  { name: "cleanupStaging", fn: cleanupStaging },
];

/**
 * 串行执行所有 Cleanup 子任务。
 *
 * ### 设计决策
 * - **串行执行**：避免并发删除导致的锁争用与死锁风险。
 * - **单子任务失败不中断**：catch 错误后记录，继续执行后续子任务。
 * - **每子任务记录指标**：deleted_rows + duration_ms 用于可观测性。
 *
 * @param client PrismaClient 实例（可选，默认使用全局单例）
 * @param source 触发来源（scheduled / post-publish / manual）
 * @param mode   执行范围（full = 全部子任务；retention = 仅扫描留存清理）
 * @returns 整体执行结果
 */
export async function runCleanupJob(
  client?: PrismaClient,
  source = "scheduled",
  mode: CleanupMode = "full",
): Promise<CleanupJobResult> {
  const start = Date.now();
  // 懒加载全局 Prisma 单例
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- 运行时保护
  const db = client ?? (await import("../../../server/db/prisma.server.js")).default;

  const subtasks: SubTaskResult[] = [];

  // 按执行范围选择子任务列表（串行执行）
  const taskList = mode === "retention" ? RETENTION_TASK_LIST : FULL_TASK_LIST;

  for (const { name, fn } of taskList) {
    try {
      log.info({ task: name }, "cleanup.subtask.start");
      const result = await fn(db);
      subtasks.push(result);
      log.info(
        { task: name, deleted_rows: result.deleted_rows, duration_ms: result.duration_ms },
        "cleanup.subtask.done",
      );
    } catch (error: unknown) {
      const err = error instanceof Error ? error.message : String(error);
      log.error({ task: name, err }, "cleanup.subtask.failed");
      subtasks.push({
        task: name,
        deleted_rows: 0,
        duration_ms: 0,
      });
    }
  }

  const total_duration_ms = Date.now() - start;
  const result: CleanupJobResult = {
    source,
    mode,
    total_duration_ms,
    subtasks,
  };

  log.info(
    {
      source,
      mode,
      total_duration_ms,
      subtasks: subtasks.map((s) => `${s.task}:${s.deleted_rows}rows/${s.duration_ms}ms`),
    },
    "cleanup-job.completed",
  );

  return result;
}
