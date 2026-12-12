-- 补打原因仅记录本次请求的业务背景，历史记录保持为空。
SET @print_reason_ddl = IF(NOT EXISTS (
  SELECT 1 FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='print_jobs' AND COLUMN_NAME='reprint_reason'
), 'ALTER TABLE print_jobs ADD COLUMN reprint_reason VARCHAR(100) NULL', 'SELECT 1');
PREPARE print_reason_stmt FROM @print_reason_ddl;
EXECUTE print_reason_stmt;
DEALLOCATE PREPARE print_reason_stmt;
