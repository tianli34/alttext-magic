/**
 * File: tests/unit/billing/period-end-recheck.test.ts
 * Purpose: 账期末定点复查的排期规则单元测试。
 *
 * 覆盖：
 * - 延迟计算包含 60s 余量
 * - 复查时点已过时返回 null（不排任务，避免零点后反复轮询）
 * - jobId 后缀按周期末去重（同一账期末只排一个任务）
 */

import { describe, expect, it } from 'vitest';

import {
  buildRecheckJobIdSuffix,
  computeRecheckDelayMs,
  RECHECK_GRACE_MS,
} from '../../../server/modules/billing/period-end-recheck';

const NOW = new Date('2026-12-02T00:00:00.000Z');

describe('computeRecheckDelayMs', () => {
  it('在周期末之后附加 60s 余量', () => {
    const periodEnd = new Date('2026-12-20T00:00:00.000Z');
    const delay = computeRecheckDelayMs(periodEnd, NOW);

    expect(delay).toBe(periodEnd.getTime() - NOW.getTime() + RECHECK_GRACE_MS);
  });

  it('周期末刚好等于当前时刻时仍排任务（余量为正）', () => {
    expect(computeRecheckDelayMs(new Date(NOW), NOW)).toBe(RECHECK_GRACE_MS);
  });

  it('复查时点已过返回 null，交由 6 小时兜底', () => {
    const periodEnd = new Date(NOW.getTime() - RECHECK_GRACE_MS - 1);

    expect(computeRecheckDelayMs(periodEnd, NOW)).toBeNull();
  });

  it('非法日期返回 null', () => {
    expect(computeRecheckDelayMs(new Date('not-a-date'), NOW)).toBeNull();
  });
});

describe('buildRecheckJobIdSuffix', () => {
  it('同一账期末生成相同后缀（BullMQ 去重）', () => {
    const periodEnd = new Date('2026-12-20T00:00:00.000Z');

    expect(buildRecheckJobIdSuffix(periodEnd)).toBe(
      buildRecheckJobIdSuffix(new Date(periodEnd.getTime())),
    );
  });

  it('不同账期末生成不同后缀', () => {
    const a = buildRecheckJobIdSuffix(new Date('2026-12-20T00:00:00.000Z'));
    const b = buildRecheckJobIdSuffix(new Date('2027-12-20T00:00:00.000Z'));

    expect(a).not.toBe(b);
  });
});
