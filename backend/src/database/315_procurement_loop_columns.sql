-- 迁移 315：采购全链路闭环结构化字段补齐（幂等）
-- 1. purchase_returns.executed_at：固化采购退货出库执行时刻，避免凭证锚定易变的 updated_at
-- 2. payment_records.party_id：为手工/运费应付提供稳定往来单位 ID，消除与月结对账/预付款核销死锁
-- 3. purchase_orders.source_plan_id：采购单显式关联来源采购计划，支持草稿取消反向释放计划行

SET @s := (SELECT IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'purchase_returns' AND COLUMN_NAME = 'executed_at') = 0,
  'ALTER TABLE `purchase_returns` ADD COLUMN `executed_at` DATETIME NULL COMMENT ''退货出库执行完成时间'' AFTER `status`',
  'SELECT 1'
));
PREPARE stmt FROM @s; EXECUTE stmt; DEALLOCATE PREPARE stmt;

UPDATE `purchase_returns`
   SET `executed_at` = `updated_at`
 WHERE `status` = 3 AND `executed_at` IS NULL;

SET @s := (SELECT IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'payment_records' AND COLUMN_NAME = 'party_id') = 0,
  'ALTER TABLE `payment_records` ADD COLUMN `party_id` INT NULL COMMENT ''往来单位 ID（供应商/客户）'' AFTER `party_name`',
  'SELECT 1'
));
PREPARE stmt FROM @s; EXECUTE stmt; DEALLOCATE PREPARE stmt;

UPDATE `payment_records` pr
  JOIN `purchase_orders` po ON pr.type = 1 AND po.id = pr.order_id
   SET pr.party_id = po.supplier_id
 WHERE pr.party_id IS NULL AND po.supplier_id IS NOT NULL;

UPDATE `payment_records` pr
  JOIN `sale_orders` so ON pr.type = 2 AND so.id = pr.order_id
   SET pr.party_id = so.customer_id
 WHERE pr.party_id IS NULL AND so.customer_id IS NOT NULL;

SET @s := (SELECT IF(
  (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'payment_records' AND INDEX_NAME = 'idx_payment_records_party') = 0,
  'ALTER TABLE `payment_records` ADD INDEX `idx_payment_records_party` (`type`, `party_id`)',
  'SELECT 1'
));
PREPARE stmt FROM @s; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @s := (SELECT IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'purchase_orders' AND COLUMN_NAME = 'source_plan_id') = 0,
  'ALTER TABLE `purchase_orders` ADD COLUMN `source_plan_id` INT NULL COMMENT ''来源采购计划 ID'' AFTER `closed_reason`',
  'SELECT 1'
));
PREPARE stmt FROM @s; EXECUTE stmt; DEALLOCATE PREPARE stmt;

UPDATE `purchase_orders` po
  JOIN (
    SELECT purchase_order_id, MIN(plan_id) AS plan_id
      FROM `procurement_plan_items`
     WHERE purchase_order_id IS NOT NULL
     GROUP BY purchase_order_id
  ) src ON src.purchase_order_id = po.id
   SET po.source_plan_id = src.plan_id
 WHERE po.source_plan_id IS NULL;

SET @s := (SELECT IF(
  (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'purchase_orders' AND INDEX_NAME = 'idx_purchase_orders_source_plan') = 0,
  'ALTER TABLE `purchase_orders` ADD INDEX `idx_purchase_orders_source_plan` (`source_plan_id`)',
  'SELECT 1'
));
PREPARE stmt FROM @s; EXECUTE stmt; DEALLOCATE PREPARE stmt;
