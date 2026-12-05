/**
 * File: scripts/verify-candidate-list-sql.pglite.ts
 * Purpose: 在真实 Postgres 语义（PGlite = Postgres 编译到 WASM）下执行
 *          `buildCandidateListQuery` 生成的真实 SQL，验证候选列表的排序与分页：
 *            1) SQL 可执行、返回列名大小写与 Prisma 映射一致（sortAt）
 *            2) 排序按「最近活动时间」而非 id：分别 touch 投影 / 候选 / 装饰标记，首行随之变化
 *            3) 复合游标翻页不重叠；旧式纯 id 游标仍可执行
 *
 * 为什么需要它：单测只能断言 SQL 文本，无法证明该 SQL 在 PG 上真能跑、字段名真能映射；
 * 生产库只在 Railway 内网（postgres.railway.internal），本地无法直连；本机 Docker 未起时
 * 也无法连本地 PG。PGlite 提供无需外部服务的真实 PG 语义。
 *
 * 运行（pglite 不入项目依赖，按需临时装到任意目录后用 NODE_PATH 或就地安装）：
 *   npm i @electric-sql/pglite --no-save
 *   npx tsx scripts/verify-candidate-list-sql.pglite.ts
 * 仅用于排查，不参与构建。
 */
// @ts-ignore —— @electric-sql/pglite 不入项目依赖，仅排查时临时安装（npm i @electric-sql/pglite --no-save）
import { PGlite } from "@electric-sql/pglite";
import type { Prisma } from "@prisma/client";
import type { CandidateGroupType } from "@prisma/client";
import {
  buildCandidateListQuery,
  encodeCandidateListCursor,
  parseCandidateListCursor,
} from "../server/modules/candidate/candidate-list.server";

const SCHEMA = `
CREATE TYPE "CandidateGroupType" AS ENUM ('PRODUCT_MEDIA','FILES','COLLECTION','ARTICLE');
CREATE TYPE "CandidateGroupPrimaryUsageType" AS ENUM ('PRODUCT','SELF');
CREATE TYPE "AltCandidateStatus" AS ENUM ('INITIAL','GENERATING','GENERATED','WRITTEN','RESOLVED','NOT_FOUND','SKIPPED_ALREADY_FILLED');
CREATE TYPE "AltDraftContextMode" AS ENUM ('SHARED','SINGLE');

CREATE TABLE candidate_group_projection (
  id text PRIMARY KEY,
  shop_id text NOT NULL,
  group_type "CandidateGroupType" NOT NULL,
  alt_candidate_id text NOT NULL,
  alt_target_id text NOT NULL,
  primary_usage_type "CandidateGroupPrimaryUsageType" NOT NULL,
  primary_usage_id text NOT NULL,
  primary_title text,
  primary_handle text,
  primary_position_index integer,
  additional_usage_count integer NOT NULL DEFAULT 0,
  usage_count_present integer NOT NULL DEFAULT 0,
  impact_scope_summary jsonb NOT NULL DEFAULT '{}',
  updated_at timestamptz(3) NOT NULL
);
CREATE TABLE alt_candidate (
  id text PRIMARY KEY,
  shop_id text NOT NULL,
  alt_target_id text NOT NULL,
  status "AltCandidateStatus" NOT NULL DEFAULT 'INITIAL',
  updated_at timestamptz(3) NOT NULL
);
CREATE TABLE alt_target (
  id text PRIMARY KEY,
  shop_id text NOT NULL,
  preview_url text,
  current_alt_text text,
  current_alt_empty boolean NOT NULL DEFAULT true,
  updated_at timestamptz(3) NOT NULL
);
CREATE TABLE alt_draft (
  alt_candidate_id text NOT NULL,
  shop_id text NOT NULL,
  context_mode "AltDraftContextMode",
  generated_text text,
  edited_text text,
  final_text text,
  created_at timestamptz(3) NOT NULL,
  expires_at timestamptz(3) NOT NULL
);
CREATE TABLE decorative_mark (
  alt_target_id text NOT NULL,
  shop_id text NOT NULL,
  is_active boolean NOT NULL DEFAULT true,
  updated_at timestamptz(3) NOT NULL
);
`;

/** 三行候选：投影更新时间 p1 < p2 < p3（p3 本应排第一），id 顺序与时间顺序相反以免自证 */
const SEED = `
INSERT INTO alt_target (id, shop_id, preview_url, current_alt_empty, updated_at) VALUES
  ('t1','shop','u1', true, '2026-01-01T00:00:00Z'),
  ('t2','shop','u2', true, '2026-01-01T00:00:00Z'),
  ('t3','shop','u3', true, '2026-01-01T00:00:00Z');

INSERT INTO alt_candidate (id, shop_id, alt_target_id, status, updated_at) VALUES
  ('c1','shop','t1','INITIAL','2026-01-01T00:00:00Z'),
  ('c2','shop','t2','INITIAL','2026-01-01T00:00:00Z'),
  ('c3','shop','t3','INITIAL','2026-01-01T00:00:00Z');

INSERT INTO candidate_group_projection
  (id, shop_id, group_type, alt_candidate_id, alt_target_id, primary_usage_type,
   primary_usage_id, primary_title, primary_position_index, updated_at) VALUES
  ('p1','shop','PRODUCT_MEDIA','c1','t1','PRODUCT','u1','A',1,'2026-01-01T00:00:00Z'),
  ('p2','shop','PRODUCT_MEDIA','c2','t2','PRODUCT','u2','B',2,'2026-02-01T00:00:00Z'),
  ('p3','shop','PRODUCT_MEDIA','c3','t3','PRODUCT','u3','C',3,'2026-03-01T00:00:00Z');
`;

interface Row {
  id: string;
  sortAt: Date;
}

const groupTypes: readonly CandidateGroupType[] = ["PRODUCT_MEDIA"];

async function main(): Promise<void> {
  const db = new PGlite();
  await db.exec(SCHEMA);
  await db.exec(SEED);

  async function page(cursor?: string): Promise<Row[]> {
    const sql = buildCandidateListQuery("shop", groupTypes, { limit: 2, cursor });
    const text = (sql as unknown as { text: string }).text;
    const values = (sql as unknown as { values: unknown[] }).values ?? [];
    const result = await db.query<Row>(text, values);
    return result.rows;
  }

  const ids = (rows: readonly Row[]): string => rows.map((row) => row.id).join(",");

  // ── 1. 可执行 + 列名映射 ──
  const first = await page();
  console.log("返回列:", Object.keys(first[0]).join(","));
  if (first.length !== 3) throw new Error("limit=2 应取到 3 行（含探测行）");
  if (typeof first[0].sortAt?.getTime !== "function") {
    throw new Error("sortAt 必须是 Date：列名大小写与 Prisma 映射不一致");
  }
  if (ids(first.slice(0, 2)) !== "p3,p2") {
    throw new Error(`首屏应按投影活动时间倒序，实际 ${ids(first.slice(0, 2))}`);
  }

  // ── 2a. 候选被更新（生成/写回）→ 该行上浮 ──
  await db.exec(`UPDATE alt_candidate SET updated_at = '2026-05-01T00:00:00Z' WHERE id = 'c1'`);
  const afterCandidate = await page();
  if (!ids(afterCandidate.slice(0, 2)).startsWith("p1")) {
    throw new Error(`候选更新后应排首位，实际 ${ids(afterCandidate.slice(0, 2))}`);
  }

  // ── 2b. 装饰性标记变更（含取消标记）→ 该行上浮 ──
  await db.exec(
    `INSERT INTO decorative_mark (alt_target_id, shop_id, is_active, updated_at) VALUES ('t3','shop',false,'2026-06-01T00:00:00Z')`,
  );
  const afterMark = await page();
  if (!ids(afterMark.slice(0, 2)).startsWith("p3")) {
    throw new Error(`标记变更后应排首位，实际 ${ids(afterMark.slice(0, 2))}`);
  }

  // ── 3. 复合游标翻页不重叠 ──
  const page1 = afterMark.slice(0, 2);
  const lastRow = page1[page1.length - 1];
  const cursor = encodeCandidateListCursor(lastRow.sortAt, lastRow.id);
  if (parseCandidateListCursor(cursor).kind !== "activity") {
    throw new Error("游标应解析为复合游标");
  }
  const page2 = await page(cursor);
  if (page2.length === 0) throw new Error("第二页应非空");
  const overlap = page2.filter((row) => page1.some((prev) => prev.id === row.id));
  if (overlap.length > 0) {
    throw new Error(`翻页不应重叠，实际重叠 ${ids(overlap)}`);
  }

  // ── 4. 旧式纯 id 游标仍可执行（部署瞬间旧页面兜底） ──
  const legacy = await page("p3");
  console.log("旧式游标返回:", ids(legacy));

  console.log("✅ PGlite 验证全部通过");
  console.log("  首屏（按投影时间）:", ids(first.slice(0, 2)));
  console.log("  候选更新后:", ids(afterCandidate.slice(0, 2)));
  console.log("  标记变更后:", ids(afterMark.slice(0, 2)));
  console.log("  page2:", ids(page2));
}

main().catch((err: unknown) => {
  console.error("❌ 验证失败", err);
  process.exitCode = 1;
});
