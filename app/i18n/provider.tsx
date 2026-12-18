/**
 * File: app/i18n/provider.tsx
 * Purpose: 前端语言上下文。把 loader 解析出的语言与翻译函数下发给组件树，
 *          并在客户端与 App Bridge 的 `shopify.config.locale` 对齐。
 *
 * 语言来源与优先级：
 * 1. 服务端 loader：`?locale=`（宿主注入的 URL 参数）→ cookie → Accept-Language → 默认语言；
 * 2. 客户端：App Bridge 的 `shopify.config.locale` 是权威值（管理员后台语言），
 *    一旦可用就覆盖首屏语言，并把结果写进 cookie，让下一次 SSR 直接命中。
 */

import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { useAppBridge } from "@shopify/app-bridge-react";

import { createTranslator, type Translator } from "./index";
import { LOCALE_COOKIE, resolveLocale, type Locale } from "./locales";

/** 语言上下文值 */
interface I18nContextValue {
  /** 当前生效语言 */
  locale: Locale;
  /** 绑定当前语言的翻译函数 */
  t: Translator;
}

const I18nContext = createContext<I18nContextValue | null>(null);

/** 语言 cookie 有效期：一年（商家很少改后台语言） */
const COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 365;

/** 写入语言 cookie（仅客户端调用） */
function persistLocaleCookie(locale: Locale): void {
  if (typeof document === "undefined") return;

  const existing = document.cookie
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${LOCALE_COOKIE}=`));

  if (existing === `${LOCALE_COOKIE}=${locale}`) return;

  document.cookie = `${LOCALE_COOKIE}=${locale}; path=/; max-age=${COOKIE_MAX_AGE_SECONDS}; SameSite=Lax`;
}

export interface I18nProviderProps {
  /** 服务端解析出的初始语言 */
  locale: Locale;
  children: ReactNode;
}

/**
 * 语言 Provider：必须在 AppProvider 之内（要用 App Bridge 读后台语言）。
 *
 * 语言取自外部系统（App Bridge 的 `shopify.config.locale`），因此用
 * useSyncExternalStore 订阅：`shopify.ready` 就绪后触发一次通知，
 * 若后台语言可识别就覆盖首屏语言。服务端快照固定用 loader 给出的语言，
 * 保证 hydration 前后一致。
 */
export function I18nProvider({ locale: initialLocale, children }: I18nProviderProps) {
  const shopify = useAppBridge();
  // App Bridge 就绪前先用首屏语言渲染，避免 hydration 文案不一致
  const appBridgeReady = useRef(false);

  const locale = useSyncExternalStore<Locale>(
    // 订阅：App Bridge 就绪即通知一次；返回取消订阅
    (onStoreChange) => {
      let cancelled = false;
      void shopify?.ready?.then(() => {
        if (cancelled) return;
        appBridgeReady.current = true;
        onStoreChange();
      });
      return () => {
        cancelled = true;
      };
    },
    // 客户端：就绪后优先用管理员后台语言
    () => {
      if (!appBridgeReady.current) return initialLocale;
      const raw = shopify?.config?.locale;
      return raw ? resolveLocale(raw) : initialLocale;
    },
    // 服务端：没有 App Bridge，直接用 loader 结果
    () => initialLocale,
  );

  // 把生效语言写进 cookie，下一次 SSR 直接命中（不涉及 setState）
  useEffect(() => {
    persistLocaleCookie(locale);
  }, [locale]);

  // 让 <html lang> 跟随生效语言（读屏与断词规则依赖它）
  useEffect(() => {
    if (typeof document === "undefined") return;
    document.documentElement.lang = locale;
  }, [locale]);

  const value = useMemo<I18nContextValue>(
    () => ({ locale, t: createTranslator(locale) }),
    [locale],
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

/**
 * 静态语言 Provider：用于非 embedded 的预览路由。
 * 不读取 App Bridge，仅提供固定语言与翻译函数，避免预览页依赖 Shopify 全局对象。
 */
export function StaticI18nProvider({ locale, children }: I18nProviderProps) {
  const value = useMemo<I18nContextValue>(
    () => ({ locale, t: createTranslator(locale) }),
    [locale],
  );

  useEffect(() => {
    if (typeof document !== "undefined") {
      document.documentElement.lang = locale;
    }
  }, [locale]);

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

/** 读取语言上下文；未包裹 Provider 时直接报错，避免静默显示 key */
export function useI18n(): I18nContextValue {
  const context = useContext(I18nContext);
  if (!context) {
    throw new Error("useI18n 必须在 I18nProvider 或 StaticI18nProvider 内使用");
  }
  return context;
}

/** 只取翻译函数（组件里最常用） */
export function useT(): Translator {
  return useI18n().t;
}

/** 只取当前语言（格式化日期、数字用） */
export function useLocale(): Locale {
  return useI18n().locale;
}
