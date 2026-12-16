/**
 * File: server/queues/publish-scan.queue.ts
 * Purpose: publish_scan_result 队列生产者。
 */
import { Queue } from "bullmq";
import { PUBLISH_SCAN_QUEUE_NAME } from "../config/queue-names";
import { createLogger } from "../utils/logger";
import { queueConnection } from "./connection";

const logger = createLogger({ module: "publish-scan-queue" });

export interface PublishScanJobData {
  shopId: string;
  scanJobId: string;
}

let queue: Queue<PublishScanJobData> | null = null;

function getQueue(): Queue<PublishScanJobData> {
  if (!queue) {
    queue = new Queue<PublishScanJobData>(PUBLISH_SCAN_QUEUE_NAME, {
      connection: queueConnection,
    });
  }

  return queue;
}

export async function enqueuePublishScanResult(
  data: PublishScanJobData,
): Promise<void> {
  await getQueue().add("publish-scan-result", data, {
    jobId: data.scanJobId,
    attempts: 3,
    backoff: { type: "exponential", delay: 15_000 },
    removeOnComplete: { count: 500 },
    removeOnFail: { count: 1_000 },
  });

  logger.info(data, "publish-scan.queue.enqueued");
}

export interface PublishScanQueueJobSnapshot {
  /** BullMQ 作业状态；作业不存在（已清理/从未入队）时为 null */
  state: string | null;
  /** 失败原因（仅 state=failed 时有值） */
  failedReason: string | null;
}

/**
 * 读取 publish-scan 队列中该 scanJob 对应作业的状态。
 *
 * 用于 publish-reaper 区分「仍在排队/执行」与「作业已丢失或 stalled 失败」，
 * 避免对正常执行中的发布任务重复入队。
 */
export async function getPublishScanQueueJobSnapshot(
  scanJobId: string,
): Promise<PublishScanQueueJobSnapshot> {
  const queue = getQueue();
  const job = await queue.getJob(scanJobId);
  if (!job) {
    return { state: null, failedReason: null };
  }

  return {
    state: await queue.getJobState(scanJobId),
    failedReason: job.failedReason ?? null,
  };
}

/**
 * 移除队列中已失败/残留的 publish-scan 作业，使同一 jobId 可以重新入队。
 *
 * BullMQ 的 jobId 去重对 failed 集合同样生效：不先 remove，add 会直接返回旧作业，
 * 不会真正重新执行。
 */
export async function removePublishScanQueueJob(scanJobId: string): Promise<void> {
  const queue = getQueue();
  const job = await queue.getJob(scanJobId);
  if (!job) {
    return;
  }
  await job.remove();
}
