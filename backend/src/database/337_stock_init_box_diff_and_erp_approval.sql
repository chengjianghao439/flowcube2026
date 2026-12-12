-- 337: 期初核实逐箱防漏扫与 ERP 差异确认审批
-- 1) stock_init_batches 扩展状态 5(待ERP确认) / 6(ERP已确认待PDA落账) 与审批留痕列
-- 2) stock_init_scans 新增 missing_reason，支持显式登记缺失/盘亏箱原因，杜绝漏扫静默清零

SET @c1 := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'stock_init_batches' AND COLUMN_NAME = 'approval_requested_at');
SET @s1 := IF(@c1 = 0, 'ALTER TABLE stock_init_batches ADD COLUMN approval_requested_at DATETIME NULL COMMENT ''PDA提交ERP差异确认时间''', 'SELECT 1');
PREPARE p337_1 FROM @s1; EXECUTE p337_1; DEALLOCATE PREPARE p337_1;

SET @c2 := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'stock_init_batches' AND COLUMN_NAME = 'approved_by');
SET @s2 := IF(@c2 = 0, 'ALTER TABLE stock_init_batches ADD COLUMN approved_by INT NULL COMMENT ''ERP确认人ID''', 'SELECT 1');
PREPARE p337_2 FROM @s2; EXECUTE p337_2; DEALLOCATE PREPARE p337_2;

SET @c3 := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'stock_init_batches' AND COLUMN_NAME = 'approved_by_name');
SET @s3 := IF(@c3 = 0, 'ALTER TABLE stock_init_batches ADD COLUMN approved_by_name VARCHAR(100) NULL COMMENT ''ERP确认人姓名''', 'SELECT 1');
PREPARE p337_3 FROM @s3; EXECUTE p337_3; DEALLOCATE PREPARE p337_3;

SET @c4 := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'stock_init_batches' AND COLUMN_NAME = 'approved_at');
SET @s4 := IF(@c4 = 0, 'ALTER TABLE stock_init_batches ADD COLUMN approved_at DATETIME NULL COMMENT ''ERP确认通过时间''', 'SELECT 1');
PREPARE p337_4 FROM @s4; EXECUTE p337_4; DEALLOCATE PREPARE p337_4;

SET @c5 := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'stock_init_batches' AND COLUMN_NAME = 'reject_reason');
SET @s5 := IF(@c5 = 0, 'ALTER TABLE stock_init_batches ADD COLUMN reject_reason VARCHAR(500) NULL COMMENT ''ERP驳回重核原因''', 'SELECT 1');
PREPARE p337_5 FROM @s5; EXECUTE p337_5; DEALLOCATE PREPARE p337_5;

SET @c6 := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'stock_init_scans' AND COLUMN_NAME = 'missing_reason');
SET @s6 := IF(@c6 = 0, 'ALTER TABLE stock_init_scans ADD COLUMN missing_reason VARCHAR(300) NULL COMMENT ''显式登记盘亏/缺失原因''', 'SELECT 1');
PREPARE p337_6 FROM @s6; EXECUTE p337_6; DEALLOCATE PREPARE p337_6;
