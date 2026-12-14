/**
 * File: tests/unit/i18n/format.test.ts
 * Purpose: 验证日期/时间格式化在英语下仍输出固定 ISO 日期顺序。
 *
 * 背景：英文环境的原生日期顺序可能是 MM/DD/YYYY；直接对其输出替换 `/` → `-`，
 * 会得到容易误读的 `12-06-2026`。应用支持英语后，用实际 locale `en` 覆盖该场景。
 */
import { describe, expect, it } from "vitest";

import {
  formatCurrencyFromCents,
  formatDate,
  formatDateTime,
  formatNumber,
} from "../../../app/lib/format";
import type { Locale } from "../../../app/i18n/locales";

const EN: Locale = "en";

describe("formatDate", () => {
  it("中文输出 ISO 顺序", () => {
    expect(formatDate("2026-12-06T10:53:12Z", "UTC", "zh-CN")).toBe(
      "2026-12-06",
    );
  });

  it("英文也输出 ISO 顺序，而不是 MM-DD-YYYY", () => {
    expect(formatDate("2026-12-06T10:53:12Z", "UTC", EN)).toBe("2026-12-06");
  });

  it("按传入时区换算日期", () => {
    // UTC 2026-12-06 23:30 = Asia/Shanghai 2026-12-07 07:30
    expect(formatDate("2026-12-06T23:30:00Z", "Asia/Shanghai", "zh-CN")).toBe(
      "2026-12-07",
    );
  });
});

describe("formatDateTime", () => {
  it("中文为 24 小时制", () => {
    expect(formatDateTime("2026-12-06T14:30:00Z", "UTC", "zh-CN")).toBe(
      "2026-12-06 14:30",
    );
  });

  it("英文保留 AM/PM，日期部分仍为 ISO 顺序", () => {
    const formatted = formatDateTime("2026-12-06T14:30:00Z", "UTC", EN);
    expect(formatted.startsWith("2026-12-06 ")).toBe(true);
    expect(formatted).toMatch(/PM/i);
  });
});

describe("formatNumber / formatCurrencyFromCents", () => {
  it("按英语格式化数字与美元", () => {
    expect(formatNumber(12345, EN)).toBe("12,345");
    expect(formatCurrencyFromCents(499, EN)).toBe("$4.99");
  });
});
