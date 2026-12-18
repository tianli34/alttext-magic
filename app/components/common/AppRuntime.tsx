/**
 * File: app/components/common/AppRuntime.tsx
 * Purpose: 替代 @shopify/shopify-app-react-router 的 AppProvider，注入 Polaris /
 *          App Bridge 脚本，但把脚本从「解析阻塞」改为「defer 非阻塞」。
 *
 * 为什么不用官方 AppProvider（性能，实测依据）:
 *   官方 AppProvider 在 <body> 顶部渲染
 *     <script src="https://cdn.shopify.com/shopifycloud/polaris.js"></script>
 *   —— 同步阻塞脚本：HTML 解析到此暂停，必须等脚本下载并执行完，
 *   后续所有正文（即 LCP 候选内容）才开始解析、才能首绘。
 *   实测（2026-12-18，本仓库 scripts/measure-lcp 范式）:
 *   - CDN 不可达时脚本快速失败也要 ~45ms 才放行解析；
 *   - CDN 可达时正文绘制被推迟到 polaris.js 完整下载之后，
 *     LCP 直接以该脚本的下载时长为下界，易超 2.5s 阈值。
 *
 * 改为 defer 后:
 *   - 解析不被脚本阻塞，SSR 正文一到即可首绘（LCP 候选立即产生）；
 *   - defer 脚本仍按文档顺序在解析完成后、DOMContentLoaded 之前执行，
 *     而 React Router 的 <Scripts />（entry.client）位于 body 末尾，
 *     因此 polaris.js / app-bridge.js 依旧先于 hydration 执行，
 *     自定义元素在 React 挂载前已定义，行为与原实现一致。
 *
 * 行为对齐说明（与官方 AppProvider 逐项对照）:
 *   - embedded && apiKey 时渲染 app-bridge.js（补 data-api-key）；
 *   - 监听 shopify:navigate 并转发到 React Router navigate（原样保留）；
 *   - 始终渲染 polaris.js。
 */
import { useEffect, type ReactNode } from "react";
import { useNavigate } from "react-router";

/** Polaris Web Components 运行时（与官方 AppProvider 相同的 CDN 地址） */
const POLARIS_SCRIPT_URL = "https://cdn.shopify.com/shopifycloud/polaris.js";
/** App Bridge 运行时（与官方 AppProvider 相同的 CDN 地址） */
const APP_BRIDGE_SCRIPT_URL = "https://cdn.shopify.com/shopifycloud/app-bridge.js";

export function AppRuntime({
  embedded = false,
  apiKey,
  children,
}: {
  /** 是否嵌入 Shopify Admin（嵌入时额外加载 App Bridge） */
  embedded?: boolean;
  /** Shopify API Key，嵌入时写入 app-bridge.js 的 data-api-key */
  apiKey?: string;
  children: ReactNode;
}) {
  return (
    <>
      {embedded && apiKey ? <AppBridgeScript apiKey={apiKey} /> : null}
      <script src={POLARIS_SCRIPT_URL} defer />
      {children}
    </>
  );
}

/**
 * App Bridge 脚本 + shopify:navigate 转发。
 * 逻辑与官方 AppProvider 内部的 AppBridge 组件一致，仅增加 defer。
 */
function AppBridgeScript({ apiKey }: { apiKey: string }) {
  const navigate = useNavigate();

  useEffect(() => {
    const handleNavigate = (event: Event) => {
      const href = (event.target as HTMLElement | null)?.getAttribute("href");
      if (href) {
        navigate(href);
      }
    };
    document.addEventListener("shopify:navigate", handleNavigate);
    return () => {
      document.removeEventListener("shopify:navigate", handleNavigate);
    };
  }, [navigate]);

  return <script src={APP_BRIDGE_SCRIPT_URL} data-api-key={apiKey} defer />;
}
