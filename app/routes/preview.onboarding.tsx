/**
 * File: app/routes/preview.onboarding.tsx
 * Purpose: 首次扫描说明页的独立开发预览入口。
 *          复用正式路由的页面组件，但不执行 Shopify 鉴权、数据库查询或扫描提交。
 *          只以 ARENA_PREVIEW=1 为准（不叠加 NODE_ENV，兼容生产构建下的预览环境）。
 */
import { OnboardingPage } from "../components/onboarding/OnboardingPage";
import { StaticI18nProvider } from "../i18n/provider";
import { AppRuntime } from "../components/common/AppRuntime";
import { DEFAULT_SCOPE_FLAG_STATE } from "../lib/scope-utils";
import { SCAN_NOTICE_VERSION } from "../../shared/constants";

export const loader = () => {
  if (process.env.ARENA_PREVIEW !== "1") {
    throw new Response("Not Found", { status: 404 });
  }

  return {
    needsNoticeAck: true,
    noticeVersion: SCAN_NOTICE_VERSION,
    scanScopeFlags: DEFAULT_SCOPE_FLAG_STATE,
    preview: true,
  };
};

export default function PreviewOnboardingRoute() {
  return (
    <AppRuntime embedded={false}>
      <StaticI18nProvider locale="zh-CN">
        <OnboardingPage />
      </StaticI18nProvider>
    </AppRuntime>
  );
}
