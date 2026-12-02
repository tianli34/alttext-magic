import { createLogger } from '../../utils/logger.js';
import { getOfflineAccessTokenByDomain } from '../../shopify/offline-admin.server.js';
import { getPlanConfig } from './plan-config.js';
import { ANNUAL_TOTAL_PRICE_CENTS } from '../../config/plans.js';
// ----------------------------------------------------------------------------
// Logger
// ----------------------------------------------------------------------------
const log = createLogger({ module: 'plan-change-service' });
/**
 * 计划变更业务错误。
 *
 * 背景：路由层原先把所有异常折叠成 500 "Internal server error"，
 * 商家只看到一句无信息量的报错，排查者也拿不到 Shopify 返回的真实原因
 * （userErrors 文本 / 令牌失效原因）。这里把可预期失败连同原始原因一起携带出来，
 * 由路由层决定状态码并直接展示 message。
 */
export class PlanChangeError extends Error {
    /** 失败分类 */
    code;
    /** 底层原始错误（Shopify 错误码 / 异常对象），仅用于日志 */
    detail;
    constructor(code, message, detail) {
        super(message);
        this.name = 'PlanChangeError';
        this.code = code;
        this.detail = detail;
    }
}
// ----------------------------------------------------------------------------
// 授权令牌获取
// ----------------------------------------------------------------------------
/**
 * 获取店铺 Offline Admin Token，并把失败统一转为 PlanChangeError。
 *
 * 背景：`unauthenticated.admin()` 在 Offline 会话缺失 / 过期且无法续期时会抛错；
 * 原实现让该异常直接冒泡到路由的兜底 catch，最终只剩 500 "Internal server error"，
 * 无法区分「授权失效」和「Shopify 拒绝收费」两类完全不同的问题。
 *
 * @param shopDomain 店铺域名
 * @param shopId     店铺内部 ID（仅用于日志）
 * @param scene      调用场景（仅用于日志）
 */
async function acquireOfflineAccessToken(shopDomain, shopId, scene) {
    try {
        return await getOfflineAccessTokenByDomain(shopDomain);
    }
    catch (error) {
        log.error({ shopId, shopDomain, scene, err: error }, '获取店铺 Offline 授权失败');
        throw new PlanChangeError('SHOPIFY_UNAVAILABLE', '未能获取店铺授权（Offline 令牌失效或无法续期），请重新打开应用后重试', error);
    }
}
// ----------------------------------------------------------------------------
// 付费计划变更
// ----------------------------------------------------------------------------
/**
 * 处理付费计划变更（升级/切换）。
 * 调用 Shopify Billing API 创建订阅确认链接。
 *
 * @param params   变更参数
 * @param adapter  BillingAdapter 实例
 */
export async function changePlanToPaid(params, adapter) {
    const { shopId, shopDomain, planKey, interval, returnUrl, } = params;
    const accessToken = await acquireOfflineAccessToken(shopDomain, shopId, 'change-plan-to-paid');
    // 获取计划配置
    const config = getPlanConfig(planKey);
    // 根据计费周期确定价格
    const isAnnual = interval === 'ANNUAL';
    const priceCents = isAnnual
        ? ANNUAL_TOTAL_PRICE_CENTS[planKey]
        : config.monthlyPriceCents;
    // Shopify 侧的计费周期映射
    const shopifyInterval = isAnnual ? 'ANNUAL' : 'EVERY_30_DAYS';
    // 显示名称，如 "Starter Monthly"
    const planName = `${config.displayName} ${isAnnual ? 'Annual' : 'Monthly'}`;
    log.info({ shopId, planKey, interval, priceCents }, '创建付费计划订阅');
    const result = await adapter.createAppSubscription({
        shop: shopDomain,
        accessToken,
        planKey,
        interval,
        returnUrl,
        planName,
        priceCents,
        shopifyInterval,
    });
    if (!result.success || !result.confirmationUrl) {
        const errMsg = result.errorMessage ?? 'Unknown billing error';
        const errCode = result.errorCode ?? 'UNKNOWN';
        log.error({ shopId, planKey, errCode, errMsg }, '创建 Shopify 订阅失败');
        // USER_ERROR 是 Shopify 明确拒绝（价格/币种/店铺状态等业务原因），原因文本对商家有意义；
        // 其余（无错误码 → 适配器内部异常：网络 / 401 / 5xx）归为接口不可用。
        const isRejected = errCode === 'USER_ERROR';
        throw new PlanChangeError(isRejected ? 'SHOPIFY_CHARGE_REJECTED' : 'SHOPIFY_UNAVAILABLE', isRejected
            ? `Shopify 拒绝创建订阅：${errMsg}`
            : `Shopify 订阅接口调用失败：${errMsg}`, { errCode, errMsg });
    }
    log.info({ shopId, planKey, confirmationUrl: result.confirmationUrl }, '订阅确认链接创建成功');
    return {
        confirmationUrl: result.confirmationUrl,
        subscriptionId: result.subscriptionId ?? '',
    };
}
// ----------------------------------------------------------------------------
// Free 降级
// ----------------------------------------------------------------------------
/**
 * 处理降级到 Free 计划。
 * 1. 查询 Shopify 侧活跃订阅，逐个取消
 * 2. 将本地 billing_subscription 标记为 CANCELED
 * 3. 创建新的 FREE 订阅
 * 4. 更新 shop.currentPlan → FREE
 *
 * @param params   降级参数
 * @param adapter  BillingAdapter 实例
 * @param client   PrismaClient 实例
 */
export async function changePlanToFree(params, adapter, client) {
    const { shopId, shopDomain, } = params;
    const accessToken = await acquireOfflineAccessToken(shopDomain, shopId, 'change-plan-to-free');
    log.info({ shopId }, '开始降级到 Free 计划');
    // ---- 1. 查询 Shopify 侧活跃订阅并取消 ----
    const subsResult = await adapter.getCurrentAppSubscriptions({
        shop: shopDomain,
        accessToken,
    });
    let cancelledSubscription = false;
    if (subsResult.success && subsResult.subscriptions.length > 0) {
        for (const sub of subsResult.subscriptions) {
            if (sub.status === 'ACTIVE') {
                log.info({ shopId, subscriptionId: sub.id }, '取消活跃 Shopify 订阅');
                const cancelResult = await adapter.cancelAppSubscription({
                    shop: shopDomain,
                    accessToken,
                    subscriptionId: sub.id,
                });
                if (cancelResult.success) {
                    cancelledSubscription = true;
                }
                else {
                    log.warn({ shopId, subscriptionId: sub.id, error: cancelResult.errorMessage }, '取消 Shopify 订阅失败，继续本地降级');
                }
            }
        }
    }
    // ---- 2. 本地数据库操作（事务） ----
    const now = new Date();
    const freeConfig = getPlanConfig('FREE');
    const freeSubscriptionId = await client.$transaction(async (tx) => {
        // 2a. 将当前活跃订阅标记为 CANCELED
        const activeSubs = await tx.billingSubscription.findMany({
            where: { shopId, status: 'ACTIVE' },
            select: { id: true },
        });
        for (const sub of activeSubs) {
            await tx.billingSubscription.update({
                where: { id: sub.id },
                data: {
                    status: 'CANCELED',
                    canceledAt: now,
                },
            });
        }
        // 2b. 创建新的 FREE 订阅
        const newFreeSub = await tx.billingSubscription.create({
            data: {
                shopId,
                planCode: 'FREE',
                billingInterval: 'NONE',
                status: 'ACTIVE',
                incrementalScanEnabled: freeConfig.incrementalScanEnabled,
                activatedAt: now,
            },
            select: { id: true },
        });
        // 2c. 更新 shop 的 currentPlan + 关闭增量扫描
        await tx.shop.update({
            where: { id: shopId },
            data: { currentPlan: 'FREE', incrementalScanEnabled: false },
        });
        return newFreeSub.id;
    });
    log.info({ shopId, cancelledSubscription }, '降级到 Free 计划完成');
    return { cancelledSubscription, subscriptionId: freeSubscriptionId };
}
