import type { LoaderFunctionArgs } from "react-router";
import { redirect } from "react-router";

import styles from "./styles.module.css";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const url = new URL(request.url);

  // Arena 独立预览从根地址直接进入首次扫描说明页。
  if (
    process.env.ARENA_PREVIEW === "1" &&
    process.env.NODE_ENV !== "production"
  ) {
    throw redirect("/preview/onboarding");
  }

  // Shopify 托管定价回跳：后台三个年付套餐的 Redirect URL 都配成 `/`，
  // 商家确认后 Shopify 会带 `plan_handle`（外部回跳另带 `shop`）跳到这里。
  // 该参数必须送达 /app/billing —— 由该页面触发一次 Partner API 同步，
  // 否则商家回到 Dashboard 仍看到旧套餐，最长要等 billing-sync（6 小时）才收敛。
  if (url.searchParams.has("plan_handle")) {
    throw redirect(`/app/billing?${url.searchParams.toString()}`);
  }

  if (url.searchParams.get("shop")) {
    throw redirect(`/app?${url.searchParams.toString()}`);
  }

  return {};
};

export default function App() {
  return (
    <div className={styles.index}>
      <div className={styles.content}>
        <h1 className={styles.heading}>A short heading about [your app]</h1>
        <p className={styles.text}>
          A tagline about [your app] that describes your value proposition.
        </p>
        <ul className={styles.list}>
          <li>
            <strong>Product feature</strong>. Some detail about your feature and
            its benefit to your customer.
          </li>
          <li>
            <strong>Product feature</strong>. Some detail about your feature and
            its benefit to your customer.
          </li>
          <li>
            <strong>Product feature</strong>. Some detail about your feature and
            its benefit to your customer.
          </li>
        </ul>
      </div>
    </div>
  );
}
