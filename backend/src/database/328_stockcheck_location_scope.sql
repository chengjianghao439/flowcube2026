-- 迁移 328：按库位盘点与抓串位货（幂等可执行，无触发器/函数）
-- 1. inventory_checks 新增 scope_location_ids_json（按库位抽盘的目标库位 ID 列表）
-- 2. inventory_check_item_containers 新增 scanned_location_id / expected_location_id / location_mismatch 及串位索引

SET @s := (SELECT IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inventory_checks' AND COLUMN_NAME = 'scope_location_ids_json') = 0,
  'ALTER TABLE `inventory_checks` ADD COLUMN `scope_location_ids_json` JSON NULL COMMENT ''按库位盘点时的目标库位 ID 数组'' AFTER `scope_value`',
  'SELECT 1'
));
PREPARE stmt FROM @s; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @s := (SELECT IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inventory_check_item_containers' AND COLUMN_NAME = 'scanned_location_id') = 0,
  'ALTER TABLE `inventory_check_item_containers` ADD COLUMN `scanned_location_id` BIGINT UNSIGNED NULL COMMENT ''PDA 扫码盘点时实际扫到的库位 ID'' AFTER `counted_qty`',
  'SELECT 1'
));
PREPARE stmt FROM @s; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @s := (SELECT IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inventory_check_item_containers' AND COLUMN_NAME = 'expected_location_id') = 0,
  'ALTER TABLE `inventory_check_item_containers` ADD COLUMN `expected_location_id` BIGINT UNSIGNED NULL COMMENT ''扫码时系统记录的库位 ID'' AFTER `scanned_location_id`',
  'SELECT 1'
));
PREPARE stmt FROM @s; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @s := (SELECT IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inventory_check_item_containers' AND COLUMN_NAME = 'location_mismatch') = 0,
  'ALTER TABLE `inventory_check_item_containers` ADD COLUMN `location_mismatch` TINYINT(1) NOT NULL DEFAULT 0 COMMENT ''是否串位（1=实际库位与系统库位不一致）'' AFTER `expected_location_id`',
  'SELECT 1'
));
PREPARE stmt FROM @s; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @s := (SELECT IF(
  (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inventory_check_item_containers' AND INDEX_NAME = 'idx_icic_mismatch') = 0,
  'ALTER TABLE `inventory_check_item_containers` ADD INDEX `idx_icic_mismatch` (`location_mismatch`, `check_item_id`)',
  'SELECT 1'
));
PREPARE stmt FROM @s; EXECUTE stmt; DEALLOCATE PREPARE stmt;
