/**
 * File: server/modules/storage/watermark.policy.ts
 * Purpose: 存储水位的纯判定逻辑（无 IO、无 env），便于单测直接覆盖阈值边界。
 *
 * 阈值语义（434MB 卷）：
 *   - 85% ≈ 库+WAL 370MB → 打 error（留给清理任务的缓冲）
 *   - 95% ≈ 412MB        → 熔断新增大批量扫描（保住已有数据，避免再次写满）
 */

/** 水位等级 */
export type StorageWatermarkLevel = "ok" | "warn" | "block";

/** 默认告警阈值（百分比） */
export const DEFAULT_WATERMARK_WARN_PCT = 85;

/** 默认熔断阈值（百分比） */
export const DEFAULT_WATERMARK_BLOCK_PCT = 95;

/**
 * 依百分比判定水位等级。达到阈值即升级（>= 而非 >）。
 *
 * @param percent      当前占用百分比
 * @param warnPercent  告警阈值
 * @param blockPercent 熔断阈值
 * @returns 等级
 */
export function resolveWatermarkLevel(
  percent: number,
  warnPercent: number = DEFAULT_WATERMARK_WARN_PCT,
  blockPercent: number = DEFAULT_WATERMARK_BLOCK_PCT,
): StorageWatermarkLevel {
  if (percent >= blockPercent) return "block";
  if (percent >= warnPercent) return "warn";
  return "ok";
}
