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
        {/* Inter 字体样式表改为非阻塞加载（media="print" + 加载完成后切回 all）：
            原实现是渲染阻塞样式表 —— 首绘必须等它下载完成（或超时失败），
            CDN 抖动时会把 FCP/LCP 一起拖过 2.5s。
            改后正文用后备字体立即首绘；noscript 环境保留原阻塞行为。
            内联脚本紧跟 link 之后执行：若样式已就绪（缓存命中）直接切回，
            否则挂 load 监听再切换，无竞态（脚本同步执行期间 load 不可能触发）。 */}
        <link
          rel="stylesheet"
          href="https://cdn.shopify.com/static/fonts/inter/v4/styles.css"
          media="print"
          data-async-css=""
        />
        <script
          dangerouslySetInnerHTML={{
            __html:
              "(function(){var l=document.querySelector('link[data-async-css]');if(!l)return;if(l.sheet){l.media='all';}else{l.addEventListener('load',function(){l.media='all';});}})();",
          }}
        />
        <noscript>
          <link
            rel="stylesheet"
            href="https://cdn.shopify.com/static/fonts/inter/v4/styles.css"
          />
        </noscript>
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
