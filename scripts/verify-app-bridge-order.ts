/**
 * File: scripts/verify-app-bridge-order.ts
 * Purpose: 用真实 Chromium 验证「app-bridge.js 的加载方式必须保证在 hydration 前
 *          写入 window.shopify」。
 *
 * 背景（2026-12-20 线上报错）:
 *   现象: 生产环境打开嵌入应用抛
 *     Error: The shopify global is not defined. This likely means the App Bridge
 *     script tag was not added correctly to this page
 *     报错栈落在 provider chunk（app/i18n/provider.tsx 的 useAppBridge）。
 *   根因: React Router 输出的 entry.client 是 <script type="module" async>，
 *     下载完即可执行；AppRuntime 把 app-bridge.js 改成 defer 后，defer 要等文档
 *     解析完才执行，本地 entry 模块先于慢速 CDN 脚本就绪时 hydration 抢跑，
 *     I18nProvider 渲染期调用 useAppBridge() 时 window.shopify 仍是 undefined。
 *   改法: app-bridge.js 恢复解析阻塞（不加 defer），polaris.js 保持 defer。
 *
 * 验证方式（不另抄逻辑，跑真实 AppRuntime + I18nProvider + 真实 useAppBridge）:
 *   1. 用真实 AppRuntime / I18nProvider 做 SSR，得到线上同款 script 标记；
 *   2. 用 esbuild 打包客户端 fixture，真实调用 hydrateRoot；
 *   3. 拦截 cdn.shopify.com 的 app-bridge.js 延迟 500ms 返回（模拟 CDN 慢），
 *      页面末尾放 <script type="module" async src="/entry.js">（与线上一致）；
 *   4. 对照实验：把 SSR HTML 中 app-bridge 标签补回 defer（模拟修复前），
 *      应复现同样报错；当前代码应无报错且 bridge 先于 React 渲染执行。
 *
 * 运行：npx tsx scripts/verify-app-bridge-order.ts
 * 判定：对照组复现报错 且 当前实现通过 → exit 0；否则 exit 1。
 */
import { createServer } from "node:http";
import React from "react";
import { renderToString } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { build } from "esbuild";
import { chromium, type Page } from "@playwright/test";

import { AppRuntime } from "../app/components/common/AppRuntime";
import { I18nProvider } from "../app/i18n/provider";

declare global {
  interface Window {
    __probe: {
      errors: string[];
      events: { type: string; t: number }[];
      hydrated: boolean;
      shopifyAtHydration: string;
    };
  }
}

const APP_BRIDGE_URL = "https://cdn.shopify.com/shopifycloud/app-bridge.js";
const POLARIS_URL = "https://cdn.shopify.com/shopifycloud/polaris.js";

/** 客户端 fixture：真实 AppRuntime + I18nProvider + 真实 useAppBridge 的 hydration */
const CLIENT_FIXTURE_SOURCE = `
import React from "react";
import { hydrateRoot } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { AppRuntime } from "./app/components/common/AppRuntime";
import { I18nProvider } from "./app/i18n/provider";

function Probe() {
  window.__probe.hydrated = true;
  window.__probe.shopifyAtHydration = typeof window.shopify;
  window.__probe.events.push({ type: "react-render", t: performance.now() });
  return <div id="content">AltText Magic</div>;
}

window.addEventListener("error", (event) => {
  window.__probe.errors.push(String(event.message ?? event.error));
});
window.addEventListener("unhandledrejection", (event) => {
  window.__probe.errors.push(String(event.reason));
});

hydrateRoot(
  document.getElementById("root"),
  <MemoryRouter initialEntries={["/app"]}>
    <AppRuntime embedded apiKey="fixture-key">
      <I18nProvider locale="en">
        <Probe />
      </I18nProvider>
    </AppRuntime>
  </MemoryRouter>,
  {
    onUncaughtError(error) {
      window.__probe.errors.push(String(error?.message ?? error));
    },
  },
);
`;

/** 用真实 AppRuntime + I18nProvider 生成 SSR 片段（与线上相同输出结构） */
function renderSsrFragment(): string {
  const element = React.createElement(
    MemoryRouter,
    { initialEntries: ["/app"] },
    React.createElement(AppRuntime, {
      embedded: true,
      apiKey: "fixture-key",
      children: React.createElement(I18nProvider, {
        locale: "en",
        children: React.createElement("div", { id: "content" }, "AltText Magic"),
      }),
    }),
  );
  return renderToString(element);
}

/** 模拟修复前的 defer 写法（仅改脚本属性，其余 HTML 完全一致） */
function toLegacyHtml(html: string): string {
  const bridgeTag = `<script src="${APP_BRIDGE_URL}" data-api-key="fixture-key"></script>`;
  if (!html.includes(bridgeTag)) {
    throw new Error(
      `SSR 输出中未找到预期的 app-bridge 标签（实现已变化？请同步更新验证脚本）: ${html.slice(0, 400)}`,
    );
  }
  return html.replace(
    bridgeTag,
    `<script src="${APP_BRIDGE_URL}" data-api-key="fixture-key" defer=""></script>`,
  );
}

function pageHtml(markup: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8" /><title>probe</title>
<link rel="modulepreload" href="/entry.js" /></head>
<body><div id="root">${markup}</div>
<script type="module" async src="/entry.js"></script></body></html>`;
}

interface ProbeResult {
  errors: string[];
  events: { type: string; t: number }[];
  hydrated: boolean;
  shopifyAtHydration: string;
  appBridgeTag: string | undefined;
}

async function runScenario(
  page: Page,
  url: string,
  delayedScripts: { appBridgeMs: number; polarisMs: number },
): Promise<ProbeResult> {
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await page.route(APP_BRIDGE_URL, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, delayedScripts.appBridgeMs));
    await route.fulfill({
      status: 200,
      contentType: "application/javascript",
      body: `window.__probe.events.push({type:"bridge-executed",t:performance.now()});
window.shopify = { ready: Promise.resolve(), config: { locale: "zh-CN" } };`,
    });
  });
  await page.route(POLARIS_URL, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, delayedScripts.polarisMs));
    await route.fulfill({
      status: 200,
      contentType: "application/javascript",
      body: `window.__probe.events.push({type:"polaris-executed",t:performance.now()});`,
    });
  });
  await page.goto(url, { waitUntil: "load" });
  await page.waitForTimeout(150);

  return page.evaluate(() => {
    const tag = document.querySelector('script[src*="app-bridge.js"]');
    return {
      ...window.__probe,
      appBridgeTag: tag?.outerHTML,
    };
  });
}

async function main(): Promise<void> {
  const ssrFragment = renderSsrFragment();
  const fixedHtml = pageHtml(ssrFragment);
  const legacyHtml = pageHtml(toLegacyHtml(ssrFragment));

  const bundle = await build({
    stdin: {
      contents: CLIENT_FIXTURE_SOURCE,
      resolveDir: process.cwd(),
      loader: "tsx",
      sourcefile: "fixture.tsx",
    },
    bundle: true,
    format: "esm",
    platform: "browser",
    jsx: "automatic",
    write: false,
    define: { "process.env.NODE_ENV": '"production"' },
  });
  const bundleJs = bundle.outputFiles[0].text;

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/") {
      const html = url.searchParams.get("legacy") === "1" ? legacyHtml : fixedHtml;
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
      return;
    }
    if (url.pathname === "/entry.js") {
      res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" });
      res.end(bundleJs);
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;

  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.addInitScript(() => {
      window.__probe = {
        errors: [],
        events: [],
        hydrated: false,
        shopifyAtHydration: "missing",
      };
    });

    // 当前实现：app-bridge 阻塞解析（延迟 500ms），polaris defer 延迟 1200ms
    const fixed = await runScenario(page, `http://127.0.0.1:${port}/`, {
      appBridgeMs: 500,
      polarisMs: 1200,
    });

    // 对照实验：把 app-bridge 改回 defer（修复前），其余完全一致
    const legacyPage = await browser.newPage();
    await legacyPage.addInitScript(() => {
      window.__probe = {
        errors: [],
        events: [],
        hydrated: false,
        shopifyAtHydration: "missing",
      };
    });
    const legacy = await runScenario(legacyPage, `http://127.0.0.1:${port}/?legacy=1`, {
      appBridgeMs: 500,
      polarisMs: 1200,
    });

    console.log("当前实现（app-bridge 无 defer）:", JSON.stringify(fixed, null, 2));
    console.log("对照实验（app-bridge 加回 defer）:", JSON.stringify(legacy, null, 2));

    const bridgeIndex = fixed.events.findIndex((e) => e.type === "bridge-executed");
    const renderIndex = fixed.events.findIndex((e) => e.type === "react-render");
    const polarisIndex = fixed.events.findIndex((e) => e.type === "polaris-executed");

    const fixedOk =
      fixed.errors.length === 0 &&
      fixed.hydrated &&
      fixed.shopifyAtHydration === "object" &&
      bridgeIndex !== -1 &&
      renderIndex !== -1 &&
      bridgeIndex < renderIndex &&
      polarisIndex > renderIndex;
    const legacyReproduced =
      !legacy.hydrated &&
      legacy.errors.some((message) => message.includes("The shopify global is not defined"));

    console.log(`当前实现判定: ${fixedOk ? "通过" : "失败"}`);
    console.log(`对照组复现旧报错: ${legacyReproduced ? "是" : "否"}`);

    if (!fixedOk || !legacyReproduced) {
      process.exitCode = 1;
    }
  } finally {
    await browser.close();
    server.close();
  }
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
