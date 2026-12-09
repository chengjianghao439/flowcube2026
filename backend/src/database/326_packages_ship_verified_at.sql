-- 迁移 326：packages 表新增出库逐箱核对落库字段（ship_verified_at / ship_verified_by），幂等可执行。

SET @s := (SELECT IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'packages' AND COLUMN_NAME = 'ship_verified_at') = 0,
  'ALTER TABLE `packages` ADD COLUMN `ship_verified_at` DATETIME NULL COMMENT ''PDA 出库逐箱扫码核对时间''',
  'SELECT 1'
));
PREPARE stmt FROM @s; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @s := (SELECT IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'packages' AND COLUMN_NAME = 'ship_verified_by') = 0,
  'ALTER TABLE `packages` ADD COLUMN `ship_verified_by` BIGINT UNSIGNED NULL COMMENT ''PDA 出库逐箱扫码核对人ID'' AFTER `ship_verified_at`',
  'SELECT 1'
));
PREPARE stmt FROM @s; EXECUTE stmt; DEALLOCATE PREPARE stmt;
