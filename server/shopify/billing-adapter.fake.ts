/**
 * File: server/shopify/billing-adapter.fake.ts
 * Purpose: Shopify Billing API Fake/Mock 实现。
 *          用于开发和测试环境，不调用真实 Shopify API。
 *          返回固定的 confirmation URL 和 fake Shopify ID。
 *
 * ### 状态持久化（可选）
 * 默认状态保存在进程内存中。设置 BILLING_FAKE_STATE_FILE=<路径> 后：
 * - 所有写操作同步落盘，读操作按 mtime 增量重载；
 * - 使 dev server 与联调脚本（不同进程）共享同一份 Fake 状态，
 *   也让 dev server 重启后仍可回查此前创建的订阅/一次性购买；
 * - 不持久化 accessToken，避免令牌落盘。
 * 未设置该变量时行为与纯内存实现完全一致。
 */

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { createLogger } from '../utils/logger.js';
import type {
  BillingAdapter,
  CreateAppSubscriptionParams,
  CreateAppSubscriptionResult,
  CreateOneTimePurchaseParams,
  CreateOneTimePurchaseResult,
  CancelAppSubscriptionParams,
  CancelAppSubscriptionResult,
  GetCurrentAppSubscriptionsParams,
  GetCurrentAppSubscriptionsResult,
  ActiveSubscription,
  GetOneTimePurchaseParams,
  GetOneTimePurchaseResult,
} from './billing-adapter.types.js';

// ----------------------------------------------------------------------------
// Logger
// ----------------------------------------------------------------------------

const log = createLogger({ module: 'billing-adapter:fake' });

// ----------------------------------------------------------------------------
// 可选落盘持久化
// ----------------------------------------------------------------------------

/**
 * Fake Adapter 状态落盘开关。
 *
 * 背景：默认实现把订阅/购买历史放在进程内存中，导致两个本地联调问题：
 * 1. dev server 重启后历史丢失 → callback 同步时查不到刚创建的订阅，
 *    表现为 overage_pack_purchase 卡在 PENDING、订阅有记录但没有 included 桶；
 * 2. 脚本（tsx）与 dev server 是不同进程，无法驱动完整确认回流。
 *
 * 设置 BILLING_FAKE_STATE_FILE=<路径> 后，所有写操作同步落盘，
 * 使跨进程/跨重启的 Fake 状态保持一致。未设置时行为与之前完全一致（纯内存）。
 *
 * 生产环境由 getBillingAdapterType() 强制拒绝 fake，因此不存在误用风险。
 */
function getStateFilePath(): string | undefined {
  const value = process.env.BILLING_FAKE_STATE_FILE?.trim();
  return value ? value : undefined;
}

/** 落盘状态结构（不持久化 accessToken，避免令牌落盘） */
interface FakeAdapterState {
  subscriptionHistory: Array<Omit<CreateAppSubscriptionParams, 'accessToken'>>;
  purchaseHistory: Array<Omit<CreateOneTimePurchaseParams, 'accessToken'>>;
  cancelHistory: string[];
  createdPurchaseIds: string[];
  /** 已创建的订阅（含 externalId，供 getCurrentAppSubscriptions 回查） */
  createdSubscriptions: Array<{
    externalId: string;
    planKey: string;
    planName: string;
    shopifyInterval: 'EVERY_30_DAYS' | 'ANNUAL';
    priceCents: number;
    canceled: boolean;
  }>;
}

/* eslint-disable @typescript-eslint/no-unused-vars -- 解构剔除 accessToken，占位变量必然未使用 */
/** 去掉 accessToken，避免令牌写入状态文件 */
function stripTokens<T extends { accessToken?: string }>(list: T[]): Omit<T, 'accessToken'>[] {
  return list.map(({ accessToken: _accessToken, ...rest }) => rest);
}
/* eslint-enable @typescript-eslint/no-unused-vars */

/** 读取落盘状态；文件不存在或解析失败时返回空状态 */
function loadState(path: string): FakeAdapterState {
  const empty: FakeAdapterState = {
    subscriptionHistory: [],
    purchaseHistory: [],
    cancelHistory: [],
    createdPurchaseIds: [],
    createdSubscriptions: [],
  };

  if (!existsSync(path)) return empty;

  try {
    const parsed = JSON.parse(readFileSync(path, 'utf-8')) as Partial<FakeAdapterState>;
    return {
      subscriptionHistory: parsed.subscriptionHistory ?? [],
      purchaseHistory: parsed.purchaseHistory ?? [],
      cancelHistory: parsed.cancelHistory ?? [],
      createdPurchaseIds: parsed.createdPurchaseIds ?? [],
      createdSubscriptions: parsed.createdSubscriptions ?? [],
    };
  } catch (error) {
    log.warn({ path, err: error }, '[FAKE] 状态文件解析失败，回退为空状态');
    return empty;
  }
}

// ----------------------------------------------------------------------------
// FakeBillingAdapter 实现
// ----------------------------------------------------------------------------

export class FakeBillingAdapter implements BillingAdapter {
  /** 保存最近创建的订阅，供测试断言 */
  private _subscriptionHistory: Array<Omit<CreateAppSubscriptionParams, 'accessToken'>> = [];
  /** 保存最近创建的一次性购买，供测试断言 */
  private _purchaseHistory: Array<Omit<CreateOneTimePurchaseParams, 'accessToken'>> = [];
  /** 保存最近取消的订阅 ID，供测试断言 */
  private _cancelHistory: string[] = [];
  /** 保存本 adapter 创建过的一次性购买 GID，供回查状态使用 */
  private _createdPurchaseIds: string[] = [];
  /** 保存本 adapter 创建过的订阅（含 externalId 与取消标记），供回查状态使用 */
  private _createdSubscriptions: FakeAdapterState['createdSubscriptions'] = [];

  /** 落盘状态文件路径（未设置时为 undefined，纯内存模式） */
  private readonly _stateFile: string | undefined = getStateFilePath();
  /** 最近一次载入的状态文件修改时间（毫秒） */
  private _stateMtimeMs: number | undefined;

  /** 构造时若开启落盘，先从文件恢复状态 */
  constructor() {
    log.info(
      { path: this._stateFile ?? '(未设置)' },
      '[FAKE] 状态持久化模式',
    );
    this.syncFromDisk();
  }

  /**
   * 开启落盘时，若状态文件的修改时间发生变化则重新载入。
   *
   * 背景：dev server 与联调脚本是两个进程，各自持有 Adapter 单例；
   * 仅在构造时载入会导致 A 进程写入的状态在 B 进程不可见。
   * 这里按 mtime 增量重载，保证跨进程/跨重启的 Fake 状态一致。
   */
  private syncFromDisk(): void {
    if (!this._stateFile) return;
    if (!existsSync(this._stateFile)) return;

    try {
      const mtimeMs = statSync(this._stateFile).mtimeMs;
      if (this._stateMtimeMs !== undefined && mtimeMs === this._stateMtimeMs) return;

      const loaded = loadState(this._stateFile);
      this._subscriptionHistory = loaded.subscriptionHistory;
      this._purchaseHistory = loaded.purchaseHistory;
      this._cancelHistory = loaded.cancelHistory;
      this._createdPurchaseIds = loaded.createdPurchaseIds;
      this._createdSubscriptions = loaded.createdSubscriptions;
      this._stateMtimeMs = mtimeMs;
    } catch (error) {
      log.error({ path: this._stateFile, err: error }, '[FAKE] 状态文件读取失败，沿用内存状态');
    }
  }

  /** 开启落盘时，把当前状态同步写入文件 */
  private persist(): void {
    if (!this._stateFile) return;

    const state: FakeAdapterState = {
      subscriptionHistory: this._subscriptionHistory,
      purchaseHistory: this._purchaseHistory,
      cancelHistory: this._cancelHistory,
      createdPurchaseIds: this._createdPurchaseIds,
      createdSubscriptions: this._createdSubscriptions,
    };

    try {
      mkdirSync(dirname(this._stateFile), { recursive: true });
      writeFileSync(this._stateFile, JSON.stringify(state, null, 2), 'utf-8');
      this._stateMtimeMs = statSync(this._stateFile).mtimeMs;
    } catch (error) {
      log.error({ path: this._stateFile, err: error }, '[FAKE] 状态落盘失败');
    }
  }

  // ------------------------------------------------------------------
  // createAppSubscription
  // ------------------------------------------------------------------

  async createAppSubscription(
    params: CreateAppSubscriptionParams,
  ): Promise<CreateAppSubscriptionResult> {
    const { shop, planKey, planName, priceCents, shopifyInterval, returnUrl } = params;

    this.syncFromDisk();

    log.info(
      { shop, planKey, planName, priceCents, shopifyInterval },
      '[FAKE] Creating app subscription',
    );

    this._subscriptionHistory.push(stripTokens([params])[0]);

    // 每次创建生成全新的 fake GID，保证不同周期/计划的 externalSubscriptionId 唯一
    // （原实现按 planKey 生成固定 GID，会让"同计划换周期"被幂等判定为无变更）
    const fakeId = `gid://shopify/AppSubscription/${randomUUID()}`;
    this._createdSubscriptions.push({
      externalId: fakeId,
      planKey,
      planName,
      shopifyInterval,
      priceCents,
      canceled: false,
    });
    // 同一店铺同一时刻只保留一个活跃订阅：新建即让此前订阅失效
    for (const sub of this._createdSubscriptions) {
      if (sub.externalId !== fakeId) sub.canceled = true;
    }
    this.persist();

    const confirmationUrl = `${returnUrl}${
      returnUrl.includes('?') ? '&' : '?'
    }fake=true&subscription_id=${encodeURIComponent(fakeId)}&plan=${planKey}&interval=${shopifyInterval}`;

    return {
      success: true,
      subscriptionId: fakeId,
      confirmationUrl,
    };
  }

  // ------------------------------------------------------------------
  // createOneTimePurchase
  // ------------------------------------------------------------------

  async createOneTimePurchase(
    params: CreateOneTimePurchaseParams,
  ): Promise<CreateOneTimePurchaseResult> {
    const { shop, packKey, packName, priceCents, returnUrl } = params;

    this.syncFromDisk();

    log.info(
      { shop, packKey, packName, priceCents },
      '[FAKE] Creating one-time purchase',
    );

    this._purchaseHistory.push(stripTokens([params])[0]);

    const fakeId = `gid://shopify/AppPurchaseOneTime/${randomUUID()}`;
    this._createdPurchaseIds.push(fakeId);
    this.persist();

    const confirmationUrl = `${returnUrl}${
      returnUrl.includes('?') ? '&' : '?'
    }fake=true&purchase_id=${encodeURIComponent(fakeId)}&pack=${packKey}`;

    return {
      success: true,
      purchaseId: fakeId,
      confirmationUrl,
    };
  }

  // ------------------------------------------------------------------
  // cancelAppSubscription
  // ------------------------------------------------------------------

  async cancelAppSubscription(
    params: CancelAppSubscriptionParams,
  ): Promise<CancelAppSubscriptionResult> {
    const { shop, subscriptionId } = params;

    this.syncFromDisk();

    log.info({ shop, subscriptionId }, '[FAKE] Cancelling app subscription');

    this._cancelHistory.push(subscriptionId);

    // 标记该订阅已取消：后续 getCurrentAppSubscriptions 不再返回它，
    // 与真实 Shopify 取消语义一致（原实现取消后仍会返回，导致降级后仍被同步回付费计划）
    const target = this._createdSubscriptions.find((s) => s.externalId === subscriptionId);
    if (target) {
      target.canceled = true;
    } else {
      // 兼容旧格式 GID（fake-{planKey}）：按计划名匹配取消
      const legacy = this._subscriptionHistory.filter((s) => `gid://shopify/AppSubscription/fake-${s.planKey}` === subscriptionId);
      for (const item of legacy) {
        const matched = this._createdSubscriptions.find(
          (s) => s.planKey === item.planKey && !s.canceled,
        );
        if (matched) matched.canceled = true;
      }
    }
    this.persist();

    return {
      success: true,
      subscriptionId,
    };
  }

  // ------------------------------------------------------------------
  // getCurrentAppSubscriptions
  // ------------------------------------------------------------------

  async getCurrentAppSubscriptions(
    params: GetCurrentAppSubscriptionsParams,
  ): Promise<GetCurrentAppSubscriptionsResult> {
    const { shop } = params;

    this.syncFromDisk();

    log.info({ shop }, '[FAKE] Querying current app subscriptions');

    // 返回本 adapter 创建过且未取消的订阅；未创建过任何订阅时返回空列表
    const subscriptions: ActiveSubscription[] = this._createdSubscriptions
      .filter((s) => !s.canceled)
      .map((s) => ({
        id: s.externalId,
        name: s.planName,
        status: 'ACTIVE',
        test: true,
        interval: s.shopifyInterval,
        amount: (s.priceCents / 100).toFixed(2),
        currencyCode: 'USD',
      }));

    return { success: true, subscriptions };
  }

  // ------------------------------------------------------------------
  // getOneTimePurchase
  // ------------------------------------------------------------------

  async getOneTimePurchase(
    params: GetOneTimePurchaseParams,
  ): Promise<GetOneTimePurchaseResult> {
    const { shop, purchaseId } = params;

    this.syncFromDisk();

    log.info({ shop, purchaseId }, '[FAKE] Querying one-time purchase status');

    // 仅认本 adapter 创建过的购买，未创建过的视为查不到（保持与真实实现一致）
    if (!this._createdPurchaseIds.includes(purchaseId)) {
      return { success: true };
    }

    return {
      success: true,
      purchase: {
        id: purchaseId,
        name: 'Overage Pack (fake)',
        status: 'ACTIVE',
        test: true,
      },
    };
  }

  // ------------------------------------------------------------------
  // 测试辅助方法
  // ------------------------------------------------------------------

  /** 获取最近创建订阅的参数记录（不含 accessToken） */
  get subscriptionHistory(): ReadonlyArray<Omit<CreateAppSubscriptionParams, 'accessToken'>> {
    return this._subscriptionHistory;
  }

  /** 获取最近创建一次性购买的参数记录（不含 accessToken） */
  get purchaseHistory(): ReadonlyArray<Omit<CreateOneTimePurchaseParams, 'accessToken'>> {
    return this._purchaseHistory;
  }

  /** 获取最近取消的订阅 ID 记录 */
  get cancelHistory(): ReadonlyArray<string> {
    return this._cancelHistory;
  }

  /** 清空所有历史记录 */
  resetHistory(): void {
    this._subscriptionHistory = [];
    this._purchaseHistory = [];
    this._cancelHistory = [];
    this._createdPurchaseIds = [];
    this._createdSubscriptions = [];
    this._stateMtimeMs = undefined;
    this.persist();
  }

  /** 获取本 adapter 创建过的订阅记录（含 externalId 与取消标记） */
  get createdSubscriptions(): ReadonlyArray<FakeAdapterState['createdSubscriptions'][number]> {
    return this._createdSubscriptions;
  }
}
