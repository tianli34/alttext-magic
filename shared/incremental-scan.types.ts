/**
 * File: shared/incremental-scan.types.ts
 * Purpose: 增量扫描状态反馈的跨层类型（服务端聚合与前端反馈卡共用）。
 *          Dashboard 接口返回体中的 incremental 字段结构。
 */

/** 增量扫描反馈卡的整体状态 */
export type IncrementalScanPhase =
  /** 最近有同步成果，且无进行中/失败 */
  | "SYNCED"
  /** 有排队中或处理中的事件 */
  | "SYNCING"
  /** 有失败事件（已自动重试） */
  | "PARTIAL_FAILED"
  /** 已启用但 24 小时内没有任何增量活动 */
  | "IDLE";

/** 单条增量活动的成果类型 */
export type IncrementalActivityOutcome =
  | "ADDED"
  | "SYNCED"
  | "NO_CHANGE"
  | "FAILED"
  | "PROCESSING";

/** 增量活动对应的资源类型 */
export type IncrementalResourceType = "PRODUCT" | "COLLECTION";

/** 最近一条增量活动（用于展开明细） */
export interface IncrementalScanActivity {
  id: string;
  resourceType: IncrementalResourceType;
  /** 商品/集合标题；无法解析时为 null，前端降级展示 */
  title: string | null;
  outcome: IncrementalActivityOutcome;
  /** 本次新增图片数 */
  addedImages: number;
  /** 事件接收时间（ISO 字符串） */
  occurredAt: string;
}

/** 增量扫描状态反馈数据（仅付费计划有意义） */
export interface IncrementalScanFeedback {
  /** 当前计划是否启用增量扫描；false 时前端整块不渲染 */
  enabled: boolean;
  /** 统计窗口（小时） */
  windowHours: number;
  phase: IncrementalScanPhase;
  /** 窗口内已同步的商品数（按资源去重） */
  productSyncCount: number;
  /** 窗口内已同步的集合数（按资源去重） */
  collectionSyncCount: number;
  /** 窗口内发现的新增图片数（此前该店铺未见过） */
  newImageCount: number;
  /** 窗口内因图片无变化而跳过的事件数 */
  noChangeCount: number;
  /** 窗口内处理失败的事件数 */
  failedCount: number;
  /** 排队中 + 处理中的事件数 */
  syncingCount: number;
  /** 最近一次成功同步时间（ISO 字符串） */
  lastProcessedAt: string | null;
  /** 最近 5 条活动，按接收时间倒序 */
  recent: IncrementalScanActivity[];
}
