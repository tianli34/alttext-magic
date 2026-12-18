/**
 * File: app/components/onboarding/OnboardingPage.tsx
 * Purpose: 首次扫描说明页的展示与交互组件。
 *          正式路由和开发预览路由共用此组件，避免预览加载服务端依赖。
 */
import { useState, useCallback } from "react";
import { useLoaderData, useLocation, useNavigate } from "react-router";
import { ScanNotice } from "./ScanNotice";
import { ScopeSelector } from "./ScopeSelector";
import {
  type ScopeFlagState,
  DEFAULT_SCOPE_FLAG_STATE,
  listEnabledScopeFlags,
} from "../../lib/scope-utils";
import { buildAppPath } from "../../lib/app-navigation";
import { extractResponseError, parseJsonResponse } from "../../lib/http-error";
import { SCAN_NOTICE_VERSION } from "../../../shared/constants";
import { useT } from "../../i18n/provider";

/** 页面 loader 需要的数据；preview 仅用于开发预览时阻止真实提交。 */
export interface OnboardingLoaderData {
  needsNoticeAck: boolean;
  noticeVersion: string;
  scanScopeFlags: ScopeFlagState;
  preview?: boolean;
}

export function OnboardingPage() {
  const t = useT();
  const loaderData = useLoaderData() as OnboardingLoaderData;
  const location = useLocation();
  const navigate = useNavigate();

  const { noticeVersion, scanScopeFlags, preview = false } = loaderData;

  // scope 勾选状态，初始使用 loader 返回的当前配置
  const [scopeFlags, setScopeFlags] = useState<ScopeFlagState>(
    scanScopeFlags ?? DEFAULT_SCOPE_FLAG_STATE,
  );

  // 是否确认阅读说明
  const [acknowledged, setAcknowledged] = useState(false);

  // 提交中状态
  const [submitting, setSubmitting] = useState(false);

  // 错误信息
  const [error, setError] = useState<string | null>(null);

  const enabledScopeCount = listEnabledScopeFlags(scopeFlags).length;
  const hasAnyScope = enabledScopeCount > 0;
  const canSubmit = !preview && acknowledged && hasAnyScope && !submitting;
  const submitLabel = hasAnyScope
    ? t("onboarding.submitWithScope", { count: enabledScopeCount })
    : t("onboarding.submit");
  const submitButtonStyle: React.CSSProperties = {
    padding: "0.625rem 1rem",
    border: "none",
    borderRadius: "0.75rem",
    background: canSubmit
      ? "var(--p-color-bg-fill-brand)"
      : "var(--p-color-bg-fill-disabled)",
    color: canSubmit
      ? "var(--p-color-text-brand-on-bg-fill)"
      : "var(--p-color-text-disabled)",
    font: "inherit",
    fontWeight: 600,
    cursor: canSubmit ? "pointer" : "not-allowed",
  };

  const handleScopeChange = useCallback((flags: ScopeFlagState) => {
    setScopeFlags(flags);
  }, []);

  const handleAcknowledgeChange = useCallback((ack: boolean) => {
    setAcknowledged(ack);
  }, []);

  const handleSubmit = useCallback(async () => {
    if (!canSubmit) return;

    setSubmitting(true);
    setError(null);

    try {
      const response = await fetch("/api/scan/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          scopeFlags,
          noticeVersion: noticeVersion || SCAN_NOTICE_VERSION,
        }),
      });

      if (!response.ok) {
        setError(await extractResponseError(response));
        setSubmitting(false);
        return;
      }

      // 提取 scanJobId → 回到 Dashboard，由其进度浮窗自动展示扫描进度
      await parseJsonResponse<unknown>(response);
      navigate(buildAppPath("/app", location.search));
    } catch {
      setError(t("common.networkError"));
      setSubmitting(false);
    }
  }, [canSubmit, scopeFlags, noticeVersion, navigate, location.search, t]);

  return (
    <s-page heading={t("onboarding.title")}>
      <s-section heading={t("onboarding.sectionTitle")}>
        <s-stack direction="block" gap="base">
          {preview && (
            <s-box padding="small" background="subdued" borderRadius="base">
              <s-text tone="neutral">{t("onboarding.previewMode")}</s-text>
            </s-box>
          )}

          {/* 简短摘要，详细条款默认折叠 */}
          <ScanNotice />

          {/* 扫描范围只在这里统一展示和选择 */}
          <ScopeSelector
            scopeFlags={scopeFlags}
            onChange={handleScopeChange}
            disabled={submitting}
          />

          {/* 错误信息 */}
          {error && (
            <s-box padding="small" background="strong" borderRadius="base">
              <s-text tone="critical">{error}</s-text>
            </s-box>
          )}

          {/* 确认与操作放在一起，避免用户在长页面底部迷失 */}
          <s-box
            padding="base"
            borderWidth="base"
            borderRadius="base"
            background="strong"
          >
            <label
              htmlFor="onboarding-notice-ack"
              style={{
                display: "flex",
                alignItems: "flex-start",
                gap: "0.5rem",
                cursor: "pointer",
              }}
            >
              <input
                id="onboarding-notice-ack"
                type="checkbox"
                checked={acknowledged}
                onChange={(event) =>
                  handleAcknowledgeChange(event.target.checked)
                }
                style={{
                  marginTop: "0.2rem",
                  minWidth: "1rem",
                  minHeight: "1rem",
                }}
              />
              <s-text>{t("onboarding.notice.ack")}</s-text>
            </label>
          </s-box>

          {/* 初始状态使用中性引导，不把未操作误呈现为错误 */}
          {!acknowledged && (
            <s-text tone="neutral">{t("onboarding.actionHint")}</s-text>
          )}
          {acknowledged && !hasAnyScope && (
            <s-box padding="small" background="strong" borderRadius="base">
              <s-text tone="caution">{t("onboarding.error.noScope")}</s-text>
            </s-box>
          )}

          <s-stack direction="inline" gap="base">
            <button
              type="button"
              onClick={handleSubmit}
              disabled={!canSubmit}
              aria-label={submitLabel}
              style={submitButtonStyle}
            >
              {submitting ? t("onboarding.submitting") : submitLabel}
            </button>
            {submitting && (
              <s-text tone="neutral">{t("onboarding.creatingJob")}</s-text>
            )}
          </s-stack>
        </s-stack>
      </s-section>
    </s-page>
  );
}
