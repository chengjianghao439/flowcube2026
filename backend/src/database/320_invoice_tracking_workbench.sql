-- FlowCube ERP - Migration 320
-- 轻量采购/销售开票跟踪工作台（指定收付款账户自动识别待开/待收票）：
--   1. finance_accounts.require_invoice：标记指定开票/收票账户（如对公基本户，可多选）
--   2. purchase_orders.invoice_exempt / sale_orders.invoice_exempt：单据级「无需收票/无需开票」豁免标记

SET @sql = (SELECT IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'finance_accounts' AND COLUMN_NAME = 'require_invoice'),
  'SELECT 1',
  'ALTER TABLE finance_accounts ADD COLUMN require_invoice TINYINT(1) NOT NULL DEFAULT 0 COMMENT ''是否需要开票/收票的资金账户（如对公基本户，走该账户的采销单自动纳入发票跟踪）'' AFTER is_active'
));
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql = (SELECT IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'purchase_orders' AND COLUMN_NAME = 'invoice_exempt'),
  'SELECT 1',
  'ALTER TABLE purchase_orders ADD COLUMN invoice_exempt TINYINT(1) NOT NULL DEFAULT 0 COMMENT ''是否标记为无需收票（1无需收票 0正常跟踪）'''
));
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql = (SELECT IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sale_orders' AND COLUMN_NAME = 'invoice_exempt'),
  'SELECT 1',
  'ALTER TABLE sale_orders ADD COLUMN invoice_exempt TINYINT(1) NOT NULL DEFAULT 0 COMMENT ''是否标记为无需开票（1无需开票 0正常跟踪）'''
));
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
