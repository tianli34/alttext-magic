/**
 * File: app/routes/api.dashboard.process.tsx
 * Purpose: POST /api/dashboard/process —— 返回当前扫描范围内可一键处理的候选 ID。
 */
import { AltCandidateStatus, ScanJobPublishStatus } from "@prisma/client";
import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import { mapScopeFlagsToGroupTypes } from "../../server/modules/dashboard/dashboard.service";
import { getScopeSettings } from "../../server/modules/shop/scope.service";
import { createLogger } from "../../server/utils/logger";

const logger = createLogger({ module: "api.dashboard.process" });

/**
 * 扫描阻塞窗口：只看最近 30 分钟内的任务。
 *
 * 用时间窗而非「最近一条任务」的原因：历史上可能残留 publishStatus=PENDING
 * 但早已无人推进的旧记录，若不设窗口会让该店铺永久无法一键处理。
 */
const RECENT_SCAN_BLOCK_WINDOW_MS = 30 * 60 * 1000;

export const loader = () => Response.json(
  { error: "Method not allowed. Use POST." },
  { status: 405 },
);

export const action = async ({ request }: ActionFunctionArgs) => {
  if (request.method !== "POST") {
    return Response.json({ error: "Method not allowed" }, { status: 405 });
  }

  // 未捕获异常统一转 JSON 500：框架对资源路由异常的兜底是 HTML 错误页，
  // 前端 .json() 解析时会抛浏览器原生 JSON.parse 报错，掩盖真实故障
  try {
    return await handleDashboardProcess(request);
  } catch (error) {
    // 鉴权会话失效时 shopify 适配层抛出的是 Response（401/重定向），原样放行
    if (error instanceof Response) throw error;
    logger.error({ err: error }, "Dashboard process 未捕获异常");
    return Response.json({ error: "Internal server error" }, { status: 500 });
  }
};

async function handleDashboardProcess(request: Request): Promise<Response> {
  const { session } = await authenticate.admin(request);
  const shop = await prisma.shop.findUnique({
    where: { shopDomain: session.shop },
    select: { id: true },
  });

  if (!shop) {
    logger.warn({ shopDomain: session.shop }, "Shop not found for dashboard process");
    return Response.json({ error: "Shop not found" }, { status: 404 });
  }

  // 扫描进行中禁止取候选。
  //
  // 两种阻塞态都要挡：
  // 1) status=RUNNING：parsing / derive 正在写 alt_target 与 alt_candidate；
  // 2) status 已终态但 publishStatus=PENDING：derive 已结束、publish 尚未落库，
  //    此时候选表里可能还是上一轮投影，直接启动生成会与 publish 并发改同一批记录。
  // 2026-12-10 实测：前端按钮在扫描期间未禁用（dashboard 轮询自锁），
  // 此接口曾可返回 7120 条 INITIAL 候选，点确认即启动整批生成。
  const recentScanJob = await prisma.scanJob.findFirst({
    where: {
      shopId: shop.id,
      startedAt: { gte: new Date(Date.now() - RECENT_SCAN_BLOCK_WINDOW_MS) },
    },
    orderBy: { startedAt: "desc" },
    select: { status: true, publishStatus: true },
  });

  const scanInProgress =
    recentScanJob !== null &&
    (recentScanJob.status === "RUNNING" ||
      recentScanJob.publishStatus === ScanJobPublishStatus.PENDING);

  if (scanInProgress) {
    logger.warn(
      {
        shopId: shop.id,
        status: recentScanJob?.status,
        publishStatus: recentScanJob?.publishStatus,
      },
      "dashboard process rejected: scan in progress",
    );
    return Response.json(
      { error: "扫描进行中，请等待扫描完成后再处理", code: "SCAN_IN_PROGRESS" },
      { status: 409 },
    );
  }

  const scopeSettings = await getScopeSettings(shop.id);
  const groupTypes = mapScopeFlagsToGroupTypes(scopeSettings.effectiveReadScopeFlags);
  if (groupTypes.length === 0) {
    return Response.json({ generationCandidateIds: [], writebackCandidateIds: [] });
  }

  const candidates = await prisma.altCandidate.findMany({
    where: {
      shopId: shop.id,
      status: {
        in: [
          AltCandidateStatus.INITIAL,
          AltCandidateStatus.GENERATION_FAILED_RETRYABLE,
          AltCandidateStatus.GENERATED,
          AltCandidateStatus.WRITEBACK_FAILED_RETRYABLE,
        ],
      },
      altTarget: { currentAltEmpty: true },
      groupProjections: { some: { groupType: { in: groupTypes } } },
    },
    select: {
      id: true,
      status: true,
      altTarget: { select: { decorativeMark: { select: { isActive: true } } } },
    },
  });

  const generationCandidateIds: string[] = [];
  const writebackCandidateIds: string[] = [];
  for (const candidate of candidates) {
    if (candidate.altTarget.decorativeMark?.isActive) continue;
    if (
      candidate.status === AltCandidateStatus.INITIAL ||
      candidate.status === AltCandidateStatus.GENERATION_FAILED_RETRYABLE
    ) {
      generationCandidateIds.push(candidate.id);
    } else {
      writebackCandidateIds.push(candidate.id);
    }
  }

  return Response.json({ generationCandidateIds, writebackCandidateIds });
}
