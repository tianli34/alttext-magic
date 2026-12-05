/**
 * File: scripts/verify-prefetch-scroll.ts
 * Purpose: 用真实浏览器（Chromium）验证「距底部 N 像素预加载」在不同实现下的
 *          实际触发位置，并验证线上真正使用的 helper（app/lib/scroll-prefetch.ts）。
 *          仅用于排查，不参与构建。
 *
 * 运行：npx tsx scripts/verify-prefetch-scroll.ts
 */
import { readFileSync } from "node:fs";
import { chromium, type Page } from "@playwright/test";
import { transformSync } from "esbuild";

const ROW_HEIGHT = 130;
const ROW_COUNT = 40;
const VIEWPORT_HEIGHT = 600;
const PREFETCH_PX = 1450; // ≈ 11 行 × 132px
const STEP = 100;

const CONTENT_HEIGHT = ROW_HEIGHT * ROW_COUNT;
const MAX_SCROLL = CONTENT_HEIGHT + 1 - VIEWPORT_HEIGHT;
const EXPECTED_EARLY_SCROLL = MAX_SCROLL - PREFETCH_PX;

const ROWS = `
  const rows = document.getElementById('rows');
  for (let i = 0; i < ${ROW_COUNT}; i += 1) {
    const el = document.createElement('div');
    el.className = 'row';
    el.textContent = 'row ' + (i + 1);
    rows.appendChild(el);
  }
`;

/** 场景一：滚动发生在内层 overflow 容器（模拟应用里真实的滚动结构） */
const PAGE_INNER_SCROLLER = `<!doctype html><html><head><meta charset="utf-8" /><style>
  html, body { margin: 0; }
  #scroller { height: ${VIEWPORT_HEIGHT}px; overflow-y: auto; }
  .row { height: ${ROW_HEIGHT}px; box-sizing: border-box; border-bottom: 1px solid #ddd; }
  #sentinel { height: 1px; }
</style></head><body>
  <div id="scroller"><div id="rows"></div><div id="sentinel"></div></div>
  <script>${ROWS}</script>
</body></html>`;

/** 场景二：滚动发生在窗口（body 直接滚动） */
const PAGE_WINDOW_SCROLL = `<!doctype html><html><head><meta charset="utf-8" /><style>
  html, body { margin: 0; }
  .row { height: ${ROW_HEIGHT}px; box-sizing: border-box; border-bottom: 1px solid #ddd; }
  #sentinel { height: 1px; }
</style></head><body>
  <div id="rows"></div><div id="sentinel"></div>
  <script>${ROWS}</script>
</body></html>`;

const getScrollTop = (inner: boolean) =>
  inner
    ? `document.getElementById('scroller').scrollTop`
    : `window.scrollY`;

/** IntersectionObserver 方案（root 可为 null 或 scroller） */
const ioCase = (inner: boolean, rootExpr: string) => `
  window.__triggers = [];
  const scroller = document.getElementById('scroller');
  const sentinel = document.getElementById('sentinel');
  new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (entry.isIntersecting) window.__triggers.push(${getScrollTop(inner)});
    }
  }, { root: ${rootExpr}, rootMargin: '0px 0px ${PREFETCH_PX}px 0px' }).observe(sentinel);
`;

/** 线上真实实现：document 捕获滚动 + helper 几何测量（与 useInfiniteScroll 一致） */
const helperCase = (inner: boolean) => `
  window.__triggers = [];
  const sentinel = document.getElementById('sentinel');
  let frame = 0;
  function check() {
    frame = 0;
    if (window.__prefetch.getDistanceToVisibleBottom(sentinel) <= ${PREFETCH_PX}) {
      window.__triggers.push(${getScrollTop(inner)});
    }
  }
  function schedule() { if (frame === 0) frame = requestAnimationFrame(check); }
  document.addEventListener('scroll', schedule, { capture: true, passive: true });
  check();
`;

interface CaseResult {
  label: string;
  firstTrigger: number | null;
  early: boolean;
}

async function runCase(
  page: Page,
  label: string,
  initScript: string,
  inner: boolean,
): Promise<CaseResult> {
  await page.evaluate(initScript);

  for (let top = 0; top <= MAX_SCROLL; top += STEP) {
    await page.evaluate(
      ({ value, useInner }) => {
        if (useInner) {
          document.getElementById("scroller")!.scrollTop = value;
        } else {
          window.scrollTo(0, value);
        }
      },
      { value: top, useInner: inner },
    );
    await page.evaluate(
      () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
    );
    const fired = await page.evaluate(
      () => (window as unknown as { __triggers: number[] }).__triggers.length > 0,
    );
    if (fired) break;
  }

  const firstTrigger = await page.evaluate(() => {
    const list = (window as unknown as { __triggers: number[] }).__triggers;
    return list.length > 0 ? list[0] : null;
  });

  return {
    label,
    firstTrigger,
    early: firstTrigger !== null && firstTrigger <= EXPECTED_EARLY_SCROLL + STEP * 2,
  };
}

async function main() {
  const helperSource = readFileSync("app/lib/scroll-prefetch.ts", "utf8");
  const helperBundle = transformSync(helperSource, {
    loader: "ts",
    format: "iife",
    globalName: "__prefetch",
    target: "es2020",
  }).code;

  const browser = await chromium.launch();
  const results: CaseResult[] = [];

  // 场景一：内层容器滚动
  const innerPage = await browser.newPage({ viewport: { width: 900, height: VIEWPORT_HEIGHT } });
  await innerPage.setContent(PAGE_INNER_SCROLLER);
  await innerPage.addScriptTag({ content: helperBundle });
  results.push(
    await runCase(innerPage, "A. 内层容器滚动 · IO(root=视口)+rootMargin", ioCase(true, "null"), true),
  );
  results.push(
    await runCase(innerPage, "B. 内层容器滚动 · IO(root=容器)+rootMargin", ioCase(true, "scroller"), true),
  );
  results.push(
    await runCase(innerPage, "C. 内层容器滚动 · 线上实现（helper 几何测量）", helperCase(true), true),
  );

  // 场景二：窗口滚动
  const windowPage = await browser.newPage({ viewport: { width: 900, height: VIEWPORT_HEIGHT } });
  await windowPage.setContent(PAGE_WINDOW_SCROLL);
  await windowPage.addScriptTag({ content: helperBundle });
  results.push(
    await runCase(windowPage, "D. 窗口滚动 · 线上实现（helper 几何测量）", helperCase(false), false),
  );

  await browser.close();

  console.log(
    `内容高 ${CONTENT_HEIGHT}px / 可视高 ${VIEWPORT_HEIGHT}px / 最大 scrollTop ${MAX_SCROLL}`,
  );
  console.log(`提前 ${PREFETCH_PX}px 生效时，触发 scrollTop 应 ≈ ${EXPECTED_EARLY_SCROLL}\n`);
  for (const r of results) {
    console.log(
      `${r.label}\n   触发 scrollTop = ${r.firstTrigger ?? "未触发"} → ${r.early ? "提前生效 ✅" : "只在底部触发 ❌"}`,
    );
  }
}

void main();
