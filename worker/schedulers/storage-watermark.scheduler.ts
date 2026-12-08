/**
 * File: worker/schedulers/storage-watermark.scheduler.ts
 * Purpose: 周期性采样存储水位（库 + WAL 对比卷预算），写 Redis 供 web 准入判断。
 *
 * ### 为什么放在 worker 而不是只在 web 里查
 * 水位采样需要 `pg_database_size` / `pg_ls_waldir`，属运维口径而非请求口径。
 * worker 侧定时采样一次写 Redis，web 侧只读缓存，扫描请求路径上就不会多一次 size 查询。
 * 采样间隔 10 分钟：水位是慢变量，但磁盘写满这类事故要求 95% 熔断能在一刻钟内生效。
 */

import { sampleStorageWatermark } from "../../server/modules/storage/watermark.service.js";
import { createLogger } from "../../server/utils/logger.js";

const logger = createLogger({ module: "storage-watermark-scheduler" });

/** 采样间隔：10 分钟 */
export const STORAGE_WATERMARK_SAMPLE_INTERVAL_MS = 10 * 60 * 1000;

/**
 * 执行一次水位采样。
 *
 * 内部已按等级打日志（ok=info / warn=error / block=error），
 * 这里只兜住测量失败（如库连不上），避免未捕获的 rejection 打崩定时器。
 */
export async function runStorageWatermarkSampleOnce(): Promise<void> {
  try {
    await sampleStorageWatermark();
  } catch (error: unknown) {
    logger.error(
      { err: error instanceof Error ? error.message : String(error) },
      "storage-watermark.sample.failed",
    );
  }
}
