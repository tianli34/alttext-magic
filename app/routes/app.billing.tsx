/**
 * File: app/routes/app.billing.tsx
 * Purpose: Billing 计费页面 —— 展示当前计划、配额与额度明细。
 *
 * ### 托管定价下的职责变化
 * 方案选择、换档、降级全部由 Shopify 托管方案页完成（点击计划卡片即跳转），
 * 本页面不再创建订阅，只做两件事：
 * 1. 从 Shopify 回跳时（URL 带 `plan_handle`）调用一次订阅同步；
 * 2. 展示本地订阅状态与额度明细。
 *
 * 说明：同步通过资源路由 `/api/billing/sync` 完成而不是页面 loader ——
 * 嵌入式 iframe 的首次文档请求没有会话令牌，页面 loader 无法安全鉴权。
 */
import { useEffect, useRef, useState, useCallback } from 'react';
import { useBillingSummary } from '../hooks/useBillingSummary';
import { useChangePlan } from '../hooks/useChangePlan';
import { QuotaBreakdown } from '../components/billing/QuotaBreakdown';
import { CreditLedger } from '../components/billing/CreditLedger';
import { BillingIntervalToggle } from '../components/billing/BillingIntervalToggle';
import { PlanCard } from '../components/billing/PlanCard';
import planGridStyles from '../components/billing/BillingGrid.module.css';
import type { BillingInterval, PlanKey } from '../components/billing/types';
import { useT } from '../i18n/provider';

export default function AppBillingPage() {
  const t = useT();
  const { data, loading, error, refresh } = useBillingSummary();
  const { changing, changeError, changePlan } = useChangePlan();

  // 月付/年付展示切换（默认使用当前实际的计费周期）
  const [displayInterval, setDisplayInterval] = useState<BillingInterval>(
    data?.billingInterval ?? 'MONTHLY',
  );

  const handleIntervalChange = useCallback(
    (interval: BillingInterval) => {
      setDisplayInterval(interval);
    },
    [],
  );

  // 托管方案页回跳：URL 会带 plan_handle，同步一次真实订阅状态后再刷新
  const [syncing, setSyncing] = useState(false);
  const syncStartedRef = useRef(false);

  useEffect(() => {
    if (typeof window === 'undefined' || syncStartedRef.current) return;

    const params = new URLSearchParams(window.location.search);
    if (!params.has('plan_handle')) return;

    syncStartedRef.current = true;

    const planHandle = params.get('plan_handle');
    params.delete('plan_handle');
    const rest = params.toString();
    const cleanUrl = `${window.location.pathname}${rest ? `?${rest}` : ''}`;

    void (async () => {
      // 让出一帧再更新状态：effect 内同步 setState 会触发级联渲染
      await Promise.resolve();
      setSyncing(true);

      try {
        await fetch('/api/billing/sync', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ planHandle }),
        });
      } catch {
        // 同步失败不阻断页面：billing-sync 定时任务会兜底收敛
      }

      window.history.replaceState({}, '', cleanUrl);
      setSyncing(false);
      refresh();
    })();
  }, [refresh]);

  // 计划变更：跳转 Shopify 托管方案页，变更结果由回跳后的同步收敛
  const handlePlanAction = useCallback(
    async (planKey: PlanKey, interval: BillingInterval) => {
      try {
        await changePlan(planKey, interval);
      } catch {
        // 错误已在 hook 中处理
      }
    },
    [changePlan],
  );

  /* ---------------------------------------------------------------- */
  /*  Loading 状态                                                      */
  /* ---------------------------------------------------------------- */
  if (loading && !data) {
    return (
      <s-page heading={t('billing.title')}>
        <s-section heading={t('billing.loadingSection')}>
          <s-box
            padding="base"
            borderRadius="base"
            borderWidth="base"
            background="subdued"
          >
            <s-stack direction="block" gap="base">
              <s-text>{t('billing.loading')}</s-text>
              {/* 骨架占位 */}
              <div
                style={{
                  height: '120px',
                  background:
                    'var(--p-color-bg-surface-secondary, #e4e5e7)',
                  borderRadius: '8px',
                }}
              />
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(4, 1fr)',
                  gap: '16px',
                }}
              >
                {Array.from({ length: 4 }).map((_, i) => (
                  <div
                    key={i}
                    style={{
                      height: '200px',
                      background:
                        'var(--p-color-bg-surface-secondary, #e4e5e7)',
                      borderRadius: '8px',
                    }}
                  />
                ))}
              </div>
            </s-stack>
          </s-box>
        </s-section>
      </s-page>
    );
  }

  /* ---------------------------------------------------------------- */
  /*  Error 状态                                                        */
  /* ---------------------------------------------------------------- */
  if (error && !data) {
    return (
      <s-page heading={t('billing.title')}>
        <s-section heading={t('billing.loadFailedSection')}>
          <s-box
            padding="base"
            borderRadius="base"
            borderWidth="base"
            background="subdued"
          >
            <s-stack direction="block" gap="base">
              <s-text tone="caution">{error}</s-text>
              <button
                type="button"
                onClick={refresh}
                style={{
                  display: 'inline-block',
                  padding: '0.5rem 1rem',
                  border: 'none',
                  borderRadius: '0.5rem',
                  background:
                    'var(--p-color-bg-fill-brand, #008060)',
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
        </s-section>
      </s-page>
    );
  }

  /* ---------------------------------------------------------------- */
  /*  空状态（无数据但无错误）                                            */
  /* ---------------------------------------------------------------- */
  if (!data) {
    return (
      <s-page heading={t('billing.title')}>
        <s-section heading={t('billing.emptySection')}>
          <s-box
            padding="base"
            borderRadius="base"
            borderWidth="base"
            background="subdued"
          >
            <s-text tone="neutral">{t('billing.empty')}</s-text>
          </s-box>
        </s-section>
      </s-page>
    );
  }

  /* ---------------------------------------------------------------- */
  /*  正常渲染                                                          */
  /* ---------------------------------------------------------------- */
  // 购买列表只展示公开档位；private plan（MAX）不公开，不能引导商家去 Shopify
  // 方案页购买（该页不展示它）。但商家已是 MAX 时必须保留其卡片，否则会失去
  // 「当前计划」标识，因此按「公开 或 当前计划」过滤。
  const visiblePlans = data.plans.filter(
    (plan) => plan.isPublic || plan.planKey === data.currentPlan,
  );

  return (
    <s-page heading={t('billing.title')}>
      {/* 全局错误提示 */}
      {(changeError) && (
        <s-section>
          <s-box
            padding="base"
            borderRadius="base"
            borderWidth="base"
            background="subdued"
          >
            <s-text tone="caution">
              {changeError}
            </s-text>
          </s-box>
        </s-section>
      )}

      {/* 从 Shopify 方案页回跳后的同步提示 */}
      {syncing && (
        <s-section>
          <s-box
            padding="base"
            borderRadius="base"
            borderWidth="base"
            background="subdued"
          >
            <s-text>{t('billing.syncHint')}</s-text>
          </s-box>
        </s-section>
      )}

      {/* 1. 计划选择 */}
      <s-section heading={t('billing.selectPlan')}>
        <s-text tone="neutral">{t('billing.selectPlan.desc')}</s-text>

        <BillingIntervalToggle
          value={displayInterval}
          onChange={handleIntervalChange}
          disabled={changing}
        />

        <div className={planGridStyles.planGrid}>
          {visiblePlans.map((plan) => (
            <PlanCard
              key={plan.planKey}
              plan={plan}
              interval={displayInterval}
              isCurrentPlan={plan.planKey === data.currentPlan}
              currentPlan={data.currentPlan}
              onAction={handlePlanAction}
              actionDisabled={changing}
              planSelectionUrl={data.planSelectionUrl}
            />
          ))}
        </div>
      </s-section>

      {/* 2. 当前计划与配额 */}
      <s-section heading={t('billing.currentPlanAndQuota')}>
        <QuotaBreakdown data={data} />
      </s-section>

      {/* 3. 额度明细（来源 + 流水） */}
      <s-section heading={t('billing.ledger')}>
        <CreditLedger />
      </s-section>
    </s-page>
  );
}
