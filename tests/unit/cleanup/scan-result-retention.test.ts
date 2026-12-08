/**
 * File: tests/unit/cleanup/scan-result-retention.test.ts
 * Purpose: 扫描结果留存策略与存储水位阈值的纯逻辑单测。
 *
 * 覆盖点：
 *   - N 的归一化（默认值 / 上下限 clamp / NaN）
 *   - 分块（整除、余数、空列表、非法 size）
 *   - 计划 SQL 的三条件交集：publish_status 过滤必须在排名**之后**（否则 PENDING job 不占名额）
 *   - 删除谓词只用一个 JSON 参数，且 stg_* 经 attempt → task → job 关联
 *   - 水位阈值边界：85% 起告警、95% 起熔断
 *
 * 说明：SQL 是否真能筛对行由 scripts/verify-scan-result-retention.pglite.ts 用 PGlite 验证，
 * 这里只锁定「文本契约」，防止后续改动把条件写丢或把过滤挪错位置。
 */
import { describe, expect, it } from "vitest";
import {
  SCAN_RESULT_KEEP_JOBS_MAX,
  SCAN_RESULT_RETENTION_DAYS_MAX,
  SCAN_RESULT_RETENTION_DEFAULTS,
  buildDeletableScanJobPlanSql,
  buildPendingPublishBacklogSql,
  buildScanResultDeletePredicate,
  buildStagingDeletePredicate,
  chunkIds,
  resolveScanResultRetentionPolicy,
} from "../../../worker/jobs/cleanup/scan-result-retention";
import { resolveWatermarkLevel } from "../../../server/modules/storage/watermark.policy";

describe("resolveScanResultRetentionPolicy", () => {
  it("缺省时回落到默认策略（保留 3 次 / 30 天）", () => {
    expect(resolveScanResultRetentionPolicy({})).toEqual(SCAN_RESULT_RETENTION_DEFAULTS);
    expect(resolveScanResultRetentionPolicy({ keepJobs: null, retentionDays: null })).toEqual({
      keepJobs: 3,
      retentionDays: 30,
    });
  });

  it("N 越界时按上下限 clamp，绝不小于 1", () => {
    expect(resolveScanResultRetentionPolicy({ keepJobs: 0 }).keepJobs).toBe(1);
    expect(resolveScanResultRetentionPolicy({ keepJobs: -5 }).keepJobs).toBe(1);
    expect(resolveScanResultRetentionPolicy({ keepJobs: 9999 }).keepJobs).toBe(
      SCAN_RESULT_KEEP_JOBS_MAX,
    );
  });

  it("retentionDays 允许 0（验证/紧急回收），但不接受负数与天文数字", () => {
    expect(resolveScanResultRetentionPolicy({ retentionDays: 0 }).retentionDays).toBe(0);
    expect(resolveScanResultRetentionPolicy({ retentionDays: -1 }).retentionDays).toBe(0);
    expect(resolveScanResultRetentionPolicy({ retentionDays: 10_000 }).retentionDays).toBe(
      SCAN_RESULT_RETENTION_DAYS_MAX,
    );
  });

  it("NaN 视为未配置", () => {
    expect(resolveScanResultRetentionPolicy({ keepJobs: Number.NaN }).keepJobs).toBe(3);
    expect(resolveScanResultRetentionPolicy({ retentionDays: Number.NaN }).retentionDays).toBe(30);
  });

  it("小数向下取整（不会因为 2.9 变成 3.9 个 job 的歧义）", () => {
    expect(resolveScanResultRetentionPolicy({ keepJobs: 2.9 }).keepJobs).toBe(2);
    expect(resolveScanResultRetentionPolicy({ retentionDays: 29.9 }).retentionDays).toBe(29);
  });
});

describe("chunkIds", () => {
  it("整除与余数都能切分完整，不丢 id", () => {
    expect(chunkIds(["a", "b", "c", "d", "e"], 2)).toEqual([["a", "b"], ["c", "d"], ["e"]]);
    expect(chunkIds(["a", "b"], 2)).toEqual([["a", "b"]]);
  });

  it("空列表返回空数组", () => {
    expect(chunkIds([], 50)).toEqual([]);
  });

  it("非法 size 直接抛错（避免退化成无限循环）", () => {
    expect(() => chunkIds(["a"], 0)).toThrow();
    expect(() => chunkIds(["a"], Number.NaN)).toThrow();
  });
});

describe("buildDeletableScanJobPlanSql", () => {
  const sql = buildDeletableScanJobPlanSql();

  it("只对已终结 job 排名（RUNNING 不占最近 N 次的名额）", () => {
    expect(sql).toContain("status IN ('SUCCESS', 'PARTIAL_SUCCESS', 'FAILED')");
    expect(sql).toContain("finished_at IS NOT NULL");
    expect(sql).toContain("ROW_NUMBER() OVER (");
    expect(sql).toContain("PARTITION BY shop_id");
    expect(sql).toContain("ORDER BY finished_at DESC");
  });

  it("publish_status 过滤出现在排名之后 —— 否则 PENDING job 不占名额，会删掉等重试的 job", () => {
    const publishIndex = sql.indexOf("publish_status = 'PUBLISHED'");
    const rankIndex = sql.indexOf("ROW_NUMBER() OVER (");
    const outsideCte = sql.indexOf("WHERE rn > $1");

    expect(rankIndex).toBeGreaterThan(-1);
    expect(publishIndex).toBeGreaterThan(rankIndex);
    // 过滤条件必须与 rn > $1 同处外层 WHERE（同一段条件块内，中间无 SELECT）
    expect(outsideCte).toBeGreaterThan(-1);
    expect(publishIndex).toBeGreaterThan(outsideCte);
    expect(sql.slice(outsideCte, publishIndex)).not.toContain("SELECT");
  });

  it("N 与时间窗都走位置参数，且时窗用 make_interval 而不是字符串拼接", () => {
    expect(sql).toContain("rn > $1");
    expect(sql).toContain("make_interval(days => $2::int)");
  });
});

describe("buildPendingPublishBacklogSql", () => {
  const sql = buildPendingPublishBacklogSql();

  it("统计的是「超出 N 次 + 已过时窗 + 非 PUBLISHED」的永不清理积压", () => {
    expect(sql).toContain("rn > $1");
    expect(sql).toContain("publish_status <> 'PUBLISHED'");
    expect(sql).toContain("make_interval(days => $2::int)");
    expect(sql).toContain("count(DISTINCT shop_id)");
  });

  it("只做统计，不含任何 DELETE", () => {
    expect(sql.toUpperCase()).not.toContain("DELETE");
  });
});

describe("删除谓词", () => {
  it("scan_result_* 只按 job id 集合删，且只用一个 JSON 参数", () => {
    const predicate = buildScanResultDeletePredicate();
    expect(predicate).toContain("scan_job_id = ANY(ARRAY(SELECT json_array_elements_text($1::json)))");
    expect(predicate).not.toContain("$2");
  });

  it("stg_* 经 attempt → task → job 关联，并排除在飞 attempt", () => {
    const predicate = buildStagingDeletePredicate();
    expect(predicate).toContain("scan_task_attempt_id IN (");
    expect(predicate).toContain("JOIN scan_task st ON st.id = sta.scan_task_id");
    expect(predicate).toContain("st.scan_job_id = ANY(");
    expect(predicate).toContain("sta.status IN ('SUCCESS', 'FAILED')");
  });
});

describe("resolveWatermarkLevel", () => {
  it("84.9% 仍 ok，85% 起告警，95% 起熔断（阈值是闭区间）", () => {
    expect(resolveWatermarkLevel(84.9)).toBe("ok");
    expect(resolveWatermarkLevel(85)).toBe("warn");
    expect(resolveWatermarkLevel(94.9)).toBe("warn");
    expect(resolveWatermarkLevel(95)).toBe("block");
    expect(resolveWatermarkLevel(100)).toBe("block");
  });
});
