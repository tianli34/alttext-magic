/**
 * File: tests/unit/generation/confirm-action.test.ts
 * Purpose: 确认弹窗主操作按钮呈现判定的单元测试。
 *
 *          现象：点「一键补全」后确认弹窗先渲染出可点击的「生成」，片刻后才被
 *          「余额不足」卡片替换——中间态一闪而过。
 *          根因：弹窗打开即发起额度预检，旧判定「无预检结果就渲染按钮」在
 *          预检返回前就把按钮放了出来。
 *          本测试锁住修复后的判定：预检未落地前不给按钮，预检失败才降级放行，
 *          纯写回重试不受额度预检影响。
 */
import { describe, expect, it } from 'vitest';

import { shouldShowConfirmAction } from '../../../app/lib/confirm-action';

describe('shouldShowConfirmAction', () => {
  it('预检进行中不渲染按钮（避免「生成」闪现后被「余额不足」替换）', () => {
    expect(
      shouldShowConfirmAction({ isWritebackOnly: false, enough: null, preflightLoading: true }),
    ).toBe(false);
  });

  it('预检返回额度充足时渲染按钮', () => {
    expect(
      shouldShowConfirmAction({ isWritebackOnly: false, enough: true, preflightLoading: false }),
    ).toBe(true);
  });

  it('预检返回额度不足时不渲染按钮（操作由「余额不足」引导卡片承接）', () => {
    expect(
      shouldShowConfirmAction({ isWritebackOnly: false, enough: false, preflightLoading: false }),
    ).toBe(false);
  });

  it('预检失败（无结论且已结束）时降级放行，由后端原子预留兜底', () => {
    expect(
      shouldShowConfirmAction({ isWritebackOnly: false, enough: null, preflightLoading: false }),
    ).toBe(true);
  });

  it('纯写回重试不涉及额度预检，按钮恒渲染', () => {
    expect(
      shouldShowConfirmAction({ isWritebackOnly: true, enough: null, preflightLoading: true }),
    ).toBe(true);
    expect(
      shouldShowConfirmAction({ isWritebackOnly: true, enough: null, preflightLoading: false }),
    ).toBe(true);
  });
});
