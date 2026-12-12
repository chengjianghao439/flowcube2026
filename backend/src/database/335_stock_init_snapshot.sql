-- 335: 期初核实明细补充核实依据与零实盘显式确认标记
-- 避免落账阶段误清零核实后新上架的在库条码，并区分「未扫码」与「显式确认零实盘」。

SET @col_snap := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = DATABASE()
     AND TABLE_NAME = 'stock_init_items'
     AND COLUMN_NAME = 'verified_snapshot_json'
);
SET @sql_snap := IF(
  @col_snap = 0,
  'ALTER TABLE stock_init_items ADD COLUMN verified_snapshot_json JSON NULL COMMENT ''PDA核实时本仓未锁定在库条码依据''',
  'SELECT 1'
);
PREPARE s_335_1 FROM @sql_snap; EXECUTE s_335_1; DEALLOCATE PREPARE s_335_1;

SET @col_zero := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = DATABASE()
     AND TABLE_NAME = 'stock_init_items'
     AND COLUMN_NAME = 'zero_confirmed'
);
SET @sql_zero := IF(
  @col_zero = 0,
  'ALTER TABLE stock_init_items ADD COLUMN zero_confirmed TINYINT(1) NOT NULL DEFAULT 0 COMMENT ''是否显式确认零实盘''',
  'SELECT 1'
);
PREPARE s_335_2 FROM @sql_zero; EXECUTE s_335_2; DEALLOCATE PREPARE s_335_2;
