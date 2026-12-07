/**
 * File: scripts/verify-incremental-feedback-sql.pglite.ts
 * Purpose: 在真实 Postgres 语义（PGlite）下执行 `buildIncrementalSummaryQuery`
 *          生成的真实 SQL，验证 Dashboard 增量反馈卡的「最近更新」只认增量 topic。
 *
 * 背景（2026-12-07 排查）：全量扫描不触发增量扫描，但其 Bulk 查询完成时 Shopify 会推
 * `bulk_operations/finish`，该事件同样被置为 PROCESSED，导致反馈卡「最近更新」被顶成
 * 「刚刚」。修法是在 lastProcessedAt 的 FILTER 上补 topic 限制；本脚本用真实 PG 语义
 * 验证改法成立，并锁住三个场景：
 *   1) 只有 bulk_operations/finish → lastProcessedAt 必须为 null
 *   2) 出现增量 topic 的 PROCESSED → 取其 processed_at
 *   3) 增量 topic 的 SKIPPED / PROCESSING 不得刷新 lastProcessedAt（后者只进 syncingCount）
 *
 * 为什么不用单测：单测注入的是假 dataAccess，SQL 文本断言无法证明 PG 上真能跑。
 * 生产库只在 Railway 内网，本地无法直连；PGlite 提供无需外部服务的真实 PG 语义。
 *
 * 运行（pglite 不入项目依赖，按需临时安装）：
 *   npm i @electric-sql/pglite --no-save
 *   npx tsx scripts/verify-incremental-feedback-sql.pglite.ts
 * 仅用于排查，不参与构建。
 */
// @ts-ignore —— @electric-sql/pglite 不入项目依赖，仅排查时临时安装
import { PGlite } from "@electric-sql/pglite";
import { buildIncrementalSummaryQuery } from "../server/modules/scan/continuous/incremental-feedback.service";

const SCHEMA = `
CREATE TABLE webhook_events (
  id text PRIMARY KEY,
  shop_domain text NOT NULL,
  topic text NOT NULL,
  status text NOT NULL,
  resource_id text,
  result_summary jsonb,
  received_at timestamptz(3) NOT NULL,
  processed_at timestamptz(3)
);
`;

/** 时间基准：now = 2026-12-07T08:00Z，窗口 24h，事件都落在窗口内 */
const NOW = new Date("2026-12-07T08:00:00.000Z");
const SINCE = new Date(NOW.getTime() - 24 * 60 * 60 * 1000);
const PENDING_SINCE = new Date(NOW.getTime() - 10 * 60 * 1000);

interface SummaryRow {
  productSyncCount: number;
  collectionSyncCount: number;
  newImageCount: number;
  noChangeCount: number;
  failedCount: number;
  syncingCount: number;
  lastProcessedAt: Date | null;
}

async function main(): Promise<void> {
  const db = new PGlite();
  await db.exec(SCHEMA);

  async function reset(): Promise<void> {
    await db.exec("DELETE FROM webhook_events");
  }

  async function insert(sql: string): Promise<void> {
    await db.exec(sql);
  }

  async function summary(): Promise<SummaryRow> {
    const sql = buildIncrementalSummaryQuery("demo.myshopify.com", SINCE, PENDING_SINCE);
    const text = (sql as unknown as { text: string }).text;
    const values = (sql as unknown as { values: unknown[] }).values ?? [];
    const result = await db.query<SummaryRow>(text, values);
    const row = result.rows[0];
    if (!row) throw new Error("聚合查询未返回行");
    return row;
  }

  const iso = (value: Date | null): string | null =>
    value ? new Date(value).toISOString() : null;

  // ── 场景 1：只有全量扫描的 bulk_operations/finish ──
  await reset();
  await insert(`
    INSERT INTO webhook_events (id, shop_domain, topic, status, received_at, processed_at)
    VALUES ('e-bulk', 'demo.myshopify.com', 'bulk_operations/finish', 'PROCESSED',
            '2026-12-07T07:44:00Z', '2026-12-07T07:44:00Z');
  `);
  const bulkOnly = await summary();
  console.log("场景1 只有 bulk finish:", iso(bulkOnly.lastProcessedAt), "同步数", bulkOnly.productSyncCount);
  if (bulkOnly.lastProcessedAt !== null) {
    throw new Error(
      `全量扫描的 bulk finish 不应刷新「最近更新」，实际 ${iso(bulkOnly.lastProcessedAt)}`,
    );
  }
  if (bulkOnly.productSyncCount !== 0) {
    throw new Error(`bulk finish 不应计入商品同步数，实际 ${bulkOnly.productSyncCount}`);
  }

  // ── 场景 2：再叠加一条产品更新的 PROCESSED ──
  await insert(`
    INSERT INTO webhook_events (id, shop_domain, topic, status, resource_id, result_summary, received_at, processed_at)
    VALUES ('e-product', 'demo.myshopify.com', 'PRODUCTS_UPDATE', 'PROCESSED',
            'gid://shopify/Product/1', '{"added":2,"total":4}',
            '2026-12-07T07:30:00Z', '2026-12-07T07:31:00Z');
  `);
  const withProduct = await summary();
  console.log("场景2 叠加产品更新:", iso(withProduct.lastProcessedAt), "同步数", withProduct.productSyncCount);
  if (iso(withProduct.lastProcessedAt) !== "2026-12-07T07:31:00.000Z") {
    throw new Error(
      `应取增量事件的 processed_at，实际 ${iso(withProduct.lastProcessedAt)}`,
    );
  }
  if (withProduct.productSyncCount !== 1 || withProduct.newImageCount !== 2) {
    throw new Error(
      `商品同步数/新图数应为 1/2，实际 ${withProduct.productSyncCount}/${withProduct.newImageCount}`,
    );
  }

  // ── 场景 3：增量 topic 的 SKIPPED 与 PROCESSING 都不刷新「最近更新」 ──
  await insert(`
    INSERT INTO webhook_events (id, shop_domain, topic, status, resource_id, received_at, processed_at)
    VALUES
      ('e-skip', 'demo.myshopify.com', 'COLLECTIONS_UPDATE', 'SKIPPED_NO_IMAGE_CHANGE',
       'gid://shopify/Collection/9', '2026-12-07T07:50:00Z', '2026-12-07T07:51:00Z'),
      ('e-syncing', 'demo.myshopify.com', 'PRODUCTS_UPDATE', 'PROCESSING',
       'gid://shopify/Product/2', '2026-12-07T07:55:00Z', NULL);
  `);
  const mixed = await summary();
  console.log(
    "场景3 跳过/处理中:",
    iso(mixed.lastProcessedAt),
    "跳过数",
    mixed.noChangeCount,
    "同步中",
    mixed.syncingCount,
  );
  if (iso(mixed.lastProcessedAt) !== "2026-12-07T07:31:00.000Z") {
    throw new Error(
      `跳过态与处理中不应刷新「最近更新」，实际 ${iso(mixed.lastProcessedAt)}`,
    );
  }
  if (mixed.noChangeCount !== 1 || mixed.syncingCount !== 1) {
    throw new Error(
      `跳过数/同步中应为 1/1，实际 ${mixed.noChangeCount}/${mixed.syncingCount}`,
    );
  }

  console.log("✅ PGlite 验证全部通过");
}

main().catch((err: unknown) => {
  console.error("❌ 验证失败", err);
  process.exitCode = 1;
});
