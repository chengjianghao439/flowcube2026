-- 期初待核与其他出库的仓库、商品引用沿用有符号整数，兼容既有 INT 全值域。
-- 四表先一起预检，再逐表扩容。类型扩宽会复制表并暂停写入，须在维护窗口执行。
SET @stock_ref_guard = IF(
  (SELECT COUNT(*) FROM information_schema.TABLES
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE' AND ENGINE = 'InnoDB'
      AND TABLE_NAME IN ('stock_init_batches','stock_init_items','stock_outbound_orders','stock_outbound_order_items')) = 4
  AND (SELECT COUNT(*) FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND IS_NULLABLE = 'NO' AND COLUMN_DEFAULT IS NULL
          AND EXTRA = '' AND GENERATION_EXPRESSION = ''
          AND LOWER(COLUMN_TYPE) IN ('int','int(11)','bigint','bigint(20)')
          AND ((TABLE_NAME = 'stock_init_batches' AND COLUMN_NAME = 'warehouse_id'
                AND BINARY COLUMN_COMMENT = BINARY '所属仓库 ID')
            OR (TABLE_NAME = 'stock_outbound_orders' AND COLUMN_NAME = 'warehouse_id'
                AND BINARY COLUMN_COMMENT = BINARY '出库仓库 ID')
            OR (TABLE_NAME IN ('stock_init_items','stock_outbound_order_items') AND COLUMN_NAME = 'product_id'
                AND OCTET_LENGTH(COLUMN_COMMENT) = 0))) = 4
  AND EXISTS (
    SELECT 1 FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'stock_init_items' AND INDEX_NAME = 'uk_sii_batch_product'
     GROUP BY TABLE_NAME, INDEX_NAME
    HAVING COUNT(*) = 2
       AND SUM(NON_UNIQUE = 0 AND INDEX_TYPE = 'BTREE' AND IS_VISIBLE = 'YES'
               AND SUB_PART IS NULL AND COLLATION = 'A'
               AND ((SEQ_IN_INDEX = 1 AND COLUMN_NAME = 'batch_id')
                 OR (SEQ_IN_INDEX = 2 AND COLUMN_NAME = 'product_id'))) = 2
  )
  AND NOT EXISTS (
    SELECT 1 FROM information_schema.KEY_COLUMN_USAGE
     WHERE REFERENCED_TABLE_NAME IS NOT NULL AND (
       (TABLE_SCHEMA = DATABASE() AND (TABLE_NAME,COLUMN_NAME) IN (
          ('stock_init_batches','warehouse_id'),('stock_init_items','product_id'),
          ('stock_outbound_orders','warehouse_id'),('stock_outbound_order_items','product_id')))
       OR (REFERENCED_TABLE_SCHEMA = DATABASE() AND (REFERENCED_TABLE_NAME,REFERENCED_COLUMN_NAME) IN (
          ('stock_init_batches','warehouse_id'),('stock_init_items','product_id'),
          ('stock_outbound_orders','warehouse_id'),('stock_outbound_order_items','product_id')))
     )
  ),
  'SELECT 1',
  'SELECT `__flowcube_check_stock_link_columns_before_widening__` FROM (SELECT 1 AS ok) AS migration_363'
);
PREPARE stock_ref_stmt FROM @stock_ref_guard;
EXECUTE stock_ref_stmt;
DEALLOCATE PREPARE stock_ref_stmt;

SET @stock_ref_ddl = IF(EXISTS (
  SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'stock_init_batches' AND COLUMN_NAME = 'warehouse_id' AND DATA_TYPE = 'int'
), 'ALTER TABLE stock_init_batches MODIFY COLUMN warehouse_id BIGINT NOT NULL COMMENT ''所属仓库 ID'', ALGORITHM=COPY, LOCK=SHARED', 'SELECT 1');
PREPARE stock_ref_stmt FROM @stock_ref_ddl;
EXECUTE stock_ref_stmt;
DEALLOCATE PREPARE stock_ref_stmt;

SET @stock_ref_ddl = IF(EXISTS (
  SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'stock_init_items' AND COLUMN_NAME = 'product_id' AND DATA_TYPE = 'int'
), 'ALTER TABLE stock_init_items MODIFY COLUMN product_id BIGINT NOT NULL, ALGORITHM=COPY, LOCK=SHARED', 'SELECT 1');
PREPARE stock_ref_stmt FROM @stock_ref_ddl;
EXECUTE stock_ref_stmt;
DEALLOCATE PREPARE stock_ref_stmt;

SET @stock_ref_ddl = IF(EXISTS (
  SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'stock_outbound_orders' AND COLUMN_NAME = 'warehouse_id' AND DATA_TYPE = 'int'
), 'ALTER TABLE stock_outbound_orders MODIFY COLUMN warehouse_id BIGINT NOT NULL COMMENT ''出库仓库 ID'', ALGORITHM=COPY, LOCK=SHARED', 'SELECT 1');
PREPARE stock_ref_stmt FROM @stock_ref_ddl;
EXECUTE stock_ref_stmt;
DEALLOCATE PREPARE stock_ref_stmt;

SET @stock_ref_ddl = IF(EXISTS (
  SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'stock_outbound_order_items' AND COLUMN_NAME = 'product_id' AND DATA_TYPE = 'int'
), 'ALTER TABLE stock_outbound_order_items MODIFY COLUMN product_id BIGINT NOT NULL, ALGORITHM=COPY, LOCK=SHARED', 'SELECT 1');
PREPARE stock_ref_stmt FROM @stock_ref_ddl;
EXECUTE stock_ref_stmt;
DEALLOCATE PREPARE stock_ref_stmt;
