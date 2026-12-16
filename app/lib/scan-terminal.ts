/**
 * File: app/lib/scan-terminal.ts
 * Purpose: 扫描任务「是否已真正终结」的纯函数判定。
 *
 * 背景（2026-12-16）：scan_job.status 在 derive 结束时就置为 SUCCESS/PARTIAL_SUCCESS，
 * 但结果要到 publish 阶段写回 candidate_group_projection 后才可读。若前端只凭
 * status 判定终态，会在 publish 期间（大店可达数十秒）提前把环形图切回已发布统计，
 * 首轮扫描读到的投影为空 ⇒ 显示「暂无统计数据」，且之后不再轮询刷新。
 * 因此 SUCCESS/PARTIAL_SUCCESS 必须同时满足 publishStatus 不再为 PENDING 才算终态。
 */

/** SUCCESS / PARTIAL_SUCCESS 且发布已收敛（PUBLISHED 或 NOT_PUBLISHED 跳过） */
function isPublishedTerminalStatus(
  status: string | null | undefined,
  publishStatus: string | null | undefined,
): boolean {
  const isSuccessStatus = status === "SUCCESS" || status === "PARTIAL_SUCCESS";
  if (!isSuccessStatus) {
    return false;
  }
  return publishStatus === "PUBLISHED" || publishStatus === "NOT_PUBLISHED";
}

/** 扫描任务是否到达终态（status + publishStatus 联合判定） */
export function isTerminalScanJobStatus(
  status: string | null | undefined,
  publishStatus: string | null | undefined,
): boolean {
  return status === "FAILED" || isPublishedTerminalStatus(status, publishStatus);
}

/** 由 scan_job 终态推导进度阶段；尚未真正终结（publish 仍 PENDING）时返回空串 */
export function resolveTerminalPhaseFromJobStatus(
  status: string | null | undefined,
  publishStatus: string | null | undefined,
): string {
  if (status === "FAILED") {
    return "failed";
  }
  if (isPublishedTerminalStatus(status, publishStatus)) {
    return "done";
  }
  return "";
}
