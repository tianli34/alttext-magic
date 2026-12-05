/**
 * File: app/i18n/locale.server.ts
 * Purpose: 服务端从请求解析当前商家语言（loader 用）。
 *
 * 优先级：URL 的 `locale` 参数（Shopify 宿主注入）→ cookie（上次客户端对齐的结果）
 *        → `Accept-Language` → 默认语言。
 * 说明：嵌入 App 的 iframe 首屏是服务端渲染的，此时拿不到 App Bridge，
 *       只能靠这三条线索；客户端拿到 `shopify.config.locale` 后会再校正一次。
 */

import {
  LOCALE_COOKIE,
  resolveLocale,
  resolveLocaleFromAcceptLanguage,
  type Locale,
} from "./locales";

/** 从 `Cookie` 头里取指定 cookie 值 */
function readCookie(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null;

  for (const part of cookieHeader.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return decodeURIComponent(rest.join("="));
  }
  return null;
}

/** 解析请求对应的语言 */
export function getLocaleFromRequest(request: Request): Locale {
  const url = new URL(request.url);

  const fromQuery = url.searchParams.get("locale");
  if (fromQuery) return resolveLocale(fromQuery);

  const fromCookie = readCookie(request.headers.get("Cookie"), LOCALE_COOKIE);
  if (fromCookie) return resolveLocale(fromCookie);

  return resolveLocaleFromAcceptLanguage(request.headers.get("Accept-Language"));
}
