-- 333: 盘点盘盈建标与全量 ERP 确认审批（无论有无差异均须 ERP 确认后再由 PDA 执行落账）
-- 以及库存初始化导入待核清单（ERP 导入生成待核单 → PDA 按商品/库位/容器现场核实生效）

SET @col_req := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inventory_checks' AND COLUMN_NAME = 'approval_requested_at');
SET @sql_req := IF(@col_req = 0, 'ALTER TABLE inventory_checks ADD COLUMN approval_requested_at DATETIME NULL COMMENT ''PDA提交ERP确认时间''', 'SELECT 1');
PREPARE s1 FROM @sql_req; EXECUTE s1; DEALLOCATE PREPARE s1;

SET @col_aby := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inventory_checks' AND COLUMN_NAME = 'approved_by');
SET @sql_aby := IF(@col_aby = 0, 'ALTER TABLE inventory_checks ADD COLUMN approved_by INT NULL COMMENT ''ERP确认人ID''', 'SELECT 1');
PREPARE s2 FROM @sql_aby; EXECUTE s2; DEALLOCATE PREPARE s2;

SET @col_abn := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inventory_checks' AND COLUMN_NAME = 'approved_by_name');
SET @sql_abn := IF(@col_abn = 0, 'ALTER TABLE inventory_checks ADD COLUMN approved_by_name VARCHAR(100) NULL COMMENT ''ERP确认人姓名''', 'SELECT 1');
PREPARE s3 FROM @sql_abn; EXECUTE s3; DEALLOCATE PREPARE s3;

SET @col_aat := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inventory_checks' AND COLUMN_NAME = 'approved_at');
SET @sql_aat := IF(@col_aat = 0, 'ALTER TABLE inventory_checks ADD COLUMN approved_at DATETIME NULL COMMENT ''ERP确认通过时间''', 'SELECT 1');
PREPARE s4 FROM @sql_aat; EXECUTE s4; DEALLOCATE PREPARE s4;

SET @col_rej := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inventory_checks' AND COLUMN_NAME = 'reject_reason');
SET @sql_rej := IF(@col_rej = 0, 'ALTER TABLE inventory_checks ADD COLUMN reject_reason VARCHAR(500) NULL COMMENT ''ERP驳回重盘原因''', 'SELECT 1');
PREPARE s5 FROM @sql_rej; EXECUTE s5; DEALLOCATE PREPARE s5;

CREATE TABLE IF NOT EXISTS inventory_check_surplus_entries (
  id                 BIGINT        NOT NULL AUTO_INCREMENT,
  check_id           INT           NOT NULL COMMENT '盘点单 ID',
  check_item_id      INT           NOT NULL COMMENT '盘点明细 ID',
  product_id         INT           NOT NULL COMMENT '商品 ID',
  location_id        INT           NOT NULL COMMENT '盘盈建标库位 ID',
  location_code      VARCHAR(100)  NOT NULL DEFAULT '' COMMENT '库位编码快照',
  qty                DECIMAL(12,2) NOT NULL COMMENT '盘盈数量',
  container_id       INT           NOT NULL COMMENT '新建待激活容器 ID（status=4，待PDA执行落账后转1）',
  barcode            VARCHAR(100)  NOT NULL COMMENT '新建容器条码',
  print_job_id       INT           NULL     COMMENT '手动打印任务 ID',
  label_confirmed_at DATETIME      NULL     COMMENT 'PDA复扫新标签确认时间',
  remark             VARCHAR(300)  NULL,
  created_by         INT           NULL,
  created_by_name    VARCHAR(100)  NULL,
  created_at         DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_icse_check (check_id),
  KEY idx_icse_item (check_item_id),
  UNIQUE KEY uk_icse_container (container_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='盘点无码盘盈建标与复扫记录';

CREATE TABLE IF NOT EXISTS stock_init_batches (
  id               INT           NOT NULL AUTO_INCREMENT,
  batch_no         VARCHAR(64)   NOT NULL COMMENT '期初核实批次号',
  warehouse_id     INT           NOT NULL COMMENT '所属仓库 ID',
  warehouse_name   VARCHAR(100)  NOT NULL DEFAULT '' COMMENT '仓库名称快照',
  mode             VARCHAR(20)   NOT NULL DEFAULT 'opening' COMMENT 'opening期初建账 / reconcile已有库存盘差',
  status           TINYINT       NOT NULL DEFAULT 1 COMMENT '1待核实 2核实中 3已完成 4已取消',
  remark           VARCHAR(500)  NULL,
  created_by       INT           NULL,
  created_by_name  VARCHAR(100)  NULL,
  executed_by      INT           NULL,
  executed_by_name VARCHAR(100)  NULL,
  executed_at      DATETIME      NULL,
  device_id        INT           NULL,
  created_at       DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at       DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  deleted_at       DATETIME      NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uk_stock_init_batch_no (batch_no),
  KEY idx_stock_init_wh_status (warehouse_id, status, deleted_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='库存初始化导入待核批次';

CREATE TABLE IF NOT EXISTS stock_init_items (
  id                INT           NOT NULL AUTO_INCREMENT,
  batch_id          INT           NOT NULL,
  row_index         INT           NOT NULL,
  product_id        INT           NOT NULL,
  product_code      VARCHAR(100)  NOT NULL DEFAULT '',
  product_name      VARCHAR(200)  NOT NULL DEFAULT '',
  unit              VARCHAR(30)   NOT NULL DEFAULT '',
  book_qty_snapshot DECIMAL(12,2) NOT NULL DEFAULT 0.00 COMMENT '导入时该仓账面现货快照',
  target_qty        DECIMAL(12,2) NOT NULL COMMENT '导入目标库存',
  verified_qty      DECIMAL(12,2) NULL     COMMENT 'PDA现场核实实盘总量',
  item_mode         VARCHAR(20)   NOT NULL DEFAULT 'opening' COMMENT 'opening期初建账 / reconcile已有库存盘差',
  status            TINYINT       NOT NULL DEFAULT 1 COMMENT '1待核 2已核',
  verified_at       DATETIME      NULL,
  PRIMARY KEY (id),
  KEY idx_sii_batch (batch_id),
  UNIQUE KEY uk_sii_batch_product (batch_id, product_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='库存初始化导入待核明细';

CREATE TABLE IF NOT EXISTS stock_init_scans (
  id                 BIGINT        NOT NULL AUTO_INCREMENT,
  batch_id           INT           NOT NULL,
  item_id            INT           NOT NULL,
  entry_type         VARCHAR(20)   NOT NULL COMMENT 'existing扫已有箱码 / new_container期初建标',
  container_id       INT           NOT NULL,
  barcode            VARCHAR(100)  NOT NULL,
  location_id        INT           NULL,
  location_code      VARCHAR(100)  NULL,
  qty                DECIMAL(12,2) NOT NULL,
  print_job_id       INT           NULL,
  label_confirmed_at DATETIME      NULL,
  device_id          INT           NULL,
  scanned_by         INT           NULL,
  scanned_by_name    VARCHAR(100)  NULL,
  scanned_at         DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_sis_batch (batch_id),
  KEY idx_sis_item (item_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='库存初始化 PDA 现场核实与建标记录';
