/**
 * File: tests/unit/scan/no-image-filter.test.ts
 * Purpose: 锁定「扫描过滤无图片项」口径。
 *
 * 背景：本应用的处理对象是图片。没有图片的项（MediaImage.image 为 null、
 * 集合/文章无封面图）既不能生成 alt 也无法写回，扫出来只会变成候选列表里
 * 没有缩略图的空条目，并污染「已扫图片数」的分母。
 *
 * 口径分两层，必须同时成立：
 * 1. 解析器源头不产出无图行（staging 里没有它们）；
 * 2. derive 兜底过滤（覆盖改动前已写入 staging 的旧行，例如运行中重试的旧 attempt）。
 */
import { describe, expect, it } from "vitest";

import { createArticleRowHandler } from "../../../server/modules/scan/catalog/parsers/article.parser";
import { createCollectionRowHandler } from "../../../server/modules/scan/catalog/parsers/collection.parser";
import { createProductMediaRowHandler } from "../../../server/modules/scan/catalog/parsers/product-media.parser";
import {
  deriveCollectionResults,
  deriveFileResults,
  deriveProductMediaResults,
} from "../../../server/modules/scan/catalog/derive.service";

function ctx(lineNo: number) {
  return { lineNo, raw: "" };
}

const PRODUCT_GID = "gid://shopify/Product/1";
const MEDIA_GID = "gid://shopify/MediaImage/2";

describe("product-media 解析器：无图行不落 staging", () => {
  const handler = createProductMediaRowHandler();

  it("image 为 null 的 MediaImage 行被跳过", () => {
    const result = handler.handleRow(
      { id: MEDIA_GID, image: null, __parentId: PRODUCT_GID },
      ctx(2),
    );

    expect(result).toBeUndefined();
  });

  it("image 字段整体缺失的 MediaImage 行被跳过", () => {
    const result = handler.handleRow(
      { id: MEDIA_GID, __parentId: PRODUCT_GID },
      ctx(3),
    );

    expect(result).toBeUndefined();
  });

  it("有图的 MediaImage 行正常产出", () => {
    const result = handler.handleRow(
      {
        id: MEDIA_GID,
        image: { url: "https://cdn.shopify.com/a.jpg", altText: "图" },
        position: 0,
        __parentId: PRODUCT_GID,
      },
      ctx(4),
    );

    expect(result).toEqual({
      kind: "media",
      data: {
        mediaImageId: MEDIA_GID,
        parentProductId: PRODUCT_GID,
        alt: "图",
        url: "https://cdn.shopify.com/a.jpg",
        positionIndex: 0,
      },
    });
  });
});

describe("collection / article 解析器：无图行不落 staging", () => {
  it("集合无封面图被跳过", () => {
    const handler = createCollectionRowHandler();
    const result = handler(
      { id: "gid://shopify/Collection/3", title: "集合", image: null },
      ctx(1),
    );

    expect(result).toBeUndefined();
  });

  it("集合有封面图正常产出", () => {
    const handler = createCollectionRowHandler();
    const result = handler(
      {
        id: "gid://shopify/Collection/3",
        title: "集合",
        image: { url: "https://cdn.shopify.com/c.jpg", altText: null },
      },
      ctx(2),
    );

    expect(result).toEqual({
      collectionId: "gid://shopify/Collection/3",
      title: "集合",
      handle: "",
      imageAltText: null,
      imageUrl: "https://cdn.shopify.com/c.jpg",
    });
  });

  it("文章无封面图被跳过", () => {
    const handler = createArticleRowHandler();
    const result = handler(
      { id: "gid://shopify/Article/4", title: "文章", image: null },
      ctx(3),
    );

    expect(result).toBeUndefined();
  });
});

describe("derive 兜底：历史 staging 里的无图行不产出 target", () => {
  it("PRODUCT_MEDIA 的 url 为空行被过滤（target 与 usage 都不产出）", () => {
    const result = deriveProductMediaResults({
      shopId: "shop-1",
      scanJobId: "job-1",
      products: [{ productId: PRODUCT_GID, title: "商品", handle: "p" }],
      mediaRows: [
        {
          mediaImageId: MEDIA_GID,
          parentProductId: PRODUCT_GID,
          alt: null,
          url: "",
          positionIndex: 0,
        },
      ],
      existingTargets: [],
    });

    expect(result.targets).toHaveLength(0);
    expect(result.usages).toHaveLength(0);
  });

  it("FILES 的 url 为空行被过滤", () => {
    const result = deriveFileResults({
      shopId: "shop-1",
      scanJobId: "job-1",
      rows: [{ mediaImageId: MEDIA_GID, alt: null, url: "" }],
      existingTargets: [],
    });

    expect(result.targets).toHaveLength(0);
  });

  it("集合无封面图不产出 target，有图的保留", () => {
    const result = deriveCollectionResults({
      shopId: "shop-1",
      scanJobId: "job-1",
      rows: [
        {
          collectionId: "gid://shopify/Collection/3",
          title: "无图集合",
          handle: "no-image",
          imageAltText: null,
          imageUrl: null,
        },
        {
          collectionId: "gid://shopify/Collection/5",
          title: "有图集合",
          handle: "with-image",
          imageAltText: null,
          imageUrl: "https://cdn.shopify.com/c.jpg",
        },
      ],
    });

    expect(result.targets).toHaveLength(1);
    expect(result.targets[0]?.writeTargetId).toBe("gid://shopify/Collection/5");
  });
});
