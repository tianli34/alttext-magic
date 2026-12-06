/**
 * File: app/lib/format.ts
 * Purpose: 前端通用格式化工具函数。
 *
 * 全部函数都接受可选的 `locale` 参数（默认取 i18n 的默认语言）：
 * 日期、数字、相对时间统一由 `Intl` 按该语言输出，不再硬编码中文格式。
 */

import { DEFAULT_LOCALE, type Locale } from "../i18n/locales";
import { translate } from "../i18n";

/** 相对时间阈值（毫秒） */
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
const MONTH = 30 * DAY;
const YEAR = 365 * DAY;

/** 按语言创建 RelativeTimeFormat（numeric: auto，让「1 天」显示为「昨天」） */
function relativeTimeFormatter(locale: Locale): Intl.RelativeTimeFormat {
  return new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
}

/**
 * 将 ISO 日期字符串格式化为当前语言的相对时间。
 * 如中文 "3小时前"、英文 "3 hours ago"；超过一年则返回日期字符串。
 *
 * @param dateStr ISO 8601 日期字符串，null 时返回占位文案
 * @param timezone IANA 时区（如 "UTC"）
 * @param locale 输出语言，默认取 i18n 默认语言
 */
export function formatRelativeTime(
  dateStr: string | null,
  timezone: string,
  locale: Locale = DEFAULT_LOCALE,
): string {
  if (!dateStr) {
    return translate(locale, "common.noData");
  }

  const date = new Date(dateStr);
  const now = Date.now();
  const diff = now - date.getTime();

  // 未来时间（时钟偏移），直接返回日期
  if (diff < 0) {
    return formatDate(dateStr, timezone, locale);
  }

  const formatter = relativeTimeFormatter(locale);

  if (diff < MINUTE) {
    return formatter.format(0, "second");
  }
  if (diff < HOUR) {
    return formatter.format(-Math.floor(diff / MINUTE), "minute");
  }
  if (diff < DAY) {
    return formatter.format(-Math.floor(diff / HOUR), "hour");
  }
  if (diff < WEEK) {
    return formatter.format(-Math.floor(diff / DAY), "day");
  }
  if (diff < MONTH) {
    return formatter.format(-Math.floor(diff / WEEK), "week");
  }
  if (diff < YEAR) {
    return formatter.format(-Math.floor(diff / MONTH), "month");
  }

  return formatDate(dateStr, timezone, locale);
}

/**
 * 按 `YYYY-MM-DD` 拼日期部分。
 *
 * 不能直接对 `Intl` 的输出做 `/` → `-` 替换：`en-US` 的日期顺序是 `MM/DD/YYYY`，
 * 替换后成了 `12-06-2026`，与中文的 `2026-12-06` 形似而含义不同，跨语言会误读。
 * 这里用 `formatToParts` 取出年/月/日再按固定顺序拼，locale 只影响数字字形。
 */
function isoDatePart(date: Date, timezone: string, locale: Locale): string {
  const parts = new Intl.DateTimeFormat(locale, {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);

  const valueOf = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((part) => part.type === type)?.value ?? "";

  return `${valueOf("year")}-${valueOf("month")}-${valueOf("day")}`;
}

/**
 * 将 ISO 日期字符串格式化为可读日期（YYYY-MM-DD 形态）。
 *
 * @param dateStr ISO 8601 日期字符串
 * @param timezone IANA 时区（如 "UTC"）
 * @param locale 输出语言，默认取 i18n 默认语言
 */
export function formatDate(
  dateStr: string,
  timezone: string,
  locale: Locale = DEFAULT_LOCALE,
): string {
  return isoDatePart(new Date(dateStr), timezone, locale);
}

/**
 * 将 ISO 日期字符串格式化为可读日期时间（`YYYY-MM-DD HH:mm`）。
 *
 * 时间部分保留该语言的原生表示（中文 24 小时制 `14:30`，英文 12 小时制 `2:30 PM`），
 * 只有日期部分固定为 ISO 顺序。
 *
 * @param dateStr ISO 8601 日期字符串
 * @param timezone IANA 时区（如 "UTC"）
 * @param locale 输出语言，默认取 i18n 默认语言
 */
export function formatDateTime(
  dateStr: string,
  timezone: string,
  locale: Locale = DEFAULT_LOCALE,
): string {
  const date = new Date(dateStr);
  const time = new Intl.DateTimeFormat(locale, {
    timeZone: timezone,
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);

  return `${isoDatePart(date, timezone, locale)} ${time}`;
}

/**
 * 将 ISO 日期字符串格式化为时区内的时刻（HH:mm）。
 *
 * @param dateStr ISO 8601 日期字符串
 * @param timezone IANA 时区（如 "UTC"）
 * @param locale 输出语言，默认取 i18n 默认语言
 */
export function formatTimeOfDay(
  dateStr: string,
  timezone: string,
  locale: Locale = DEFAULT_LOCALE,
): string {
  return new Intl.DateTimeFormat(locale, {
    timeZone: timezone,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(dateStr));
}

/**
 * 将数字格式化为带千分位的字符串。
 *
 * @param value 数值
 * @param locale 输出语言，默认取 i18n 默认语言
 */
export function formatNumber(value: number, locale: Locale = DEFAULT_LOCALE): string {
  return value.toLocaleString(locale);
}

/** 货币格式化器缓存：key 为「语言|币种」，避免每次渲染重复构造 Intl 实例 */
const currencyFormatters = new Map<string, Intl.NumberFormat>();

/**
 * 把最小货币单位（如美分）格式化为该语言下的货币字符串。
 *
 * Shopify 计费统一以 USD 结算，币种不可由店铺配置，所以这里只让 locale 决定
 * 符号与小数分隔符（zh-CN → `US$4.99`，en → `$4.99`），不涉及汇率换算。
 *
 * @param cents 最小货币单位金额（如 499 表示 4.99 美元）
 * @param locale 输出语言，默认取 i18n 默认语言
 * @param currency ISO 4217 币种代码，默认 USD
 */
export function formatCurrencyFromCents(
  cents: number,
  locale: Locale = DEFAULT_LOCALE,
  currency = "USD",
): string {
  const cacheKey = `${locale}|${currency}`;
  let formatter = currencyFormatters.get(cacheKey);

  if (!formatter) {
    formatter = new Intl.NumberFormat(locale, {
      style: "currency",
      currency,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
    currencyFormatters.set(cacheKey, formatter);
  }

  return formatter.format(cents / 100);
}

/** 模型完整名称到简短显示名称的映射规则 */
const MODEL_DISPLAY_RULES: Array<[pattern: RegExp, replacement: string]> = [
  [/nvidia\/nemotron-3-nano-omni-30b-a3b-reasoning:free$/, "nemotron-nano-30b"],
  [/google\/gemma-4-31b-it:free$/, "gemma-4-31b"],
  [/nvidia\/nemotron-nano-12b-v2-vl:free$/, "nemotron-nano-12b"],
  [/google\/gemma-4-26b-a4b-it:free$/, "gemma-4-26b"],
];

/**
 * 将原始模型名称转为简短显示名称。
 * 无匹配规则时返回原名称。
 */
export function displayModelName(raw: string): string {
  for (const [pattern, replacement] of MODEL_DISPLAY_RULES) {
    if (pattern.test(raw)) return replacement;
  }
  return raw;
}
