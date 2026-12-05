import { Links, Meta, Outlet, Scripts, ScrollRestoration, useLoaderData } from "react-router";

import type { LoaderFunctionArgs } from "react-router";
import { getLocaleFromRequest } from "./i18n/locale.server";

/**
 * 根 loader：只解析当前语言，供 <html lang> 使用（读屏软件与断词依赖它）。
 * 不查库、不发请求，成本可忽略。
 */
export const loader = ({ request }: LoaderFunctionArgs) => ({
  locale: getLocaleFromRequest(request),
});

export default function App() {
  const { locale } = useLoaderData<typeof loader>();

  return (
    <html lang={locale}>
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width,initial-scale=1" />
        {/* 站点图标:由 scripts/generate-app-icons.py 从 docs/应用图标.png 生成。
            应用为 embedded=true(运行在 Shopify Admin iframe 内),标签页图标不可见,
            故只保留单文件 favicon.ico,不再挂 PNG / apple-touch-icon(无使用场景)。 */}
        <link rel="icon" href="/favicon.ico" sizes="48x48" />
        <link rel="preconnect" href="https://cdn.shopify.com/" />
        <link
          rel="stylesheet"
          href="https://cdn.shopify.com/static/fonts/inter/v4/styles.css"
        />
        <Meta />
        <Links />
      </head>
      <body>
        <Outlet />
        <ScrollRestoration />
        <Scripts />
      </body>
    </html>
  );
}
