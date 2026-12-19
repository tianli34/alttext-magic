/**
 * File: app/routes/_index/route.tsx
 * Purpose: 应用入口根路由。
 *          - Arena 独立预览：直接进入 /preview/onboarding
 *          - 托管定价回跳（带 plan_handle）：转入 /app/billing
 *          - Shopify 后台打开应用（带 shop/host/embedded/id_token 任一启动参数）：转入 /app
 *          - 其余裸访问：展示 AltText Magic 的正式介绍页（不再展示模板占位文案）
 *
 * 注意：预览模式只以 ARENA_PREVIEW === "1" 为准，不叠加 NODE_ENV 判断——
 *       预览环境可能以生产构建（NODE_ENV=production）运行，叠加判断会让根
 *       路由落回模板占位页，点击应用名时无法稳定进入应用页面。
 */
import type { LoaderFunctionArgs } from "react-router";
import { redirect } from "react-router";

import styles from "./styles.module.css";

/** Shopify 后台加载应用时附带的启动参数；不同入口可能只带其中一部分。 */
const SHOPIFY_LAUNCH_PARAMS = ["shop", "host", "embedded", "id_token"] as const;

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const url = new URL(request.url);

  // Arena 独立预览从根地址直接进入首次扫描说明页。
  if (process.env.ARENA_PREVIEW === "1") {
    throw redirect("/preview/onboarding");
  }

  // Shopify 托管定价回跳：后台三个年付套餐的 Redirect URL 都配成 `/`，
  // 商家确认后 Shopify 会带 `plan_handle`（外部回跳另带 `shop`）跳到这里。
  // 该参数必须送达 /app/billing —— 由该页面触发一次 Partner API 同步，
  // 否则商家回到 Dashboard 仍看到旧套餐，最长要等 billing-sync（6 小时）才收敛。
  if (url.searchParams.has("plan_handle")) {
    throw redirect(`/app/billing?${url.searchParams.toString()}`);
  }

  // 点击应用名 / 从后台打开应用：只要带任一 Shopify 启动参数就转入应用，
  // 不能只判断 shop，否则缺少该参数的入口会停留在根页占位内容。
  const hasLaunchParam = SHOPIFY_LAUNCH_PARAMS.some((key) =>
    url.searchParams.has(key),
  );
  if (hasLaunchParam) {
    throw redirect(`/app?${url.searchParams.toString()}`);
  }

  return {};
};

export default function App() {
  return (
    <main className={styles.index}>
      <div className={styles.content}>
        <h1 className={styles.heading}>AltText Magic</h1>
        <p className={styles.text}>
          AI-generated alt text for every image in your Shopify catalog — find
          missing alt text, generate it in bulk, and publish it in minutes.
        </p>
        <ul className={styles.list}>
          <li>
            <strong>Scan your whole catalog</strong>. See which product images
            are missing alt text, which already have it, and which are
            decorative, with live progress while the scan runs.
          </li>
          <li>
            <strong>Generate with AI</strong>. Create accurate, descriptive alt
            text from product titles, variants, and image context, then review
            the candidates before anything is published.
          </li>
          <li>
            <strong>Publish safely</strong>. Write approved alt text straight
            to Shopify products and files, with full history so you always know
            what changed and when.
          </li>
        </ul>
      </div>
    </main>
  );
}
