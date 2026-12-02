/**
 * File: scripts/perf/http-probe.ts
 * Purpose: 只读 HTTP 探测工具 —— 固定并发 + 固定请求数，输出延迟分位与吞吐。
 *
 * 仅发 GET 请求（或显式 --method），不携带业务副作用，用于：
 *   1. 线上环境（Railway）只读探测：区分网络底噪与服务端处理耗时
 *   2. 任意健康检查端点的并发拐点测量
 *
 * 用法:
 *   npx tsx scripts/perf/http-probe.ts --url https://host/favicon.ico --concurrency 10 --requests 200
 *   npx tsx scripts/perf/http-probe.ts --url http://127.0.0.1:3222/ --concurrency 20 --requests 400
 */
import http from "node:http";
import https from "node:https";
import { URL } from "node:url";

/** 单次请求观测结果 */
interface Sample {
  /** 请求发出到响应头到达的耗时（ms），即 TTFB */
  ttfbMs: number;
  /** 请求发出到响应体读完的耗时（ms） */
  totalMs: number;
  status: number;
  error?: string;
}

interface CliOptions {
  url: string;
  concurrency: number;
  requests: number;
  method: string;
  timeoutMs: number;
  warmup: number;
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

  const url = map.get("url");
  if (!url) {
    throw new Error("缺少必填参数 --url");
  }

  return {
    url,
    concurrency: Number(map.get("concurrency") ?? 10),
    requests: Number(map.get("requests") ?? 100),
    method: (map.get("method") ?? "GET").toUpperCase(),
    timeoutMs: Number(map.get("timeout") ?? 30_000),
    warmup: Number(map.get("warmup") ?? 5),
  };
}

/** 计算分位数（线性插值），输入需升序 */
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

function createAgent(target: URL): http.Agent {
  const isHttps = target.protocol === "https:";
  const AgentCtor = isHttps ? https.Agent : http.Agent;
  return new AgentCtor({
    keepAlive: true,
    maxSockets: 256,
    maxFreeSockets: 64,
  });
}

/** 发起单次请求并采集耗时 */
function requestOnce(
  target: URL,
  agent: http.Agent,
  method: string,
  timeoutMs: number,
): Promise<Sample> {
  return new Promise((resolve) => {
    const startedAt = process.hrtime.bigint();
    const transport = target.protocol === "https:" ? https : http;

    const req = transport.request(
      target,
      { method, agent, headers: { "user-agent": "alttext-perf-probe/1.0" } },
      (res) => {
        const ttfbMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
        res.on("data", () => {
          // 仅消费数据，不保留响应体
        });
        res.on("end", () => {
          const totalMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
          resolve({ ttfbMs, totalMs, status: res.statusCode ?? 0 });
        });
      },
    );

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`timeout > ${timeoutMs}ms`));
    });

    req.on("error", (err: Error) => {
      const totalMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
      resolve({ ttfbMs: totalMs, totalMs, status: 0, error: err.message });
    });

    req.end();
  });
}

/** 以固定并发跑完指定请求数，返回全部样本 */
async function runLoad(
  options: CliOptions,
  agent: http.Agent,
): Promise<{ samples: Sample[]; wallMs: number }> {
  const target = new URL(options.url);
  const samples: Sample[] = [];
  let issued = 0;
  const startedAt = Date.now();

  async function worker(): Promise<void> {
    while (true) {
      const index = issued++;
      if (index >= options.requests) return;
      samples.push(await requestOnce(target, agent, options.method, options.timeoutMs));
    }
  }

  const workers: Promise<void>[] = [];
  for (let i = 0; i < Math.min(options.concurrency, options.requests); i++) {
    workers.push(worker());
  }
  await Promise.all(workers);

  return { samples, wallMs: Date.now() - startedAt };
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const target = new URL(options.url);
  const agent = createAgent(target);

  // 预热：建立连接、触发可能的冷启动，避免把首次握手算进分位
  for (let i = 0; i < options.warmup; i++) {
    await requestOnce(target, agent, options.method, options.timeoutMs);
  }

  const { samples, wallMs } = await runLoad(options, agent);
  agent.destroy();

  const okSamples = samples.filter((s) => !s.error && s.status > 0 && s.status < 400);
  const ttfbSorted = okSamples.map((s) => s.ttfbMs).sort((a, b) => a - b);
  const totalSorted = okSamples.map((s) => s.totalMs).sort((a, b) => a - b);

  const statusHistogram: Record<string, number> = {};
  for (const s of samples) {
    const key = s.error ? `ERR:${s.error}` : String(s.status);
    statusHistogram[key] = (statusHistogram[key] ?? 0) + 1;
  }

  const report = {
    label: `${options.method} ${options.url}`,
    concurrency: options.concurrency,
    requests: options.requests,
    wallMs,
    rps: round((samples.length / wallMs) * 1000),
    successCount: okSamples.length,
    errorCount: samples.length - okSamples.length,
    statusHistogram,
    ttfbMs: {
      mean: round(okSamples.reduce((sum, s) => sum + s.ttfbMs, 0) / (okSamples.length || 1)),
      p50: round(percentile(ttfbSorted, 50)),
      p90: round(percentile(ttfbSorted, 90)),
      p95: round(percentile(ttfbSorted, 95)),
      p99: round(percentile(ttfbSorted, 99)),
      max: round(ttfbSorted[ttfbSorted.length - 1] ?? 0),
    },
    totalMs: {
      mean: round(okSamples.reduce((sum, s) => sum + s.totalMs, 0) / (okSamples.length || 1)),
      p50: round(percentile(totalSorted, 50)),
      p95: round(percentile(totalSorted, 95)),
      p99: round(percentile(totalSorted, 99)),
      max: round(totalSorted[totalSorted.length - 1] ?? 0),
    },
  };

  console.log(JSON.stringify(report, null, 2));
}

main().catch((error: unknown) => {
  console.error("[http-probe] 执行失败:", error instanceof Error ? error.message : error);
  process.exit(1);
});
