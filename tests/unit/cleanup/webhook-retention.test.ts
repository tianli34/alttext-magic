/**
 * File: tests/unit/cleanup/webhook-retention.test.ts
 * Purpose: WebhookEvent 留存策略的纯逻辑单测。
 *
 * 覆盖点：
 *   - 留存天数归一化（默认 2 / clamp 1..30 / NaN）
 *   - 删除谓词必须带 `OR status = 'COALESCED'`（旧实现只写 processed_at IS NOT NULL，
 *     导致 2,332 条被合并事件永久驻留）
 *   - 删除谓词绝不能出现在 PENDING / PROCESSING / FAILED 分支
 *   - backlog 统计只做统计，不含 DELETE
 *   - 终态 payload 占位值必须是空对象（NOT NULL 的 Json 列不能写 null）
 *
 * SQL 是否真能筛对行由 scripts/verify-webhook-retention.pglite.ts 用 PGlite 验证。
 */
import { describe, expect, it } from "vitest";
import {
  EMPTY_WEBHOOK_PAYLOAD,
  WEBHOOK_EVENT_DELETE_BATCH_SIZE,
  WEBHOOK_EVENT_RETENTION_DEFAULT_DAYS,
  WEBHOOK_EVENT_RETENTION_MAX_DAYS,
  buildWebhookRetentionWhereSql,
  buildWebhookStaleBacklogSql,
  resolveWebhookRetentionDays,
} from "../../../worker/jobs/cleanup/webhook-retention";

describe("resolveWebhookRetentionDays", () => {
  it("未配置时回落到 2 天（前端窗口 24 小时的一倍余量）", () => {
    expect(resolveWebhookRetentionDays()).toBe(WEBHOOK_EVENT_RETENTION_DEFAULT_DAYS);
    expect(resolveWebhookRetentionDays(null)).toBe(2);
    expect(resolveWebhookRetentionDays(Number.NaN)).toBe(2);
  });

  it("越界时 clamp 到 1..30，避免配置成 0 把当天事件删掉", () => {
    expect(resolveWebhookRetentionDays(0)).toBe(1);
    expect(resolveWebhookRetentionDays(-3)).toBe(1);
    expect(resolveWebhookRetentionDays(9999)).toBe(WEBHOOK_EVENT_RETENTION_MAX_DAYS);
  });

  it("小数向下取整", () => {
    expect(resolveWebhookRetentionDays(2.9)).toBe(2);
  });
});

describe("buildWebhookRetentionWhereSql", () => {
  const sql = buildWebhookRetentionWhereSql();

  it("删除条件是「已有 processed_at 或已被合并」", () => {
    expect(sql).toContain("processed_at IS NOT NULL");
    expect(sql).toContain("status = 'COALESCED'");
    // 两者必须是 OR：交集会让 COALESCED（processed_at 恒为 NULL）永远删不掉
    expect(sql).toMatch(/processed_at IS NOT NULL\s+OR status = 'COALESCED'/);
  });

  it("时间窗走位置参数 $1，且用 make_interval 而不是字符串拼接", () => {
    expect(sql).toContain("created_at < NOW() - make_interval(days => $1)");
  });

  it("不得把未终结状态纳入删除条件", () => {
    expect(sql).not.toContain("'PENDING'");
    expect(sql).not.toContain("'PROCESSING'");
    expect(sql).not.toContain("'FAILED'");
  });
});

describe("buildWebhookStaleBacklogSql", () => {
  const sql = buildWebhookStaleBacklogSql();

  it("统计超期未终结的 PENDING / PROCESSING / FAILED", () => {
    expect(sql).toContain("'PENDING'");
    expect(sql).toContain("'PROCESSING'");
    expect(sql).toContain("'FAILED'");
    expect(sql).toContain("count(*) FILTER");
    expect(sql).toContain("make_interval(days => $1)");
  });

  it("只做统计，不含任何 DELETE", () => {
    expect(sql.toUpperCase()).not.toContain("DELETE");
  });
});

describe("EMPTY_WEBHOOK_PAYLOAD", () => {
  it("是空对象而不是 null —— payload 列 NOT NULL", () => {
    expect(EMPTY_WEBHOOK_PAYLOAD).toEqual({});
    expect(EMPTY_WEBHOOK_PAYLOAD).not.toBeNull();
  });
});

describe("WEBHOOK_EVENT_DELETE_BATCH_SIZE", () => {
  it("批量上限为正整数，避免一次删空触发长事务", () => {
    expect(WEBHOOK_EVENT_DELETE_BATCH_SIZE).toBeGreaterThan(0);
    expect(Number.isInteger(WEBHOOK_EVENT_DELETE_BATCH_SIZE)).toBe(true);
  });
});
