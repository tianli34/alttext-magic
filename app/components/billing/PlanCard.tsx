/**
 * File: app/components/billing/PlanCard.tsx
 * Purpose: 单个计划卡片组件，展示计划名称、价格、额度与操作按钮。
 *
 * 文案全部走 i18n：价格按语言格式化货币（`Intl.NumberFormat`），
 * 额度数量按语言加千分位；计划名（Free / Starter / …）是 Shopify 方案的产品名，
 * 由服务端 `PLAN_CONFIGS.displayName` 下发，不做翻译。
 */
import type { CSSProperties } from 'react';
import type { PlanKey, BillingInterval, PlanSummary } from './types';
import { useLocale, useT } from '../../i18n/provider';
import type { Translator } from '../../i18n';
import { formatCurrencyFromCents, formatNumber } from '../../lib/format';
import type { Locale } from '../../i18n/locales';

interface PlanCardProps {
  /** 计划配置 */
  plan: PlanSummary;
  /** 当前选中的计费周期 */
  interval: BillingInterval;
  /** 是否为当前计划 */
  isCurrentPlan: boolean;
  /** 点击升级/切换/降级 */
  onAction: (planKey: PlanKey, interval: BillingInterval) => void;
  /** 按钮禁用（请求中） */
  actionDisabled?: boolean;
  /** 当前计划（用于判断升级/降级） */
  currentPlan?: PlanKey | null;
  /**
   * Shopify 托管方案选择页地址。
   *
   * 有值时按钮渲染为普通链接（`target="_top"`），点击即顶层导航：
   * 同步的用户手势不会被浏览器当作弹窗拦截。为 null/undefined 时
   * 回退到 `onAction`（接口式入口），仅用于配置缺失的兜底场景。
   */
  planSelectionUrl?: string | null;
}

/** 主操作按钮/链接的共享外观（链接需要显式居中与去下划线） */
const actionStyle: CSSProperties = {
  display: 'block',
  width: '100%',
  padding: '0.5rem 1rem',
  border: 'none',
  borderRadius: '0.5rem',
  background: 'var(--p-color-bg-fill-brand, #008060)',
  color: 'var(--p-color-text-brand-on-bg-fill, #ffffff)',
  font: 'inherit',
  fontWeight: 600,
  textAlign: 'center',
  textDecoration: 'none',
  boxSizing: 'border-box',
};

/** 额度描述：Free 只按月，其余按当前选中的计费周期展示 */
function getQuotaLabel(
  plan: PlanSummary,
  interval: BillingInterval,
  t: Translator,
  locale: Locale,
): string {
  if (plan.planKey === 'FREE') {
    return t('billing.plan.quotaPerMonth', { count: formatNumber(plan.monthlyQuota, locale) });
  }
  if (interval === 'ANNUAL') {
    return t('billing.plan.quotaPerYear', {
      count: formatNumber(plan.annualTotalCredits, locale),
    });
  }
  return t('billing.plan.quotaPerMonth', { count: formatNumber(plan.monthlyQuota, locale) });
}

/** 操作按钮文案：当前计划 → 降级（目标档位更低）→ 默认升级 */
function getButtonLabel(
  planKey: PlanKey,
  isCurrentPlan: boolean,
  currentPlan: PlanKey | null,
  t: Translator,
): string {
  if (isCurrentPlan) return t('billing.plan.actionCurrent');

  const planOrder: PlanKey[] = ['FREE', 'STARTER', 'GROWTH', 'PRO', 'MAX'];
  if (currentPlan) {
    const currentIdx = planOrder.indexOf(currentPlan);
    const targetIdx = planOrder.indexOf(planKey);
    if (targetIdx < currentIdx) return t('billing.plan.actionDowngrade');
  }

  if (planKey === 'FREE') return t('billing.plan.actionDowngradeToFree');
  return t('billing.plan.actionUpgrade');
}

export function PlanCard({
  plan,
  interval,
  isCurrentPlan,
  onAction,
  actionDisabled = false,
  currentPlan,
  planSelectionUrl,
}: PlanCardProps) {
  const t = useT();
  const locale = useLocale();

  const priceCents =
    plan.planKey === 'FREE'
      ? 0
      : interval === 'ANNUAL'
        ? plan.annualMonthlyPriceCents
        : plan.monthlyPriceCents;

  const priceLabel =
    plan.planKey === 'FREE'
      ? t('billing.price.free')
      : formatCurrencyFromCents(priceCents, locale);
  const periodLabel =
    plan.planKey === 'FREE'
      ? ''
      : interval === 'ANNUAL'
        ? t('billing.price.perMonthAnnual')
        : t('billing.price.perMonth');
  const quotaLabel = getQuotaLabel(plan, interval, t, locale);
  const buttonLabel = getButtonLabel(
    plan.planKey,
    isCurrentPlan,
    currentPlan ?? null,
    t,
  );

  const isHighlighted = plan.planKey === 'GROWTH';

  return (
    <div
      style={{
        position: 'relative',
        display: 'flex',
        flexDirection: 'column',
        gap: '12px',
        border: isHighlighted
          ? '2px solid var(--p-color-bg-fill-brand, #008060)'
          : isCurrentPlan
            ? '2px solid var(--p-color-border-brand, #008060)'
            : '1px solid var(--p-color-border-secondary, #c9cccf)',
        borderRadius: '0.75rem',
        padding: '16px',
      }}
    >
      {/* 推荐标签 */}
      {isHighlighted && !isCurrentPlan && (
        <div
          style={{
            position: 'absolute',
            top: '-10px',
            right: '12px',
            background: 'var(--p-color-bg-fill-brand, #008060)',
            color: 'var(--p-color-text-brand-on-bg-fill, #ffffff)',
            fontSize: '0.75rem',
            fontWeight: 600,
            padding: '2px 8px',
            borderRadius: '4px',
          }}
        >
          {t('billing.plan.recommended')}
        </div>
      )}

      {/* 计划名称 */}
      <s-heading>{plan.displayName}</s-heading>

      {/* 价格 */}
      <s-stack direction="block" gap="small">
        <s-stack direction="inline" gap="small">
          <span style={{ fontSize: '1.5rem', fontWeight: 700 }}>
            {priceLabel}
          </span>
          {periodLabel && (
            <span
              style={{
                color: 'var(--p-color-text-secondary, #6d7175)',
              }}
            >
              {periodLabel}
            </span>
          )}
        </s-stack>
        {interval === 'ANNUAL' && plan.planKey !== 'FREE' && (
          <s-text tone="neutral">
            {t('billing.price.annualTotal', {
              price: formatCurrencyFromCents(plan.annualMonthlyPriceCents * 12, locale),
            })}
          </s-text>
        )}
      </s-stack>

      {/* 额度 */}
      <s-stack direction="block" gap="small">
        <s-text>{quotaLabel}</s-text>
        {plan.incrementalScanEnabled && (
          <s-text tone="neutral">
            {`✓ ${t('billing.plan.incrementalEnabled')}`}
          </s-text>
        )}
      </s-stack>

      {/* 操作按钮 */}
      <div style={{ marginTop: 'auto' }}>
        {isCurrentPlan ? (
          <button
            type="button"
            disabled
            style={{
              ...actionStyle,
              border: '1px solid var(--p-color-border-brand, #008060)',
              background: 'transparent',
              color: 'var(--p-color-text-brand, #008060)',
              cursor: 'default',
            }}
          >
            {buttonLabel}
          </button>
        ) : planSelectionUrl ? (
          /*
           * 直接顶层导航：点击即跳转 Shopify 托管的方案选择页。
           * 不用「先请求接口再 window.open」——异步之后用户激活已失效，
           * 顶层导航会被浏览器拦截，商家就卡在原地无法完成升级/降级。
           */
          <a
            href={planSelectionUrl}
            target="_top"
            rel="noopener noreferrer"
            style={actionStyle}
          >
            {buttonLabel}
          </a>
        ) : (
          <button
            type="button"
            disabled={actionDisabled}
            onClick={() => onAction(plan.planKey, interval)}
            style={{
              ...actionStyle,
              cursor: actionDisabled ? 'not-allowed' : 'pointer',
              opacity: actionDisabled ? 0.6 : 1,
            }}
          >
            {buttonLabel}
          </button>
        )}
      </div>
    </div>
  );
}
