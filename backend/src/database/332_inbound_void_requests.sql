-- 332: 采购收货撤回双段闭环（ERP 发起撤回申请 → PDA 逐箱扫码核实 → PDA 最终执行冲回）
-- 无论容器处于未上架(4)还是已上架(1)，均须由有效绑定的 PDA 逐箱核实后方可作废容器与反冲库存/应付。

SET @col_at := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inbound_tasks' AND COLUMN_NAME = 'void_requested_at');
SET @sql_at := IF(@col_at = 0, 'ALTER TABLE inbound_tasks ADD COLUMN void_requested_at DATETIME NULL COMMENT ''ERP发起撤回收货申请时间''', 'SELECT 1');
PREPARE s1 FROM @sql_at; EXECUTE s1; DEALLOCATE PREPARE s1;

SET @col_by := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inbound_tasks' AND COLUMN_NAME = 'void_requested_by');
SET @sql_by := IF(@col_by = 0, 'ALTER TABLE inbound_tasks ADD COLUMN void_requested_by INT NULL COMMENT ''发起撤回操作员ID''', 'SELECT 1');
PREPARE s2 FROM @sql_by; EXECUTE s2; DEALLOCATE PREPARE s2;

SET @col_bn := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inbound_tasks' AND COLUMN_NAME = 'void_requested_by_name');
SET @sql_bn := IF(@col_bn = 0, 'ALTER TABLE inbound_tasks ADD COLUMN void_requested_by_name VARCHAR(100) NULL COMMENT ''发起撤回操作员姓名''', 'SELECT 1');
PREPARE s3 FROM @sql_bn; EXECUTE s3; DEALLOCATE PREPARE s3;

SET @col_rs := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inbound_tasks' AND COLUMN_NAME = 'void_reason');
SET @sql_rs := IF(@col_rs = 0, 'ALTER TABLE inbound_tasks ADD COLUMN void_reason VARCHAR(500) NULL COMMENT ''撤回收货原因''', 'SELECT 1');
PREPARE s4 FROM @sql_rs; EXECUTE s4; DEALLOCATE PREPARE s4;

CREATE TABLE IF NOT EXISTS inbound_task_void_verifications (
  id               BIGINT       NOT NULL AUTO_INCREMENT,
  task_id          INT          NOT NULL COMMENT '收货任务 ID（inbound_tasks.id）',
  container_id     INT          NOT NULL COMMENT '被核实容器 ID（inventory_containers.id）',
  barcode          VARCHAR(100) NOT NULL COMMENT '容器条码快照',
  container_status TINYINT      NOT NULL COMMENT '核实时容器状态（1已上架 / 4待上架）',
  location_code    VARCHAR(100) NULL     COMMENT '核实时原库位编码快照',
  device_id        INT          NULL     COMMENT 'PDA 设备 ID',
  verified_by      INT          NULL,
  verified_by_name VARCHAR(100) NULL,
  verified_at      DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_itvv_task_container (task_id, container_id),
  KEY idx_itvv_task (task_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='收货撤回 PDA 逐箱实物核实记录';
