/**
 * File: tests/unit/billing/credit-ledger.test.ts
 * Purpose: 额度明细语义解释的单元测试。
 *          重点校验：欢迎额度来源识别、发放行的来源与当前剩余、批次消耗量取预留单、过期判定与 status 解耦。
 */
import { describe, expect, it } from 'vitest';

import {
  resolveBucketSourceLabel,
  toConsumptionBatchView,
  toGrantView,
  toSourceView,
} from '../../../server/modules/billing/credit/credit-ledger.server';

/** 固定的「当前时间」，避免测试受时钟影响 */
const NOW = new Date('2026-11-29T08:00:00.000Z');

describe('额度来源文案', () => {
  it('欢迎额度按 cycleKey 区分安装赠送与首次付费赠送', () => {
    expect(resolveBucketSourceLabel('WELCOME', 'WELCOME:INSTALL')).toBe('安装赠送');
    expect(resolveBucketSourceLabel('WELCOME', 'WELCOME:FIRST_PAID')).toBe('首次付费赠送');
    expect(resolveBucketSourceLabel('WELCOME', 'WELCOME:OTHER')).toBe('欢迎赠送');
  });

  it('其余桶类型按业务归类', () => {
    expect(resolveBucketSourceLabel('FREE_MONTHLY_INCLUDED', 'FREE:2026-11')).toBe('每月自动发放');
    expect(resolveBucketSourceLabel('MONTHLY_INCLUDED', 'STARTER:MONTHLY:2026-10')).toBe('订阅套餐');
    expect(resolveBucketSourceLabel('ANNUAL_INCLUDED', null)).toBe('订阅套餐');
    expect(resolveBucketSourceLabel('OVERAGE_PACK', 'OVERAGE:gid://shop/1')).toBe('超额包购买');
  });

  it('免费月配额不会被标成安装赠送（安装流程也会发当期免费配额）', () => {
    // 安装当天同时发放欢迎额度与当期免费月配额，流水 metadata.source 都是 install，
    // 但来源只能由桶决定：免费月配额 = 每月自动发放，欢迎额度 = 安装赠送。
    expect(resolveBucketSourceLabel('FREE_MONTHLY_INCLUDED', 'FREE:2026-10')).toBe('每月自动发放');
    expect(resolveBucketSourceLabel('FREE_MONTHLY_INCLUDED', 'FREE:2026-11')).toBe('每月自动发放');
    expect(resolveBucketSourceLabel('WELCOME', 'WELCOME:INSTALL')).toBe('安装赠送');
  });
});

describe('额度来源视图', () => {
  it('欢迎额度 expiresAt 为空 → 永不过期', () => {
    const view = toSourceView(
      {
        id: 'b1',
        bucketType: 'WELCOME',
        status: 'ACTIVE',
        cycleKey: 'WELCOME:INSTALL',
        grantedAmount: 50,
        remainingAmount: 21,
        consumedAmount: 29,
        expiresAt: null,
      },
      NOW,
    );

    expect(view.neverExpires).toBe(true);
    expect(view.expired).toBe(false);
    expect(view.sourceLabel).toBe('安装赠送');
    expect(view.bucketLabel).toBe('欢迎额度');
    expect(view.remaining).toBe(21);
  });

  it('已过 expiresAt 的桶标记 expired，且不受 status 仍为 ACTIVE 影响', () => {
    const view = toSourceView(
      {
        id: 'b2',
        bucketType: 'MONTHLY_INCLUDED',
        status: 'ACTIVE',
        cycleKey: 'STARTER:MONTHLY:2026-10',
        grantedAmount: 150,
        remainingAmount: 41,
        consumedAmount: 109,
        expiresAt: new Date('2026-11-01T00:00:00.000Z'),
      },
      NOW,
    );

    expect(view.expired).toBe(true);
    expect(view.neverExpires).toBe(false);
    expect(view.expiresAt).toBe('2026-11-01T00:00:00.000Z');
    // 作废扫描不改 remainingAmount，桶里仍留着 41，但已不可用 → 展示 0
    expect(view.remaining).toBe(0);
    expect(view.granted).toBe(150);
    expect(view.consumed).toBe(109);
  });

  it('status 已作废（EXPIRED / CANCELED）时剩余按 0 展示', () => {
    const base = {
      id: 'b3',
      bucketType: 'MONTHLY_INCLUDED' as const,
      cycleKey: 'STARTER:MONTHLY:2026-10',
      grantedAmount: 150,
      remainingAmount: 41,
      consumedAmount: 109,
      expiresAt: new Date('2026-12-01T00:00:00.000Z'),
    };

    const expired = toSourceView({ ...base, status: 'EXPIRED' }, NOW);
    const canceled = toSourceView({ ...base, status: 'CANCELED' }, NOW);

    // 时间尚未到期，但桶已作废
    expect(expired.expired).toBe(false);
    expect(expired.voided).toBe(true);
    expect(expired.remaining).toBe(0);
    expect(canceled.voided).toBe(true);
    expect(canceled.remaining).toBe(0);
  });
});

describe('获得额度视图', () => {
  it('额度取发放正数，当前剩余取所属桶的剩余', () => {
    const view = toGrantView(
      {
        id: 'l1',
        eventAt: NOW,
        deltaAmount: 50,
        bucket: {
          id: 'b1',
          bucketType: 'WELCOME',
          status: 'ACTIVE',
          cycleKey: 'WELCOME:INSTALL',
          grantedAmount: 50,
          remainingAmount: 21,
          consumedAmount: 29,
          expiresAt: null,
        },
      },
      NOW,
    );

    expect(view.amount).toBe(50);
    expect(view.remaining).toBe(21);
    expect(view.sourceLabel).toBe('安装赠送');
    expect(view.bucketLabel).toBe('欢迎额度');
    expect(view.neverExpires).toBe(true);
    expect(view.expired).toBe(false);
  });

  it('已到期来源的当前剩余按 0 展示（桶里可能仍留着旧剩余）', () => {
    const view = toGrantView(
      {
        id: 'l2',
        eventAt: NOW,
        deltaAmount: 150,
        bucket: {
          id: 'b2',
          bucketType: 'MONTHLY_INCLUDED',
          status: 'ACTIVE',
          cycleKey: 'STARTER:MONTHLY:2026-10',
          grantedAmount: 150,
          remainingAmount: 41,
          consumedAmount: 109,
          expiresAt: new Date('2026-11-01T00:00:00.000Z'),
        },
      },
      NOW,
    );

    expect(view.sourceLabel).toBe('订阅套餐');
    expect(view.expiresAt).toBe('2026-11-01T00:00:00.000Z');
    expect(view.expired).toBe(true);
    expect(view.voided).toBe(false);
    expect(view.remaining).toBe(0);
    expect(view.amount).toBe(150);
  });
});

describe('消耗额度视图（按任务批次）', () => {
  it('消耗量取预留单 consumedAmount，批次状态与任务计数来自生成批次', () => {
    const view = toConsumptionBatchView({
      batchId: 'batch-1',
      eventAt: NOW,
      requestedAmount: 15,
      consumed: 12,
      batch: {
        status: 'COMPLETED',
        totalCount: 15,
        completedCount: 12,
        failedCount: 3,
        skippedCount: 0,
      },
    });

    expect(view.typeLabel).toBe('生成任务');
    expect(view.statusLabel).toBe('已完成');
    expect(view.consumed).toBe(12);
    expect(view.total).toBe(15);
    expect(view.success).toBe(12);
    expect(view.failed).toBe(3);
    expect(view.eventAt).toBe('2026-11-29T08:00:00.000Z');
  });

  it('批次记录缺失时状态为空、任务总数回退到预留单请求量', () => {
    const view = toConsumptionBatchView({
      batchId: 'batch-2',
      eventAt: NOW,
      requestedAmount: 5,
      consumed: 2,
      batch: null,
    });

    expect(view.status).toBeNull();
    expect(view.statusLabel).toBe('已结算');
    expect(view.consumed).toBe(2);
    expect(view.total).toBe(5);
    expect(view.success).toBe(0);
  });
});
