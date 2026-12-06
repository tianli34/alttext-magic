/**
 * File: tests/unit/i18n/format.test.ts
 * Purpose: 验证日期/时间格式化在「非默认语言」下仍输出固定 ISO 日期顺序。
 *
 * 背景：原实现把 `Intl` 输出里的 `/` 直接替换成 `-`，中文下恰好是 YYYY-MM-DD，
 * 但英文 `en-US` 的顺序是 MM/DD/YYYY，替换后变成 `12-06-2026`，与中文形态混淆。
 * 这里用 en-US 做反向用例（尚未上线，故按 Locale 断言类型），
 * 保证新增语言时不会踩到这个坑。
 */
import { describe, expect, it } from "vitest";

import { formatDate, formatDateTime } from "../../../app/lib/format";
import type { Locale } from "../../../app/i18n/locales";

/** 模拟尚未注册进 SUPPORTED_LOCALES 的语言，仅用于验证格式化实现的健壮性 */
const EN = "en-US" as Locale;

describe("formatDate", () => {
  it("中文输出 ISO 顺序", () => {
    expect(formatDate("2026-12-06T10:53:12Z", "UTC", "zh-CN")).toBe("2026-12-06");
  });

  it("英文也输出 ISO 顺序，而不是 MM-DD-YYYY", () => {
    expect(formatDate("2026-12-06T10:53:12Z", "UTC", EN)).toBe("2026-12-06");
  });

  it("按传入时区换算日期", () => {
    // UTC 2026-12-06 23:30 = Asia/Shanghai 2026-12-07 07:30
    expect(formatDate("2026-12-06T23:30:00Z", "Asia/Shanghai", "zh-CN")).toBe("2026-12-07");
  });
});

describe("formatDateTime", () => {
  it("中文为 24 小时制", () => {
    expect(formatDateTime("2026-12-06T14:30:00Z", "UTC", "zh-CN")).toBe("2026-12-06 14:30");
  });

  it("英文保留 AM/PM，日期部分仍为 ISO 顺序", () => {
    const formatted = formatDateTime("2026-12-06T14:30:00Z", "UTC", EN);
    expect(formatted.startsWith("2026-12-06 ")).toBe(true);
    expect(formatted).toMatch(/PM/i);
  });
});
