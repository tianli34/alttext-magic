/**
 * File: tests/unit/candidates/candidate-retry.test.ts
 * Purpose: 候选列表「重试分流」规则单元测试。
 *
 * 背景：Pending 筛选口径是「线上 Alt 为空且未标记装饰性」，因此列表里同时混有
 * 等待生成的、已生成未写回的（GENERATED）、写回失败的（WRITEBACK_FAILED_RETRYABLE）。
 * 后两类原先在列表里显示但复选框禁用，用户无法在 Pending 里重试。
 * 本测试锁定分流规则，防止回归成「一律走生成」（重复消耗额度并覆盖已有草稿）
 * 或「草稿过期仍可选」（提交必然被 writeback.start 以 NO_DRAFT 拒绝）。
 */
import { describe, expect, it } from 'vitest';

import {
  getCandidateRetryKind,
  isWritebackRetryStatus,
  splitRetrySelection,
} from '../../../app/lib/candidate-retry';

function item(
  altCandidateId: string,
  status: string,
  draftAlt: string | null = null,
) {
  return { altCandidateId, status, draftAlt };
}

describe('getCandidateRetryKind', () => {
  it('等待生成的三类状态走生成链路（消耗额度）', () => {
    for (const status of ['PENDING', 'INITIAL', 'GENERATION_FAILED_RETRYABLE']) {
      expect(getCandidateRetryKind(item('c1', status))).toBe('generate');
    }
  });

  it('已生成且持有有效草稿走写回链路（不消耗额度）', () => {
    expect(getCandidateRetryKind(item('c1', 'GENERATED', 'a red mug on a desk'))).toBe(
      'writeback',
    );
    expect(
      getCandidateRetryKind(item('c1', 'WRITEBACK_FAILED_RETRYABLE', 'a red mug')),
    ).toBe('writeback');
  });

  it('草稿已过期（TTL 30 天）时不可操作：写回必被 NO_DRAFT 拒绝', () => {
    expect(getCandidateRetryKind(item('c1', 'GENERATED', null))).toBeNull();
    expect(getCandidateRetryKind(item('c1', 'WRITEBACK_FAILED_RETRYABLE', null))).toBeNull();
  });

  it('永久写回失败与已写回/已跳过行不提供重试', () => {
    for (const status of [
      'WRITEBACK_FAILED_PERMANENT',
      'WRITTEN',
      'RESOLVED',
      'NOT_FOUND',
      'SKIPPED_ALREADY_FILLED',
      'HAS_ALT',
      'DECORATIVE_SKIPPED',
      'GENERATING',
    ]) {
      expect(getCandidateRetryKind(item('c1', status, 'draft'))).toBeNull();
    }
  });
});

describe('isWritebackRetryStatus', () => {
  it('仅 GENERATED 与 WRITEBACK_FAILED_RETRYABLE 属于写回重试类', () => {
    expect(isWritebackRetryStatus('GENERATED')).toBe(true);
    expect(isWritebackRetryStatus('WRITEBACK_FAILED_RETRYABLE')).toBe(true);
    expect(isWritebackRetryStatus('WRITEBACK_FAILED_PERMANENT')).toBe(false);
    expect(isWritebackRetryStatus('PENDING')).toBe(false);
  });
});

describe('splitRetrySelection', () => {
  it('按类型分流选中项，未选中的行一律忽略', () => {
    const items = [
      item('pending-1', 'PENDING'),
      item('generated-1', 'GENERATED', 'draft text'),
      item('failed-1', 'WRITEBACK_FAILED_RETRYABLE', 'draft text'),
      item('not-selected', 'GENERATED', 'draft text'),
    ];

    const result = splitRetrySelection(
      items,
      new Set(['pending-1', 'generated-1', 'failed-1']),
    );

    expect(result.generateIds).toEqual(['pending-1']);
    expect(result.writebackIds).toEqual(['generated-1', 'failed-1']);
  });

  it('同一候选跨分组出现多行时只提交一次', () => {
    const items = [
      item('c1', 'GENERATED', 'draft text'),
      item('c1', 'GENERATED', 'draft text'),
    ];

    const result = splitRetrySelection(items, new Set(['c1']));

    expect(result.writebackIds).toEqual(['c1']);
    expect(result.generateIds).toEqual([]);
  });

  it('草稿过期的行即使被选中也不会进入任一组', () => {
    const items = [item('c1', 'GENERATED', null)];

    const result = splitRetrySelection(items, new Set(['c1']));

    expect(result.generateIds).toEqual([]);
    expect(result.writebackIds).toEqual([]);
  });

  it('空选择返回两个空组', () => {
    expect(splitRetrySelection([item('c1', 'PENDING')], new Set())).toEqual({
      generateIds: [],
      writebackIds: [],
    });
  });
});
