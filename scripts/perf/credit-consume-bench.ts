/**
 * File: scripts/perf/credit-consume-bench.ts
 * Purpose: 压测生成管线额度结算的行锁竞争（credit_reservation FOR UPDATE → credit_bucket → credit_ledger）。
 *
 * 为什么单独压这一层:
 *   generate_alt 处理器在调 AI 之前必须先走 TruthCheckService 查线上 Shopify GraphQL，
 *   离线环境无法伪造（该服务无测试注入口），全量 1000 Job 端到端必然被 Shopify 限流主导。
 *   而本方案的检查项是「credit_bucket / credit_reservation / credit_ledger 的行锁竞争」，
 *   直接压 GenerationCreditService.consume 才能真实反映锁竞争与吞吐上限。
 *
 * 关键观测点:
 *   resolveOneCredit 内部先 `SELECT ... FROM credit_reservation WHERE shop_id=? AND batch_id=? FOR UPDATE`，
 *   即同一 batch 的所有结算被串行化。因此 --batches 1 与 --batches 10 的吞吐差异，
 *   直接量化了「单 batch 串行」的代价。
 *
 * 用法:
 *   npx tsx scripts/perf/credit-consume-bench.ts --batches 1 --per-batch 1000 --concurrency 25
 */
import { config } from "dotenv";

config({ quiet: true });
// 服务端模块内部会再次调用 dotenv.config()，用该环境变量抑制其启动横幅，保证 stdout 只有 JSON
process.env.DOTENV_CONFIG_QUIET = "true";

interface CliOptions {
  batches: number;
  perBatch: number;
  concurrency: number;
  shopDomain: string;
  keep: boolean;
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
    batches: Number(map.get("batches") ?? 1),
    perBatch: Number(map.get("per-batch") ?? 1000),
    concurrency: Number(map.get("concurrency") ?? 25),
    shopDomain: map.get("shop") ?? "test-store-1.myshopify.com",
    keep: map.has("keep"),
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

  const { default: prisma } = await import("../../server/db/prisma.server.js");
  const { GenerationCreditService } = await import(
    "../../server/modules/generation/generation-credit.service.js"
  );

  const shop = await prisma.shop.findUnique({
    where: { shopDomain: options.shopDomain },
    select: { id: true },
  });
  if (!shop) {
    throw new Error(`店铺不存在: ${options.shopDomain}，请先执行 bootstrap 或指定已有店铺`);
  }

  const runId = `perf-credit-${Date.now()}`;

  // ── 造数：bucket + reservation + line，按 batch 拆分 ──
  const batchIds: string[] = [];
  const bucket = await prisma.creditBucket.create({
    data: {
      shopId: shop.id,
      bucketType: "MONTHLY_INCLUDED",
      status: "ACTIVE",
      cycleKey: runId,
      grantedAmount: options.batches * options.perBatch,
      reservedAmount: options.batches * options.perBatch,
      consumedAmount: 0,
      remainingAmount: 0,
      effectiveAt: new Date(),
      activatedAt: new Date(),
    },
    select: { id: true },
  });

  for (let b = 0; b < options.batches; b++) {
    const batchId = `${runId}-b${b}`;
    batchIds.push(batchId);

    const reservation = await prisma.creditReservation.create({
      data: {
        shopId: shop.id,
        batchId,
        status: "ACTIVE",
        requestedAmount: options.perBatch,
        reservedAmount: options.perBatch,
        idempotencyKey: `${runId}-r${b}`,
        expiresAt: new Date(Date.now() + 3600_000),
      },
      select: { id: true },
    });

    await prisma.creditReservationLine.create({
      data: {
        shopId: shop.id,
        reservationId: reservation.id,
        bucketId: bucket.id,
        reservedAmount: options.perBatch,
      },
    });
  }

  // ── 压测：每个 candidate 一次 consume ──
  let issued = 0;
  const tasks: Array<{ batchId: string; candidateId: string }> = [];
  for (const batchId of batchIds) {
    for (let i = 0; i < options.perBatch; i++) {
      tasks.push({ batchId, candidateId: `${batchId}-c${i}` });
    }
  }
  const total = tasks.length;

  const latencies: number[] = [];
  const failures: string[] = [];
  const wallStart = Date.now();

  async function worker(): Promise<void> {
    while (true) {
      const index = issued++;
      if (index >= total) return;
      const task = tasks[index];
      const startedAt = process.hrtime.bigint();
      try {
        await GenerationCreditService.consume({
          shopId: shop!.id,
          batchId: task.batchId,
          candidateId: task.candidateId,
        });
        latencies.push(Number(process.hrtime.bigint() - startedAt) / 1e6);
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        failures.push(message.slice(0, 160));
      }
    }
  }

  const pending: Promise<void>[] = [];
  for (let i = 0; i < Math.min(options.concurrency, total); i++) {
    pending.push(worker());
  }
  await Promise.all(pending);

  const wallMs = Date.now() - wallStart;
  const sorted = [...latencies].sort((a, b) => a - b);

  // ── 正确性校验：bucket 守恒 + ledger 行数 ──
  const finalBucket = await prisma.creditBucket.findUnique({
    where: { id: bucket.id },
    select: { reservedAmount: true, consumedAmount: true, remainingAmount: true },
  });
  const ledgerCount = await prisma.creditLedger.count({
    where: { bucketId: bucket.id, type: "CONSUME" },
  });

  const failureHistogram: Record<string, number> = {};
  for (const message of failures) {
    failureHistogram[message] = (failureHistogram[message] ?? 0) + 1;
  }

  console.log(
    JSON.stringify(
      {
        label: "GenerationCreditService.consume（行锁竞争）",
        batches: options.batches,
        perBatch: options.perBatch,
        concurrency: options.concurrency,
        totalJobs: total,
        wallMs,
        rps: round((latencies.length / wallMs) * 1000),
        ok: latencies.length,
        failed: failures.length,
        failureHistogram,
        latencyMs: {
          mean: round(latencies.reduce((sum, v) => sum + v, 0) / (latencies.length || 1)),
          p50: round(percentile(sorted, 50)),
          p95: round(percentile(sorted, 95)),
          p99: round(percentile(sorted, 99)),
          max: round(sorted[sorted.length - 1] ?? 0),
        },
        invariant: {
          bucket: finalBucket,
          ledgerConsumeRows: ledgerCount,
          /** 守恒：reserved 归零 + consumed 等于成功数 */
          balanced:
            finalBucket?.reservedAmount === 0 &&
            finalBucket?.consumedAmount === latencies.length,
        },
      },
      null,
      2,
    ),
  );

  // ── 清理造数（--keep 时保留，便于人工排查） ──
  if (!options.keep) {
    await prisma.creditLedger.deleteMany({ where: { bucketId: bucket.id } });
    await prisma.creditReservationLine.deleteMany({ where: { bucketId: bucket.id } });
    await prisma.creditReservation.deleteMany({ where: { batchId: { in: batchIds } } });
    await prisma.creditBucket.delete({ where: { id: bucket.id } });
  }

  await prisma.$disconnect();
  process.exit(0);
}

main().catch((error: unknown) => {
  console.error(
    "[credit-consume-bench] 执行失败:",
    error instanceof Error ? error.message : error,
  );
  process.exit(1);
});
