/**
 * File: app/components/onboarding/ScanNotice.tsx
 * Purpose: 首次扫描说明页的说明内容展示组件。
 *          展示扫描范围、用途说明、留存期限、AI 使用边界四块信息。
 *          内容依据：docs/Specs/4. 核心流程设计/4.2 首次打开、扫描说明确认、scope 闭环与 Shop 级互斥.md
 *
 * 文案全部走 i18n；句中的加粗用字典里的 `**强调**` 标记表达，
 * 由 `<RichMessage>` 还原 —— 这几处否定表述（「不在本次扫描范围」「不替代合规审查」）
 * 的视觉强调属于信息层级，不能因为翻译而丢失。
 */
import { useT } from '../../i18n/provider';
import { RichMessage } from '../../i18n/rich-text';
import type { MessageKey } from '../../i18n/messages/zh-CN';

export interface ScanNoticeProps {
  /** 用户是否已勾选确认阅读 */
  acknowledged: boolean;
  /** 确认状态变更回调 */
  onAcknowledgeChange: (acknowledged: boolean) => void;
}

/** 扫描覆盖的图片类型（label / 描述复用「设置」页的字典，两处指同一批资源） */
const SCAN_SCOPE_ROWS: ReadonlyArray<{ labelKey: MessageKey; descKey: MessageKey }> = [
  { labelKey: 'settings.scope.PRODUCT_MEDIA', descKey: 'settings.scopeDesc.PRODUCT_MEDIA' },
  { labelKey: 'settings.scope.FILES', descKey: 'settings.scopeDesc.FILES' },
  { labelKey: 'settings.scope.COLLECTION_IMAGE', descKey: 'settings.scopeDesc.COLLECTION_IMAGE' },
  { labelKey: 'settings.scope.ARTICLE_IMAGE', descKey: 'settings.scopeDesc.ARTICLE_IMAGE' },
];

/** 留存期限表格的行 */
const RETENTION_ROWS: ReadonlyArray<{ dataKey: MessageKey; ruleKey: MessageKey }> = [
  {
    dataKey: 'onboarding.notice.retentionScanCache',
    ruleKey: 'onboarding.notice.retentionScanCacheRule',
  },
  {
    dataKey: 'onboarding.notice.retentionDraft',
    ruleKey: 'onboarding.notice.retentionDraftRule',
  },
  {
    dataKey: 'onboarding.notice.retentionAudit',
    ruleKey: 'onboarding.notice.retentionAuditRule',
  },
  {
    dataKey: 'onboarding.notice.retentionDecorative',
    ruleKey: 'onboarding.notice.retentionDecorativeRule',
  },
];

/** 表格单元格样式（Polaris Web Components 走 Shadow DOM，只能内联样式） */
const CELL_STYLE = { padding: '0.25rem 0.5rem' };
const HEAD_CELL_STYLE = {
  ...CELL_STYLE,
  textAlign: 'left' as const,
  borderBottom: '1px solid var(--p-color-border)',
};

export function ScanNotice({
  acknowledged,
  onAcknowledgeChange,
}: ScanNoticeProps) {
  const t = useT();

  return (
    <s-stack direction="block" gap="base">
      {/* ===== 扫描范围 ===== */}
      <s-box
        padding="base"
        borderWidth="base"
        borderRadius="base"
        background="subdued"
      >
        <s-stack direction="block" gap="small">
          <s-heading>{t('settings.scanScope')}</s-heading>
          <s-paragraph>{t('onboarding.notice.scanIntro')}</s-paragraph>
          <s-box padding="small" borderWidth="base" borderRadius="base">
            <table style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead>
                <tr>
                  <th style={HEAD_CELL_STYLE}>{t('onboarding.table.imageType')}</th>
                  <th style={HEAD_CELL_STYLE}>{t('onboarding.table.description')}</th>
                </tr>
              </thead>
              <tbody>
                {SCAN_SCOPE_ROWS.map((row) => (
                  <tr key={row.labelKey}>
                    <td style={{ ...CELL_STYLE, fontWeight: 600 }}>{t(row.labelKey)}</td>
                    <td style={CELL_STYLE}>{t(row.descKey)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </s-box>
          <s-box padding="small" background="base" borderRadius="base">
            <s-text>
              <RichMessage text={t('onboarding.notice.excluded')} />
            </s-text>
          </s-box>
        </s-stack>
      </s-box>

      {/* ===== 用途说明 ===== */}
      <s-box
        padding="base"
        borderWidth="base"
        borderRadius="base"
        background="subdued"
      >
        <s-stack direction="block" gap="small">
          <s-heading>{t('onboarding.notice.purposeHeading')}</s-heading>
          <s-paragraph>{t('onboarding.notice.purposeIntro')}</s-paragraph>
          <s-stack direction="block" gap="small">
            <s-text>
              <RichMessage text={t('onboarding.notice.purposeIdentify')} />
            </s-text>
            <s-text>
              <RichMessage text={t('onboarding.notice.purposeDashboard')} />
            </s-text>
            <s-text>
              <RichMessage text={t('onboarding.notice.purposeFoundation')} />
            </s-text>
          </s-stack>
          <s-box padding="small" background="base" borderRadius="base">
            <s-text>{t('onboarding.notice.purposeNoAds')}</s-text>
          </s-box>
        </s-stack>
      </s-box>

      {/* ===== 留存期限 ===== */}
      <s-box
        padding="base"
        borderWidth="base"
        borderRadius="base"
        background="subdued"
      >
        <s-stack direction="block" gap="small">
          <s-heading>{t('onboarding.notice.retentionHeading')}</s-heading>
          <s-paragraph>{t('onboarding.notice.retentionIntro')}</s-paragraph>
          <s-box padding="small" borderWidth="base" borderRadius="base">
            <table style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead>
                <tr>
                  <th style={HEAD_CELL_STYLE}>{t('onboarding.notice.retentionDataType')}</th>
                  <th style={HEAD_CELL_STYLE}>{t('onboarding.notice.retentionRule')}</th>
                </tr>
              </thead>
              <tbody>
                {RETENTION_ROWS.map((row) => (
                  <tr key={row.dataKey}>
                    <td style={{ ...CELL_STYLE, fontWeight: 600 }}>{t(row.dataKey)}</td>
                    <td style={CELL_STYLE}>{t(row.ruleKey)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </s-box>
          <s-text tone="neutral">{t('onboarding.notice.retentionNote')}</s-text>
        </s-stack>
      </s-box>

      {/* ===== AI 使用边界 ===== */}
      <s-box
        padding="base"
        borderWidth="base"
        borderRadius="base"
        background="subdued"
      >
        <s-stack direction="block" gap="small">
          <s-heading>{t('onboarding.notice.aiHeading')}</s-heading>
          <s-paragraph>
            <RichMessage text={t('onboarding.notice.aiScanNoAi')} />
          </s-paragraph>
          <s-paragraph>
            <RichMessage text={t('onboarding.notice.aiWhenClicked')} />
          </s-paragraph>
          <s-stack direction="block" gap="small">
            <s-text>{t('onboarding.notice.aiDataImageUrl')}</s-text>
            <s-text>{t('onboarding.notice.aiDataContext')}</s-text>
          </s-stack>

          <s-text>{t('onboarding.notice.aiPromises')}</s-text>
          <s-stack direction="block" gap="small">
            <s-text>{t('onboarding.notice.aiPromiseNoDownload')}</s-text>
            <s-text>{t('onboarding.notice.aiPromiseNoAutoGenerate')}</s-text>
            <s-text>{t('onboarding.notice.aiPromiseNoAutoWriteback')}</s-text>
            <s-text>{t('onboarding.notice.aiPromiseNoExistingAlt')}</s-text>
          </s-stack>

          <s-box padding="small" background="strong" borderRadius="base">
            <s-text tone="caution">
              <RichMessage text={t('onboarding.notice.disclaimer')} />
            </s-text>
          </s-box>
        </s-stack>
      </s-box>

      {/* ===== 确认勾选 ===== */}
      <s-box
        padding="base"
        borderWidth="base"
        borderRadius="base"
        background="strong"
      >
        <label style={{ display: 'flex', alignItems: 'flex-start', gap: '0.5rem', cursor: 'pointer' }}>
          <input
            type="checkbox"
            checked={acknowledged}
            onChange={(e) => onAcknowledgeChange(e.target.checked)}
            style={{ marginTop: '0.2rem', minWidth: '1rem', minHeight: '1rem' }}
          />
          <s-text>{t('onboarding.notice.ack')}</s-text>
        </label>
      </s-box>
    </s-stack>
  );
}
