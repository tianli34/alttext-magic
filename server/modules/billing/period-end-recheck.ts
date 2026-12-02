/**
 * File: server/modules/billing/period-end-recheck.ts
 * Purpose: 账期末定点复查的纯计算规则（无 IO，便于单元测试）。
 *
 * ### 为什么需要它
 * Shopify 只有在「收费记录状态变化」时才发送 APP_SUBSCRIPTIONS_UPDATE：
 * - 商家确认一项「账期末生效」的降级/取消预约 → 会发；
 * - 到了账期末、预约真正生效时 → **不会再发**。
 *
 * 因此账期末的权益收回只能靠主动复查。原实现只有每 6 小时的 billing-sync 兜底，
 * 意味着降级/取消生效后最多 6 小时仍按旧套餐给权益。
 * 这里把「账期末之后再查一次」的时间点算出来，由 BullMQ 排一次性延迟任务，
 * 不改动计划状态推断逻辑（不自己算切换日，只定闹钟）。
 */

// ----------------------------------------------------------------------------
// 常量
// ----------------------------------------------------------------------------

/**
 * 复查延迟余量：账期结束后再等 60 秒。
 * Shopify 侧的合约状态在周期边界有秒级延迟，过早复查会读到旧快照，
 * 拿到 unchanged 后只能等下一轮 6 小时兜底，反而更慢。
 */
export const RECHECK_GRACE_MS = 60_000;

/** 复查任务的 source 标识（写入 job data，便于日志检索） */
export const RECHECK_SOURCE = 'period-end-recheck';

/** 触发复查的原因 */
export type PeriodEndRecheckReason =
  /** 商家已预约在周期末取消 */
  | 'cancel-at-end-of-cycle'
  /** 存在下一周期待生效变更（如年付延迟降级） */
  | 'pending-update';

// ----------------------------------------------------------------------------
// 计算
// ----------------------------------------------------------------------------

/**
 * 计算到「账期末 + 余量」的延迟毫秒数。
 *
 * @param currentPeriodEnd 本地记录（来自 Partner API）的周期末
 * @param now              当前时刻
 * @returns 需要延迟的毫秒数；返回 null 表示复查时点已过去
 *
 * ### 为什么过去就放弃
 * 复查时点已过，说明本次同步已经站在账期末之后，刚刚读到的就是最新状态。
 * 若继续以「立即」入列，会在 Shopify 侧尚未切换时形成 3 分钟级轮询，
 * 白打 Partner API（限流仅 4 req/s）。这种情况下交给 6 小时兜底即可。
 */
export function computeRecheckDelayMs(currentPeriodEnd: Date, now: Date): number | null {
  const target = currentPeriodEnd.getTime() + RECHECK_GRACE_MS;

  if (Number.isNaN(target)) {
    return null;
  }

  const delay = target - now.getTime();

  return delay > 0 ? delay : null;
}

/**
 * 生成复查任务的 jobId 后缀（同一账期末只排一个任务）。
 *
 * 用周期末时间戳而非随机值：同一订阅在 6 小时兜底同步中被反复命中时，
 * jobId 相同会被 BullMQ 去重，不会堆积延迟任务。
 */
export function buildRecheckJobIdSuffix(currentPeriodEnd: Date): string {
  return `recheck:${currentPeriodEnd.getTime()}`;
}
