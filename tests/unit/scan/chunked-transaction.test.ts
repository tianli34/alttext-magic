/**
 * File: tests/unit/scan/chunked-transaction.test.ts
 * Purpose: 分块事务工具的回归测试(权重切块 / 事务过期识别 / 超时二分重试)。
 *
 * 覆盖缺陷：扫描发布按"商品数"切块导致单块 SQL 往返次数失控，30s 事务上限被打穿后
 *          整块回滚并抛 "expired transaction"，整批发布失败。
 *          修复后切块依据改为"估算往返次数"，且单块超时可自动二分重试。
 *
 * 说明：prisma.server 被 mock，测试不触达真实数据库。
 */
import { describe, expect, it, vi } from "vitest";
import {
  chunkByWeight,
  isTransactionExpiredError,
  runBatchesWithTimeoutSplit,
} from "../../../server/utils/chunked-transaction";

vi.mock("../../../server/db/prisma.server", () => ({
  default: { $transaction: vi.fn() },
}));

vi.mock("../../../server/utils/logger", () => {
  const noop = () => undefined;
  return {
    logger: { debug: noop, info: noop, warn: noop, error: noop },
    createLogger: () => ({ debug: noop, info: noop, warn: noop, error: noop }),
  };
});

/** 构造 Prisma 风格的"事务已过期"错误 */
function makeExpiredTransactionError(): Error & { code: string } {
  const error = new Error(
    "Transaction API error: A query cannot be executed on an expired transaction.",
  ) as Error & { code: string };
  error.code = "P2028";
  return error;
}

describe("chunkByWeight", () => {
  it("按权重累计切块, 单块权重不超过预算", () => {
    const items = [10, 10, 10, 10, 10];
    const batches = chunkByWeight(items, 25, (item) => item);

    expect(batches).toEqual([[10, 10], [10, 10], [10]]);
    for (const batch of batches) {
      expect(batch.reduce((sum, item) => sum + item, 0)).toBeLessThanOrEqual(25);
    }
  });

  it("单条权重超过预算时单独成块, 不与后续元素合并", () => {
    const batches = chunkByWeight([5, 100, 5], 20, (item) => item);

    expect(batches).toEqual([[5], [100], [5]]);
  });

  it("空数组返回空批次列表", () => {
    expect(chunkByWeight([], 20, () => 1)).toEqual([]);
  });
});

describe("isTransactionExpiredError", () => {
  it("识别 P2028 错误码", () => {
    expect(isTransactionExpiredError(makeExpiredTransactionError())).toBe(true);
  });

  it("识别没有错误码但文案命中的错误", () => {
    expect(
      isTransactionExpiredError(
        new Error(
          "Transaction API error: Transaction already closed: A query cannot be executed on an expired transaction.",
        ),
      ),
    ).toBe(true);
  });

  it("普通业务错误不视为事务过期", () => {
    expect(isTransactionExpiredError(new Error("Unique constraint failed"))).toBe(
      false,
    );
    expect(isTransactionExpiredError("expired transaction")).toBe(false);
    expect(isTransactionExpiredError(null)).toBe(false);
  });
});

describe("runBatchesWithTimeoutSplit", () => {
  it("事务过期时对当前块二分重试, 其余块不受影响", async () => {
    const calls: number[] = [];
    const splits: Array<[number, number]> = [];

    await runBatchesWithTimeoutSplit(
      [[1, 2, 3, 4], [5, 6]],
      async (batch) => {
        calls.push(batch.length);
        // 块大小 > 2 时模拟事务超时, 二分后的小块正常通过
        if (batch.length > 2) {
          throw makeExpiredTransactionError();
        }
      },
      { onSplit: (info) => splits.push(info.splitSizes) },
    );

    expect(calls).toEqual([4, 2, 2, 2]);
    expect(splits).toEqual([[2, 2]]);
  });

  it("单条记录仍超时时原样抛出, 不再重试", async () => {
    await expect(
      runBatchesWithTimeoutSplit([[1]], async () => {
        throw makeExpiredTransactionError();
      }),
    ).rejects.toThrow(/expired transaction/);
  });

  it("非超时错误不触发二分", async () => {
    const calls: number[] = [];

    await expect(
      runBatchesWithTimeoutSplit([[1, 2, 3, 4]], async (batch) => {
        calls.push(batch.length);
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    expect(calls).toEqual([4]);
  });
});
