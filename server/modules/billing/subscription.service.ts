/**
 * File: server/modules/billing/subscription.service.ts
 * Purpose: 订阅同步统一服务 —— 以 Shopify Partner API 的 activeSubscription 为唯一权威来源，
 *          把「商家当前订阅」映射到本地 billing_subscription，并幂等落库。
 *
 * ### 为什么不再用 currentAppInstallation / Billing webhook
 * 后台已切换到 Shopify App Pricing（托管定价）：
 * - 订阅由 Shopify 在托管方案页创建，应用不再调用 appSubscriptionCreate；
 * - Shopify 不保证为托管定价订阅发送 APP_SUBSCRIPTIONS_UPDATE webhook，
 *   官方明确 webhook 与 currentAppInstallation 只作过渡，长期可能移除；
 * - 因此 callback 只负责「触发一次同步」，同步本身永远查 Partner API。
 *
 * ### 映射规则
 * - 计划：按订阅项 handle 识别（见 managed-pricing.ts），不再依赖订阅名称；
 * - 计费周期：Partner API 的 billingPeriod（EVERY_30_DAYS / ANNUAL）；
 * - 周期起止：currentBillingCycle 的真实时间，不再自己推算月末；
 * - 主键：`managed:{shopGid}:{appGid}`，跨续期/换档稳定，不依赖 legacySubscriptionId；
 * - 无订阅（activeSubscription 为 null）：表示没有任何生效合约，本地回落 FREE。
 *
 * ### 幂等
 * - 通过 externalSubscriptionId 唯一约束保证重复同步不产生重复记录；
 * - 状态无变化时直接返回 changed=false，不触碰数据库。
 *
 * ### 账期末复查
 * 预约降级/取消在「确认时」发 webhook，但在「真正生效时」不会再发，
 * 因此同步发现 cancelAtEndOfCycle / pendingUpdate 时，会额外排一个
 * 「周期末 + 60s」的一次性同步任务（见 period-end-recheck.server.ts），
 * 避免权益收回只能等每 6 小时的批量兜底。
 */

import type {
  PrismaClient,
  BillingSubscriptionStatus,
  BillingInterval as PrismaBillingInterval,
} from '@prisma/client';

import { createLogger } from '../../utils/logger.js';
import { getManagedPricingAdapter } from '../../shopify/billing-adapter.js';
import type { ManagedPricingAdapter } from '../../shopify/billing-adapter.types.js';
import type { PartnerActiveSubscription } from '../../shopify/partner-api.types.js';
import { getFlatRateAmountCents } from '../../shopify/partner-api.server.js';
import type { PlanKey } from './billing.types.js';
import { getPlanConfig, getIncludedCredits } from './plan-config.js';
import {
  deriveManagedSubscriptionId,
  isInTrial,
  resolvePlanFromSubscription,
} from './managed-pricing.js';
import { schedulePeriodEndRecheck } from './period-end-recheck.server.js';

// ----------------------------------------------------------------------------
// Logger
// ----------------------------------------------------------------------------

const log = createLogger({ module: 'subscription-service' });

// ----------------------------------------------------------------------------
// 类型
// ----------------------------------------------------------------------------

/** 订阅同步结果 */
export interface SyncSubscriptionResult {
  /** 店铺内部 ID（供调用方直接触发额度发放等后续处理） */
  shopId: string;
  /** 是否为新建订阅 */
  created: boolean;
  /** 是否有状态变更（含新建、换档、周期推进） */
  changed: boolean;
  /** 最终的本地订阅 ID */
  subscriptionId: string;
  /** 最终的计划 */
  planCode: PlanKey;
  /** 最终的状态 */
  status: BillingSubscriptionStatus;
}

/** Shopify 订阅映射到本地的中间结构 */
interface MappedSubscription {
  planKey: PlanKey;
  /** 使用 Prisma BillingInterval 枚举（含 NONE） */
  interval: PrismaBillingInterval;
  status: BillingSubscriptionStatus;
  /** 本地订阅主键（managed:{shopGid}:{appGid}） */
  externalSubscriptionId: string;
  /** Partner API 返回的 legacy AppSubscription GID，仅诊断用 */
  legacySubscriptionId: string | null;
  /** 是否已预约在周期末取消 */
  cancelAtEndOfCycle: boolean;
  currentPeriodStart: Date;
  currentPeriodEnd: Date;
  incrementalScanEnabled: boolean;
}

/** 同步时需要的店铺上下文 */
interface ShopContext {
  id: string;
  shopDomain: string;
  currentPlan: string;
  incrementalScanEnabled: boolean;
  shopifyShopGid: string | null;
}

// ----------------------------------------------------------------------------
// 映射
// ----------------------------------------------------------------------------

/**
 * 解析计费周期窗口。
 *
 * 正常路径直接使用 Partner API 的 currentBillingCycle；
 * 试用期（currentBillingCycle 为 null 且 trialEndsAt 有值）以当前时刻为起点、
 * 试用结束时间为终点；
 * 两者都缺失时（异常响应）保守地按 30 天窗口处理，避免周期字段为空导致后续续发失效。
 */
function resolveBillingWindow(
  subscription: PartnerActiveSubscription,
  now: Date,
): { start: Date; end: Date } {
  const cycle = subscription.currentBillingCycle;

  if (cycle) {
    const start = new Date(cycle.startTime);
    const end = new Date(cycle.endTime);
    if (!Number.isNaN(start.getTime()) && !Number.isNaN(end.getTime())) {
      return { start, end };
    }
  }

  if (isInTrial(subscription) && subscription.trialEndsAt) {
    const trialEnd = new Date(subscription.trialEndsAt);
    if (!Number.isNaN(trialEnd.getTime())) {
      return { start: now, end: trialEnd };
    }
  }

  log.warn(
    { shopGid: subscription.shop.id },
    '订阅缺少 currentBillingCycle，按 30 天窗口兜底',
  );

  const fallbackEnd = new Date(now.getTime());
  fallbackEnd.setUTCDate(fallbackEnd.getUTCDate() + 30);
  return { start: now, end: fallbackEnd };
}

/**
 * 把 Partner API 订阅映射为本地模型。
 *
 * @returns 无法识别计划时返回 null（调用方必须保留本地现状，不得擅自降级）
 */
function mapSubscription(
  subscription: PartnerActiveSubscription,
  shopGid: string,
  appGid: string,
  now: Date,
): MappedSubscription | null {
  const resolved = resolvePlanFromSubscription(subscription);
  if (!resolved) {
    return null;
  }

  const config = getPlanConfig(resolved.planKey);
  const window = resolveBillingWindow(subscription, now);

  return {
    planKey: resolved.planKey,
    interval: resolved.interval,
    // activeSubscription 只返回生效中的合约：周期末预约取消在生效前仍是 ACTIVE
    status: 'ACTIVE',
    externalSubscriptionId: deriveManagedSubscriptionId(shopGid, appGid),
    legacySubscriptionId: subscription.legacySubscriptionId,
    cancelAtEndOfCycle: subscription.cancelAtEndOfCycle,
    currentPeriodStart: window.start,
    currentPeriodEnd: window.end,
    incrementalScanEnabled: config.incrementalScanEnabled,
  };
}

/**
 * 价格对账告警（仅告警、不阻断同步）。
 *
 * 托管定价下价格由 Partner Dashboard 维护，若后台改价而本地配置未同步，
 * 配额会照常发放但收入口径失真。这里在每次同步时对账并输出 warn，
 * 供运营/告警系统捕获。
 */
function warnOnPriceMismatch(
  shopId: string,
  shopDomain: string,
  subscription: PartnerActiveSubscription,
  mapped: MappedSubscription,
): void {
  if (mapped.planKey === 'FREE') return;

  const actualCents = getFlatRateAmountCents(subscription);
  if (actualCents === null) {
    // 阶梯/用量定价无法用单一金额对账，交由业务侧人工核对
    log.warn(
      { shopId, shopDomain, items: subscription.items.map((item) => item.price.__typename) },
      '[price-reconciliation] 订阅含非固定费用项，跳过金额对账',
    );
    return;
  }

  const config = getPlanConfig(mapped.planKey);
  const expectedCents =
    mapped.interval === 'ANNUAL'
      ? config.annualMonthlyPriceCents * 12
      : config.monthlyPriceCents;

  if (actualCents !== expectedCents) {
    log.warn(
      {
        shopId,
        shopDomain,
        handle: subscription.items[0]?.handle,
        interval: mapped.interval,
        expectedCents,
        actualCents,
      },
      '[price-reconciliation] Partner 后台实际订阅价格与本地计划配置不一致，请核对定价配置',
    );
  }
}

// ----------------------------------------------------------------------------
// 状态比较
// ----------------------------------------------------------------------------

/** 判断本地记录与映射结果是否存在需要落库的差异 */
function hasMeaningfulChange(
  existing: {
    status: BillingSubscriptionStatus;
    planCode: string;
    billingInterval: PrismaBillingInterval;
    currentPeriodEnd: Date | null;
    cancelAtEndOfCycle: boolean;
  },
  mapped: MappedSubscription,
): boolean {
  if (existing.status !== mapped.status) return true;
  if (existing.planCode !== mapped.planKey) return true;
  if (existing.billingInterval !== mapped.interval) return true;
  if (existing.cancelAtEndOfCycle !== mapped.cancelAtEndOfCycle) return true;

  // 周期推进（续期）也必须视为变更：否则 monthly/annual 续发的周期窗口永远是旧的
  if (!existing.currentPeriodEnd) return true;
  if (existing.currentPeriodEnd.getTime() !== mapped.currentPeriodEnd.getTime()) return true;

  return false;
}

// ----------------------------------------------------------------------------
// 核心服务
// ----------------------------------------------------------------------------

/**
 * 从 Shopify 同步订阅状态到本地。
 *
 * ### 流程
 * 1. 查找 shop（含已缓存的店铺 GID）
 * 2. 通过计费适配器查询 Partner API activeSubscription
 * 3. 无订阅 → 本地回落 FREE；有订阅 → 按 handle 映射计划与周期
 * 4. 与本地 ACTIVE 记录比对，无变化直接返回（幂等）
 * 5. 有变化 → 更新同一条记录（主键稳定）或停用旧记录后新建
 * 6. 双写 shop.currentPlan / incrementalScanEnabled
 *
 * @param shopDomain 店铺域名
 * @param adapter    可选计费适配器（默认使用工厂单例）
 * @param client     可选 PrismaClient（默认使用全局单例）
 */
export async function syncSubscriptionFromShopify(
  shopDomain: string,
  adapter?: ManagedPricingAdapter,
  client?: PrismaClient,
): Promise<SyncSubscriptionResult> {
  if (!shopDomain) {
    throw new Error('[subscription-service] shopDomain 不能为空');
  }

  const db = client ?? (await import('../../db/prisma.server.js')).default;
  const billingAdapter = adapter ?? getManagedPricingAdapter();

  // ---- 1. 查找 shop ----
  const shop = await db.shop.findUnique({
    where: { shopDomain },
    select: {
      id: true,
      shopDomain: true,
      currentPlan: true,
      incrementalScanEnabled: true,
      shopifyShopGid: true,
    },
  });

  if (!shop) {
    throw new Error(`[subscription-service] Shop not found: ${shopDomain}`);
  }

  log.info({ shopId: shop.id, shopDomain }, '开始从 Partner API 同步订阅状态');

  // ---- 2. 查询托管定价订阅 ----
  const result = await billingAdapter.getActiveSubscription({ shopDomain });

  if (!result.success) {
    // 查询失败绝不能当成「无订阅」：否则一次接口抖动就会把付费店铺降级为 Free
    throw new Error(
      `[subscription-service] 查询 Partner API 订阅失败（${result.errorCode}）: ${result.errorMessage}`,
    );
  }

  const now = new Date();

  // ---- 3a. 无订阅：本地回落 FREE ----
  if (!result.subscription) {
    log.info({ shopId: shop.id, shopDomain }, 'Partner API 无生效订阅，本地回落 Free');
    return await syncFreeState(shop, db, now);
  }

  // ---- 3b. 有订阅：映射 ----
  const mapped = mapSubscription(
    result.subscription,
    result.shopGid,
    result.appGid,
    now,
  );

  if (!mapped) {
    // 计划 handle 未识别：保留本地状态，交由人工补充 managed-pricing 映射表
    log.error(
      {
        shopId: shop.id,
        shopDomain,
        billingPeriod: result.subscription.billingPeriod,
        handles: result.subscription.items.map((item) => item.handle),
      },
      '无法把订阅项 handle 映射到本地计划，保持本地现状（请检查 managed-pricing 的 handle 映射表）',
    );

    return await readLocalActiveState(shop.id, db);
  }

  warnOnPriceMismatch(shop.id, shopDomain, result.subscription, mapped);

  if (result.subscription.pendingUpdate) {
    log.info(
      {
        shopId: shop.id,
        shopDomain,
        pendingHandles: result.subscription.pendingUpdate.items.map((item) => item.handle),
        pendingBillingPeriod: result.subscription.pendingUpdate.billingPeriod,
      },
      '商家存在下一周期待生效变更',
    );
  }

  // 账期末的降级/取消真正生效时，Shopify 不会再发 APP_SUBSCRIPTIONS_UPDATE，
  // 只能主动复查。这里为「已预约周期末取消」或「存在待生效变更」的订阅
  // 排一个「周期末 + 60s」的一次性同步任务，把收回延迟从最长 6 小时压到分钟级。
  // 只定闹钟、不推断下一周期套餐，套餐仍然只由 activeSubscription 决定。
  if (mapped.cancelAtEndOfCycle || result.subscription.pendingUpdate) {
    await schedulePeriodEndRecheck({
      shopDomain,
      currentPeriodEnd: mapped.currentPeriodEnd,
      reason: mapped.cancelAtEndOfCycle ? 'cancel-at-end-of-cycle' : 'pending-update',
    });
  }

  log.info(
    {
      shopId: shop.id,
      externalId: mapped.externalSubscriptionId,
      planKey: mapped.planKey,
      interval: mapped.interval,
      periodEnd: mapped.currentPeriodEnd,
      cancelAtEndOfCycle: mapped.cancelAtEndOfCycle,
    },
    'Partner 订阅映射完成',
  );

  // ---- 4. 与本地记录比对（先按派生主键找，避免唯一约束冲突） ----
  // 为什么先按 externalSubscriptionId 查：同一店铺可能经历
  // 「付费 → 取消回 Free → 再次订阅」，此时旧记录仍是 CANCELED 但已占用该主键，
  // 直接 create 会触发唯一约束；复用旧记录才能保持订阅历史连续。
  const contract = await db.billingSubscription.findUnique({
    where: { externalSubscriptionId: mapped.externalSubscriptionId },
    select: {
      id: true,
      status: true,
      planCode: true,
      billingInterval: true,
      currentPeriodEnd: true,
      cancelAtEndOfCycle: true,
    },
  });

  if (contract && !hasMeaningfulChange(contract, mapped)) {
    log.info(
      { shopId: shop.id, subscriptionId: contract.id },
      '订阅已存在且状态一致，跳过（幂等）',
    );

    // shop 上的冗余字段可能因历史数据未同步，兜底对齐一次（幂等写）
    await alignShop(shop, mapped, db);

    return {
      shopId: shop.id,
      created: false,
      changed: false,
      subscriptionId: contract.id,
      planCode: mapped.planKey,
      status: mapped.status,
    };
  }

  // ---- 5. 落库 ----
  const activeRecord = await db.billingSubscription.findFirst({
    where: { shopId: shop.id, status: 'ACTIVE' },
    select: { id: true, externalSubscriptionId: true },
  });

  // 可复用记录：已存在的同一合约记录，或尚未绑定合约主键的 Free 占位记录
  const reusableId =
    contract?.id ??
    (activeRecord !== null && activeRecord.externalSubscriptionId === null
      ? activeRecord.id
      : null);

  const subscriptionId = await db.$transaction(async (tx) => {
    if (reusableId !== null) {
      await tx.billingSubscription.update({
        where: { id: reusableId },
        data: {
          planCode: mapped.planKey,
          billingInterval: mapped.interval,
          status: mapped.status,
          externalSubscriptionId: mapped.externalSubscriptionId,
          legacySubscriptionId: mapped.legacySubscriptionId,
          cancelAtEndOfCycle: mapped.cancelAtEndOfCycle,
          currentPeriodStart: mapped.currentPeriodStart,
          currentPeriodEnd: mapped.currentPeriodEnd,
          incrementalScanEnabled: mapped.incrementalScanEnabled,
          canceledAt: null,
        },
      });
      return reusableId;
    }

    // 不同合约（如从旧 Billing API 订阅迁移到托管定价）：停用旧记录后新建
    await tx.billingSubscription.updateMany({
      where: { shopId: shop.id, status: 'ACTIVE' },
      data: { status: 'CANCELED', canceledAt: now },
    });

    const created = await tx.billingSubscription.create({
      data: {
        shopId: shop.id,
        planCode: mapped.planKey,
        billingInterval: mapped.interval,
        status: mapped.status,
        externalSubscriptionId: mapped.externalSubscriptionId,
        legacySubscriptionId: mapped.legacySubscriptionId,
        cancelAtEndOfCycle: mapped.cancelAtEndOfCycle,
        currentPeriodStart: mapped.currentPeriodStart,
        currentPeriodEnd: mapped.currentPeriodEnd,
        incrementalScanEnabled: mapped.incrementalScanEnabled,
        activatedAt: now,
      },
      select: { id: true },
    });

    return created.id;
  });

  await alignShop(shop, mapped, db);

  log.info(
    {
      shopId: shop.id,
      subscriptionId,
      planKey: mapped.planKey,
      interval: mapped.interval,
      updatedInPlace: reusableId !== null,
    },
    reusableId !== null
      ? '订阅条款已更新（同一合约换档/续期）'
      : '新订阅创建完成，旧订阅已停用',
  );

  return {
    shopId: shop.id,
    created: reusableId === null,
    changed: true,
    subscriptionId,
    planCode: mapped.planKey,
    status: mapped.status,
  };
}

// ----------------------------------------------------------------------------
// 内部辅助
// ----------------------------------------------------------------------------

/** 把 shop 上的冗余计划字段对齐到订阅状态（幂等） */
async function alignShop(
  shop: ShopContext,
  mapped: MappedSubscription,
  db: PrismaClient,
): Promise<void> {
  if (
    shop.currentPlan === mapped.planKey &&
    shop.incrementalScanEnabled === mapped.incrementalScanEnabled
  ) {
    return;
  }

  await db.shop.update({
    where: { id: shop.id },
    data: {
      currentPlan: mapped.planKey,
      incrementalScanEnabled: mapped.incrementalScanEnabled,
    },
  });
}

/** 读取本地 ACTIVE 订阅状态（用于无法映射/无需变更时返回） */
async function readLocalActiveState(
  shopId: string,
  db: PrismaClient,
): Promise<SyncSubscriptionResult> {
  const localActive = await db.billingSubscription.findFirst({
    where: { shopId, status: 'ACTIVE' },
    select: { id: true, planCode: true, status: true },
  });

  return {
    shopId,
    created: false,
    changed: false,
    subscriptionId: localActive?.id ?? '',
    planCode: (localActive?.planCode as PlanKey) ?? 'FREE',
    status: localActive?.status ?? 'ACTIVE',
  };
}

/**
 * 无生效订阅时的本地收敛：确保存在一条 ACTIVE 的 FREE 记录。
 *
 * 托管定价下 activeSubscription 为 null 表示「没有任何生效合约」，
 * 必须真正回落 Free，否则商家取消订阅后仍会保留付费配额。
 *
 * ### 保护条件
 * 若本地付费订阅的 currentPeriodEnd 尚未到期，则不做降级：
 * - 托管定价的取消通常在周期末生效，合约期内商家仍应享有权益；
 * - 商家刚在方案页完成支付时，Shopify 侧写入可能有秒级延迟，此时读到的
 *   null 并不代表没有订阅，贸然降级会造成付费用户被瞬间降权。
 * 真正的降级发生在周期结束后（下一次同步时 currentPeriodEnd 已过期）。
 */
async function syncFreeState(
  shop: ShopContext,
  db: PrismaClient,
  now: Date,
): Promise<SyncSubscriptionResult> {
  const active = await db.billingSubscription.findFirst({
    where: { shopId: shop.id, status: 'ACTIVE' },
    select: { id: true, planCode: true, status: true, currentPeriodEnd: true },
  });

  // 已经是 Free：无需变更
  if (active && active.planCode === 'FREE') {
    if (shop.currentPlan !== 'FREE') {
      await db.shop.update({
        where: { id: shop.id },
        data: { currentPlan: 'FREE', incrementalScanEnabled: false },
      });
    }

    return {
      shopId: shop.id,
      created: false,
      changed: false,
      subscriptionId: active.id,
      planCode: 'FREE',
      status: 'ACTIVE',
    };
  }

  // 付费周期未结束：保留现状，等待周期结束或下一次同步
  if (active && active.currentPeriodEnd && active.currentPeriodEnd > now) {
    log.info(
      {
        shopId: shop.id,
        planCode: active.planCode,
        currentPeriodEnd: active.currentPeriodEnd,
      },
      'Partner API 暂无订阅，但本地付费周期未结束，保留现有权益',
    );

    return {
      shopId: shop.id,
      created: false,
      changed: false,
      subscriptionId: active.id,
      planCode: active.planCode as PlanKey,
      status: 'ACTIVE',
    };
  }

  const freeConfig = getPlanConfig('FREE');

  const subscriptionId = await db.$transaction(async (tx) => {
    await tx.billingSubscription.updateMany({
      where: { shopId: shop.id, status: 'ACTIVE' },
      data: { status: 'CANCELED', canceledAt: now },
    });

    const created = await tx.billingSubscription.create({
      data: {
        shopId: shop.id,
        planCode: 'FREE',
        billingInterval: 'NONE',
        status: 'ACTIVE',
        cancelAtEndOfCycle: false,
        incrementalScanEnabled: freeConfig.incrementalScanEnabled,
        activatedAt: now,
      },
      select: { id: true },
    });

    return created.id;
  });

  await db.shop.update({
    where: { id: shop.id },
    data: { currentPlan: 'FREE', incrementalScanEnabled: false },
  });

  log.info(
    { shopId: shop.id, subscriptionId, previousPlan: active?.planCode ?? shop.currentPlan },
    '订阅已结束，本地回落 Free',
  );

  return {
    shopId: shop.id,
    created: true,
    changed: true,
    subscriptionId,
    planCode: 'FREE',
    status: 'ACTIVE',
  };
}

/**
 * 计算某订阅在当前周期应得的 included 额度（导出给对账/运维脚本使用）。
 * 仅作只读换算，不触发发放。
 */
export function getIncludedCreditsForMapped(
  mapped: Pick<MappedSubscription, 'planKey' | 'interval'>,
): number {
  if (mapped.interval === 'NONE') {
    return getIncludedCredits(mapped.planKey, 'MONTHLY');
  }
  return getIncludedCredits(mapped.planKey, mapped.interval);
}
