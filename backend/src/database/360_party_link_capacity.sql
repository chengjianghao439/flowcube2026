-- 315、330 中新增的往来引用仍为 INT。保留 NULL、负数、零和既有注释，不改业务主键。
-- 两张表均通过检查后才开始复制。中断后已扩宽的一边可以跳过。
SET @party_payment_type = (
  SELECT DATA_TYPE FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'payment_records' AND COLUMN_NAME = 'party_id'
     AND COLUMN_TYPE REGEXP '^(int|bigint)([(][0-9]+[)])?$'
     AND IS_NULLABLE = 'YES' AND COLUMN_DEFAULT IS NULL AND EXTRA = ''
     AND CAST(COLUMN_COMMENT AS BINARY) = CAST('往来单位 ID（供应商/客户）' AS BINARY)
);
SET @party_outbound_type = (
  SELECT DATA_TYPE FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'stock_outbound_order_items' AND COLUMN_NAME = 'supplier_id'
     AND COLUMN_TYPE REGEXP '^(int|bigint)([(][0-9]+[)])?$'
     AND IS_NULLABLE = 'YES' AND COLUMN_DEFAULT IS NULL AND EXTRA = ''
     AND OCTET_LENGTH(COLUMN_COMMENT) = 0
);
SET @party_preflight = IF(
  @party_payment_type IN ('int', 'bigint') AND @party_outbound_type IN ('int', 'bigint')
  AND (SELECT COUNT(*) FROM information_schema.TABLES
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('payment_records', 'stock_outbound_order_items')
          AND TABLE_TYPE = 'BASE TABLE' AND ENGINE = 'InnoDB') = 2
  AND NOT EXISTS (
    SELECT 1 FROM information_schema.KEY_COLUMN_USAGE
     WHERE REFERENCED_TABLE_NAME IS NOT NULL AND (
       (TABLE_SCHEMA = DATABASE() AND (TABLE_NAME, COLUMN_NAME) IN
         (('payment_records', 'party_id'), ('stock_outbound_order_items', 'supplier_id')))
       OR (REFERENCED_TABLE_SCHEMA = DATABASE() AND (REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME) IN
         (('payment_records', 'party_id'), ('stock_outbound_order_items', 'supplier_id')))
     )
  )
  AND (SELECT COUNT(*) = 2 AND SUM(
           NON_UNIQUE = 1 AND INDEX_TYPE = 'BTREE' AND IS_VISIBLE = 'YES'
           AND COLLATION = 'A' AND SUB_PART IS NULL
           AND ((SEQ_IN_INDEX = 1 AND COLUMN_NAME = 'type') OR (SEQ_IN_INDEX = 2 AND COLUMN_NAME = 'party_id'))
         ) = 2
         FROM information_schema.STATISTICS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'payment_records' AND INDEX_NAME = 'idx_payment_records_party')
  AND NOT EXISTS (
    SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE()
       AND ((TABLE_NAME = 'payment_records' AND COLUMN_NAME = 'party_id' AND INDEX_NAME <> 'idx_payment_records_party')
         OR (TABLE_NAME = 'stock_outbound_order_items' AND COLUMN_NAME = 'supplier_id'))
  ),
  'SELECT 1',
  'SELECT `__flowcube_check_party_link_columns_before_widening__` FROM (SELECT 1 AS ok) AS migration_360'
);
PREPARE party_stmt FROM @party_preflight;
EXECUTE party_stmt;
DEALLOCATE PREPARE party_stmt;

SET @party_sql = IF(@party_payment_type = 'int',
  'ALTER TABLE payment_records MODIFY COLUMN party_id BIGINT NULL DEFAULT NULL COMMENT ''往来单位 ID（供应商/客户）'', ALGORITHM=COPY, LOCK=SHARED',
  'SELECT 1');
PREPARE party_stmt FROM @party_sql;
EXECUTE party_stmt;
DEALLOCATE PREPARE party_stmt;

SET @party_sql = IF(@party_outbound_type = 'int',
  'ALTER TABLE stock_outbound_order_items MODIFY COLUMN supplier_id BIGINT NULL DEFAULT NULL, ALGORITHM=COPY, LOCK=SHARED',
  'SELECT 1');
PREPARE party_stmt FROM @party_sql;
EXECUTE party_stmt;
DEALLOCATE PREPARE party_stmt;
