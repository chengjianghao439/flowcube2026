-- 2026-11-30 性能优化索引（幂等条件 DDL，不回改历史迁移）：
--   1. print_jobs(status, updated_at)：支撑 purgeFinishedJobs 分批按保留窗口删除已完成/失败打印任务；
--   2. operation_logs(path(100), status_code)：支撑单据动态面板（document-activity）按路由路径检索，消除全表扫描。

SET @db = DATABASE();

SET @sql_pj = IF(
  EXISTS (
    SELECT 1 FROM information_schema.TABLES
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'print_jobs'
  )
  AND NOT EXISTS (
    SELECT 1 FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'print_jobs'
       AND INDEX_NAME = 'idx_print_jobs_status_updated'
  ),
  'ALTER TABLE print_jobs ADD INDEX idx_print_jobs_status_updated (status, updated_at)',
  'SELECT 1'
);
PREPARE stmt_pj FROM @sql_pj;
EXECUTE stmt_pj;
DEALLOCATE PREPARE stmt_pj;

SET @sql_op = IF(
  EXISTS (
    SELECT 1 FROM information_schema.TABLES
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'operation_logs'
  )
  AND NOT EXISTS (
    SELECT 1 FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'operation_logs'
       AND INDEX_NAME = 'idx_oplogs_path_status'
  ),
  'ALTER TABLE operation_logs ADD INDEX idx_oplogs_path_status (path(100), status_code)',
  'SELECT 1'
);
PREPARE stmt_op FROM @sql_op;
EXECUTE stmt_op;
DEALLOCATE PREPARE stmt_op;
