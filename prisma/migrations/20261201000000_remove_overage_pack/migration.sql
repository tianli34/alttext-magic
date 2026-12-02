-- Migration: remove_overage_pack
-- Purpose: 移除超额包（Overage Pack）整条数据链路。
--
-- 背景：应用已切换到 Shopify 托管定价（App Pricing），该模式只允许 recurring / usage
--       两类收费，appSubscriptionCreate 与 appPurchaseOneTimeCreate 均被禁用。
--       超额包链路（发起 → 确认 → 发放 bucket）完全建立在 appPurchaseOneTimeCreate
--       之上，因此整体下线。
--
-- 保留项（见交接文档 D2 决策）：
--   * "CreditBucketType" 的 'OVERAGE_PACK' 枚举值保留 —— PostgreSQL 删除枚举值需重建
--     类型，Prisma 无法直接 migrate；代码侧不再写入、不再计入余额汇总。
--   * "BillingLedgerEntryType" 的 'OVERAGE_PURCHASED' / 'OVERAGE_REFUNDED' 同理保留。
--
-- 执行前置检查（非 0 行需先 pg_dump 备份，应用未上线，预期为 0）：
--   SELECT count(*) FROM overage_pack_purchase;

-- 1. 断开关联：列删除会连带删除对应索引与外键约束
ALTER TABLE "credit_bucket" DROP COLUMN "overage_pack_purchase_id";

ALTER TABLE "billing_ledger" DROP COLUMN "overage_pack_purchase_id";

-- 2. 删除购买记录表
DROP TABLE "overage_pack_purchase";

-- 3. 删除购买状态枚举（仅被上述表使用）
DROP TYPE "OveragePackPurchaseStatus";
