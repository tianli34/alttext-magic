/**
 * File: server/modules/dashboard/dashboard.types.ts
 * Purpose: GET /api/dashboard 返回体与内部统计类型。
 */
import type { CandidateGroupType } from "@prisma/client";
import type { IncrementalScanFeedback } from "../../../shared/incremental-scan.types";

export type {
  IncrementalActivityOutcome,
  IncrementalResourceType,
  IncrementalScanActivity,
  IncrementalScanFeedback,
  IncrementalScanPhase,
} from "../../../shared/incremental-scan.types";

export interface DashboardGroupStats {
  groupType: CandidateGroupType;
  total: number;
  hasAlt: number;
  altGap: number;
  decorative: number;
  /** 待生成：alt 为空、未标记装饰性，且 candidate 状态可重新生成 */
  pending: number;
  generating: number;
  generated: number;
  /**
   * 未处理：alt 为空且未标记装饰性，不区分 candidate 状态。
   * 候选页 Pending tab 用这个口径，保证 All = Has Alt + Decorative + Pending，
   * 不会把 GENERATED / 写回失败 / WRITTEN / NOT_FOUND 等行漏在三个 tab 之外。
   */
  unprocessed: number;
}

export interface DashboardData {
  groups: DashboardGroupStats[];
  lastPublishedAt: string | null;
  isScanning: boolean;
  /** 当前运行中的扫描任务 ID（用于导航到进度页） */
  activeScanJobId: string | null;
  /** 用户当前配置的扫描范围 */
  scanScopeFlags: Record<string, boolean>;
}

/** GET /api/dashboard 的完整响应体 */
export interface DashboardResponse extends DashboardData {
  incremental: IncrementalScanFeedback;
}
