/**
 * File: scripts/verify-candidate-list-sql.ts
 * Purpose: 候选列表排序/分页的可执行验证脚本（只读，默认）。
 *
 * 背景：单测只断言 SQL 文本（GREATEST / 行比较 / 游标编码），无法证明该 SQL 在
 * Postgres 上真的可执行、翻页真的不重叠。本脚本用真实连接跑 buildCandidateListQuery：
 *   1) 执行首屏查询，打印首行 id 与 sortAt；
 *   2) 用返回的 nextCursor 取第二页，断言两页 id 不重叠（复合游标正确性）；
 *   3) 断言首行 sortAt 是全表最大活动时间（排序键真的生效，而不是被忽略）。
 *
 * 用法：
 *   npx tsx scripts/verify-candidate-list-sql.ts            # 只读，任何库都可跑
 *   npx tsx scripts/verify-candidate-list-sql.ts --mutate   # 仅本机库：touch 一行验证「更新上浮」
 *
 * 约定：--mutate 会写库，仅允许 DATABASE_URL 指向 localhost/127.0.0.1，避免误改生产数据。
 */

import { CandidateGroupType, Prisma } from "@prisma/client";
import {
  buildCandidateListQuery,
  encodeCandidateListCursor,
  parseCandidateListCursor,
} from "../server/modules/candidate/candidate-list.server";
import prisma from "../server/db/prisma.server";

const PAGE_SIZE = 3;

interface RawRow {
  id: string;
  sortAt: Date;
}

function assertLocalDatabase(): void {
  const url = process.env.DATABASE_URL ?? "";
  if (!/localhost|127\.0\.0\.1/.test(url)) {
    throw new Error("--mutate 只允许在本机库执行，当前 DATABASE_URL 不是 localhost");
  }
  console.log("ℹ️  --mutate 目标为本机库（本机 docker postgres）");
}

async function fetchPage(
  shopId: string,
  groupTypes: readonly CandidateGroupType[],
  cursor?: string,
): Promise<RawRow[]> {
  return prisma.$queryRaw<RawRow[]>(
    buildCandidateListQuery(shopId, groupTypes, {
      limit: PAGE_SIZE,
      cursor,
      status: undefined,
    }),
  );
}

async function main(): Promise<void> {
  const mutate = process.argv.includes("--mutate");
  if (mutate) {
    assertLocalDatabase();
  }

  const shop = await prisma.shop.findFirst({ select: { id: true, shopDomain: true } });
  if (!shop) {
    throw new Error("库中没有 shop，无法验证（本机库需先跑一次扫描/seed）");
  }

  const groups = Object.values(CandidateGroupType);
  // SQL 按 limit + 1 取，多出的一行只用于判断「还有下一页」，与 normalizeRows 口径一致。
  const raw1 = await fetchPage(shop.id, groups);
  const page1 = raw1.slice(0, PAGE_SIZE);
  const hasMore = raw1.length > PAGE_SIZE;

  if (page1.length === 0) {
    throw new Error(`shop ${shop.shopDomain} 没有候选投影，无法验证排序/分页`);
  }

  const first = page1[0];
  console.log(`✅ SQL 可执行：首屏 ${page1.length} 行，首行 id=${first.id} sortAt=${first.sortAt.toISOString()}`);

  // ── 断言 1：首行 sortAt 即全库最大活动时间（排序键生效，而非被忽略） ──
  const [{ max_sort_at: maxSortAt }] = await prisma.$queryRaw<Array<{ max_sort_at: Date }>>(
    Prisma.sql`
      SELECT MAX(GREATEST(p.updated_at, c.updated_at, m.updated_at)) AS max_sort_at
      FROM candidate_group_projection AS p
      LEFT JOIN alt_candidate AS c ON c.id = p.alt_candidate_id AND c.shop_id = p.shop_id
      LEFT JOIN decorative_mark AS m ON m.alt_target_id = p.alt_target_id AND m.shop_id = p.shop_id
      WHERE p.shop_id = ${shop.id}
    `,
  );

  if (Math.abs(first.sortAt.getTime() - maxSortAt.getTime()) > 1) {
    throw new Error(
      `首行 sortAt=${first.sortAt.toISOString()} 不等于全库最大活动时间 ${maxSortAt.toISOString()}，` +
        "排序键未生效或过滤条件与预期不一致",
    );
  }
  console.log("✅ 排序键生效：首行即最近活动时间");

  // ── 断言 2：翻页不重叠（复合游标与 ORDER BY 同向） ──
  const lastOfPage1 = page1[page1.length - 1];
  const page1Ids = new Set(page1.map((row) => row.id));

  if (hasMore) {
    const cursor = encodeCandidateListCursor(lastOfPage1.sortAt, lastOfPage1.id);
    const page2 = await fetchPage(shop.id, groups, cursor).then((rows) =>
      rows.slice(0, PAGE_SIZE),
    );
    const overlap = page2.filter((row) => page1Ids.has(row.id));
    if (overlap.length > 0) {
      throw new Error(`翻页重叠：${overlap.map((row) => row.id).join(", ")}`);
    }
    console.log(
      `✅ 翻页不重叠：page2 ${page2.length} 行，游标类型 ${parseCandidateListCursor(cursor).kind}`,
    );
  } else {
    console.log("ℹ️  候选不足一页，跳过翻页重叠检查");
  }

  // ── 断言 3（可选，仅本机库）：touch 一行后它必须浮到列表首位 ──
  if (mutate) {
    const targetId = page1[page1.length - 1].id;
    await prisma.$executeRaw`
      UPDATE candidate_group_projection SET updated_at = NOW() WHERE id = ${targetId}
    `;
    const afterRaw = await fetchPage(shop.id, groups);
    const after = afterRaw.slice(0, PAGE_SIZE);
    if (after[0]?.id !== targetId) {
      throw new Error(`更新后 ${targetId} 未浮到首位，实际首位为 ${after[0]?.id ?? "空"}`);
    }
    console.log(`✅ 更新上浮：touch ${targetId} 后它成为列表首位`);
  }

  console.log(`ℹ️  hasMore=${hasMore}`);
}

main()
  .catch((err: unknown) => {
    console.error("❌ 验证失败", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
