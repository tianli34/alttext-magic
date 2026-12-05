/**
 * File: app/i18n/locales.ts
 * Purpose: 多语言支持的语言枚举与 locale 解析规则。
 *
 * 设计要点：
 * - 当前只上线 zh-CN（源语言）。新增语言 = 往 SUPPORTED_LOCALES 加一项，
 *   并在 app/i18n/messages/<locale>/ 下补齐字典，其它代码不用改。
 * - 解析规则集中在这里，服务端（loader）与客户端（App Bridge）共用同一套，
 *   避免两边判断不一致导致首屏与运行期文案切换。
 */

/** 已支持的语言（顺序即回退顺序的第一层：第一个为默认语言） */
export const SUPPORTED_LOCALES = ["zh-CN"] as const;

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
 * 把任意来源的语言标识（`zh-CN` / `zh` / `zh-Hans` / `en-US` / `zh_CN`）归一为受支持的语言。
 *
 * - `zh`, `zh-CN`, `zh-Hans`, `zh-TW`, `zh_CN` 等一律归到 `zh-CN`
 *   （繁体暂时也用简体文案，等 zh-TW 字典补齐后再拆分）；
 * - 其它语言当前回退到默认语言。
 */
export function resolveLocale(raw: string | null | undefined): Locale {
  if (!raw) return DEFAULT_LOCALE;

  // 统一分隔符并按 BCP 47 取主语言子标签
  const normalized = raw.trim().replace(/_/g, "-").toLowerCase();
  const primary = normalized.split("-")[0];

  if (primary === "zh") return "zh-CN";
  if (isSupportedLocale(raw)) return raw;

  return DEFAULT_LOCALE;
}

/**
 * 从 `Accept-Language` 头解析出受支持的语言（用于服务端首屏兜底）。
 * 按 q 值降序取第一个能识别到受支持主语言的条目。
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
    const locale = resolveLocale(entry.tag);
    // resolveLocale 对未知语言会返回默认语言，这里只在真的认得出时采用
    if (entry.tag.replace(/_/g, "-").toLowerCase().startsWith("zh")) {
      return locale;
    }
  }

  return DEFAULT_LOCALE;
}
