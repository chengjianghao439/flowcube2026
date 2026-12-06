-- 迁移 318：采购 ↔ 销售全链路协同与不含税成本闭环（幂等）
-- 1. purchase_orders.tax_included / tax_rate：支持含税与不含税采购报价，上架按不含税折算 avg_cost
-- 2. warehouse_task_items / inventory_check_items / disposal_scrapped 补纯成本快照列（不含税、不含售价兜底）
-- 3. procurement_demand_links：轻量记录「销售缺口 → 采购计划 → 采购单」需求溯源关系
-- 4. sys_settings 写入默认履约处理天数 default_delivery_processing_days

SET @s := (SELECT IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'purchase_orders' AND COLUMN_NAME = 'tax_included') = 0,
  'ALTER TABLE `purchase_orders` ADD COLUMN `tax_included` TINYINT(1) NOT NULL DEFAULT 0 COMMENT ''采购单价是否含税：0不含税 1含税'' AFTER `total_amount`',
  'SELECT 1'
));
PREPARE stmt FROM @s; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @s := (SELECT IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'purchase_orders' AND COLUMN_NAME = 'tax_rate') = 0,
  'ALTER TABLE `purchase_orders` ADD COLUMN `tax_rate` DECIMAL(6,4) NOT NULL DEFAULT 0.0000 COMMENT ''采购进项税率（含税时用于折算不含税成本）'' AFTER `tax_included`',
  'SELECT 1'
));
PREPARE stmt FROM @s; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @s := (SELECT IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'warehouse_task_items' AND COLUMN_NAME = 'unit_cost_snapshot') = 0,
  'ALTER TABLE `warehouse_task_items` ADD COLUMN `unit_cost_snapshot` DECIMAL(12,4) NULL COMMENT ''出库实发时刻不含税单位成本快照''',
  'SELECT 1'
));
PREPARE stmt FROM @s; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @s := (SELECT IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inventory_check_items' AND COLUMN_NAME = 'unit_cost_snapshot') = 0,
  'ALTER TABLE `inventory_check_items` ADD COLUMN `unit_cost_snapshot` DECIMAL(12,4) NULL COMMENT ''盘点提交时刻不含税单位成本快照''',
  'SELECT 1'
));
PREPARE stmt FROM @s; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @s := (SELECT IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'disposal_scrapped' AND COLUMN_NAME = 'unit_cost_snapshot') = 0,
  'ALTER TABLE `disposal_scrapped` ADD COLUMN `unit_cost_snapshot` DECIMAL(12,4) NULL COMMENT ''报废执行时刻不含税纯成本快照（不含售价兜底）'' AFTER `unit_value`',
  'SELECT 1'
));
PREPARE stmt FROM @s; EXECUTE stmt; DEALLOCATE PREPARE stmt;

CREATE TABLE IF NOT EXISTS `procurement_demand_links` (
  `id`                 BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `plan_id`            BIGINT          NULL COMMENT '关联采购计划头 ID（可空，缺货直采时为空）',
  `plan_item_id`       BIGINT          NULL COMMENT '关联采购计划明细 ID',
  `purchase_order_id`  BIGINT UNSIGNED NULL COMMENT '转采购或直采生成的采购单 ID',
  `sale_order_id`      BIGINT UNSIGNED NOT NULL COMMENT '触发采购需求的销售单 ID',
  `sale_order_item_id` BIGINT UNSIGNED NULL COMMENT '触发采购需求的销售单明细 ID',
  `product_id`         BIGINT UNSIGNED NOT NULL,
  `warehouse_id`       BIGINT UNSIGNED NOT NULL,
  `demand_qty`         DECIMAL(12,2)   NOT NULL DEFAULT 0.00 COMMENT '该销售单贡献的缺口需求量',
  `created_at`         DATETIME        NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_pdl_plan_item` (`plan_item_id`),
  KEY `idx_pdl_po` (`purchase_order_id`),
  KEY `idx_pdl_so` (`sale_order_id`),
  KEY `idx_pdl_dim` (`product_id`, `warehouse_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='采销需求溯源关联（销售缺口 → 采购计划 → 采购单）';

INSERT IGNORE INTO `sys_settings` (`key_name`, `value`, `label`, `type`, `remark`) VALUES
('default_delivery_processing_days', '1', '默认出库处理天数', 'number', '销售单未单独配置处理天数时用于推算预计可发日期（默认 1 天）');
