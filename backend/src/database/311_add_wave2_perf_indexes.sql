-- 2026-12-03 Wave 2 性能优化索引（幂等条件 DDL，不回改历史迁移）：
--   1. ai_action_proposals(status, expires_at)：支撑每 15 分钟待确认提案过期扫描，消除全表扫描；
--   2. ai_tool_audit_logs(created_at, duration_ms)：支撑审计统计与 90 天清理，消除全表扫描；
--   3. ai_sessions(deleted_at, id)：支撑软删会话分批清理排序，消除全表扫描 + filesort；
--   4. refresh_token_sessions(created_at)：支撑 7 天过期会话清理，消除全表扫描；
--   5. pda_device_sessions(expires_at) / (revoked_at)：支撑过期与吊销设备会话清理。

SET @db = DATABASE();

SET @sql_ai_prop = IF(
  EXISTS (SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'ai_action_proposals')
  AND NOT EXISTS (
    SELECT 1 FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'ai_action_proposals' AND INDEX_NAME = 'idx_ai_proposals_status_expires'
  ),
  'ALTER TABLE ai_action_proposals ADD INDEX idx_ai_proposals_status_expires (status, expires_at)',
  'SELECT 1'
);
PREPARE stmt_ai_prop FROM @sql_ai_prop;
EXECUTE stmt_ai_prop;
DEALLOCATE PREPARE stmt_ai_prop;

SET @sql_ai_audit = IF(
  EXISTS (SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'ai_tool_audit_logs')
  AND NOT EXISTS (
    SELECT 1 FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'ai_tool_audit_logs' AND INDEX_NAME = 'idx_ai_audit_created_duration'
  ),
  'ALTER TABLE ai_tool_audit_logs ADD INDEX idx_ai_audit_created_duration (created_at, duration_ms)',
  'SELECT 1'
);
PREPARE stmt_ai_audit FROM @sql_ai_audit;
EXECUTE stmt_ai_audit;
DEALLOCATE PREPARE stmt_ai_audit;

SET @sql_ai_sess = IF(
  EXISTS (SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'ai_sessions')
  AND NOT EXISTS (
    SELECT 1 FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'ai_sessions' AND INDEX_NAME = 'idx_ai_sessions_deleted_id'
  ),
  'ALTER TABLE ai_sessions ADD INDEX idx_ai_sessions_deleted_id (deleted_at, id)',
  'SELECT 1'
);
PREPARE stmt_ai_sess FROM @sql_ai_sess;
EXECUTE stmt_ai_sess;
DEALLOCATE PREPARE stmt_ai_sess;

SET @sql_rt_sess = IF(
  EXISTS (SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'refresh_token_sessions')
  AND NOT EXISTS (
    SELECT 1 FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'refresh_token_sessions' AND INDEX_NAME = 'idx_refresh_sessions_created'
  ),
  'ALTER TABLE refresh_token_sessions ADD INDEX idx_refresh_sessions_created (created_at)',
  'SELECT 1'
);
PREPARE stmt_rt_sess FROM @sql_rt_sess;
EXECUTE stmt_rt_sess;
DEALLOCATE PREPARE stmt_rt_sess;

SET @sql_pda_exp = IF(
  EXISTS (SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'pda_device_sessions')
  AND NOT EXISTS (
    SELECT 1 FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'pda_device_sessions' AND INDEX_NAME = 'idx_pda_sessions_expires'
  ),
  'ALTER TABLE pda_device_sessions ADD INDEX idx_pda_sessions_expires (expires_at)',
  'SELECT 1'
);
PREPARE stmt_pda_exp FROM @sql_pda_exp;
EXECUTE stmt_pda_exp;
DEALLOCATE PREPARE stmt_pda_exp;

SET @sql_pda_rev = IF(
  EXISTS (SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'pda_device_sessions')
  AND NOT EXISTS (
    SELECT 1 FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'pda_device_sessions' AND INDEX_NAME = 'idx_pda_sessions_revoked'
  ),
  'ALTER TABLE pda_device_sessions ADD INDEX idx_pda_sessions_revoked (revoked_at)',
  'SELECT 1'
);
PREPARE stmt_pda_rev FROM @sql_pda_rev;
EXECUTE stmt_pda_rev;
DEALLOCATE PREPARE stmt_pda_rev;
