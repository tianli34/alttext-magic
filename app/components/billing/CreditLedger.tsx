/**
 * File: app/components/billing/CreditLedger.tsx
 * Purpose: 「额度明细」组件 —— 获得额度 / 消耗额度 两个并列选项卡。
 *
 * 展示口径（与后端 credit-ledger.server 对齐）：
 * - 获得额度：逐笔发放（时间 / 额度 / 额度来源 / 当前剩余 / 到期时间）；「当前剩余」
 *   是该来源截至目前仍可用的额度，已扣除消耗、冻结与过期作废；到期时间是独立列，
 *   不并入来源文案 —— 来源回答「哪来的」，到期回答「还能用到什么时候」，是两件事；
 * - 消耗额度：按任务批次聚合（时间 / 任务批次 / 消耗额度 / 任务结果），
 *   冻结只是预占、不构成消耗，到期作废不归属任何批次，均不出现在消耗列表。
 *
 * 文案：全部走 i18n。接口下发的 sourceLabel / bucketLabel / statusLabel 是中文兜底，
 * 正常路径按枚举码在前端取字典（见 `app/lib/billing-labels.ts`）。
 */
import { useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';

import { useTimezone } from '../../lib/timezone';
import { formatDateTime, formatNumber } from '../../lib/format';
import { useCreditLedger } from '../../hooks/useCreditLedger';
import type { PagedLedgerState } from '../../hooks/useCreditLedger';
import { useLocale, useT } from '../../i18n/provider';
import type { Translator } from '../../i18n';
import type { Locale } from '../../i18n/locales';
import type { MessageKey } from '../../i18n/messages/zh-CN';
import { batchStatusLabel, bucketLabel, sourceLabel } from '../../lib/billing-labels';
import type {
  CreditConsumptionBatchView,
  CreditGrantView,
  CreditLedgerTabKey,
  GenerationBatchStatusKey,
} from './types';

/** 选项卡定义（默认第一个：获得额度） */
const TABS: ReadonlyArray<{ key: CreditLedgerTabKey; labelKey: MessageKey }> = [
  { key: 'grants', labelKey: 'billing.ledger.tab.grants' },
  { key: 'consumptions', labelKey: 'billing.ledger.tab.consumptions' },
];

/** 获得额度表格列宽：时间 / 额度 / 额度来源 / 当前剩余 / 到期时间 */
const GRANT_GRID = '1.4fr 0.6fr 1.7fr 0.8fr 1.7fr';

/** 消耗额度表格列宽：时间 / 任务批次 / 消耗额度 / 任务结果 */
const CONSUMPTION_GRID = '1.7fr 1.6fr 0.8fr 2.2fr';

/** 获得额度表头（key 顺序与 GRANT_GRID 一致） */
const GRANT_HEADER_KEYS: readonly MessageKey[] = [
  'billing.ledger.column.time',
  'billing.ledger.column.amount',
  'billing.ledger.column.source',
  'billing.ledger.column.remaining',
  'billing.ledger.column.expiresAt',
];

/** 消耗额度表头（key 顺序与 CONSUMPTION_GRID 一致） */
const CONSUMPTION_HEADER_KEYS: readonly MessageKey[] = [
  'billing.ledger.column.time',
  'billing.ledger.column.taskBatch',
  'billing.ledger.column.consumed',
  'billing.ledger.column.result',
];

/** 批次状态 → 徽标配色 */
const BATCH_STATUS_STYLE: Readonly<
  Record<GenerationBatchStatusKey, { background: string; color: string }>
> = {
  COMPLETED: {
    background: 'var(--p-color-bg-fill-success-secondary, #d4f5e9)',
    color: 'var(--p-color-text-success, #008060)',
  },
  IN_PROGRESS: {
    background: 'var(--p-color-bg-fill-info-secondary, #eaf4ff)',
    color: 'var(--p-color-text-info, #005bd3)',
  },
  FAILED: {
    background: 'var(--p-color-bg-fill-critical-secondary, #fbeae5)',
    color: 'var(--p-color-text-critical, #d72c0d)',
  },
};

/** 批次记录缺失时的徽标配色（中性） */
const UNKNOWN_STATUS_STYLE = {
  background: 'var(--p-color-bg-surface-secondary, #f1f2f3)',
  color: 'var(--p-color-text-secondary, #6d7175)',
};

/** 通用表格行样式 */
function rowStyle(isLast: boolean): CSSProperties {
  return {
    display: 'grid',
    gap: '8px',
    alignItems: 'center',
    padding: '10px 16px',
    borderBottom: isLast ? 'none' : '1px solid var(--p-color-border-secondary, #e4e5e7)',
    fontSize: '0.875rem',
  };
}

/** 选项卡切换栏 */
function TabBar({
  value,
  onChange,
}: {
  value: CreditLedgerTabKey;
  onChange: (next: CreditLedgerTabKey) => void;
}) {
  const t = useT();

  return (
    <div
      role="tablist"
      style={{
        display: 'flex',
        gap: '4px',
        borderBottom: '1px solid var(--p-color-border-secondary, #e4e5e7)',
      }}
    >
      {TABS.map((tab) => {
        const active = tab.key === value;
        return (
          <button
            key={tab.key}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onChange(tab.key)}
            style={{
              marginBottom: '-1px',
              padding: '8px 14px',
              border: 'none',
              borderBottom: active
                ? '2px solid var(--p-color-border-emphasis, #202223)'
                : '2px solid transparent',
              background: 'transparent',
              font: 'inherit',
              fontSize: '0.9375rem',
              fontWeight: active ? 600 : 500,
              color: active
                ? 'var(--p-color-text-primary, #202223)'
                : 'var(--p-color-text-secondary, #6d7175)',
              cursor: 'pointer',
            }}
          >
            {t(tab.labelKey)}
          </button>
        );
      })}
    </div>
  );
}

/** 表格外框（表头 + 行容器） */
function TableFrame({
  columns,
  headers,
  children,
}: {
  columns: string;
  headers: string[];
  children: ReactNode;
}) {
  return (
    <div
      style={{
        border: '1px solid var(--p-color-border-secondary, #c9cccf)',
        borderRadius: '0.75rem',
        overflow: 'hidden',
      }}
    >
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: columns,
          gap: '8px',
          padding: '12px 16px',
          background: 'var(--p-color-bg-surface-secondary, #f6f6f7)',
          borderBottom: '1px solid var(--p-color-border-secondary, #c9cccf)',
          fontWeight: 600,
          fontSize: '0.875rem',
          color: 'var(--p-color-text-secondary, #6d7175)',
        }}
      >
        {headers.map((header) => (
          <span key={header}>{header}</span>
        ))}
      </div>
      {children}
    </div>
  );
}

/** 提示块（加载中 / 空状态） */
function Hint({ children }: { children: ReactNode }) {
  return (
    <s-box padding="base" borderRadius="base" borderWidth="base" background="subdued">
      <s-text tone="neutral">{children}</s-text>
    </s-box>
  );
}

/** 加载更多按钮 */
function LoadMoreButton({
  loading,
  onClick,
}: {
  loading: boolean;
  onClick: () => void;
}) {
  const t = useT();

  return (
    <div>
      <button
        type="button"
        onClick={onClick}
        disabled={loading}
        style={{
          padding: '0.5rem 1rem',
          border: '1px solid var(--p-color-border-secondary, #c9cccf)',
          borderRadius: '0.5rem',
          background: 'var(--p-color-bg-surface, #ffffff)',
          color: 'var(--p-color-text-primary, #202223)',
          font: 'inherit',
          fontWeight: 600,
          cursor: loading ? 'default' : 'pointer',
        }}
      >
        {loading ? t('common.loading') : t('billing.ledger.loadMore')}
      </button>
    </div>
  );
}

/** 到期状态徽标（中性色：过期是常态结果，不需要用告警色强调） */
const EXPIRY_STALE_STYLE: CSSProperties = {
  display: 'inline-block',
  padding: '1px 6px',
  borderRadius: '4px',
  fontSize: '0.75rem',
  fontWeight: 600,
  background: 'var(--p-color-bg-surface-secondary, #f1f2f3)',
  color: 'var(--p-color-text-secondary, #6d7175)',
};

/**
 * 到期时间单元格。
 *
 * 三种取值：不过期 / 具体到期时刻 / 具体到期时刻 + 「已过期」「已作废」徽标。
 * 日期本身始终展示，徽标只补充状态 —— 商家既能看出什么时候到期，也能一眼看出是否已失效。
 * 已过期属于额度正常的生命周期终点（真正影响可用量的是「当前剩余」这一列），
 * 故徽标用中性色，不抢占视觉注意力。
 */
function ExpiryCell({ grant, timezone }: { grant: CreditGrantView; timezone: string }) {
  const t = useT();
  const locale = useLocale();

  if (grant.neverExpires) {
    return <span style={{ color: 'var(--p-color-text-secondary, #6d7175)' }}>{t('billing.ledger.neverExpires')}</span>;
  }

  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
      <span style={{ color: 'var(--p-color-text-secondary, #6d7175)' }}>
        {formatDateTime(grant.expiresAt ?? '', timezone, locale)}
      </span>
      {(grant.expired || grant.voided) && (
        <span style={EXPIRY_STALE_STYLE}>
          {grant.voided ? t('billing.ledger.voided') : t('billing.ledger.expired')}
        </span>
      )}
    </span>
  );
}

/** 获得额度行 */
function GrantRow({
  grant,
  isLast,
  timezone,
}: {
  grant: CreditGrantView;
  isLast: boolean;
  timezone: string;
}) {
  const t = useT();
  const locale = useLocale();

  return (
    <div style={{ ...rowStyle(isLast), gridTemplateColumns: GRANT_GRID }}>
      <span style={{ color: 'var(--p-color-text-secondary, #6d7175)' }}>
        {formatDateTime(grant.eventAt, timezone, locale)}
      </span>
      <span style={{ fontWeight: 600, color: 'var(--p-color-text-success, #008060)' }}>
        {`+${formatNumber(grant.amount, locale)}`}
      </span>
      <span style={{ color: 'var(--p-color-text-primary, #202223)' }}>
        {sourceLabel(grant.bucketType, grant.cycleKey, grant.sourceLabel, t)}
        <span style={{ color: 'var(--p-color-text-secondary, #6d7175)' }}>
          {` · ${bucketLabel(grant.bucketType, grant.bucketLabel, t)}`}
        </span>
      </span>
      <span
        style={{
          fontWeight: 600,
          color: grant.remaining > 0
            ? 'var(--p-color-text-primary, #202223)'
            : 'var(--p-color-text-secondary, #6d7175)',
        }}
      >
        {formatNumber(grant.remaining, locale)}
      </span>
      <ExpiryCell grant={grant} timezone={timezone} />
    </div>
  );
}

/** 任务结果文案：进行中给进度，结束后给成功/失败明细，批次记录缺失时留空 */
function batchResultText(
  batch: CreditConsumptionBatchView,
  t: Translator,
  locale: Locale,
): string {
  if (!batch.status) return '—';

  if (batch.status === 'IN_PROGRESS') {
    return t('billing.ledger.result.inProgress', {
      done: formatNumber(batch.success + batch.failed, locale),
      total: formatNumber(batch.total, locale),
    });
  }

  const parts = [
    t('billing.ledger.result.success', {
      success: formatNumber(batch.success, locale),
      total: formatNumber(batch.total, locale),
    }),
  ];
  if (batch.failed > 0) {
    parts.push(t('billing.ledger.result.failed', { count: formatNumber(batch.failed, locale) }));
  }
  if (batch.skipped > 0) {
    parts.push(t('billing.ledger.result.skipped', { count: formatNumber(batch.skipped, locale) }));
  }
  return parts.join(' · ');
}

/** 消耗额度行 */
function ConsumptionRow({
  batch,
  isLast,
  timezone,
}: {
  batch: CreditConsumptionBatchView;
  isLast: boolean;
  timezone: string;
}) {
  const t = useT();
  const locale = useLocale();

  const statusStyle = batch.status
    ? BATCH_STATUS_STYLE[batch.status]
    : UNKNOWN_STATUS_STYLE;

  return (
    <div style={{ ...rowStyle(isLast), gridTemplateColumns: CONSUMPTION_GRID }}>
      <span style={{ color: 'var(--p-color-text-secondary, #6d7175)' }}>
        {formatDateTime(batch.eventAt, timezone, locale)}
      </span>
      <span>
        <span style={{ color: 'var(--p-color-text-primary, #202223)' }}>
          {t('billing.ledger.taskType.generation')}
        </span>
        <span style={{ color: 'var(--p-color-text-secondary, #6d7175)' }}>
          {` · #${batch.batchId.slice(-6)}`}
        </span>
        <span
          style={{
            display: 'inline-block',
            marginLeft: '8px',
            padding: '1px 8px',
            borderRadius: '4px',
            fontSize: '0.8125rem',
            fontWeight: 600,
            background: statusStyle.background,
            color: statusStyle.color,
          }}
        >
          {batchStatusLabel(batch.status, batch.statusLabel, t)}
        </span>
      </span>
      <span style={{ fontWeight: 600, color: 'var(--p-color-text-primary, #202223)' }}>
        {`−${formatNumber(batch.consumed, locale)}`}
      </span>
      <span style={{ color: 'var(--p-color-text-secondary, #6d7175)' }}>
        {batchResultText(batch, t, locale)}
      </span>
    </div>
  );
}

/**
 * 单个选项卡面板：加载态 / 错误态 / 空态 / 表格 + 加载更多。
 */
function LedgerPanel<T>({
  state,
  columns,
  headers,
  loadingText,
  emptyText,
  footnote,
  renderRow,
}: {
  state: PagedLedgerState<T>;
  columns: string;
  headers: string[];
  loadingText: string;
  emptyText: string;
  footnote: string;
  renderRow: (item: T, isLast: boolean) => ReactNode;
}) {
  const t = useT();

  if (state.loading) {
    return <Hint>{loadingText}</Hint>;
  }

  if (state.error && state.items.length === 0) {
    return (
      <s-box padding="base" borderRadius="base" borderWidth="base" background="subdued">
        <s-stack direction="block" gap="base">
          <s-text tone="caution">{state.error}</s-text>
          <button
            type="button"
            onClick={state.refresh}
            style={{
              alignSelf: 'flex-start',
              padding: '0.5rem 1rem',
              border: 'none',
              borderRadius: '0.5rem',
              background: 'var(--p-color-bg-fill-brand, #008060)',
              color: 'var(--p-color-text-brand-on-bg-fill, #ffffff)',
              font: 'inherit',
              fontWeight: 600,
              cursor: 'pointer',
            }}
          >
            {t('common.retry')}
          </button>
        </s-stack>
      </s-box>
    );
  }

  return (
    <s-stack direction="block" gap="base">
      {state.items.length === 0 ? (
        <Hint>{emptyText}</Hint>
      ) : (
        <TableFrame columns={columns} headers={headers}>
          {state.items.map((item, index) =>
            renderRow(item, index === state.items.length - 1),
          )}
        </TableFrame>
      )}

      <s-text tone="neutral">{footnote}</s-text>

      {state.error && state.items.length > 0 && <s-text tone="caution">{state.error}</s-text>}

      {state.hasMore && <LoadMoreButton loading={state.loadingMore} onClick={state.loadMore} />}
    </s-stack>
  );
}

export function CreditLedger() {
  const timezone = useTimezone();
  const t = useT();
  const [tab, setTab] = useState<CreditLedgerTabKey>('grants');
  const { grants, consumptions } = useCreditLedger();

  return (
    <s-stack direction="block" gap="base">
      <TabBar value={tab} onChange={setTab} />

      {tab === 'grants' ? (
        <LedgerPanel<CreditGrantView>
          state={grants}
          columns={GRANT_GRID}
          headers={GRANT_HEADER_KEYS.map((key) => t(key))}
          loadingText={t('billing.ledger.loadingGrants')}
          emptyText={t('billing.ledger.emptyGrants')}
          footnote={t('billing.ledger.footnoteGrants')}
          renderRow={(grant, isLast) => (
            <GrantRow key={grant.id} grant={grant} isLast={isLast} timezone={timezone} />
          )}
        />
      ) : (
        <LedgerPanel<CreditConsumptionBatchView>
          state={consumptions}
          columns={CONSUMPTION_GRID}
          headers={CONSUMPTION_HEADER_KEYS.map((key) => t(key))}
          loadingText={t('billing.ledger.loadingConsumptions')}
          emptyText={t('billing.ledger.emptyConsumptions')}
          footnote={t('billing.ledger.footnoteConsumptions')}
          renderRow={(batch, isLast) => (
            <ConsumptionRow
              key={batch.batchId}
              batch={batch}
              isLast={isLast}
              timezone={timezone}
            />
          )}
        />
      )}
    </s-stack>
  );
}
