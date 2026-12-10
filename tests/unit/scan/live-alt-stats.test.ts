/**
 * File: tests/unit/scan/live-alt-stats.test.ts
 * Purpose: 解析阶段实时缺 Alt 统计的口径测试（纯函数 classifyLiveAltBatch）。
 *
 * 覆盖要点:
 * - 目标键必须是 `${altPlane}:${writeTargetId}`，与 alt_target 唯一键口径一致；
 * - 三类互斥且互补：有 Alt / 装饰性 / 缺 Alt，合计即已扫图片数；
 * - 装饰性图片 alt 为空也不算缺口，且「装饰性优先于有 alt」与 dashboard SQL 一致；
 * - alt 空值判定与 derive 一致：null / "" 为空，纯空格算非空；
 * - 文章行无图片（imageUrl 为空）不产生目标；
 * - PRODUCT_MEDIA 批里的商品行不是图片，必须忽略。
 *
 * 说明: 本文件只测纯函数，不触达 Redis / Prisma。
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("../../../server/db/prisma.server", () => ({
  default: { altTarget: { findMany: vi.fn() } },
}));

vi.mock("../../../server/utils/logger", () => {
  const noop = () => undefined;
  return {
    logger: { debug: noop, info: noop, warn: noop, error: noop },
    createLogger: () => ({ debug: noop, info: noop, warn: noop, error: noop }),
  };
});

vi.mock("../../../server/sse/progress-publisher", () => ({
  addScanLiveAltBatch: vi.fn(),
  getScanProgress: vi.fn(),
}));

import {
  classifyLiveAltBatch,
  toLiveTargetKey,
} from "../../../server/modules/scan/catalog/live-alt-stats.service";

const NO_DECORATIVE: ReadonlySet<string> = new Set();

describe("toLiveTargetKey", () => {
  it("按 altPlane:writeTargetId 拼装，与目标唯一键一致", () => {
    expect(toLiveTargetKey("FILE_ALT", "gid://shopify/MediaImage/1")).toBe(
      "FILE_ALT:gid://shopify/MediaImage/1",
    );
    expect(toLiveTargetKey("COLLECTION_IMAGE_ALT", "gid://shopify/Collection/2")).toBe(
      "COLLECTION_IMAGE_ALT:gid://shopify/Collection/2",
    );
  });
});

describe("classifyLiveAltBatch", () => {
  it("PRODUCT_MEDIA 只看媒体行，缺 alt 与有 alt 分组且带 FILE_ALT 前缀", () => {
    const result = classifyLiveAltBatch(
      {
        resourceType: "PRODUCT_MEDIA",
        rows: [
          { kind: "product", data: { productId: "p1", title: "t", handle: "h" } },
          {
            kind: "media",
            data: {
              mediaImageId: "m1",
              parentProductId: "p1",
              alt: null,
              url: "u1",
              positionIndex: 1,
            },
          },
          {
            kind: "media",
            data: {
              mediaImageId: "m2",
              parentProductId: "p1",
              alt: "   ",
              url: "u2",
              positionIndex: 2,
            },
          },
        ],
      },
      NO_DECORATIVE,
    );

    expect(result.missingAltTargetIds).toEqual(["FILE_ALT:m1"]);
    // 纯空格按 derive 的判定算「非空」
    expect(result.hasAltTargetIds).toEqual(["FILE_ALT:m2"]);
    expect(result.decorativeTargetIds).toEqual([]);
  });

  it("FILES 与 PRODUCT_MEDIA 共用 FILE_ALT 平面（跨资源可去重）", () => {
    const result = classifyLiveAltBatch(
      {
        resourceType: "FILES",
        rows: [{ mediaImageId: "m1", alt: "", url: "u1" }],
      },
      NO_DECORATIVE,
    );

    expect(result.missingAltTargetIds).toEqual(["FILE_ALT:m1"]);
    expect(result.hasAltTargetIds).toEqual([]);
    expect(result.decorativeTargetIds).toEqual([]);
  });

  it("装饰性图片进入装饰性组（alt 为空也不算缺口，且随扫描计入三段）", () => {
    const decorative = new Set(["COLLECTION_IMAGE_ALT:c1"]);
    const result = classifyLiveAltBatch(
      {
        resourceType: "COLLECTION_IMAGE",
        rows: [
          {
            collectionId: "c1",
            title: "t",
            handle: "h",
            imageAltText: null,
            imageUrl: "u1",
          },
          {
            collectionId: "c2",
            title: "t",
            handle: "h",
            imageAltText: null,
            imageUrl: "u2",
          },
        ],
      },
      decorative,
    );

    expect(result.missingAltTargetIds).toEqual(["COLLECTION_IMAGE_ALT:c2"]);
    expect(result.decorativeTargetIds).toEqual(["COLLECTION_IMAGE_ALT:c1"]);
    expect(result.hasAltTargetIds).toEqual([]);
  });

  it("装饰性优先于非空 alt，与 dashboard SQL 的 decorative 口径一致", () => {
    const decorative = new Set(["FILE_ALT:m9"]);
    const result = classifyLiveAltBatch(
      {
        resourceType: "FILES",
        rows: [{ mediaImageId: "m9", alt: "已经有 alt", url: "u9" }],
      },
      decorative,
    );

    expect(result.decorativeTargetIds).toEqual(["FILE_ALT:m9"]);
    expect(result.hasAltTargetIds).toEqual([]);
    expect(result.missingAltTargetIds).toEqual([]);
  });

  it("ARTICLE_IMAGE 跳过没有图片的文章行", () => {
    const result = classifyLiveAltBatch(
      {
        resourceType: "ARTICLE_IMAGE",
        rows: [
          {
            articleId: "a1",
            title: "t",
            handle: "h",
            imageAltText: null,
            imageUrl: null,
          },
          {
            articleId: "a2",
            title: "t",
            handle: "h",
            imageAltText: "已有 alt",
            imageUrl: "u2",
          },
        ],
      },
      NO_DECORATIVE,
    );

    expect(result.missingAltTargetIds).toEqual([]);
    expect(result.hasAltTargetIds).toEqual(["ARTICLE_IMAGE_ALT:a2"]);
    expect(result.decorativeTargetIds).toEqual([]);
  });

  it("COLLECTION_IMAGE 跳过没有图片的集合（发布时 presentStatus=NOT_FOUND，不计入分组）", () => {
    const result = classifyLiveAltBatch(
      {
        resourceType: "COLLECTION_IMAGE",
        rows: [
          {
            collectionId: "c3",
            title: "t",
            handle: "h",
            imageAltText: null,
            imageUrl: null,
          },
        ],
      },
      NO_DECORATIVE,
    );

    expect(result.missingAltTargetIds).toEqual([]);
    expect(result.hasAltTargetIds).toEqual([]);
    expect(result.decorativeTargetIds).toEqual([]);
  });
});
