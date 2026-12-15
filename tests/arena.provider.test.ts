/**
 * File: tests/arena.provider.test.ts
 * 验收标准：
 *   1. AI_PRIMARY_PROVIDER=arena 时，请求落到 https://api.arena.ai/v1/chat/completions
 *   2. AI_PRIMARY_API_KEY 留空时回退 ARENA_API_KEY
 *   3. AI_PRIMARY_API_KEY 与 ARENA_API_KEY 同时存在时，档位 Key 优先
 *   4. 模型名 arena/arena-auto 与响应解析正确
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
// 故意留空，验证回退到 ARENA_API_KEY
process.env.AI_PRIMARY_API_KEY = "";
process.env.ARENA_API_KEY = "arena-test-key";
process.env.ARENA_MODEL = "arena-auto";
process.env.ARENA_ENDPOINT = "https://api.arena.ai";

const { aiGatewayService, AIGatewayService } =
  await import("../server/ai/ai-gateway.js");
const { env } = await import("../server/config/env.js");

let passed = 0;
let failed = 0;

function assertEqual<T>(actual: T, expected: T, label: string): void {
  if (actual === expected) {
    passed++;
    console.log(`    ✓ ${label}`);
  } else {
    failed++;
    console.error(
      `    ✗ ${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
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

globalThis.fetch = (async (
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> => {
  calls.push({ url: String(input), init });
  return new Response(
    JSON.stringify({
      choices: [{ message: { content: "A pair of blue running shoes" } }],
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}) as typeof fetch;

const BASE_REQUEST = {
  imageUrl: "https://cdn.example.com/products/blue-running-shoes.jpg",
  contextSnapshot: { resourceType: "PRODUCT", resourceTitle: "Blue Runner" },
  contextMode: 0 as AltDraftContextMode,
};

async function testArenaPrimary(): Promise<void> {
  console.log("\n--- 测试 1: Arena 档位 + ARENA_API_KEY 回退 ---");
  calls.length = 0;

  const result = await aiGatewayService.generateAlt(BASE_REQUEST);

  assertEqual(calls.length, 1, "恰好发起一次请求");
  assertEqual(
    calls[0]?.url,
    "https://api.arena.ai/v1/chat/completions",
    "请求 URL 拼接正确",
  );
  const headers = calls[0]?.init?.headers as Record<string, string> | undefined;
  assertEqual(
    headers?.Authorization,
    "Bearer arena-test-key",
    "Authorization 回退到 ARENA_API_KEY",
  );
  const body = JSON.parse(String(calls[0]?.init?.body)) as { model?: string };
  assertEqual(body.model, "arena-auto", "请求体模型名");
  assertEqual(result.modelUsed, "arena/arena-auto", "modelUsed");
  assertEqual(result.altText, "A pair of blue running shoes", "altText");
  assertTrue(
    result.modelCalls.length === 1 &&
      result.modelCalls[0]?.status === "SUCCESS",
    "modelCalls 记录",
  );
}

async function testSlotKeyPrecedence(): Promise<void> {
  console.log("\n--- 测试 2: 档位 Key 优先于 ARENA_API_KEY ---");
  env.ARENA_API_KEY = "";
  env.AI_PRIMARY_API_KEY = "slot-test-key";
  calls.length = 0;

  const service = new AIGatewayService();
  const result = await service.generateAlt(BASE_REQUEST);

  assertEqual(calls.length, 1, "恰好发起一次请求");
  const headers = calls[0]?.init?.headers as Record<string, string> | undefined;
  assertEqual(
    headers?.Authorization,
    "Bearer slot-test-key",
    "使用 AI_<n>_API_KEY",
  );
  assertEqual(result.modelUsed, "arena/arena-auto", "modelUsed");
}

async function run(): Promise<void> {
  try {
    await testArenaPrimary();
    await testSlotKeyPrecedence();
  } finally {
    globalThis.fetch = originalFetch;
  }

  console.log(
    `\n总计: ${passed + failed} 项, 通过: ${passed}, 失败: ${failed}`,
  );
  if (failed > 0) {
    process.exit(1);
  }
}

run().catch((err: unknown) => {
  console.error("测试执行失败:", err);
  process.exit(1);
});
