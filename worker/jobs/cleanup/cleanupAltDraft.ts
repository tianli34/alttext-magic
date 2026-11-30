/**
 * File: worker/jobs/cleanup/cleanupAltDraft.ts
 * Purpose: 清理已过期的 AltDraft 记录。
 *          删除 expires_at < NOW() 的草稿，采用 LIMIT 1000 循环避免长事务。
 */

import type { PrismaClient } from "@prisma/client";
import { createLogger } from "../../../server/utils/logger.js";

const log = createLogger({ module: "cleanup-alt-draft" });

/** 每批删除行数上限 */
const BATCH_SIZE = 1000;

/** 单次子任务执行结果 */
export interface CleanupResult {
  /** 子任务名称 */
  task: string;
  /** 总删除行数 */
  deleted_rows: number;
  /** 执行耗时（毫秒） */
  duration_ms: number;
}

/**
 * 批量删除已过期的 AltDraft 记录。
 *
 * ### SQL 策略
 * ```sql
 * DELETE FROM alt_draft WHERE id IN (
 *   SELECT id FROM alt_draft WHERE expires_at < NOW() LIMIT 1000
 * )
 * ```
 * 利用 `@@index([expiresAt])` 索引快速定位过期行。
 *
 * @param client PrismaClient 实例
 * @returns 删除行数与耗时
 */
export async function cleanupAltDraft(client: PrismaClient): Promise<CleanupResult> {
  const start = Date.now();
  let totalDeleted = 0;

  // eslint-disable-next-line no-constant-condition
  while (true) {
    const result = await client.$executeRaw`
      DELETE FROM alt_draft WHERE id IN (
        SELECT id FROM alt_draft WHERE expires_at < NOW() LIMIT ${BATCH_SIZE}
      )
    `;
    totalDeleted += result;
    if (result < BATCH_SIZE) break;
  }

  const duration_ms = Date.now() - start;
  log.info({ deleted_rows: totalDeleted, duration_ms }, "cleanup-alt-draft.done");
  return { task: "cleanupAltDraft", deleted_rows: totalDeleted, duration_ms };
}
