/**
 * File: server/utils/chunked-transaction.ts
 * Purpose: 提供数组分块与"显式超时事务"封装。
 *
 * 背景: Prisma 交互式事务默认 5s 超时, 长时间批量写入会抛
 * "Transaction already closed: A query cannot be executed on an expired transaction",
 * 导致整批失败而非变慢。批量落库场景应按块提交, 并显式抬高单块超时。
 */
import type { Prisma } from "@prisma/client";
import prisma from "../db/prisma.server";

/** 单块事务处理时长上限(毫秒), 远高于默认 5s */
export const CHUNKED_TX_TIMEOUT_MS = 30_000;

/** 事务排队等待连接的上限(毫秒) */
export const CHUNKED_TX_MAX_WAIT_MS = 10_000;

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
