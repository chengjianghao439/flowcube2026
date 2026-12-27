-- 迁移 358：销售单增加计划发货日期（ship_date），新建默认当天（幂等）
SET @sql = IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sale_orders' AND COLUMN_NAME = 'ship_date') = 0,
  'ALTER TABLE `sale_orders` ADD COLUMN `ship_date` DATE NULL COMMENT ''计划发货日期（YYYY-MM-DD，新建默认当天）'' AFTER `sale_date`',
  'SELECT 1'
);
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
