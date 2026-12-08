/**
 * File: server/utils/chunked-transaction.ts
 * Purpose: 提供数组分块、按权重分块、显式超时事务封装, 以及事务超时的自适应重试。
 *
 * 背景: Prisma 交互式事务默认 5s 超时, 长时间批量写入会抛
 * "Transaction already closed: A query cannot be executed on an expired transaction",
 * 导致整批失败而非变慢。批量落库场景应按块提交, 并显式抬高单块超时。
 *
 * 关键教训: 仅按"记录条数"切块并不足以约束单块耗时 —— 单条记录的 SQL 往返次数
 * 随数据形状剧烈波动(如商品携带的图片数)。因此本文件额外提供:
 *   1) `chunkByWeight`  按估算的 SQL 往返次数(权重)切块, 而非按条数;
 *   2) `runBatchesWithTimeoutSplit` 遇到事务过期时把当前块二分重试,
 *      使写入在库延迟抖动时仍能收敛, 而不是整批失败。
 */
import type { Prisma } from "@prisma/client";
import prisma from "../db/prisma.server";

/** 单块事务处理时长上限(毫秒), 远高于默认 5s */
export const CHUNKED_TX_TIMEOUT_MS = 30_000;

/** 事务排队等待连接的上限(毫秒) */
export const CHUNKED_TX_MAX_WAIT_MS = 10_000;

/**
 * 单资源(商品/集合)收敛事务的超时上限(毫秒)。
 *
 * 由来: 增量扫描按"一个资源一个事务"提交，而旧版 `convergeProduct` 的单商品往返次数
 * 由该商品携带的图片数决定 —— 每张图两次 upsert，再对每个 target 做 candidate upsert
 * 与投影重建，200 张图约 600 次以上往返。生产库(Railway 内网)单次往返远慢于本机，
 * Prisma 交互式事务默认 5s 必然被打穿:
 * 2026-12-08 生产日志 err.code=P2028 / err.meta.timeout=5000 / err.meta.timeTaken=5153，
 * 25 个商品 × 200 图全部重试 5 次后进入 FAILED。
 *
 * 2026-12-08 批量写重构后，`convergeProduct` 已把往返压成固定约 24 次(与图片数无关，
 * 实测 193 张图 23 次)，60s 因此不再是"救命超时"，而只是库延迟抖动、单条批量 SQL
 * 体积偏大时的兜底。若再次出现 P2028，先看日志里停在哪个语句，再按数据形状处理。
 *
 * 取值: 保持 60s（本地 193 图整轮约 0.5s，留足 100 倍余量）。
 */
export const CONVERGE_TX_TIMEOUT_MS = 60_000;

/**
 * 单资源收敛事务排队等待连接的上限(毫秒)。
 * 连接池自身 connectionTimeoutMillis 为 5s, 此处只覆盖 Prisma 默认 2s 到 5s 之间的排队段。
 */
export const CONVERGE_TX_MAX_WAIT_MS = 10_000;

/**
 * 将数组按固定大小切分为若干块。
 * size <= 0 时直接返回整数组, 避免死循环。
 */
export function chunkArray<T>(items: readonly T[], size: number): T[][] {
  if (size <= 0 || items.length <= size) {
    return items.length > 0 ? [[...items]] : [];
  }

  const batches: T[][] = [];
  for (let start = 0; start < items.length; start += size) {
    batches.push(items.slice(start, start + size));
  }

  return batches;
}

/**
 * 按权重切块: 保证单块内所有元素的权重之和不超过 budget。
 *
 * 用途: 单块事务的真实耗时取决于内部串行 SQL 往返次数, 而往返次数随数据形状变化
 * (例如一个商品带 3 张图还是 30 张图, 收敛开销相差 10 倍)。按权重切块可以把
 * "单块往返次数"控制在预算内, 而不是赌平均情况。
 *
 * 说明:
 * - 单条元素权重超过 budget 时仍会单独成块(否则会死循环), 由调用方的超时重试兜底;
 * - 权重 <= 0 时按 1 计, 避免零权重元素被无限塞入同一块。
 */
export function chunkByWeight<T>(
  items: readonly T[],
  budget: number,
  weightOf: (item: T) => number,
): T[][] {
  const batches: T[][] = [];
  let current: T[] = [];
  let currentWeight = 0;

  for (const item of items) {
    const weight = Math.max(1, Math.ceil(weightOf(item)));

    if (current.length > 0 && currentWeight + weight > budget) {
      batches.push(current);
      current = [];
      currentWeight = 0;
    }

    current.push(item);
    currentWeight += weight;
  }

  if (current.length > 0) {
    batches.push(current);
  }

  return batches;
}

/** Prisma "事务已过期/已关闭"类错误的错误码(P2028: Transaction API error) */
const TRANSACTION_EXPIRED_CODES = new Set(["P2028"]);

/** 兜底的消息特征: 不同 Prisma 版本对同一错误的文案不一致, 需同时匹配 */
const TRANSACTION_EXPIRED_MESSAGE_PATTERNS = [
  "expired transaction",
  "Transaction already closed",
  "Transaction API error",
];

/**
 * 判断错误是否是"事务已过期"类错误。
 * 这类错误意味着整块写入已回滚, 缩短单块工作量后重试是安全的(写操作均为幂等 upsert)。
 */
export function isTransactionExpiredError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }

  const code = (error as { code?: unknown }).code;
  if (typeof code === "string" && TRANSACTION_EXPIRED_CODES.has(code)) {
    return true;
  }

  const message = (error as { message?: unknown }).message;
  if (typeof message !== "string") {
    return false;
  }

  return TRANSACTION_EXPIRED_MESSAGE_PATTERNS.some((pattern) =>
    message.includes(pattern),
  );
}

export interface BatchSplitInfo {
  /** 触发二分的原块大小 */
  originalSize: number;
  /** 二分后两块的大小 */
  splitSizes: [number, number];
}

/**
 * 依次执行若干批次, 某批次抛"事务已过期"时把该批次二分后重试。
 *
 * 语义:
 * - 每批次的 `run` 自带事务边界(通常内部调用 `withLongTransaction`);
 * - 事务过期 => 该批次已整体回滚, 二分重试不会产生重复数据(前提: `run` 内写入幂等);
 * - 二分到单条仍超时则原样抛出 —— 此时说明单条记录的开销已超过事务上限,
 *   必须从数据形状上解决, 掩盖它只会得到错误的结果。
 */
export async function runBatchesWithTimeoutSplit<T>(
  batches: readonly (readonly T[])[],
  run: (batch: readonly T[]) => Promise<void>,
  options?: { onSplit?: (info: BatchSplitInfo) => void },
): Promise<void> {
  for (const batch of batches) {
    await runBatchWithSplit(batch, run, options);
  }
}

async function runBatchWithSplit<T>(
  batch: readonly T[],
  run: (batch: readonly T[]) => Promise<void>,
  options?: { onSplit?: (info: BatchSplitInfo) => void },
): Promise<void> {
  try {
    await run(batch);
    return;
  } catch (error) {
    if (!isTransactionExpiredError(error) || batch.length <= 1) {
      throw error;
    }

    const mid = Math.ceil(batch.length / 2);
    const left = batch.slice(0, mid);
    const right = batch.slice(mid);

    options?.onSplit?.({
      originalSize: batch.length,
      splitSizes: [left.length, right.length],
    });

    await runBatchWithSplit(left, run, options);
    await runBatchWithSplit(right, run, options);
  }
}

/**
 * 执行带显式超时的交互式事务。
 * 仅用于批量写入场景; 单次事务内的写入条数应由调用方按块控制。
 */
export async function withLongTransaction<T>(
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
  options?: { timeout?: number; maxWait?: number },
): Promise<T> {
  return prisma.$transaction(fn, {
    timeout: options?.timeout ?? CHUNKED_TX_TIMEOUT_MS,
    maxWait: options?.maxWait ?? CHUNKED_TX_MAX_WAIT_MS,
  });
}
