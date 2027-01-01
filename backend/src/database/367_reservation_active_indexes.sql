-- 有效预占和未释放绑定的当前读只锁定商品仓下的在用记录。
-- 先查两表全部键列以及同名或等价索引。不得替换既有索引，在线建键不可用时停止。
SELECT COUNT(*) = 9 INTO @allocation_columns_valid
FROM information_schema.COLUMNS c
JOIN information_schema.TABLES t ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME
WHERE c.TABLE_SCHEMA = DATABASE() AND t.TABLE_TYPE = 'BASE TABLE' AND t.ENGINE = 'InnoDB'
  AND c.TABLE_NAME IN ('stock_reservations', 'sale_order_expected_bindings')
  AND c.EXTRA = '' AND c.GENERATION_EXPRESSION = ''
  AND (
    (c.COLUMN_NAME IN ('product_id','warehouse_id') AND c.COLUMN_TYPE = 'bigint unsigned' AND c.IS_NULLABLE = 'NO')
    OR (c.TABLE_NAME = 'stock_reservations' AND c.IS_NULLABLE = 'NO' AND (
      (c.COLUMN_NAME = 'status' AND c.COLUMN_TYPE = 'tinyint unsigned')
      OR (c.COLUMN_NAME = 'ref_type' AND c.COLUMN_TYPE = 'varchar(30)')
      OR (c.COLUMN_NAME = 'ref_id' AND c.COLUMN_TYPE = 'bigint unsigned')
    ))
    OR (c.TABLE_NAME = 'sale_order_expected_bindings' AND (
      (c.COLUMN_NAME = 'released_at' AND c.COLUMN_TYPE = 'datetime' AND c.IS_NULLABLE = 'YES')
      OR (c.COLUMN_NAME = 'sale_order_id' AND c.COLUMN_TYPE = 'bigint unsigned' AND c.IS_NULLABLE = 'NO')
    ))
  );

SELECT COUNT(*) = 2
         AND SUM(actual.idx IS NULL OR (actual.idx = wanted.idx AND actual.cols = wanted.cols AND actual.plain = 1)) = 2,
       MAX(wanted.tbl = 'stock_reservations' AND actual.idx IS NULL),
       MAX(wanted.tbl = 'sale_order_expected_bindings' AND actual.idx IS NULL)
INTO @allocation_indexes_valid, @add_reservation_index, @add_binding_index
FROM (
  SELECT 'stock_reservations' tbl, 'idx_sr_wh_active_ref' idx, 'product_id,warehouse_id,status,ref_type,ref_id' cols
  UNION ALL SELECT 'sale_order_expected_bindings', 'idx_seb_wh_live_sale', 'product_id,warehouse_id,released_at,sale_order_id'
) wanted
LEFT JOIN (
  SELECT TABLE_NAME tbl, INDEX_NAME idx,
         GROUP_CONCAT(COALESCE(COLUMN_NAME, '<expr>') ORDER BY SEQ_IN_INDEX) cols,
         MIN(CASE WHEN NON_UNIQUE = 1 AND INDEX_TYPE = 'BTREE' AND IS_VISIBLE = 'YES'
                       AND COLLATION = 'A' AND SUB_PART IS NULL AND EXPRESSION IS NULL
                  THEN 1 ELSE 0 END) plain
  FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('stock_reservations', 'sale_order_expected_bindings')
  GROUP BY TABLE_NAME, INDEX_NAME
) actual ON actual.tbl = wanted.tbl AND (actual.idx = wanted.idx OR actual.cols = wanted.cols);

SET @allocation_ddl = IF(@allocation_columns_valid AND @allocation_indexes_valid, 'SELECT 1',
  'SELECT `__reservation_index_shape_367__` FROM (SELECT 1 AS ok) AS migration_367');
PREPARE allocation_stmt FROM @allocation_ddl;
EXECUTE allocation_stmt;
DEALLOCATE PREPARE allocation_stmt;

SET @allocation_ddl = IF(@add_reservation_index,
  'ALTER TABLE stock_reservations ADD INDEX idx_sr_wh_active_ref (product_id, warehouse_id, status, ref_type, ref_id), ALGORITHM=INPLACE, LOCK=NONE',
  'SELECT 1');
PREPARE allocation_stmt FROM @allocation_ddl;
EXECUTE allocation_stmt;
DEALLOCATE PREPARE allocation_stmt;

SET @allocation_ddl = IF(@add_binding_index,
  'ALTER TABLE sale_order_expected_bindings ADD INDEX idx_seb_wh_live_sale (product_id, warehouse_id, released_at, sale_order_id), ALGORITHM=INPLACE, LOCK=NONE',
  'SELECT 1');
PREPARE allocation_stmt FROM @allocation_ddl;
EXECUTE allocation_stmt;
DEALLOCATE PREPARE allocation_stmt;
