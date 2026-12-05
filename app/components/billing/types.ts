/**
 * File: app/components/billing/types.ts
 * Purpose: Billing 页面前端共享类型定义，与 api.billing.summary 的 BillingSummaryResponse 对齐。
 */

/** 计划标识 */
export type PlanKey = 'FREE' | 'STARTER' | 'GROWTH' | 'PRO' | 'MAX';

/** 计费周期 */
export type BillingInterval = 'MONTHLY' | 'ANNUAL';

/** 计划配置摘要 */
export interface PlanSummary {
  planKey: PlanKey;
  displayName: string;
  monthlyPriceCents: number;
  annualMonthlyPriceCents: number;
  monthlyQuota: number;
  annualTotalCredits: number;
  incrementalScanEnabled: boolean;
  /** 是否为公开可购计划：false 表示 private plan（如 MAX），不进入购买列表 */
  isPublic: boolean;
}

/** GET /api/billing/summary 响应体 */
export interface BillingSummaryResponse {
  currentPlan: PlanKey;
  billingInterval: BillingInterval;
  incrementalScanEnabled: boolean;
  includedRemaining: number;
  /** 当前生效周期 included 发放总量 */
  includedGranted: number;
  /** 全部有效额度桶（included + welcome）的发放总量，进度条分母 */
  totalGranted: number;
  includedPeriodType: string;
  welcomeRemaining: number;
  totalRemaining: number;
  plans: PlanSummary[];
  /**
   * Shopify 托管方案选择页地址，由服务端生成。
   * 前端用它渲染普通链接（`target="_top"`），点击即顶层导航；
   * 为 null 表示配置缺失，回退到接口式变更入口。
   */
  planSelectionUrl: string | null;
}

/** 额度桶类型（与后端 CreditBucketType 对齐） */
export type CreditBucketTypeKey =
  | 'FREE_MONTHLY_INCLUDED'
  | 'MONTHLY_INCLUDED'
  | 'ANNUAL_INCLUDED'
  | 'WELCOME'
  /** 历史遗留：超额包已下线，仅为与后端枚举对齐保留 */
  | 'OVERAGE_PACK';

/** 额度明细选项卡 */
export type CreditLedgerTabKey = 'grants' | 'consumptions';

/** 生成批次状态（与后端 GenerationBatchStatus 对齐） */
export type GenerationBatchStatusKey = 'IN_PROGRESS' | 'COMPLETED' | 'FAILED';

/** 获得额度明细：一笔发放 */
export interface CreditGrantView {
  id: string;
  eventAt: string;
  /** 本次发放额度（正数） */
  amount: number;
  bucketId: string;
  bucketType: CreditBucketTypeKey;
  /**
   * 桶周期标识（如 `WELCOME:INSTALL`、`STARTER:MONTHLY:2026-10`）。
   *
   * 前端凭「桶类型 + 周期」自行推出额度来源文案，因为来源规则是展示逻辑：
   * 服务端下发的 `sourceLabel` 只是中文兜底，加语言后不再作为唯一来源。
   */
  cycleKey: string | null;
  bucketLabel: string;
  /** 额度来源展示名（中文兜底；前端优先按 cycleKey 翻译） */
  sourceLabel: string;
  /** 该来源当前剩余额度（已到期或已作废时为 0） */
  remaining: number;
  expiresAt: string | null;
  expired: boolean;
  /** 是否已作废（计划切换等原因） */
  voided: boolean;
  neverExpires: boolean;
}

/** 消耗额度明细：一个任务批次 */
export interface CreditConsumptionBatchView {
  batchId: string;
  /** 消耗时间（批次创建时间） */
  eventAt: string;
  /** 任务类型展示名 */
  typeLabel: string;
  /** 批次状态，批次记录缺失时为 null */
  status: GenerationBatchStatusKey | null;
  /** 批次状态展示名 */
  statusLabel: string;
  /** 该批次消耗额度（正数） */
  consumed: number;
  total: number;
  success: number;
  failed: number;
  skipped: number;
}

/** GET /api/billing/ledger?view=grants 响应体 */
export interface BillingGrantsResponse {
  view: 'grants';
  grants: CreditGrantView[];
  nextCursor: string | null;
}

/** GET /api/billing/ledger?view=consumptions 响应体 */
export interface BillingConsumptionsResponse {
  view: 'consumptions';
  batches: CreditConsumptionBatchView[];
  nextCursor: string | null;
}

/** POST /api/billing/change-plan 响应体 */
export interface ChangePlanResponse {
  /** Shopify 托管方案选择页地址（顶层跳转） */
  redirectUrl?: string;
  error?: string;
  /** 失败分类：CONFIG_MISSING / INTERNAL */
  code?: string;
}
