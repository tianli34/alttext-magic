/**
 * File: server/shopify/billing-adapter.ts
 * Purpose: 托管定价计费适配器工厂入口。
 *          通过 BILLING_ADAPTER 环境变量切换真实/fake 实现。
 *
 * 用法：
 *   import { getManagedPricingAdapter } from '../shopify/billing-adapter';
 *   const adapter = getManagedPricingAdapter();
 *   const result = await adapter.getActiveSubscription({ shopDomain });
 */

import type { BillingAdapterType, ManagedPricingAdapter } from './billing-adapter.types.js';
import { FakeBillingAdapter } from './billing-adapter.fake.js';
import { ShopifyManagedPricingAdapter } from './billing-adapter.server.js';

// ----------------------------------------------------------------------------
// 单例缓存
// ----------------------------------------------------------------------------

let _fakeInstance: FakeBillingAdapter | undefined;
let _shopifyInstance: ShopifyManagedPricingAdapter | undefined;

// ----------------------------------------------------------------------------
// Adapter 类型判断
// ----------------------------------------------------------------------------

/**
 * 读取 BILLING_ADAPTER 环境变量，默认为 `fake`。
 * 允许值：`shopify` | `fake`
 *
 * 生产环境防呆：即使 env 校验被绕过（如进程直接改写 process.env），
 * 运行时也拒绝在 production 下落到 fake 适配器 —— 否则订阅状态会永远读不到，
 * 表现为所有店铺静默退回 Free。
 */
export function getBillingAdapterType(): BillingAdapterType {
  const value = (process.env.BILLING_ADAPTER ?? 'fake').toLowerCase();
  if (value === 'shopify') return 'shopify';

  if (process.env.NODE_ENV === 'production') {
    throw new Error(
      '[billing-adapter] 生产环境禁止使用 fake 计费适配器：请设置 BILLING_ADAPTER=shopify',
    );
  }
  return 'fake';
}

// ----------------------------------------------------------------------------
// 工厂函数
// ----------------------------------------------------------------------------

/**
 * 获取托管定价计费适配器单例。
 * - `BILLING_ADAPTER=shopify` → Partner API activeSubscription
 * - `BILLING_ADAPTER=fake`    → Fake 实现（默认）
 *
 * @param forceType 强制指定类型，覆盖环境变量（仅用于测试）
 */
export function getManagedPricingAdapter(forceType?: BillingAdapterType): ManagedPricingAdapter {
  const type = forceType ?? getBillingAdapterType();

  if (type === 'shopify') {
    if (!_shopifyInstance) {
      _shopifyInstance = new ShopifyManagedPricingAdapter();
    }
    return _shopifyInstance;
  }

  if (!_fakeInstance) {
    _fakeInstance = new FakeBillingAdapter();
  }
  return _fakeInstance;
}

/**
 * 获取 Fake 适配器实例（测试/联调脚本需要调用 setSubscription 等辅助方法）。
 * 非 fake 模式下返回 null。
 */
export function getFakeBillingAdapter(): FakeBillingAdapter | null {
  const type = getBillingAdapterType();
  if (type !== 'fake') return null;
  return getManagedPricingAdapter('fake') as FakeBillingAdapter;
}

/**
 * 重置单例缓存（仅用于测试）。
 */
export function resetBillingAdapterSingleton(): void {
  _fakeInstance = undefined;
  _shopifyInstance = undefined;
}
