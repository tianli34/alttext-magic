/**
 * File: app/hooks/useChangePlan.ts
 * Purpose: POST /api/billing/change-plan 的 hook。
 *          托管定价下订阅只能由商家在 Shopify 方案页确认，
 *          因此接口返回的是方案页地址，前端在顶层窗口打开即可。
 */
import { useState, useCallback } from 'react';
import type { PlanKey, BillingInterval, ChangePlanResponse } from '../components/billing/types';
import { openTopLevel } from '../lib/top-navigation';
import { parseJsonResponse } from '../lib/http-error';
import { useT } from '../i18n/provider';

interface UseChangePlanResult {
  /** 请求中 */
  changing: boolean;
  /** 错误信息 */
  changeError: string | null;
  /** 发起计划变更（跳转 Shopify 托管的方案选择页） */
  changePlan: (plan: PlanKey, interval: BillingInterval) => Promise<void>;
}

export function useChangePlan(): UseChangePlanResult {
  const t = useT();
  const [changing, setChanging] = useState(false);
  const [changeError, setChangeError] = useState<string | null>(null);

  const changePlan = useCallback(
    async (plan: PlanKey, interval: BillingInterval) => {
      setChanging(true);
      setChangeError(null);

      try {
        const response = await fetch('/api/billing/change-plan', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          // 计划与周期仅用于日志：实际选择由商家在 Shopify 方案页完成
          body: JSON.stringify({ plan, interval }),
        });

        const result = await parseJsonResponse<ChangePlanResponse>(response);

        if (!response.ok || result.error || !result.redirectUrl) {
          throw new Error(result.error || t('billing.requestFailed', { status: response.status }));
        }

        // 顶层跳转到 Shopify 托管方案页（嵌入 iframe 内不可直访 window.top.location）
        openTopLevel(result.redirectUrl);
      } catch (err) {
        setChangeError(
          err instanceof Error ? err.message : t('billing.changePlanFailed'),
        );
        throw err;
      } finally {
        setChanging(false);
      }
    },
    [t],
  );

  return { changing, changeError, changePlan };
}
