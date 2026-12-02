/**
 * File: scripts/perf/cleanup-bench.ts
 * Purpose: 数据清理链路压测 —— 造大批过期数据后触发 runCleanupJob，测量各子任务耗时与索引命中。
 *
 * 关注点（对应方案第三节）:
 *   1. LIMIT 1000 循环删除在十万级数据下是否退化为长事务/锁表
 *   2. cleanupWebhookEvent 的 `processed_at IS NOT NULL AND created_at < NOW() - 7d`
 *      能否命中 webhook_events_created_at_idx
 *   3. 清理期间对其它读写的干扰（通过 pg_stat_activity 与耗时间接判断）
 *
 * 用法:
 *   npx tsx scripts/perf/cleanup-bench.ts --rows 50000 [--keep]
 */
import { config } from "dotenv";

config({ quiet: true });
process.env.DOTENV_CONFIG_QUIET = "true";

interface CliOptions {
  rows: number;
  keep: boolean;
  shopDomain: string;
}

function parseArgs(argv: string[]): CliOptions {
  const map = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i];
    const value = argv[i + 1];
    if (!key?.startsWith("--") || value === undefined) {
      throw new Error(`参数格式错误: ${key ?? "(空)"}`);
    }
    map.set(key.slice(2), value);
  }
  return {
    rows: Number(map.get("rows") ?? 50_000),
    keep: map.has("keep"),
    shopDomain: map.get("shop") ?? "test-store-1.myshopify.com",
  };
}

function round(value: number, digits = 2): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const { default: prisma } = await import("../../server/db/prisma.server.js");
  const { runCleanupJob } = await import("../../worker/jobs/cleanup/cleanupJob.js");

  const runId = `perfcl${Date.now()}`;

  // ── 造数：processed_at 非空 + created_at 30 天前，满足清理条件 ──
  const seedStart = Date.now();
  const seeded = await prisma.$executeRaw`
    INSERT INTO webhook_events (
      id, shop_domain, topic, shopify_webhook_id, api_version, payload,
      status, attempts, processed_at, received_at, created_at, updated_at, idempotency_key
    )
    SELECT
      ${runId} || '-e' || g,
      ${options.shopDomain},
      'PRODUCTS_CREATE',
      ${runId} || '-w' || g,
      '2025-10',
      '{"id":"gid://shopify/Product/1"}'::jsonb,
      'PROCESSED',
      1,
      NOW() - INTERVAL '20 days',
      NOW() - INTERVAL '30 days',
      NOW() - INTERVAL '30 days',
      NOW() - INTERVAL '30 days',
      ${runId} || '-k' || g
    FROM generate_series(1, ${options.rows}) AS g
  `;
  const seedMs = Date.now() - seedStart;

  const totalBefore = await prisma.webhookEvent.count();

  // ── 执行前先看执行计划，确认索引可用 ──
  const plan = await prisma.$queryRaw<Array<{ "QUERY PLAN": string }>>`
    EXPLAIN (ANALYZE, BUFFERS)
    SELECT id FROM webhook_events
    WHERE processed_at IS NOT NULL
      AND created_at < NOW() - make_interval(days => 7)
    LIMIT 1000
  `;

  // ── 触发清理（串行 5 个子任务） ──
  const result = await runCleanupJob(undefined, "perf-test");

  const totalAfter = await prisma.webhookEvent.count();

  console.log(
    JSON.stringify(
      {
        label: "runCleanupJob（过期 webhook_events 清理）",
        seededRows: seeded,
        seedMs,
        totalBefore,
        totalAfter,
        deletedTotal: totalBefore - totalAfter,
        jobTotalMs: result.total_duration_ms,
        rowsPerSecond:
          result.total_duration_ms > 0
            ? round((seeded / result.total_duration_ms) * 1000)
            : null,
        subtasks: result.subtasks.map((task) => ({
          task: task.task,
          deleted_rows: task.deleted_rows,
          duration_ms: task.duration_ms,
          rowsPerSecond:
            task.duration_ms > 0
              ? round((task.deleted_rows / task.duration_ms) * 1000)
              : null,
        })),
        explainAnalyze: plan.map((row) => row["QUERY PLAN"]),
      },
      null,
      2,
    ),
  );

  if (!options.keep) {
    // 清理残留：仅删除本轮未在 7 天窗口内、但属于本次造数的数据
    await prisma.$executeRaw`
      DELETE FROM webhook_events WHERE id LIKE ${`${runId}%`}
    `;
  }

  await prisma.$disconnect();
  process.exit(0);
}

main().catch((error: unknown) => {
  console.error("[cleanup-bench] 执行失败:", error instanceof Error ? error.message : error);
  process.exit(1);
});
