/**
 * File: server/modules/storage/watermark.service.ts
 * Purpose: 存储水位估算与扫描准入熔断。
 *
 * ### 为什么不用 df
 * worker 与 web 同容器，但 Postgres 是独立服务（独立卷），容器内 `df` 看不到数据库盘。
 * 只能从库内估算：`pg_database_size(current_database())` + `pg_ls_waldir()`。
 * 434MB 卷对应：85% ≈ 库+WAL 370MB（打 error），95% ≈ 412MB（熔断新增大批量扫描）。
 *
 * ### 状态怎么共享
 * 采样在 worker 进程（每 10 分钟）→ 写 Redis（`ops:storage:watermark`，TTL 6h）；
 * web 侧读同一个键做准入判断，避免每个扫描请求都去打一次 size 查询。
 * 缓存缺失或过期（如 Redis 被清、worker 未起）时，web 侧自己补测一次并回写。
 * 估算失败一律 fail-open：宁可放行扫描，也不能因为监控自身故障把业务关死。
 */

import type { PrismaClient } from "@prisma/client";
import { env } from "../../config/env";
import { queueConnection } from "../../queues/connection";
import { createLogger } from "../../utils/logger";
import { resolveWatermarkLevel, type StorageWatermarkLevel } from "./watermark.policy";

/** 判定逻辑对外从 service 再导出，调用方无需关心 policy 拆分 */
export { resolveWatermarkLevel };
export type { StorageWatermarkLevel };

const log = createLogger({ module: "storage-watermark" });

/** Redis 中保存水位快照的键 */
export const STORAGE_WATERMARK_STATE_KEY = "ops:storage:watermark";

/** 快照 TTL：worker 每 10 分钟刷新一次，6 小时只是兜底 */
const STATE_TTL_SECONDS = 6 * 60 * 60;

/** 快照被视为「新鲜」的最大年龄；超过则读侧自行补测 */
const STATE_MAX_AGE_MS = 60 * 60 * 1000;

const BYTES_PER_MB = 1024 * 1024;

/** 水位快照 */
export interface StorageWatermark {
  /** 当前库体积（字节） */
  databaseBytes: number;
  /** pg_wal 目录体积（字节）；无权限读取时为 0 */
  walBytes: number;
  /** 库 + WAL（字节） */
  totalBytes: number;
  /** 估算分母：卷预算（字节） */
  budgetBytes: number;
  /** 占用百分比（保留 1 位小数） */
  percent: number;
  /** 告警阈值（百分比） */
  warnPercent: number;
  /** 熔断阈值（百分比） */
  blockPercent: number;
  /** 等级 */
  level: StorageWatermarkLevel;
  /** 采样时间（ISO） */
  measuredAt: string;
}

/**
 * 实测当前存储水位。
 *
 * @param client 可选 PrismaClient（默认使用全局单例）
 * @returns 水位快照
 */
export async function measureStorageWatermark(
  client?: PrismaClient,
): Promise<StorageWatermark> {
  // 懒加载单例，避免 web 打包期就把 db 模块拉进无关路径
  const db = client ?? (await import("../../db/prisma.server")).default;

  const dbRows = await db.$queryRaw<Array<{ database_bytes: bigint }>>`
    SELECT pg_database_size(current_database()) AS database_bytes
  `;
  const databaseBytes = Number(dbRows[0]?.database_bytes ?? 0);

  let walBytes = 0;
  try {
    const walRows = await db.$queryRaw<Array<{ wal_bytes: bigint }>>`
      SELECT COALESCE(sum(size), 0) AS wal_bytes FROM pg_ls_waldir()
    `;
    walBytes = Number(walRows[0]?.wal_bytes ?? 0);
  } catch (error: unknown) {
    // 非 superuser / 无 pg_monitor 角色时 pg_ls_waldir 会拒绝访问；
    // 此时退化为「只统计库体积」，并在日志里标明 WAL 未计入。
    log.warn(
      { err: error instanceof Error ? error.message : String(error) },
      "storage-watermark.wal.measure.failed",
    );
  }

  const budgetBytes = Math.round(env.DB_VOLUME_BUDGET_MB * BYTES_PER_MB);
  const totalBytes = databaseBytes + walBytes;
  const percent =
    budgetBytes > 0 ? Math.round((totalBytes / budgetBytes) * 1000) / 10 : 0;

  return {
    databaseBytes,
    walBytes,
    totalBytes,
    budgetBytes,
    percent,
    warnPercent: env.DB_WATERMARK_WARN_PCT,
    blockPercent: env.DB_WATERMARK_BLOCK_PCT,
    level: resolveWatermarkLevel(
      percent,
      env.DB_WATERMARK_WARN_PCT,
      env.DB_WATERMARK_BLOCK_PCT,
    ),
    measuredAt: new Date().toISOString(),
  };
}

/**
 * 把水位快照写入 Redis，供 web 侧准入判断读取。
 *
 * @param watermark 水位快照
 */
export async function publishStorageWatermark(
  watermark: StorageWatermark,
): Promise<void> {
  await queueConnection.set(
    STORAGE_WATERMARK_STATE_KEY,
    JSON.stringify(watermark),
    "EX",
    STATE_TTL_SECONDS,
  );
}

/**
 * 读取 Redis 中的水位快照。
 *
 * @returns 快照；键不存在或解析失败时返回 null
 */
export async function getStorageWatermarkState(): Promise<StorageWatermark | null> {
  try {
    const raw = await queueConnection.get(STORAGE_WATERMARK_STATE_KEY);
    if (!raw) return null;

    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      typeof (parsed as StorageWatermark).percent !== "number" ||
      typeof (parsed as StorageWatermark).measuredAt !== "string"
    ) {
      return null;
    }
    return parsed as StorageWatermark;
  } catch (error: unknown) {
    log.warn(
      { err: error instanceof Error ? error.message : String(error) },
      "storage-watermark.state.read.failed",
    );
    return null;
  }
}

/**
 * 采样一次水位：实测 → 写 Redis → 按等级打日志。
 *
 * @param client 可选 PrismaClient
 * @returns 水位快照；测量失败时抛错（由调用方决定如何处理）
 */
export async function sampleStorageWatermark(
  client?: PrismaClient,
): Promise<StorageWatermark> {
  const watermark = await measureStorageWatermark(client);
  await publishStorageWatermark(watermark);

  const payload = {
    percent: watermark.percent,
    total_mb: Math.round(watermark.totalBytes / BYTES_PER_MB),
    database_mb: Math.round(watermark.databaseBytes / BYTES_PER_MB),
    wal_mb: Math.round(watermark.walBytes / BYTES_PER_MB),
    budget_mb: Math.round(watermark.budgetBytes / BYTES_PER_MB),
    warn_percent: watermark.warnPercent,
    block_percent: watermark.blockPercent,
  };

  if (watermark.level === "block") {
    log.error(payload, "storage-watermark.block");
  } else if (watermark.level === "warn") {
    log.error(payload, "storage-watermark.warn");
  } else {
    log.info(payload, "storage-watermark.ok");
  }

  return watermark;
}

/**
 * 扫描准入判断：当前水位是否已熔断「新增大批量扫描」。
 *
 * 读 Redis 快照；快照缺失或过期则现场补测并回写。任何异常都 fail-open。
 *
 * @returns blocked 是否熔断；watermark 参与判断的快照（未知时为 null）
 */
export async function checkScanAdmission(): Promise<{
  blocked: boolean;
  watermark: StorageWatermark | null;
}> {
  try {
    const cached = await getStorageWatermarkState();
    const cacheAge = cached ? Date.now() - Date.parse(cached.measuredAt) : Number.NaN;
    const cacheFresh = Number.isFinite(cacheAge) && cacheAge >= 0 && cacheAge <= STATE_MAX_AGE_MS;

    const watermark = cacheFresh && cached ? cached : await measureStorageWatermark();
    if (!cacheFresh) {
      // 补测后回写，避免并发请求各自打一次 size 查询
      await publishStorageWatermark(watermark).catch(() => undefined);
    }

    if (watermark.level === "block") {
      log.error(
        {
          percent: watermark.percent,
          total_mb: Math.round(watermark.totalBytes / BYTES_PER_MB),
          budget_mb: Math.round(watermark.budgetBytes / BYTES_PER_MB),
        },
        "storage-watermark.admission.blocked",
      );
    }

    return { blocked: watermark.level === "block", watermark };
  } catch (error: unknown) {
    log.warn(
      { err: error instanceof Error ? error.message : String(error) },
      "storage-watermark.admission.check.failed",
    );
    return { blocked: false, watermark: null };
  }
}
