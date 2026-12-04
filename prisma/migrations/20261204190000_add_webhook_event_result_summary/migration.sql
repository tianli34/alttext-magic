-- AlterTable: webhook_events 新增 result_summary
-- 用于记录单次增量扫描的成果摘要（新增图片数 / 本次同步图片总数），
-- 支撑 Dashboard「增量扫描状态反馈」卡片展示"发现 N 张新图片"。
-- 仅 PROCESSED 事件写入；历史事件为 NULL，聚合时按 0 处理。
ALTER TABLE "webhook_events" ADD COLUMN "result_summary" JSONB;
