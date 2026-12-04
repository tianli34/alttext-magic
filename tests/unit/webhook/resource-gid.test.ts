/**
 * File: tests/unit/webhook/resource-gid.test.ts
 * Purpose: 校验 webhook payload → 资源 GID 的提取规则。
 *          核心回归点：Shopify REST webhook 的数字主键（number）必须被补全为 GID，
 *          否则事件会被判定为 no_resource_id 并停在 PENDING（Dashboard 永久「同步中」）。
 */
import { describe, expect, it } from "vitest";
import { extractResourceGid } from "../../../server/modules/webhook/resource-gid";

describe("extractResourceGid", () => {
  it("数字主键 + admin_graphql_api_id 时优先返回 GID", () => {
    const payload = {
      id: 15536632889478,
      admin_graphql_api_id: "gid://shopify/Product/15536632889478",
    };

    expect(extractResourceGid(payload, "Product")).toBe(
      "gid://shopify/Product/15536632889478",
    );
  });

  it("仅数字主键时按资源类型补全 GID 前缀", () => {
    expect(extractResourceGid({ id: 15536632889478 }, "Product")).toBe(
      "gid://shopify/Product/15536632889478",
    );
    expect(extractResourceGid({ id: 987654321 }, "Collection")).toBe(
      "gid://shopify/Collection/987654321",
    );
  });

  it("字符串 GID 原样返回", () => {
    expect(
      extractResourceGid({ id: "gid://shopify/Product/42" }, "Product"),
    ).toBe("gid://shopify/Product/42");
  });

  it("字符串形态的数字主键同样补全前缀", () => {
    expect(extractResourceGid({ id: "42" }, "Product")).toBe(
      "gid://shopify/Product/42",
    );
  });

  it("admin_graphql_api_id 类型不匹配时回落到 id", () => {
    const payload = {
      id: 7,
      admin_graphql_api_id: "gid://shopify/Collection/7",
    };

    expect(extractResourceGid(payload, "Product")).toBe(
      "gid://shopify/Product/7",
    );
  });

  it("无法解析的主键返回 null", () => {
    expect(extractResourceGid({ id: null }, "Product")).toBeNull();
    expect(extractResourceGid({ id: "abc" }, "Product")).toBeNull();
    expect(extractResourceGid({ id: 0 }, "Product")).toBeNull();
    expect(extractResourceGid({ id: -3 }, "Product")).toBeNull();
    expect(extractResourceGid({ id: 1.5 }, "Product")).toBeNull();
    expect(extractResourceGid({ id: { nested: 1 } }, "Product")).toBeNull();
    expect(extractResourceGid({}, "Product")).toBeNull();
  });

  it("payload 非对象时返回 null", () => {
    expect(extractResourceGid(null, "Product")).toBeNull();
    expect(extractResourceGid(undefined, "Product")).toBeNull();
    expect(extractResourceGid("gid://shopify/Product/1", "Product")).toBeNull();
    expect(extractResourceGid([{ id: 1 }], "Product")).toBeNull();
  });
});
