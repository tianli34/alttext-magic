/**
 * File: server/modules/scan/catalog/parsers/collection.parser.ts
 * Purpose: Collection 资源类型的行处理器（row handler）。
 *
 * NDJSON 行结构:
 *   {"id":"gid://shopify/Collection/<id>","title":"xxx","image":{"url":"...","altText":"..."} | null}
 *
 * 无图行为什么跳过：应用只处理图片，image 为 null 的集合没有预览图，既不能生成
 * 也无法写回；落库只会在候选列表里留下无缩略图的空条目。与 files/product-media
 * 解析器同口径，返回 undefined 由流式解析器计入 skippedLines。
 */
import type { RowContext } from "./ndjson-stream-parser";
import type { StgCollectionRow } from "./staging.types";
import { isObject, isShopifyGid, parseShopifyImage } from "./staging.types";
import { createLogger } from "../../../../utils/logger";

const logger = createLogger({ module: "collection-parser" });

/**
 * 创建 Collection 行处理器。
 * 每行解析为一个 StgCollectionRow，用于批量写入 stg_collection 表。
 * 返回 undefined 表示跳过该行（无图片）。
 */
export function createCollectionRowHandler() {
  return function handleCollectionRow(
    obj: unknown,
    ctx: RowContext,
  ): StgCollectionRow | undefined {
    const label = `Collection line ${ctx.lineNo}`;

    if (!isObject(obj)) throw new Error(`${label}: must be an object`);

    const id = obj.id;
    if (!isShopifyGid(id)) {
      throw new Error(`${label}.id must be a valid Shopify GID, got: ${String(id)}`);
    }

    const title = obj.title;
    if (typeof title !== "string") {
      throw new Error(`${label}.title must be a string`);
    }

    const handle =
      typeof obj.handle === "string" ? obj.handle : "";

    const image = parseShopifyImage(obj.image, label);
    if (!image) {
      logger.warn(
        { lineNo: ctx.lineNo, collectionId: id },
        "collection-parser.row-skipped-missing-image",
      );
      return undefined;
    }

    return {
      collectionId: id,
      title,
      handle,
      imageAltText: image.altText,
      imageUrl: image.url,
    };
  };
}
