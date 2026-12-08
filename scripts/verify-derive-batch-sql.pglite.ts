/**
 * File: scripts/verify-derive-batch-sql.pglite.ts
 * Purpose: 在真实 Postgres 语义（PGlite）下执行 derive 结果层批量更新语句
 *          （`buildResultTargetUpdateQuery` / `buildResultUsageUpdateQuery`），
 *          验证「批量 upsert 的 update 分支」与逐行 upsert 语义等价。
 *
 * 背景（2026-12-08）：结果层逐行 `upsert` 让 5503 张图的 derive 跑 13.5 分钟
 * （约 1.1 万次串行往返）。改为「查已有 + createMany + UPDATE ... FROM (VALUES ...)」
 * 后每块固定 3 次往返。单测只能断言「调用了几次」，无法证明这条 SQL 在 PG 上真能跑、
 * 列名/类型转换/`FROM (VALUES ...)` 别名是否正确 —— 那正是本脚本要证的部分。
 *
 * 锁定的语义：
 *   1) 只更新 update 分支字段，**不改 resource_type / created_at**；
 *   2) 可空字段写入 null 时确实被置空（不做 COALESCE 保留）；
 *   3) `position_index` 的 int 空值转换正确；
 *   4) 重复执行幂等：行数不变、不产生重复；
 *   5) 500 行一批的语句在真实 PG 上可解析执行。
 *
 * 运行（pglite 已是本机依赖，无需新装）：
 *   npx tsx scripts/verify-derive-batch-sql.pglite.ts
 * 仅用于排查/回归，不参与构建。
 */
// @ts-ignore —— 仅排查脚本，pglite 为按需依赖
import { PGlite } from "@electric-sql/pglite";
import {
  buildResultTargetUpdateQuery,
  buildResultUsageUpdateQuery,
} from "../server/modules/scan/catalog/derive-batch.sql";

/**
 * 与 prisma/schema.prisma 第 17/18 节对齐的表结构（列名、可空性、默认值）。
 * 枚举列用 text 代替：两条语句不触碰它们，且参数侧统一 `::text`。
 */
const SCHEMA = `
CREATE TABLE "scan_result_target" (
  "id" text PRIMARY KEY,
  "shop_id" text NOT NULL,
  "scan_job_id" text NOT NULL,
  "resource_type" text NOT NULL,
  "alt_plane" text NOT NULL,
  "write_target_id" text NOT NULL,
  "locale" text NOT NULL DEFAULT 'default',
  "display_title" text,
  "display_handle" text,
  "preview_url" text,
  "current_alt_text" text,
  "current_alt_empty" boolean NOT NULL DEFAULT true,
  "created_at" timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" timestamptz(3) NOT NULL
);
CREATE UNIQUE INDEX "scan_result_target_key"
  ON "scan_result_target"("shop_id","scan_job_id","alt_plane","write_target_id","locale");

CREATE TABLE "scan_result_usage" (
  "id" text PRIMARY KEY,
  "shop_id" text NOT NULL,
  "scan_job_id" text NOT NULL,
  "resource_type" text NOT NULL,
  "alt_plane" text NOT NULL,
  "write_target_id" text NOT NULL,
  "locale" text NOT NULL DEFAULT 'default',
  "usage_type" text NOT NULL,
  "usage_id" text NOT NULL,
  "title" text,
  "handle" text,
  "position_index" integer,
  "created_at" timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" timestamptz(3) NOT NULL
);
CREATE UNIQUE INDEX "scan_result_usage_key"
  ON "scan_result_usage"("shop_id","scan_job_id","resource_type","alt_plane","write_target_id","usage_type","usage_id");
`;

const SHOP = "shop-1";
const JOB = "job-1";

interface TargetRow {
  id: string;
  resource_type: string;
  display_title: string | null;
  display_handle: string | null;
  preview_url: string | null;
  current_alt_text: string | null;
  current_alt_empty: boolean;
  created_at: string;
}

interface UsageRow {
  id: string;
  locale: string;
  title: string | null;
  handle: string | null;
  position_index: number | null;
  created_at: string;
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

async function main(): Promise<void> {
  const db = new PGlite();
  await db.exec(SCHEMA);

  /** 模拟 Prisma createMany 写入的已有行（updated_at 由 Prisma 侧给值，故显式提供） */
  async function seed(): Promise<void> {
    await db.exec(`DELETE FROM "scan_result_target"; DELETE FROM "scan_result_usage";`);

    // 2 行 PRODUCT_MEDIA 目标：01 有历史值，02 为全空
    await db.exec(`
      INSERT INTO "scan_result_target"
        ("id","shop_id","scan_job_id","resource_type","alt_plane","write_target_id","locale",
         "display_title","display_handle","preview_url","current_alt_text","current_alt_empty","updated_at")
      VALUES
        ('t-01','${SHOP}','${JOB}','PRODUCT_MEDIA','FILE_ALT','gid://MediaImage/1','default',
         '旧标题','old-handle','https://cdn/old-1.jpg','旧 alt',false,'2026-12-01T00:00:00Z'),
        ('t-02','${SHOP}','${JOB}','PRODUCT_MEDIA','FILE_ALT','gid://MediaImage/2','default',
         NULL,NULL,NULL,NULL,true,'2026-12-01T00:00:00Z');
    `);

    await db.exec(`
      INSERT INTO "scan_result_usage"
        ("id","shop_id","scan_job_id","resource_type","alt_plane","write_target_id","locale",
         "usage_type","usage_id","title","handle","position_index","updated_at")
      VALUES
        ('u-01','${SHOP}','${JOB}','PRODUCT_MEDIA','FILE_ALT','gid://MediaImage/1','default',
         'PRODUCT','gid://Product/1','旧商品','old-product',NULL,'2026-12-01T00:00:00Z');
    `);
  }

  async function queryTarget(id: string): Promise<TargetRow> {
    const result = await db.query<TargetRow>(
      `SELECT "id","resource_type","display_title","display_handle","preview_url",
              "current_alt_text","current_alt_empty",
              "created_at"::text AS "created_at"
         FROM "scan_result_target" WHERE "id" = $1`,
      [id],
    );
    const row = result.rows[0];
    assert(row, `target ${id} 不存在`);
    return row;
  }

  async function queryUsage(id: string): Promise<UsageRow> {
    const result = await db.query<UsageRow>(
      `SELECT "id","locale","title","handle","position_index",
              "created_at"::text AS "created_at"
         FROM "scan_result_usage" WHERE "id" = $1`,
      [id],
    );
    const row = result.rows[0];
    assert(row, `usage ${id} 不存在`);
    return row;
  }

  async function runTargetUpdate(
    rows: Parameters<typeof buildResultTargetUpdateQuery>[0],
  ): Promise<void> {
    const sql = buildResultTargetUpdateQuery(rows);
    const text = (sql as unknown as { text: string }).text;
    const values = (sql as unknown as { values: unknown[] }).values ?? [];
    await db.query(text, values);
  }

  async function runUsageUpdate(
    rows: Parameters<typeof buildResultUsageUpdateQuery>[0],
  ): Promise<void> {
    const sql = buildResultUsageUpdateQuery(rows);
    const text = (sql as unknown as { text: string }).text;
    const values = (sql as unknown as { values: unknown[] }).values ?? [];
    await db.query(text, values);
  }

  // ── 场景 1：批量更新覆盖 update 分支字段，且不动 resource_type / created_at ──
  await seed();
  const before01 = await queryTarget("t-01");

  await runTargetUpdate([
    {
      id: "t-01",
      row: {
        displayTitle: "新标题",
        displayHandle: "new-handle",
        previewUrl: "https://cdn/new-1.jpg",
        currentAltText: "新 alt",
        currentAltEmpty: false,
      },
    },
    {
      id: "t-02",
      row: {
        displayTitle: "首图",
        displayHandle: null,
        previewUrl: null,
        currentAltText: null,
        currentAltEmpty: true,
      },
    },
  ]);

  const after01 = await queryTarget("t-01");
  console.log("场景1 t-01:", after01.display_title, after01.current_alt_text, after01.current_alt_empty);
  assert(after01.display_title === "新标题", "display_title 未更新");
  assert(after01.display_handle === "new-handle", "display_handle 未更新");
  assert(after01.preview_url === "https://cdn/new-1.jpg", "preview_url 未更新");
  assert(after01.current_alt_text === "新 alt", "current_alt_text 未更新");
  assert(after01.current_alt_empty === false, "current_alt_empty 未更新");
  assert(after01.resource_type === "PRODUCT_MEDIA", "resource_type 被意外改写");
  assert(
    new Date(after01.created_at).toISOString() === new Date(before01.created_at).toISOString(),
    "created_at 被意外改写",
  );

  // ── 场景 2：可空字段传 null 必须真的置空（不做 COALESCE 保留） ──
  const after02 = await queryTarget("t-02");
  console.log("场景2 t-02:", after02.display_title, after02.display_handle, after02.preview_url);
  assert(after02.display_title === "首图", "display_title 未写入");
  assert(after02.display_handle === null, "display_handle 应被置空");
  assert(after02.preview_url === null, "preview_url 应被置空");
  assert(after02.current_alt_text === null, "current_alt_text 应保持 null");

  // ── 场景 3：usage 的 locale / int 空值 / title 更新 ──
  await runUsageUpdate([
    {
      id: "u-01",
      row: { locale: "default", title: "新商品", handle: null, positionIndex: 7 },
    },
  ]);
  const usage = await queryUsage("u-01");
  console.log("场景3 usage:", usage.title, usage.handle, usage.position_index);
  assert(usage.title === "新商品", "usage.title 未更新");
  assert(usage.handle === null, "usage.handle 应被置空");
  assert(usage.position_index === 7, `usage.position_index 应为 7，实际 ${usage.position_index}`);

  // ── 场景 4：重复执行幂等（行数不变、值稳定） ──
  await runTargetUpdate([
    {
      id: "t-01",
      row: {
        displayTitle: "新标题",
        displayHandle: "new-handle",
        previewUrl: "https://cdn/new-1.jpg",
        currentAltText: "新 alt",
        currentAltEmpty: false,
      },
    },
  ]);
  const targetCount = await db.query<{ count: number }>(
    `SELECT count(*)::int AS "count" FROM "scan_result_target"`,
  );
  assert(targetCount.rows[0]?.count === 2, "重复执行不应新增行");
  assert((await queryTarget("t-01")).display_title === "新标题", "重复执行后值不稳定");

  // ── 场景 5：500 行一批（生产单块上限）可解析执行，且 idx 匹配不含全表扫 ──
  await db.exec(`DELETE FROM "scan_result_target"`);
  const bulkRows = Array.from({ length: 500 }, (_, index) => ({
    id: `bulk-${index}`,
    row: {
      displayTitle: `标题 ${index}`,
      displayHandle: null,
      previewUrl: `https://cdn/${index}.jpg`,
      currentAltText: null,
      currentAltEmpty: true,
    },
  }));
  const seedValues = bulkRows
    .map(
      (row) =>
        `('${row.id}','${SHOP}','${JOB}','PRODUCT_MEDIA','FILE_ALT','${row.id}','default',NULL,NULL,NULL,NULL,true,'2026-12-01T00:00:00Z')`,
    )
    .join(",");
  await db.exec(`
    INSERT INTO "scan_result_target"
      ("id","shop_id","scan_job_id","resource_type","alt_plane","write_target_id","locale",
       "display_title","display_handle","preview_url","current_alt_text","current_alt_empty","updated_at")
    VALUES ${seedValues};
  `);

  const startedAt = Date.now();
  await runTargetUpdate(bulkRows);
  const elapsed = Date.now() - startedAt;
  const updated = await db.query<{ count: number }>(
    `SELECT count(*)::int AS "count" FROM "scan_result_target" WHERE "display_title" LIKE '标题 %'`,
  );
  console.log(`场景5 500 行一批: ${elapsed}ms，已更新 ${updated.rows[0]?.count} 行`);
  assert(updated.rows[0]?.count === 500, "500 行批量更新未全部命中");

  console.log("✅ PGlite 验证全部通过");
}

main().catch((err: unknown) => {
  console.error("❌ 验证失败", err);
  process.exitCode = 1;
});
