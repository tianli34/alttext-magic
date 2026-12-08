/**
 * File: scripts/fixtures/convergeProductLegacy.ts
 * Purpose: 「旧实现」冻结副本，仅供 scripts/verify-converge-product-equivalence.ts 做新旧等价性对照。
 *
 * 来源: git 99263e8 的 server/modules/scan/productConvergence.ts::convergeProduct —— 逐图 /
 *       逐 target 串行写入的版本，函数体一字未改，只把导出名改为 convergeProductLegacy。
 *
 * 为什么不直接 import 线上文件: 重构后线上文件已是新实现，对照实验必须同时持有两版代码。
 * 为了让对照可信，本文件继续 import 真实的 computeNextCandidateState /
 * deactivateMarkIfAltFilled / rebuildTargetProjections / shouldDiscardWrittenDraft，
 * 只冻结「编排顺序与写入粒度」，不复制任何纯函数逻辑。
 *
 * 生产代码不得引用本文件。
 */

import {
  AltPlane,
  ImageUsageType,
  PresentStatus,
  Prisma
} from "@prisma/client";
import {
  computeNextCandidateState,
  deactivateMarkIfAltFilled,
  rebuildTargetProjections,
  shouldDiscardWrittenDraft
} from "../../server/modules/scan/catalog/publish.service";
import { createLogger } from "../../server/utils/logger";
import type {
  ConvergeProductInput,
  ConvergeProductResult
} from "../../server/modules/scan/productConvergence";

const logger = createLogger({ module: "product-convergence-legacy" });

/**
 * 旧版：针对单个 Product 及其最新的 MediaImage 列表，在 Transaction 内做逐图串行收敛。
 */
export async function convergeProductLegacy(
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

  // 3. Upsert FILE_ALT Target (更新/插入文件 Alt 目标实体)
  const altTargetIdByWriteTargetId = new Map<string, string>();
  for (const image of input.mediaImages) {
    const target = await tx.altTarget.upsert({
      where: {
        shopId_altPlane_writeTargetId_locale: {
          shopId: input.shopId,
          altPlane: AltPlane.FILE_ALT,
          writeTargetId: image.id,
          locale: "default"
        }
      },
      create: {
        shopId: input.shopId,
        altPlane: AltPlane.FILE_ALT,
        writeTargetId: image.id,
        locale: "default",
        displayTitle: title, // 首创时选用当前产品标题作为 displayTitle
        displayHandle: handle,
        previewUrl: image.url,
        currentAltText: image.alt,
        currentAltEmpty: image.alt === null || image.alt === "",
        lastPublishedScanJobId: scanJobId,
        lastSeenAt: now,
        presentStatus: PresentStatus.PRESENT
      },
      update: {
        previewUrl: image.url,
        currentAltText: image.alt,
        currentAltEmpty: image.alt === null || image.alt === "",
        lastPublishedScanJobId: scanJobId,
        lastSeenAt: now,
        presentStatus: PresentStatus.PRESENT,
        // 仅在本次拿到非空元数据时回填：商品标题可改，但绝不能用 null 覆盖已有值
        // （历史行可能由仅含文件的扫描建入，title/handle 为 null）
        ...(title !== null ? { displayTitle: title } : {}),
        ...(handle !== null ? { displayHandle: handle } : {})
      },
      select: {
        id: true
      }
    });
    altTargetIdByWriteTargetId.set(image.id, target.id);
    result.publishedTargetCount += 1;
  }

  // 4. Upsert Image Usage for PRODUCT (更新/插入产品类型图片引用关系)
  let index = 0;
  for (const image of input.mediaImages) {
    const altTargetId = altTargetIdByWriteTargetId.get(image.id);
    if (!altTargetId) {
      continue;
    }

    const positionIndex = image.positionIndex !== undefined ? image.positionIndex : index;
    index++;

    await tx.imageUsage.upsert({
      where: {
        shopId_altTargetId_usageType_usageId: {
          shopId: input.shopId,
          altTargetId,
          usageType: ImageUsageType.PRODUCT,
          usageId: input.productId
        }
      },
      create: {
        shopId: input.shopId,
        altTargetId,
        usageType: ImageUsageType.PRODUCT,
        usageId: input.productId,
        title,
        handle,
        positionIndex,
        lastPublishedScanJobId: scanJobId,
        lastSeenAt: now,
        lastSeenScanJobId: scanJobId,
        presentStatus: PresentStatus.PRESENT
      },
      update: {
        positionIndex,
        lastPublishedScanJobId: scanJobId,
        lastSeenAt: now,
        lastSeenScanJobId: scanJobId,
        presentStatus: PresentStatus.PRESENT,
        // 同上：非空才回填，避免把 image_usage 里已有的标题/句柄刷成 null
        ...(title !== null ? { title } : {}),
        ...(handle !== null ? { handle } : {})
      }
    });
    result.publishedUsageCount += 1;
  }

  // 5. Sweep (陈旧引用关系清理)
  // 找出当前产品在数据库中已有但不再包含在最新 mediaImages 列表里的 usages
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

  const currentAltTargetIds = new Set(Array.from(altTargetIdByWriteTargetId.values()));
  const usagesToSweep = existingUsages.filter(
    (u) => !currentAltTargetIds.has(u.altTargetId)
  );

  const sweptTargetIds = new Set<string>();
  if (usagesToSweep.length > 0) {
    await tx.imageUsage.updateMany({
      where: {
        id: { in: usagesToSweep.map((u) => u.id) }
      },
      data: {
        presentStatus: PresentStatus.NOT_FOUND,
        lastPublishedScanJobId: scanJobId
      }
    });
    usagesToSweep.forEach((u) => sweptTargetIds.add(u.altTargetId));
  }

  const impactedTargetIds = new Set<string>([
    ...Array.from(currentAltTargetIds),
    ...Array.from(sweptTargetIds)
  ]);

  if (impactedTargetIds.size === 0) {
    return result;
  }

  const impactedTargetIdList = Array.from(impactedTargetIds);

  // 6. 重算每个相关 Target 的 present_status (当前存在状态)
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

  // 7. 重算 / upsert alt_candidate (重算并更新插入备选 Alt)
  const impactedTargets = await tx.altTarget.findMany({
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
  });

  const candidateByTargetId = new Map<string, string>();
  for (const target of impactedTargets) {
    // 若 alt 已非空而装饰标记仍激活,先同事务内自动取消标记,恢复互斥不变式
    await deactivateMarkIfAltFilled(tx, {
      shopId: input.shopId,
      target,
      now,
    });

    const nextCandidate = computeNextCandidateState({
      target,
      now
    });
    const candidate = await tx.altCandidate.upsert({
      where: {
        altTargetId: target.id
      },
      create: {
        shopId: input.shopId,
        altTargetId: target.id,
        status: nextCandidate.status,
        missingReason: nextCandidate.missingReason,
        riskFlags: [],
        firstSeenAt: now,
        lastSeenAt: now,
        lastSeenScanJobId: scanJobId
      },
      update: {
        status: nextCandidate.status,
        missingReason: nextCandidate.missingReason,
        lastSeenAt: now,
        lastSeenScanJobId: scanJobId
      },
      select: {
        id: true
      }
    });
    candidateByTargetId.set(target.id, candidate.id);
    result.candidateCount += 1;

    // 商家清空了线上 Alt（草稿已写回过）：作废该草稿，让候选稳定停在 INITIAL。
    // 不删草稿的话，下一次收敛会因 hasActiveDraft 再次推导为 GENERATED。
    if (shouldDiscardWrittenDraft(target)) {
      const discarded = await tx.altDraft.deleteMany({
        where: {
          shopId: input.shopId,
          altCandidateId: candidate.id
        }
      });
      logger.info(
        {
          shopId: input.shopId,
          altTargetId: target.id,
          altCandidateId: candidate.id,
          discarded: discarded.count
        },
        "convergence.written-alt-cleared"
      );
    }
  }

  // 8. 重建 candidate_group_projection (重建候选人组投影)
  const presentUsages = await tx.imageUsage.findMany({
    where: {
      altTargetId: { in: impactedTargetIdList },
      presentStatus: PresentStatus.PRESENT
    },
    select: {
      altTargetId: true,
      usageType: true,
      usageId: true,
      title: true,
      handle: true,
      positionIndex: true
    },
    orderBy: [
      { usageType: "asc" },
      { positionIndex: "asc" },
      { usageId: "asc" }
    ]
  });

  const usagesByTargetId = new Map<string, typeof presentUsages>();
  for (const usage of presentUsages) {
    const list = usagesByTargetId.get(usage.altTargetId) || [];
    list.push(usage);
    usagesByTargetId.set(usage.altTargetId, list);
  }

  for (const target of impactedTargets) {
    const altCandidateId = candidateByTargetId.get(target.id);
    if (!altCandidateId) {
      continue;
    }

    const count = await rebuildTargetProjections(tx, {
      shopId: input.shopId,
      scanJobId,
      target,
      altCandidateId,
      presentUsages: usagesByTargetId.get(target.id) ?? []
    });
    result.projectionCount += count;
  }

  return result;
}
