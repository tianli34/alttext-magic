/**
 * File: app/components/onboarding/ScanNotice.tsx
 * Purpose: 首次扫描说明页的简短摘要与可折叠详细条款。
 *          扫描范围由 ScopeSelector 统一展示，确认 checkbox 由页面操作区负责。
 *
 * 文案全部走 i18n；句中的加粗用字典里的 `**强调**` 标记表达，
 * 由 `<RichMessage>` 还原 —— 这几处否定表述（「不在本次扫描范围」「不替代合规审查」）
 * 的视觉强调属于信息层级，不能因为翻译而丢失。
 */
import { useT } from "../../i18n/provider";
import { RichMessage } from "../../i18n/rich-text";
import type { MessageKey } from "../../i18n/messages/zh-CN";

/** 留存期限表格的行 */
const RETENTION_ROWS: ReadonlyArray<{
  dataKey: MessageKey;
  ruleKey: MessageKey;
}> = [
  {
    dataKey: "onboarding.notice.retentionScanCache",
    ruleKey: "onboarding.notice.retentionScanCacheRule",
  },
  {
    dataKey: "onboarding.notice.retentionDraft",
    ruleKey: "onboarding.notice.retentionDraftRule",
  },
  {
    dataKey: "onboarding.notice.retentionAudit",
    ruleKey: "onboarding.notice.retentionAuditRule",
  },
  {
    dataKey: "onboarding.notice.retentionDecorative",
    ruleKey: "onboarding.notice.retentionDecorativeRule",
  },
];

/** 表格单元格样式（Polaris Web Components 走 Shadow DOM，只能内联样式） */
const CELL_STYLE = { padding: "0.25rem 0.5rem" };
const HEAD_CELL_STYLE = {
  ...CELL_STYLE,
  textAlign: "left" as const,
  borderBottom: "1px solid var(--p-color-border)",
};

const DETAILS_STYLE: React.CSSProperties = {
  border: "1px solid var(--p-color-border)",
  borderRadius: "0.75rem",
  background: "var(--p-color-bg-surface)",
};

const SUMMARY_STYLE: React.CSSProperties = {
  padding: "0.875rem 1rem",
  cursor: "pointer",
  fontWeight: 600,
  color: "var(--p-color-text)",
};

export function ScanNotice() {
  const t = useT();

  return (
    <s-stack direction="block" gap="base">
      {/* 前屏只保留最重要的扫描边界 */}
      <s-box
        padding="base"
        borderWidth="base"
        borderRadius="base"
        background="subdued"
      >
        <s-stack direction="block" gap="small">
          <s-heading>{t("onboarding.notice.summaryHeading")}</s-heading>
          <s-paragraph>{t("onboarding.notice.summaryIntro")}</s-paragraph>
          <s-box padding="small" background="base" borderRadius="base">
            <s-text>
              <RichMessage text={t("onboarding.notice.excluded")} />
            </s-text>
          </s-box>
          <s-text tone="neutral">{t("onboarding.notice.purposeNoAds")}</s-text>
        </s-stack>
      </s-box>

      {/* 详细条款默认折叠，保持首屏可扫读 */}
      <details style={DETAILS_STYLE}>
        <summary style={SUMMARY_STYLE}>
          {t("onboarding.notice.detailsSummary")}
        </summary>
        <div style={{ padding: "0 1rem 1rem" }}>
          <s-stack direction="block" gap="base">
            {/* 用途说明 */}
            <s-box
              padding="base"
              borderWidth="base"
              borderRadius="base"
              background="subdued"
            >
              <s-stack direction="block" gap="small">
                <s-heading>{t("onboarding.notice.purposeHeading")}</s-heading>
                <s-paragraph>{t("onboarding.notice.purposeIntro")}</s-paragraph>
                <s-stack direction="block" gap="small">
                  <s-text>
                    <RichMessage
                      text={t("onboarding.notice.purposeIdentify")}
                    />
                  </s-text>
                  <s-text>
                    <RichMessage
                      text={t("onboarding.notice.purposeDashboard")}
                    />
                  </s-text>
                  <s-text>
                    <RichMessage
                      text={t("onboarding.notice.purposeFoundation")}
                    />
                  </s-text>
                </s-stack>
              </s-stack>
            </s-box>

            {/* 留存期限 */}
            <s-box
              padding="base"
              borderWidth="base"
              borderRadius="base"
              background="subdued"
            >
              <s-stack direction="block" gap="small">
                <s-heading>{t("onboarding.notice.retentionHeading")}</s-heading>
                <s-paragraph>
                  {t("onboarding.notice.retentionIntro")}
                </s-paragraph>
                <div style={{ overflowX: "auto" }}>
                  <table
                    style={{
                      width: "100%",
                      minWidth: "32rem",
                      borderCollapse: "collapse",
                    }}
                  >
                    <thead>
                      <tr>
                        <th style={HEAD_CELL_STYLE}>
                          {t("onboarding.notice.retentionDataType")}
                        </th>
                        <th style={HEAD_CELL_STYLE}>
                          {t("onboarding.notice.retentionRule")}
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {RETENTION_ROWS.map((row) => (
                        <tr key={row.dataKey}>
                          <td style={{ ...CELL_STYLE, fontWeight: 600 }}>
                            {t(row.dataKey)}
                          </td>
                          <td style={CELL_STYLE}>{t(row.ruleKey)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <s-text tone="neutral">
                  {t("onboarding.notice.retentionNote")}
                </s-text>
              </s-stack>
            </s-box>

            {/* AI 使用边界 */}
            <s-box
              padding="base"
              borderWidth="base"
              borderRadius="base"
              background="subdued"
            >
              <s-stack direction="block" gap="small">
                <s-heading>{t("onboarding.notice.aiHeading")}</s-heading>
                <s-paragraph>
                  <RichMessage text={t("onboarding.notice.aiScanNoAi")} />
                </s-paragraph>
                <s-paragraph>
                  <RichMessage text={t("onboarding.notice.aiWhenClicked")} />
                </s-paragraph>
                <s-stack direction="block" gap="small">
                  <s-text>{t("onboarding.notice.aiDataImageUrl")}</s-text>
                  <s-text>{t("onboarding.notice.aiDataContext")}</s-text>
                </s-stack>

                <s-text>{t("onboarding.notice.aiPromises")}</s-text>
                <s-stack direction="block" gap="small">
                  <s-text>{t("onboarding.notice.aiPromiseNoDownload")}</s-text>
                  <s-text>
                    {t("onboarding.notice.aiPromiseNoAutoGenerate")}
                  </s-text>
                  <s-text>
                    {t("onboarding.notice.aiPromiseNoAutoWriteback")}
                  </s-text>
                  <s-text>
                    {t("onboarding.notice.aiPromiseNoExistingAlt")}
                  </s-text>
                </s-stack>

                <s-box padding="small" background="strong" borderRadius="base">
                  <s-text tone="caution">
                    <RichMessage text={t("onboarding.notice.disclaimer")} />
                  </s-text>
                </s-box>
              </s-stack>
            </s-box>
          </s-stack>
        </div>
      </details>
    </s-stack>
  );
}
