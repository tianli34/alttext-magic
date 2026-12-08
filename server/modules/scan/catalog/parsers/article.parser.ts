/**
 * File: server/modules/scan/catalog/parsers/article.parser.ts
 * Purpose: Article 资源类型的行处理器（row handler）。
 *
 * NDJSON 行结构:
 *   {"id":"gid://shopify/Article/<id>","title":"xxx","image":{"url":"...","altText":"..."} | null}
 *
 * 无图行为什么跳过：应用只处理图片，image 为 null 的文章没有预览图，既不能生成
 * 也无法写回；落库只会在候选列表里留下无缩略图的空条目。与 files/product-media
 * 解析器同口径，返回 undefined 由流式解析器计入 skippedLines。
 */
import type { RowContext } from "./ndjson-stream-parser";
import type { StgArticleRow } from "./staging.types";
import { isObject, isShopifyGid, parseShopifyImage } from "./staging.types";
import { createLogger } from "../../../../utils/logger";

const logger = createLogger({ module: "article-parser" });

/**
 * 创建 Article 行处理器。
 * 每行解析为一个 StgArticleRow，用于批量写入 stg_article 表。
 * 返回 undefined 表示跳过该行（无图片）。
 */
export function createArticleRowHandler() {
  return function handleArticleRow(
    obj: unknown,
    ctx: RowContext,
  ): StgArticleRow | undefined {
    const label = `Article line ${ctx.lineNo}`;

    if (!isObject(obj)) throw new Error(`${label}: must be an object`);

    // id 校验
    const id = obj.id;
    if (!isShopifyGid(id)) {
      throw new Error(`${label}.id must be a valid Shopify GID, got: ${String(id)}`);
    }

    // title 校验
    const title = obj.title;
    if (typeof title !== "string") {
      throw new Error(`${label}.title must be a string`);
    }

    // handle（可选，Shopify bulk 查询可能不返回此字段）
    const handle =
      typeof obj.handle === "string" ? obj.handle : "";

    // image 解析
    const image = parseShopifyImage(obj.image, label);
    if (!image) {
      logger.warn(
        { lineNo: ctx.lineNo, articleId: id },
        "article-parser.row-skipped-missing-image",
      );
      return undefined;
    }

    return {
      articleId: id,
      title,
      handle,
      imageAltText: image.altText,
      imageUrl: image.url,
    };
  };
}
