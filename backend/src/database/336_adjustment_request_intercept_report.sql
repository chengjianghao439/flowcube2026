-- 336: 销售执行期改单改为「PDA 回报现场可否截停，ERP 拍板确认生效或终止」
-- PDA 不再直接批准或拒绝销售改单，仅记录现场核查结果；ERP 根据回报确认生效（5→2）或撤回/终止（1/5/6→4）。

SET @c1 := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sale_order_adjustment_requests' AND COLUMN_NAME = 'pda_intercept_status');
SET @s1 := IF(@c1 = 0, 'ALTER TABLE sale_order_adjustment_requests ADD COLUMN pda_intercept_status TINYINT NOT NULL DEFAULT 0 COMMENT ''0未回报 1可截停待ERP确认 2无法截停''', 'SELECT 1');
PREPARE p336_1 FROM @s1; EXECUTE p336_1; DEALLOCATE PREPARE p336_1;

SET @c2 := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sale_order_adjustment_requests' AND COLUMN_NAME = 'pda_reported_by');
SET @s2 := IF(@c2 = 0, 'ALTER TABLE sale_order_adjustment_requests ADD COLUMN pda_reported_by BIGINT NULL COMMENT ''PDA现场回报人ID''', 'SELECT 1');
PREPARE p336_2 FROM @s2; EXECUTE p336_2; DEALLOCATE PREPARE p336_2;

SET @c3 := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sale_order_adjustment_requests' AND COLUMN_NAME = 'pda_reported_by_name');
SET @s3 := IF(@c3 = 0, 'ALTER TABLE sale_order_adjustment_requests ADD COLUMN pda_reported_by_name VARCHAR(64) NULL COMMENT ''PDA现场回报人姓名''', 'SELECT 1');
PREPARE p336_3 FROM @s3; EXECUTE p336_3; DEALLOCATE PREPARE p336_3;

SET @c4 := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sale_order_adjustment_requests' AND COLUMN_NAME = 'pda_reported_at');
SET @s4 := IF(@c4 = 0, 'ALTER TABLE sale_order_adjustment_requests ADD COLUMN pda_reported_at DATETIME NULL COMMENT ''PDA现场回报时间''', 'SELECT 1');
PREPARE p336_4 FROM @s4; EXECUTE p336_4; DEALLOCATE PREPARE p336_4;

SET @c5 := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sale_order_adjustment_requests' AND COLUMN_NAME = 'pda_report_remark');
SET @s5 := IF(@c5 = 0, 'ALTER TABLE sale_order_adjustment_requests ADD COLUMN pda_report_remark VARCHAR(255) NULL COMMENT ''PDA现场截停说明/无法截停原因''', 'SELECT 1');
PREPARE p336_5 FROM @s5; EXECUTE p336_5; DEALLOCATE PREPARE p336_5;

SET @c6 := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sale_order_adjustment_requests' AND COLUMN_NAME = 'pda_device_id');
SET @s6 := IF(@c6 = 0, 'ALTER TABLE sale_order_adjustment_requests ADD COLUMN pda_device_id INT NULL COMMENT ''PDA现场回报设备ID''', 'SELECT 1');
PREPARE p336_6 FROM @s6; EXECUTE p336_6; DEALLOCATE PREPARE p336_6;
