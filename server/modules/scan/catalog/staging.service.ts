/**
 * File: server/modules/scan/catalog/staging.service.ts
 * Purpose: 通用批量 flush 组件 — 将流式解析器产出的 staging 行批量写入数据库。
 *
 * 职责:
 * - 接收 parser 产出的 staging 行（带 shopId + scanTaskAttemptId）
 * - 按 staging 表类型分发写入
 * - 使用 Prisma createMany 批量插入
 * - 跳过唯一约束冲突（ON CONFLICT DO NOTHING 策略）
 */
import prisma from "../../../db/prisma.server";
import { createLogger } from "../../../utils/logger";
import type {
  StgArticleRow,
  StgCollectionRow,
  StgMediaImageFileRow,
  StgProductRow,
  StgMediaImageProductRow,
  ProductMediaFlushItem,
} from "./parsers/staging.types";

const logger = createLogger({ module: "staging-service" });

/* ------------------------------------------------------------------ */
/*  Article staging flush                                               */
/* ------------------------------------------------------------------ */

/**
 * 批量写入 stg_article 表。
 */
export async function flushArticleStaging(
  shopId: string,
  scanTaskAttemptId: string,
  rows: StgArticleRow[],
): Promise<number> {
  if (rows.length === 0) return 0;

  const result = await prisma.stgArticle.createMany({
    data: rows.map((row) => ({
      shopId,
      scanTaskAttemptId,
      articleId: row.articleId,
      title: row.title,
      handle: row.handle,
      imageAltText: row.imageAltText,
      imageUrl: row.imageUrl,
    })),
    skipDuplicates: true,
  });

  logger.debug(
    { shopId, scanTaskAttemptId, count: result.count, inputCount: rows.length },
    "staging.article.flushed",
  );

  return result.count;
}

/* ------------------------------------------------------------------ */
/*  Collection staging flush                                            */
/* ------------------------------------------------------------------ */

/**
 * 批量写入 stg_collection 表。
 */
export async function flushCollectionStaging(
  shopId: string,
  scanTaskAttemptId: string,
  rows: StgCollectionRow[],
): Promise<number> {
  if (rows.length === 0) return 0;

  const result = await prisma.stgCollection.createMany({
    data: rows.map((row) => ({
      shopId,
      scanTaskAttemptId,
      collectionId: row.collectionId,
      title: row.title,
      handle: row.handle,
      imageAltText: row.imageAltText,
      imageUrl: row.imageUrl,
    })),
    skipDuplicates: true,
  });

  logger.debug(
    { shopId, scanTaskAttemptId, count: result.count, inputCount: rows.length },
    "staging.collection.flushed",
  );

  return result.count;
}

/* ------------------------------------------------------------------ */
/*  Files staging flush                                                 */
/* ------------------------------------------------------------------ */

/**
 * 批量写入 stg_media_image_file 表。
 */
export async function flushMediaFileStaging(
  shopId: string,
  scanTaskAttemptId: string,
  rows: StgMediaImageFileRow[],
): Promise<number> {
  if (rows.length === 0) return 0;

  const result = await prisma.stgMediaImageFile.createMany({
    data: rows.map((row) => ({
      shopId,
      scanTaskAttemptId,
      mediaImageId: row.mediaImageId,
      alt: row.alt,
      url: row.url,
    })),
    skipDuplicates: true,
  });

  logger.debug(
    { shopId, scanTaskAttemptId, count: result.count, inputCount: rows.length },
    "staging.media-file.flushed",
  );

  return result.count;
}

/* ------------------------------------------------------------------ */
/*  Product-Media staging flush（含 __parentId 分发）                    */
/* ------------------------------------------------------------------ */

/**
 * 批量写入 stg_product + stg_media_image_product 表。
 * 按 kind 字段分发到不同的 staging 表。
 */
export async function flushProductMediaStaging(
  shopId: string,
  scanTaskAttemptId: string,
  items: ProductMediaFlushItem[],
): Promise<{ productCount: number; mediaCount: number }> {
  if (items.length === 0) return { productCount: 0, mediaCount: 0 };

  // 按 kind 分组
  const products: StgProductRow[] = [];
  const mediaImages: StgMediaImageProductRow[] = [];

  for (const item of items) {
    if (item.kind === "product") {
      products.push(item.data);
    } else if (item.kind === "media") {
      mediaImages.push(item.data);
    }
  }

  // 并行写入两个表
  const [productResult, mediaResult] = await Promise.all([
    products.length > 0
      ? prisma.stgProduct.createMany({
          data: products.map((row) => ({
            shopId,
            scanTaskAttemptId,
            productId: row.productId,
            title: row.title,
            handle: row.handle,
          })),
          skipDuplicates: true,
        })
      : { count: 0 },
    mediaImages.length > 0
      ? prisma.stgMediaImageProduct.createMany({
          data: mediaImages.map((row) => ({
            shopId,
            scanTaskAttemptId,
            mediaImageId: row.mediaImageId,
            parentProductId: row.parentProductId,
            alt: row.alt,
            url: row.url,
            positionIndex: row.positionIndex,
          })),
          skipDuplicates: true,
        })
      : { count: 0 },
  ]);

  logger.debug(
    {
      shopId,
      scanTaskAttemptId,
      productCount: productResult.count,
      mediaCount: mediaResult.count,
      inputCount: items.length,
    },
    "staging.product-media.flushed",
  );

  return {
    productCount: productResult.count,
    mediaCount: mediaResult.count,
  };
}

/* ------------------------------------------------------------------ */
/*  Staging 行计数查询                                                   */
/* ------------------------------------------------------------------ */

/**
 * 查询指定 attempt 已写入的 staging 行总数（用于更新 parsedRows）。
 */
export async function countStagingRows(
  scanTaskAttemptId: string,
  resourceType: string,
): Promise<number> {
  switch (resourceType) {
    case "ARTICLE_IMAGE":
      return prisma.stgArticle.count({
        where: { scanTaskAttemptId },
      });
    case "COLLECTION_IMAGE":
      return prisma.stgCollection.count({
        where: { scanTaskAttemptId },
      });
    case "FILES":
      return prisma.stgMediaImageFile.count({
        where: { scanTaskAttemptId },
      });
    case "PRODUCT_MEDIA": {
      const [products, media] = await Promise.all([
        prisma.stgProduct.count({ where: { scanTaskAttemptId } }),
        prisma.stgMediaImageProduct.count({
          where: { scanTaskAttemptId },
        }),
      ]);
      return products + media;
    }
    default:
      logger.warn({ resourceType }, "staging.unknown-resource-type");
      return 0;
  }
}

/* ------------------------------------------------------------------ */
/*  Staging 即时清理                                                     */
/* ------------------------------------------------------------------ */

/**
 * 删除指定 attempt 的全部 staging 行（5 张 stg_* 表）。
 *
 * ### 为什么需要即时清理（2026-12-09 磁盘写满事故）
 * staging 是「解析 → derive」之间的中间态：写入后仅由 `deriveAndPersistScanResults`
 * 按 `scanTaskAttemptId` 读取一次，落库到 `scan_result_*` 后**再无任何读取方**
 * （publish 只读 scan_result_*，前端零引用）。
 * 旧实现只在每日 02:00 UTC 的 cleanup 里按「每店最近 N 次」清理，
 * 单店一天内连续扫描 10 次即可累积 71k 行 / 70MB，在 434MB 卷上直接把磁盘写满，
 * 导致后续 derive 落库报 `53100 No space left on device`。
 *
 * 因此：**derive 成功落库后立即删除本次 attempt 的 staging**，使常驻量恒为
 * 「在飞 attempt 数 × 单次规模」，而非「未满天的历史累积」。
 *
 * 调用时机约束：必须在 `markScanTaskSucceeded` 之后（derive 失败重试仍需要 staging）。
 *
 * @param scanTaskAttemptId 扫描任务尝试 ID
 * @returns 删除的 staging 行总数
 */
export async function purgeAttemptStaging(scanTaskAttemptId: string): Promise<number> {
  const results = await Promise.all([
    prisma.stgArticle.deleteMany({ where: { scanTaskAttemptId } }),
    prisma.stgCollection.deleteMany({ where: { scanTaskAttemptId } }),
    prisma.stgMediaImageFile.deleteMany({ where: { scanTaskAttemptId } }),
    prisma.stgMediaImageProduct.deleteMany({ where: { scanTaskAttemptId } }),
    prisma.stgProduct.deleteMany({ where: { scanTaskAttemptId } }),
  ]);

  const deletedRows = results.reduce((sum, result) => sum + result.count, 0);

  logger.info(
    { scanTaskAttemptId, deletedRows },
    "staging.attempt.purged",
  );

  return deletedRows;
}

/**
 * 统计指定 attempt 覆盖的**图片（原料）总数**，用于扫描进度的图片级百分比。
 *
 * 口径以"媒体图数"为准（扫描工作对象即原料，而非 derive 后的产出 target）：
 * - PRODUCT_MEDIA：stg_media_image_product 行数
 * - FILES：stg_media_image_file 行数
 * - COLLECTION_IMAGE：有 image_url 的 stg_collection 行数
 * - ARTICLE_IMAGE：有 image_url 的 stg_article 行数
 */
export async function countMediaImages(
  scanTaskAttemptId: string,
  resourceType: string,
): Promise<number> {
  switch (resourceType) {
    case "ARTICLE_IMAGE":
      return prisma.stgArticle.count({
        where: { scanTaskAttemptId, imageUrl: { not: null } },
      });
    case "COLLECTION_IMAGE":
      return prisma.stgCollection.count({
        where: { scanTaskAttemptId, imageUrl: { not: null } },
      });
    case "FILES":
      return prisma.stgMediaImageFile.count({
        where: { scanTaskAttemptId },
      });
    case "PRODUCT_MEDIA":
      return prisma.stgMediaImageProduct.count({
        where: { scanTaskAttemptId },
      });
    default:
      logger.warn({ resourceType }, "staging.unknown-resource-type");
      return 0;
  }
}
