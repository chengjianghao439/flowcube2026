-- 旧库区名成为仓内区域。库位编码、旧 zone 和现有条码不重写。
CREATE TABLE IF NOT EXISTS warehouse_areas (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  warehouse_id BIGINT UNSIGNED NOT NULL,
  name VARCHAR(20) NOT NULL,
  status TINYINT NOT NULL DEFAULT 1,
  UNIQUE KEY uk_area_name (warehouse_id, name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

SET @area_ddl = IF(NOT EXISTS (
  SELECT 1 FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='warehouse_racks' AND COLUMN_NAME='area_id'
), 'ALTER TABLE warehouse_racks ADD COLUMN area_id BIGINT UNSIGNED NULL', 'SELECT 1');
PREPARE area_stmt FROM @area_ddl;
EXECUTE area_stmt;
DEALLOCATE PREPARE area_stmt;

SET @area_ddl = IF(NOT EXISTS (
  SELECT 1 FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='printer_bindings' AND COLUMN_NAME='area_ids'
), 'ALTER TABLE printer_bindings ADD COLUMN area_ids JSON NULL', 'SELECT 1');
PREPARE area_stmt FROM @area_ddl;
EXECUTE area_stmt;
DEALLOCATE PREPARE area_stmt;

SET @area_ddl = IF(NOT EXISTS (
  SELECT 1 FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='printer_bindings' AND COLUMN_NAME='binding_slot'
), 'ALTER TABLE printer_bindings ADD COLUMN binding_slot BIGINT UNSIGNED GENERATED ALWAYS AS (IF(warehouse_id=0,0,printer_id)) STORED', 'SELECT 1');
PREPARE area_stmt FROM @area_ddl;
EXECUTE area_stmt;
DEALLOCATE PREPARE area_stmt;

SET @area_ddl = IF(NOT EXISTS (
  SELECT 1 FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='printer_bindings' AND INDEX_NAME='uk_binding_slot'
), 'ALTER TABLE printer_bindings ADD UNIQUE KEY uk_binding_slot (warehouse_id,print_type,binding_slot)', 'SELECT 1');
PREPARE area_stmt FROM @area_ddl;
EXECUTE area_stmt;
DEALLOCATE PREPARE area_stmt;

SET @area_ddl = IF(EXISTS (
  SELECT 1 FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='printer_bindings' AND INDEX_NAME='uk_wh_print_type'
), 'ALTER TABLE printer_bindings DROP INDEX uk_wh_print_type', 'SELECT 1');
PREPARE area_stmt FROM @area_ddl;
EXECUTE area_stmt;
DEALLOCATE PREPARE area_stmt;

SET @area_ddl = IF(NOT EXISTS (
  SELECT 1 FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='print_jobs' AND COLUMN_NAME='dispatch_batch'
), 'ALTER TABLE print_jobs ADD COLUMN dispatch_batch CHAR(36) NULL', 'SELECT 1');
PREPARE area_stmt FROM @area_ddl;
EXECUTE area_stmt;
DEALLOCATE PREPARE area_stmt;

SET @area_ddl = IF(NOT EXISTS (
  SELECT 1 FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='print_jobs' AND INDEX_NAME='idx_print_batch'
), 'ALTER TABLE print_jobs ADD INDEX idx_print_batch (dispatch_batch)', 'SELECT 1');
PREPARE area_stmt FROM @area_ddl;
EXECUTE area_stmt;
DEALLOCATE PREPARE area_stmt;

INSERT INTO warehouse_areas (warehouse_id,name)
SELECT DISTINCT warehouse_id,TRIM(zone) FROM warehouse_racks
WHERE area_id IS NULL AND deleted_at IS NULL AND TRIM(zone)<>''
ON DUPLICATE KEY UPDATE name=warehouse_areas.name;

UPDATE warehouse_racks r
JOIN warehouse_areas a ON a.warehouse_id=r.warehouse_id AND a.name=TRIM(r.zone)
SET r.area_id=a.id
WHERE r.area_id IS NULL AND r.deleted_at IS NULL;
