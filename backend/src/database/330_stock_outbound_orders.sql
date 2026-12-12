-- 330: 「其他出库」申请单与 PDA 扫码扣减留痕表
-- 替代原 ERP 直接调用 POST /api/inventory/outbound FIFO 盲扣库存：
-- ERP 负责建立/提交/取消其他出库申请，PDA 扫描实际来源箱码并确认扣减量后由后端单事务精准扣箱落账。
CREATE TABLE IF NOT EXISTS stock_outbound_orders (
  id               INT           NOT NULL AUTO_INCREMENT,
  order_no         VARCHAR(64)   NOT NULL COMMENT '其他出库单号',
  warehouse_id     INT           NOT NULL COMMENT '出库仓库 ID',
  warehouse_name   VARCHAR(100)  NOT NULL DEFAULT '' COMMENT '出库仓库名称快照',
  reason_type      VARCHAR(32)   NOT NULL DEFAULT 'other' COMMENT '出库原因：sample样品 / internal_use领用 / damage损耗 / other其他',
  remark           VARCHAR(500)  NULL     COMMENT '备注说明',
  status           TINYINT       NOT NULL DEFAULT 1 COMMENT '1草稿 2待出库(已下发PDA) 3已完成 4已取消',
  created_by       INT           NULL,
  created_by_name  VARCHAR(100)  NULL,
  submitted_at     DATETIME      NULL,
  executed_by      INT           NULL,
  executed_by_name VARCHAR(100)  NULL,
  executed_at      DATETIME      NULL,
  device_id        INT           NULL,
  created_at       DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at       DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  deleted_at       DATETIME      NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uk_stock_outbound_order_no (order_no),
  KEY idx_stock_outbound_wh_status (warehouse_id, status, deleted_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='其他出库申请单';

CREATE TABLE IF NOT EXISTS stock_outbound_order_items (
  id             INT            NOT NULL AUTO_INCREMENT,
  order_id       INT            NOT NULL,
  product_id     INT            NOT NULL,
  product_code   VARCHAR(100)   NOT NULL DEFAULT '',
  product_name   VARCHAR(200)   NOT NULL DEFAULT '',
  unit           VARCHAR(30)    NOT NULL DEFAULT '',
  required_qty   DECIMAL(12,2)  NOT NULL COMMENT '申请出库数量',
  executed_qty   DECIMAL(12,2)  NOT NULL DEFAULT 0.00 COMMENT 'PDA 实际出库数量',
  supplier_id    INT            NULL,
  unit_price     DECIMAL(14,4)  NULL,
  remark         VARCHAR(300)   NULL,
  PRIMARY KEY (id),
  KEY idx_soi_order (order_id),
  KEY idx_soi_product (product_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='其他出库申请明细';

CREATE TABLE IF NOT EXISTS stock_outbound_order_scans (
  id               BIGINT        NOT NULL AUTO_INCREMENT,
  order_id         INT           NOT NULL,
  item_id          INT           NOT NULL,
  container_id     INT           NOT NULL,
  barcode          VARCHAR(100)  NOT NULL,
  deducted_qty     DECIMAL(12,2) NOT NULL,
  remaining_after  DECIMAL(12,2) NOT NULL,
  device_id        INT           NULL,
  scanned_by       INT           NULL,
  scanned_by_name  VARCHAR(100)  NULL,
  scanned_at       DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_soos_order (order_id),
  KEY idx_soos_container (container_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='其他出库 PDA 实扫来源容器记录';
