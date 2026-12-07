/**
 * File: tests/unit/scan/incremental-feedback.test.ts
 * Purpose: 增量扫描状态反馈的纯函数映射与聚合行为单测。
 *          覆盖：成果读取、状态优先级、标题解析、未启用短路、异常降级。
 */
import { describe, expect, it, vi } from "vitest";
import { WebhookEventStatus } from "@prisma/client";
import {
  buildIncrementalSummaryQuery,
  emptyIncrementalScanFeedback,
  getIncrementalScanFeedback,
  readAddedImageCount,
  resolveActivityOutcome,
  resolveIncrementalPhase,
  type IncrementalFeedbackDataAccess,
  type IncrementalRecentEventRow,
  type IncrementalSummaryRow,
} from "../../../server/modules/scan/continuous/incremental-feedback.service";

function summary(overrides: Partial<IncrementalSummaryRow> = {}): IncrementalSummaryRow {
  return {
    productSyncCount: 0,
    collectionSyncCount: 0,
    newImageCount: 0,
    noChangeCount: 0,
    failedCount: 0,
    syncingCount: 0,
    lastProcessedAt: null,
    ...overrides,
  };
}

function event(
  overrides: Partial<IncrementalRecentEventRow> = {},
): IncrementalRecentEventRow {
  return {
    id: "evt-1",
    topic: "PRODUCTS_UPDATE",
    resourceId: "gid://shopify/Product/1",
    status: WebhookEventStatus.PROCESSED,
    receivedAt: new Date("2026-12-04T06:32:00.000Z"),
    resultSummary: { added: 2, total: 5 },
    ...overrides,
  };
}

function fakeAccess(overrides: Partial<IncrementalFeedbackDataAccess> = {}): IncrementalFeedbackDataAccess {
  return {
    getSummary: vi.fn(async () => summary()),
    getRecentEvents: vi.fn(async () => []),
    getProductTitles: vi.fn(async () => new Map<string, string>()),
    getCollectionTitles: vi.fn(async () => new Map<string, string>()),
    ...overrides,
  };
}

describe("readAddedImageCount", () => {
  it("null 与非法结构按 0 处理", () => {
    expect(readAddedImageCount(null)).toBe(0);
    expect(readAddedImageCount({ added: "2" })).toBe(0);
    expect(readAddedImageCount([])).toBe(0);
  });

  it("负数归零，小数截断", () => {
    expect(readAddedImageCount({ added: -3 })).toBe(0);
    expect(readAddedImageCount({ added: 2.9 })).toBe(2);
  });

  it("正常读取 added", () => {
    expect(readAddedImageCount({ added: 8, total: 12 })).toBe(8);
  });
});

describe("resolveActivityOutcome", () => {
  it("排队中与处理中都归为 PROCESSING", () => {
    expect(resolveActivityOutcome(WebhookEventStatus.PENDING, 0)).toBe("PROCESSING");
    expect(resolveActivityOutcome(WebhookEventStatus.PROCESSING, 0)).toBe("PROCESSING");
  });

  it("失败与无变化各自独立", () => {
    expect(resolveActivityOutcome(WebhookEventStatus.FAILED, 0)).toBe("FAILED");
    expect(
      resolveActivityOutcome(WebhookEventStatus.SKIPPED_NO_IMAGE_CHANGE, 0),
    ).toBe("NO_CHANGE");
  });

  it("成功事件按新增数区分 ADDED / SYNCED", () => {
    expect(resolveActivityOutcome(WebhookEventStatus.PROCESSED, 2)).toBe("ADDED");
    expect(resolveActivityOutcome(WebhookEventStatus.PROCESSED, 0)).toBe("SYNCED");
  });
});

describe("resolveIncrementalPhase", () => {
  it("同步中优先级最高", () => {
    expect(
      resolveIncrementalPhase(summary({ syncingCount: 1, failedCount: 3, newImageCount: 5 })),
    ).toBe("SYNCING");
  });

  it("同步中之后优先展示部分失败", () => {
    expect(resolveIncrementalPhase(summary({ failedCount: 2, newImageCount: 5 }))).toBe(
      "PARTIAL_FAILED",
    );
  });

  it("仅有跳过记录也算已同步", () => {
    expect(resolveIncrementalPhase(summary({ noChangeCount: 4 }))).toBe("SYNCED");
  });

  it("没有任何活动为 IDLE", () => {
    expect(resolveIncrementalPhase(summary())).toBe("IDLE");
  });
});

describe("buildIncrementalSummaryQuery", () => {
  /**
   * 回归守卫：lastProcessedAt 必须与计数一样限定增量 topic。
   * 否则全量扫描的 BULK_OPERATIONS_FINISH、APP_SUBSCRIPTIONS_UPDATE、
   * PRODUCTS_DELETE 等通用事件都会把反馈卡的「最近更新」刷新成「刚刚」。
   * 真实 PG 语义验证见 scripts/verify-incremental-feedback-sql.pglite.ts。
   */
  it("lastProcessedAt 的 FILTER 只统计增量 topic", () => {
    const since = new Date("2026-12-07T00:00:00.000Z");
    const pendingSince = new Date("2026-12-07T06:00:00.000Z");
    const sql = buildIncrementalSummaryQuery("demo.myshopify.com", since, pendingSince);
    const text = (sql as unknown as { text: string }).text.replace(/\s+/g, " ");

    const filter = text.slice(text.indexOf("MAX(processed_at) FILTER"));
    expect(filter).toContain("status = 'PROCESSED'");
    expect(filter).toContain("topic IN ($7,$8,$9)");

    // 占位参数按出现顺序排列：$7~$9 正是增量 topic 三者
    expect((sql as unknown as { values: unknown[] }).values).toEqual([
      "PRODUCTS_CREATE",
      "PRODUCTS_UPDATE",
      "PRODUCTS_CREATE",
      "PRODUCTS_UPDATE",
      "COLLECTIONS_UPDATE",
      pendingSince,
      "PRODUCTS_CREATE",
      "PRODUCTS_UPDATE",
      "COLLECTIONS_UPDATE",
      "demo.myshopify.com",
      since,
    ]);
  });
});

describe("getIncrementalScanFeedback", () => {
  it("未启用时不发起任何查询", async () => {
    const access = fakeAccess();
    const result = await getIncrementalScanFeedback(
      { shopId: "shop-1", shopDomain: "demo.myshopify.com", enabled: false },
      access,
    );

    expect(result.enabled).toBe(false);
    expect(result.recent).toEqual([]);
    expect(access.getSummary).not.toHaveBeenCalled();
    expect(access.getRecentEvents).not.toHaveBeenCalled();
  });

  it("聚合结果包含状态、计数、标题与成果类型", async () => {
    const access = fakeAccess({
      getSummary: vi.fn(async () =>
        summary({
          productSyncCount: 12,
          collectionSyncCount: 3,
          newImageCount: 8,
          noChangeCount: 4,
          failedCount: 1,
          lastProcessedAt: new Date("2026-12-04T06:32:00.000Z"),
        }),
      ),
      getRecentEvents: vi.fn(async () => [
        event({ id: "p-1", resultSummary: { added: 2, total: 4 } }),
        event({
          id: "c-1",
          topic: "COLLECTIONS_UPDATE",
          resourceId: "gid://shopify/Collection/9",
          status: WebhookEventStatus.SKIPPED_NO_IMAGE_CHANGE,
          resultSummary: null,
          receivedAt: new Date("2026-12-04T06:30:00.000Z"),
        }),
        event({
          id: "f-1",
          status: WebhookEventStatus.FAILED,
          resultSummary: null,
        }),
      ]),
      getProductTitles: vi.fn(async () => new Map([["gid://shopify/Product/1", "亚麻连衣裙"]])),
      getCollectionTitles: vi.fn(async () => new Map([["gid://shopify/Collection/9", "新品上架"]])),
    });

    const result = await getIncrementalScanFeedback(
      {
        shopId: "shop-1",
        shopDomain: "demo.myshopify.com",
        enabled: true,
        now: new Date("2026-12-04T06:35:00.000Z"),
      },
      access,
    );

    expect(result.phase).toBe("PARTIAL_FAILED");
    expect(result.productSyncCount).toBe(12);
    expect(result.newImageCount).toBe(8);
    expect(result.lastProcessedAt).toBe("2026-12-04T06:32:00.000Z");
    expect(result.recent).toHaveLength(3);
    expect(result.recent[0]).toMatchObject({
      resourceType: "PRODUCT",
      title: "亚麻连衣裙",
      outcome: "ADDED",
      addedImages: 2,
      occurredAt: "2026-12-04T06:32:00.000Z",
    });
    expect(result.recent[1]).toMatchObject({
      resourceType: "COLLECTION",
      title: "新品上架",
      outcome: "NO_CHANGE",
      addedImages: 0,
    });
    expect(result.recent[2]).toMatchObject({ outcome: "FAILED", title: "亚麻连衣裙" });
  });

  it("查询异常时降级为空反馈，不抛出", async () => {
    const access = fakeAccess({
      getSummary: vi.fn(async () => {
        throw new Error("db down");
      }),
    });

    const result = await getIncrementalScanFeedback(
      { shopId: "shop-1", shopDomain: "demo.myshopify.com", enabled: true },
      access,
    );

    expect(result).toEqual(emptyIncrementalScanFeedback(true));
  });
});
