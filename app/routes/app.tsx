/**
 * File: app/routes/app.tsx
 * Purpose: 嵌入后台应用的布局路由：鉴权、注入 App Bridge / Polaris、
 *          提供语言上下文与店铺时区上下文，并渲染左侧导航。
 */
import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { Outlet, useLoaderData, useLocation, useRouteError } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";

import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import { TimezoneProvider } from "../lib/timezone";
import { buildAppPath } from "../lib/app-navigation";
import { getLocaleFromRequest } from "../i18n/locale.server";
import { I18nProvider, useT } from "../i18n/provider";
// 官方 AppProvider 渲染的是解析阻塞的 polaris.js，会推迟正文首绘（拖 LCP）；
// 改用本仓库的 AppRuntime（同款脚本、defer 非阻塞），见其文件头注释。
import { AppRuntime } from "../components/common/AppRuntime";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const shopDomain = session.shop;

  const shop = await prisma.shop.findUnique({
    where: { shopDomain },
    select: { id: true, timezone: true },
  });

  return {
    apiKey: process.env.SHOPIFY_API_KEY || "",
    shopId: shop?.id ?? "",
    timezone: shop?.timezone ?? "UTC",
    helpFaqUrl: process.env.HELP_FAQ_URL || null,
    supportEmail: process.env.SUPPORT_EMAIL || null,
    docsUrl: process.env.DOCS_URL || null,
    // 服务端首屏语言：URL 参数 → cookie → Accept-Language（客户端用 App Bridge 再校正）
    locale: getLocaleFromRequest(request),
  };
};

export default function App() {
  const {
    apiKey,
    shopId,
    timezone,
    helpFaqUrl,
    supportEmail,
    docsUrl,
    locale,
  } = useLoaderData<typeof loader>();

  return (
    <AppRuntime embedded apiKey={apiKey}>
      <I18nProvider locale={locale}>
        <TimezoneProvider timezone={timezone}>
          <AppNav
            shopId={shopId}
            helpFaqUrl={helpFaqUrl}
            supportEmail={supportEmail}
            docsUrl={docsUrl}
          />
          <Outlet />
        </TimezoneProvider>
      </I18nProvider>
    </AppRuntime>
  );
}

/** 左侧导航：文案统一走 i18n 字典 */
function AppNav({
  shopId,
  helpFaqUrl,
  supportEmail,
  docsUrl,
}: {
  shopId: string;
  helpFaqUrl: string | null;
  supportEmail: string | null;
  docsUrl: string | null;
}) {
  const t = useT();
  const location = useLocation();

  return (
    <s-app-nav>
      <s-link href={buildAppPath("/app", location.search)}>{t("nav.dashboard")}</s-link>
      <s-link href={buildAppPath("/app/candidates", location.search)}>
        {t("nav.candidates")}
      </s-link>
      <s-link href={buildAppPath("/app/history", location.search)}>
        {t("nav.history")}
      </s-link>
      {shopId === "fd6e7082-a067-4cc3-9d76-a081c0a3afb9" && (
        <s-link href={buildAppPath("/app/ai-stats", location.search)}>
          {t("nav.aiStats")}
        </s-link>
      )}
      <s-link href={buildAppPath("/app/billing", location.search)}>{t("nav.billing")}</s-link>
      <s-link href={buildAppPath("/app/settings", location.search)}>
        {t("nav.settings")}
      </s-link>
      {helpFaqUrl && (
        <s-link href={helpFaqUrl} target="_blank">
          {t("nav.faq")}
        </s-link>
      )}
      {supportEmail && (
        <s-link href={`mailto:${supportEmail}`} target="_blank">
          {t("nav.support")}
        </s-link>
      )}
      {docsUrl && (
        <s-link href={docsUrl} target="_blank">
          {t("nav.docs")}
        </s-link>
      )}
    </s-app-nav>
  );
}

// Shopify needs React Router to catch some thrown responses, so that their headers are included in the response.
export function ErrorBoundary() {
  return boundary.error(useRouteError());
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
