/**
 * File: app/lib/billing-labels.ts
 * Purpose: 把计费接口下发的**枚举码**映射为 i18n 字典 key。
 *
 * 为什么在前端翻译而不是直接用服务端下发的 label：
 * 服务端 `sourceLabel` / `bucketLabel` / `statusLabel` 是中文硬编码，
 * 加第二种语言后它们无法随语言切换。前端拿 `bucketType`、`cycleKey`、`status`
 * 这些稳定枚举自行取字典，服务端 label 只在映射不到时兜底（历史遗留数据）。
 *
 * 来源规则与 `server/modules/billing/credit/credit-ledger.server.ts` 的
 * `resolveBucketSourceLabel()` 保持一致，改动时要同步。
 */
import type { MessageKey } from "../i18n/messages/zh-CN";
import type {
  CreditBucketTypeKey,
  GenerationBatchStatusKey,
} from "../components/billing/types";

/** 额度桶类型 → 字典 key；未知类型返回 null 由调用方回退服务端 label */
const BUCKET_LABEL_KEYS: Readonly<Record<CreditBucketTypeKey, MessageKey>> = {
  FREE_MONTHLY_INCLUDED: "billing.bucket.FREE_MONTHLY_INCLUDED",
  MONTHLY_INCLUDED: "billing.bucket.MONTHLY_INCLUDED",
  ANNUAL_INCLUDED: "billing.bucket.ANNUAL_INCLUDED",
  WELCOME: "billing.bucket.WELCOME",
  OVERAGE_PACK: "billing.bucket.OVERAGE_PACK",
};

/** 批次状态 → 字典 key；批次记录缺失（null）时用「已结算」 */
const BATCH_STATUS_LABEL_KEYS: Readonly<Record<GenerationBatchStatusKey, MessageKey>> = {
  IN_PROGRESS: "billing.batchStatus.IN_PROGRESS",
  COMPLETED: "billing.batchStatus.COMPLETED",
  FAILED: "billing.batchStatus.FAILED",
};

/** 查找表里是否有该桶类型 */
function isKnownBucketType(value: string): value is CreditBucketTypeKey {
  return Object.prototype.hasOwnProperty.call(BUCKET_LABEL_KEYS, value);
}

/** 查找表里是否有该批次状态 */
function isKnownBatchStatus(value: string): value is GenerationBatchStatusKey {
  return Object.prototype.hasOwnProperty.call(BATCH_STATUS_LABEL_KEYS, value);
}

/**
 * 额度桶类型 → 展示文案。
 *
 * @param bucketType 桶类型枚举
 * @param fallback 服务端下发的中文 label，仅在类型未知时使用
 * @param t 翻译函数
 */
export function bucketLabel(
  bucketType: string,
  fallback: string,
  t: (key: MessageKey) => string,
): string {
  return isKnownBucketType(bucketType) ? t(BUCKET_LABEL_KEYS[bucketType]) : fallback;
}

/**
 * 额度来源 → 展示文案。
 *
 * 规则（与服务端一致）：欢迎额度按 cycleKey 区分安装 / 首次付费 / 其它赠送；
 * 超额包是已下线的历史类型；免费月配额属于每月自动发放；其余套餐配额属于订阅。
 *
 * @param bucketType 桶类型
 * @param cycleKey 桶周期标识
 * @param fallback 服务端下发的中文 label，仅在类型未知时使用
 * @param t 翻译函数
 */
export function sourceLabel(
  bucketType: string,
  cycleKey: string | null,
  fallback: string,
  t: (key: MessageKey) => string,
): string {
  if (!isKnownBucketType(bucketType)) return fallback;

  if (bucketType === "WELCOME") {
    if (cycleKey === "WELCOME:INSTALL") return t("billing.source.installGift");
    if (cycleKey === "WELCOME:FIRST_PAID") return t("billing.source.firstPaidGift");
    return t("billing.source.welcomeGift");
  }
  if (bucketType === "OVERAGE_PACK") return t("billing.source.overagePurchase");
  if (bucketType === "FREE_MONTHLY_INCLUDED") return t("billing.source.monthlyAuto");
  return t("billing.source.subscription");
}

/**
 * 批次状态 → 展示文案；null（批次记录不可见）显示「已结算」。
 *
 * @param status 批次状态
 * @param fallback 服务端下发的中文 label，仅在状态未知时使用
 * @param t 翻译函数
 */
export function batchStatusLabel(
  status: GenerationBatchStatusKey | null,
  fallback: string,
  t: (key: MessageKey) => string,
): string {
  if (status === null) return t("billing.batchStatus.unknown");
  return isKnownBatchStatus(status)
    ? t(BATCH_STATUS_LABEL_KEYS[status])
    : fallback;
}
