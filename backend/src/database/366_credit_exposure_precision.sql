-- 授信额度与敞口保留四位。仅扩大精度，保留 12 位整数范围、默认值和已有快照。
-- 两表全部预检后才允许改表。单表 ALTER 原子执行，已完成的表不再重建。
-- 更改 DECIMAL 精度会复制表，需停写窗口和足够临时空间。
SET @credit_columns = (
  SELECT COUNT(*) FROM information_schema.COLUMNS c
  JOIN information_schema.TABLES t ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME
  WHERE c.TABLE_SCHEMA = DATABASE() AND t.ENGINE = 'InnoDB' AND t.TABLE_TYPE = 'BASE TABLE'
    AND c.COLUMN_TYPE IN ('decimal(14,2)', 'decimal(16,4)')
    AND c.IS_NULLABLE = 'NO' AND c.EXTRA = '' AND c.GENERATION_EXPRESSION = ''
    AND (
      (c.TABLE_NAME = 'sale_credit_overrides' AND (
        (c.COLUMN_NAME = 'credit_limit' AND c.COLUMN_DEFAULT IS NULL AND c.COLUMN_COMMENT = '额度快照（申请时）')
        OR (c.COLUMN_NAME = 'used_credit' AND c.COLUMN_DEFAULT IN ('0.00', '0.0000') AND c.COLUMN_COMMENT = '已用授信快照（申请时）')
        OR (c.COLUMN_NAME = 'over_amount' AND c.COLUMN_DEFAULT IS NULL AND c.COLUMN_COMMENT = '超量 = used + this - limit')
      ))
      OR (c.TABLE_NAME = 'approval_instances' AND c.COLUMN_NAME = 'amount'
          AND c.COLUMN_DEFAULT IN ('0.00', '0.0000') AND c.COLUMN_COMMENT = '提交时金额快照')
    )
);
SET @old_credit_columns = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sale_credit_overrides'
     AND COLUMN_NAME IN ('credit_limit', 'used_credit', 'over_amount') AND COLUMN_TYPE = 'decimal(14,2)'
);
SET @old_approval_amount = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'approval_instances'
     AND COLUMN_NAME = 'amount' AND COLUMN_TYPE = 'decimal(14,2)'
);
SET @credit_ddl = IF(@credit_columns = 4 AND @old_credit_columns IN (0, 3),
  'SELECT 1',
  'SELECT `__flowcube_check_credit_amounts_before_widening__` FROM (SELECT 1 AS ok) AS migration_366');
PREPARE credit_stmt FROM @credit_ddl;
EXECUTE credit_stmt;
DEALLOCATE PREPARE credit_stmt;

SET @credit_ddl = IF(@old_credit_columns = 3,
  'ALTER TABLE sale_credit_overrides
     MODIFY COLUMN credit_limit DECIMAL(16,4) NOT NULL COMMENT ''额度快照（申请时）'',
     MODIFY COLUMN used_credit DECIMAL(16,4) NOT NULL DEFAULT 0 COMMENT ''已用授信快照（申请时）'',
     MODIFY COLUMN over_amount DECIMAL(16,4) NOT NULL COMMENT ''超量 = used + this - limit''',
  'SELECT 1');
PREPARE credit_stmt FROM @credit_ddl;
EXECUTE credit_stmt;
DEALLOCATE PREPARE credit_stmt;

SET @credit_ddl = IF(@old_approval_amount = 1,
  'ALTER TABLE approval_instances MODIFY COLUMN amount DECIMAL(16,4) NOT NULL DEFAULT 0 COMMENT ''提交时金额快照''',
  'SELECT 1');
PREPARE credit_stmt FROM @credit_ddl;
EXECUTE credit_stmt;
DEALLOCATE PREPARE credit_stmt;
