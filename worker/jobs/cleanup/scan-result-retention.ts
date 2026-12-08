/**
 * File: worker/jobs/cleanup/scan-result-retention.ts
 * Purpose: 扫描结果留存策略（纯逻辑模块，不依赖 env / Prisma / 日志）。
 *
 * ### 为什么单独一层
 * `scan_result_*` 与 `stg_*` 是扫描的中间产物（publish 只在同一 scanJobId 内消费，
 * 前端零引用），因此留存上界可以纯按运维口径定：**每店铺保留最近 N 次扫描**。
 * 本模块只负责「算出可删 job 列表」与「按 job 批量删除」的 SQL 文本，
 * 实际执行在 cleanupStaging.ts，验证脚本（scripts/verify-scan-result-retention.pglite.ts）
 * 直接 import 这里同一段 SQL —— 保证「验的就是线上跑的那句」。
 *
 * ### 可删条件
 * 硬条件（必须同时满足）：
 *   1. job 已终结：`status IN ('SUCCESS','PARTIAL_SUCCESS','FAILED') AND finished_at IS NOT NULL`
 *   2. `publish_status = 'PUBLISHED'` —— 缺这条会把发布失败（PENDING）的 job 删掉，
 *      而发布重试只按 scanJobId 读 scan_result，一旦删掉就永远无法重试。
 * 两个「上界」取**并集**（满足任一即可删）：
 *   3. 不在同店铺最近 N 个终态 job 之内（`ROW_NUMBER() PARTITION BY shop_id ORDER BY finished_at DESC`）
 *   4. 时间兜底：`finished_at < NOW() - retentionDays`（数据最小化，不是空间手段）
 *
 * ### 为什么两个上界是并集而不是交集（2026-12-08 修正）
 * 交集写法下，「超出最近 N 次」还要再满足「超过 retentionDays 天」才会被删。
 * 生产实测：所有 job 都落在 8 天内 → 每晚 cleanup 恒定 `deletable_jobs=0`，
 * 即「每店保留最近 N 次」这个空间上界**从未生效**，N 等于没配。
 * 并集才是「只保留最近 N 次」的直觉语义：超出的立刻删，同时超 30 天的一律删（兜底）。
 * `retentionDays=0` 表示**关闭时间兜底**（不是「0 天前全删」），故 SQL 里要显式判 `$2 > 0`。
 *
 * ### 为什么先算计划再分批删
 * 窗口函数只能算一次。若把它塞进 `while(true)` 的每批删除里，几万 job 时每批都要全表排序。
 * 正确做法：先用一次排名查询拿到「待删 job id 列表」，再按 `scan_job_id = ANY(...)` 分批删。
 */

/** 留存策略参数 */
export interface ScanResultRetentionPolicy {
  /** 每店铺保留的最近扫描次数（按终态 job 的 finished_at 倒序） */
  keepJobs: number;
  /** 时间兜底：finished_at 早于 N 天的 job 一律可删（0 = 关闭该兜底，不是全删） */
  retentionDays: number;
}

/** 默认策略：保留最近 3 次，时间兜底 30 天 */
export const SCAN_RESULT_RETENTION_DEFAULTS: ScanResultRetentionPolicy = {
  keepJobs: 3,
  retentionDays: 30,
};

/** N 的下限：1 仍可用，但失去「上一次」对照，排查时不建议 */
export const SCAN_RESULT_KEEP_JOBS_MIN = 1;
/** N 的上限：再大就失去空间上界意义 */
export const SCAN_RESULT_KEEP_JOBS_MAX = 50;
/** 时间兜底上限（避免配置成天文数字把清理完全关死而不自知） */
export const SCAN_RESULT_RETENTION_DAYS_MAX = 365;

/**
 * staging 表清单（一行只依赖 scan_task_attempt，删除时必须经 attempt → task → job 关联）。
 */
export const STAGING_TABLES = [
  "stg_product",
  "stg_media_image_product",
  "stg_media_image_file",
  "stg_collection",
  "stg_article",
] as const;

/**
 * scan_result 表删除顺序：先 usage（对 target 有复合外键），再 target。
 * 顺序不可颠倒，否则触发外键约束失败。
 */
export const SCAN_RESULT_TABLES_DELETE_ORDER = [
  "scan_result_usage",
  "scan_result_target",
] as const;

/**
 * 归一化留存策略：缺省走默认值，越界做 clamp（清理任务宁可少删也不能多删）。
 *
 * @param input 原始配置（通常来自 env，可能是 undefined/null/NaN）
 * @returns 合法策略
 */
export function resolveScanResultRetentionPolicy(input: {
  keepJobs?: number | null;
  retentionDays?: number | null;
}): ScanResultRetentionPolicy {
  const rawKeep = input.keepJobs;
  const keepJobs = Number.isFinite(rawKeep)
    ? Math.min(
        SCAN_RESULT_KEEP_JOBS_MAX,
        Math.max(SCAN_RESULT_KEEP_JOBS_MIN, Math.trunc(rawKeep as number)),
      )
    : SCAN_RESULT_RETENTION_DEFAULTS.keepJobs;

  const rawDays = input.retentionDays;
  const retentionDays = Number.isFinite(rawDays)
    ? Math.min(
        SCAN_RESULT_RETENTION_DAYS_MAX,
        Math.max(0, Math.trunc(rawDays as number)),
      )
    : SCAN_RESULT_RETENTION_DEFAULTS.retentionDays;

  return { keepJobs, retentionDays };
}

/**
 * 「待删 scan_job」排名查询。
 *
 * 参数：`$1 = keepJobs (int)`，`$2 = retentionDays (int，0 表示关闭时间兜底)`。
 * 返回列：`id`、`shop_id`、`finished_at`（按 finished_at 升序，便于日志与测试稳定）。
 *
 * 条件结构：
 * ```sql
 * publish_status = 'PUBLISHED'
 *   AND ( rn > $1                                       -- 上界一：超出最近 N 次
 *      OR ($2::int > 0 AND finished_at < NOW() - ...) )  -- 上界二：超过 N 天（0 = 关闭）
 * ```
 * 两个上界是 OR：任一成立即删。改成 AND 会让配额被时窗完全压制（生产实测恒为 0 行）。
 *
 * 注意：`publish_status` 过滤必须放在**排名之后**。若塞进 CTE 的 WHERE，
 * 「最近 N 个 job」就变成「最近 N 个已发布 job」，PENDING 的 job 不占名额，
 * 会把刚发布失败、还在等重试的 job 的对照组挤掉。
 */
export function buildDeletableScanJobPlanSql(): string {
  return `
    WITH terminal_jobs AS (
      SELECT
        id,
        shop_id,
        publish_status,
        finished_at,
        ROW_NUMBER() OVER (
          PARTITION BY shop_id
          ORDER BY finished_at DESC, id DESC
        ) AS rn
      FROM scan_job
      WHERE status IN ('SUCCESS', 'PARTIAL_SUCCESS', 'FAILED')
        AND finished_at IS NOT NULL
    )
    SELECT id, shop_id, finished_at
    FROM terminal_jobs
    WHERE publish_status = 'PUBLISHED'
      AND (
        rn > $1
        OR ($2::int > 0 AND finished_at < NOW() - make_interval(days => $2::int))
      )
    ORDER BY finished_at ASC
  `;
}

/**
 * 「永久不可删」的积压统计：终态、已超出上界（超出最近 N 次 **或** 超过时间兜底窗口）、
 * 但 publish_status 不是 PUBLISHED 的 job。
 *
 * ### 为什么要单独统计
 * 按上面的条件，`publish_status='PUBLISHED'` 是硬条件，所以这类 job 的
 * scan_result / stg_* **永远不会被清理**：
 * publish 只在扫描结束时入队一次（BullMQ 重试耗尽后没有任何重排路径），
 * 所以一次发布失败就意味着这批中间产物永久驻留。
 * 这不是空间上界的主项（生产实测 63 个 job 里 6 个 PENDING），但必须让它可见 ——
 * 否则「N 次配额 = 空间上界」的结论在发布反复失败的店铺上不成立。
 *
 * 参数与 `buildDeletableScanJobPlanSql` 相同：`$1 = keepJobs`，`$2 = retentionDays`。
 * 返回列：`jobs`（job 数）、`shops`（店铺数）。
 */
export function buildPendingPublishBacklogSql(): string {
  return `
    WITH terminal_jobs AS (
      SELECT
        id,
        shop_id,
        publish_status,
        finished_at,
        ROW_NUMBER() OVER (
          PARTITION BY shop_id
          ORDER BY finished_at DESC, id DESC
        ) AS rn
      FROM scan_job
      WHERE status IN ('SUCCESS', 'PARTIAL_SUCCESS', 'FAILED')
        AND finished_at IS NOT NULL
    )
    SELECT count(*)::int AS jobs, count(DISTINCT shop_id)::int AS shops
    FROM terminal_jobs
    WHERE publish_status <> 'PUBLISHED'
      AND (
        rn > $1
        OR ($2::int > 0 AND finished_at < NOW() - make_interval(days => $2::int))
      )
  `;
}

/**
 * scan_result_* 的删除谓词。
 *
 * 参数：`$1 = job id 的 JSON 数组字符串`（如 `["a","b"]`）。
 * 用 JSON 而非 PG 数组字面量，是为了只占一个占位符、避免数组序列化差异，
 * 且能直接在 PGlite 里用同一个字符串复跑。
 */
export function buildScanResultDeletePredicate(): string {
  return `scan_job_id = ANY(ARRAY(SELECT json_array_elements_text($1::json)))`;
}

/**
 * stg_* 的删除谓词：经 attempt → task → job 关联到待删 job。
 *
 * 参数同 `buildScanResultDeletePredicate`（`$1` = job id 的 JSON 数组字符串）。
 * 仍要求 attempt 自身已终结（SUCCESS/FAILED），确保不会碰在飞 attempt 的 staging 行；
 * job 已终结时其 attempt 理论上都已终结，这里的条件只是防御性双保险。
 */
export function buildStagingDeletePredicate(): string {
  return `scan_task_attempt_id IN (
      SELECT sta.id
      FROM scan_task_attempt sta
      JOIN scan_task st ON st.id = sta.scan_task_id
      WHERE st.scan_job_id = ANY(ARRAY(SELECT json_array_elements_text($1::json)))
        AND sta.status IN ('SUCCESS', 'FAILED')
    )`;
}

/**
 * 把 id 列表切成固定大小的块。
 *
 * @param ids   待删 job id
 * @param size  每块大小（必须 > 0）
 * @returns 分块后的二维数组
 */
export function chunkIds(ids: readonly string[], size: number): string[][] {
  if (!Number.isFinite(size) || size <= 0) {
    throw new Error(`chunkIds: size must be a positive number, got ${String(size)}`);
  }

  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += size) {
    chunks.push(ids.slice(i, i + size));
  }
  return chunks;
}
