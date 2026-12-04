/**
 * File: tests/unit/webhook/debounce-topic.test.ts
 * Purpose: 锁定增量扫描 topic 归一化行为。
 *
 * 回归背景：生产上 Shopify 返回的 topic 为 PRODUCTS_UPDATE（大写下划线），
 * 而历史实现以小写斜杠常量直接 Set.has 比较，导致增量扫描从未触发。
 * 本测试同时覆盖两种形态，防止再次回归。
 */
import { describe, expect, it } from "vitest";
import {
  isDebounceTopic,
  resolveDebounceTarget,
  toCanonicalTopic,
} from "../../../server/modules/scan/continuous/debounce-topic";

describe("toCanonicalTopic", () => {
  it("把小写斜杠形态归一化为大写下划线", () => {
    expect(toCanonicalTopic("products/update")).toBe("PRODUCTS_UPDATE");
    expect(toCanonicalTopic("collections/update")).toBe("COLLECTIONS_UPDATE");
  });

  it("已是归一化形态时保持不变", () => {
    expect(toCanonicalTopic("PRODUCTS_CREATE")).toBe("PRODUCTS_CREATE");
  });
});

describe("isDebounceTopic", () => {
  it("Shopify 实际返回的大写形态应判定为增量扫描 topic", () => {
    expect(isDebounceTopic("PRODUCTS_UPDATE")).toBe(true);
    expect(isDebounceTopic("PRODUCTS_CREATE")).toBe(true);
    expect(isDebounceTopic("COLLECTIONS_UPDATE")).toBe(true);
  });

  it("小写斜杠形态（历史常量写法）同样判定为 true", () => {
    expect(isDebounceTopic("products/update")).toBe(true);
    expect(isDebounceTopic("products/create")).toBe(true);
    expect(isDebounceTopic("collections/update")).toBe(true);
  });

  it("未纳入增量扫描的 topic 判定为 false", () => {
    expect(isDebounceTopic("COLLECTIONS_CREATE")).toBe(false);
    expect(isDebounceTopic("PRODUCTS_DELETE")).toBe(false);
    expect(isDebounceTopic("BULK_OPERATIONS_FINISH")).toBe(false);
    expect(isDebounceTopic("")).toBe(false);
  });
});

describe("resolveDebounceTarget", () => {
  it("产品类 topic 解析为 PRODUCT", () => {
    expect(resolveDebounceTarget("PRODUCTS_UPDATE")).toBe("PRODUCT");
    expect(resolveDebounceTarget("products/create")).toBe("PRODUCT");
  });

  it("集合更新解析为 COLLECTION", () => {
    expect(resolveDebounceTarget("collections/update")).toBe("COLLECTION");
  });

  it("未覆盖的 topic 返回 null", () => {
    expect(resolveDebounceTarget("COLLECTIONS_CREATE")).toBeNull();
    expect(resolveDebounceTarget("PRODUCTS_DELETE")).toBeNull();
  });
});
