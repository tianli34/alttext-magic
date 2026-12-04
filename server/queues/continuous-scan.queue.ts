/**
 * File: server/queues/continuous-scan.queue.ts
 * Purpose: continuous-scan 队列生产者。
 *          统一管理三类增量扫描 Job 的入队：
 *          - continuous_scan_debounce：webhook 事件防抖合并
 *          - continuous_scan_product：产品增量扫描
 *          - continuous_scan_collection：集合增量扫描
 */
import { Queue, type JobsOptions } from "bullmq";
import { queueConnection } from "./connection";
import { CONTINUOUS_SCAN_QUEUE_NAME } from "../config/queue-names";
import { createLogger } from "../utils/logger";
import type {
  ContinuousScanDebouncePayload,
  ContinuousScanProductPayload,
  ContinuousScanCollectionPayload,
} from "./continuous-scan.types";

const logger = createLogger({ module: "continuous-scan-queue" });

/** 将字符串中的特殊字符替换为下划线，保证 jobId 不含 BullMQ 禁止的 : */
function safe(str: string): string {
  return str.replace(/[^a-zA-Z0-9_-]/g, "_");
}

/** 三类 Job 的 payload 联合类型 */
type ContinuousScanPayload =
  | ContinuousScanDebouncePayload
  | ContinuousScanProductPayload
  | ContinuousScanCollectionPayload;

/** continuous-scan 队列实例类型 */
type ContinuousScanQueue = Queue<ContinuousScanPayload>;

/** 单例队列实例（懒初始化），运行时实际为同一 Queue */
let _queue: ContinuousScanQueue | null = null;

function getQueue(): ContinuousScanQueue {
  if (!_queue) {
    _queue = new Queue(CONTINUOUS_SCAN_QUEUE_NAME, {
      connection: queueConnection,
    });
  }
  return _queue;
}

/**
 * 获取队列实例（供 scheduler / worker 注册使用）。
 */
export function getContinuousScanQueue(): ContinuousScanQueue {
  return getQueue();
}

// ---- Job 名称常量 ----

export const JOB_DEBOUNCE = "continuous_scan_debounce";
export const JOB_PRODUCT = "continuous_scan_product";
export const JOB_COLLECTION = "continuous_scan_collection";

// ---- 入队工具函数 ----

/**
 * 按 jobId 去重入队，同时保证本次 webhook 事件一定被投递。
 *
 * BullMQ 对「已存在的 jobId」会直接返回旧 job 并丢弃新 job（addStandardJob 的
 * handleDuplicatedJob 分支），而 removeOnComplete / removeOnFail 会保留最近
 * 1000 条历史 job。若入队前不清理，同一资源的第二次增量更新会被静默丢弃，
 * 对应 webhook 事件永久停在 PENDING —— Dashboard 反馈卡就表现为「一直同步中」。
 *
 * 若历史 job 正处于 active（被 worker 锁定，remove 会抛错），退化为带事件 ID 的
 * 独立 jobId：宁可再生一次扫描，也不能丢事件。重复扫描由 fingerprintGate 兜底，
 * 图片未变化时会被标记为 SKIPPED_NO_IMAGE_CHANGE，不会重复写回。
 *
 * @param queue 队列实例
 * @param name Job 名称
 * @param data Job 数据
 * @param jobId 去重用的固定 jobId
 * @param options BullMQ Job 选项
 * @param uniqueSuffix 退化 jobId 的唯一后缀（通常为 webhook 事件 ID）
 */
async function addJobReplacingPrevious(
  queue: ContinuousScanQueue,
  name: string,
  data: ContinuousScanPayload,
  jobId: string,
  options: JobsOptions,
  uniqueSuffix: string,
): Promise<void> {
  const existing = await queue.getJob(jobId);
  if (existing) {
    try {
      await existing.remove();
    } catch (error) {
      logger.warn(
        { jobId, err: error },
        "continuous-scan.queue.remove_existing_job_failed",
      );
    }
  }

  // 仍能查到说明 job 处于 active（被 worker 锁定），改用独立 jobId 避免事件丢失
  const stillExists = await queue.getJob(jobId);
  const targetJobId = stillExists ? `${jobId}_${safe(uniqueSuffix)}` : jobId;

  await queue.add(name, data, { ...options, jobId: targetJobId });
}

/**
 * 将 webhook 事件入列防抖合并阶段。
 * jobId 按 (shopId, topic, resourceId) 去重，窗口内的重复事件自动 coalesce。
 * BullMQ v5 对相同 jobId 的 add 不会更新 data，故先移除旧 job 再入新 job，
 * 确保 payload 中的 latestWebhookEventId 始终指向最新事件。
 */
export async function enqueueDebounceJob(
  data: ContinuousScanDebouncePayload,
): Promise<void> {
  const queue = getQueue();
  const jobId = `debounce_${safe(data.shopId)}_${safe(data.topic)}_${safe(data.resourceId)}`;

  const existing = await queue.getJob(jobId);
  if (existing) {
    await existing.remove();
  }

  await queue.add(JOB_DEBOUNCE, data, {
    jobId,
    attempts: 3,
    backoff: { type: "exponential", delay: 5_000 },
    removeOnComplete: { count: 1_000 },
    removeOnFail: { count: 2_000 },
  });

  logger.info(
    { shopId: data.shopId, topic: data.topic, resourceId: data.resourceId },
    "continuous-scan.queue.debounce.enqueued",
  );
}

/**
 * 将产品增量扫描任务入列。
 * jobId 按 (shopId, productId) 去重，防止同一产品并发扫描；
 * 历史 job 会被清理，避免新事件被 BullMQ 去重丢弃。
 */
export async function enqueueProductScan(
  data: ContinuousScanProductPayload,
): Promise<void> {
  const queue = getQueue();

  await addJobReplacingPrevious(
    queue,
    JOB_PRODUCT,
    data,
    `product_${safe(data.shopId)}_${safe(data.productId)}`,
    {
      attempts: 5,
      backoff: { type: "exponential", delay: 5_000 },
      removeOnComplete: { count: 1_000 },
      removeOnFail: { count: 2_000 },
    },
    data.latestWebhookEventId,
  );

  logger.info(
    { shopId: data.shopId, productId: data.productId },
    "continuous-scan.queue.product.enqueued",
  );
}

/**
 * 将集合增量扫描任务入列。
 * jobId 按 (shopId, collectionId) 去重，防止同一集合并发扫描；
 * 历史 job 会被清理，避免新事件被 BullMQ 去重丢弃。
 */
export async function enqueueCollectionScan(
  data: ContinuousScanCollectionPayload,
): Promise<void> {
  const queue = getQueue();

  await addJobReplacingPrevious(
    queue,
    JOB_COLLECTION,
    data,
    `collection_${safe(data.shopId)}_${safe(data.collectionId)}`,
    {
      attempts: 3,
      backoff: { type: "exponential", delay: 5_000 },
      removeOnComplete: { count: 1_000 },
      removeOnFail: { count: 2_000 },
    },
    data.latestWebhookEventId,
  );

  logger.info(
    { shopId: data.shopId, collectionId: data.collectionId },
    "continuous-scan.queue.collection.enqueued",
  );
}

/**
* 将 debounce 防抖合并 Job 入列（带延迟）。
* 仅在 tryAcquire 成功（首次 webhook）时调用。
* jobId 按 (shopId, topic, resourceId) 去重，60s 延迟后触发。
* Worker 触发时通过 debounce.consume() 读取最新 webhookEventId。
*/
export async function enqueueDebounceDelayedJob(
data: ContinuousScanDebouncePayload,
delayMs: number,
): Promise<void> {
const queue = getQueue();
const jobId = `debounce_${safe(data.shopId)}_${safe(data.topic)}_${safe(data.resourceId)}`;

// 安全清理：若存在旧 job（理论上 tryAcquire 成功时不应有），先移除
const existing = await queue.getJob(jobId);
if (existing) {
  await existing.remove();
}

await queue.add(JOB_DEBOUNCE, data, {
  jobId,
  delay: delayMs,
  attempts: 3,
  backoff: { type: "exponential", delay: 5_000 },
  removeOnComplete: { count: 1_000 },
  removeOnFail: { count: 2_000 },
});

logger.info(
  {
    shopId: data.shopId,
    topic: data.topic,
    resourceId: data.resourceId,
    delayMs,
  },
  "continuous-scan.queue.debounce_delayed.enqueued",
);
}
