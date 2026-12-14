/**
 * File: app/lib/confirm-action.ts
 * Purpose: 确认弹窗「主操作按钮」的呈现判定（纯函数，供单元测试直接覆盖）。
 *
 *          背景：确认弹窗打开时会立刻发起额度预检（/api/generation/preflight），
 *          结果返回前额度是否足够未知。旧实现只要「无预检结果」就渲染「生成」，
 *          于是余额不足的用户会看到：弹窗弹出（带可点击的「生成」）→ 预检返回
 *          → 按钮被「余额不足」卡片挤掉。那一闪而过的按钮既是视觉跳变，也是个
 *          陷阱——点下去只会由后端原子预留返回 409，再落回同一张引导卡。
 *
 *          因此把呈现时机收敛成一条规则：预检未落地前不给按钮，
 *          预检结果落地后按结果决定，预检失败则降级放行（后端仍是权威闸门）。
 */

/** 主操作按钮呈现判定的入参 */
export interface ConfirmActionVisibilityInput {
  /** 纯写回重试（无生成候选、全程不涉及额度预检），按钮恒渲染 */
  isWritebackOnly: boolean;
  /**
   * 预检结论：
   * - null：预检尚无结果（进行中，或请求失败）
   * - true / false：预检已返回，额度充足 / 不足
   */
  enough: boolean | null;
  /** 预检是否仍在进行（仅在 enough 为 null 时有意义） */
  preflightLoading: boolean;
}

/**
 * 判断确认弹窗是否应渲染主操作按钮（生成 / 重试写回）。
 *
 * - 纯写回重试：不涉额度，恒渲染；
 * - 预检已返回：按结论决定（不足时由上方「余额不足」引导卡片承接操作）；
 * - 预检进行中：不渲染，等待落地（期间由「正在检查额度…」承担反馈）；
 * - 预检失败（加载结束、无结论）：降级放行，交由 /api/generation/start
 *   的原子额度预留兜底，避免一次网络抖动把有额度的用户挡在门外。
 */
export function shouldShowConfirmAction({
  isWritebackOnly,
  enough,
  preflightLoading,
}: ConfirmActionVisibilityInput): boolean {
  if (isWritebackOnly) return true;
  if (enough === null) return !preflightLoading;
  return enough;
}
