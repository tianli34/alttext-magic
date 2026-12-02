/**
 * File: scripts/perf/webhook-backend-bench.ts
 * Purpose: 剥离 HTTP 层，直接压测 Webhook 落库 + 入队两个后端动作，用于定位瓶颈归属。
 *
 * 判定逻辑:
 *   若本脚本吞吐 ≈ HTTP 压测吞吐 → 瓶颈在后端（Prisma 连接池 / Postgres / Redis）
 *   若本脚本吞吐显著高于 HTTP 吞吐 → 瓶颈在 Web 框架层（路由 / HMAC / 日志 / 事件循环）
 *
 * 用法:
 *   npx tsx scripts/perf/webhook-backend-bench.ts --concurrency 50 --requests 1500
 */
import { config } from "dotenv";

config({ quiet: true });

interface CliOptions {
  concurrency: number;
  requests: number;
  shop: string;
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
    concurrency: Number(map.get("concurrency") ?? 50),
    requests: Number(map.get("requests") ?? 1000),
    shop: map.get("shop") ?? "test-store-1.myshopify.com",
  };
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0];
  const rank = (p / 100) * (sorted.length - 1);
  const low = Math.floor(rank);
  const high = Math.ceil(rank);
  if (low === high) return sorted[low];
  return sorted[low] + (sorted[high] - sorted[low]) * (rank - low);
}

function round(value: number, digits = 2): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));

  const { createWebhookEventIfAbsent } = await import(
    "../../server/modules/webhook/webhook.repository.js"
  );
  const { enqueueWebhookEvent } = await import(
    "../../server/modules/webhook/webhook.queue.js"
  );
  const { default: prisma } = await import("../../server/db/prisma.server.js");

  const runId = `perf-be-${Date.now()}`;
  const latencies: number[] = [];
  const failures: string[] = [];
  let issued = 0;
  const wallStart = Date.now();

  async function worker(): Promise<void> {
    while (true) {
      const index = issued++;
      if (index >= options.requests) return;

      const startedAt = process.hrtime.bigint();
      try {
        const receipt = await createWebhookEventIfAbsent({
          shop: options.shop,
          topic: "products/create",
          webhookId: `${runId}-${index}`,
          apiVersion: "2025-10",
          payload: { id: `gid://shopify/Product/${index}`, title: `perf ${index}` },
        });
        await enqueueWebhookEvent({ webhookEventId: receipt.eventId });
        latencies.push(Number(process.hrtime.bigint() - startedAt) / 1e6);
      } catch (error: unknown) {
        failures.push(error instanceof Error ? error.message : String(error));
      }
    }
  }

  const pending: Promise<void>[] = [];
  for (let i = 0; i < Math.min(options.concurrency, options.requests); i++) {
    pending.push(worker());
  }
  await Promise.all(pending);

  const wallMs = Date.now() - wallStart;
  const sorted = [...latencies].sort((a, b) => a - b);

  console.log(
    JSON.stringify(
      {
        label: "backend-only: createWebhookEventIfAbsent + enqueueWebhookEvent",
        concurrency: options.concurrency,
        requests: options.requests,
        wallMs,
        rps: round((latencies.length / wallMs) * 1000),
        ok: latencies.length,
        failed: failures.length,
        failureSamples: failures.slice(0, 3),
        latencyMs: {
          mean: round(latencies.reduce((sum, v) => sum + v, 0) / (latencies.length || 1)),
          p50: round(percentile(sorted, 50)),
          p95: round(percentile(sorted, 95)),
          p99: round(percentile(sorted, 99)),
          max: round(sorted[sorted.length - 1] ?? 0),
        },
      },
      null,
      2,
    ),
  );

  await prisma.$disconnect();
  // Redis 连接由 ioredis 持有，保持事件循环存活；显式退出避免脚本挂起
  process.exit(0);
}

main().catch((error: unknown) => {
  console.error(
    "[webhook-backend-bench] 执行失败:",
    error instanceof Error ? error.message : error,
  );
  process.exit(1);
});
