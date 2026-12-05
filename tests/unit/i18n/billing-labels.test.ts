/**
 * File: tests/unit/i18n/billing-labels.test.ts
 * Purpose: 计费额度文案的「枚举码 → 字典」映射测试。
 *
 * 这条链路是新增的：服务端下发的 sourceLabel / bucketLabel / statusLabel 是中文兜底，
 * 正常路径由前端按码取字典。若映射漏项会静默回退成中文，所以逐项覆盖。
 */
import { describe, expect, it } from "vitest";

import { createTranslator } from "../../../app/i18n";
import {
  batchStatusLabel,
  bucketLabel,
  sourceLabel,
} from "../../../app/lib/billing-labels";
import type {
  CreditBucketTypeKey,
  GenerationBatchStatusKey,
} from "../../../app/components/billing/types";

const t = createTranslator("zh-CN");

describe("bucketLabel", () => {
  it.each<[CreditBucketTypeKey, string]>([
    ["FREE_MONTHLY_INCLUDED", "免费月配额"],
    ["MONTHLY_INCLUDED", "套餐月度配额"],
    ["ANNUAL_INCLUDED", "套餐年度配额"],
    ["WELCOME", "欢迎额度"],
    ["OVERAGE_PACK", "超额包"],
  ])("%s → %s", (bucketType, expected) => {
    expect(bucketLabel(bucketType, "服务端兜底", t)).toBe(expected);
  });

  it("未知类型回退服务端 label", () => {
    expect(bucketLabel("SOMETHING_NEW", "服务端兜底", t)).toBe("服务端兜底");
  });
});

describe("sourceLabel", () => {
  it("欢迎额度按 cycleKey 区分安装 / 首次付费 / 其它", () => {
    expect(sourceLabel("WELCOME", "WELCOME:INSTALL", "x", t)).toBe("安装赠送");
    expect(sourceLabel("WELCOME", "WELCOME:FIRST_PAID", "x", t)).toBe("首次付费赠送");
    expect(sourceLabel("WELCOME", "WELCOME:OTHER", "x", t)).toBe("欢迎赠送");
    expect(sourceLabel("WELCOME", null, "x", t)).toBe("欢迎赠送");
  });

  it("免费月配额 = 每月自动发放，套餐配额 = 订阅套餐", () => {
    expect(sourceLabel("FREE_MONTHLY_INCLUDED", "FREE:2026-12", "x", t)).toBe(
      "每月自动发放",
    );
    expect(sourceLabel("MONTHLY_INCLUDED", "STARTER:MONTHLY:2026-12", "x", t)).toBe(
      "订阅套餐",
    );
    expect(sourceLabel("ANNUAL_INCLUDED", null, "x", t)).toBe("订阅套餐");
  });

  it("超额包（已下线，存量数据）按购买来源展示", () => {
    expect(sourceLabel("OVERAGE_PACK", null, "x", t)).toBe("超额包购买");
  });

  it("未知类型回退服务端 label", () => {
    expect(sourceLabel("SOMETHING_NEW", null, "服务端兜底", t)).toBe("服务端兜底");
  });
});

describe("batchStatusLabel", () => {
  it.each<[GenerationBatchStatusKey, string]>([
    ["IN_PROGRESS", "进行中"],
    ["COMPLETED", "已完成"],
    ["FAILED", "失败"],
  ])("%s → %s", (status, expected) => {
    expect(batchStatusLabel(status, "服务端兜底", t)).toBe(expected);
  });

  it("批次记录缺失（null）显示已结算，而不是空", () => {
    expect(batchStatusLabel(null, "服务端兜底", t)).toBe("已结算");
  });
});
