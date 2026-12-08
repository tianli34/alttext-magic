/**
 * File: scripts/verify-scan-result-retention.pglite.ts
 * Purpose: 在真实 Postgres 语义（PGlite = Postgres 编译到 WASM）下跑**生产同一份**
 *          `cleanupStaging()`，验证「每店保留最近 N 次扫描」留存策略的三个关键判定：
 *
 *            1) 配额按店铺独立：shopA 只保留最近 N 个终态 job，shopB 的 job 不受 shopA 影响
 *            2) `publish_status='PENDING'` 的 job 一行都不删（否则发布失败永远无法重试）
 *            3) 时间兜底是「并集」：超 N 次 或 超 retentionDays 天，任一成立即可删；
 *               低频店的唯一 job（rn=1）也会因超过 retentionDays 被清（数据最小化）
 *            4) stg_* 经 attempt → task → job 关联删除，保留期的 attempt 的 staging 不被动
 *            5) 删除顺序 usage → target 不触发外键（PGlite 建了真实复合外键）
 *
 * 为什么需要它：生产库只在 Railway 内网，本地无 PG；单测只能断言 SQL 文本，
 * 无法证明窗口函数 + 两上界并集在 PG 上真按预期筛出 id。PGlite 提供真实 PG 语义。
 *
 * 运行（pglite 不入项目依赖，按需临时安装）：
 *   npm i @electric-sql/pglite --no-save
 *   npx tsx scripts/verify-scan-result-retention.pglite.ts
 * 仅用于验证，不参与构建。
 */

// 必须先注入最小 env，再动态 import 业务模块（env.ts 在 import 时即校验并可能 process.exit）
process.env.SHOPIFY_API_KEY = "0".repeat(32);
process.env.SHOPIFY_API_SECRET = "verify-secret";
process.env.SHOPIFY_APP_URL = "https://example.com";
process.env.DATABASE_URL = "postgresql://user:pass@localhost:5432/verify";
process.env.REDIS_URL = "redis://localhost:6379";
process.env.TOKEN_ENCRYPTION_KEY = "a".repeat(64);
process.env.BILLING_ADAPTER = "fake";
process.env.LOG_LEVEL = "silent";

import type { PrismaClient } from "@prisma/client";

/**
 * PGlite 不入项目依赖（仅在跑本脚本前临时安装），
 * 因此用非字面量说明符动态导入：既不在 tsconfig 里强依赖该包，也避免 @ts-ignore。
 */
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
CREATE TYPE "ScanJobStatus" AS ENUM ('RUNNING','SUCCESS','PARTIAL_SUCCESS','FAILED');
CREATE TYPE "ScanJobPublishStatus" AS ENUM ('PENDING','PUBLISHED','NOT_PUBLISHED');
CREATE TYPE "ScanTaskAttemptStatus" AS ENUM ('PENDING','RUNNING','READY_TO_PARSE','PARSING','SUCCESS','FAILED');

CREATE TABLE scan_job (
  id text PRIMARY KEY,
  shop_id text NOT NULL,
  status "ScanJobStatus" NOT NULL DEFAULT 'RUNNING',
  publish_status "ScanJobPublishStatus" NOT NULL DEFAULT 'PENDING',
  finished_at timestamptz(3)
);

CREATE TABLE scan_task (
  id text PRIMARY KEY,
  scan_job_id text NOT NULL REFERENCES scan_job(id)
);

CREATE TABLE scan_task_attempt (
  id text PRIMARY KEY,
  scan_task_id text NOT NULL REFERENCES scan_task(id),
  status "ScanTaskAttemptStatus" NOT NULL DEFAULT 'PENDING'
);

CREATE TABLE scan_result_target (
  id text PRIMARY KEY,
  shop_id text NOT NULL,
  scan_job_id text NOT NULL REFERENCES scan_job(id),
  alt_plane text NOT NULL DEFAULT 'PRODUCT',
  write_target_id text NOT NULL,
  locale text NOT NULL DEFAULT 'default',
  UNIQUE (shop_id, scan_job_id, alt_plane, write_target_id, locale)
);

CREATE TABLE scan_result_usage (
  id text PRIMARY KEY,
  shop_id text NOT NULL,
  scan_job_id text NOT NULL REFERENCES scan_job(id),
  alt_plane text NOT NULL DEFAULT 'PRODUCT',
  write_target_id text NOT NULL,
  locale text NOT NULL DEFAULT 'default',
  FOREIGN KEY (shop_id, scan_job_id, alt_plane, write_target_id, locale)
    REFERENCES scan_result_target (shop_id, scan_job_id, alt_plane, write_target_id, locale)
);

CREATE TABLE stg_product (
  id text PRIMARY KEY,
  scan_task_attempt_id text NOT NULL REFERENCES scan_task_attempt(id)
);
CREATE TABLE stg_media_image_product (
  id text PRIMARY KEY,
  scan_task_attempt_id text NOT NULL REFERENCES scan_task_attempt(id)
);
CREATE TABLE stg_media_image_file (
  id text PRIMARY KEY,
  scan_task_attempt_id text NOT NULL REFERENCES scan_task_attempt(id)
);
CREATE TABLE stg_collection (
  id text PRIMARY KEY,
  scan_task_attempt_id text NOT NULL REFERENCES scan_task_attempt(id)
);
CREATE TABLE stg_article (
  id text PRIMARY KEY,
  scan_task_attempt_id text NOT NULL REFERENCES scan_task_attempt(id)
);
`;

const STG_TABLES = [
  "stg_product",
  "stg_media_image_product",
  "stg_media_image_file",
  "stg_collection",
  "stg_article",
];

/** 夹具定义：jobId / shopId / status / publishStatus / 距今多少天完成（null = RUNNING） */
interface JobFixture {
  id: string;
  shopId: string;
  status: "RUNNING" | "SUCCESS" | "PARTIAL_SUCCESS" | "FAILED";
  publishStatus: "PENDING" | "PUBLISHED" | "NOT_PUBLISHED";
  finishedDaysAgo: number | null;
}

const SHOP_A = "shop-a";
const SHOP_B = "shop-b";
const SHOP_C = "shop-c";
/** 低频店：只有一个很早以前的 job —— 用来区分「交集」与「并集」两种兜底语义 */
const SHOP_D = "shop-d";

/**
 * shopA 有 7 个终态 job（另有 1 个 RUNNING），shopB 2 个，shopC 1 个未发布。
 * 每个 job 配 1 个 task + 1 个 attempt（SUCCESS），并挂 1 条 target / usage / 5 张 stg。
 */
const JOBS: JobFixture[] = [
  // shopA：终态按 finished_at 倒序排名 rn = 1..7
  { id: "A6", shopId: SHOP_A, status: "SUCCESS", publishStatus: "PUBLISHED", finishedDaysAgo: 1 },
  { id: "A5", shopId: SHOP_A, status: "SUCCESS", publishStatus: "PUBLISHED", finishedDaysAgo: 2 },
  { id: "A4", shopId: SHOP_A, status: "PARTIAL_SUCCESS", publishStatus: "PUBLISHED", finishedDaysAgo: 3 },
  { id: "A3", shopId: SHOP_A, status: "SUCCESS", publishStatus: "PENDING", finishedDaysAgo: 4 },
  { id: "A2", shopId: SHOP_A, status: "SUCCESS", publishStatus: "PUBLISHED", finishedDaysAgo: 6 },
  { id: "A1", shopId: SHOP_A, status: "FAILED", publishStatus: "PUBLISHED", finishedDaysAgo: 7 },
  { id: "A0", shopId: SHOP_A, status: "SUCCESS", publishStatus: "PUBLISHED", finishedDaysAgo: 40 },
  { id: "A9", shopId: SHOP_A, status: "RUNNING", publishStatus: "PUBLISHED", finishedDaysAgo: null },
  // shopB：配额独立，2 个终态
  { id: "B1", shopId: SHOP_B, status: "SUCCESS", publishStatus: "PUBLISHED", finishedDaysAgo: 9 },
  { id: "B2", shopId: SHOP_B, status: "SUCCESS", publishStatus: "PUBLISHED", finishedDaysAgo: 10 },
  // shopC：未发布
  { id: "C1", shopId: SHOP_C, status: "FAILED", publishStatus: "NOT_PUBLISHED", finishedDaysAgo: 50 },
  // shopD：低频店，唯一 job 已 60 天（rn=1 在配额内，但超时间兜底 → 并集下应删）
  { id: "D1", shopId: SHOP_D, status: "SUCCESS", publishStatus: "PUBLISHED", finishedDaysAgo: 60 },
];

/** 造一个最小 Prisma 兼容客户端，把 $queryRawUnsafe/$executeRawUnsafe 转给 PGlite */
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

  for (const job of JOBS) {
    await db.query(
      `INSERT INTO scan_job (id, shop_id, status, publish_status, finished_at)
       VALUES ($1, $2, $3, $4, CASE WHEN $5::int IS NULL THEN NULL ELSE NOW() - make_interval(days => $5::int) END)`,
      [job.id, job.shopId, job.status, job.publishStatus, job.finishedDaysAgo],
    );

    const taskId = `task-${job.id}`;
    const attemptId = `attempt-${job.id}`;
    await db.query(`INSERT INTO scan_task (id, scan_job_id) VALUES ($1, $2)`, [taskId, job.id]);
    await db.query(
      `INSERT INTO scan_task_attempt (id, scan_task_id, status) VALUES ($1, $2, 'SUCCESS')`,
      [attemptId, taskId],
    );

    const targetId = `target-${job.id}`;
    await db.query(
      `INSERT INTO scan_result_target (id, shop_id, scan_job_id, write_target_id)
       VALUES ($1, $2, $3, $4)`,
      [targetId, job.shopId, job.id, `wt-${job.id}`],
    );
    await db.query(
      `INSERT INTO scan_result_usage (id, shop_id, scan_job_id, write_target_id)
       VALUES ($1, $2, $3, $4)`,
      [`usage-${job.id}`, job.shopId, job.id, `wt-${job.id}`],
    );

    for (const table of STG_TABLES) {
      await db.query(`INSERT INTO ${table} (id, scan_task_attempt_id) VALUES ($1, $2)`, [
        `stg-${table}-${job.id}`,
        attemptId,
      ]);
    }
  }
}

async function count(db: PGliteLike, sql: string, params: unknown[] = []): Promise<number> {
  const result = await db.query<{ n: number }>(sql, params);
  return Number(result.rows[0]?.n ?? 0);
}

/** 某 job 是否还残留任何中间产物 */
async function jobSurvivors(db: PGliteLike, jobId: string): Promise<number> {
  let total = await count(db, `SELECT count(*)::int AS n FROM scan_result_target WHERE scan_job_id = $1`, [jobId]);
  total += await count(db, `SELECT count(*)::int AS n FROM scan_result_usage WHERE scan_job_id = $1`, [jobId]);
  for (const table of STG_TABLES) {
    total += await count(
      db,
      `SELECT count(*)::int AS n FROM ${table} WHERE scan_task_attempt_id = $1`,
      [`attempt-${jobId}`],
    );
  }
  return total;
}

async function main(): Promise<void> {
  const { cleanupStaging } = await import("../worker/jobs/cleanup/cleanupStaging.js");
  const { env } = await import("../server/config/env.js");

  const runScenario = async (
    title: string,
    keepJobs: number,
    retentionDays: number,
  ): Promise<{ db: PGliteLike; result: Awaited<ReturnType<typeof cleanupStaging>> }> => {
    console.log(`\n=== ${title} (keep=${keepJobs}, retention=${retentionDays}d) ===`);
    const db = new PGlite();
    await seed(db);
    env.SCAN_RESULT_KEEP_JOBS = keepJobs;
    env.SCAN_RESULT_RETENTION_DAYS = retentionDays;
    const result = await cleanupStaging(createClient(db));
    return { db, result };
  };

  // ── 场景 1：N=3、不设时窗 —— 只受「最近 3 次 + 已发布」约束 ──────────────
  {
    const { db, result } = await runScenario("场景 1：保留最近 3 次，不设时间窗", 3, 0);
    // shopA rn>3 的已发布 job = A2(6d)、A1(7d)、A0(40d)；A3 是 PENDING 必须保留
    check("deletable_jobs", result.deletable_jobs, 3);
    check("A0(40d,PUBLISHED,rn=7) 残留行", await jobSurvivors(db, "A0"), 0);
    check("A2(6d,PUBLISHED,rn=5) 残留行", await jobSurvivors(db, "A2"), 0);
    check("A1(7d,PUBLISHED,rn=6) 残留行", await jobSurvivors(db, "A1"), 0);
    check("A3(4d,PENDING,rn=4) 残留行（发布失败必须可重试）", await jobSurvivors(db, "A3"), 7);
    check("A4(rn=3, 配额内) 残留行", await jobSurvivors(db, "A4"), 7);
    check("A6(rn=1) 残留行", await jobSurvivors(db, "A6"), 7);
    check("A9(RUNNING) 残留行", await jobSurvivors(db, "A9"), 7);
    check("B2(shopB rn=2, 配额内) 残留行", await jobSurvivors(db, "B2"), 7);
    check("C1(NOT_PUBLISHED) 残留行", await jobSurvivors(db, "C1"), 7);
    check("D1(retention=0 关闭时窗, rn=1 配额内 → 保留) 残留行", await jobSurvivors(db, "D1"), 7);
    check(
      "scan_result_usage 总数",
      await count(db, `SELECT count(*)::int AS n FROM scan_result_usage`),
      JOBS.length - 3,
    );
    await db.close();
  }

  // ── 场景 2：N=3、30 天兜底（并集）—— 超 N 次 **或** 超 30 天都删 ─────────
  {
    const { db, result } = await runScenario("场景 2：保留最近 3 次 + 30 天兜底（并集）", 3, 30);
    // shopA：rn>3 的已发布 = A2(6d,rn=5)、A1(7d,rn=6)、A0(40d,rn=7) → 3
    // shopD：rn=1 但在配额内，靠「超 30 天」这一支删除 → 1
    check("deletable_jobs", result.deletable_jobs, 4);
    check("A0(40d, 双上界都满足) 残留行", await jobSurvivors(db, "A0"), 0);
    check("A1(7d, 仅超 N 次) 残留行", await jobSurvivors(db, "A1"), 0);
    check("A2(6d, 仅超 N 次) 残留行", await jobSurvivors(db, "A2"), 0);
    check("A4(3d, rn=3 配额内且未超时窗) 残留行", await jobSurvivors(db, "A4"), 7);
    check("D1(60d, rn=1 但在配额内 —— 并集独有分支) 残留行", await jobSurvivors(db, "D1"), 0);
    check("A3(PENDING) 残留行", await jobSurvivors(db, "A3"), 7);
    await db.close();
  }

  // ── 场景 3：N=1 —— 用户自测口径（清理数 = 该店已发布 job 数 - 1 及跨店同理） ──
  {
    const { db, result } = await runScenario("场景 3：保留最近 1 次（自测口径）", 1, 0);
    // shopA: rn>1 且 PUBLISHED = A5,A4,A2,A1,A0 = 5（A3 PENDING 排除）
    // shopB: rn>1 且 PUBLISHED = B2 = 1
    check("deletable_jobs", result.deletable_jobs, 6);
    check("A5(rn=2) 残留行", await jobSurvivors(db, "A5"), 0);
    check("A4(rn=3) 残留行", await jobSurvivors(db, "A4"), 0);
    check("A3(PENDING) 残留行", await jobSurvivors(db, "A3"), 7);
    check("A6(rn=1, 唯一保留) 残留行", await jobSurvivors(db, "A6"), 7);
    check("B1(rn=1, 唯一保留) 残留行", await jobSurvivors(db, "B1"), 7);
    check("B2(rn=2) 残留行", await jobSurvivors(db, "B2"), 0);
    check("C1(NOT_PUBLISHED) 残留行", await jobSurvivors(db, "C1"), 7);
    check("删除行数合计（每 job 7 行 × 6）", result.deleted_rows, 42);
    await db.close();
  }

  console.log("");
  if (failures.length > 0) {
    console.error(`❌ ${failures.length} 项断言失败：`);
    for (const line of failures) console.error(`   - ${line}`);
    process.exit(1);
  }
  console.log(
    "✅ 全部断言通过：配额按店铺独立、PENDING 不删、时间兜底为并集、retention=0 即关闭、stg_* 同步收敛、外键顺序正确。",
  );
}

await main();
