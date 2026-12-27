-- 只记录新分仓时识别出的旧录入单位依据。已有行不回填，数量、价格、金额及库存字段保持原值。
SET @split_origin_table = (SELECT COUNT(*) FROM information_schema.TABLES
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sale_order_items' AND TABLE_TYPE = 'BASE TABLE' AND ENGINE = 'InnoDB');
SET @split_origin_exists = (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sale_order_items' AND COLUMN_NAME = 'split_price_origin');
SET @split_origin_compatible = (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sale_order_items' AND COLUMN_NAME = 'split_price_origin'
    AND DATA_TYPE = 'json' AND IS_NULLABLE = 'YES' AND COLUMN_DEFAULT IS NULL
    AND EXTRA = '' AND GENERATION_EXPRESSION = ''
    AND CAST(COLUMN_COMMENT AS BINARY) = CAST('分仓前非直接报价的原录入依据，仅供历史价排除' AS BINARY));
SET @split_origin_sql = IF(
  @split_origin_table = 1 AND @split_origin_exists = 0,
  'ALTER TABLE sale_order_items ADD COLUMN split_price_origin JSON NULL COMMENT ''分仓前非直接报价的原录入依据，仅供历史价排除''',
  IF(@split_origin_table = 1 AND @split_origin_compatible = 1, 'SELECT 1',
    'SELECT `__flowcube_check_sale_split_price_origin__` FROM (SELECT 1 AS ok) AS migration_361')
);
PREPARE split_origin_stmt FROM @split_origin_sql;
EXECUTE split_origin_stmt;
DEALLOCATE PREPARE split_origin_stmt;
