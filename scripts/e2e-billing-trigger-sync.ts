/**
 * File: scripts/e2e-billing-trigger-sync.ts
 * Purpose: 手动触发一次 billing-sync 全店扫描，避免为验证等 6 小时的调度周期。
 *
 *          注意：必须走「批量模式」（不带 shopDomain），因为
 *          worker/processors/billing-sync.processor.ts 的单店分支只 sync 不 apply，
 *          只有批量模式才会调用 applySubscriptionChange 完成发额兜底。
 *
 * 用法：
 *   npx tsx scripts/e2e-billing-trigger-sync.ts
 *   之后观察 logs/worker-e2e.log 中 billing-sync-processor 的 job.finish 输出
 */
import 'dotenv/config';

import { enqueueBillingSync } from '../server/queues/billing-sync.queue.js';

async function main(): Promise<void> {
  await enqueueBillingSync({ source: 'manual-e2e' });
  console.log('[e2e] 已入列 billing-sync 批量任务（source=manual-e2e），请观察 worker 日志');
  // BullMQ 会保持 Redis 连接导致进程不退出，显式断开后强制结束
  const { getBillingSyncQueue } = await import('../server/queues/billing-sync.queue.js');
  await getBillingSyncQueue().close();
  process.exit(0);
}

main().catch((err: unknown) => {
  console.error('[e2e] 入列失败:', err);
  process.exit(1);
});
