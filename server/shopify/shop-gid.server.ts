/**
 * File: server/shopify/shop-gid.server.ts
 * Purpose: 解析并缓存店铺 GID（gid://shopify/Shop/xxx）。
 *
 * ### 为什么需要它
 * 托管定价的订阅状态只能通过 Partner API `activeSubscription(appId, shopId)` 查询，
 * 而 shopId 必须是店铺 GID。OAuth 回调只提供 `xxx.myshopify.com` 域名，
 * 数字 ID 与域名之间没有可推导关系，只能向 Admin API 取一次后缓存。
 *
 * ### 说明
 * 这里调用 Admin API 仅用于解析店铺身份，不涉及订阅检查 ——
 * 订阅检查已全部由 Partner API 承担。
 */

import prisma from '../db/prisma.server.js';
import { createLogger } from '../utils/logger.js';
import { getOfflineAccessTokenByDomain } from './offline-admin.server.js';

// ----------------------------------------------------------------------------
// Logger
// ----------------------------------------------------------------------------

const log = createLogger({ module: 'shop-gid' });

// ----------------------------------------------------------------------------
// 常量
// ----------------------------------------------------------------------------

/**
 * Admin GraphQL API 版本。
 * 必须与 shopify.app.*.toml 中的 api_version 保持一致（当前 2026-07）。
 */
export const ADMIN_API_VERSION = '2026-07';

/** 店铺 GID 格式 */
const SHOP_GID_PATTERN = /^gid:\/\/shopify\/Shop\/\d+$/;

/** 单次请求超时（毫秒） */
const REQUEST_TIMEOUT_MS = 10_000;

// ----------------------------------------------------------------------------
// Admin API 查询
// ----------------------------------------------------------------------------

/** 店铺 GID 查询文档 */
const SHOP_GID_QUERY = /* GraphQL */ `
  query ShopGid {
    shop {
      id
    }
  }
`;

interface ShopGidResponse {
  data?: { shop?: { id?: string } };
  errors?: Array<{ message: string }>;
}

/**
 * 调用 Admin GraphQL 获取店铺 GID。
 *
 * @param shopDomain 店铺域名
 * @param accessToken Offline 访问令牌
 */
async function fetchShopGidFromAdmin(
  shopDomain: string,
  accessToken: string,
): Promise<string> {
  const endpoint = `https://${shopDomain}/admin/api/${ADMIN_API_VERSION}/graphql.json`;

  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Shopify-Access-Token': accessToken,
    },
    body: JSON.stringify({ query: SHOP_GID_QUERY }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(
      `[shop-gid] 获取店铺 GID 失败（HTTP ${response.status}）: ${text.slice(0, 300)}`,
    );
  }

  const envelope = (await response.json()) as ShopGidResponse;

  if (envelope.errors?.length) {
    throw new Error(
      `[shop-gid] 获取店铺 GID 失败（GraphQL）: ${envelope.errors
        .map((item) => item.message)
        .join('; ')}`,
    );
  }

  const gid = envelope.data?.shop?.id;
  if (!gid || !SHOP_GID_PATTERN.test(gid)) {
    throw new Error(`[shop-gid] Admin API 返回了非法店铺 GID: ${String(gid)}`);
  }

  return gid;
}

// ----------------------------------------------------------------------------
// 对外接口
// ----------------------------------------------------------------------------

/** 解析店铺 GID 参数 */
export interface ResolveShopGidParams {
  /** 店铺域名 */
  shopDomain: string;
  /**
   * 调用方已知的缓存值（如刚查出的 Shop 记录）。
   * 传 undefined 表示让本函数自行查库；传 null 表示确认无缓存。
   */
  cachedGid?: string | null;
}

/**
 * 获取店铺 GID：优先用数据库缓存，缺失时调用 Admin API 并回填。
 *
 * 回填失败（如 Shop 记录尚未创建）不影响返回值，但会输出 warn 日志，
 * 下次调用仍会重新走 Admin API。
 *
 * @param params 店铺域名与可选缓存值
 * @returns 合法的店铺 GID
 */
export async function resolveShopGid(params: ResolveShopGidParams): Promise<string> {
  const { shopDomain } = params;

  let cached = params.cachedGid;

  if (cached === undefined) {
    const shop = await prisma.shop.findUnique({
      where: { shopDomain },
      select: { shopifyShopGid: true },
    });
    cached = shop?.shopifyShopGid ?? null;
  }

  if (cached && SHOP_GID_PATTERN.test(cached)) {
    return cached;
  }

  const accessToken = await getOfflineAccessTokenByDomain(shopDomain);
  const gid = await fetchShopGidFromAdmin(shopDomain, accessToken);

  try {
    await prisma.shop.update({
      where: { shopDomain },
      data: { shopifyShopGid: gid },
    });
    log.info({ shopDomain, gid }, '店铺 GID 已缓存');
  } catch (error) {
    // 并发首装/店铺记录缺失时更新可能失败，不影响本次调用
    log.warn({ shopDomain, gid, err: error }, '店铺 GID 回填失败，下次调用将重新获取');
  }

  return gid;
}
