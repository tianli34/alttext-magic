/**
 * File: server/modules/generation/alt-draft-repo.ts
 * Purpose: AltDraft 数据访问层，封装过期过滤逻辑，提供 findActive* 系列方法。
 *
 * 规则：
 * - 所有 draft 读取必须经过 expiresAt 过滤（expires_at > NOW()）
 * - 新建 draft 默认 expires_at = now() + 30 days
 */
import { type Prisma } from "@prisma/client";
import prisma from "../../db/prisma.server";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Draft 生存期（毫秒）：30 天 */
export const DRAFT_TTL_MS = 30 * 24 * 60 * 60 * 1_000;

// ---------------------------------------------------------------------------
// Filter helpers
// ---------------------------------------------------------------------------

/**
 * 返回仅包含未过期 draft 的 Prisma where 条件。
 * 每次 call 都生成新的 Date，确保使用调用时刻的当前时间。
 */
export function activeDraftFilter(): Prisma.AltDraftWhereInput {
  return { expiresAt: { gt: new Date() } };
}

/**
 * 计算新 draft 的 expiresAt 时间戳。
 * @param now - 基准时间，默认当前时间
 */
export function computeExpiresAt(now: Date = new Date()): Date {
  return new Date(now.getTime() + DRAFT_TTL_MS);
}

// ---------------------------------------------------------------------------
// findActive* 系列
// ---------------------------------------------------------------------------

/**
 * 按 candidateId 查找活跃（未过期）draft。
 */
export async function findActiveByCandidateId(
  shopId: string,
  altCandidateId: string,
) {
  return prisma.altDraft.findFirst({
    where: {
      shopId,
      altCandidateId,
      ...activeDraftFilter(),
    },
  });
}

/**
 * 按 draft ID 查找活跃（未过期）draft。
 */
export async function findActiveById(id: string) {
  return prisma.altDraft.findFirst({
    where: {
      id,
      ...activeDraftFilter(),
    },
  });
}

/**
 * 按 shopId + batchId 查询所有活跃 draft。
 */
export async function findActiveByBatchId(
  shopId: string,
  batchId: string,
) {
  return prisma.altDraft.findMany({
    where: {
      shopId,
      batchId,
      ...activeDraftFilter(),
    },
  });
}
