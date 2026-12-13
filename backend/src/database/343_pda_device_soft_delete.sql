-- 删除已停用的 PDA 时保留设备码和历史会话的外键，现有报废状态不变。
SET @pda_delete_ddl = IF(
  EXISTS (
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'pda_devices' AND COLUMN_NAME = 'deleted_at'
  ),
  'SELECT 1',
  'ALTER TABLE pda_devices ADD COLUMN deleted_at DATETIME NULL COMMENT ''设备删除时间'''
);
PREPARE pda_delete_stmt FROM @pda_delete_ddl;
EXECUTE pda_delete_stmt;
DEALLOCATE PREPARE pda_delete_stmt;
