-- 同一秒内也可能驳回后再送审，不能依赖 DATETIME 区分轮次。
-- 在原表末尾补列。缺表、列定义冲突或不支持即时加列时停止。
SET @init_table = (
  SELECT COUNT(*) FROM information_schema.TABLES
   WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'stock_init_batches'
     AND ENGINE = 'InnoDB' AND TABLE_TYPE = 'BASE TABLE'
);
SET @init_round = (
  SELECT COALESCE(MAX(IF(COLUMN_TYPE = 'int unsigned' AND IS_NULLABLE = 'NO'
                    AND COLUMN_DEFAULT = '0' AND EXTRA = '' AND GENERATION_EXPRESSION = '', 1, -1)), 0)
    FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'stock_init_batches' AND COLUMN_NAME = 'approval_round'
);
SET @init_ddl = CASE
  WHEN @init_table <> 1 OR @init_round < 0 THEN
    'SELECT `__stock_init_approval_round_368__` FROM (SELECT 1 AS ok) AS migration_368'
  WHEN @init_round = 0 THEN
    'ALTER TABLE stock_init_batches ADD COLUMN approval_round INT UNSIGNED NOT NULL DEFAULT 0 COMMENT ''期初送审轮次'', ALGORITHM=INSTANT'
  ELSE 'SELECT 1'
END;
PREPARE init_round_stmt FROM @init_ddl;
EXECUTE init_round_stmt;
DEALLOCATE PREPARE init_round_stmt;
