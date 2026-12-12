-- 盘点正式明细仅保留范围内在库条码摘要与已核对库位。旧记录不推断现场核对结果。
SET @stockcheck_count_scope_ddl = IF(
  EXISTS (
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inventory_check_items' AND COLUMN_NAME = 'count_scope_json'
  ),
  'SELECT 1',
  'ALTER TABLE inventory_check_items ADD COLUMN count_scope_json JSON NULL COMMENT ''正式盘点的账面摘要与已核对库位'''
);
PREPARE stockcheck_count_scope_stmt FROM @stockcheck_count_scope_ddl;
EXECUTE stockcheck_count_scope_stmt;
DEALLOCATE PREPARE stockcheck_count_scope_stmt;
