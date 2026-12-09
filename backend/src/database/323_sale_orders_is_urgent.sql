-- 迁移 323：销售单支持加急标识（is_urgent），派发与修改加急状态时同步仓库任务 priority（幂等）

SET @s := (SELECT IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sale_orders' AND COLUMN_NAME = 'is_urgent') = 0,
  'ALTER TABLE `sale_orders` ADD COLUMN `is_urgent` TINYINT(1) NOT NULL DEFAULT 0 COMMENT ''是否加急：1=加急 0=普通（派发或切换时同步仓库任务 priority）'' AFTER `status`',
  'SELECT 1'
));
PREPARE stmt FROM @s; EXECUTE stmt; DEALLOCATE PREPARE stmt;
