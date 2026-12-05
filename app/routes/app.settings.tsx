/**
 * File: app/routes/app.settings.tsx
 * Purpose: 设置页：扫描范围勾选（保存后无需重新扫描即生效）、当前计划摘要、
 *          帮助与支持入口。文案全部走 i18n。
 */
import { useState, useEffect, useCallback } from "react";
import { useLocation } from "react-router";
import type { ScopeFlagState } from "../lib/scope-utils";
import { SCOPE_FLAG_ORDER } from "../lib/scope-utils";
import { buildAppPath } from "../lib/app-navigation";
import { formatNumber } from "../lib/format";
import { useLocale, useT } from "../i18n/provider";
import type { MessageKey } from "../i18n/messages/zh-CN";

interface ScopeSettings {
  scanScopeFlags: ScopeFlagState;
  lastPublishedScopeFlags: ScopeFlagState | null;
  effectiveReadScopeFlags: ScopeFlagState;
}

interface PlanInfo {
  planKey: string;
  displayName: string;
  monthlyQuota: number;
  incrementalScanEnabled: boolean;
}

interface HelpLinks {
  faq: string;
  contact: string;
  docs: string;
}

interface SettingsData {
  scopes: ScopeSettings;
  plan: PlanInfo;
  helpLinks: HelpLinks;
}

/** 扫描范围：标签与说明都用 i18n key，渲染时再翻译 */
const SCOPE_LABEL_KEYS: Record<string, MessageKey> = {
  PRODUCT_MEDIA: "settings.scope.PRODUCT_MEDIA",
  FILES: "settings.scope.FILES",
  COLLECTION_IMAGE: "settings.scope.COLLECTION_IMAGE",
  ARTICLE_IMAGE: "settings.scope.ARTICLE_IMAGE",
};

const SCOPE_DESCRIPTION_KEYS: Record<string, MessageKey> = {
  PRODUCT_MEDIA: "settings.scopeDesc.PRODUCT_MEDIA",
  FILES: "settings.scopeDesc.FILES",
  COLLECTION_IMAGE: "settings.scopeDesc.COLLECTION_IMAGE",
  ARTICLE_IMAGE: "settings.scopeDesc.ARTICLE_IMAGE",
};

export default function AppSettingsPage() {
  const location = useLocation();
  const t = useT();
  const locale = useLocale();
  const [settings, setSettings] = useState<SettingsData | null>(null);
  const [loading, setLoading] = useState(true);
  const [fetchError, setFetchError] = useState<string | null>(null);

  const [scopeFlags, setScopeFlags] = useState<ScopeFlagState | null>(null);
  const [originalScopeFlags, setOriginalScopeFlags] = useState<ScopeFlagState | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [toastMessage, setToastMessage] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    (async () => {
      setLoading(true);
      setFetchError(null);
      try {
        const res = await fetch("/api/settings", { signal: controller.signal });
        if (!res.ok) throw new Error(t("settings.requestFailed", { status: res.status }));
        const data = await res.json() as SettingsData;
        setSettings(data);
        setScopeFlags(data.scopes.scanScopeFlags);
        setOriginalScopeFlags(data.scopes.scanScopeFlags);
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") return;
        setFetchError(err instanceof Error ? err.message : t("settings.loadFailed"));
      } finally {
        setLoading(false);
      }
    })();
    return () => controller.abort();
  }, [t]);

  const handleToggle = useCallback((flag: string) => {
    setScopeFlags((prev) => prev ? { ...prev, [flag]: !prev[flag as keyof ScopeFlagState] } : prev);
  }, []);

  const hasChanges = scopeFlags && originalScopeFlags &&
    SCOPE_FLAG_ORDER.some((f) => scopeFlags[f] !== originalScopeFlags[f]);

  const handleSave = useCallback(async () => {
    if (!scopeFlags || !hasChanges) return;
    setSaving(true);
    setSaveError(null);

    try {
      const res = await fetch("/api/settings/scopes", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          products: scopeFlags.PRODUCT_MEDIA,
          files: scopeFlags.FILES,
          collections: scopeFlags.COLLECTION_IMAGE,
          articles: scopeFlags.ARTICLE_IMAGE,
        }),
      });

      if (!res.ok) {
        const body = await res.json() as { error?: string };
        setSaveError(
          body.error ?? t("settings.saveFailed", { status: res.status }),
        );
        setSaving(false);
        return;
      }

      setOriginalScopeFlags({ ...scopeFlags });
      setToastMessage(t("settings.scopeUpdated"));
      setTimeout(() => setToastMessage(null), 3000);
    } catch {
      setSaveError(t("common.networkError"));
    } finally {
      setSaving(false);
    }
  }, [scopeFlags, hasChanges, t]);

  if (loading) {
    return (
      <s-page heading={t("settings.title")}>
        <s-section heading={t("settings.title")}>
          <s-box padding="base" borderRadius="base" background="subdued" borderWidth="base">
            <s-text tone="neutral">{t("settings.loading")}</s-text>
          </s-box>
        </s-section>
      </s-page>
    );
  }

  if (fetchError) {
    return (
      <s-page heading={t("settings.title")}>
        <s-section heading={t("settings.title")}>
          <s-box padding="base" borderRadius="base" background="strong">
            <s-text tone="critical">{fetchError}</s-text>
          </s-box>
        </s-section>
      </s-page>
    );
  }

  if (!settings || !scopeFlags) return null;

  const enabledCount = SCOPE_FLAG_ORDER.filter((f) => scopeFlags[f]).length;

  const saveButtonDisabled = !hasChanges || saving;
  const saveButtonStyle: React.CSSProperties = {
    padding: "0.625rem 1rem",
    border: "none",
    borderRadius: "0.75rem",
    background: saveButtonDisabled
      ? "var(--p-color-bg-fill-disabled)"
      : "var(--p-color-bg-fill-brand)",
    color: saveButtonDisabled
      ? "var(--p-color-text-disabled)"
      : "var(--p-color-text-brand-on-bg-fill)",
    font: "inherit",
    fontWeight: 600,
    cursor: saveButtonDisabled ? "not-allowed" : "pointer",
  };

  return (
    <s-page heading={t("settings.title")}>
      {toastMessage && <s-toast content={toastMessage} />}

      {/* ── 扫描范围 ── */}
      <s-section heading={t("settings.scanScope")}>
        <s-stack direction="block" gap="base">
          <s-text>{t("settings.scanScope.desc")}</s-text>

          <s-box padding="base" borderWidth="base" borderRadius="base">
            <s-stack direction="block" gap="base">
              <s-stack direction="inline" gap="small">
                <s-text tone="neutral">
                  {t("settings.scopeSelected", {
                    enabled: formatNumber(enabledCount, locale),
                    total: formatNumber(SCOPE_FLAG_ORDER.length, locale),
                  })}
                </s-text>
              </s-stack>

              <s-stack direction="block" gap="small">
                {SCOPE_FLAG_ORDER.map((flag) => {
                  const labelKey = SCOPE_LABEL_KEYS[flag];
                  const descriptionKey = SCOPE_DESCRIPTION_KEYS[flag];
                  return (
                  <s-box
                    key={flag}
                    padding="small"
                    borderWidth="base"
                    borderRadius="base"
                    background={scopeFlags[flag] ? "subdued" : "base"}
                  >
                    {/*
                      布局用 label 自身的 grid（而不是再套一层 div）：
                      jsx-a11y 的 label-has-associated-control 只往下看 2 层，
                      多套一层容器会让「文案来自字典」被判成没有可访问文本。
                    */}
                    <label
                      htmlFor={`scope-flag-${flag}`}
                      style={{
                        display: "grid",
                        gridTemplateColumns: "auto 1fr",
                        columnGap: "0.5rem",
                        alignItems: "center",
                        cursor: "pointer",
                      }}
                    >
                      <input
                        id={`scope-flag-${flag}`}
                        type="checkbox"
                        checked={scopeFlags[flag]}
                        onChange={() => handleToggle(flag)}
                        style={{ minWidth: "1rem", minHeight: "1rem" }}
                      />
                      <strong>{labelKey ? t(labelKey) : flag}</strong>
                      <span style={{ gridColumn: 2, fontSize: "0.85em", color: "#6d7175" }}>
                        {descriptionKey ? t(descriptionKey) : ""}
                      </span>
                    </label>
                  </s-box>
                  );
                })}
              </s-stack>
            </s-stack>
          </s-box>

          <s-stack direction="inline" gap="base">
            <button
              type="button"
              onClick={handleSave}
              disabled={saveButtonDisabled}
              style={saveButtonStyle}
            >
              {saving ? t("common.saving") : t("common.save")}
            </button>
            {hasChanges && (
              <s-text tone="neutral">{t("settings.unsaved")}</s-text>
            )}
          </s-stack>

          {saveError && (
            <s-box padding="small" borderRadius="base" background="strong">
              <s-text tone="critical">{saveError}</s-text>
            </s-box>
          )}
        </s-stack>
      </s-section>

      {/* ── 当前计划 ── */}
      <s-section heading={t("settings.currentPlan")}>
        <s-box padding="base" borderWidth="base" borderRadius="base">
          <s-stack direction="block" gap="base">
            <s-stack direction="inline" gap="small">
              <s-text tone="neutral">{t("settings.planLabel")}</s-text>
              <s-text><strong>{settings.plan.displayName}</strong></s-text>
            </s-stack>

            <s-stack direction="inline" gap="small">
              <s-text tone="neutral">{t("settings.monthlyQuotaLabel")}</s-text>
              <s-text>
                {t("settings.monthlyQuotaValue", {
                  count: formatNumber(settings.plan.monthlyQuota, locale),
                })}
              </s-text>
            </s-stack>

            <s-stack direction="inline" gap="small">
              <s-text tone="neutral">{t("settings.incrementalLabel")}</s-text>
              <s-text>
                {settings.plan.incrementalScanEnabled
                  ? t("settings.enabled")
                  : t("settings.disabled")}
              </s-text>
            </s-stack>

            <s-stack direction="inline" gap="small">
              <a
                href={buildAppPath("/app/billing", location.search)}
                style={{
                  color: "var(--p-color-text-link)",
                  textDecoration: "underline",
                  cursor: "pointer",
                }}
              >
                {t("settings.upgrade")}
              </a>
            </s-stack>
          </s-stack>
        </s-box>
      </s-section>

      {/* ── 帮助与支持 ── */}
      <s-section heading={t("settings.help")}>
        <s-box padding="base" borderWidth="base" borderRadius="base">
          <s-stack direction="block" gap="small">
            <a
              href={settings.helpLinks.faq}
              target="_blank"
              rel="noopener noreferrer"
              style={{
                color: "var(--p-color-text-link)",
                textDecoration: "underline",
              }}
            >
              {t("settings.help.faq")}
            </a>
            <a
              href={settings.helpLinks.contact}
              target="_blank"
              rel="noopener noreferrer"
              style={{
                color: "var(--p-color-text-link)",
                textDecoration: "underline",
              }}
            >
              {t("settings.help.contact")}
            </a>
            <a
              href={settings.helpLinks.docs}
              target="_blank"
              rel="noopener noreferrer"
              style={{
                color: "var(--p-color-text-link)",
                textDecoration: "underline",
              }}
            >
              {t("settings.help.docs")}
            </a>
          </s-stack>
        </s-box>
      </s-section>
    </s-page>
  );
}
