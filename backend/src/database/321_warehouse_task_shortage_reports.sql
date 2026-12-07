-- 迁移 321：PDA 拣货现场实物短缺/破损异常上报与销售处置闭环（幂等）
-- 1. 新建 warehouse_task_shortages 表（所有数量列统一 DECIMAL(12,2)）
-- 2. 为 warehouse_tasks 增加 shortage_reported_at 挂起时间戳与索引

CREATE TABLE IF NOT EXISTS `warehouse_task_shortages` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `task_id` INT NOT NULL,
  `task_no` VARCHAR(50) NOT NULL,
  `sale_order_id` INT DEFAULT NULL,
  `task_item_id` INT NOT NULL,
  `warehouse_id` INT NOT NULL,
  `product_id` INT NOT NULL,
  `product_code` VARCHAR(100) DEFAULT NULL,
  `product_name` VARCHAR(200) DEFAULT NULL,
  `unit` VARCHAR(30) DEFAULT NULL,
  `required_qty` DECIMAL(12,2) NOT NULL COMMENT '上报时任务明细应拣数量',
  `picked_qty` DECIMAL(12,2) NOT NULL COMMENT '上报时已拣数量',
  `shortage_qty` DECIMAL(12,2) NOT NULL COMMENT '上报短缺/破损数量',
  `reason_type` VARCHAR(20) NOT NULL DEFAULT 'missing' COMMENT 'missing实物短缺 / damaged破损 / not_found库位无货',
  `remark` VARCHAR(200) DEFAULT NULL COMMENT '现场说明',
  `status` TINYINT NOT NULL DEFAULT 1 COMMENT '1待处理 2已同意按实拣短发 3已补货恢复继续拣',
  `reported_by` INT DEFAULT NULL,
  `reported_by_name` VARCHAR(50) DEFAULT NULL,
  `resolved_by` INT DEFAULT NULL,
  `resolved_by_name` VARCHAR(50) DEFAULT NULL,
  `resolved_at` DATETIME DEFAULT NULL,
  `resolution_remark` VARCHAR(200) DEFAULT NULL,
  `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_wts_task_status` (`task_id`, `status`),
  KEY `idx_wts_sale_status` (`sale_order_id`, `status`),
  KEY `idx_wts_wh_status` (`warehouse_id`, `status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='PDA 拣货现场短缺/破损异常上报';

SET @s := (SELECT IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'warehouse_tasks' AND COLUMN_NAME = 'shortage_reported_at') = 0,
  'ALTER TABLE `warehouse_tasks` ADD COLUMN `shortage_reported_at` DATETIME DEFAULT NULL COMMENT ''存在未处理拣货报缺/破损异常时置位，处置完成后清空'' AFTER `adjustment_requested_at`',
  'SELECT 1'
));
PREPARE stmt FROM @s; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @s := (SELECT IF(
  (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'warehouse_tasks' AND INDEX_NAME = 'idx_wt_shortage_reported') = 0,
  'ALTER TABLE `warehouse_tasks` ADD INDEX `idx_wt_shortage_reported` (`warehouse_id`, `shortage_reported_at`)',
  'SELECT 1'
));
PREPARE stmt FROM @s; EXECUTE stmt; DEALLOCATE PREPARE stmt;
