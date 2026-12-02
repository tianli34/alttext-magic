/**
 * File: server/modules/billing/sync-on-app-open.server.ts
 * Purpose: 商家打开应用时的订阅复查（带节流）。
 *
 * ### 为什么需要
 * APP_SUBSCRIPTIONS_UPDATE 只在「收费记录状态变化」时触发，且不保证送达；
 * 账期末降级/取消真正生效时更不会再发一条。所以权限只能靠主动复查：
 * 收到 webhook（重查信号）、账期末定点任务、以及**商家打开应用时**。
 * 前两条已有，本文件补齐最后一条 —— 商家打开应用看到的就是真实状态。
 *
 * ### 为什么不在 loader 里 await 到底
 * Partner API 在进程内串行且最小间隔 260ms（限流 4 req/s），若多个店铺同时进店、
 * 每个 loader 都同步等待，排队会把首屏拖到几秒以上。因此：
 * - 默认 fire-and-forget：本轮页面读本地数据，下一次导航/刷新即最新；
 * - 需要「本轮就要新数据」的调用方（如计费摘要）可传 waitMs 限制等待上限，
 *   超时后排队的复查仍在后台继续完成。
 *
 * ### 节流
 * 用 shops.billing_last_synced_at 做「抢占窗口」：只有把该字段从「空或早于 5 分钟前」
 * 更新成功的那个调用才真的去打 Partner API，其余直接返回。
 * 这样同一店铺 5 分钟内最多一次 Partner 查询，且并发进店不会重复打。
 */

import { createLogger } from '../../utils/logger.js';
import { syncSubscriptionFromShopify } from './subscription.service.js';
import { applySubscriptionChangeFromSync } from './apply-subscription-change.server.js';

const log = createLogger({ module: 'billing-sync-on-app-open' });

// ----------------------------------------------------------------------------
// 常量
// ----------------------------------------------------------------------------

/** 同一店铺两次进店复查的最小间隔 */
export const APP_OPEN_SYNC_MIN_INTERVAL_MS = 5 * 60 * 1000;

/**
 * 「本轮就要新数据」场景（如计费摘要）的默认等待上限。
 * 超过就先用本地数据响应，复查在后台继续跑完。
 */
export const APP_OPEN_SYNC_MAX_WAIT_MS = 2_000;

/** 调用方默认不等待（fire-and-forget） */
const NO_WAIT_MS = 0;

// ----------------------------------------------------------------------------
// 类型
// ----------------------------------------------------------------------------

/** 进店复查选项 */
export interface AppOpenSyncOptions {
  /**
   * 最长等待毫秒数。
   * 缺省 0 表示不等待（同步在后台继续）；>0 时最多等这么久再返回。
   */
  waitMs?: number;
}

// ----------------------------------------------------------------------------
// 对外接口
// ----------------------------------------------------------------------------

/**
 * 进店复查订阅状态（永不抛出）。
 *
 * @param shopDomain 店铺域名
 * @param options    等待策略
 */
export async function syncBillingOnAppOpen(
  shopDomain: string,
  options: AppOpenSyncOptions = {},
): Promise<void> {
  if (!shopDomain) return;

  const task = runAppOpenSync(shopDomain);
  const waitMs = options.waitMs ?? NO_WAIT_MS;

  if (waitMs <= 0) {
    // 故意不 await：复查结果不参与本轮渲染，避免串行排队拖慢首屏。
    void task;
    return;
  }

  await Promise.race([task, sleep(waitMs)]);
}

// ----------------------------------------------------------------------------
// 内部实现
// ----------------------------------------------------------------------------

/** 执行「抢窗口 → 同步 → 应用变更」，异常全部收敛为日志 */
async function runAppOpenSync(shopDomain: string): Promise<void> {
  try {
    const claimed = await claimSyncWindow(shopDomain);

    if (!claimed) {
      log.debug({ shopDomain }, '进店复查节流命中，跳过本轮');
      return;
    }

    const result = await syncSubscriptionFromShopify(shopDomain);

    if (result.changed) {
      await applySubscriptionChangeFromSync(result);
    }

    log.info(
      {
        shopDomain,
        changed: result.changed,
        planCode: result.planCode,
        status: result.status,
      },
      '进店复查完成',
    );
  } catch (error) {
    log.warn(
      { shopDomain, err: error instanceof Error ? error.message : String(error) },
      '进店复查失败（不影响页面，账期末任务与 6 小时兜底仍会收敛）',
    );
  }
}

/**
 * 抢占节流窗口。
 *
 * 用条件更新（updateMany + where）而不是「先查后写」：
 * 判断与写入在同一条 SQL 内完成，并发进店只有一个请求能拿到 count=1。
 */
async function claimSyncWindow(shopDomain: string): Promise<boolean> {
  const db = (await import('../../db/prisma.server.js')).default;
  const now = new Date();
  const threshold = new Date(now.getTime() - APP_OPEN_SYNC_MIN_INTERVAL_MS);

  const claimed = await db.shop.updateMany({
    where: {
      shopDomain,
      uninstalledAt: null,
      OR: [{ billingLastSyncedAt: null }, { billingLastSyncedAt: { lt: threshold } }],
    },
    data: { billingLastSyncedAt: now },
  });

  return claimed.count > 0;
}

/** 可被 Promise.race 超时打断的等待 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
