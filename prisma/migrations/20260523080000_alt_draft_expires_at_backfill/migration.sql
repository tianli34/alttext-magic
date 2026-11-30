-- Task 9.10: alt_draft.expires_at 历史数据回填
-- 安全网：若存在 expires_at 为 NULL 的历史行，统一回填为 created_at + 30 天。
-- 当前 schema 中 expires_at 已为 NOT NULL，此 UPDATE 在正常情况下为 no-op。
UPDATE alt_draft
SET expires_at = created_at + INTERVAL '30 days'
WHERE expires_at IS NULL;
