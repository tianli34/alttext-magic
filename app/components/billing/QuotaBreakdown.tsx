/**
 * File: app/components/billing/QuotaBreakdown.tsx
 * Purpose: 当前计划与配额余额展示组件。
 *
 * 说明：`includedPeriodType` 是后端枚举（MONTHLY / ANNUAL），
 * 之前被原样拼进中文文案（显示成「包含额度剩余（MONTHLY）」），
 * 这里改为按语言映射为「月度 / 年度」。
 */
import type { BillingSummaryResponse } from './types';
import { useLocale, useT } from '../../i18n/provider';
import { formatNumber } from '../../lib/format';
import type { MessageKey } from '../../i18n/messages/zh-CN';

interface QuotaBreakdownProps {
  /** 计费摘要数据 */
  data: BillingSummaryResponse;
}

/** 余额行组件 */
function BalanceRow({ label, value, tone }: { label: string; value: number; tone?: string }) {
  const locale = useLocale();

  return (
    <s-stack direction="inline" gap="base">
      <span style={{ flex: 1, color: 'var(--p-color-text-secondary, #6d7175)' }}>
        {label}
      </span>
      <span
        style={{
          fontWeight: 600,
          color:
            tone === 'success'
              ? 'var(--p-color-bg-fill-success, #2ecc71)'
              : tone === 'warning'
                ? 'var(--p-color-text-warning, #ff9800)'
                : 'var(--p-color-text-primary, #202223)',
        }}
      >
        {formatNumber(value, locale)}
      </span>
    </s-stack>
  );
}

/** included 周期枚举 → 字典 key（未知值按 MONTHLY 处理，与后端默认值一致） */
function periodLabelKey(periodType: string): MessageKey {
  return periodType === 'ANNUAL' ? 'billing.period.ANNUAL' : 'billing.period.MONTHLY';
}

export function QuotaBreakdown({ data }: QuotaBreakdownProps) {
  const t = useT();
  const locale = useLocale();

  const planDisplayName =
    data.plans.find((p) => p.planKey === data.currentPlan)?.displayName ??
    data.currentPlan;

  const intervalLabel =
    data.billingInterval === 'ANNUAL'
      ? t('billing.interval.ANNUAL')
      : t('billing.interval.MONTHLY');

  // 进度条分母：全部有效额度桶的发放总量（included + welcome），
  // 分子为该发放总量减去当前总剩余，即「已使用额度」。
  // 这样 included 用尽但仍有欢迎额度时，进度条不会显示成 100%。
  const planConfig = data.plans.find((p) => p.planKey === data.currentPlan);
  const configQuota = planConfig
    ? data.billingInterval === 'ANNUAL'
      ? planConfig.annualTotalCredits
      : planConfig.monthlyQuota
    : 0;
  const totalQuota = data.totalGranted > 0 ? data.totalGranted : configQuota;
  const usedCredits = Math.max(0, Math.min(totalQuota, totalQuota - data.totalRemaining));
  const usedPercent =
    totalQuota > 0
      ? Math.min(100, Math.max(0, Math.round((usedCredits / totalQuota) * 100)))
      : 0;

  const periodLabel = t(periodLabelKey(data.includedPeriodType));

  return (
    <s-box
      padding="base"
      borderRadius="base"
      borderWidth="base"
      background="subdued"
    >
      <s-stack direction="block" gap="base">
        {/* 当前计划标题 */}
        <s-stack direction="inline" gap="base">
          <s-heading>{t('billing.quota.heading')}</s-heading>
          <span
            style={{
              display: 'inline-block',
              padding: '2px 8px',
              borderRadius: '4px',
              background: 'var(--p-color-bg-fill-brand, #008060)',
              color: 'var(--p-color-text-brand-on-bg-fill, #ffffff)',
              fontSize: '0.875rem',
              fontWeight: 600,
            }}
          >
            {planDisplayName}
          </span>
          <s-text tone="neutral">{intervalLabel}</s-text>
        </s-stack>

        {/* 进度条 */}
        {totalQuota > 0 && (
          <s-stack direction="block" gap="small">
            <s-text tone="neutral">
              {t('billing.quota.usedLabel')}{' '}
              <strong>{formatNumber(usedCredits, locale)}</strong>
              {' / '}
              {formatNumber(totalQuota, locale)}
            </s-text>
            <div
              style={{
                width: '100%',
                height: '8px',
                background: 'var(--p-color-bg-surface-secondary, #e4e5e7)',
                borderRadius: '4px',
                overflow: 'hidden',
              }}
            >
              <div
                style={{
                  width: `${usedPercent}%`,
                  height: '100%',
                  background:
                    usedPercent >= 90
                      ? 'var(--p-color-bg-fill-critical, #d72c0d)'
                      : usedPercent >= 70
                        ? 'var(--p-color-text-warning, #ff9800)'
                        : 'var(--p-color-bg-fill-primary, #008060)',
                  borderRadius: '4px',
                  transition: 'width 0.5s ease-in-out',
                }}
              />
            </div>
          </s-stack>
        )}

        {/* 余额明细 */}
        <s-stack direction="block" gap="small">
          <BalanceRow
            label={t('billing.quota.includedRemaining', { period: periodLabel })}
            value={data.includedRemaining}
          />
          {data.welcomeRemaining > 0 && (
            <BalanceRow
              label={t('billing.quota.welcomeRemaining')}
              value={data.welcomeRemaining}
              tone="success"
            />
          )}
          <div
            style={{
              borderTop: '1px solid var(--p-color-border-secondary, #c9cccf)',
              paddingTop: '8px',
              marginTop: '4px',
            }}
          >
            <BalanceRow
              label={t('billing.quota.totalRemaining')}
              value={data.totalRemaining}
              tone="success"
            />
          </div>
        </s-stack>
      </s-stack>
    </s-box>
  );
}
