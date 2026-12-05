/**
 * Help 占位页。
 * 当前仅提供 Embedded App 导航壳所需的最小页面结构，不承载真实业务逻辑；
 * 额外提供隐私政策入口（独立页面, 新窗口打开）。
 */
import { AppPlaceholderPage } from "../components/common/AppPlaceholderPage";
import { useT } from "../i18n/provider";

export default function AppHelpPage() {
  const t = useT();

  return (
    <AppPlaceholderPage title={t("help.title")} description={t("help.description")}>
      <s-paragraph>
        <s-link href="/privacy" target="_blank">
          {t("help.privacyPolicy")}
        </s-link>
      </s-paragraph>
    </AppPlaceholderPage>
  );
}
