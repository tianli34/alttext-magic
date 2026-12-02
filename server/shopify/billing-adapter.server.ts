/**
 * File: server/shopify/billing-adapter.server.ts
 * Purpose: 托管定价计费适配器的真实实现。
 *
 * 流程：店铺域名 → 解析/缓存店铺 GID → Partner API `activeSubscription` → 原样返回订阅合约。
 *
 * 设计要点：
 * - 不做任何业务映射（计划识别、周期换算、状态判定），映射集中在
 *   `server/modules/billing/subscription.service.ts`，适配器只负责取数；
 * - 查询失败必须返回 success=false，让上层保留本地状态，
 *   不能把「接口不可用」误判成「商家已退订」。
 */

import { createLogger } from '../utils/logger.js';
import { getPartnerApiConfig, queryActiveSubscription } from './partner-api.server.js';
import { resolveShopGid } from './shop-gid.server.js';
import type {
  GetActiveSubscriptionParams,
  GetActiveSubscriptionResult,
  ManagedPricingAdapter,
} from './billing-adapter.types.js';

// ----------------------------------------------------------------------------
// Logger
// ----------------------------------------------------------------------------

const log = createLogger({ module: 'billing-adapter:managed-pricing' });

// ----------------------------------------------------------------------------
// ShopifyManagedPricingAdapter 实现
// ----------------------------------------------------------------------------

export class ShopifyManagedPricingAdapter implements ManagedPricingAdapter {
  async getActiveSubscription(
    params: GetActiveSubscriptionParams,
  ): Promise<GetActiveSubscriptionResult> {
    const { shopDomain } = params;

    const config = getPartnerApiConfig();
    if (!config) {
      log.error(
        { shopDomain },
        '缺少 Partner API 配置，无法查询托管定价订阅',
      );
      return {
        success: false,
        errorCode: 'NOT_CONFIGURED',
        errorMessage:
          '未配置 SHOPIFY_PARTNER_ID / SHOPIFY_PARTNER_API_TOKEN / SHOPIFY_APP_GID',
      };
    }

    let shopGid: string;
    try {
      shopGid = await resolveShopGid({ shopDomain });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.error({ shopDomain, err: error }, '解析店铺 GID 失败');
      return {
        success: false,
        errorCode: 'SHOP_GID_UNAVAILABLE',
        errorMessage: message,
      };
    }

    const result = await queryActiveSubscription(shopGid);

    if (!result.ok) {
      return {
        success: false,
        errorCode: result.code,
        errorMessage: result.message,
      };
    }

    log.info(
      {
        shopDomain,
        shopGid,
        hasSubscription: result.subscription !== null,
        billingPeriod: result.subscription?.billingPeriod,
      },
      '托管定价订阅查询完成',
    );

    return {
      success: true,
      subscription: result.subscription,
      shopGid,
      appGid: config.appGid,
    };
  }
}
