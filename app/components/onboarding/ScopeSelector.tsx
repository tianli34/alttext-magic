/**
 * File: app/components/onboarding/ScopeSelector.tsx
 * Purpose: 首次扫描说明页中的 scope 勾选器。
 *          展示四类图片资源，允许用户勾选/取消需要扫描的类型。
 *
 * 注意：本项目使用 Polaris Web Components (Shadow DOM)，自定义样式通过
 *       HTML style 属性注入，s-text/s-heading 等组件仅支持有限的
 *       React props（id、children、tone 等特定属性）。
 */
import { useCallback } from "react";
import {
  type ScopeFlag,
  type ScopeFlagState,
  SCOPE_FLAG_ORDER,
} from "../../lib/scope-utils";
import { useT } from "../../i18n/provider";
import type { MessageKey } from "../../i18n/messages/zh-CN";

/**
 * scope flag 到字典 key 的映射。
 *
 * 与「设置」页共用同一组 key（`settings.scope.*` / `settings.scopeDesc.*`）：
 * 两处描述的是同一批图片资源，共用可以避免中英文案各自漂移。
 */
const SCOPE_LABEL_KEYS: Record<ScopeFlag, MessageKey> = {
  PRODUCT_MEDIA: "settings.scope.PRODUCT_MEDIA",
  FILES: "settings.scope.FILES",
  COLLECTION_IMAGE: "settings.scope.COLLECTION_IMAGE",
  ARTICLE_IMAGE: "settings.scope.ARTICLE_IMAGE",
};

/** scope flag 到描述的字典 key */
const SCOPE_DESCRIPTION_KEYS: Record<ScopeFlag, MessageKey> = {
  PRODUCT_MEDIA: "settings.scopeDesc.PRODUCT_MEDIA",
  FILES: "settings.scopeDesc.FILES",
  COLLECTION_IMAGE: "settings.scopeDesc.COLLECTION_IMAGE",
  ARTICLE_IMAGE: "settings.scopeDesc.ARTICLE_IMAGE",
};

export interface ScopeSelectorProps {
  /** 当前 scope 状态 */
  scopeFlags: ScopeFlagState;
  /** scope 状态变更回调 */
  onChange: (flags: ScopeFlagState) => void;
  /** 是否禁用交互 */
  disabled?: boolean;
}

export function ScopeSelector({
  scopeFlags,
  onChange,
  disabled = false,
}: ScopeSelectorProps) {
  const t = useT();

  const quickActionButtonStyle: React.CSSProperties = {
    padding: "0.5rem 0.875rem",
    border: "1px solid var(--p-color-border)",
    borderRadius: "0.75rem",
    background: "var(--p-color-bg-surface)",
    color: "var(--p-color-text)",
    font: "inherit",
    cursor: disabled ? "not-allowed" : "pointer",
    opacity: disabled ? 0.5 : 1,
  };

  const handleToggle = useCallback(
    (flag: ScopeFlag) => {
      onChange({
        ...scopeFlags,
        [flag]: !scopeFlags[flag],
      });
    },
    [scopeFlags, onChange],
  );

  const handleSelectAll = useCallback(() => {
    onChange({
      PRODUCT_MEDIA: true,
      FILES: true,
      COLLECTION_IMAGE: true,
      ARTICLE_IMAGE: true,
    });
  }, [onChange]);

  const handleDeselectAll = useCallback(() => {
    onChange({
      PRODUCT_MEDIA: false,
      FILES: false,
      COLLECTION_IMAGE: false,
      ARTICLE_IMAGE: false,
    });
  }, [onChange]);

  const enabledCount = SCOPE_FLAG_ORDER.filter(
    (flag) => scopeFlags[flag],
  ).length;
  const hasAnySelected = enabledCount > 0;

  return (
    <s-box padding="base" borderWidth="base" borderRadius="base">
      <s-stack direction="block" gap="base">
        {/* 标题行 */}
        <s-stack direction="block" gap="small">
          <s-heading>{t("settings.scanScope")}</s-heading>
          <s-text tone="neutral">
            （{t("settings.scopeSelected", {
              enabled: enabledCount,
              total: SCOPE_FLAG_ORDER.length,
            })}）
          </s-text>
        </s-stack>

        <s-text>{t("onboarding.scope.desc")}</s-text>

        {/* 全选/取消全选快捷操作 */}
        <s-stack direction="inline" gap="small">
          <button
            type="button"
            onClick={handleSelectAll}
            disabled={disabled}
            style={quickActionButtonStyle}
          >
            {t("onboarding.scope.selectAll")}
          </button>
          <button
            type="button"
            onClick={handleDeselectAll}
            disabled={disabled}
            style={quickActionButtonStyle}
          >
            {t("onboarding.scope.deselectAll")}
          </button>
        </s-stack>

        {/* 各 scope 勾选项 */}
        <s-stack direction="block" gap="small">
          {SCOPE_FLAG_ORDER.map((flag) => (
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
                网格：第 1 列复选框，第 2 列上标题下描述。
              */}
              <label
                htmlFor={`onboarding-scope-${flag}`}
                style={{
                  display: "grid",
                  gridTemplateColumns: "auto 1fr",
                  columnGap: "0.5rem",
                  alignItems: "center",
                  cursor: disabled ? "not-allowed" : "pointer",
                }}
              >
                <input
                  id={`onboarding-scope-${flag}`}
                  type="checkbox"
                  checked={scopeFlags[flag]}
                  onChange={() => handleToggle(flag)}
                  disabled={disabled}
                  style={{ minWidth: "1rem", minHeight: "1rem" }}
                />
                <strong>{t(SCOPE_LABEL_KEYS[flag])}</strong>
                <span style={{ gridColumn: 2, fontSize: "0.85em", color: "#6d7175" }}>
                  {t(SCOPE_DESCRIPTION_KEYS[flag])}
                </span>
              </label>
            </s-box>
          ))}
        </s-stack>

        {/* 未选择任何 scope 时的提示 */}
        {!hasAnySelected && (
          <s-box padding="small" background="subdued" borderRadius="base">
            <s-text tone="warning">{t("onboarding.scope.required")}</s-text>
          </s-box>
        )}
      </s-stack>
    </s-box>
  );
}
