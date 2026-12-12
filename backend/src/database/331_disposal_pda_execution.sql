-- 331: 呆滞库存报废出库 PDA 实扫来源容器留痕表
-- 审批通过的处置单必须由有效绑定的 PDA 扫描具体来源箱码后精准扣减，不再由 ERP FIFO 盲扣。
CREATE TABLE IF NOT EXISTS inventory_disposal_scans (
  id               BIGINT        NOT NULL AUTO_INCREMENT,
  disposal_id      INT           NOT NULL COMMENT '处置单 ID（inventory_disposal_orders.id）',
  disposal_item_id INT           NOT NULL COMMENT '处置明细 ID（inventory_disposal_items.id）',
  container_id     INT           NOT NULL COMMENT '实扫扣减的容器 ID',
  barcode          VARCHAR(100)  NOT NULL COMMENT '容器条码快照',
  qty              DECIMAL(12,2) NOT NULL COMMENT '本箱报废扣减数量',
  remaining_after  DECIMAL(12,2) NOT NULL COMMENT '扣减后容器余量',
  device_id        INT           NULL     COMMENT 'PDA 设备 ID',
  scanned_by       INT           NULL,
  scanned_by_name  VARCHAR(100)  NULL,
  scanned_at       DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_ids_disposal (disposal_id),
  KEY idx_ids_container (container_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='呆滞报废 PDA 实扫来源容器记录';
