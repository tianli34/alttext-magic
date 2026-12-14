/**
 * File: app/i18n/locales.ts
 * Purpose: 多语言支持的语言枚举与 locale 解析规则。
 *
 * 设计要点：
 * - zh-CN 是默认语言与源语言，en 是已支持的英文界面语言；
 *   新增语言时，在 SUPPORTED_LOCALES 与 app/i18n/messages/ 下登记对应字典。
 * - 解析规则集中在这里，服务端（loader）与客户端（App Bridge）共用同一套，
 *   避免两边判断不一致导致首屏与运行期文案切换。
 */

/** 已支持的语言（顺序即回退顺序的第一层：第一个为默认语言） */
export const SUPPORTED_LOCALES = ["zh-CN", "en"] as const;

/** 语言标识类型 */
export type Locale = (typeof SUPPORTED_LOCALES)[number];

/** 默认语言（也是缺字典时的最终回退语言） */
export const DEFAULT_LOCALE: Locale = "zh-CN";

/** 记住商家语言的 cookie 名（首次渲染靠它对齐 App Bridge 给出的语言） */
export const LOCALE_COOKIE = "alttext_locale";

/** 是否为受支持的语言 */
export function isSupportedLocale(value: string): value is Locale {
  return (SUPPORTED_LOCALES as readonly string[]).includes(value);
}

/**
 * 在受支持语言里查找匹配项，认不出时返回 null（不做默认回退）。
 *
 * 匹配顺序：
 * 1. 精确匹配（忽略大小写与 `_`/`-` 差异）：`zh_CN` → `zh-CN`、`EN_us` → `en`；
 * 2. 同主语言子标签（BCP 47 第一段相同）：`zh-Hans` / `zh-TW` → 已注册的 zh 系语言，
 *    `en-US` / `en-GB` → `en`。
 *    如果将来同时注册 `zh-CN` 与 `zh-TW`，精确匹配会让 `zh-TW` 命中自己，
 *    `zh-Hans` 这类没有对应注册项的写法才落到第一个 zh 系语言。
 *
 * 之所以不硬编码语言名：新增语言时只改 `SUPPORTED_LOCALES` 与字典，
 * 解析规则应自动跟随，而不是每加一种语言就回来改 if 分支。
 */
function matchLocale(raw: string): Locale | null {
  const normalized = raw.trim().replace(/_/g, "-").toLowerCase();
  if (!normalized) return null;

  const exact = SUPPORTED_LOCALES.find(
    (locale) => locale.toLowerCase() === normalized,
  );
  if (exact) return exact;

  const primary = normalized.split("-")[0];
  return (
    SUPPORTED_LOCALES.find(
      (locale) => locale.toLowerCase().split("-")[0] === primary,
    ) ?? null
  );
}

/**
 * 把任意来源的语言标识（`zh-CN` / `zh` / `zh-Hans` / `en` / `en-US` / `zh_CN`）归一为受支持的语言。
 *
 * - 能与受支持语言对上（含同主语言）就返回对应项；
 * - 认不出的语言回退到默认语言。
 */
export function resolveLocale(raw: string | null | undefined): Locale {
  if (!raw) return DEFAULT_LOCALE;
  return matchLocale(raw) ?? DEFAULT_LOCALE;
}

/**
 * 从 `Accept-Language` 头解析出受支持的语言（用于服务端首屏兜底）。
 * 按 q 值降序取第一个能识别到受支持语言的条目。
 */
export function resolveLocaleFromAcceptLanguage(header: string | null): Locale {
  if (!header) return DEFAULT_LOCALE;

  const entries = header
    .split(",")
    .map((part) => {
      const [tag, ...params] = part.trim().split(";");
      const qParam = params.find((p) => p.trim().startsWith("q="));
      const q = qParam ? Number.parseFloat(qParam.split("=")[1] ?? "1") : 1;
      return { tag: tag.trim(), q: Number.isFinite(q) ? q : 0 };
    })
    .filter((entry) => entry.tag.length > 0)
    .sort((a, b) => b.q - a.q);

  for (const entry of entries) {
    // matchLocale 返回 null 表示认不出，此时继续看下一个条目，不能拿默认语言冒充命中
    const matched = matchLocale(entry.tag);
    if (matched) return matched;
  }

  return DEFAULT_LOCALE;
}
