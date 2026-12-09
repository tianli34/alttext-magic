/**
 * File: app/lib/job-scoped-snapshot.ts
 * Purpose: 把「某一条扫描任务的进度快照」和它所属的任务 id 绑在一起，
 *          读取时按当前任务 id 校验归属，跨任务的快照一律当作「没有数据」。
 *
 * 由来（2026-12-09）：
 *   仪表盘环形图在扫描中只认本轮的实时计数（scannedImages / missingAltImages），
 *   没有计数就展示刻度环占位。但 useSSE 的 progress 与 useScanStatus 的 data 都是
 *   组件级 state：切换 scanJobId 后，旧任务的终态快照会一直存活到「重置 effect 跑完」
 *   或「新请求返回」为止（实测约 800ms，取决于 /api/scan/status 的往返）。
 *   这段时间里 effectiveProgress 拿到的仍是上一条任务的 phase=done + 扫描数，
 *   于是环形图把上一次的分布当成这一轮的实时进度画出来（刻度环中间跳出上次结果）。
 *
 *   根本问题不是「数据没刷新」，而是「快照没有归属」——只要数据自己记着属于哪条任务，
 *   读取侧就能同步判定，不依赖 effect 的执行时序，也不必给状态加清空逻辑。
 */

/** 带任务归属的快照：jobId 表示该 value 来自哪一条扫描任务 */
export interface JobScopedSnapshot<T> {
  jobId: string;
  value: T;
}

/** 打包快照：在数据产生的时刻就记下它属于哪条任务 */
export function tagSnapshot<T>(jobId: string, value: T): JobScopedSnapshot<T> {
  return { jobId, value };
}

/**
 * 取属于当前任务的快照；不属于（或没有当前任务）时返回 null。
 *
 * 这是纯同步判断，在 render 阶段就生效——不依赖任何 effect 的时序，
 * 因此「切任务的同一帧」就不会再读到旧任务的数据。
 */
export function snapshotForJob<T>(
  snapshot: JobScopedSnapshot<T> | null,
  jobId: string | null,
): T | null {
  if (!snapshot || !jobId) {
    return null;
  }

  return snapshot.jobId === jobId ? snapshot.value : null;
}
