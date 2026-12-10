/**
 * File: app/hooks/useSSE.ts
 * Purpose: SSE 连接 Hook。
 *          连接 GET /api/sse?scanJobId=... 端点，
 *          实时接收进度事件并更新状态。
 */
import { useState, useEffect, useCallback, useRef } from "react";
import { useAppBridge } from "@shopify/app-bridge-react";
import {
  EventStreamContentType,
  fetchEventSource,
  type EventSourceMessage,
} from "@microsoft/fetch-event-source";

import {
  snapshotForJob,
  tagSnapshot,
  type JobScopedSnapshot,
} from "../lib/job-scoped-snapshot";

/** SSE 进度事件数据 */
export interface SSEProgressData {
  type: "progress";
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
  timestamp: string;
}

/** 终态阶段集合。unknown 仅表示 SSE 无法确认进度，不应直接视为任务终态。 */
const TERMINAL_PHASES = new Set(["done", "failed"]);
const RECONNECT_DELAY_MS = 3_000;

class SSEUnauthorizedError extends Error {
  constructor() {
    super("SSE unauthorized");
    this.name = "SSEUnauthorizedError";
  }
}

interface UseSSEReturn {
  /** 当前进度数据，连接前为 null */
  progress: SSEProgressData | null;
  /** 是否正在连接中 */
  connected: boolean;
  /** 连接错误 */
  error: string | null;
  /** 手动重连 */
  reconnect: () => void;
}

/**
 * SSE 连接 Hook。
 *
 * @param scanJobId 扫描任务 ID，null 时不连接
 * @param onTerminal 可选回调，到达终态时触发
 */
export function useSSE(
  scanJobId: string | null,
  onTerminal?: (data: SSEProgressData) => void,
): UseSSEReturn {
  const shopify = useAppBridge();
  /**
   * 进度快照带上它所属的 scanJobId。
   *
   * 不能用裸 state：切换任务后旧快照会存活到重置 effect 跑完（下一帧才清），
   * 这一帧里调用方会把上一条任务的终态（phase=done + 扫描数）当成这一轮的进度。
   * 记下归属后，读取侧（snapshotForJob）在 render 阶段就能同步判定，不用等 effect。
   */
  const [snapshot, setSnapshot] = useState<JobScopedSnapshot<SSEProgressData> | null>(null);
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retryCount, setRetryCount] = useState(0);
  const abortControllerRef = useRef<AbortController | null>(null);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onTerminalRef = useRef(onTerminal);
  // 回调身份变化时只更新 ref，不引起重连（在 effect 里写，避免 render 阶段碰 ref）
  useEffect(() => {
    onTerminalRef.current = onTerminal;
  }, [onTerminal]);

  /**
   * @param jobId 该条消息所属的连接对应的任务（在 connect 时捕获，不读最新 state）：
   *              切换任务后旧连接可能还会漏进一条消息，若打上新任务的标签就成了串轮。
   */
  const handleMessage = useCallback((jobId: string, event: EventSourceMessage) => {
    if (event.event === "close") {
      abortControllerRef.current?.abort();
      abortControllerRef.current = null;
      setConnected(false);
      return;
    }

    if (event.event !== "progress") {
      return;
    }

    try {
      const data = JSON.parse(event.data) as SSEProgressData;
      setSnapshot(tagSnapshot(jobId, data));

      // 终态时关闭连接
      if (TERMINAL_PHASES.has(data.phase)) {
        abortControllerRef.current?.abort();
        abortControllerRef.current = null;
        setConnected(false);
        onTerminalRef.current?.(data);
      }
    } catch {
      // 解析失败忽略
    }
  }, []);

  /**
   * 当前任务的消息处理器。
   *
   * 之所以在这一层再包一次：连接对象在 connect 时就把这个函数实例带走了，
   * 于是「旧连接漏进来的消息」打的是旧任务标签，snapshotForJob 会直接判定为不属于
   * 当前任务——不会出现「旧任务数据被新任务认领」的串轮。
   */
  const handleMessageForCurrentJob = useCallback(
    (event: EventSourceMessage) => {
      if (!scanJobId) {
        return;
      }
      handleMessage(scanJobId, event);
    },
    [handleMessage, scanJobId],
  );

  /**
   * 建立 / 重建 SSE 连接。
   *
   * 连接本身就是一次「订阅外部系统」，因此整段逻辑放在 effect 里：
   *   - 依赖（scanJobId / retryCount）变化时，先由上一次的 cleanup abort 旧连接，再建新连接，
   *     「切任务时旧连接一定先断」由 effect 的清理顺序保证，不靠函数内部手工 abort；
   *   - setState 全部发生在连接回调（onopen / onmessage / onerror）里，
   *     effect 主体只负责发起订阅，不做同步 setState。
   */
  useEffect(() => {
    if (!scanJobId) {
      return;
    }

    const url = `/api/sse?scanJobId=${encodeURIComponent(scanJobId)}`;
    const abortController = new AbortController();
    abortControllerRef.current = abortController;
    let disposed = false;

    const run = async () => {
      try {
        const token = await shopify.idToken();
        if (disposed) {
          return;
        }

        await fetchEventSource(url, {
          method: "GET",
          headers: {
            Authorization: `Bearer ${token}`,
          },
          signal: abortController.signal,
          openWhenHidden: true,
          onopen: async (response) => {
            if (response.status === 401) {
              throw new SSEUnauthorizedError();
            }

            if (!response.ok) {
              throw new Error(`SSE 请求失败 (${response.status})`);
            }

            const contentType = response.headers.get("content-type");
            if (!contentType?.startsWith(EventStreamContentType)) {
              throw new Error("SSE 响应格式错误");
            }

            setConnected(true);
            setError(null);
          },
          onmessage: handleMessageForCurrentJob,
          onclose: () => {
            setConnected(false);
          },
          onerror: (streamError) => {
            setConnected(false);

            if (streamError instanceof SSEUnauthorizedError) {
              setError("登录状态已过期，请刷新后重试");
              throw streamError;
            }

            setError("SSE 连接中断，正在重连");
            throw streamError;
          },
        });
      } catch (streamError) {
        if (disposed || abortController.signal.aborted) {
          return;
        }

        if (streamError instanceof SSEUnauthorizedError) {
          setError("登录状态已过期，请刷新后重试");
        } else {
          setError("SSE 连接失败，正在重连");
          reconnectTimerRef.current = setTimeout(() => {
            setRetryCount((prev) => prev + 1);
          }, RECONNECT_DELAY_MS);
        }
        setConnected(false);
      }
    };

    void run();

    return () => {
      disposed = true;
      if (reconnectTimerRef.current) {
        clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      abortController.abort();
      abortControllerRef.current = null;
    };
  }, [handleMessageForCurrentJob, scanJobId, shopify, retryCount]);

  const reconnect = useCallback(() => {
    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    setRetryCount((prev) => prev + 1);
  }, []);

  // 只把属于当前任务的进度交出去：切任务后的同一帧里，旧任务快照不会再被读到
  return { progress: snapshotForJob(snapshot, scanJobId), connected, error, reconnect };
}
