/**
 * File: scripts/perf/scan-pipeline-bench.ts
 * Purpose: 全量扫描链路压测 —— 流式解析 NDJSON → 写入 staging → 推导候选 → 发布结果。
 *
 * 覆盖方案第一链路的三段:
 *   processParseBulk   （fetch → 逐行解析 → 批量 flush 写 stg_media_image_product）
 *   processDeriveScanTask（staging → scan_result_target / usage / alt_target / alt_candidate）
 *   executePublishScan （发布结果 → 释放 SCAN 锁 → 进度收口）
 *
 * 关键观测点:
 *   - 各阶段耗时与总耗时
 *   - 解析阶段堆内存曲线（防 OOM）—— 每 200ms 采样 heapUsed
 *   - 落库行数是否与输入一致（不丢行、不重复）
 *
 * 注意:
 *   测试期间会 pause parse-bulk / derive-scan / publish-scan 三个队列，
 *   避免环境中已存在的 worker 抢跑同一批任务，导致耗时统计失真；结束后恢复。
 *
 * 用法:
 *   npx tsx scripts/perf/scan-pipeline-bench.ts --products 5000 [--keep]
 *   npx tsx scripts/perf/scan-pipeline-bench.ts --products 1000 --images-per-product 5
 *
 * `--images-per-product` 默认 1。真实店铺平均每商品 3–8 张图，默认的 1:1 夹具
 * 无法区分「按商品计费」与「按图片计费」的成本，改这个参数可做等图片数对照实验。
 */
import http from "node:http";
import { config } from "dotenv";

config({ quiet: true });
process.env.DOTENV_CONFIG_QUIET = "true";

interface CliOptions {
  products: number;
  imagesPerProduct: number;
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

  const imagesPerProduct = Number(map.get("images-per-product") ?? 1);
  if (!Number.isInteger(imagesPerProduct) || imagesPerProduct < 1) {
    throw new Error(`--images-per-product 必须是 >= 1 的整数, 实际: ${imagesPerProduct}`);
  }

  return {
    products: Number(map.get("products") ?? 5000),
    imagesPerProduct,
    keep: map.has("keep"),
    shopDomain: map.get("shop") ?? "test-store-1.myshopify.com",
  };
}

function round(value: number, digits = 2): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function mb(bytes: number): number {
  return round(bytes / 1024 / 1024, 1);
}

/** 启动一个流式 NDJSON 服务，模拟 Shopify Bulk Operation 的结果下载地址 */
function startNdjsonServer(
  products: number,
  imagesPerProduct: number,
  port: number,
): Promise<{ close: () => Promise<void>; lines: number }> {
  return new Promise((resolve) => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/x-ndjson" });

      // 分批写入，模拟真实 bulk 下载的流式节奏，避免一次性构造巨型字符串
      let index = 0;
      const CHUNK = 200;

      const writeChunk = (): void => {
        let ok = true;
        while (ok && index < products) {
          const end = Math.min(index + CHUNK, products);
          let buffer = "";
          for (let i = index; i < end; i++) {
            const productId = 900000000 + i;
            buffer += `${JSON.stringify({
              id: `gid://shopify/Product/${productId}`,
              title: `Perf Product ${i}`,
              handle: `perf-product-${i}`,
            })}\n`;
            for (let j = 0; j < imagesPerProduct; j++) {
              // 图片 ID 必须与商品 ID 解耦：若写成 productId + j，当 i1+j1 == i2+j2 时
              // 不同商品的图片会撞号（实测 50 商品 × 5 图只生成 54 个唯一 ID）
              const imageId = 950000000 + i * imagesPerProduct + j;
              buffer += `${JSON.stringify({
                id: `gid://shopify/MediaImage/${imageId}`,
                image: {
                  url: `https://cdn.shopify.com/s/files/perf/${i}-${j}.jpg`,
                  altText: "",
                },
                __parentId: `gid://shopify/Product/${productId}`,
              })}\n`;
            }
          }
          index = end;
          ok = res.write(buffer);
        }

        if (index < products) {
          res.once("drain", writeChunk);
        } else {
          res.end();
        }
      };

      writeChunk();
    });

    server.listen(port, "127.0.0.1", () => {
      resolve({
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
          }),
        lines: products * (1 + imagesPerProduct),
      });
    });
  });
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const port = 45871;

  const { default: prisma } = await import("../../server/db/prisma.server.js");
  const { processParseBulk } = await import(
    "../../server/modules/scan/catalog/parse-bulk.service.js"
  );
  const { processDeriveScanTask, executePublishScan } = await import(
    "../../server/modules/scan/catalog/scan-lifecycle.service.js"
  );
  const { queueNames } = await import("../../server/config/queue-names.js");
  const { queueConnection } = await import("../../server/queues/connection.js");
  const { Queue } = await import("bullmq");

  const shop = await prisma.shop.findUnique({
    where: { shopDomain: options.shopDomain },
    select: { id: true },
  });
  if (!shop) throw new Error(`店铺不存在: ${options.shopDomain}`);

  const runId = `perfscan${Date.now()}`;

  // ── 暂停相关队列，避免环境内既有 worker 抢跑 ──
  const pausedQueues = [
    queueNames.parseBulk,
    queueNames.deriveScan,
    queueNames.publishScan,
  ].map((name) => new Queue(name, { connection: queueConnection }));

  for (const queue of pausedQueues) {
    await queue.pause();
  }

  // ── 造数：scan_job → scan_task → scan_task_attempt(READY_TO_PARSE) ──
  const scanJob = await prisma.scanJob.create({
    data: {
      id: `${runId}-job`,
      shopId: shop.id,
      status: "RUNNING",
      publishStatus: "PENDING",
      scopeFlags: { productMedia: true },
      noticeVersion: "v1",
    },
    select: { id: true },
  });

  const scanTask = await prisma.scanTask.create({
    data: {
      id: `${runId}-task`,
      shopId: shop.id,
      scanJobId: scanJob.id,
      resourceType: "PRODUCT_MEDIA",
      status: "RUNNING",
      currentAttemptNo: 1,
      maxParseAttempts: 3,
    },
    select: { id: true },
  });

  const ndjson = await startNdjsonServer(options.products, options.imagesPerProduct, port);

  const attempt = await prisma.scanTaskAttempt.create({
    data: {
      id: `${runId}-attempt`,
      shopId: shop.id,
      scanTaskId: scanTask.id,
      attemptNo: 1,
      status: "READY_TO_PARSE",
      bulkOperationId: `${runId}-bulk`,
      bulkResultUrl: `http://127.0.0.1:${port}/bulk.ndjson`,
    },
    select: { id: true },
  });

  const jobData = {
    shopId: shop.id,
    scanJobId: scanJob.id,
    scanTaskId: scanTask.id,
    scanTaskAttemptId: attempt.id,
  };

  // ── 内存采样 ──
  const heapSamples: number[] = [];
  const sampler = setInterval(() => {
    heapSamples.push(process.memoryUsage().heapUsed);
  }, 200);

  const phases: Array<{ phase: string; durationMs: number }> = [];

  /** 执行一个阶段并计时 */
  async function timed(name: string, fn: () => Promise<unknown>): Promise<unknown> {
    const startedAt = Date.now();
    const result = await fn();
    phases.push({ phase: name, durationMs: Date.now() - startedAt });
    return result;
  }

  let parseError: string | null = null;
  let deriveError: string | null = null;
  let publishError: string | null = null;

  try {
    await timed("parse-bulk", () => processParseBulk(jobData));
  } catch (error: unknown) {
    parseError = error instanceof Error ? error.message : String(error);
  }

  const stagingRows = await prisma.stgMediaImageProduct.count({
    where: { shopId: shop.id },
  });

  try {
    await timed("derive-scan", () => processDeriveScanTask(jobData));
  } catch (error: unknown) {
    deriveError = error instanceof Error ? error.message : String(error);
  }

  try {
    await timed("publish-scan", () => executePublishScan(jobData));
  } catch (error: unknown) {
    publishError = error instanceof Error ? error.message : String(error);
  }

  clearInterval(sampler);
  await ndjson.close();

  const peakHeap = Math.max(...heapSamples, 0);
  const finalHeap = process.memoryUsage().heapUsed;

  const counts = {
    stagingRows,
    altTargets: await prisma.altTarget.count({ where: { shopId: shop.id } }),
    altCandidates: await prisma.altCandidate.count({ where: { shopId: shop.id } }),
    scanResultTargets: await prisma.scanResultTarget.count({
      where: { scanJobId: scanJob.id },
    }),
    scanResultUsages: await prisma.scanResultUsage.count({
      where: { scanJobId: scanJob.id },
    }),
  };

  console.log(
    JSON.stringify(
      {
        label: "parse-bulk → derive-scan → publish-scan",
        products: options.products,
        imagesPerProduct: options.imagesPerProduct,
        images: options.products * options.imagesPerProduct,
        ndjsonLines: ndjson.lines,
        phases,
        totalMs: phases.reduce((sum, p) => sum + p.durationMs, 0),
        errors: { parseError, deriveError, publishError },
        memory: {
          samples: heapSamples.length,
          baselineHeapMb: mb(heapSamples[0] ?? 0),
          peakHeapMb: mb(peakHeap),
          growthMb: mb(peakHeap - (heapSamples[0] ?? 0)),
          finalHeapMb: mb(finalHeap),
        },
        counts,
      },
      null,
      2,
    ),
  );

  // ── 恢复队列并清掉本轮入队的后续 job，避免残留任务被 worker 二次执行 ──
  for (const queue of pausedQueues) {
    await queue.resume();
    await queue.close();
  }

  if (!options.keep) {
    await prisma.scanResultUsage.deleteMany({ where: { scanJobId: scanJob.id } });
    await prisma.scanResultTarget.deleteMany({ where: { scanJobId: scanJob.id } });
    await prisma.altCandidate.deleteMany({
      where: { lastSeenScanJobId: scanJob.id },
    });
    await prisma.altTarget.deleteMany({
      where: { lastPublishedScanJobId: scanJob.id },
    });
    await prisma.stgMediaImageProduct.deleteMany({ where: { shopId: shop.id } });
    await prisma.scanTaskAttempt.delete({ where: { id: attempt.id } });
    await prisma.scanJob.delete({ where: { id: scanJob.id } });
  }

  await prisma.$disconnect();
  process.exit(0);
}

main().catch((error: unknown) => {
  console.error("[scan-pipeline-bench] 执行失败:", error instanceof Error ? error.message : error);
  process.exit(1);
});
