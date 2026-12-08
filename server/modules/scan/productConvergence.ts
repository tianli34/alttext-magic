/**
 * File: server/modules/scan/productConvergence.ts
 * Purpose: 提供针对单个 Product 及其 MediaImages 的 Target/Usage/Candidate/Projection 收敛更新纯函数
 *
 * 写入粒度：整批写，不逐图/逐 target 串行。
 *
 * 背景（生产日志实证）：
 *   逐图串行版本（altTarget.upsert + imageUsage.upsert 各一次 / 图，candidate.upsert +
 *   投影 upsert/delete 各一次 / target）在真实多图商品上会被事务超时打穿：
 *   193 张图的商品即使把事务超时抬到 60s，仍出现 timeTaken=60155/60210/60187 的 P2028，
 *   全部停在 candidateGroupProjection.upsert。单图约 310ms、约 4 次往返 ⇒ 单商品约 600 次往返。
 *   抬超时只能救中小商品，唯一解是把往返次数与图片数解耦。
 *
 * 现实现的往返次数（与图片数、target 数无关，约 20 次）：
 *   scanJobId 寻回 ≤2 + 元数据补全 ≤1
 *   + altTarget 批量 upsert 4（查已有 / 建缺失 / 回读 / 统一 UPDATE）
 *   + imageUsage 3（查已有 / 建缺失 / 统一 UPDATE）
 *   + sweep 1 + presentStatus 重算 1+≤2 + 读 impactedTargets 1
 *   + candidate/投影重建 9（见 candidateProjectionBatch.ts）
 *
 * 语义与逐图串行版本逐字段对齐：唯一键相同的 upsert、只在缺省时回填的 meta、
 * 陈旧 usage 的 NOT_FOUND 标记、present_status 的"任一 PRESENT 即 PRESENT"判定、
 * candidate 状态推导与草稿作废、投影的 upsert/delete 分支。
 */

import {
  AltPlane,
  ImageUsageType,
  PresentStatus,
  Prisma
} from "@prisma/client";
import type { ImpactedTargetSummary } from "./catalog/publish.service";
import { upsertAltTargetsBatch } from "./altTargetBatch";
import { recomputeCandidatesAndProjectionsBatch } from "./candidateProjectionBatch";

const DEFAULT_LOCALE = "default";

export interface ConvergeMediaImage {
  id: string; // mediaImageId (媒体图片标识)，对应 Shopify 的 gid://shopify/MediaImage/xxxx，也是 alt_target.writeTargetId
  alt: string | null; // 媒体图片的 altText (Alt 文本描述)
  url: string; // 媒体图片的 url (原始图片下载链接)
  positionIndex?: number; // 可选的位置索引，代表图片在产品中的展示次序
}

export interface ConvergeProductInput {
  shopId: string; // shopId (商铺 ID)
  productId: string; // productId (产品 ID)，对应 Shopify 的 gid://shopify/Product/xxxx
  mediaImages: ConvergeMediaImage[]; // mediaImages (最新的产品图片媒体列表)
  productTitle?: string | null; // 可选的产品 title (产品标题)，如果不传将自动寻回补全
  productHandle?: string | null; // 可选的产品 handle (产品句柄/别名)，如果不传将自动寻回补全
  scanJobId?: string; // 可选的 scanJobId (发布扫描任务 ID)
}

export interface ConvergeProductResult {
  publishedTargetCount: number; // 发布成功的 target 数量
  publishedUsageCount: number; // 发布成功的 usage 数量
  candidateCount: number; // 备选 alt 数量
  projectionCount: number; // 投影数量
}

/**
 * 针对单个 Product 及其最新的 MediaImage 列表，在 Transaction (数据库事务) 内进行收敛更新
 */
export async function convergeProduct(
  tx: Prisma.TransactionClient,
  input: ConvergeProductInput
): Promise<ConvergeProductResult> {
  const now = new Date();

  const result: ConvergeProductResult = {
    publishedTargetCount: 0,
    publishedUsageCount: 0,
    candidateCount: 0,
    projectionCount: 0
  };

  // 1. 自动寻回补全或者获取有效的 scanJobId (发布扫描任务 ID)
  let scanJobId = input.scanJobId || null;
  if (!scanJobId) {
    const shop = await tx.shop.findUnique({
      where: { id: input.shopId },
      select: { lastPublishedScanJobId: true }
    });
    scanJobId = shop?.lastPublishedScanJobId || null;
  }
  if (!scanJobId) {
    const anyJob = await tx.scanJob.findFirst({
      where: { shopId: input.shopId },
      select: { id: true }
    });
    scanJobId = anyJob?.id || null;
  }
  if (!scanJobId) {
    throw new Error(`[收敛失败] 找不到店铺 ${input.shopId} 对应的 ScanJob (扫描任务)，收敛动作被迫中止`);
  }

  // 2. 自动补全产品的 title (标题) 和 handle (别名句柄)，防止元数据在增量同步时被覆盖为 null
  let title = input.productTitle ?? null;
  let handle = input.productHandle ?? null;

  if (!title || !handle) {
    const existingUsage = await tx.imageUsage.findFirst({
      where: {
        shopId: input.shopId,
        usageType: "PRODUCT",
        usageId: input.productId,
        OR: [
          { title: { not: null } },
          { handle: { not: null } }
        ]
      },
      select: {
        title: true,
        handle: true
      }
    });
    if (existingUsage) {
      title = title ?? existingUsage.title;
      handle = handle ?? existingUsage.handle;
    }
  }

  // 3. 图片去重（同一张图在同一商品里只应出现一次；对重复载荷做防御，
  //    否则 createMany 会命中唯一键冲突 —— skipDuplicates 兜住，但计数会虚高）
  const imageById = new Map<string, ConvergeMediaImage>();
  for (const image of input.mediaImages) {
    imageById.set(image.id, image);
  }
  const images = Array.from(imageById.values());

  // 4. Upsert FILE_ALT Target（整批：查已有 → 建缺失 → 回读 → 统一 UPDATE）
  //    preserveDisplayWhenNull=true 保留原「非空才回填」语义：商品标题可改，
  //    但绝不能用 null 覆盖已有值（历史行可能由仅含文件的扫描建入）。
  const altTargetIdByWriteTargetId = new Map<string, string>();
  if (images.length > 0) {
    const targetIds = await upsertAltTargetsBatch(tx, {
      shopId: input.shopId,
      scanJobId,
      now,
      preserveDisplayWhenNull: true,
      rows: images.map((image) => ({
        altPlane: AltPlane.FILE_ALT,
        writeTargetId: image.id,
        locale: DEFAULT_LOCALE,
        displayTitle: title,
        displayHandle: handle,
        previewUrl: image.url,
        currentAltText: image.alt,
        currentAltEmpty: image.alt === null || image.alt === "",
        presentStatus: PresentStatus.PRESENT
      }))
    });

    images.forEach((image, position) => {
      const altTargetId = targetIds[position];
      if (altTargetId) {
        altTargetIdByWriteTargetId.set(image.id, altTargetId);
      }
    });
    result.publishedTargetCount = altTargetIdByWriteTargetId.size;
  }

  // 5. Image Usage for PRODUCT：先读本商品已有引用（同时供 sweep 使用），再批量建/改
  //    原先这三步分散在「逐条 upsert」之后，等价性不受影响：
  //    本轮新建的 usage 的 altTargetId 必然在 currentAltTargetIds 内，永远不会被 sweep。
  const existingUsages = await tx.imageUsage.findMany({
    where: {
      shopId: input.shopId,
      usageType: ImageUsageType.PRODUCT,
      usageId: input.productId
    },
    select: {
      id: true,
      altTargetId: true
    }
  });

  const usageIdByAltTargetId = new Map<string, string>(
    existingUsages.map((usage) => [usage.altTargetId, usage.id])
  );

  // positionIndex 缺省时按出现次序补号（与原实现一致：只有成功解析到 target 的图片才占号）
  const desiredUsages: Array<{ altTargetId: string; positionIndex: number }> = [];
  let fallbackPositionIndex = 0;
  for (const image of images) {
    const altTargetId = altTargetIdByWriteTargetId.get(image.id);
    if (!altTargetId) {
      continue;
    }
    const positionIndex =
      image.positionIndex !== undefined ? image.positionIndex : fallbackPositionIndex;
    fallbackPositionIndex += 1;
    desiredUsages.push({ altTargetId, positionIndex });
  }

  const usagesToCreate = desiredUsages
    .filter((usage) => !usageIdByAltTargetId.has(usage.altTargetId))
    .map((usage) => ({
      shopId: input.shopId,
      altTargetId: usage.altTargetId,
      usageType: ImageUsageType.PRODUCT,
      usageId: input.productId,
      title,
      handle,
      positionIndex: usage.positionIndex,
      lastPublishedScanJobId: scanJobId,
      lastSeenAt: now,
      lastSeenScanJobId: scanJobId,
      presentStatus: PresentStatus.PRESENT
    }));

  if (usagesToCreate.length > 0) {
    await tx.imageUsage.createMany({ data: usagesToCreate, skipDuplicates: true });
  }

  const usageUpdates = desiredUsages
    .map((usage) => ({
      id: usageIdByAltTargetId.get(usage.altTargetId),
      positionIndex: usage.positionIndex
    }))
    .filter((usage): usage is { id: string; positionIndex: number } => typeof usage.id === "string");

  await updateProductUsageRows(tx, usageUpdates, { title, handle }, scanJobId, now);
  result.publishedUsageCount = desiredUsages.length;

  // 6. Sweep (陈旧引用关系清理)
  // 找出当前产品在数据库中已有但不再包含在最新 mediaImages 列表里的 usages
  const currentAltTargetIds = new Set(Array.from(altTargetIdByWriteTargetId.values()));
  const usagesToSweep = existingUsages.filter(
    (usage) => !currentAltTargetIds.has(usage.altTargetId)
  );

  const sweptTargetIds = new Set<string>();
  if (usagesToSweep.length > 0) {
    await tx.imageUsage.updateMany({
      where: {
        id: { in: usagesToSweep.map((usage) => usage.id) }
      },
      data: {
        presentStatus: PresentStatus.NOT_FOUND,
        lastPublishedScanJobId: scanJobId
      }
    });
    usagesToSweep.forEach((usage) => sweptTargetIds.add(usage.altTargetId));
  }

  const impactedTargetIds = new Set<string>([
    ...Array.from(currentAltTargetIds),
    ...Array.from(sweptTargetIds)
  ]);

  if (impactedTargetIds.size === 0) {
    return result;
  }

  const impactedTargetIdList = Array.from(impactedTargetIds);

  // 7. 重算每个相关 Target 的 present_status (当前存在状态)
  //    原先逐个 altTarget.update, 每个目标多一次串行往返; 该值只有 PRESENT / NOT_FOUND 两态,
  //    按状态分组后各发一次 updateMany 即可, 往返次数与目标数无关。
  const allUsages = await tx.imageUsage.findMany({
    where: {
      altTargetId: { in: impactedTargetIdList },
      usageType: ImageUsageType.PRODUCT
    },
    select: {
      altTargetId: true,
      presentStatus: true
    }
  });

  const hasPresentByTargetId = new Map<string, boolean>();
  for (const usage of allUsages) {
    if (usage.presentStatus === PresentStatus.PRESENT) {
      hasPresentByTargetId.set(usage.altTargetId, true);
    } else if (!hasPresentByTargetId.has(usage.altTargetId)) {
      hasPresentByTargetId.set(usage.altTargetId, false);
    }
  }

  const presentTargetIds: string[] = [];
  const absentTargetIds: string[] = [];
  for (const targetId of impactedTargetIdList) {
    if (hasPresentByTargetId.get(targetId) === true) {
      presentTargetIds.push(targetId);
    } else {
      absentTargetIds.push(targetId);
    }
  }

  if (presentTargetIds.length > 0) {
    await tx.altTarget.updateMany({
      where: { id: { in: presentTargetIds } },
      data: {
        presentStatus: PresentStatus.PRESENT,
        lastPublishedScanJobId: scanJobId
      }
    });
  }

  if (absentTargetIds.length > 0) {
    await tx.altTarget.updateMany({
      where: { id: { in: absentTargetIds } },
      data: {
        presentStatus: PresentStatus.NOT_FOUND,
        lastPublishedScanJobId: scanJobId
      }
    });
  }

  // 8. 读取被触及目标的完整摘要（含装饰标记与现有 candidate）
  const impactedTargets = (await tx.altTarget.findMany({
    where: {
      id: { in: impactedTargetIdList }
    },
    select: {
      id: true,
      altPlane: true,
      writeTargetId: true,
      displayTitle: true,
      displayHandle: true,
      currentAltEmpty: true,
      presentStatus: true,
      decorativeMark: {
        select: {
          isActive: true
        }
      },
      altCandidate: {
        select: {
          id: true,
          status: true,
          draft: {
            select: {
              expiresAt: true,
              finalText: true
            }
          }
        }
      }
    }
  })) as ImpactedTargetSummary[];

  // 9. candidate 重算 + 草稿作废 + 分组投影重建：整批固定次数往返
  //    与 publish 阶段 impacted_targets 段共用同一批量实现（原为逐 target upsert）。
  const batchResult = await recomputeCandidatesAndProjectionsBatch(tx, {
    shopId: input.shopId,
    scanJobId,
    now,
    targets: impactedTargets
  });
  result.candidateCount = batchResult.candidateCount;
  result.projectionCount = batchResult.projectionCount;

  return result;
}

/**
 * 批量更新已存在 image_usage 的易变字段（原逐条 upsert 的 update 分支）。
 *
 * title / handle 用 COALESCE(新值, 原值) 保留「非空才回填」语义：
 * 直接把 null 写下去会把 usage 上已有的商品标题/句柄抹掉。
 */
async function updateProductUsageRows(
  tx: Prisma.TransactionClient,
  rows: Array<{ id: string; positionIndex: number }>,
  meta: { title: string | null; handle: string | null },
  scanJobId: string,
  now: Date
): Promise<void> {
  if (rows.length === 0) {
    return;
  }

  const values = rows.map(
    (row) => Prisma.sql`(${row.id}::text, ${row.positionIndex}::integer)`
  );

  await tx.$executeRaw`
    UPDATE "image_usage" AS u
    SET "position_index" = v.position_index,
        "title" = COALESCE(${meta.title}::text, u."title"),
        "handle" = COALESCE(${meta.handle}::text, u."handle"),
        "present_status" = 'PRESENT'::"PresentStatus",
        "last_published_scan_job_id" = ${scanJobId}::text,
        "last_seen_at" = ${now}::timestamptz,
        "last_seen_scan_job_id" = ${scanJobId}::text,
        "updated_at" = ${now}::timestamptz
    FROM (VALUES ${Prisma.join(values)}) AS v(id, position_index)
    WHERE u."id" = v.id
  `;
}
