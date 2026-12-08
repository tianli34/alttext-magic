/**
 * File: tests/unit/scan/files-parser.test.ts
 * Purpose: Files 行处理器的容错边界测试。
 *
 * 背景（线上现象）：
 *   FILES 资源扫描 0%、提示「图片获取失败」，
 *   attempt.lastParseError = [PARSE_FATAL] File line 136.image must not be null for Files。
 * 根因：Bulk 结果中存在 image 为 null 的 MediaImage 行，原实现直接抛错，
 *   单行异常使整条流以不可重试的 PARSE_FATAL 收敛。
 * 期望：image 缺失的行跳过（返回 undefined），其余结构性错误仍然致命。
 */
import { describe, expect, it } from "vitest";
import { createFilesRowHandler } from "../../../server/modules/scan/catalog/parsers/files.parser";

const handler = createFilesRowHandler();

function ctx(lineNo: number) {
  return { lineNo, raw: "" };
}

const VALID_GID = "gid://shopify/MediaImage/28931872620678";

describe("createFilesRowHandler", () => {
  it("正常行解析为 staging 行", () => {
    const result = handler(
      {
        id: VALID_GID,
        image: {
          url: "https://cdn.shopify.com/s/files/1/x/cover.jpg",
          altText: "封面图",
        },
      },
      ctx(1),
    );

    expect(result).toEqual({
      mediaImageId: VALID_GID,
      alt: "封面图",
      url: "https://cdn.shopify.com/s/files/1/x/cover.jpg",
    });
  });

  it("altText 为 null 时保留 null", () => {
    const result = handler(
      {
        id: VALID_GID,
        image: { url: "https://cdn.shopify.com/s/files/1/x/cover.jpg" },
      },
      ctx(2),
    );

    expect(result).toEqual({
      mediaImageId: VALID_GID,
      alt: null,
      url: "https://cdn.shopify.com/s/files/1/x/cover.jpg",
    });
  });

  it("image 为 null 的行被跳过，不抛错", () => {
    const result = handler({ id: VALID_GID, image: null }, ctx(136));

    expect(result).toBeUndefined();
  });

  it("image 字段整体缺失的行被跳过", () => {
    const result = handler({ id: VALID_GID }, ctx(137));

    expect(result).toBeUndefined();
  });

  it("id 非法仍然致命（结构性错误）", () => {
    expect(() =>
      handler({ id: "not-a-gid", image: { url: "https://x/y.jpg" } }, ctx(3)),
    ).toThrow(/must be a valid Shopify GID/);
  });

  it("image 存在但 url 为空仍然致命（结构性错误）", () => {
    expect(() =>
      handler({ id: VALID_GID, image: { url: "" } }, ctx(4)),
    ).toThrow(/image\.url must be a non-empty string/);
  });
});
