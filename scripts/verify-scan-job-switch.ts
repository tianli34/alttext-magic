/**
 * File: scripts/verify-scan-job-switch.ts
 * Purpose: 复跑「切换扫描任务时，上一轮任务的进度快照会不会被当成这一轮的进度」。
 *
 * 背景（2026-12-09）：
 *   仪表盘环形图在「扫描中」只认本轮的实时计数（liveScan），没有计数就展示刻度环占位。
 *   但实测会出现「36 根刻度环中间跳出上一次扫描结果」——说明某段时间里本轮拿到的
 *   `scannedImages / missingAltImages / isTerminal` 其实来自上一条任务。
 *
 * 复现方式：真实 Chromium 里跑**真实的 hook**（useBatchProgress → useSSE + useScanStatus），
 *   不另抄一份逻辑。仅替换 App Bridge（fixture 里无宿主）与接口数据：
 *     1. 任务 old：SSE 推一条终态（phase=done, 扫描 1000 张、缺 Alt 380），
 *        此时 hook 持有旧任务的完整快照；
 *     2. 把 jobId 切成 new（模拟点「重新扫描」后新任务建立）；
 *     3. new 的 /api/scan/status 故意延迟 800ms 返回，SSE 也暂不推数据 ——
 *        这正是新任务「还没有任何计数」的真实空窗期。
 *
 * 判定：切到 new 之后，只要有任何一帧读到旧任务的 isTerminal=true 或 scannedImages=1000，
 *   就说明旧快照被跨任务沿用（＝环形图会把上次结果当本轮结果）。
 *   期望结果：切到 new 后第一帧起即为 { isTerminal:false, scanned:0 }。
 *
 * 运行：npx tsx scripts/verify-scan-job-switch.ts
 */
import { createServer } from "node:http";
import { build } from "esbuild";

import { chromium } from "playwright";

/* ------------------------------------------------------------------ */
/*  被测 fixture（真实 hook + 最小探针）                                */
/* ------------------------------------------------------------------ */

const FIXTURE_SOURCE = `
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { I18nProvider } from "./app/i18n/provider";
import { useBatchProgress } from "./app/hooks/useBatchProgress";

/** 记录每一帧 hook 的真实输出（这就是环形图拿到的入参） */
function Probe() {
  // 默认从 old 开始（先造出「旧任务终态快照」）；?job=resume 用于验证刷新恢复路径
  const [jobId, setJobId] = useState(
    new URLSearchParams(window.location.search).get("job") ?? "old",
  );
  const live = useBatchProgress(jobId, () => {});

  // 暴露切换入口：脚本在「旧任务已进入终态」之后调用
  useEffect(() => {
    window.__switchToNew = () => setJobId("new");
  }, []);

  const frame = {
    jobId,
    phase: live.phase,
    isTerminal: live.isTerminal,
    scanned: live.scannedImages,
    missing: live.missingAltImages,
  };
  window.__frames.push(frame);
  window.__renders = (window.__renders ?? 0) + 1;
  if (window.__verbose) console.log("[frame]", window.__renders, JSON.stringify(frame));
  document.title = "ready";

  return (
    <pre id="out">{JSON.stringify(frame)}</pre>
  );
}

const root = createRoot(document.getElementById("root"));
root.render(
  <I18nProvider locale="zh-CN">
    <Probe />
  </I18nProvider>,
);
`;

/* ------------------------------------------------------------------ */
/*  假接口：old 已终态、new 尚在发现阶段（延迟返回）                     */
/* ------------------------------------------------------------------ */

const OLD_PROGRESS = {
  totalImages: 1000,
  processedImages: 1000,
  failedImages: 0,
  discoveredObjects: 1000,
  scannedImages: 1000,
  missingAltImages: 380,
  resourceTotals: {},
  etaSeconds: null,
  status: "SUCCESS",
  phase: "done",
  message: "",
};

const NEW_PROGRESS = {
  ...OLD_PROGRESS,
  // 新任务自己解析出来的少量计数（用于确认「本轮数据仍能正常流进来」）
  totalImages: 0,
  processedImages: 0,
  scannedImages: 20,
  missingAltImages: 6,
  status: "RUNNING",
  phase: "parsing",
};

/** 刷新恢复场景：任务正在解析，进度只能从状态接口拿到（SSE 尚未推送） */
const RESUME_PROGRESS = {
  ...OLD_PROGRESS,
  totalImages: 0,
  processedImages: 0,
  scannedImages: 500,
  missingAltImages: 120,
  status: "RUNNING",
  phase: "parsing",
};

function scanStatusBody(jobId: string) {
  const isOld = jobId === "old";
  const isResume = jobId === "resume";
  return {
    scanJob: {
      scanJobId: jobId,
      status: isOld ? "SUCCESS" : "RUNNING",
      publishStatus: isOld ? "PUBLISHED" : "NOT_STARTED",
      scopeFlags: { PRODUCT_MEDIA: true },
      successfulResourceTypes: isOld ? ["PRODUCT_MEDIA"] : [],
      failedResourceTypes: [],
      startedAt: new Date(Date.now() - 60_000).toISOString(),
      finishedAt: isOld ? new Date(Date.now() - 30_000).toISOString() : null,
      publishedAt: isOld ? new Date(Date.now() - 30_000).toISOString() : null,
      error: null,
    },
    tasks: [],
    // resume：模拟「刷新页面后恢复一条正在解析的任务」，进度只能来自状态接口
    progress: isOld ? OLD_PROGRESS : isResume ? RESUME_PROGRESS : NEW_PROGRESS,
    lastPublishedAt: null,
  };
}

const PAGE_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8" /><title>loading</title></head>
<body><div id="root"></div><script type="module" src="/bundle.js"></script></body></html>`;

async function main(): Promise<void> {
  const bundle = await build({
    stdin: {
      contents: FIXTURE_SOURCE,
      resolveDir: process.cwd(),
      loader: "tsx",
      sourcefile: "fixture.tsx",
    },
    bundle: true,
    format: "esm",
    platform: "browser",
    // fixture 用 JSX；项目走 react-jsx，esbuild 需显式开启自动运行时
    jsx: "automatic",
    write: false,
    define: { "process.env.NODE_ENV": '"production"' },
    /**
     * fixture 里没有 Shopify 宿主：把 App Bridge 换成只提供 idToken / ready 的桩。
     * 其余（两个 hook、fetch-event-source、i18n）全部走项目真实代码。
     */
    plugins: [
      {
        name: "stub-app-bridge",
        setup(build) {
          build.onResolve({ filter: /^@shopify\/app-bridge-react$/ }, () => ({
            path: "app-bridge-stub",
            namespace: "stub",
          }));
          build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
            contents: `
              // 模块级单例：真实 useAppBridge 返回稳定引用，桩若每次新建对象会让
              // useCallback([shopify]) 身份抖动 → SSE 每次渲染都重连（fixture 假象）
              const bridge = {
                idToken: async () => "fixture-token",
                ready: Promise.resolve(),
                config: { locale: "zh-CN" },
              };
              export function useAppBridge() {
                return bridge;
              }
              export function AppProvider({ children }) { return children; }
              export default { useAppBridge };
            `,
            loader: "js",
          }));
        },
      },
    ],
  });

  const bundleJs = bundle.outputFiles[0].text;

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (process.env.VERBOSE) {
      console.log(`[server] ${new Date().toISOString()} ${url.pathname}${url.search}`);
    }

    if (url.pathname === "/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(PAGE_HTML);
      return;
    }

    if (url.pathname === "/bundle.js") {
      res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" });
      res.end(bundleJs);
      return;
    }

    if (url.pathname === "/api/scan/status") {
      const jobId = url.searchParams.get("scanJobId") ?? "old";
      // new 任务的状态请求故意慢 800ms：真实环境里这段就是「还没有数据」的空窗
      const delay = jobId === "old" ? 0 : 800;
      setTimeout(() => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(scanStatusBody(jobId)));
      }, delay);
      return;
    }

    if (url.pathname === "/api/sse") {
      const jobId = url.searchParams.get("scanJobId") ?? "old";
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });

      if (jobId === "old") {
        res.write(
          `event: progress\ndata: ${JSON.stringify({ type: "progress", ...OLD_PROGRESS, timestamp: new Date().toISOString() })}\n\n`,
        );
      }
      // new 任务不推任何进度：空窗期由 status 接口兜底（且它被延迟了）
      return;
    }

    res.writeHead(404);
    res.end("not found");
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;

  const browser = await chromium.launch();
  const page = await browser.newPage();
  page.on("console", (msg) => {
    if (process.env.VERBOSE || msg.type() === "error") {
      console.log(`[browser:${msg.type()}] ${msg.text()}`);
    }
  });
  page.on("pageerror", (err) => console.log(`[browser:pageerror] ${err.message}`));
  await page.addInitScript(() => {
    (window as unknown as { __frames: unknown[] }).__frames = [];
    (window as unknown as { __verbose: boolean }).__verbose = false;
  });
  await page.goto(`http://127.0.0.1:${port}/`);

  // 等旧任务进入终态：hook 已持有 1000/380 的完整快照
  try {
    await page.waitForFunction(
      () => {
        const frames = (window as unknown as { __frames: Array<Record<string, unknown>> }).__frames;
        return frames.some(
          (f) => f.jobId === "old" && f.isTerminal === true && f.scanned === 1000,
        );
      },
      undefined,
      { timeout: 10_000 },
    );
  } catch (error) {
    const dump = await page.evaluate(() => ({
      frames: (window as unknown as { __frames: Array<Record<string, unknown>> }).__frames,
      html: document.body.innerHTML.slice(0, 500),
      hasSwitch: typeof (window as unknown as { __switchToNew?: unknown }).__switchToNew,
    }));
    console.log("[诊断] fixture 未进入预期状态：", JSON.stringify(dump, null, 2));
    await browser.close();
    server.close();
    throw error;
  }

  // 切成新任务：从这一刻起，任何来自 old 的数字都属于「串轮」
  await page.evaluate(() => {
    (window as unknown as { __switchToNew: () => void }).__switchToNew();
  });

  // 等到新任务自己的数据到位（空窗期先无计数、随后拿到本轮 20/6），再多观察一会儿
  await page.waitForFunction(
    () => {
      const frames = (window as unknown as { __frames: Array<Record<string, unknown>> }).__frames;
      return frames.some((f) => f.jobId === "new" && f.scanned === 20);
    },
    undefined,
    { timeout: 5_000 },
  );
  await page.waitForTimeout(600);

  const frames = await page.evaluate(
    () =>
      (window as unknown as { __frames: Array<Record<string, unknown>> }).__frames,
  );

  /* ---------------- 场景 B：刷新恢复运行中任务，进度只能来自状态接口 ----------------
     归属校验不能把「本轮自己的状态数据」也一起丢掉：那条路径是刷新后唯一的数据来源。 */
  const resumePage = await browser.newPage();
  await resumePage.addInitScript(() => {
    (window as unknown as { __frames: unknown[] }).__frames = [];
    (window as unknown as { __verbose: boolean }).__verbose = false;
  });
  await resumePage.goto(`http://127.0.0.1:${port}/?job=resume`);
  await resumePage.waitForFunction(
    () => {
      const frames = (window as unknown as { __frames: Array<Record<string, unknown>> }).__frames;
      return frames.some((f) => f.jobId === "resume" && f.scanned === 500);
    },
    undefined,
    { timeout: 5_000 },
  );
  const resumeFrames = await resumePage.evaluate(
    () =>
      (window as unknown as { __frames: Array<Record<string, unknown>> }).__frames,
  );
  const resumeFrame = resumeFrames.filter((f) => f.jobId === "resume").at(-1) ?? {};

  await browser.close();
  server.close();

  /* ---------------- 断言 ---------------- */
  const newFrames = frames.filter((f) => f.jobId === "new");
  const violations = newFrames.filter(
    (f) => f.isTerminal === true || f.scanned === 1000 || f.missing === 380,
  );

  const describe = (f: Record<string, unknown>) =>
    `phase=${String(f.phase)} terminal=${String(f.isTerminal)} scanned=${String(f.scanned)} missing=${String(f.missing)}`;

  // 空窗期必须是「没有数字」而不是「旧数字」：切任务后第一帧就该是 scanned=0
  const firstFrame = newFrames[0] ?? {};
  const blankWindowOk =
    firstFrame.isTerminal === false &&
    firstFrame.scanned === 0 &&
    firstFrame.missing === 0;

  console.log(`切到新任务后的帧数：${newFrames.length}`);
  for (const f of newFrames.slice(0, 8)) console.log(`  ${describe(f)}`);
  if (newFrames.length > 8) {
    console.log("  ...");
    for (const f of newFrames.slice(-3)) console.log(`  ${describe(f)}`);
  }

  if (violations.length > 0) {
    console.log(
      `\n[FAIL] ${violations.length}/${newFrames.length} 帧把上一轮任务的快照当成了本轮：`,
    );
    for (const f of violations.slice(0, 5)) console.log(`  ${describe(f)}`);
    console.log(
      "\n判定：切任务后仍读到 old 的 isTerminal/scannedImages ⇒ 环形图在这段时间会把上次结果当本轮结果。",
    );
    process.exit(1);
  }

  if (!blankWindowOk) {
    console.log(`\n[FAIL] 切任务后的第一帧不是空窗期：${describe(firstFrame)}`);
    process.exit(1);
  }
  console.log(
    "\n[PASS] 切到新任务后第一帧起就是空窗期（scanned=0、非终态），旧任务数据不再被读到。",
  );

  /* ---------------- 场景 B 断言：本轮状态数据仍要能读到 ---------------- */
  const resumeOk =
    resumeFrame.isTerminal === false &&
    resumeFrame.scanned === 500 &&
    resumeFrame.missing === 120;

  console.log(
    `\n[场景 B] 刷新恢复运行中任务：${describe(resumeFrame)}`,
  );
  if (!resumeOk) {
    console.log(
      "[FAIL] 归属校验把本轮自己的状态数据也丢掉了 —— 刷新后环形图将没有任何实时计数。",
    );
    process.exit(1);
  }
  console.log("[PASS] 属于当前任务的状态快照照常生效（scanned=500、missing=120）。");
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
