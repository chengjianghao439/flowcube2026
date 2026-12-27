-- 50 个来源条码各 64 字，另有 49 个分隔符、合箱说明及数量。
-- 先检查两列，遇到未知结构先核实。仅扩大已知长度，已扩容的列不缩短。
SET @container_remark_capacity = (
  SELECT CHARACTER_MAXIMUM_LENGTH FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inventory_containers' AND COLUMN_NAME = 'remark'
    AND DATA_TYPE = 'varchar' AND COLLATION_NAME = 'utf8mb4_unicode_ci' AND COLUMN_COMMENT = ''
    AND COLUMN_DEFAULT IS NULL AND IS_NULLABLE = 'YES' AND EXTRA = ''
);
SET @log_remark_capacity = (
  SELECT CHARACTER_MAXIMUM_LENGTH FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inventory_logs' AND COLUMN_NAME = 'remark'
    AND DATA_TYPE = 'varchar' AND COLLATION_NAME = 'utf8mb4_unicode_ci' AND COLUMN_COMMENT = '备注'
    AND COLUMN_DEFAULT IS NULL AND IS_NULLABLE = 'YES' AND EXTRA = ''
);
SET @check_remark = IF(
  (@container_remark_capacity = 200 OR @container_remark_capacity >= 3300)
    AND (@log_remark_capacity = 500 OR @log_remark_capacity >= 3300)
    AND (SELECT COUNT(*) FROM information_schema.TABLES
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('inventory_containers', 'inventory_logs')
           AND TABLE_TYPE = 'BASE TABLE' AND ENGINE = 'InnoDB') = 2
    AND NOT EXISTS (
      SELECT 1 FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('inventory_containers', 'inventory_logs')
        AND COLUMN_NAME = 'remark'
    ),
  'SELECT 1',
  'SELECT `__flowcube_check_inventory_remark_columns_before_widening__` FROM (SELECT 1 AS ok) AS migration_359'
);
PREPARE remark_stmt FROM @check_remark;
EXECUTE remark_stmt;
DEALLOCATE PREPARE remark_stmt;

SET @widen_container_remark = IF(@container_remark_capacity = 200,
  'ALTER TABLE inventory_containers MODIFY COLUMN remark VARCHAR(3300) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NULL DEFAULT NULL, ALGORITHM=INPLACE, LOCK=NONE',
  'SELECT 1'
);
PREPARE remark_stmt FROM @widen_container_remark;
EXECUTE remark_stmt;
DEALLOCATE PREPARE remark_stmt;

SET @widen_log_remark = IF(@log_remark_capacity = 500,
  'ALTER TABLE inventory_logs MODIFY COLUMN remark VARCHAR(3300) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NULL DEFAULT NULL COMMENT ''备注'', ALGORITHM=INPLACE, LOCK=NONE',
  'SELECT 1'
);
PREPARE remark_stmt FROM @widen_log_remark;
EXECUTE remark_stmt;
DEALLOCATE PREPARE remark_stmt;
