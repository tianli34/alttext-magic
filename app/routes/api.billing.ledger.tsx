/**
 * File: app/routes/api.billing.ledger.tsx
 * Purpose: GET /api/billing/ledger —— 为 Billing 页「额度明细」提供两个选项卡的数据。
 *
 * ### 查询参数
 * - view   grants（获得额度，默认）| consumptions（消耗额度）
 * - limit  单页条数（默认 20，上限 50，非法值回退默认）
 * - cursor 上一页返回的 nextCursor（首页不传）
 *
 * ### 返回数据
 * - view=grants        → grants：逐笔发放（时间 / 额度 / 来源 / 该来源当前剩余）
 * - view=consumptions  → batches：按任务批次聚合的消耗
 * - nextCursor：下一页游标，null 表示没有更多
 */
import type { LoaderFunctionArgs } from "react-router";
import prisma from "../db.server";
import { authenticate } from "../shopify.server";
import { createLogger } from "../../server/utils/logger";
import {
  listCreditConsumptionBatches,
  listCreditGrants,
} from "../../server/modules/billing/credit/credit-ledger.server";
import type {
  CreditConsumptionBatchView,
  CreditGrantView,
} from "../../server/modules/billing/credit/credit-ledger.server";

const logger = createLogger({ module: "api.billing.ledger" });

/** 额度明细视图 */
export type LedgerView = "grants" | "consumptions";

/** view=grants 响应体 */
export interface BillingGrantsResponse {
  view: "grants";
  grants: CreditGrantView[];
  nextCursor: string | null;
}

/** view=consumptions 响应体 */
export interface BillingConsumptionsResponse {
  view: "consumptions";
  batches: CreditConsumptionBatchView[];
  nextCursor: string | null;
}

/** 解析 limit：非法值交给服务层回退默认值 */
function parseLimit(raw: string | null): number | undefined {
  if (!raw) return undefined;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** 解析 view：未知值回退「获得额度」，与前端默认选项卡保持一致 */
function parseView(raw: string | null): LedgerView {
  return raw === "consumptions" ? "consumptions" : "grants";
}

// ============================================================================
// Loader（GET 请求）
// ============================================================================

export const loader = async ({
  request,
}: LoaderFunctionArgs): Promise<Response> => {
  // ---- 1. 鉴权 ----
  const { session } = await authenticate.admin(request);
  const shopDomain = session.shop;

  // ---- 2. 查找 shop ----
  const shop = await prisma.shop.findUnique({
    where: { shopDomain },
    select: { id: true },
  });

  if (!shop) {
    logger.warn({ shopDomain }, "Shop not found for billing ledger");
    return Response.json({ error: "Shop not found" }, { status: 404 });
  }

  // ---- 3. 解析查询参数 ----
  const url = new URL(request.url);
  const view = parseView(url.searchParams.get("view"));
  const limit = parseLimit(url.searchParams.get("limit"));
  const cursor = url.searchParams.get("cursor");

  // ---- 4. 按视图查询 ----
  if (view === "consumptions") {
    const page = await listCreditConsumptionBatches(shop.id, { limit, cursor });
    const response: BillingConsumptionsResponse = {
      view,
      batches: page.batches,
      nextCursor: page.nextCursor,
    };

    logger.info(
      {
        shopId: shop.id,
        view,
        batchCount: response.batches.length,
        hasMore: response.nextCursor !== null,
      },
      "消耗额度查询完成",
    );

    return Response.json(response);
  }

  const page = await listCreditGrants(shop.id, { limit, cursor });
  const response: BillingGrantsResponse = {
    view,
    grants: page.grants,
    nextCursor: page.nextCursor,
  };

  logger.info(
    {
      shopId: shop.id,
      view,
      grantCount: response.grants.length,
      hasMore: response.nextCursor !== null,
    },
    "获得额度查询完成",
  );

  return Response.json(response);
};
