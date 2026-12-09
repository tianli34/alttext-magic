/**
 * File: server/queues/cleanup.queue.ts
 * Purpose: cleanup 队列模块——声明期，后续 Task 实现。
 */
import { Queue } from "bullmq";
import { queueConnection } from "./connection";
import { CLEANUP_QUEUE_NAME } from "../config/queue-names";
import { createLogger } from "../utils/logger";

const logger = createLogger({ module: "cleanup-queue" });

/**
 * cleanup 作业的执行范围。
 *
 * - `full`：全部 5 个子任务（过期草稿 / 审计日志 / 扫描留存 / 失败 attempt / webhook 事件），
 *   由每日 02:00 UTC 的定时任务使用。
 * - `retention`：仅 `cleanupStaging`（scan_result_* 与 stg_* 的留存清理）。
 *   供「扫描发布完成后」即时触发 —— 那四个按天维护的子任务没有必要跟着每次扫描跑一遍。
 */
export type CleanupMode = "full" | "retention";

export interface CleanupJobData {
  source: string;
  /** 执行范围，缺省 `full`（兼容既有入队方与历史 job） */
  mode?: CleanupMode;
}

let _queue: Queue<CleanupJobData> | null = null;

function getQueue(): Queue<CleanupJobData> {
  if (!_queue) {
    _queue = new Queue<CleanupJobData>(CLEANUP_QUEUE_NAME, {
      connection: queueConnection,
    });
  }
  return _queue;
}

export function getCleanupQueue(): Queue<CleanupJobData> {
  return getQueue();
}

export async function enqueueCleanup(data: CleanupJobData): Promise<void> {
  const queue = getQueue();
  await queue.add("cleanup", data, {
    attempts: 3,
    backoff: { type: "exponential", delay: 10_000 },
    removeOnComplete: { count: 100 },
    removeOnFail: { count: 50 },
  });
  logger.info({ source: data.source }, "cleanup.enqueue");
}
