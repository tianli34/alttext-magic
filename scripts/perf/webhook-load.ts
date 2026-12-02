/**
 * File: scripts/perf/webhook-load.ts
 * Purpose: /webhooks 路由洪峰压测 —— 生成合法 Shopify HMAC 签名，按三种场景发起高并发 POST。
 *
 * 场景（--scenario）:
 *   insert   唯一 Webhook-Id + 唯一 resourceId + 非防抖 topic  → 纯写入 + 入队路径
 *   dedupe   相同 Webhook-Id 重复投递                          → P2002 唯一约束冲突 + 回查路径
 *   debounce 唯一 Webhook-Id + 相同 productId + products/update → Redis 防抖合并路径
 *
 * 设计说明:
 *   - 不依赖任何压测框架，直接用 node:http + keep-alive，便于精确控制每个请求的签名与 Id
 *   - 预热请求不计入分位统计，避免首个连接的 TLS/TCP 握手污染结果
 *   - 每次请求体都重新签名，签名算法见 server 端 authenticate.webhook 的 HMAC-SHA256 + base64
 *
 * 用法:
 *   npx tsx scripts/perf/webhook-load.ts --url http://127.0.0.1:3222/webhooks --scenario insert --concurrency 100 --requests 5000
 */
import { createHmac, randomUUID } from "node:crypto";
import http from "node:http";
import https from "node:https";
import { URL } from "node:url";
import { config } from "dotenv";

// quiet: 关闭 dotenv 的启动横幅，避免污染 stdout 的 JSON 输出
config({ quiet: true });

interface ScenarioConfig {
  topic: string;
  /** true 表示全场景共用同一个 Webhook-Id（触发去重路径） */
  reuseWebhookId: boolean;
  /** true 表示全场景共用同一个 resourceId（触发防抖合并） */
  reuseResourceId: boolean;
  /** true 表示故意发送错误签名（用于隔离 HMAC + 路由开销，不触碰 DB/Redis） */
  invalidHmac?: boolean;
}

const SCENARIOS: Record<string, ScenarioConfig> = {
  insert: { topic: "products/create", reuseWebhookId: false, reuseResourceId: false },
  dedupe: { topic: "products/create", reuseWebhookId: true, reuseResourceId: true },
  debounce: { topic: "products/update", reuseWebhookId: false, reuseResourceId: true },
  invalid: {
    topic: "products/create",
    reuseWebhookId: false,
    reuseResourceId: false,
    invalidHmac: true,
  },
};

interface CliOptions {
  url: string;
  scenario: string;
  concurrency: number;
  requests: number;
  shop: string;
  timeoutMs: number;
  warmup: number;
}

interface Sample {
  totalMs: number;
  status: number;
  error?: string;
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
  if (!url) throw new Error("缺少必填参数 --url");

  const scenario = map.get("scenario") ?? "insert";
  if (!SCENARIOS[scenario]) {
    throw new Error(`未知场景: ${scenario}，可选 insert|dedupe|debounce`);
  }

  const secret = process.env.SHOPIFY_API_SECRET;
  if (!secret) throw new Error("缺少 SHOPIFY_API_SECRET，无法生成合法 HMAC 签名");

  return {
    url,
    scenario,
    concurrency: Number(map.get("concurrency") ?? 50),
    requests: Number(map.get("requests") ?? 1000),
    shop: map.get("shop") ?? "test-store-1.myshopify.com",
    timeoutMs: Number(map.get("timeout") ?? 30_000),
    warmup: Number(map.get("warmup") ?? 10),
  };
}

function sign(body: string, secret: string): string {
  return createHmac("sha256", secret).update(body, "utf8").digest("base64");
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

/** 构造一次请求的 body 与请求头 */
function buildRequest(
  options: CliOptions,
  index: number,
  shared: { webhookId: string; resourceId: string },
  secret: string,
): { body: string; headers: Record<string, string> } {
  const scenario = SCENARIOS[options.scenario];
  const webhookId = scenario.reuseWebhookId
    ? `${shared.webhookId}-dedupe`
    : `${shared.webhookId}-${index}`;
  const productId = scenario.reuseResourceId
    ? shared.resourceId
    : `gid://shopify/Product/${Date.now()}${index}`;

  const payload = {
    id: productId,
    admin_graphql_api_id: productId,
    title: `Perf Test Product ${index}`,
    handle: `perf-test-product-${index}`,
    updated_at: new Date().toISOString(),
    images: [
      {
        id: 900000 + index,
        src: `https://cdn.shopify.com/perf/${index}.jpg`,
        alt: null,
      },
    ],
  };

  const body = JSON.stringify(payload);

  return {
    body,
    headers: {
      "content-type": "application/json",
      "content-length": String(Buffer.byteLength(body)),
      "x-shopify-topic": scenario.topic,
      "x-shopify-shop-domain": options.shop,
      "x-shopify-webhook-id": webhookId,
      "x-shopify-api-version": "2025-10",
      "x-shopify-hmac-sha256": scenario.invalidHmac
        ? "invalid-signature-for-baseline"
        : sign(body, secret),
      "x-shopify-triggered-at": new Date().toISOString(),
    },
  };
}

function postOnce(
  target: URL,
  agent: http.Agent,
  body: string,
  headers: Record<string, string>,
  timeoutMs: number,
): Promise<Sample> {
  return new Promise((resolve) => {
    const startedAt = process.hrtime.bigint();
    const transport = target.protocol === "https:" ? https : http;

    const req = transport.request(
      target,
      { method: "POST", agent, headers },
      (res) => {
        res.on("data", () => {});
        res.on("end", () => {
          const totalMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
          resolve({ totalMs, status: res.statusCode ?? 0 });
        });
      },
    );

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`timeout > ${timeoutMs}ms`));
    });

    req.on("error", (err: Error) => {
      const totalMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
      resolve({ totalMs, status: 0, error: err.message });
    });

    req.end(body);
  });
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const secret = process.env.SHOPIFY_API_SECRET as string;
  const target = new URL(options.url);

  const AgentCtor = target.protocol === "https:" ? https.Agent : http.Agent;
  const agent = new AgentCtor({ keepAlive: true, maxSockets: options.concurrency * 2 });

  // 同一轮压测共享的固定 Id（用于去重 / 防抖场景）
  const shared = {
    webhookId: `perf-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    resourceId: `gid://shopify/Product/999${Date.now()}`,
  };

  // 预热：确认签名与路由可用，避免把配置错误算进分位
  for (let i = 0; i < options.warmup; i++) {
    const { body, headers } = buildRequest(options, -(i + 1), shared, secret);
    const sample = await postOnce(target, agent, body, headers, options.timeoutMs);
    if (sample.status === 0) {
      console.warn(`[warmup] 请求失败: ${sample.error ?? "unknown"}`);
    }
  }

  const samples: Sample[] = [];
  const wallStart = Date.now();
  let issued = 0;

  async function worker(): Promise<void> {
    while (true) {
      const index = issued++;
      if (index >= options.requests) return;
      const { body, headers } = buildRequest(options, index, shared, secret);
      samples.push(await postOnce(target, agent, body, headers, options.timeoutMs));
    }
  }

  const pending: Promise<void>[] = [];
  for (let i = 0; i < Math.min(options.concurrency, options.requests); i++) {
    pending.push(worker());
  }
  await Promise.all(pending);
  const wallMs = Date.now() - wallStart;
  agent.destroy();

  // invalid 场景的预期结果是 401（签名被拒），其余场景预期 200
  const expectedStatus = SCENARIOS[options.scenario].invalidHmac ? 401 : 200;
  const ok = samples.filter((s) => s.status === expectedStatus);
  const sorted = ok.map((s) => s.totalMs).sort((a, b) => a - b);
  const statusHistogram: Record<string, number> = {};
  for (const s of samples) {
    const key = s.error ? `ERR:${s.error}` : String(s.status);
    statusHistogram[key] = (statusHistogram[key] ?? 0) + 1;
  }

  const report = {
    label: `POST ${options.url} [${options.scenario}]`,
    scenario: options.scenario,
    expectedStatus,
    shop: options.shop,
    concurrency: options.concurrency,
    requests: options.requests,
    wallMs,
    rps: round((samples.length / wallMs) * 1000),
    successCount: ok.length,
    errorCount: samples.length - ok.length,
    successRate: round((ok.length / samples.length) * 100),
    statusHistogram,
    latencyMs: {
      mean: round(ok.reduce((sum, s) => sum + s.totalMs, 0) / (ok.length || 1)),
      p50: round(percentile(sorted, 50)),
      p90: round(percentile(sorted, 90)),
      p95: round(percentile(sorted, 95)),
      p99: round(percentile(sorted, 99)),
      max: round(sorted[sorted.length - 1] ?? 0),
    },
    /** Shopify webhook 超时上限 5s，建议阈值 200ms */
    budgetMs: 200,
    withinBudgetRate: round(
      (ok.filter((s) => s.totalMs <= 200).length / (samples.length || 1)) * 100,
    ),
    shared,
  };

  console.log(JSON.stringify(report, null, 2));
}

main().catch((error: unknown) => {
  console.error("[webhook-load] 执行失败:", error instanceof Error ? error.message : error);
  process.exit(1);
});
