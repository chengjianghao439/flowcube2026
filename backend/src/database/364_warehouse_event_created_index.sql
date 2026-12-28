-- 031 已为任务事件建立时间索引。仅在 212 增加的索引与它完全一致时移除副本。
-- 保留索引缺失，或同名索引另有列、排序、可见性、约束或备注时停止，交由维护人员核对。
SET @event_time_ddl = (
  SELECT CASE
    WHEN COUNT(*) NOT IN (1, 2)
      OR SUM(INDEX_NAME = 'idx_created_at') <> 1
      OR SUM(CASE WHEN SEQ_IN_INDEX = 1 AND COLUMN_NAME = 'created_at' AND EXPRESSION IS NULL
                  AND NON_UNIQUE = 1 AND INDEX_TYPE = 'BTREE' AND IS_VISIBLE = 'YES'
                  AND SUB_PART IS NULL AND COLLATION = 'A' AND OCTET_LENGTH(INDEX_COMMENT) = 0
                  THEN 1 ELSE 0 END) <> COUNT(*)
      THEN 'SELECT `__warehouse_event_time_index_shape_364__` FROM (SELECT 1 AS ok) AS migration_364'
    WHEN COUNT(*) = 2 THEN 'ALTER TABLE warehouse_task_events DROP INDEX idx_wt_events_created_at, ALGORITHM=INPLACE, LOCK=NONE'
    ELSE 'SELECT 1'
  END
  FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'warehouse_task_events'
    AND INDEX_NAME IN ('idx_created_at', 'idx_wt_events_created_at')
);
PREPARE event_time_stmt FROM @event_time_ddl;
EXECUTE event_time_stmt;
DEALLOCATE PREPARE event_time_stmt;
