/**
 * File: server/modules/scan/catalog/derive-batch.sql.ts
 * Purpose: derive 结果层「批量更新已有行」的 SQL 构造（纯函数，无 DB / env 依赖）。
 *
 * 为什么单独成文件:
 * - 语句需要被 `scripts/verify-derive-batch-sql.pglite.ts` 在真实 PG 语义下执行验证
 *   （取 `Prisma.Sql` 的 `text` / `values` 直接喂给 PGlite），而 derive.service 会连带
 *   引入 prisma 单例与 env 校验；
 * - 单测断言 SQL 文本无法证明列名、类型转换、`FROM (VALUES ...)` 在 PG 上真能跑。
 *
 * 语义: 严格对齐原逐行 `upsert` 的 update 分支字段集。
 */
import { Prisma } from "@prisma/client";

/** 已存在的 scan_result_target 行（id + 待更新字段） */
export interface ResultTargetUpdateRow {
  id: string;
  row: {
    displayTitle: string | null;
    displayHandle: string | null;
    previewUrl: string | null;
    currentAltText: string | null;
    currentAltEmpty: boolean;
  };
}

/** 已存在的 scan_result_usage 行（id + 待更新字段） */
export interface ResultUsageUpdateRow {
  id: string;
  row: {
    locale: string;
    title: string | null;
    handle: string | null;
    positionIndex: number | null;
  };
}

/**
 * 构造批量更新 scan_result_target 的 `UPDATE ... FROM (VALUES ...)`。
 *
 * 只更新 display_title / display_handle / preview_url / current_alt_text /
 * current_alt_empty + updated_at，**不改 resource_type**（与原 upsert 的 update 分支一致：
 * resource_type 只在首次创建时确定，避免同一 writeTargetId 在两轮扫描间被改写归属）。
 */
export function buildResultTargetUpdateQuery(
  rows: readonly ResultTargetUpdateRow[],
): Prisma.Sql {
  const values = rows.map(
    (entry) =>
      Prisma.sql`(${entry.id}::text, ${entry.row.displayTitle}::text, ${entry.row.displayHandle}::text, ${entry.row.previewUrl}::text, ${entry.row.currentAltText}::text, ${entry.row.currentAltEmpty}::boolean)`,
  );

  return Prisma.sql`
    UPDATE "scan_result_target" AS t
    SET "display_title" = v.display_title,
        "display_handle" = v.display_handle,
        "preview_url" = v.preview_url,
        "current_alt_text" = v.current_alt_text,
        "current_alt_empty" = v.current_alt_empty,
        "updated_at" = now()
    FROM (VALUES ${Prisma.join(values)}) AS v(id, display_title, display_handle, preview_url, current_alt_text, current_alt_empty)
    WHERE t."id" = v.id
  `;
}

/**
 * 构造批量更新 scan_result_usage 的 `UPDATE ... FROM (VALUES ...)`。
 *
 * 覆盖字段对齐原 upsert 的 update 分支：locale / title / handle / position_index。
 * usage 的唯一键不含 locale，因此 locale 是「可更新字段」而非匹配键。
 */
export function buildResultUsageUpdateQuery(
  rows: readonly ResultUsageUpdateRow[],
): Prisma.Sql {
  const values = rows.map(
    (entry) =>
      Prisma.sql`(${entry.id}::text, ${entry.row.locale}::text, ${entry.row.title}::text, ${entry.row.handle}::text, ${entry.row.positionIndex}::int)`,
  );

  return Prisma.sql`
    UPDATE "scan_result_usage" AS t
    SET "locale" = v.locale,
        "title" = v.title,
        "handle" = v.handle,
        "position_index" = v.position_index,
        "updated_at" = now()
    FROM (VALUES ${Prisma.join(values)}) AS v(id, locale, title, handle, position_index)
    WHERE t."id" = v.id
  `;
}
