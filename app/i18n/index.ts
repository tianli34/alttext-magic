/**
 * File: app/i18n/index.ts
 * Purpose: 纯函数式翻译核心（可在服务端、客户端、单元测试中共用）。
 *
 * 为什么不用 i18next：
 * - 本项目只需「按商家后台语言切字典 + 占位符插值」这两件事，
 *   引入运行时框架会额外带来 SSR/hydration 复杂度，收益不匹配；
 * - 字典是 TS 字面量对象，key 有联合类型，漏 key / 写错 key 在编译期就报错，
 *   比 JSON 语言包更安全。
 *
 * 后续要加语言：在 app/i18n/messages/ 下新增 `<locale>.ts`，注册到 MESSAGES 即可。
 */

import { DEFAULT_LOCALE, type Locale } from "./locales";
import { en } from "./messages/en";
import { zhCN, type MessageKey } from "./messages/zh-CN";

/** 各语言的字典表；未登记的语言走默认语言（en）回退 */
const MESSAGES: Record<Locale, Partial<Record<MessageKey, string>>> = {
  en,
  "zh-CN": zhCN,
};

/**
 * 该语言是否已登记字典。
 *
 * 存在意义：`SUPPORTED_LOCALES` 里加了语言却忘了在 MESSAGES 登记时，
 * 翻译会静默回退到默认语言（页面看起来「没生效」而不是报错），
 * 由 tests/unit/i18n 用它卡住这种漏项。
 */
export function hasDictionary(locale: Locale): boolean {
  return MESSAGES[locale] !== undefined;
}

/** 某个语言缺失的 key（用于翻译进度自检；默认语言自身不会缺） */
export function missingMessageKeys(locale: Locale): MessageKey[] {
  const dictionary = MESSAGES[locale];
  const baseKeys = Object.keys(MESSAGES[DEFAULT_LOCALE] ?? {}) as MessageKey[];
  return baseKeys.filter((key) => dictionary?.[key] === undefined);
}

/** 插值变量类型 */
export type TranslationVars = Record<string, string | number>;

/**
 * 把 `{name}` 形式的占位符替换为变量值。
 * 缺失的变量原样保留占位符，便于在 UI 上一眼看出漏传。
 */
function interpolate(template: string, vars?: TranslationVars): string {
  if (!vars) return template;

  return template.replace(/\{(\w+)\}/g, (match, name: string) => {
    const value = vars[name];
    return value === undefined ? match : String(value);
  });
}

/**
 * 翻译一个 key。
 * 回退顺序：目标语言字典 → 默认语言字典 → key 本身。
 */
export function translate(
  locale: Locale,
  key: MessageKey,
  vars?: TranslationVars,
): string {
  const localized = MESSAGES[locale]?.[key];
  const fallback = MESSAGES[DEFAULT_LOCALE]?.[key];
  const template = localized ?? fallback ?? key;

  if (import.meta.env?.DEV && localized === undefined) {
    console.warn(`[i18n] 缺少 ${locale} 的字典项: ${key}`);
  }

  return interpolate(template, vars);
}

/** 生成绑定到某个语言的翻译函数，便于在非 React 代码里复用 */
export function createTranslator(locale: Locale) {
  return (key: MessageKey, vars?: TranslationVars): string =>
    translate(locale, key, vars);
}

/** 绑定语言的翻译函数类型 */
export type Translator = ReturnType<typeof createTranslator>;
