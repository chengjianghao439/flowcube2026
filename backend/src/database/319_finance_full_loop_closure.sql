-- FlowCube ERP - Migration 319
-- 财务全链路闭环整改（三期统一底座，全部 DDL 严格幂等）：
--   1. 补充预置会计科目（1221/222103/222104/6051/6301/6603/6701/6711）并回填 410401/410402 parent_id
--   2. 扩展 payment_records / reconciliation_statements / expense_categories / finance_account_transactions /
--      hr_payrolls / fixed_assets / acct_vouchers / inbound_tasks / fin_invoices 字段与发票活跃唯一索引
--   3. 新建 payment_adjustments / fin_invoice_allocations / acct_opening_balances / acct_consolidation_eliminations

-- 1) 补充预置会计科目（为所有现存账套幂等植入，新账套由 companies.service.js 从主账套复制）
INSERT IGNORE INTO acct_accounts
  (company_id, code, name, category, balance_dir, parent_id, level, is_leaf, aux_type, is_preset, sort_order)
SELECT c.id, '1221', '其他应收款', 1, 1, NULL, 1, 1, 1, 1, 35 FROM acct_companies c;

INSERT IGNORE INTO acct_accounts
  (company_id, code, name, category, balance_dir, parent_id, level, is_leaf, aux_type, is_preset, sort_order)
SELECT p.company_id, '222103', '未交增值税', 2, 2, p.id, 2, 1, 0, 1, 30
  FROM acct_accounts p WHERE p.code = '2221' AND p.deleted_at IS NULL;

INSERT IGNORE INTO acct_accounts
  (company_id, code, name, category, balance_dir, parent_id, level, is_leaf, aux_type, is_preset, sort_order)
SELECT p.company_id, '222104', '待认证进项税额', 2, 1, p.id, 2, 1, 0, 1, 40
  FROM acct_accounts p WHERE p.code = '2221' AND p.deleted_at IS NULL;

INSERT IGNORE INTO acct_accounts
  (company_id, code, name, category, balance_dir, parent_id, level, is_leaf, aux_type, is_preset, sort_order)
SELECT c.id, '6051', '其他业务收入', 5, 2, NULL, 1, 1, 0, 1, 82 FROM acct_companies c;

INSERT IGNORE INTO acct_accounts
  (company_id, code, name, category, balance_dir, parent_id, level, is_leaf, aux_type, is_preset, sort_order)
SELECT c.id, '6301', '营业外收入', 5, 2, NULL, 1, 1, 0, 1, 85 FROM acct_companies c;

INSERT IGNORE INTO acct_accounts
  (company_id, code, name, category, balance_dir, parent_id, level, is_leaf, aux_type, is_preset, sort_order)
SELECT c.id, '6603', '财务费用', 6, 1, NULL, 1, 1, 0, 1, 115 FROM acct_companies c;

INSERT IGNORE INTO acct_accounts
  (company_id, code, name, category, balance_dir, parent_id, level, is_leaf, aux_type, is_preset, sort_order)
SELECT c.id, '6701', '信用减值损失', 6, 1, NULL, 1, 1, 0, 1, 120 FROM acct_companies c;

INSERT IGNORE INTO acct_accounts
  (company_id, code, name, category, balance_dir, parent_id, level, is_leaf, aux_type, is_preset, sort_order)
SELECT c.id, '6711', '营业外支出', 6, 1, NULL, 1, 1, 0, 1, 125 FROM acct_companies c;

-- 补齐 410401 / 410402 指向 4104 的父级引用（207 迁移遗留）
UPDATE acct_accounts child
JOIN acct_accounts parent
  ON parent.company_id = child.company_id
 AND parent.code = '4104'
 AND parent.deleted_at IS NULL
SET child.parent_id = parent.id
WHERE child.code IN ('410401', '410402')
  AND child.parent_id IS NULL
  AND child.deleted_at IS NULL;

-- 2) payment_records：手工应收贷方科目 & 业务归属日期（运费账期锚定）
SET @sql = (SELECT IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'payment_records' AND COLUMN_NAME = 'credit_account_code'),
  'SELECT 1',
  'ALTER TABLE payment_records ADD COLUMN credit_account_code VARCHAR(20) NULL COMMENT ''非单据手工应收的贷方科目编码'' AFTER debit_account_code'
));
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql = (SELECT IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'payment_records' AND COLUMN_NAME = 'business_date'),
  'SELECT 1',
  'ALTER TABLE payment_records ADD COLUMN business_date DATE NULL COMMENT ''权责业务日期（运费按账期末日归属）'' AFTER credit_account_code'
));
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- 3) reconciliation_statements：往来单位 ID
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

-- 4) expense_categories：费用分类映射会计科目
SET @sql = (SELECT IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'expense_categories' AND COLUMN_NAME = 'account_code'),
  'SELECT 1',
  'ALTER TABLE expense_categories ADD COLUMN account_code VARCHAR(20) NULL COMMENT ''映射会计科目编码（空则默认 6602）'''
));
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- 5) finance_account_transactions：内部互转/其他收支对手科目与配对 ID
SET @sql = (SELECT IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'finance_account_transactions' AND COLUMN_NAME = 'counterpart_account_code'),
  'SELECT 1',
  'ALTER TABLE finance_account_transactions ADD COLUMN counterpart_account_code VARCHAR(20) NULL COMMENT ''其他收支/互转对手会计科目编码'''
));
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql = (SELECT IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'finance_account_transactions' AND COLUMN_NAME = 'transfer_pair_id'),
  'SELECT 1',
  'ALTER TABLE finance_account_transactions ADD COLUMN transfer_pair_id BIGINT UNSIGNED NULL COMMENT ''账户内部互转关联流水ID'''
));
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- 6) hr_payrolls：计提与发放分离 + 发薪账户
SET @sql = (SELECT IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'hr_payrolls' AND COLUMN_NAME = 'accrued_at'),
  'SELECT 1',
  'ALTER TABLE hr_payrolls ADD COLUMN accrued_at DATETIME NULL COMMENT ''月末计提确认时间'''
));
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql = (SELECT IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'hr_payrolls' AND COLUMN_NAME = 'accrual_voucher_id'),
  'SELECT 1',
  'ALTER TABLE hr_payrolls ADD COLUMN accrual_voucher_id BIGINT UNSIGNED NULL COMMENT ''工资计提凭证ID'''
));
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql = (SELECT IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'hr_payrolls' AND COLUMN_NAME = 'paid_account_id'),
  'SELECT 1',
  'ALTER TABLE hr_payrolls ADD COLUMN paid_account_id BIGINT UNSIGNED NULL COMMENT ''工资实际发放资金账户ID'''
));
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- 7) fixed_assets：购入资金/入账凭证与处置资金账户
SET @sql = (SELECT IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'fixed_assets' AND COLUMN_NAME = 'acquire_payment_mode'),
  'SELECT 1',
  'ALTER TABLE fixed_assets ADD COLUMN acquire_payment_mode VARCHAR(20) NULL COMMENT ''购入付款方式：bank/payable/opening'''
));
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql = (SELECT IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'fixed_assets' AND COLUMN_NAME = 'acquire_account_id'),
  'SELECT 1',
  'ALTER TABLE fixed_assets ADD COLUMN acquire_account_id BIGINT UNSIGNED NULL COMMENT ''购入付款资金账户ID'''
));
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql = (SELECT IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'fixed_assets' AND COLUMN_NAME = 'acquire_voucher_id'),
  'SELECT 1',
  'ALTER TABLE fixed_assets ADD COLUMN acquire_voucher_id BIGINT UNSIGNED NULL COMMENT ''购入入账凭证ID'''
));
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql = (SELECT IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'fixed_assets' AND COLUMN_NAME = 'dispose_account_id'),
  'SELECT 1',
  'ALTER TABLE fixed_assets ADD COLUMN dispose_account_id BIGINT UNSIGNED NULL COMMENT ''处置收支资金账户ID'''
));
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- 8) acct_vouchers：凭证审核内控字段
SET @sql = (SELECT IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'acct_vouchers' AND COLUMN_NAME = 'approved_by'),
  'SELECT 1',
  'ALTER TABLE acct_vouchers ADD COLUMN approved_by BIGINT UNSIGNED NULL COMMENT ''审核人ID'''
));
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql = (SELECT IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'acct_vouchers' AND COLUMN_NAME = 'approved_at'),
  'SELECT 1',
  'ALTER TABLE acct_vouchers ADD COLUMN approved_at DATETIME NULL COMMENT ''审核时间'''
));
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- 9) inbound_tasks：采购收货运费结算去向（不计入商品成本 avg_cost）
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

-- 10) fin_invoices：进项认证日期 + 活跃唯一索引（兼容软删重录与多账套隔离）
SET @sql = (SELECT IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'fin_invoices' AND COLUMN_NAME = 'certified_at'),
  'SELECT 1',
  'ALTER TABLE fin_invoices ADD COLUMN certified_at DATE NULL COMMENT ''进项专票认证/抵扣业务日期（锚定待认证进项税结转期间）'' AFTER invoice_date'
));
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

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

-- 11) 账款调整单表（坏账核销 / 商业折让 / 抹零 / 预收尾差清零 / 退货溢收转预收）
CREATE TABLE IF NOT EXISTS payment_adjustments (
  id                BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  company_id        BIGINT UNSIGNED NOT NULL DEFAULT 1,
  adjust_no         VARCHAR(40)     NOT NULL COMMENT '调整单号 ADJ...',
  adjust_type       VARCHAR(30)     NOT NULL COMMENT 'bad_debt坏账 / discount折让抹零 / receipt_tail预收尾差清零 / return_to_advance退货溢收转预收',
  payment_record_id BIGINT UNSIGNED DEFAULT NULL COMMENT '关联应收/应付账款ID',
  receipt_id        BIGINT UNSIGNED DEFAULT NULL COMMENT '关联收付款单ID',
  party_type        TINYINT         NOT NULL COMMENT '1供应商 2客户',
  party_id          BIGINT UNSIGNED DEFAULT NULL,
  party_name        VARCHAR(100)    DEFAULT NULL,
  amount            DECIMAL(16,2)   NOT NULL COMMENT '调整金额（正数，分位）',
  account_code      VARCHAR(20)     NOT NULL COMMENT '对方会计科目编码（如6701/6001/6603/6301）',
  business_date     DATE            NOT NULL COMMENT '调整业务日期（受会计期间闸门保护）',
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
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='往来账款调整单（坏账/折让/抹零/尾差/转预收）';

-- 12) 发票多单合并分摊表（支持多单合开发票及费用/运费/固资专票）
CREATE TABLE IF NOT EXISTS fin_invoice_allocations (
  id               BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  invoice_id       BIGINT UNSIGNED NOT NULL,
  source_type      VARCHAR(40)     NOT NULL COMMENT 'purchase_order/sale_order/expense_claim/freight_settlement/fixed_asset',
  source_id        BIGINT UNSIGNED NOT NULL,
  source_no        VARCHAR(50)     DEFAULT NULL,
  allocated_amount DECIMAL(16,2)   NOT NULL COMMENT '分摊价税合计金额',
  created_at       DATETIME        NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_fia_invoice (invoice_id),
  KEY idx_fia_source (source_type, source_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='发票与业务单据多对多配额分摊';

-- 13) 科目期初建账余额表（按账套与会计年度维护）
CREATE TABLE IF NOT EXISTS acct_opening_balances (
  id             BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  company_id     BIGINT UNSIGNED NOT NULL DEFAULT 1,
  fiscal_year    SMALLINT        NOT NULL COMMENT '会计年度，如 2026',
  account_id     BIGINT UNSIGNED NOT NULL,
  account_code   VARCHAR(20)     NOT NULL,
  aux_type       TINYINT         NOT NULL DEFAULT 0,
  aux_id         BIGINT UNSIGNED NOT NULL DEFAULT 0,
  aux_name       VARCHAR(100)    DEFAULT NULL,
  opening_debit  DECIMAL(16,2)   NOT NULL DEFAULT 0,
  opening_credit DECIMAL(16,2)   NOT NULL DEFAULT 0,
  updated_by     BIGINT UNSIGNED DEFAULT NULL,
  updated_at     DATETIME        NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_aob_dim (company_id, fiscal_year, account_id, aux_type, aux_id),
  KEY idx_aob_company_year (company_id, fiscal_year)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='总账科目期初建账余额';

-- 14) 合并报表内部往来抵消分录表（借贷成对，天然保证合并抵消平衡）
CREATE TABLE IF NOT EXISTS acct_consolidation_eliminations (
  id                  BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  group_company_id    BIGINT UNSIGNED NOT NULL COMMENT '合并母公司/集团账套ID',
  period              CHAR(6)         NOT NULL COMMENT '期间 YYYYMM',
  debit_account_code  VARCHAR(20)     NOT NULL COMMENT '抵消借方科目编码',
  credit_account_code VARCHAR(20)     NOT NULL COMMENT '抵消贷方科目编码',
  amount              DECIMAL(16,2)   NOT NULL COMMENT '抵消金额（正数）',
  summary             VARCHAR(200)    DEFAULT NULL COMMENT '抵消说明（如内部借款/关联往来）',
  created_by          BIGINT UNSIGNED DEFAULT NULL,
  created_at          DATETIME        NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_ace_group_period (group_company_id, period)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='集团合并报表内部往来抵消分录';
