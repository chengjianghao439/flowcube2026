-- 打印任务新增「待手动打印」态（status=4）：
-- 所有原自动打印路径改为落 status=4（桌面客户端只领取 status=0，不会自动出纸），
-- 操作员点击「打印」释放为 status=0，忘记点击也可在补打中心查到。
-- 本迁移将幂等保护生成列 idem_scope_live_guard 从 status IN (0,1,2) 幂等扩展到 IN (0,1,2,4)。

SET @needs_guard_upgrade := (
  SELECT COUNT(*)
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'print_jobs'
    AND COLUMN_NAME = 'idem_scope_live_guard'
    AND IFNULL(GENERATION_EXPRESSION, '') NOT LIKE '%4%'
);

SET @has_live_idx := (
  SELECT COUNT(*)
  FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'print_jobs'
    AND INDEX_NAME = 'uk_print_jobs_idem_scope_live'
);

SET @ddl_drop_idx := IF(
  @needs_guard_upgrade > 0 AND @has_live_idx > 0,
  'ALTER TABLE `print_jobs` DROP INDEX `uk_print_jobs_idem_scope_live`',
  'SELECT 1'
);
PREPARE stmt FROM @ddl_drop_idx;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @ddl_mod_col := IF(
  @needs_guard_upgrade > 0,
  'ALTER TABLE `print_jobs` MODIFY COLUMN `idem_scope_live_guard` TINYINT GENERATED ALWAYS AS (CASE WHEN `job_unique_key` IS NOT NULL AND `status` IN (0, 1, 2, 4) THEN 1 ELSE NULL END) STORED COMMENT ''打印幂等保护列：待打/打印中/完成/待手动打印=1，失败=NULL''',
  'SELECT 1'
);
PREPARE stmt FROM @ddl_mod_col;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @has_live_idx_after := (
  SELECT COUNT(*)
  FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'print_jobs'
    AND INDEX_NAME = 'uk_print_jobs_idem_scope_live'
);

SET @ddl_add_idx := IF(
  @has_live_idx_after = 0,
  'ALTER TABLE `print_jobs` ADD UNIQUE KEY `uk_print_jobs_idem_scope_live` (`job_unique_key`, `idem_scope_warehouse_key`, `idem_scope_job_type_key`, `idem_scope_live_guard`)',
  'SELECT 1'
);
PREPARE stmt FROM @ddl_add_idx;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
