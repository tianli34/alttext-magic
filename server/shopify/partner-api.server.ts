/**
 * File: server/shopify/partner-api.server.ts
 * Purpose: Shopify Partner API 客户端（仅覆盖托管定价所需能力）。
 *
 * ### 为什么必须用 Partner API
 * 后台已切换到 Shopify App Pricing（托管定价）：
 * - 订阅由 Shopify 在托管方案页创建与续期，应用侧没有 appSubscriptionCreate 的等价物；
 * - 订阅变更不再保证发送 APP_SUBSCRIPTIONS_UPDATE webhook；
 * - 因此 currentAppInstallation.activeSubscriptions 只能作为临时兜底，
 *   唯一权威来源是 Partner API 的 `activeSubscription(appId, shopId)`。
 *
 * ### 约束
 * - Partner API 限流 4 请求/秒/客户端，本模块用「串行 + 最小间隔」自限速；
 * - token 为 Partner 组织级长期令牌（Manage apps 权限），不是店铺级 token；
 * - 该文件仅服务端可用，严禁被打包进客户端。
 */

import { env } from '../config/env.js';
import { createLogger } from '../utils/logger.js';
import {
  PARTNER_API_VERSION,
  type PartnerActiveSubscription,
  type PartnerActiveSubscriptionResult,
  type PartnerApiErrorCode,
} from './partner-api.types.js';

// ----------------------------------------------------------------------------
// Logger
// ----------------------------------------------------------------------------

const log = createLogger({ module: 'partner-api' });

// ----------------------------------------------------------------------------
// GraphQL 文档
// ----------------------------------------------------------------------------

/**
 * activeSubscription 查询。
 *
 * 字段说明（官方文档 2026-07）：
 * - items[].handle 是识别商家所选方案的权威标识；
 * - price 为 Price 接口，具体类型为 FlatRatePrice / TieredPrice；
 * - currentBillingCycle 在试用期内为 null；
 * - pendingUpdate 表示将在下一周期生效的变更（如已预约的降级）；
 * - legacySubscriptionId 仅为迁移自 Billing API 的订阅返回，长期不保证存在。
 */
const ACTIVE_SUBSCRIPTION_QUERY = /* GraphQL */ `
  query ActiveSubscription($appId: ID!, $shopId: ID!) {
    activeSubscription(appId: $appId, shopId: $shopId) {
      shop {
        id
        myshopifyDomain
      }
      billingPeriod
      cancelAtEndOfCycle
      trialEndsAt
      currentBillingCycle {
        startTime
        endTime
      }
      items {
        handle
        description
        price {
          __typename
          active
          currency
          ... on FlatRatePrice {
            amount
          }
          ... on TieredPrice {
            tiersMode
            tiers {
              upTo
              amountPerUnit
              amount
            }
          }
        }
        discount {
          amount
          percentage
          remainingDiscountCycles
        }
        usage {
          quantity
          cost {
            amount
            currencyCode
          }
        }
      }
      pendingUpdate {
        billingPeriod
        items {
          handle
        }
      }
      legacySubscriptionId
    }
  }
`;

// ----------------------------------------------------------------------------
// 配置
// ----------------------------------------------------------------------------

/** Partner API 调用所需配置 */
export interface PartnerApiConfig {
  /** Partner 组织 ID（URL 中的数字） */
  partnerId: string;
  /** Partner API client 令牌 */
  token: string;
  /** 应用 GID（gid://shopify/App/xxx） */
  appGid: string;
}

/**
 * 读取 Partner API 配置。
 * 缺任意一项返回 null —— 由调用方决定是降级还是报错，避免模块加载即崩溃。
 */
export function getPartnerApiConfig(): PartnerApiConfig | null {
  const partnerId = env.SHOPIFY_PARTNER_ID;
  const token = env.SHOPIFY_PARTNER_API_TOKEN;
  const appGid = env.SHOPIFY_APP_GID;

  if (!partnerId || !token || !appGid) {
    return null;
  }

  return { partnerId, token, appGid };
}

/** Partner API 是否已配置（供上层选择降级策略） */
export function isPartnerApiConfigured(): boolean {
  return getPartnerApiConfig() !== null;
}

// ----------------------------------------------------------------------------
// 自限速：4 请求/秒/客户端
// ----------------------------------------------------------------------------

/** 请求最小间隔（毫秒）。4 req/s 的理论间隔为 250ms，留 10ms 余量。 */
const MIN_REQUEST_INTERVAL_MS = 260;

/** 429 后的重试等待（毫秒） */
const RATE_LIMIT_RETRY_DELAY_MS = 1_000;

/** 单次请求超时（毫秒） */
const REQUEST_TIMEOUT_MS = 15_000;

/** 上一次请求开始时间戳 */
let lastRequestAt = 0;

/** 串行队列尾（保证同一进程内不会并发打满限流） */
let queueTail: Promise<unknown> = Promise.resolve();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * 把任务串行化并保持最小请求间隔。
 * Partner API 的限流按 client 计算，批量同步时必须自限速，否则整批请求会被 429 拒绝。
 */
function serialize<T>(task: () => Promise<T>): Promise<T> {
  const run = queueTail.then(task, task);
  queueTail = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

async function throttle(): Promise<void> {
  const wait = MIN_REQUEST_INTERVAL_MS - (Date.now() - lastRequestAt);
  if (wait > 0) {
    await sleep(wait);
  }
  lastRequestAt = Date.now();
}

// ----------------------------------------------------------------------------
// 请求执行
// ----------------------------------------------------------------------------

/** GraphQL 响应包裹结构 */
interface GraphqlEnvelope<T> {
  data?: T;
  errors?: Array<{ message: string; extensions?: { code?: string } }>;
}

/** 内部错误载体：携带已分类的错误码，便于上层区分重试策略 */
class PartnerApiError extends Error {
  readonly code: PartnerApiErrorCode;

  constructor(code: PartnerApiErrorCode, message: string) {
    super(message);
    this.name = 'PartnerApiError';
    this.code = code;
  }
}

/**
 * 执行一次 GraphQL 请求（含 429 单次重试）。
 *
 * @throws PartnerApiError 网络 / HTTP / GraphQL 错误
 */
async function executeGraphql<T>(
  config: PartnerApiConfig,
  query: string,
  variables: Record<string, unknown>,
): Promise<T> {
  const endpoint = `https://partners.shopify.com/${config.partnerId}/api/${PARTNER_API_VERSION}/graphql.json`;

  const attempt = async (): Promise<Response> => {
    await throttle();
    try {
      return await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Shopify-Access-Token': config.token,
        },
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new PartnerApiError('NETWORK', `Partner API 请求失败: ${message}`);
    }
  };

  let response = await attempt();

  // 429：Partner API 的限流响应，等待后重试一次即可（串行队列已保证不会持续打满）
  if (response.status === 429) {
    log.warn({ partnerId: config.partnerId }, 'Partner API 触发限流，等待后重试一次');
    await sleep(RATE_LIMIT_RETRY_DELAY_MS);
    response = await attempt();
  }

  if (response.status === 401 || response.status === 403) {
    throw new PartnerApiError(
      'UNAUTHORIZED',
      `Partner API 鉴权失败（HTTP ${response.status}），请检查 SHOPIFY_PARTNER_API_TOKEN 权限与归属组织`,
    );
  }

  if (response.status === 429) {
    throw new PartnerApiError('RATE_LIMITED', 'Partner API 限流，重试后仍返回 429');
  }

  if (!response.ok) {
    const text = await response.text();
    throw new PartnerApiError(
      'HTTP',
      `Partner API HTTP ${response.status} ${response.statusText} — ${text.slice(0, 500)}`,
    );
  }

  const envelope = (await response.json()) as GraphqlEnvelope<T>;

  if (envelope.errors?.length) {
    const message = envelope.errors.map((item) => item.message).join('; ');
    throw new PartnerApiError('GRAPHQL_ERROR', `Partner API GraphQL 错误: ${message}`);
  }

  if (!envelope.data) {
    throw new PartnerApiError('GRAPHQL_ERROR', 'Partner API 返回空 data');
  }

  return envelope.data;
}

// ----------------------------------------------------------------------------
// activeSubscription
// ----------------------------------------------------------------------------

/** activeSubscription 查询响应 */
interface ActiveSubscriptionPayload {
  activeSubscription: PartnerActiveSubscription | null;
}

/**
 * 查询指定店铺当前生效的托管定价订阅。
 *
 * @param shopGid 店铺 GID（gid://shopify/Shop/xxx）
 * @returns ok=true 且 subscription=null 表示该店铺当前没有订阅（含 Free 计划未走托管定价的情况），
 *          这不是错误；ok=false 表示查询失败，调用方必须保留本地状态而不是降级。
 */
export async function queryActiveSubscription(
  shopGid: string,
): Promise<PartnerActiveSubscriptionResult> {
  const config = getPartnerApiConfig();

  if (!config) {
    return {
      ok: false,
      code: 'NOT_CONFIGURED',
      message:
        '未配置 SHOPIFY_PARTNER_ID / SHOPIFY_PARTNER_API_TOKEN / SHOPIFY_APP_GID，无法查询托管定价订阅',
    };
  }

  try {
    const data = await serialize(() =>
      executeGraphql<ActiveSubscriptionPayload>(config, ACTIVE_SUBSCRIPTION_QUERY, {
        appId: config.appGid,
        shopId: shopGid,
      }),
    );

    return { ok: true, subscription: data.activeSubscription ?? null };
  } catch (error) {
    if (error instanceof PartnerApiError) {
      log.error(
        { shopGid, code: error.code, err: error },
        '查询 activeSubscription 失败',
      );
      return { ok: false, code: error.code, message: error.message };
    }

    const message = error instanceof Error ? error.message : String(error);
    log.error({ shopGid, err: error }, '查询 activeSubscription 异常');
    return { ok: false, code: 'NETWORK', message };
  }
}

/**
 * 从订阅项中取出结算金额（美元分）。
 * 托管定价只允许以 USD 定价，因此这里直接按 USD 处理；
 * 遇到阶梯定价返回 null（无法用单一金额表示）。
 */
export function getFlatRateAmountCents(
  subscription: PartnerActiveSubscription,
): number | null {
  const flatItem = subscription.items.find(
    (item) => item.price.__typename === 'FlatRatePrice',
  );

  if (!flatItem || flatItem.price.__typename !== 'FlatRatePrice') {
    return null;
  }

  const amount = Number(flatItem.price.amount);
  if (Number.isNaN(amount)) {
    return null;
  }

  return Math.round(amount * 100);
}
