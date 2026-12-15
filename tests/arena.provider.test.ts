/**
 * File: tests/arena.provider.test.ts
 * 验收标准：
 *   1. AI_PRIMARY_PROVIDER=arena 且显式配置 AI_PRIMARY_MODEL 时，请求使用该模型
 *   2. AI_2nd_PROVIDER=arena 且显式配置 AI_2nd_MODEL 时，降级档位使用该模型
 *   3. Arena 档位未配置模型时回退 ARENA_MODEL（默认 arena-auto）
 *   4. 请求 URL、Authorization 头与响应解析正确
 *
 * 运行：npx tsx tests/arena.provider.test.ts
 */

import type { AltDraftContextMode } from "@prisma/client";

// 必填环境变量必须在导入 ai-gateway 之前就绪：env.ts 在模块顶层立即校验
process.env.SHOPIFY_API_KEY = "0".repeat(32);
process.env.SHOPIFY_API_SECRET = "test-secret";
process.env.SHOPIFY_APP_URL = "https://example.myshopify.com";
process.env.DATABASE_URL = "postgresql://user:pass@localhost:5432/db";
process.env.REDIS_URL = "redis://localhost:6379";
process.env.TOKEN_ENCRYPTION_KEY = "a".repeat(32);
process.env.AI_PROVIDER = "real";
process.env.AI_PRIMARY_PROVIDER = "arena";
// Arena 档位显式指定主模型；AI_PRIMARY_API_KEY 留空以验证回退 ARENA_API_KEY
process.env.AI_PRIMARY_MODEL = "gpt-6-luna";
process.env.AI_PRIMARY_API_KEY = "";
process.env.ARENA_API_KEY = "arena-test-key";
process.env.ARENA_MODEL = "arena-auto";
process.env.ARENA_ENDPOINT = "https://api.arena.ai";

const { aiGatewayService, AIGatewayService } = await import("../server/ai/ai-gateway.js");
const { env } = await import("../server/config/env.js");

let passed = 0;
let failed = 0;

function assertEqual<T>(actual: T, expected: T, label: string): void {
  if (actual === expected) {
    passed++;
    console.log(`    ✓ ${label}`);
  } else {
    failed++;
    console.error(`    ✗ ${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

function assertTrue(value: boolean, label: string): void {
  assertEqual(value, true, label);
}

interface FetchCall {
  url: string;
  init?: RequestInit;
}

const calls: FetchCall[] = [];
const originalFetch = globalThis.fetch;

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  calls.push({ url: String(input), init });
  return new Response(
    JSON.stringify({ choices: [{ message: { content: "A pair of blue running shoes" } }] }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}) as typeof fetch;

const BASE_REQUEST = {
  imageUrl: "https://cdn.example.com/products/blue-running-shoes.jpg",
  contextSnapshot: { resourceType: "PRODUCT", resourceTitle: "Blue Runner" },
  contextMode: 0 as AltDraftContextMode,
};

function assertRequest(call: FetchCall | undefined, label: string): { model?: string } {
  assertEqual(call?.url, "https://api.arena.ai/v1/chat/completions", `${label}: 请求 URL`);
  const headers = call?.init?.headers as Record<string, string> | undefined;
  assertEqual(headers?.Authorization, "Bearer arena-test-key", `${label}: Authorization`);
  return JSON.parse(String(call?.init?.body)) as { model?: string };
}

async function testPrimaryModelOverride(): Promise<void> {
  console.log("\n--- 测试 1: Arena 主档位显式模型 gpt-6-luna ---");
  calls.length = 0;

  const result = await aiGatewayService.generateAlt(BASE_REQUEST);
  const body = assertRequest(calls[0], "主档位");

  assertEqual(body.model, "gpt-6-luna", "请求体使用 AI_PRIMARY_MODEL");
  assertEqual(result.modelUsed, "arena/gpt-6-luna", "modelUsed 使用档位模型");
  assertEqual(result.altText, "A pair of blue running shoes", "altText");
  assertTrue(result.modelCalls.length === 1 && result.modelCalls[0]?.status === "SUCCESS", "modelCalls 记录");
}

async function testFallbackSlotModelOverride(): Promise<void> {
  console.log("\n--- 测试 2: Arena 副档位显式模型 claude-haiku-5-5 ---");
  // 把主档位切回 OpenAI 且留空 Key，让请求只落到第二档
  env.AI_PRIMARY_PROVIDER = "openai";
  env.AI_PRIMARY_API_KEY = "";
  env.AI_2nd_PROVIDER = "arena";
  env.AI_2nd_API_KEY = "";
  process.env.AI_2nd_MODEL = "claude-haiku-5-5";
  calls.length = 0;

  const service = new AIGatewayService();
  const result = await service.generateAlt(BASE_REQUEST);
  const body = assertRequest(calls[0], "副档位");

  assertEqual(body.model, "claude-haiku-5-5", "请求体使用 AI_2nd_MODEL");
  assertEqual(result.modelUsed, "arena/claude-haiku-5-5", "modelUsed 使用副档位模型");
}

async function testArenaDefaultModelFallback(): Promise<void> {
  console.log("\n--- 测试 3: 未配置档位模型时回退 ARENA_MODEL ---");
  process.env.AI_2nd_MODEL = "";
  env.ARENA_MODEL = "arena-auto";
  calls.length = 0;

  const service = new AIGatewayService();
  const result = await service.generateAlt(BASE_REQUEST);
  const body = assertRequest(calls[0], "回退档位");

  assertEqual(body.model, "arena-auto", "请求体回退 ARENA_MODEL");
  assertEqual(result.modelUsed, "arena/arena-auto", "modelUsed 回退 ARENA_MODEL");
}

async function run(): Promise<void> {
  try {
    await testPrimaryModelOverride();
    await testFallbackSlotModelOverride();
    await testArenaDefaultModelFallback();
  } finally {
    globalThis.fetch = originalFetch;
  }

  console.log(`\n总计: ${passed + failed} 项, 通过: ${passed}, 失败: ${failed}`);
  if (failed > 0) {
    process.exit(1);
  }
}

run().catch((err: unknown) => {
  console.error("测试执行失败:", err);
  process.exit(1);
});
