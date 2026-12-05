/**
 * File: app/components/billing/BillingIntervalToggle.tsx
 * Purpose: 月付/年付切换按钮组。
 */
import type { BillingInterval } from './types';
import { useT } from '../../i18n/provider';
import type { MessageKey } from '../../i18n/messages/zh-CN';

interface BillingIntervalToggleProps {
  /** 当前选中的周期 */
  value: BillingInterval;
  /** 切换回调 */
  onChange: (interval: BillingInterval) => void;
  /** 是否禁用 */
  disabled?: boolean;
}

/**
 * 年付相对月付的折扣（营销文案，与各档位实际价差一致：
 * STARTER 4.99→3.49、GROWTH 9.99→6.99、PRO 14.99→10.49、MAX 24.99→17.49，均为 -30%）。
 */
const ANNUAL_DISCOUNT_PERCENT = 30;

/** 选项文案用 i18n key，渲染时再翻译 */
const INTERVAL_OPTIONS: ReadonlyArray<{ value: BillingInterval; labelKey: MessageKey }> = [
  { value: 'MONTHLY', labelKey: 'billing.interval.MONTHLY' },
  { value: 'ANNUAL', labelKey: 'billing.interval.ANNUAL' },
];

export function BillingIntervalToggle({
  value,
  onChange,
  disabled = false,
}: BillingIntervalToggleProps) {
  const t = useT();

  return (
    <div style={{ marginBottom: '16px' }}>
      <s-stack direction="inline" gap="small">
        {INTERVAL_OPTIONS.map((option) => {
          const isActive = value === option.value;
          return (
            <button
              key={option.value}
              type="button"
              disabled={disabled}
              onClick={() => onChange(option.value)}
              style={{
                display: 'inline-block',
                padding: '0.5rem 1rem',
                border: isActive
                  ? 'none'
                  : '1px solid var(--p-color-border-secondary, #c9cccf)',
                borderRadius: '0.5rem',
                background: isActive
                  ? 'var(--p-color-bg-fill-brand, #008060)'
                  : 'var(--p-color-bg-surface, #ffffff)',
                color: isActive
                  ? 'var(--p-color-text-brand-on-bg-fill, #ffffff)'
                  : 'var(--p-color-text-primary, #202223)',
                font: 'inherit',
                fontWeight: isActive ? 600 : 400,
                cursor: disabled ? 'not-allowed' : 'pointer',
                opacity: disabled ? 0.6 : 1,
                transition: 'all 0.15s ease',
              }}
            >
              {t(option.labelKey)}
              {option.value === 'ANNUAL' && (
                <span
                  style={{
                    marginLeft: '6px',
                    fontSize: '0.75rem',
                    background: isActive
                      ? 'rgba(255,255,255,0.25)'
                      : 'var(--p-color-bg-fill-info, #dfe3e8)',
                    borderRadius: '4px',
                    padding: '2px 6px',
                    color: isActive
                      ? 'var(--p-color-text-brand-on-bg-fill, #ffffff)'
                      : 'var(--p-color-text-secondary, #6d7175)',
                  }}
                >
                  {t('billing.interval.saveBadge', { percent: ANNUAL_DISCOUNT_PERCENT })}
                </span>
              )}
            </button>
          );
        })}
      </s-stack>
    </div>
  );
}
