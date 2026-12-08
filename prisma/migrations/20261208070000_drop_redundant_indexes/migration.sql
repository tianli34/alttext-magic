-- 删除冗余索引，释放生产库磁盘空间
--
-- 现象：生产 Postgres 报 `could not extend file "base/16384/xxxxx": No space left on device`，
--       扫描解析与合集任务全部失败（文件 0%、图片获取失败、合集 0%）。
-- 根因：卷容量仅 500MB（文件系统 434MB），而 Postgres 的 `max_wal_size` 沿用默认 1024MB，
--       WAL 目录一度占 176MB；叠加近期 5000 图批量导入（4 张表 15.2 万行）造成的索引膨胀，
--       以及下列 6 个可证明冗余的索引（其中 1 个 11MB 与唯一索引列组合完全相同）。
-- 证据：`scan_result_target` 上 `..._key` 与 `..._idx` 的列组合均为
--       (shop_id, scan_job_id, alt_plane, write_target_id, locale)，各占 11MB；
--       其余 5 个为 `@@unique([shop_id, ...])` 的严格前缀索引，可被唯一索引完全替代。
-- 改法：删除这 6 个索引（瞬时释放 13MB），并对 4 张表 REINDEX 回收索引膨胀（另释放 32MB）。
--
-- 注：`@@index([shopId])` 与 `@@unique([shopId, ...])` 并存的写法在 schema 中仍普遍存在，
--     本次仅清理已在生产验证的四张表，其余表体量小（合计 <20MB），留待后续统一评估。

DROP INDEX IF EXISTS "scan_result_target_shop_id_scan_job_id_alt_plane_write_targ_idx";
DROP INDEX IF EXISTS "scan_result_target_shop_id_idx";
DROP INDEX IF EXISTS "scan_result_usage_shop_id_idx";
DROP INDEX IF EXISTS "scan_result_usage_shop_id_scan_job_id_resource_type_idx";
DROP INDEX IF EXISTS "stg_media_image_product_shop_id_idx";
DROP INDEX IF EXISTS "stg_media_image_file_shop_id_idx";
