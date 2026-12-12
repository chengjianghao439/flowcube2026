-- 334_transfer_arrival_discrepancies.sql
-- 调拨到货差异闭环：调入仓 PDA 登记在途未到货差异 -> ERP 审批 -> 调入仓 PDA 执行损耗核销

SET @has_discrepancy_status := (
  SELECT COUNT(*)
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'transfer_orders'
    AND COLUMN_NAME = 'discrepancy_status'
);

SET @ddl_discrepancy_status := IF(
  @has_discrepancy_status = 0,
  'ALTER TABLE transfer_orders ADD COLUMN discrepancy_status TINYINT NOT NULL DEFAULT 0 COMMENT ''到货差异审批状态：0无 1待ERP审批 2已批准待PDA核销'' AFTER closed_reason',
  'SELECT 1'
);

PREPARE stmt_discrepancy_status FROM @ddl_discrepancy_status;
EXECUTE stmt_discrepancy_status;
DEALLOCATE PREPARE stmt_discrepancy_status;

CREATE TABLE IF NOT EXISTS transfer_discrepancies (
  id INT AUTO_INCREMENT PRIMARY KEY,
  transfer_order_id INT NOT NULL COMMENT '关联调拨单ID',
  reason VARCHAR(300) NOT NULL COMMENT '到货差异/运输损耗原因',
  responsible_warehouse_id INT NULL COMMENT '责任仓库ID（可选：调出仓或调入仓）',
  missing_containers_json JSON NOT NULL COMMENT '登记时仍在途未入库的容器快照',
  status TINYINT NOT NULL DEFAULT 1 COMMENT '1待ERP审批 2已批准待PDA核销 3PDA已核销 4已驳回',
  reported_by INT NULL COMMENT 'PDA登记人ID',
  reported_by_name VARCHAR(64) NULL COMMENT 'PDA登记人',
  reported_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '登记时间',
  approved_by INT NULL COMMENT 'ERP审批人ID',
  approved_by_name VARCHAR(64) NULL COMMENT 'ERP审批人',
  approved_at DATETIME NULL COMMENT '审批时间',
  reject_reason VARCHAR(300) NULL COMMENT 'ERP驳回原因',
  executed_by INT NULL COMMENT 'PDA核销人ID',
  executed_by_name VARCHAR(64) NULL COMMENT 'PDA核销人',
  executed_at DATETIME NULL COMMENT 'PDA核销时间',
  device_id VARCHAR(64) NULL COMMENT '执行PDA设备ID',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY idx_td_transfer_status (transfer_order_id, status),
  KEY idx_td_transfer_id (transfer_order_id, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='调拨到货差异审批与PDA核销单';
