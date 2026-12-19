/**
 * File: tests/unit/root-route.test.ts
 * Purpose: 验证根路由在各种入口下都会进入正确页面，而不会落到模板占位页：
 *          - Arena 独立预览（含 NODE_ENV=production 的生产构建场景）→ /preview/onboarding
 *          - Shopify 后台启动参数（shop / host / embedded / id_token 任一）→ /app
 *          - plan_handle 回跳 → /app/billing
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LoaderFunctionArgs } from "react-router";

import { loader as rootLoader } from "../../app/routes/_index/route";
import { loader as previewLoader } from "../../app/routes/preview.onboarding";

/** 构造根路由 loader 参数 */
function args(url: string): LoaderFunctionArgs {
  return { request: new Request(`https://example.com${url}`) } as LoaderFunctionArgs;
}

/** 捕获 async loader 抛出的重定向响应并返回 Location */
async function catchRedirect(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
  } catch (thrown) {
    if (thrown instanceof Response) {
      const location = thrown.headers.get("Location");
      expect(location).toBeTruthy();
      return location!;
    }
    throw thrown;
  }
  throw new Error("预期 loader 抛出重定向，但没有抛出");
}

describe("根路由入口分流", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("ARENA_PREVIEW=1 且 NODE_ENV=production 时根路由仍进入预览页", async () => {
    vi.stubEnv("ARENA_PREVIEW", "1");
    vi.stubEnv("NODE_ENV", "production");

    const location = await catchRedirect(() => rootLoader(args("/")));
    expect(location).toBe("/preview/onboarding");

    // 预览页 loader 同样不应被 NODE_ENV=production 拦截
    const data = previewLoader();
    expect(data).toMatchObject({ needsNoticeAck: true, preview: true });
  });

  it("未开启 ARENA_PREVIEW 时预览页返回 404", () => {
    vi.stubEnv("ARENA_PREVIEW", "");
    try {
      previewLoader();
    } catch (thrown) {
      expect(thrown).toBeInstanceOf(Response);
      expect((thrown as Response).status).toBe(404);
      return;
    }
    throw new Error("预期预览页返回 404");
  });

  it.each([
    "/?shop=magic-ai-test-01.myshopify.com&host=abc&embedded=1",
    "/?host=abc&embedded=1",
    "/?id_token=token&embedded=1",
  ])("带 Shopify 启动参数时转入 /app：%s", async (url) => {
    vi.stubEnv("ARENA_PREVIEW", "");
    const location = await catchRedirect(() => rootLoader(args(url)));
    expect(location.startsWith("/app?")).toBe(true);
    expect(location).toContain("embedded=1");
  });

  it("plan_handle 回跳优先于一般启动参数，转入计费页", async () => {
    vi.stubEnv("ARENA_PREVIEW", "");
    const location = await catchRedirect(() =>
      rootLoader(args("/?plan_handle=yearly&shop=magic-ai-test-01.myshopify.com")),
    );
    expect(location.startsWith("/app/billing?")).toBe(true);
    expect(location).toContain("plan_handle=yearly");
  });

  it("裸访问根路由返回空数据（渲染正式介绍页，不含模板占位文案）", async () => {
    vi.stubEnv("ARENA_PREVIEW", "");
    const data = await rootLoader(args("/"));
    expect(data).toEqual({});
  });
});
