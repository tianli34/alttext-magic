/**
 * File: tests/unit/webhook/terminal-payload.test.ts
 * Purpose: 锁定「事件进入终态即清空 payload」的写入契约。
 *
 * 为什么重要：webhook_events 体积几乎全在 payload 的 TOAST（生产实测单表 48MB、
 * heap 仅 1.7MB，PRODUCTS_UPDATE 平均 90KB/条）。终态后全项目无任何代码读取原始报文，
 * 若这些 mark* 函数漏掉 payload 置空，表会重新无限膨胀。
 *
 * 这里用 mock 的 prisma 断言 update 入参，无需真实数据库。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const updateMock = vi.hoisted(() => vi.fn(async () => ({})));

vi.mock("../../../server/db/prisma.server", () => ({
  default: { webhookEvent: { update: updateMock } },
}));

vi.mock("../../../server/modules/scan/continuous/debounce.service", () => ({
  tryAcquire: vi.fn(),
  update: vi.fn(),
  consume: vi.fn(),
}));

vi.mock("../../../server/queues/continuous-scan.queue", () => ({
  enqueueDebounceDelayedJob: vi.fn(),
}));

const { markCoalesced, markProcessed, markSkipped } = await import(
  "../../../server/modules/scan/continuous/webhook-event.service"
);

/** 取出唯一一次 update 调用的 data 字段 */
function lastUpdateData(): Record<string, unknown> {
  expect(updateMock).toHaveBeenCalledTimes(1);
  const call = updateMock.mock.calls[0] as unknown as Array<{ data: Record<string, unknown> }>;
  return call[0].data;
}

describe("终态写入必须清空 payload", () => {
  beforeEach(() => {
    updateMock.mockClear();
  });

  it("markProcessed：status=PROCESSED、写 processedAt、payload 置空、保留 resultSummary", async () => {
    await markProcessed("evt-1", { added: 3, total: 10 });

    const data = lastUpdateData();
    expect(data.status).toBe("PROCESSED");
    expect(data.processedAt).toBeInstanceOf(Date);
    expect(data.payload).toEqual({});
    expect(data.resultSummary).toEqual({ added: 3, total: 10 });
  });

  it("markProcessed 不传摘要时不得覆盖原 resultSummary", async () => {
    await markProcessed("evt-2");

    const data = lastUpdateData();
    expect(data.payload).toEqual({});
    expect("resultSummary" in data).toBe(false);
  });

  it("markSkipped：映射为 SKIPPED_*、payload 置空", async () => {
    await markSkipped("evt-3", "NO_IMAGE_CHANGE");

    const data = lastUpdateData();
    expect(data.status).toBe("SKIPPED_NO_IMAGE_CHANGE");
    expect(data.processedAt).toBeInstanceOf(Date);
    expect(data.payload).toEqual({});
  });

  it("markCoalesced：记录合并目标、payload 置空（这批事件永不再处理）", async () => {
    await markCoalesced("evt-4", "evt-5");

    const data = lastUpdateData();
    expect(data.status).toBe("COALESCED");
    expect(data.coalescedIntoEventId).toBe("evt-5");
    expect(data.payload).toEqual({});
  });
});
