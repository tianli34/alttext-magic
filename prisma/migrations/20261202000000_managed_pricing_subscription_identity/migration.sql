-- Migration: managed_pricing_subscription_identity
-- Purpose: 适配 Shopify App Pricing（托管定价）的订阅身份与状态字段。
--
-- 背景：
--   后台定价已切换到托管定价，订阅由 Shopify 在托管方案页创建，应用不再调用
--   appSubscriptionCreate。订阅状态的唯一权威来源是 Partner API 的
--   `activeSubscription(appId, shopId)`，其中 shopId 为店铺 GID。
--
-- 变更明细：
--   1. shops.shopify_shop_gid：缓存店铺 GID，避免每次同步都调用 Admin API。
--      唯一索引允许多个 NULL（仅未回填的老店铺为 NULL）。
--   2. billing_subscription.legacy_subscription_id：Partner API 返回的
--      legacy AppSubscription GID，仅迁移自 Billing API 的订阅才有值，
--      只作诊断，不作主键（Shopify 明确该字段长期可能移除）。
--   3. billing_subscription.cancel_at_end_of_cycle：Partner API 的
--      cancelAtEndOfCycle，表示商家已预约在周期末取消。
--
-- 兼容性：全部为可空列或带默认值的非空列，对存量数据无破坏，无需回填。

ALTER TABLE "shops"
  ADD COLUMN "shopify_shop_gid" TEXT;

CREATE UNIQUE INDEX "shops_shopify_shop_gid_key"
  ON "shops" ("shopify_shop_gid");

ALTER TABLE "billing_subscription"
  ADD COLUMN "legacy_subscription_id" TEXT,
  ADD COLUMN "cancel_at_end_of_cycle" BOOLEAN NOT NULL DEFAULT false;
