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
 */
import { useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';

import { useTimezone } from '../../lib/timezone';
import { formatDateTime, formatNumber } from '../../lib/format';
import { useCreditLedger } from '../../hooks/useCreditLedger';
import type { PagedLedgerState } from '../../hooks/useCreditLedger';
import type {
  CreditConsumptionBatchView,
  CreditGrantView,
  CreditLedgerTabKey,
  GenerationBatchStatusKey,
} from './types';

/** 选项卡定义（默认第一个：获得额度） */
const TABS: ReadonlyArray<{ key: CreditLedgerTabKey; label: string }> = [
  { key: 'grants', label: '获得额度' },
  { key: 'consumptions', label: '消耗额度' },
];

/** 获得额度表格列宽：时间 / 额度 / 额度来源 / 当前剩余 / 到期时间 */
const GRANT_GRID = '1.4fr 0.6fr 1.7fr 0.8fr 1.7fr';

/** 消耗额度表格列宽：时间 / 任务批次 / 消耗额度 / 任务结果 */
const CONSUMPTION_GRID = '1.7fr 1.6fr 0.8fr 2.2fr';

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
            {tab.label}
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
        {loading ? '加载中…' : '加载更多'}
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
  if (grant.neverExpires) {
    return <span style={{ color: 'var(--p-color-text-secondary, #6d7175)' }}>不过期</span>;
  }

  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
      <span style={{ color: 'var(--p-color-text-secondary, #6d7175)' }}>
        {formatDateTime(grant.expiresAt ?? '', timezone)}
      </span>
      {(grant.expired || grant.voided) && (
        <span style={EXPIRY_STALE_STYLE}>{grant.voided ? '已作废' : '已过期'}</span>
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
  return (
    <div style={{ ...rowStyle(isLast), gridTemplateColumns: GRANT_GRID }}>
      <span style={{ color: 'var(--p-color-text-secondary, #6d7175)' }}>
        {formatDateTime(grant.eventAt, timezone)}
      </span>
      <span style={{ fontWeight: 600, color: 'var(--p-color-text-success, #008060)' }}>
        {`+${formatNumber(grant.amount)}`}
      </span>
      <span style={{ color: 'var(--p-color-text-primary, #202223)' }}>
        {grant.sourceLabel}
        <span style={{ color: 'var(--p-color-text-secondary, #6d7175)' }}>
          {` · ${grant.bucketLabel}`}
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
        {formatNumber(grant.remaining)}
      </span>
      <ExpiryCell grant={grant} timezone={timezone} />
    </div>
  );
}

/** 任务结果文案：进行中给进度，结束后给成功/失败明细，批次记录缺失时留空 */
function batchResultText(batch: CreditConsumptionBatchView): string {
  if (!batch.status) return '—';

  if (batch.status === 'IN_PROGRESS') {
    return `进行中 ${batch.success + batch.failed} / ${batch.total}`;
  }

  const parts = [`成功 ${batch.success} / 共 ${batch.total}`];
  if (batch.failed > 0) parts.push(`失败 ${batch.failed}`);
  if (batch.skipped > 0) parts.push(`跳过 ${batch.skipped}`);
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
  const statusStyle = batch.status
    ? BATCH_STATUS_STYLE[batch.status]
    : UNKNOWN_STATUS_STYLE;

  return (
    <div style={{ ...rowStyle(isLast), gridTemplateColumns: CONSUMPTION_GRID }}>
      <span style={{ color: 'var(--p-color-text-secondary, #6d7175)' }}>
        {formatDateTime(batch.eventAt, timezone)}
      </span>
      <span>
        <span style={{ color: 'var(--p-color-text-primary, #202223)' }}>{batch.typeLabel}</span>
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
          {batch.statusLabel}
        </span>
      </span>
      <span style={{ fontWeight: 600, color: 'var(--p-color-text-primary, #202223)' }}>
        {`−${formatNumber(batch.consumed)}`}
      </span>
      <span style={{ color: 'var(--p-color-text-secondary, #6d7175)' }}>
        {batchResultText(batch)}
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
            重试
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
  const [tab, setTab] = useState<CreditLedgerTabKey>('grants');
  const { grants, consumptions } = useCreditLedger();

  return (
    <s-stack direction="block" gap="base">
      <TabBar value={tab} onChange={setTab} />

      {tab === 'grants' ? (
        <LedgerPanel<CreditGrantView>
          state={grants}
          columns={GRANT_GRID}
          headers={['时间', '额度', '额度来源', '当前剩余', '到期时间']}
          loadingText="正在加载获得额度明细…"
          emptyText="暂无额度发放记录。"
          footnote="「当前剩余」为该来源截至目前仍可用的额度，已扣除消耗、冻结与过期作废；已过期、已作废的来源剩余为 0。"
          renderRow={(grant, isLast) => (
            <GrantRow key={grant.id} grant={grant} isLast={isLast} timezone={timezone} />
          )}
        />
      ) : (
        <LedgerPanel<CreditConsumptionBatchView>
          state={consumptions}
          columns={CONSUMPTION_GRID}
          headers={['时间', '任务批次', '消耗额度', '任务结果']}
          loadingText="正在加载消耗额度明细…"
          emptyText="暂无额度消耗记录。"
          footnote="按任务批次聚合：同一批次内的多次消耗合并为一行；冻结只是预占，未产生消耗的任务与到期作废额度不在此表。"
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
