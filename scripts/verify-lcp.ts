/**
 * File: scripts/verify-lcp.ts
 * Purpose: 实测首屏 Largest Contentful Paint（LCP）是否 < 2.5 秒，用于 Web 性能验收。
 *          用真实 Chromium 加载页面，注入 PerformanceObserver 采集
 *          TTFB / FCP / LCP（含 LCP 元素与逐次条目）/ CLS，多轮取样。
 *
 * 由来（2026-12-18 LCP 优化任务，本脚本记录的实测基线与结论）:
 *   - 修复前冷启动首请求: TTFB 2892ms / LCP 3056ms（超 2.5s 阈值）。
 *     根因: dev 下首个 SSR 请求会加载 React Router 的 server-manifest 虚拟模块
 *     （@react-router/dev vite.js 中 `import * as routeN` 急切导入全部路由），
 *     整个服务端模块图的按需编译全部集中在这一跳；
 *   - 修复后（vite 预热插件把编译移到启动阶段）: 冷启动首请求 LCP ≈ 200ms；
 *   - 慢 CDN 对照实验（polaris.js 延迟 1s）: 官方阻塞脚本 LCP 1140ms
 *     vs 本仓库 defer 脚本 LCP 192ms（app/components/common/AppRuntime.tsx 改造）。
 *
 * 浏览器:
 *   - 默认: Playwright 自带 Chromium（先执行 `npx playwright install chromium`）；
 *   - 无 Playwright 浏览器的离线环境: 设 CHROME_EXECUTABLE_PATH 指向任意
 *     Chrome/Chromium 可执行文件（如 @sparticuz/chromium 解出的 /tmp/chromium，
 *     需同时设 LD_LIBRARY_PATH 指向其自带系统库目录）。
 *
 * 运行:
 *   npx tsx scripts/verify-lcp.ts [url] [runs]
 *   默认 url = http://localhost:3222/preview/onboarding，runs = 3
 *
 * 判定（二值可自测）:
 *   所有轮次 LCP 均 < 2500ms → exit 0；任一轮超标 → exit 1。
 */
import { chromium, type Browser, type Page } from "@playwright/test";

/** 页面内采集器写入的全局数据结构（与 COLLECTOR 脚本中的形状一一对应） */
declare global {
  interface Window {
    __lcpPerf: {
      lcp: { startTime: number; element: string }[];
      fcp: number | null;
      cls: number;
    };
  }
}

/** LCP 阈值（ms）——Core Web Vitals「良好」上限 */
const LCP_BUDGET_MS = 2500;

interface LcpSample {
  /** 轮次标签：第 1 轮为 cold（无浏览器缓存），其余为 warm */
  round: string;
  /** HTTP 状态码 */
  status: number;
  /** 导航响应开始（TTFB，ms） */
  ttfbMs: number | null;
  /** 首次内容绘制（ms） */
  fcpMs: number | null;
  /** 最终 LCP（ms，取最后一条 largest-contentful-paint 条目） */
  lcpMs: number | null;
  /** LCP 元素描述（如 body / div#hero） */
  lcpElement: string;
  /** 全部 LCP 条目时间线（观察 LCP 是否在字体/脚本就绪后被刷新） */
  lcpTimelineMs: number[];
  /** 累计布局偏移 */
  cls: number;
}

/** 页面内注入的采集器：在文档开始执行前挂好各类 PerformanceObserver */
const COLLECTOR = `
  window.__lcpPerf = { lcp: [], fcp: null, cls: 0 };
  new PerformanceObserver((list) => {
    for (const e of list.getEntries()) {
      window.__lcpPerf.lcp.push({
        startTime: e.startTime,
        element: e.element
          ? e.element.tagName.toLowerCase() +
            (e.element.id ? "#" + e.element.id : "")
          : "",
      });
    }
  }).observe({ type: "largest-contentful-paint", buffered: true });
  new PerformanceObserver((list) => {
    for (const e of list.getEntries()) {
      if (e.name === "first-contentful-paint") {
        window.__lcpPerf.fcp = e.startTime;
      }
    }
  }).observe({ type: "paint", buffered: true });
  new PerformanceObserver((list) => {
    for (const e of list.getEntries()) window.__lcpPerf.cls += e.value;
  }).observe({ type: "layout-shift", buffered: true });
`;

/** 单轮测量：新开页面（第 1 轮冷缓存）→ 导航 → 等 LCP 收敛 → 取数 */
async function measureOnce(
  browser: Browser,
  url: string,
  roundIndex: number
): Promise<LcpSample> {
  const page: Page = await browser.newPage();
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.addInitScript(COLLECTOR);

  const response = await page.goto(url, {
    waitUntil: "load",
    timeout: 60_000,
  });

  // LCP 收敛：连续 3 次采样（间隔 500ms）无新条目即认为稳定，上限 8s
  let lastCount = -1;
  let stable = 0;
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline && stable < 3) {
    await page.waitForTimeout(500);
    const count = await page.evaluate(() => window.__lcpPerf.lcp.length);
    stable = count === lastCount ? stable + 1 : 0;
    lastCount = count;
  }

  const data = await page.evaluate(() => {
    const nav = performance.getEntriesByType(
      "navigation"
    )[0] as PerformanceNavigationTiming | undefined;
    return {
      ttfb: nav ? nav.responseStart : null,
      ...window.__lcpPerf,
    };
  });
  await page.close();

  const timeline = data.lcp.map((entry) => Math.round(entry.startTime));
  const final = data.lcp.length ? data.lcp[data.lcp.length - 1] : null;
  return {
    round: roundIndex === 0 ? "cold" : `warm${roundIndex}`,
    status: response?.status() ?? 0,
    ttfbMs: data.ttfb != null ? Math.round(data.ttfb) : null,
    fcpMs: data.fcp != null ? Math.round(data.fcp) : null,
    lcpMs: final ? Math.round(final.startTime) : null,
    lcpElement: final ? final.element : "",
    lcpTimelineMs: timeline,
    cls: Number(data.cls.toFixed(4)),
  };
}

async function main(): Promise<void> {
  const url = process.argv[2] ?? "http://localhost:3222/preview/onboarding";
  const runs = Number(process.argv[3] ?? 3);

  const executablePath = process.env.CHROME_EXECUTABLE_PATH;
  const browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
  });

  const samples: LcpSample[] = [];
  for (let i = 0; i < runs; i++) {
    samples.push(await measureOnce(browser, url, i));
  }
  await browser.close();

  console.log(JSON.stringify({ url, budget: LCP_BUDGET_MS, samples }, null, 2));

  const worst = Math.max(
    ...samples.map((sample) => sample.lcpMs ?? Number.POSITIVE_INFINITY)
  );
  const pass = Number.isFinite(worst) && worst < LCP_BUDGET_MS;
  console.log(
    pass
      ? `✅ PASS: 最差 LCP ${worst}ms < ${LCP_BUDGET_MS}ms`
      : `❌ FAIL: 最差 LCP ${worst}ms ≥ ${LCP_BUDGET_MS}ms`
  );
  process.exit(pass ? 0 : 1);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
