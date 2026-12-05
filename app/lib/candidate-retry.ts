/**
 * File: app/lib/candidate-retry.ts
 * Purpose: 候选列表「重试」分流规则（纯函数，无 React / Prisma 依赖，便于单元测试）。
 *
 * 背景：Pending 筛选的口径是「线上 Alt 为空且未标记装饰性」，因此列表里同时混有
 * 三类未处理行——等待生成的、生成完成但没写回的（GENERATED）、写回失败的。
 * 后两类不该重新生成（会重复消耗额度并覆盖已有草稿），应直接重试写回。
 *
 * 两类状态取值与 Prisma 的 AltCandidateStatus 对齐（此处用字符串，
 * 避免客户端 bundle 依赖 Prisma 生成的枚举）：
 * - 需生成：PENDING / INITIAL / GENERATION_FAILED_RETRYABLE
 * - 可重试写回：GENERATED / WRITEBACK_FAILED_RETRYABLE（且必须持有有效草稿）
 */

/** 需要（重新）生成的状态：会消耗额度 */
const GENERATABLE_STATUSES: ReadonlySet<string> = new Set([
  "PENDING",
  "INITIAL",
  "GENERATION_FAILED_RETRYABLE",
]);

/**
 * 可直接重试写回的状态：已有生成草稿，只差写回 Shopify。
 * - GENERATED：生成完成后自动写回未落地（批次中断等）时的停留态
 * - WRITEBACK_FAILED_RETRYABLE：写回失败但可自愈
 */
const WRITEBACK_RETRY_STATUSES: ReadonlySet<string> = new Set([
  "GENERATED",
  "WRITEBACK_FAILED_RETRYABLE",
]);

/** 重试类型：generate = 重新生成（耗额度），writeback = 直接写回已有草稿（不耗额度） */
export type CandidateRetryKind = "generate" | "writeback";

/** 分流所需的最小字段集 */
export interface RetryCandidateInput {
  altCandidateId: string;
  status: string;
  /** 当前有效草稿文本（null 表示草稿不存在或已过期） */
  draftAlt: string | null;
}

/** 该状态是否属于「写回重试」类（用于区分「草稿过期不可选」与「本来就不支持」） */
export function isWritebackRetryStatus(status: string): boolean {
  return WRITEBACK_RETRY_STATUSES.has(status);
}

/**
 * 判定一条候选能执行哪种重试；null 表示不可操作。
 *
 * 草稿缺失（超过 30 天 TTL）的 GENERATED / WRITEBACK_FAILED_RETRYABLE 返回 null：
 * writeback.start 会以 NO_DRAFT 拒绝，选中提交只会换来一次必然失败的请求。
 * 这类行需重新扫描（扫描收敛会把线上 Alt 为空的候选拉回 INITIAL）后再生成。
 *
 * WRITEBACK_FAILED_PERMANENT 同样返回 null：认证失效等不可自愈失败需先修复授权
 * 并重新扫描，不属于「点一下就重试」的范围。
 */
export function getCandidateRetryKind(
  item: Pick<RetryCandidateInput, "status" | "draftAlt">,
): CandidateRetryKind | null {
  if (GENERATABLE_STATUSES.has(item.status)) return "generate";

  if (WRITEBACK_RETRY_STATUSES.has(item.status)) {
    return item.draftAlt ? "writeback" : null;
  }

  return null;
}

/** 选中项按重试类型分流的结果 */
export interface RetrySelectionSplit {
  /** 需要生成的候选 ID（耗额度） */
  generateIds: string[];
  /** 需要重试写回的候选 ID（不耗额度） */
  writebackIds: string[];
}

/**
 * 把选中项分流为「要生成」与「要写回」两组。
 *
 * 按 altCandidateId 去重：同一候选可能因跨分组（如同时属于 FILES 与 PRODUCT_MEDIA）
 * 在列表里出现多行，选中后不应提交两次。
 * 若同一候选同时被判成两类（理论上不会，跨分组行的状态一致），写回优先——
 * 已有草稿时重新生成只会覆盖它并多花额度。
 */
export function splitRetrySelection(
  items: readonly RetryCandidateInput[],
  selectedIds: ReadonlySet<string>,
): RetrySelectionSplit {
  const generate = new Set<string>();
  const writeback = new Set<string>();

  for (const item of items) {
    if (!selectedIds.has(item.altCandidateId)) continue;

    const kind = getCandidateRetryKind(item);
    if (kind === "generate") generate.add(item.altCandidateId);
    else if (kind === "writeback") writeback.add(item.altCandidateId);
  }

  for (const id of writeback) generate.delete(id);

  return { generateIds: Array.from(generate), writebackIds: Array.from(writeback) };
}
