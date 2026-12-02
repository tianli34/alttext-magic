-- AlterTable
-- 进店复查节流字段：记录「商家打开应用」触发订阅复查的时间，
-- 避免每个 loader 都打 Partner API（限流 4 req/s）。
ALTER TABLE "shops" ADD COLUMN "billing_last_synced_at" TIMESTAMPTZ(3);
