/**
 * File: tests/candidates.service.test.ts
 * Purpose: 候选列表服务单测，覆盖 scope、状态过滤与游标分页。
 */
import assert from "node:assert/strict";
import {
  AltCandidateStatus,
  CandidateGroupPrimaryUsageType,
  CandidateGroupType,
} from "@prisma/client";
import {
  buildCandidateListQuery,
  encodeCandidateListCursor,
  listCandidates,
  type CandidateListDataAccess,
  type CandidateListRow,
} from "../server/modules/candidate/candidate-list.server";
import type { ScanScopeFlags } from "../server/modules/shop/shop.types";

const allScopes: ScanScopeFlags = {
  PRODUCT_MEDIA: true,
  FILES: true,
  COLLECTION_IMAGE: true,
  ARTICLE_IMAGE: true,
};

const productOnlyPublishedScopes: ScanScopeFlags = {
  PRODUCT_MEDIA: true,
  FILES: false,
  COLLECTION_IMAGE: false,
  ARTICLE_IMAGE: false,
};

function createRow(
  overrides: Partial<CandidateListRow> = {},
): CandidateListRow {
  return {
    id: "cgp-001",
    altCandidateId: "candidate-001",
    thumbnailUrl: "https://cdn.example.com/image.jpg",
    groupType: CandidateGroupType.PRODUCT_MEDIA,
    primaryUsageType: CandidateGroupPrimaryUsageType.PRODUCT,
    primaryUsageId: "gid://shopify/Product/1",
    primaryTitle: "测试商品",
    primaryHandle: "test-product",
    primaryPositionIndex: 1,
    additionalUsageCount: 0,
    usageCountPresent: 1,
    impactScopeSummary: {},
    contextMode: null,
    candidateStatus: AltCandidateStatus.INITIAL,
    currentAltEmpty: true,
    decorativeActive: false,
    currentAlt: null,
    draftAlt: null,
    draftCreatedAt: null,
    sortAt: new Date("2026-01-01T00:00:00.000Z"),
    ...overrides,
  };
}

function createDataAccess(
  rows: CandidateListRow[],
  capture: {
    groups?: readonly CandidateGroupType[];
    cursor?: string;
    status?: string;
    limit?: number;
    called?: boolean;
  },
): CandidateListDataAccess {
  return {
    async getShop() {
      return {
        scanScopeFlags: allScopes,
        lastPublishedScopeFlags: productOnlyPublishedScopes,
      };
    },
    async getRows(_shopId, groups, query) {
      capture.called = true;
      capture.groups = groups;
      capture.cursor = query.cursor;
      capture.status = query.status;
      capture.limit = query.limit;
      return rows;
    },
  };
}

async function run(): Promise<void> {
  {
    const capture: { groups?: readonly CandidateGroupType[] } = {};
    const data = await listCandidates(
      "shop-1",
      { group: CandidateGroupType.PRODUCT_MEDIA },
      createDataAccess([createRow()], capture),
    );

    assert.deepEqual(
      capture.groups,
      [CandidateGroupType.PRODUCT_MEDIA],
      "group=PRODUCT_MEDIA 只应查询产品媒体分组",
    );
    assert.equal(data.items.length, 1, "应返回产品媒体候选");
    assert.equal(data.items[0].groupType, CandidateGroupType.PRODUCT_MEDIA);
  }

  {
    const capture: { called?: boolean } = {};
    const dataAccess: CandidateListDataAccess = {
      async getShop() {
        return {
          scanScopeFlags: allScopes,
          lastPublishedScopeFlags: productOnlyPublishedScopes,
        };
      },
      async getRows() {
        capture.called = true;
        return [createRow({ groupType: CandidateGroupType.FILES })];
      },
    };

    const data = await listCandidates(
      "shop-1",
      { group: CandidateGroupType.FILES },
      dataAccess,
    );

    assert.equal(capture.called, undefined, "out-of-scope group 不应执行主查询");
    assert.deepEqual(data, { items: [], nextCursor: null });
  }

  {
    const capture: { status?: string } = {};
    const data = await listCandidates(
      "shop-1",
      { status: "PENDING" },
      createDataAccess(
        [
          createRow({
            id: "cgp-002",
            currentAltEmpty: true,
            decorativeActive: false,
          }),
        ],
        capture,
      ),
    );

    assert.equal(capture.status, "PENDING", "PENDING 过滤条件应传入查询层");
    assert.equal(data.items[0].status, "INITIAL");
    assert.equal(data.items[0].currentAlt, null);
  }

  {
    const capture: { cursor?: string; limit?: number } = {};
    const data = await listCandidates(
      "shop-1",
      { cursor: "cgp-010", limit: 2 },
      createDataAccess(
        [
          createRow({ id: "cgp-011", altCandidateId: "candidate-011" }),
          createRow({ id: "cgp-012", altCandidateId: "candidate-012" }),
          createRow({ id: "cgp-013", altCandidateId: "candidate-013" }),
        ],
        capture,
      ),
    );

    assert.equal(capture.cursor, "cgp-010", "游标应传入查询层");
    assert.equal(capture.limit, 2, "limit 应传入查询层");
    assert.deepEqual(
      data.items.map((item) => item.id),
      ["cgp-011", "cgp-012"],
      "分页应截取 limit 条，避免重复暴露探测行",
    );
    assert.equal(
      data.nextCursor,
      encodeCandidateListCursor(new Date("2026-01-01T00:00:00.000Z"), "cgp-012"),
      "有下一页时 nextCursor 应带排序键 sortAt 与本页最后 id",
    );
  }

  {
    const capture: { status?: string; groups?: readonly CandidateGroupType[] } = {};
    const data = await listCandidates(
      "shop-1",
      {
        group: CandidateGroupType.PRODUCT_MEDIA,
        status: "HAS_ALT",
        limit: 50,
      },
      createDataAccess(
        [
          createRow({
            id: "cgp-020",
            currentAltEmpty: false,
            currentAlt: "Existing alt",
            candidateStatus: AltCandidateStatus.RESOLVED,
          }),
        ],
        capture,
      ),
    );

    assert.deepEqual(
      capture.groups,
      [CandidateGroupType.PRODUCT_MEDIA],
      "组合过滤应保留 group 条件",
    );
    assert.equal(capture.status, "HAS_ALT", "组合过滤应保留 status 条件");
    assert.equal(data.items[0].status, "HAS_ALT");
    assert.equal(data.items[0].currentAlt, "Existing alt");
    assert.equal(data.nextCursor, null);
  }

  {
    // 排序回归：列表按「最近活动」（投影/候选/装饰标记 updated_at 的最大值）倒序，
    // 被更新的条目才会浮到顶部；游标必须带同一排序键，否则同刻条目翻页重复或漏。
    const firstPage = buildCandidateListQuery(
      "shop-1",
      [CandidateGroupType.PRODUCT_MEDIA],
      { limit: 20 },
    ) as unknown as { text: string };
    assert.match(
      firstPage.text,
      /GREATEST\(/,
      "排序键应由 GREATEST 聚合投影/候选/装饰标记的 updated_at",
    );
    assert.match(
      firstPage.text,
      /ORDER BY "sortAt" DESC, "id" DESC/,
      "应按最近活动时间倒序、id 兜底",
    );

    const activityCursor = encodeCandidateListCursor(
      new Date("2026-05-01T00:00:00.000Z"),
      "cgp-010",
    );
    const nextPage = buildCandidateListQuery(
      "shop-1",
      [CandidateGroupType.PRODUCT_MEDIA],
      { limit: 20, cursor: activityCursor },
    ) as unknown as { text: string };
    assert.match(
      nextPage.text,
      /\("sortAt", "id"\) < \(\$/,
      "复合游标必须与 ORDER BY 同向（行比较递减）",
    );

    // 部署瞬间仍在跑的旧页面可能带着纯 id 游标，需退回单键比较而不是直接报错。
    const legacyPage = buildCandidateListQuery(
      "shop-1",
      [CandidateGroupType.PRODUCT_MEDIA],
      { limit: 20, cursor: "cgp-010" },
    ) as unknown as { text: string };
    assert.match(
      legacyPage.text,
      /WHERE "id" < \$/,
      "旧式纯 id 游标应退化为单键游标",
    );
  }

  {
    // 口径回归：Pending = 「alt 为空且未标记装饰性」，与 dashboard 的 unprocessed 桶一致。
    // 若再加 candidate 状态白名单，GENERATED / 写回失败 / WRITTEN / NOT_FOUND 等行
    // 会同时从列表和 tab 计数里消失，导致 All ≠ Has Alt + Decorative + Pending。
    const pendingSql = buildCandidateListQuery(
      "shop-1",
      [CandidateGroupType.PRODUCT_MEDIA],
      { limit: 20, status: "PENDING" },
    ) as unknown as { text: string };

    assert.match(
      pendingSql.text,
      /alt_target\.current_alt_empty = true/,
      "Pending 应保留「alt 为空」条件",
    );
    assert.doesNotMatch(
      pendingSql.text,
      /alt_candidate\.status = ANY/,
      "Pending 不应按 candidate 状态白名单过滤",
    );
  }

  console.log("✅ candidates.service 单测全部通过");
}

run().catch((err: unknown) => {
  console.error("❌ candidates.service 单测失败", err);
  process.exit(1);
});
