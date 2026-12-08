/**
 * File: server/modules/scan/catalog/parsers/files.parser.ts
 * Purpose: Files（店铺文件库 MediaImage）资源类型的行处理器（row handler）。
 *
 * NDJSON 行结构（扁平，无 __parentId）:
 *   {"id":"gid://shopify/MediaImage/<id>","image":{"url":"...","altText":"..."}}
 *
 * 容错：Bulk 结果里确实存在 image 为 null 的 MediaImage 行（文件已入库但
 * 图片资源不可用/处理失败，与 Product-Media 解析器注释里记录的现象同类）。
 * 这类行没有 previewUrl，无法成为候选目标（生成前会被 MISSING_PREVIEW_URL
 * 拒绝），因此跳过该行并记 warn；不再让单行异常把整个 FILES 扫描收敛成
 * 不可重试的 PARSE_FATAL（表现为该资源 0% + 「图片获取失败」）。
 */
import type { RowContext } from "./ndjson-stream-parser";
import type { StgMediaImageFileRow } from "./staging.types";
import { isObject, isShopifyGid, parseShopifyImage } from "./staging.types";
import { createLogger } from "../../../../utils/logger";

const logger = createLogger({ module: "files-parser" });

/**
 * 创建 Files 行处理器。
 * 每行解析为一个 StgMediaImageFileRow，用于批量写入 stg_media_image_file 表。
 * 返回 undefined 表示跳过该行（流式解析器计入 skippedLines）。
 */
export function createFilesRowHandler() {
  return function handleFilesRow(
    obj: unknown,
    ctx: RowContext,
  ): StgMediaImageFileRow | undefined {
    const label = `File line ${ctx.lineNo}`;

    if (!isObject(obj)) throw new Error(`${label}: must be an object`);

    const id = obj.id;
    if (!isShopifyGid(id)) {
      throw new Error(`${label}.id must be a valid Shopify GID, got: ${String(id)}`);
    }

    // image 正常应存在；缺失说明该文件的图片不可用（无 url 即无预览图），跳过该行
    const image = parseShopifyImage(obj.image, label);
    if (!image) {
      logger.warn(
        { lineNo: ctx.lineNo, mediaImageId: id },
        "files-parser.row-skipped-missing-image",
      );
      return undefined;
    }

    return {
      mediaImageId: id,
      alt: image.altText,
      url: image.url,
    };
  };
}
