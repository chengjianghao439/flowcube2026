-- 先核对全部三个清理索引。拒绝同名异形、异名等价或缺表，避免部分执行和重复建键。
-- 只补缺失项，在线 DDL 不可用时停止。保留期限、批量上限和清理条件不变。
SELECT
  COUNT(*) = 3 AND SUM(found.tbl IS NOT NULL) = 3
    AND SUM(actual.idx IS NULL OR (actual.idx = wanted.idx AND actual.cols = wanted.cols AND actual.plain = 1)) = 3,
  MAX(wanted.tbl = 'logistics_tracking_events' AND actual.idx IS NULL),
  MAX(wanted.tbl = 'refresh_token_sessions' AND actual.idx IS NULL),
  MAX(wanted.tbl = 'auth_session_families' AND actual.idx IS NULL)
INTO @retention_valid, @add_tracking, @add_refresh, @add_family
FROM (
  SELECT 'logistics_tracking_events' tbl, 'idx_lte_created_at' idx, 'created_at' cols
  UNION ALL SELECT 'refresh_token_sessions', 'idx_refresh_sessions_revoked', 'revoked_at'
  UNION ALL SELECT 'auth_session_families', 'idx_auth_family_retention', 'revoked_at,created_at'
) wanted
LEFT JOIN (
  SELECT TABLE_NAME tbl FROM information_schema.TABLES
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE'
) found ON found.tbl = wanted.tbl
LEFT JOIN (
  SELECT TABLE_NAME tbl, INDEX_NAME idx,
         GROUP_CONCAT(COALESCE(COLUMN_NAME, '<expr>') ORDER BY SEQ_IN_INDEX) cols,
         MIN(CASE WHEN NON_UNIQUE = 1 AND INDEX_TYPE = 'BTREE' AND IS_VISIBLE = 'YES'
                       AND COLLATION = 'A' AND SUB_PART IS NULL AND EXPRESSION IS NULL
                  THEN 1 ELSE 0 END) plain
  FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('logistics_tracking_events', 'refresh_token_sessions', 'auth_session_families')
  GROUP BY TABLE_NAME, INDEX_NAME
) actual ON actual.tbl = wanted.tbl AND (actual.idx = wanted.idx OR actual.cols = wanted.cols);

SET @retention_ddl = IF(@retention_valid, 'SELECT 1',
  'SELECT `__retention_index_shape_365__` FROM (SELECT 1 AS ok) AS migration_365');
PREPARE retention_stmt FROM @retention_ddl;
EXECUTE retention_stmt;
DEALLOCATE PREPARE retention_stmt;

SET @retention_ddl = IF(@add_tracking,
  'ALTER TABLE logistics_tracking_events ADD INDEX idx_lte_created_at (created_at), ALGORITHM=INPLACE, LOCK=NONE', 'SELECT 1');
PREPARE retention_stmt FROM @retention_ddl;
EXECUTE retention_stmt;
DEALLOCATE PREPARE retention_stmt;

SET @retention_ddl = IF(@add_refresh,
  'ALTER TABLE refresh_token_sessions ADD INDEX idx_refresh_sessions_revoked (revoked_at), ALGORITHM=INPLACE, LOCK=NONE', 'SELECT 1');
PREPARE retention_stmt FROM @retention_ddl;
EXECUTE retention_stmt;
DEALLOCATE PREPARE retention_stmt;

SET @retention_ddl = IF(@add_family,
  'ALTER TABLE auth_session_families ADD INDEX idx_auth_family_retention (revoked_at, created_at), ALGORITHM=INPLACE, LOCK=NONE', 'SELECT 1');
PREPARE retention_stmt FROM @retention_ddl;
EXECUTE retention_stmt;
DEALLOCATE PREPARE retention_stmt;
