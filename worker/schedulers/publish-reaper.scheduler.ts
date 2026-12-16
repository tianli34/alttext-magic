/**
 * File: worker/schedulers/publish-reaper.scheduler.ts
 * Purpose: 封装「derive 已终态但 publish 停在 PENDING」僵尸作业的巡检入口。
 */
import { reapStalePublishJobs } from "../../server/modules/scan/catalog/publish-reaper.service";
import { createLogger } from "../../server/utils/logger";

const logger = createLogger({ module: "publish-reaper-scheduler" });

/** 默认 cadence：1 分钟巡检一次。 */
export const DEFAULT_PUBLISH_REAPER_INTERVAL_MS = 60 * 1000;

/** 运行一次僵尸 publish 作业收敛。 */
export async function runPublishReaperOnce(): Promise<number> {
  const result = await reapStalePublishJobs();

  if (
    result.supersededCount > 0 ||
    result.requeuedCount > 0 ||
    result.abandonedCount > 0 ||
    result.errorCount > 0
  ) {
    logger.warn(result, "publish-reaper.swept");
  }

  return result.checkedCount;
}
