/**
 * File: server/modules/billing/period-end-recheck.server.ts
 * Purpose: 账期末定点复查的调度入口（唯一有 IO 的地方）。
 *
 * 把「账期末 + 60s 再查一次」排成一次性 BullMQ 延迟任务，
 * 复用 billing-sync 单店 job（同步 + 发现变更后 apply），不新增消费者。
 *
 * ### 边界
 * - 本函数只负责「定闹钟」，绝不推断下一周期是什么套餐 —— 套餐仍只由
 *   Partner API 的 activeSubscription 决定；
 * - 排任务失败绝不影响同步主流程（订阅状态已正确落库，6 小时兜底仍在），
 *   因此内部吞掉全部异常并记日志。
 */

import { createLogger } from '../../utils/logger.js';
import { enqueueBillingSync } from '../../queues/billing-sync.queue.js';
import {
  buildRecheckJobIdSuffix,
  computeRecheckDelayMs,
  RECHECK_SOURCE,
  type PeriodEndRecheckReason,
} from './period-end-recheck.js';

const log = createLogger({ module: 'period-end-recheck' });

/** 复查调度入参 */
export interface PeriodEndRecheckInput {
  /** 店铺域名 */
  shopDomain: string;
  /** 本地记录（来自 Partner API）的周期末 */
  currentPeriodEnd: Date;
  /** 触发原因，仅用于日志 */
  reason: PeriodEndRecheckReason;
}

/**
 * 排一个「账期末 + 60s 之后复查」的一次性任务。
 *
 * @returns true 表示已入列；false 表示跳过（时点已过 / 入列失败）
 */
export async function schedulePeriodEndRecheck(
  input: PeriodEndRecheckInput,
): Promise<boolean> {
  const { shopDomain, currentPeriodEnd, reason } = input;

  try {
    const delayMs = computeRecheckDelayMs(currentPeriodEnd, new Date());

    if (delayMs === null) {
      log.info(
        { shopDomain, currentPeriodEnd, reason },
        '账期末复查时点已过，跳过排期（交由 6 小时兜底同步）',
      );
      return false;
    }

    await enqueueBillingSync(
      { shopDomain, source: RECHECK_SOURCE },
      {
        delayMs,
        jobIdSuffix: buildRecheckJobIdSuffix(currentPeriodEnd),
      },
    );

    log.info(
      { shopDomain, currentPeriodEnd, delayMs, reason },
      '已排定账期末复查任务',
    );

    return true;
  } catch (error) {
    log.error(
      {
        shopDomain,
        currentPeriodEnd,
        reason,
        err: error instanceof Error ? error.message : String(error),
      },
      '账期末复查排期失败（不影响本次同步，6 小时兜底仍会收敛）',
    );

    return false;
  }
}
