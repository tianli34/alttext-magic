/**
 * File: server/utils/heap-sample.ts
 * Purpose: 采集当前进程的堆/内存占用快照，供关键阶段边界打印诊断日志。
 *
 * 由来（2026-12-09 生产 OOM 定位）：
 * 容器内存超限是 cgroup OOM(SIGKILL) 或 V8 `FATAL ERROR: Reached heap limit`，
 * 两者都不会留下业务异常日志，事后只能靠「崩溃前最后一条业务日志」反推峰值阶段。
 * 因此采样必须在阶段边界**当场**打印，不能汇总到收尾日志里——收尾日志永远等不到。
 *
 * `heapLimitMb` 取自 `v8.getHeapStatistics().heap_size_limit`，与启动参数
 * `--max-old-space-size` 同源：把它一起打出来，才能在日志里直接证明
 * 「本次采样时堆上限确实是 112MB」而不是改了一段死代码。
 */
import { getHeapStatistics } from "node:v8";

const BYTES_PER_MB = 1024 * 1024;

export interface HeapSample {
  /** V8 已用堆(MB)，1 位小数——几 MB 的增量也要能看出来 */
  heapUsedMb: number;
  /** V8 已向系统申请的堆总量(MB) */
  heapTotalMb: number;
  /** 进程常驻内存(MB)，含堆外：Buffer / ArrayBuffer / 代码段 */
  rssMb: number;
  /** 堆外内存(MB)，数据库驱动的大 Buffer 会体现在这里 */
  externalMb: number;
  /** 生效的 V8 堆上限(MB)，等于 --max-old-space-size 的取值 */
  heapLimitMb: number;
}

function toMb(bytes: number): number {
  return Math.round((bytes / BYTES_PER_MB) * 10) / 10;
}

/**
 * 是否开启堆采样诊断日志。
 *
 * 默认**关闭**：探针是定位工具，不是常驻监控。开启状态下一轮扫描要打 20~60 行
 * JSON 日志（chunk 200 后单资源 5 点/块 × 73 块量级），且 `process.memoryUsage()`
 * 在每次采样时都会触发一次全量内存遍历 —— 让诊断本身成为固定开销没有意义。
 *
 * 用法：定位内存问题时 `HEAP_PROBE=1` 启动（Railway 侧改变量后重启生效），
 * 采完即可删掉。关闭时各调用点连 `sampleHeap()` 都不调用。
 */
export function isHeapProbeEnabled(): boolean {
  const raw = process.env.HEAP_PROBE?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

/** 采集一次内存快照（同步、微秒级，可安全放在业务主链路） */
export function sampleHeap(): HeapSample {
  const usage = process.memoryUsage();
  return {
    heapUsedMb: toMb(usage.heapUsed),
    heapTotalMb: toMb(usage.heapTotal),
    rssMb: toMb(usage.rss),
    externalMb: toMb(usage.external),
    heapLimitMb: toMb(getHeapStatistics().heap_size_limit),
  };
}
