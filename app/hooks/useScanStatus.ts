/**
 * File: app/hooks/useScanStatus.ts
 * Purpose: 扫描状态查询 Hook。
 *          通过 GET /api/scan/status?scanJobId=... 获取完整状态。
 *          用于页面刷新后恢复状态。
 */
import { useState, useEffect, useCallback } from "react";
import {
  extractResponseError,
  parseJsonResponse,
} from "../lib/http-error";
import {
  snapshotForJob,
  tagSnapshot,
  type JobScopedSnapshot,
} from "../lib/job-scoped-snapshot";

/** 扫描任务状态（对应 ScanStatusTask） */
export interface ScanTaskStatus {
  id: string;
  resourceType: string;
  status: string;
  currentAttemptNo: number;
  maxParseAttempts: number;
  startedAt: string;
  finishedAt: string | null;
  error: string | null;
  latestAttempt: {
    id: string;
    attemptNo: number;
    status: string;
    bulkOperationId: string | null;
    parsedRows: number;
    lastParseError: string | null;
    startedAt: string;
    finishedAt: string | null;
  } | null;
}

/** 扫描 Job 状态 */
export interface ScanJobStatus {
  scanJobId: string;
  status: string;
  publishStatus: string;
  scopeFlags: Record<string, boolean>;
  successfulResourceTypes: string[];
  failedResourceTypes: string[];
  startedAt: string;
  finishedAt: string | null;
  publishedAt: string | null;
  error: string | null;
}

/** GET /api/scan/status 完整响应 */
export interface ScanStatusData {
  scanJob: ScanJobStatus;
  tasks: ScanTaskStatus[];
  progress: {
    totalImages: number;
    processedImages: number;
    failedImages: number;
    /** 发现阶段已发现对象数（Bulk objectCount 聚合，用于不确定进度计数） */
    discoveredObjects: number;
    /** 解析阶段已扫到的去重后图片目标数（扫描期环形图分母） */
    scannedImages: number;
    /** 解析阶段已扫到且有 Alt 的目标数（未标记装饰性） */
    hasAltImages: number;
    /** 解析阶段已扫到且被标记为装饰性的目标数 */
    decorativeImages: number;
    /** 解析阶段已扫到且缺 Alt 的目标数（已排除装饰性，扫描期环形图分子） */
    missingAltImages: number;
    /** 按资源类型拆分的图片处理进度（用于每类独立进度条） */
    resourceTotals: Record<string, { resourceType: string; totalImages: number; processedImages: number; failedImages: number }>;
    etaSeconds: number | null;
    status: string;
    phase: string;
    message: string;
  } | null;
  lastPublishedAt: string | null;
}

interface UseScanStatusReturn {
  /** 扫描状态数据 */
  data: ScanStatusData | null;
  /** 是否加载中 */
  loading: boolean;
  /** 错误信息 */
  error: string | null;
  /** 手动刷新 */
  refresh: () => void;
}

/**
 * 扫描状态查询 Hook。
 *
 * @param scanJobId 扫描任务 ID，null 时不请求
 */
export function useScanStatus(scanJobId: string | null): UseScanStatusReturn {
  /**
   * 状态快照带上它所属的 scanJobId（取自响应体里的 scanJob.scanJobId）。
   *
   * 只按「请求的是谁」存数据是不够的：切换任务后，新请求返回前 state 里还是上一次
   * 任务的状态（phase=done + 扫描数），直接当兜底会让调用方把上次结果当本轮进度。
   * 记下归属后由 snapshotForJob 在 render 阶段同步判定，不必等 effect 清空。
   */
  const [snapshot, setSnapshot] = useState<JobScopedSnapshot<ScanStatusData> | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);

  const refresh = useCallback(() => {
    setRefreshKey((prev) => prev + 1);
  }, []);

  useEffect(() => {
    if (!scanJobId) {
      setSnapshot(null);
      return;
    }

    let cancelled = false;

    async function fetchStatus() {
      setLoading(true);
      setError(null);

      try {
        const response = await fetch(
          `/api/scan/status?scanJobId=${encodeURIComponent(scanJobId!)}`,
        );

        if (!response.ok) {
          if (!cancelled) {
            setError(await extractResponseError(response));
          }
          return;
        }

        const result = await parseJsonResponse<ScanStatusData>(response);
        if (!cancelled) {
          // 归属以响应体自报的 scanJobId 为准：万一服务端回的是别的任务（如兜底到
          // 最近一次任务），也不会被当成本次请求的结果使用
          setSnapshot(tagSnapshot(result.scanJob.scanJobId, result));
        }
      } catch {
        if (!cancelled) {
          setError("网络错误，请稍后重试");
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    }

    fetchStatus();

    return () => {
      cancelled = true;
    };
  }, [scanJobId, refreshKey]);

  return {
    data: snapshotForJob(snapshot, scanJobId),
    loading,
    error,
    refresh,
  };
}
