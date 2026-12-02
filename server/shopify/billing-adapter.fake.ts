/**
 * File: server/shopify/billing-adapter.fake.ts
 * Purpose: 托管定价计费适配器的 Fake 实现，用于本地开发与自动化测试。
 *
 * ### 与旧版 Fake 的区别
 * 托管定价下应用不再「创建订阅」，因此 Fake 不再模拟 appSubscriptionCreate，
 * 而是维护一份「当前订阅状态」，供同步链路读取：
 * - 单测/脚本可用 setSubscription 直接指定商家当前处于哪个方案；
 * - 读取时按 Partner API 的结构返回，保证上游映射逻辑不因真假适配器而分叉。
 *
 * ### 状态持久化（可选）
 * 设置 BILLING_FAKE_STATE_FILE=<路径> 后，状态落盘并按 mtime 增量重载，
 * 使 dev server 与联调脚本（不同进程）共享同一份订阅状态。
 */

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { ANNUAL_TOTAL_PRICE_CENTS, PLAN_CONFIGS } from '../config/plans.js';
import { createLogger } from '../utils/logger.js';
import type { BillingInterval, PlanKey } from '../modules/billing/billing.types.js';
import type {
  GetActiveSubscriptionParams,
  GetActiveSubscriptionResult,
  ManagedPricingAdapter,
} from './billing-adapter.types.js';
import type { PartnerActiveSubscription } from './partner-api.types.js';

// ----------------------------------------------------------------------------
// Logger
// ----------------------------------------------------------------------------

const log = createLogger({ module: 'billing-adapter:fake' });

// ----------------------------------------------------------------------------
// 状态结构
// ----------------------------------------------------------------------------

/** 单个店铺的 fake 订阅状态 */
export interface FakeManagedSubscription {
  /** 当前方案 */
  planKey: PlanKey;
  /** 计费周期（FREE 也按 MONTHLY 计，仅用于生成周期窗口） */
  interval: BillingInterval;
  /** 当前周期开始时间（ISO 字符串） */
  startedAt: string;
  /** 是否预约在周期末取消 */
  cancelAtEndOfCycle: boolean;
  /** 试用结束时间（ISO 字符串）；非试用为 null */
  trialEndsAt: string | null;
}

/** 落盘状态：shopDomain → 订阅状态（null 表示无订阅） */
interface FakeAdapterState {
  /** 状态文件结构版本，便于未来升级时丢弃旧格式 */
  version: 2;
  subscriptions: Record<string, FakeManagedSubscription | null>;
}

/** 读取落盘状态；文件不存在、解析失败或版本不符时返回空状态 */
function loadState(path: string): FakeAdapterState {
  const empty: FakeAdapterState = { version: 2, subscriptions: {} };

  if (!existsSync(path)) return empty;

  try {
    const parsed = JSON.parse(readFileSync(path, 'utf-8')) as Partial<FakeAdapterState>;
    if (parsed.version !== 2 || !parsed.subscriptions) {
      return empty;
    }
    return { version: 2, subscriptions: parsed.subscriptions };
  } catch (error) {
    log.warn({ path, err: error }, '[FAKE] 状态文件解析失败，回退为空状态');
    return empty;
  }
}

// ----------------------------------------------------------------------------
// Fake GID 生成
// ----------------------------------------------------------------------------

/**
 * 由域名派生稳定的假店铺 GID。
 * 仅用于本地联调：保证同一店铺每次得到相同的派生订阅主键。
 */
export function fakeShopGid(shopDomain: string): string {
  let hash = 0;
  for (let index = 0; index < shopDomain.length; index += 1) {
    hash = (hash * 31 + shopDomain.charCodeAt(index)) % 1_000_000_007;
  }
  return `gid://shopify/Shop/${hash}`;
}

/** Fake 应用 GID（固定值即可，仅用于派生主键） */
const FAKE_APP_GID = 'gid://shopify/App/0';

// ----------------------------------------------------------------------------
// 订阅构造
// ----------------------------------------------------------------------------

/**
 * 计算 fake 周期结束时间。
 * FREE 与月付按 30 天，年付按 365 天，与 Shopify 的 EVERY_30_DAYS / ANNUAL 近似。
 */
function computePeriodEnd(startedAt: Date, interval: BillingInterval): Date {
  const end = new Date(startedAt.getTime());
  if (interval === 'ANNUAL') {
    end.setUTCDate(end.getUTCDate() + 365);
  } else {
    end.setUTCDate(end.getUTCDate() + 30);
  }
  return end;
}

/** 生成订阅项 handle，与真实后台的 `{plan}-{interval}` 命名保持一致 */
function buildHandle(planKey: PlanKey, interval: BillingInterval): string {
  if (planKey === 'FREE') return 'free';
  return `${planKey.toLowerCase()}-${interval.toLowerCase()}`;
}

/** 生成订阅项金额（美元十进制字符串） */
function buildAmount(planKey: PlanKey, interval: BillingInterval): string {
  if (planKey === 'FREE') return '0.00';
  const cents =
    interval === 'ANNUAL'
      ? ANNUAL_TOTAL_PRICE_CENTS[planKey]
      : PLAN_CONFIGS[planKey].monthlyPriceCents;
  return (cents / 100).toFixed(2);
}

/**
 * 把 fake 内部状态转换为 Partner API 结构。
 * 结构必须与真实响应一致，否则上游映射会被迫写分支。
 */
function toPartnerSubscription(
  shopDomain: string,
  state: FakeManagedSubscription,
): PartnerActiveSubscription {
  const startedAt = new Date(state.startedAt);
  const inTrial = state.trialEndsAt !== null && new Date(state.trialEndsAt) > new Date();

  return {
    shop: { id: fakeShopGid(shopDomain), myshopifyDomain: shopDomain },
    billingPeriod: state.interval === 'ANNUAL' ? 'ANNUAL' : 'EVERY_30_DAYS',
    cancelAtEndOfCycle: state.cancelAtEndOfCycle,
    trialEndsAt: state.trialEndsAt,
    // 试用期内 currentBillingCycle 为 null（与官方行为一致）
    currentBillingCycle: inTrial
      ? null
      : {
          startTime: startedAt.toISOString(),
          endTime: computePeriodEnd(startedAt, state.interval).toISOString(),
        },
    items: [
      {
        handle: buildHandle(state.planKey, state.interval),
        description: `${PLAN_CONFIGS[state.planKey].displayName} plan`,
        price: {
          __typename: 'FlatRatePrice',
          active: true,
          currency: 'USD',
          amount: buildAmount(state.planKey, state.interval),
        },
        discount: null,
        usage: null,
      },
    ],
    pendingUpdate: null,
    legacySubscriptionId: null,
  };
}

// ----------------------------------------------------------------------------
// FakeBillingAdapter 实现
// ----------------------------------------------------------------------------

export class FakeBillingAdapter implements ManagedPricingAdapter {
  /** shopDomain → 订阅状态 */
  private _subscriptions: Record<string, FakeManagedSubscription | null> = {};

  /** 落盘状态文件路径（未设置时为 undefined，纯内存模式） */
  private readonly _stateFile: string | undefined = process.env.BILLING_FAKE_STATE_FILE?.trim()
    ? process.env.BILLING_FAKE_STATE_FILE.trim()
    : undefined;

  /** 最近一次载入的状态文件修改时间（毫秒） */
  private _stateMtimeMs: number | undefined;

  constructor() {
    log.info({ path: this._stateFile ?? '(未设置)' }, '[FAKE] 托管定价状态持久化模式');
    this.syncFromDisk();
  }

  /** 状态文件变化时增量重载，保证跨进程/跨重启一致 */
  private syncFromDisk(): void {
    if (!this._stateFile || !existsSync(this._stateFile)) return;

    try {
      const mtimeMs = statSync(this._stateFile).mtimeMs;
      if (this._stateMtimeMs !== undefined && mtimeMs === this._stateMtimeMs) return;

      this._subscriptions = loadState(this._stateFile).subscriptions;
      this._stateMtimeMs = mtimeMs;
    } catch (error) {
      log.error({ path: this._stateFile, err: error }, '[FAKE] 状态文件读取失败，沿用内存状态');
    }
  }

  /** 把当前状态写入文件 */
  private persist(): void {
    if (!this._stateFile) return;

    const state: FakeAdapterState = { version: 2, subscriptions: this._subscriptions };

    try {
      mkdirSync(dirname(this._stateFile), { recursive: true });
      writeFileSync(this._stateFile, JSON.stringify(state, null, 2), 'utf-8');
      this._stateMtimeMs = statSync(this._stateFile).mtimeMs;
    } catch (error) {
      log.error({ path: this._stateFile, err: error }, '[FAKE] 状态落盘失败');
    }
  }

  // ------------------------------------------------------------------
  // ManagedPricingAdapter
  // ------------------------------------------------------------------

  async getActiveSubscription(
    params: GetActiveSubscriptionParams,
  ): Promise<GetActiveSubscriptionResult> {
    const { shopDomain } = params;

    this.syncFromDisk();

    const state = this._subscriptions[shopDomain] ?? null;

    log.info(
      { shopDomain, planKey: state?.planKey ?? null, interval: state?.interval ?? null },
      '[FAKE] 查询托管定价订阅',
    );

    return {
      success: true,
      subscription: state ? toPartnerSubscription(shopDomain, state) : null,
      shopGid: fakeShopGid(shopDomain),
      appGid: FAKE_APP_GID,
    };
  }

  // ------------------------------------------------------------------
  // 测试 / 联调辅助
  // ------------------------------------------------------------------

  /**
   * 设置店铺当前订阅状态。
   * 联调脚本用它在「商家在托管方案页选了方案」之后模拟 Shopify 侧状态。
   */
  setSubscription(params: {
    shopDomain: string;
    planKey: PlanKey;
    interval: BillingInterval;
    startedAt?: Date;
    cancelAtEndOfCycle?: boolean;
    trialEndsAt?: Date | null;
  }): void {
    this.syncFromDisk();

    this._subscriptions[params.shopDomain] = {
      planKey: params.planKey,
      interval: params.interval,
      startedAt: (params.startedAt ?? new Date()).toISOString(),
      cancelAtEndOfCycle: params.cancelAtEndOfCycle ?? false,
      trialEndsAt: params.trialEndsAt ? params.trialEndsAt.toISOString() : null,
    };
    this.persist();
  }

  /** 清空指定店铺的订阅（模拟商家取消 / 降级到无订阅） */
  clearSubscription(shopDomain: string): void {
    this.syncFromDisk();
    this._subscriptions[shopDomain] = null;
    this.persist();
  }

  /** 读取指定店铺的 fake 状态（断言用） */
  getSubscription(shopDomain: string): FakeManagedSubscription | null {
    return this._subscriptions[shopDomain] ?? null;
  }

  /** 清空全部状态 */
  resetHistory(): void {
    this._subscriptions = {};
    this._stateMtimeMs = undefined;
    this.persist();
  }
}
