/**
 * File: scripts/verify-react19-custom-element-props.ts
 * Purpose: 用真实 Chromium 验证 React 19 对自定义元素（Polaris 的 s-* 同类）的传参语义，
 *          回答 docs 里「onClick / disabled 在 Polaris WC 上是否可靠」相关的三条结论：
 *            1) onClick 是否真的被当作事件监听（而非渲染成 onclick 属性）；
 *            2) disabled 传布尔 vs 传字符串 "false" 的差异；
 *            3) 服务端渲染时 disabled={false} 是否会输出属性。
 *
 * 用法: pnpm exec tsx scripts/verify-react19-custom-element-props.ts
 *
 * 限制（已验证）: app-bridge.js 只会在真实 Admin 环境注册 s-button，
 *   本地空白页面加载时 customElements.get("s-button") === undefined，
 *   因此这里用同构探针元素 x-probe（disabled 反射属性、禁用时吞 click）测 React 侧语义；
 *   「Polaris 组件内部是否真的拦住点击/聚焦」需在真实店铺里点验。
 *
 * 报告落盘: node_modules/.cache/polaris-wc-react19/report.txt（终端输出会被折行截断）。
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import { chromium } from "@playwright/test";
import { createElement } from "react";
import { renderToString } from "react-dom/server";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPORT_DIR = path.join(PROJECT_ROOT, "node_modules", ".cache", "polaris-wc-react19");
const REPORT_PATH = path.join(REPORT_DIR, "report.txt");

const LOG: string[] = [];
const log = (line: string): void => {
  LOG.push(line);
  console.log(line);
};

/**
 * 客户端 fixture：同构探针元素 + 五组用例。
 * 用 createElement 而非 JSX，避免自定义元素的类型约束干扰。
 */
const FIXTURE_ENTRY = `
import { createElement } from "react";
import { createRoot } from "react-dom/client";

window.__hits = [];
window.__blocked = [];
const hits = window.__hits;

class XProbe extends HTMLElement {
  static get observedAttributes() { return ["disabled"]; }
  constructor() {
    super();
    this.addEventListener("click", (event) => {
      if (this.disabled) {
        window.__blocked.push(this.id);
        event.stopImmediatePropagation();
      }
    });
  }
  get disabled() { return this.hasAttribute("disabled"); }
  set disabled(value) { if (value) this.setAttribute("disabled", ""); else this.removeAttribute("disabled"); }
}
customElements.define("x-probe", XProbe);

const make = (id, props) =>
  createElement("x-probe", { key: id, id, ...props, onClick: () => hits.push(id) });

try {
  createRoot(document.getElementById("root")).render(
    createElement("div", null,
      make("b1", { disabled: true }),
      make("b2", { disabled: false }),
      make("b3", { disabled: "false" }),
      make("b4", {}),
      make("b5", { disabled: undefined }),
    ),
  );
} catch (error) {
  window.__err = String(error && error.stack ? error.stack : error);
}

window.__collect = () => {
  const out = {};
  for (const el of document.querySelectorAll("x-probe")) {
    out[el.id] = {
      disabledProp: el.disabled === undefined ? "undefined" : el.disabled,
      hasDisabledAttr: el.hasAttribute("disabled"),
      disabledAttr: el.getAttribute("disabled"),
      onClickAttr: el.getAttribute("onclick"),
    };
  }
  return out;
};
`;

interface ProbeState {
  disabledProp: unknown;
  hasDisabledAttr: boolean;
  disabledAttr: string | null;
  onClickAttr: string | null;
}

/** SSR：看 disabled 各取值最终渲染成什么属性 */
function checkSsr(): Array<{ label: string; html: string }> {
  const noop = () => undefined;
  return [
    {
      label: "disabled={true}",
      html: renderToString(createElement("x-probe", { disabled: true, onClick: noop })),
    },
    {
      label: "disabled={false}",
      html: renderToString(createElement("x-probe", { disabled: false, onClick: noop })),
    },
    {
      label: 'disabled="false"',
      html: renderToString(createElement("x-probe", { disabled: "false", onClick: noop })),
    },
    {
      label: "disabled={undefined}",
      html: renderToString(createElement("x-probe", { disabled: undefined, onClick: noop })),
    },
    { label: "仅 onClick", html: renderToString(createElement("x-probe", { onClick: noop })) },
  ];
}

async function main(): Promise<void> {
  await mkdir(REPORT_DIR, { recursive: true });
  const bundlePath = path.join(REPORT_DIR, "fixture.js");

  await esbuild.build({
    stdin: {
      contents: FIXTURE_ENTRY,
      resolveDir: PROJECT_ROOT,
      loader: "ts",
      sourcefile: "fixture-entry.ts",
    },
    bundle: true,
    format: "iife",
    platform: "browser",
    jsx: "automatic",
    outfile: bundlePath,
    logLevel: "warning",
  });
  const bundleSource = await readFile(bundlePath, "utf8");
  log(`[1] fixture bundle 构建完成 (${bundleSource.length} bytes)`);

  const browser = await chromium.launch();
  const page = await browser.newPage();

  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") {
      pageErrors.push(`console: ${msg.text().slice(0, 200)}`);
    }
  });

  try {
    // 沙箱禁止监听本地端口，故用 setContent 直接注入；给探针元素设置尺寸，否则点击会落在视口外
    const escapeScript = (code: string): string => code.replace(/<\/script/gi, "<\\/script");
    await page.setContent(
      "<!doctype html><html><head>" +
        "<style>x-probe{display:block;width:140px;height:32px;margin:6px;background:#e5e5e5}</style>" +
        `</head><body><div id="root"></div><script>${escapeScript(bundleSource)}</script></body></html>`,
      { waitUntil: "domcontentloaded", timeout: 20_000 },
    );
    log("[2] 文档已加载");

    const early = (await page.evaluate(() => ({
      probeRegistered: Boolean(customElements.get("x-probe")),
      shopifyButtonRegistered: Boolean(customElements.get("s-button")),
      jsError: typeof window.__err === "string" ? window.__err : null,
    }))) as { probeRegistered: boolean; shopifyButtonRegistered: boolean; jsError: string | null };
    log(
      `[3] 探针已注册=${early.probeRegistered} s-button已注册=${early.shopifyButtonRegistered} jsError=${early.jsError ?? "无"}`,
    );

    await page.waitForFunction(() => Boolean(window.__collect), undefined, { timeout: 10_000 });
    await page.waitForTimeout(300);

    const states = (await page.evaluate(() => window.__collect?.() ?? {})) as Record<
      string,
      ProbeState
    >;

    // 自定义元素不会被 Playwright 判定为 disabled，故用 force 避免可点性等待
    for (const id of ["b1", "b2", "b3", "b4", "b5"]) {
      try {
        await page.click(`#${id}`, { force: true, timeout: 5_000 });
      } catch (error) {
        log(`[warn] ${id} 点击抛错: ${(error as Error).message.split("\n")[0]}`);
      }
    }
    await page.waitForTimeout(200);

    const hits = (await page.evaluate(() => window.__hits)) as string[];
    const blocked = (await page.evaluate(() => window.__blocked)) as string[];
    const count = (id: string): number => hits.filter((h) => h === id).length;

    log("");
    log("=== React 19 + 自定义元素：点击命中 ===");
    for (const id of ["b1", "b2", "b3", "b4", "b5"]) {
      const s = states[id];
      log(
        `${id} 命中=${count(id)} | 被禁用拦截=${blocked.includes(id)} | disabled=${String(s.disabledProp)} | 属性存在=${s.hasDisabledAttr} | 属性值=${String(s.disabledAttr)} | onclick属性=${String(s.onClickAttr)}`,
      );
    }

    const expectations: Array<[string, number, string]> = [
      ["b1", 0, "disabled={true} 应拦住点击"],
      ["b2", 1, "disabled={false} 应可点"],
      ["b3", 0, 'disabled="false"（字符串）应仍算禁用'],
      ["b4", 1, "不传 disabled 应可点"],
      ["b5", 1, "disabled={undefined} 应可点"],
    ];
    let failed = 0;
    log("");
    for (const [id, expected, desc] of expectations) {
      const actual = count(id);
      if (actual !== expected) {
        failed += 1;
        log(`[FAIL] ${desc}: 期望 ${expected} 次，实际 ${actual} 次`);
      } else {
        log(`[PASS] ${desc}: ${actual} 次`);
      }
    }

    log("");
    log("=== SSR 输出（React 19 renderToString） ===");
    for (const item of checkSsr()) {
      log(`${item.label.padEnd(22)} → ${item.html}`);
    }

    log("");
    log("=== 页面异常 ===");
    log(pageErrors.length === 0 ? "（无）" : pageErrors.join("\n"));

    if (failed > 0) {
      process.exitCode = 1;
    }
  } finally {
    await browser.close();
    await writeFile(REPORT_PATH, `${LOG.join("\n")}\n`, "utf8");
    console.log(`\n报告已写入: ${REPORT_PATH}`);
  }
}

declare global {
  interface Window {
    __hits?: string[];
    __blocked?: string[];
    __collect?: () => Record<string, ProbeState>;
    __err?: string;
  }
}

void main().catch(async (error: unknown) => {
  const text = error instanceof Error ? (error.stack ?? error.message) : String(error);
  LOG.push(`[FATAL] ${text}`);
  await writeFile(REPORT_PATH, `${LOG.join("\n")}\n`, "utf8").catch(() => undefined);
  console.error(`[FATAL] ${text}`);
  process.exitCode = 1;
});
