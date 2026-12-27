-- 兼容已约定的 128 字符请求键，保留原排序规则、动作维度和原键回放。
-- 只扩已知 80 字符列。已满足上限的列不缩短。
SET @op_key_width = (
  SELECT CHARACTER_MAXIMUM_LENGTH
    FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'operation_requests' AND COLUMN_NAME = 'request_key'
     AND DATA_TYPE = 'varchar' AND CHARACTER_SET_NAME = 'utf8mb4' AND COLLATION_NAME = 'utf8mb4_unicode_ci'
     AND IS_NULLABLE = 'NO' AND COLUMN_DEFAULT IS NULL AND OCTET_LENGTH(COLUMN_COMMENT) = 0
     AND EXTRA = '' AND GENERATION_EXPRESSION = ''
);
SET @op_key_guard = IF(
  (@op_key_width = 80 OR @op_key_width >= 128)
  AND EXISTS (
    SELECT 1 FROM information_schema.TABLES
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'operation_requests'
       AND TABLE_TYPE = 'BASE TABLE' AND ENGINE = 'InnoDB'
       AND (@op_key_width >= 128 OR (ROW_FORMAT = 'Dynamic' AND @@innodb_page_size >= 8192))
  )
  AND (SELECT COUNT(*) FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'operation_requests'
          AND ((COLUMN_NAME = 'action' AND DATA_TYPE = 'varchar'
                AND CHARACTER_SET_NAME = 'utf8mb4' AND CHARACTER_MAXIMUM_LENGTH = 80)
            OR (COLUMN_NAME = 'user_id' AND DATA_TYPE = 'bigint'))) = 2
  AND EXISTS (
    SELECT 1 FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'operation_requests'
       AND INDEX_NAME = 'uk_operation_requests_key'
     GROUP BY TABLE_NAME, INDEX_NAME
    HAVING COUNT(*) = 3
       AND SUM(NON_UNIQUE = 0 AND INDEX_TYPE = 'BTREE' AND IS_VISIBLE = 'YES'
               AND SUB_PART IS NULL AND COLLATION = 'A'
               AND ((SEQ_IN_INDEX = 1 AND COLUMN_NAME = 'request_key')
                 OR (SEQ_IN_INDEX = 2 AND COLUMN_NAME = 'action')
                 OR (SEQ_IN_INDEX = 3 AND COLUMN_NAME = 'user_id'))) = 3
  )
  AND NOT EXISTS (
    SELECT 1 FROM information_schema.KEY_COLUMN_USAGE
     WHERE REFERENCED_TABLE_NAME IS NOT NULL
       AND ((TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'operation_requests' AND COLUMN_NAME = 'request_key')
         OR (REFERENCED_TABLE_SCHEMA = DATABASE() AND REFERENCED_TABLE_NAME = 'operation_requests'
             AND REFERENCED_COLUMN_NAME = 'request_key'))
  ),
  'SELECT 1',
  'SELECT `__flowcube_check_operation_request_key_before_widening__` FROM (SELECT 1 AS ok) AS migration_362'
);
PREPARE op_key_stmt FROM @op_key_guard;
EXECUTE op_key_stmt;
DEALLOCATE PREPARE op_key_stmt;

SET @op_key_ddl = IF(@op_key_width = 80,
  'ALTER TABLE operation_requests MODIFY COLUMN request_key VARCHAR(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL, ALGORITHM=INPLACE, LOCK=NONE',
  'SELECT 1'
);
PREPARE op_key_stmt FROM @op_key_ddl;
EXECUTE op_key_stmt;
DEALLOCATE PREPARE op_key_stmt;
