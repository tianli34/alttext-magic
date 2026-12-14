/**
 * File: tests/unit/i18n/i18n.test.ts
 * Purpose: i18n 核心纯函数的单元测试（locale 归一、字典回退、占位符插值）。
 */
import { describe, expect, it } from "vitest";

import {
  createTranslator,
  hasDictionary,
  missingMessageKeys,
  translate,
} from "../../../app/i18n";
import {
  DEFAULT_LOCALE,
  SUPPORTED_LOCALES,
  resolveLocale,
  resolveLocaleFromAcceptLanguage,
  LOCALE_COOKIE,
} from "../../../app/i18n/locales";
import { getLocaleFromRequest } from "../../../app/i18n/locale.server";
import { en } from "../../../app/i18n/messages/en";
import { zhCN } from "../../../app/i18n/messages/zh-CN";

describe("resolveLocale", () => {
  it.each([
    ["zh", "zh-CN"],
    ["zh-CN", "zh-CN"],
    ["zh_CN", "zh-CN"],
    ["zh-Hans", "zh-CN"],
    ["zh-TW", "zh-CN"],
    ["zh-Hant-HK", "zh-CN"],
    ["ZH-cn", "zh-CN"],
    ["  zh-CN  ", "zh-CN"],
    ["en", "en"],
    ["en-US", "en"],
    ["en-GB", "en"],
    ["EN_us", "en"],
  ])("%s → %s", (raw, expected) => {
    expect(resolveLocale(raw)).toBe(expected);
  });

  it("未知语言与空值回退到默认语言", () => {
    expect(resolveLocale("fr")).toBe(DEFAULT_LOCALE);
    expect(resolveLocale("ja-JP")).toBe(DEFAULT_LOCALE);
    expect(resolveLocale(null)).toBe(DEFAULT_LOCALE);
    expect(resolveLocale(undefined)).toBe(DEFAULT_LOCALE);
    expect(resolveLocale("")).toBe(DEFAULT_LOCALE);
  });
});

describe("默认语言", () => {
  it("默认语言是英语：认不出商家语言时展示英文界面", () => {
    expect(DEFAULT_LOCALE).toBe("en");
    expect(resolveLocale("fr-CA")).toBe("en");
    expect(resolveLocaleFromAcceptLanguage("de-DE,de;q=0.9")).toBe("en");
  });

  it("请求完全没有语言线索时服务端也落到英文", () => {
    expect(
      getLocaleFromRequest(new Request("https://example.com/app")),
    ).toBe("en");
  });

  it("中英字典 key 集必须完全一致（英语是默认语言，缺项会直接露出 key）", () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(zhCN).sort());
  });
});

describe("resolveLocaleFromAcceptLanguage", () => {
  it("按 q 值降序选取第一个受支持语言", () => {
    expect(resolveLocaleFromAcceptLanguage("en-US,en;q=0.9,zh-CN;q=0.8")).toBe(
      "en",
    );
  });

  it("中文权重更高时仍归到 zh-CN", () => {
    expect(resolveLocaleFromAcceptLanguage("en;q=0.5,zh-TW;q=0.9")).toBe(
      "zh-CN",
    );
  });

  it("无受支持语言或空头时回退默认", () => {
    expect(resolveLocaleFromAcceptLanguage("fr-FR,fr;q=0.9")).toBe(
      DEFAULT_LOCALE,
    );
    expect(resolveLocaleFromAcceptLanguage(null)).toBe(DEFAULT_LOCALE);
  });
});

describe("字典登记完整性", () => {
  it("SUPPORTED_LOCALES 里每种语言都必须登记字典", () => {
    const missing = SUPPORTED_LOCALES.filter(
      (locale) => !hasDictionary(locale),
    );
    expect(missing).toEqual([]);
  });

  it("每种语言都必须覆盖源字典中的全部 key", () => {
    const missing = SUPPORTED_LOCALES.flatMap((locale) =>
      missingMessageKeys(locale).map((key) => `${locale}:${key}`),
    );
    expect(missing).toEqual([]);
  });

  it("默认语言自身不能缺 key（否则回退链断在 key 本身上）", () => {
    expect(missingMessageKeys(DEFAULT_LOCALE)).toEqual([]);
  });
});

describe("translate", () => {
  it("命中中文词典", () => {
    expect(translate("zh-CN", "nav.dashboard")).toBe("仪表盘");
  });

  it("命中英文词典", () => {
    expect(translate("en", "nav.dashboard")).toBe("Dashboard");
  });

  it("支持 {var} 插值", () => {
    expect(
      translate("zh-CN", "pie.sliceTitle", {
        label: "待生成",
        count: 3,
        percent: 30,
      }),
    ).toBe("待生成：3 张（30%）");
    expect(
      translate("en", "pie.sliceTitle", {
        label: "Pending",
        count: 3,
        percent: 30,
      }),
    ).toBe("Pending: 3 images (30%)");
  });

  it("未传的占位符原样保留，便于排查漏传", () => {
    expect(translate("zh-CN", "pie.sliceTitle", { label: "待生成" })).toBe(
      "待生成：{count} 张（{percent}%）",
    );
  });

  it("createTranslator 绑定语言", () => {
    const t = createTranslator("zh-CN");
    expect(t("common.retry")).toBe("重试");

    const tEnglish = createTranslator("en");
    expect(tEnglish("common.retry")).toBe("Retry");
  });
});

describe("getLocaleFromRequest", () => {
  const makeRequest = (url: string, headers: Record<string, string> = {}) =>
    new Request(url, { headers });

  it("URL 的 locale 参数优先", () => {
    expect(
      getLocaleFromRequest(
        makeRequest(`https://example.com/app?locale=en-US`, {
          Cookie: `${LOCALE_COOKIE}=zh-CN`,
          "Accept-Language": "zh-CN",
        }),
      ),
    ).toBe("en");
  });

  it("没有 locale 参数时读 cookie", () => {
    expect(
      getLocaleFromRequest(
        makeRequest("https://example.com/app", {
          Cookie: `foo=bar; ${LOCALE_COOKIE}=en`,
          "Accept-Language": "zh-CN",
        }),
      ),
    ).toBe("en");
  });

  it("都没有时读 Accept-Language", () => {
    expect(
      getLocaleFromRequest(
        makeRequest("https://example.com/app", {
          "Accept-Language": "en-US,en;q=0.9",
        }),
      ),
    ).toBe("en");
  });

  it("全都没有时回退默认语言", () => {
    expect(getLocaleFromRequest(makeRequest("https://example.com/app"))).toBe(
      DEFAULT_LOCALE,
    );
  });
});
