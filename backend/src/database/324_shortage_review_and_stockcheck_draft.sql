-- 迁移 324：拣货异常审查专用页与盘点任务草稿（幂等）
-- 1. warehouse_task_shortages 补齐关联盘点单号/ID 字段与索引（保留旧列不删字段）
-- 2. inventory_checks 补齐 source_type 来源标记（支持 status=0 草稿盘点单）
-- 3. 清除历史可能残留的 warehouse_tasks.shortage_reported_at 挂起位（报缺仅做记录，不影响订单执行）

SET @s := (SELECT IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'warehouse_task_shortages' AND COLUMN_NAME = 'stockcheck_id') = 0,
  'ALTER TABLE `warehouse_task_shortages` ADD COLUMN `stockcheck_id` INT DEFAULT NULL COMMENT ''转为盘点任务草稿后的盘点单 ID'' AFTER `resolution_remark`',
  'SELECT 1'
));
PREPARE stmt FROM @s; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @s := (SELECT IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'warehouse_task_shortages' AND COLUMN_NAME = 'stockcheck_no') = 0,
  'ALTER TABLE `warehouse_task_shortages` ADD COLUMN `stockcheck_no` VARCHAR(50) DEFAULT NULL COMMENT ''转为盘点任务草稿后的盘点单号'' AFTER `stockcheck_id`',
  'SELECT 1'
));
PREPARE stmt FROM @s; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @s := (SELECT IF(
  (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'warehouse_task_shortages' AND INDEX_NAME = 'idx_wts_stockcheck') = 0,
  'ALTER TABLE `warehouse_task_shortages` ADD INDEX `idx_wts_stockcheck` (`stockcheck_id`)',
  'SELECT 1'
));
PREPARE stmt FROM @s; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @s := (SELECT IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inventory_checks' AND COLUMN_NAME = 'source_type') = 0,
  'ALTER TABLE `inventory_checks` ADD COLUMN `source_type` VARCHAR(30) NOT NULL DEFAULT ''manual'' COMMENT ''来源：manual手工 / cycle循环盘 / shortage_review拣货异常转入'' AFTER `scope_value`',
  'SELECT 1'
));
PREPARE stmt FROM @s; EXECUTE stmt; DEALLOCATE PREPARE stmt;

UPDATE `warehouse_tasks` SET `shortage_reported_at` = NULL WHERE `shortage_reported_at` IS NOT NULL;
