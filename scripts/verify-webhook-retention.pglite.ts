/**
 * File: scripts/verify-webhook-retention.pglite.ts
 * Purpose: 在真实 Postgres 语义（PGlite）下跑**生产同一份** `cleanupWebhookEvent()`，
 *          验证 webhook_events 留存口径：
 *
 *            1) PROCESSED / SKIPPED_*（有 processed_at）超期 → 删
 *            2) COALESCED（无 processed_at）超期 → 删（旧实现漏掉的那批，生产 2,332 条）
 *            3) PENDING / PROCESSING / FAILED 超期 → 一律保留（重试与排查需要）
 *            4) 留存期内的行（含 COALESCED）→ 保留
 *
 * 为什么需要它：生产库只在 Railway 内网，本地无 PG；单测只能断言 SQL 文本，
 * 无法证明「OR COALESCED」在真实 PG 上真按预期筛行。
 *
 * 运行（pglite 不入项目依赖，按需临时安装）：
 *   npm i @electric-sql/pglite --no-save
 *   npx tsx scripts/verify-webhook-retention.pglite.ts
 * 仅用于验证，不参与构建。
 */

// 必须先注入最小 env，再动态 import 业务模块（env.ts 在 import 时即校验）
process.env.SHOPIFY_API_KEY = "0".repeat(32);
process.env.SHOPIFY_API_SECRET = "verify-secret";
process.env.SHOPIFY_APP_URL = "https://example.com";
process.env.DATABASE_URL = "postgresql://user:pass@localhost:5432/verify";
process.env.REDIS_URL = "redis://localhost:6379";
process.env.TOKEN_ENCRYPTION_KEY = "a".repeat(64);
process.env.BILLING_ADAPTER = "fake";
process.env.LOG_LEVEL = "silent";

import type { PrismaClient } from "@prisma/client";

interface PgliteQueryResult<T> {
  rows: T[];
  affectedRows?: number;
}

interface PGliteLike {
  query<T>(sql: string, params?: unknown[]): Promise<PgliteQueryResult<T>>;
  exec(sql: string): Promise<unknown>;
  close(): Promise<void>;
}

const pgliteSpecifier = "@electric-sql/pglite";
const { PGlite } = (await import(pgliteSpecifier)) as {
  PGlite: new () => PGliteLike;
};

const SCHEMA = `
CREATE TYPE "WebhookEventStatus" AS ENUM (
  'PENDING','COALESCED','PROCESSING','PROCESSED',
  'SKIPPED_PLAN','SKIPPED_SCOPE','SKIPPED_NO_IMAGE_CHANGE','FAILED'
);

CREATE TABLE webhook_events (
  id text PRIMARY KEY,
  status "WebhookEventStatus" NOT NULL DEFAULT 'PENDING',
  processed_at timestamptz(3),
  created_at timestamptz(3) NOT NULL DEFAULT now()
);
`;

/** 夹具：id / status / 是否有 processed_at / 多少天前创建 */
interface Fixture {
  id: string;
  status: string;
  hasProcessedAt: boolean;
  daysAgo: number;
}

const FIXTURES: Fixture[] = [
  // 超期且已终结 → 应删
  { id: "old-processed", status: "PROCESSED", hasProcessedAt: true, daysAgo: 3 },
  { id: "old-skipped", status: "SKIPPED_NO_IMAGE_CHANGE", hasProcessedAt: true, daysAgo: 3 },
  // 超期但只有 COALESCED 状态、processed_at 为空 → 旧实现永久驻留，现在应删
  { id: "old-coalesced", status: "COALESCED", hasProcessedAt: false, daysAgo: 5 },
  // 超期但未终结 → 一律保留
  { id: "old-pending", status: "PENDING", hasProcessedAt: false, daysAgo: 5 },
  { id: "old-processing", status: "PROCESSING", hasProcessedAt: false, daysAgo: 5 },
  { id: "old-failed", status: "FAILED", hasProcessedAt: false, daysAgo: 5 },
  // 留存期内 → 保留（含 COALESCED，前端列表要能显示最近活动）
  { id: "recent-processed", status: "PROCESSED", hasProcessedAt: true, daysAgo: 1 },
  { id: "recent-coalesced", status: "COALESCED", hasProcessedAt: false, daysAgo: 1 },
];

const EXPECTED_DELETED = ["old-processed", "old-skipped", "old-coalesced"];

function createClient(db: PGliteLike): PrismaClient {
  const client = {
    $queryRawUnsafe: async (sql: string, ...params: unknown[]) => {
      const result = await db.query(sql, params as unknown[]);
      return result.rows;
    },
    $executeRawUnsafe: async (sql: string, ...params: unknown[]) => {
      const result = await db.query(sql, params as unknown[]);
      return result.affectedRows ?? 0;
    },
  };
  return client as unknown as PrismaClient;
}

const failures: string[] = [];

function check(label: string, actual: unknown, expected: unknown): void {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) {
    failures.push(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
  console.log(`${ok ? "  ✔" : "  ✘"} ${label} = ${JSON.stringify(actual)}`);
}

async function seed(db: PGliteLike): Promise<void> {
  await db.exec(SCHEMA);
  for (const row of FIXTURES) {
    await db.query(
      `INSERT INTO webhook_events (id, status, processed_at, created_at)
       VALUES ($1, $2::"WebhookEventStatus",
               CASE WHEN $3::boolean THEN NOW() - make_interval(days => $4::int) END,
               NOW() - make_interval(days => $4::int))`,
      [row.id, row.status, row.hasProcessedAt, row.daysAgo],
    );
  }
}

async function remainingIds(db: PGliteLike): Promise<string[]> {
  const result = await db.query<{ id: string }>(`SELECT id FROM webhook_events ORDER BY id`);
  return result.rows.map((row) => row.id);
}

async function main(): Promise<void> {
  const { cleanupWebhookEvent } = await import("../worker/jobs/cleanup/cleanupWebhookEvent.js");
  const { env } = await import("../server/config/env.js");

  console.log("\n=== 场景 1：默认留存 2 天 ===");
  {
    const db = new PGlite();
    await seed(db);
    env.WEBHOOK_EVENT_RETENTION_DAYS = 2;
    const result = await cleanupWebhookEvent(createClient(db));
    check("deleted_rows", result.deleted_rows, EXPECTED_DELETED.length);
    const left = await remainingIds(db);
    for (const id of EXPECTED_DELETED) {
      check(`${id} 已删除`, left.includes(id), false);
    }
    for (const id of ["old-pending", "old-processing", "old-failed", "recent-processed", "recent-coalesced"]) {
      check(`${id} 保留`, left.includes(id), true);
    }
    await db.close();
  }

  console.log("\n=== 场景 2：留存放宽到 30 天 —— 全部超期行都不该删 ===");
  {
    const db = new PGlite();
    await seed(db);
    env.WEBHOOK_EVENT_RETENTION_DAYS = 30;
    const result = await cleanupWebhookEvent(createClient(db));
    check("deleted_rows", result.deleted_rows, 0);
    check("总行数不变", (await remainingIds(db)).length, FIXTURES.length);
    await db.close();
  }

  console.log("");
  if (failures.length > 0) {
    console.error(`❌ ${failures.length} 项断言失败：`);
    for (const line of failures) console.error(`   - ${line}`);
    process.exit(1);
  }
  console.log("✅ 全部断言通过：COALESCED 可删、PENDING/PROCESSING/FAILED 保留、留存期内的行不受影响。");
}

await main();
