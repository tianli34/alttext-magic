/**
 * File: scripts/measure-parse-memory.ts
 * Purpose: 解析阶段内存画像（生产同款解析器 + 线上真实 bulk 结果，零副作用）
 *
 * 背景: 生产容器 cgroup 上限 488MB，空闲基线已 356MB，worker 在 parse/derive
 * 阶段被 cgroup OOM 杀（memory.events oom_kill=3）。要决定「缩范围(B) vs 降基线(C)」，
 * 必须知道各阶段真实的内存增量，而不是推断。
 *
 * 本脚本:
 * - 从线上 bulk_result_url 下载同一份 ndjson（job cmxelq5ct 的 FILES / PRODUCT_MEDIA）
 * - 用生产同款 streamNdjsonFromFile + 真实 row handler 解析
 * - onFlush 只统计行数，不连数据库 ⇒ 不写任何数据
 * - 按 30ms 采样 RSS / heapUsed，输出各阶段峰值增量
 * - 依次测「单文件」「两文件并发」（生产 parse-bulk concurrency=2）
 *
 * 用法:
 *   npx tsx scripts/measure-parse-memory.ts --urls=scripts/.tmp-bulk-urls.json
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { streamNdjsonFromFile } from "../server/modules/scan/catalog/parsers/ndjson-stream-parser";
import { createFilesRowHandler } from "../server/modules/scan/catalog/parsers/files.parser";
import { createProductMediaRowHandler } from "../server/modules/scan/catalog/parsers/product-media.parser";

interface UrlEntry {
  resourceType: "FILES" | "PRODUCT_MEDIA";
  url: string;
}

const MB = 1024 * 1024;

/** 采样器：定时记录 rss / heapUsed，返回峰值与采样点 */
function startSampler(intervalMs = 30) {
  const samples: { t: number; rss: number; heap: number }[] = [];
  const startedAt = Date.now();
  const timer = setInterval(() => {
    const m = process.memoryUsage();
    samples.push({ t: Date.now() - startedAt, rss: m.rss, heap: m.heapUsed });
  }, intervalMs);
  timer.unref?.();

  return {
    stop(label: string) {
      clearInterval(timer);
      const peakRss = samples.reduce((a, s) => Math.max(a, s.rss), 0);
      const peakHeap = samples.reduce((a, s) => Math.max(a, s.heap), 0);
      return { label, peakRss, peakHeap, samples };
    },
  };
}

function fmt(n: number): string {
  return (n / MB).toFixed(1) + "MB";
}

async function download(entry: UrlEntry, dir: string): Promise<string> {
  const target = path.join(dir, entry.resourceType + ".jsonl");
  if (fs.existsSync(target) && fs.statSync(target).size > 0) {
    console.log(`[download] 复用缓存 ${target} (${fmt(fs.statSync(target).size)})`);
    return target;
  }

  const res = await fetch(entry.url);
  if (!res.ok || !res.body) {
    throw new Error(`download failed ${entry.resourceType}: ${res.status}`);
  }
  const len = Number(res.headers.get("content-length") ?? 0);
  console.log(`[download] ${entry.resourceType} content-length=${len ? fmt(len) : "unknown"}`);

  const out = fs.createWriteStream(target);
  const { Readable } = await import("node:stream");
  const nodeStream = Readable.fromWeb(res.body as never);
  await new Promise<void>((resolve, reject) => {
    nodeStream.pipe(out);
    out.on("finish", resolve);
    out.on("error", reject);
    nodeStream.on("error", reject);
  });
  console.log(`[download] ${entry.resourceType} done size=${fmt(fs.statSync(target).size)}`);
  return target;
}

/** 用生产同款解析器跑一个文件；onFlush 只统计，不写库 */
async function parseFile(entry: UrlEntry, file: string) {
  let rows = 0;
  let flushes = 0;

  if (entry.resourceType === "FILES") {
    const handler = createFilesRowHandler();
    const result = await streamNdjsonFromFile(file, {
      batchSize: 500,
      handleRow: handler,
      onFlush: async (batch) => {
        rows += batch.length;
        flushes++;
      },
    });
    return { ...result, rows, flushes };
  }

  const pmHandler = createProductMediaRowHandler();
  const result = await streamNdjsonFromFile(file, {
    batchSize: 500,
    handleRow: pmHandler.handleRow,
    onFlush: async (batch) => {
      rows += batch.length;
      flushes++;
    },
  });
  const cachedProducts = pmHandler.getProductCache().size;
  pmHandler.dispose();
  return { ...result, rows, flushes, cachedProducts };
}

interface Baseline {
  rss: number;
  heap: number;
}

function baseline(): Baseline {
  global.gc?.();
  const m = process.memoryUsage();
  return { rss: m.rss, heap: m.heapUsed };
}

/** 跑一次测量场景：返回峰值相对基线的增量 */
async function measure(
  name: string,
  base: Baseline,
  jobs: () => Promise<unknown>,
): Promise<void> {
  const sampler = startSampler();
  const startedAt = Date.now();
  const detail = await jobs();
  const elapsed = Date.now() - startedAt;
  const peak = sampler.stop(name);

  console.log(
    [
      `### ${name}`,
      `  耗时 ${elapsed}ms`,
      `  峰值 RSS ${fmt(peak.peakRss)}（基线 ${fmt(base.rss)}，增量 +${fmt(peak.peakRss - base.rss)}）`,
      `  峰值 heap ${fmt(peak.peakHeap)}（基线 ${fmt(base.heap)}，增量 +${fmt(peak.peakHeap - base.heap)}）`,
      `  采样点 ${peak.samples.length}`,
      `  明细 ${JSON.stringify(detail)}`,
    ].join("\n"),
  );
}

async function main() {
  const arg = process.argv.find((a) => a.startsWith("--urls="));
  const urlsFile = arg ? arg.slice("--urls=".length) : "scripts/.tmp-bulk-urls.json";
  const entries = JSON.parse(fs.readFileSync(urlsFile, "utf8")) as UrlEntry[];

  const tmpDir = path.join(os.tmpdir(), "alttext-parse-memory");
  fs.mkdirSync(tmpDir, { recursive: true });

  console.log(`node=${process.version} gc=${typeof global.gc === "function"} tmp=${tmpDir}`);
  const base0 = baseline();
  console.log(`[baseline] rss=${fmt(base0.rss)} heap=${fmt(base0.heap)}`);

  // 1) 下载
  const files: { entry: UrlEntry; file: string }[] = [];
  for (const entry of entries) {
    files.push({ entry, file: await download(entry, tmpDir) });
  }

  // 2) 逐个单跑（模拟 parse-bulk 顺序执行）
  for (const { entry, file } of files) {
    const base = baseline();
    await measure(`${entry.resourceType} 单文件`, base, () => parseFile(entry, file));
  }

  // 3) 并发跑（生产 parse-bulk concurrency=2，两个大文件可能同时解析）
  {
    const base = baseline();
    await measure("两文件并发（concurrency=2）", base, () =>
      Promise.all(files.map(({ entry, file }) => parseFile(entry, file))),
    );
  }

  console.log("\n[done] 缓存文件保留在 " + tmpDir + "（如需重测可复用）");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
