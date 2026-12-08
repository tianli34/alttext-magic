/**
 * File: worker/jobs/cleanup/cleanupStaging.ts
 * Purpose: 清理扫描的中间产物 —— staging 表（stg_*）与 scan_result_* 表。
 *
 * ### 留存上界（2026-12 磁盘写满事故后的结构性修复）
 * 旧实现只有「7 天时间窗口」这一个条件，没有行数/次数上界：一家高频扫描的店铺
 * 可以把 434MB 的卷堆满（实测 scan_result_* 58MB + stg_* 39MB）。
 * 现为「两个硬条件 + 两个上界取并集」：
 *   已终结 AND publish_status='PUBLISHED'
 *   AND ( 不在同店铺最近 N 个终态 job 之内 OR 已超过 retentionDays 天 )
 * N 由 `SCAN_RESULT_KEEP_JOBS` 配置（默认 3），retentionDays 由
 * `SCAN_RESULT_RETENTION_DAYS` 配置（默认 30，0 = 关闭时间兜底）。
 *
 * ### 为什么两个上界是并集（2026-12-08 修正）
 * 早期写成三条件交集，结果「超出最近 N 次」还要同时「超过 30 天」才删。
 * 生产所有 job 都在 8 天内 → 每晚 cleanup 恒定 deletable_jobs=0，配额从未生效。
 * 并集才是「只保留最近 N 次」的语义：超出的立即删，超 30 天的一律删（兜底）。
 *
 * ### 为什么必须带 publish_status='PUBLISHED'
 * publish 是唯一消费 scan_result_* 的环节，且只按 scanJobId 读。发布失败（PENDING）的 job
 * 若因超出最近 N 次被删，就永远无法重试发布。旧实现完全没有这个条件，是既存隐患。
 *
 * ### 执行策略（避免几万 job 时拖死数据库）
 * 1. 先用一次窗口函数查询算出「待删 job id 列表」（计划阶段，全表只排序一次）；
 * 2. 再按 `scan_job_id = ANY(...)` 把 id 分块，每块内按 LIMIT 1000 循环删，
 *    避免长事务与大 WAL 峰值（卷只有 434MB，max_wal_size 已下调到 128MB）；
 * 3. stg_* 经 attempt → task → job 关联到同一批 job，保证两份数据同步收敛。
 *
 * 注意：删 scan_result_* 不破外键 —— Shop.lastPublishedScanJobId / AltTarget.lastPublishedScanJobId
 * 等指向的是 scan_job 行（scan_job 本身永不清理），不是 scan_result 行。
 */

import type { PrismaClient } from "@prisma/client";
import { env } from "../../../server/config/env.js";
import { createLogger } from "../../../server/utils/logger.js";
import {
  STAGING_TABLES,
  SCAN_RESULT_TABLES_DELETE_ORDER,
  buildDeletableScanJobPlanSql,
  buildPendingPublishBacklogSql,
  buildScanResultDeletePredicate,
  buildStagingDeletePredicate,
  chunkIds,
  resolveScanResultRetentionPolicy,
} from "./scan-result-retention.js";

const log = createLogger({ module: "cleanup-staging" });

/** 每条 DELETE 语句删除的行数上限（避免长事务 / WAL 峰值） */
const BATCH_SIZE = 1000;

/** 单条 DELETE 里携带的 job id 数量（控制 `= ANY(...)` 的扫描宽度） */
const JOB_CHUNK_SIZE = 50;

/** 单次子任务执行结果 */
export interface CleanupResult {
  /** 子任务名称 */
  task: string;
  /** 总删除行数 */
  deleted_rows: number;
  /** 执行耗时（毫秒） */
  duration_ms: number;
  /** 本次判定为可删的 scan_job 数（计划阶段结果） */
  deletable_jobs?: number;
}

/**
 * 对指定表执行基于条件的批量删除，每批最多 BATCH_SIZE 行。
 *
 * @param client   PrismaClient 实例
 * @param table    目标表名
 * @param whereSql WHERE 子句（不含 WHERE 关键字，参数用 $1 占位）
 * @param params   位置参数（与 whereSql 中的 $n 对应）
 * @returns 该表累计删除行数
 */
async function batchDelete(
  client: PrismaClient,
  table: string,
  whereSql: string,
  params: readonly unknown[],
): Promise<number> {
  let totalDeleted = 0;

  while (true) {
    // 表名与条件无法参数化，只能拼字符串；参数值仍走位置参数绑定
    const result = await client.$executeRawUnsafe(
      `DELETE FROM ${table} WHERE id IN (
        SELECT id FROM ${table} WHERE ${whereSql} LIMIT ${BATCH_SIZE}
      )`,
      ...params,
    );
    totalDeleted += result;
    if (result < BATCH_SIZE) break;
  }

  return totalDeleted;
}

/** 计划阶段查出的待删 job */
interface DeletableJobRow {
  id: string;
  shop_id: string;
  finished_at: Date;
}

/**
 * 清理 staging 表与 scan_result_* 表中「超出每店最近 N 次」的历史扫描产物。
 *
 * ### 计划阶段（一次）
 * ```sql
 * WITH terminal_jobs AS (
 *   SELECT id, shop_id, publish_status, finished_at,
 *          ROW_NUMBER() OVER (PARTITION BY shop_id ORDER BY finished_at DESC, id DESC) AS rn
 *   FROM scan_job WHERE status IN (...) AND finished_at IS NOT NULL
 * )
 * SELECT id, shop_id, finished_at FROM terminal_jobs
 * WHERE publish_status = 'PUBLISHED'
 *   AND ( rn > :keepJobs
 *      OR (:retentionDays > 0 AND finished_at < NOW() - make_interval(days => :retentionDays)) )
 * ```
 *
 * ### 执行阶段（分块 × 分批）
 * 每块 job id 依次清理：stg_* → scan_result_usage → scan_result_target。
 *
 * @param client PrismaClient 实例
 * @returns 删除行数与耗时
 */
export async function cleanupStaging(client: PrismaClient): Promise<CleanupResult> {
  const start = Date.now();
  const policy = resolveScanResultRetentionPolicy({
    keepJobs: env.SCAN_RESULT_KEEP_JOBS,
    retentionDays: env.SCAN_RESULT_RETENTION_DAYS,
  });

  // ---- 计划阶段：一次排名，得到待删 job id 列表 ----
  const jobs = await client.$queryRawUnsafe<DeletableJobRow[]>(
    buildDeletableScanJobPlanSql(),
    policy.keepJobs,
    policy.retentionDays,
  );

  const deletableJobs = jobs.length;
  const affectedShops = new Set(jobs.map((job) => job.shop_id)).size;

  log.info(
    {
      keep_jobs: policy.keepJobs,
      retention_days: policy.retentionDays,
      deletable_jobs: deletableJobs,
      affected_shops: affectedShops,
      summary:
        policy.retentionDays > 0
          ? `将清理 ${deletableJobs} 个 job 的扫描结果（每店保留最近 ${policy.keepJobs} 次，或 finished_at 早于 ${policy.retentionDays} 天）`
          : `将清理 ${deletableJobs} 个 job 的扫描结果（每店保留最近 ${policy.keepJobs} 次，时间兜底已关闭）`,
    },
    "cleanup-staging.plan.computed",
  );

  // ---- 观测：统计「永不清理」的未发布积压（不参与删除，仅告警）----
  // 这类 job 已超出上界（超出最近 N 次 或 超过时间兜底窗口），但 publish_status 不是 PUBLISHED，
  // 按上面的条件其 scan_result / stg_* 会永久驻留，需人工判断是否补发布或人工清理。
  const backlogRows = await client.$queryRawUnsafe<Array<{ jobs: number; shops: number }>>(
    buildPendingPublishBacklogSql(),
    policy.keepJobs,
    policy.retentionDays,
  );
  const backlog = backlogRows[0];
  if (backlog && backlog.jobs > 0) {
    log.warn(
      {
        jobs: backlog.jobs,
        shops: backlog.shops,
        keep_jobs: policy.keepJobs,
        retention_days: policy.retentionDays,
      },
      "cleanup-staging.pending-backlog",
    );
  }

  if (deletableJobs === 0) {
    const duration_ms = Date.now() - start;
    log.info({ deleted_rows: 0, duration_ms }, "cleanup-staging.done");
    return { task: "cleanupStaging", deleted_rows: 0, duration_ms, deletable_jobs: 0 };
  }

  // ---- 执行阶段：按 job id 分块删除 ----
  let totalDeleted = 0;
  const chunks = chunkIds(
    jobs.map((job) => job.id),
    JOB_CHUNK_SIZE,
  );

  for (let index = 0; index < chunks.length; index += 1) {
    const chunk = chunks[index];
    const params = [JSON.stringify(chunk)];

    // staging 表：经 attempt → task → job 关联
    for (const table of STAGING_TABLES) {
      const deleted = await batchDelete(client, table, buildStagingDeletePredicate(), params);
      if (deleted > 0) {
        log.info({ table, deleted_rows: deleted, chunk: index + 1 }, "cleanup-staging.table.done");
      }
      totalDeleted += deleted;
    }

    // scan_result：先 usage（外键依赖 target）再 target
    for (const table of SCAN_RESULT_TABLES_DELETE_ORDER) {
      const deleted = await batchDelete(client, table, buildScanResultDeletePredicate(), params);
      if (deleted > 0) {
        log.info({ table, deleted_rows: deleted, chunk: index + 1 }, "cleanup-staging.table.done");
      }
      totalDeleted += deleted;
    }
  }

  const duration_ms = Date.now() - start;
  log.info(
    {
      deleted_rows: totalDeleted,
      deletable_jobs: deletableJobs,
      chunks: chunks.length,
      duration_ms,
    },
    "cleanup-staging.done",
  );
  return { task: "cleanupStaging", deleted_rows: totalDeleted, duration_ms, deletable_jobs: deletableJobs };
}
