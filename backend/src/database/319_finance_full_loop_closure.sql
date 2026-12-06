-- FlowCube ERP - Migration 319
-- 财务业务闭环与轻量开票跟踪（全部 DDL 严格幂等）：
--   1. payment_records.business_date（业务归属日期，运费账期锚定）
--   2. reconciliation_statements.party_id + 索引（往来单位稳定身份）
--   3. finance_account_transactions.counterpart_account_code / transfer_pair_id（互转配对与其他收支分类）
--   4. finance_accounts.require_invoice（指定开票/收票资金账户标记）
--   5. purchase_orders.invoice_exempt / sale_orders.invoice_exempt（无需开票/收票豁免标记）
--   6. hr_payrolls.accrued_at / paid_account_id（工资计提与实发账户）
--   7. inbound_tasks.freight_settlement_mode / freight_payable_id（采购收货运费结算去向，不计入 avg_cost）
--   8. fin_invoices.active_unique_guard + 活跃唯一索引（兼容软删重录）
--   9. payment_adjustments（坏账/折让/抹零调整单）
--  10. fin_invoice_allocations（一票多单/多票一单分摊配额）

-- 1) payment_records：业务归属日期
SET @sql = (SELECT IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'payment_records' AND COLUMN_NAME = 'business_date'),
  'SELECT 1',
  'ALTER TABLE payment_records ADD COLUMN business_date DATE NULL COMMENT ''业务归属日期（运费按账期末日归属）'' AFTER due_date'
));
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- 2) reconciliation_statements：往来单位 ID
SET @sql = (SELECT IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'reconciliation_statements' AND COLUMN_NAME = 'party_id'),
  'SELECT 1',
  'ALTER TABLE reconciliation_statements ADD COLUMN party_id BIGINT UNSIGNED NULL COMMENT ''往来单位ID（客户/供应商）'' AFTER party_name'
));
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql = (SELECT IF(
  EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'reconciliation_statements' AND INDEX_NAME = 'idx_rs_party_id'),
  'SELECT 1',
  'ALTER TABLE reconciliation_statements ADD INDEX idx_rs_party_id (type, party_id)'
));
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- 3) finance_account_transactions：内部互转配对 ID 与其他收支分类备注
SET @sql = (SELECT IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'finance_account_transactions' AND COLUMN_NAME = 'counterpart_account_code'),
  'SELECT 1',
  'ALTER TABLE finance_account_transactions ADD COLUMN counterpart_account_code VARCHAR(60) NULL COMMENT ''其他收支分类/对手说明'''
));
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql = (SELECT IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'finance_account_transactions' AND COLUMN_NAME = 'transfer_pair_id'),
  'SELECT 1',
  'ALTER TABLE finance_account_transactions ADD COLUMN transfer_pair_id BIGINT UNSIGNED NULL COMMENT ''账户内部互转关联流水ID'''
));
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- 4) finance_accounts：指定开票/收票资金账户标记（如对公基本户）
SET @sql = (SELECT IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'finance_accounts' AND COLUMN_NAME = 'require_invoice'),
  'SELECT 1',
  'ALTER TABLE finance_accounts ADD COLUMN require_invoice TINYINT(1) NOT NULL DEFAULT 0 COMMENT ''是否需要开票/收票的资金账户（走该账户的采销单自动纳入发票跟踪）'' AFTER is_active'
));
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- 5) purchase_orders / sale_orders：单据级无需收票/开票豁免标记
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

-- 6) hr_payrolls：计提确认时间 + 实发资金账户
SET @sql = (SELECT IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'hr_payrolls' AND COLUMN_NAME = 'accrued_at'),
  'SELECT 1',
  'ALTER TABLE hr_payrolls ADD COLUMN accrued_at DATETIME NULL COMMENT ''月末计提确认时间'''
));
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql = (SELECT IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'hr_payrolls' AND COLUMN_NAME = 'paid_account_id'),
  'SELECT 1',
  'ALTER TABLE hr_payrolls ADD COLUMN paid_account_id BIGINT UNSIGNED NULL COMMENT ''工资实际发放资金账户ID'''
));
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- 7) inbound_tasks：采购收货运费结算去向（不计入商品成本 avg_cost）
SET @sql = (SELECT IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inbound_tasks' AND COLUMN_NAME = 'freight_settlement_mode'),
  'SELECT 1',
  'ALTER TABLE inbound_tasks ADD COLUMN freight_settlement_mode VARCHAR(20) NULL COMMENT ''运费结算去向：none/supplier_ap/carrier_pool/expense_claim'''
));
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql = (SELECT IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inbound_tasks' AND COLUMN_NAME = 'freight_payable_id'),
  'SELECT 1',
  'ALTER TABLE inbound_tasks ADD COLUMN freight_payable_id BIGINT UNSIGNED NULL COMMENT ''生成的运费应付账款ID'''
));
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- 8) fin_invoices：活跃唯一索引（兼容软删重录）
SET @sql = (SELECT IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'fin_invoices' AND COLUMN_NAME = 'active_unique_guard'),
  'SELECT 1',
  'ALTER TABLE fin_invoices ADD COLUMN active_unique_guard TINYINT GENERATED ALWAYS AS (IF(deleted_at IS NULL, 1, NULL)) STORED'
));
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql = (SELECT IF(
  EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'fin_invoices' AND INDEX_NAME = 'uk_fin_invoices_no'),
  'ALTER TABLE fin_invoices DROP INDEX uk_fin_invoices_no',
  'SELECT 1'
));
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql = (SELECT IF(
  EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'fin_invoices' AND INDEX_NAME = 'uk_fin_invoices_company_no'),
  'SELECT 1',
  'ALTER TABLE fin_invoices ADD UNIQUE KEY uk_fin_invoices_company_no (company_id, invoice_type, invoice_code, invoice_no, active_unique_guard)'
));
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- 9) 账款调整单表（坏账核销 / 商业折让 / 抹零）
CREATE TABLE IF NOT EXISTS payment_adjustments (
  id                BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  company_id        BIGINT UNSIGNED NOT NULL DEFAULT 1,
  adjust_no         VARCHAR(40)     NOT NULL COMMENT '调整单号 PA...',
  adjust_type       VARCHAR(30)     NOT NULL COMMENT 'bad_debt坏账 / discount折让 / rounding抹零',
  payment_record_id BIGINT UNSIGNED DEFAULT NULL COMMENT '关联应收/应付账款ID',
  receipt_id        BIGINT UNSIGNED DEFAULT NULL COMMENT '关联收付款单ID',
  party_type        TINYINT         NOT NULL COMMENT '1供应商 2客户',
  party_id          BIGINT UNSIGNED DEFAULT NULL,
  party_name        VARCHAR(100)    DEFAULT NULL,
  amount            DECIMAL(16,2)   NOT NULL COMMENT '调整金额（正数，分位）',
  account_code      VARCHAR(40)     NOT NULL COMMENT '调整分类/备注编码',
  business_date     DATE            NOT NULL COMMENT '调整业务日期',
  reason            VARCHAR(300)    NOT NULL,
  status            TINYINT         NOT NULL DEFAULT 1 COMMENT '1已生效 2已冲销',
  operator_id       BIGINT UNSIGNED DEFAULT NULL,
  operator_name     VARCHAR(50)     DEFAULT NULL,
  request_key       VARCHAR(100)    DEFAULT NULL,
  created_at        DATETIME        NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at        DATETIME        NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_pa_no (adjust_no),
  KEY idx_pa_record (payment_record_id),
  KEY idx_pa_receipt (receipt_id),
  KEY idx_pa_date (company_id, business_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='往来账款调整单（坏账/折让/抹零）';

-- 10) 发票多单合并分摊表（支持一票多单、多票一单配额跟踪）
CREATE TABLE IF NOT EXISTS fin_invoice_allocations (
  id               BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  invoice_id       BIGINT UNSIGNED NOT NULL,
  source_type      VARCHAR(40)     NOT NULL COMMENT 'purchase_order/sale_order/expense/freight',
  source_id        BIGINT UNSIGNED NOT NULL,
  source_no        VARCHAR(50)     DEFAULT NULL,
  allocated_amount DECIMAL(16,2)   NOT NULL COMMENT '分摊价税合计金额',
  created_at       DATETIME        NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_fia_invoice (invoice_id),
  KEY idx_fia_source (source_type, source_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='发票与业务单据多对多配额分摊';
