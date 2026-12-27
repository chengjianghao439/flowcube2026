-- 为 printers 增加打印模式字段：支持系统驱动通用打印（默认）与 ZPL/TSPL RAW 直打
SET @col_exists := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'printers'
    AND COLUMN_NAME = 'print_mode'
);
SET @ddl := IF(
  @col_exists = 0,
  'ALTER TABLE `printers` ADD COLUMN `print_mode` VARCHAR(32) NOT NULL DEFAULT ''driver'' COMMENT ''打印模式：driver(系统驱动通用)/zpl_raw(ZPL直打)/tspl_raw(TSPL直打)'' AFTER `type`',
  'DO 0'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
