/**
 * File: server/modules/scan/altTargetBatch.ts
 * Purpose: 批量 upsert alt_target。
 *
 * 语义等价于「逐条调用 altTarget.upsert（按 shopId + altPlane + writeTargetId + locale 唯一键）」，
 * 但把 N 次串行往返压成 4 次：查已有 1 + 建缺失 1 + 回读新建 1 + 批量更新已有 1。
 *
 * 背景（实测支撑）：
 *   publish 阶段 `files` 段 106 个目标耗时 7.7s，即 106 次串行 upsert，单次往返 68ms。
 *
 * 约定：
 *   - 新建行走 createMany（主键由 Prisma 生成 cuid），已有行走参数化
 *     `UPDATE ... FROM (VALUES ...)`，不在应用层生成主键。
 *   - 返回值与输入顺序一致，便于调用方继续按位置使用 id。
 */

import { AltPlane, PresentStatus, Prisma } from "@prisma/client";

export interface AltTargetUpsertRow {
  altPlane: AltPlane;
  writeTargetId: string;
  locale: string;
  displayTitle: string | null;
  displayHandle: string | null;
  previewUrl: string | null;
  currentAltText: string | null;
  currentAltEmpty: boolean;
  presentStatus: PresentStatus;
}

export interface UpsertAltTargetsBatchInput {
  shopId: string;
  scanJobId: string;
  now: Date;
  rows: AltTargetUpsertRow[];
  /**
   * 更新已有行时是否"只在本次提供了非空元数据时回填" display_title / display_handle
   * （SQL 侧写作 COALESCE(新值, 原值)）。
   *
   * - 增量收敛（convergeProduct）必须开启：商品 title/handle 在某些 webhook 载荷下缺省，
   *   直接写 null 会把候选列表里的商品图刷成「未命名资源」（原逐条 upsert 的
   *   `...(title !== null ? {displayTitle: title} : {})` 语义）。
   * - publish 路径保持默认(false)：标题来自扫描结果本身，以扫描结果为准。
   */
  preserveDisplayWhenNull?: boolean;
}

/** 批量 upsert alt_target，返回与 rows 同序的 id 列表 */
export async function upsertAltTargetsBatch(
  tx: Prisma.TransactionClient,
  input: UpsertAltTargetsBatchInput,
): Promise<string[]> {
  const { shopId, scanJobId, now, rows } = input;
  if (rows.length === 0) {
    return [];
  }

  const keyOf = (row: { altPlane: AltPlane; writeTargetId: string; locale: string }) =>
    `${row.altPlane}::${row.writeTargetId}::${row.locale}`;

  // ── 1. 查已有目标 ──
  const existing = await tx.altTarget.findMany({
    where: {
      shopId,
      altPlane: { in: [...new Set(rows.map((row) => row.altPlane))] },
      writeTargetId: { in: [...new Set(rows.map((row) => row.writeTargetId))] },
      locale: { in: [...new Set(rows.map((row) => row.locale))] },
    },
    select: { id: true, altPlane: true, writeTargetId: true, locale: true },
  });

  const idByKey = new Map<string, string>(
    existing.map((row) => [keyOf(row), row.id]),
  );

  // ── 2. 建缺失目标 ──
  const toCreate = rows.filter((row) => !idByKey.has(keyOf(row)));
  if (toCreate.length > 0) {
    await tx.altTarget.createMany({
      data: toCreate.map((row) => ({
        shopId,
        altPlane: row.altPlane,
        writeTargetId: row.writeTargetId,
        locale: row.locale,
        displayTitle: row.displayTitle,
        displayHandle: row.displayHandle,
        previewUrl: row.previewUrl,
        currentAltText: row.currentAltText,
        currentAltEmpty: row.currentAltEmpty,
        lastPublishedScanJobId: scanJobId,
        lastSeenAt: now,
        presentStatus: row.presentStatus,
      })),
      skipDuplicates: true,
    });

    // ── 3. 回读新建行 id（createMany 不回传主键） ──
    const created = await tx.altTarget.findMany({
      where: {
        shopId,
        altPlane: { in: [...new Set(toCreate.map((row) => row.altPlane))] },
        writeTargetId: { in: toCreate.map((row) => row.writeTargetId) },
        locale: { in: [...new Set(toCreate.map((row) => row.locale))] },
      },
      select: { id: true, altPlane: true, writeTargetId: true, locale: true },
    });
    for (const row of created) {
      idByKey.set(keyOf(row), row.id);
    }
  }

  // ── 4. 批量更新已有行（原 upsert 的 update 分支字段集） ──
  const toUpdate = rows
    .map((row) => ({ id: idByKey.get(keyOf(row)), row }))
    .filter(
      (entry): entry is { id: string; row: AltTargetUpsertRow } =>
        typeof entry.id === "string",
    );

  if (toUpdate.length > 0) {
    const values = toUpdate.map(
      (entry) =>
        Prisma.sql`(${entry.id}::text, ${entry.row.displayTitle}::text, ${entry.row.displayHandle}::text, ${entry.row.previewUrl}::text, ${entry.row.currentAltText}::text, ${entry.row.currentAltEmpty}::boolean, ${entry.row.presentStatus}::text)`,
    );

    const setDisplayTitle = input.preserveDisplayWhenNull
      ? Prisma.sql`"display_title" = COALESCE(v.display_title, t."display_title")`
      : Prisma.sql`"display_title" = v.display_title`;
    const setDisplayHandle = input.preserveDisplayWhenNull
      ? Prisma.sql`"display_handle" = COALESCE(v.display_handle, t."display_handle")`
      : Prisma.sql`"display_handle" = v.display_handle`;

    await tx.$executeRaw`
      UPDATE "alt_target" AS t
      SET ${setDisplayTitle},
          ${setDisplayHandle},
          "preview_url" = v.preview_url,
          "current_alt_text" = v.current_alt_text,
          "current_alt_empty" = v.current_alt_empty,
          "present_status" = v.present_status::"PresentStatus",
          "last_published_scan_job_id" = ${scanJobId}::text,
          "last_seen_at" = ${now}::timestamptz,
          "updated_at" = ${now}::timestamptz
      FROM (VALUES ${Prisma.join(values)}) AS v(id, display_title, display_handle, preview_url, current_alt_text, current_alt_empty, present_status)
      WHERE t."id" = v.id
    `;
  }

  return rows.map((row) => idByKey.get(keyOf(row)) as string);
}
