-- 329: 退货出库（采购退货 / 销售退货返货）逐箱实物条码核对落库表
-- 替代原仅前端核对单张条码的临时态：多箱退货必须逐箱扫码核对并持久化证据，出库事务强校验全部锁定箱均已核对。
CREATE TABLE IF NOT EXISTS warehouse_task_return_verifications (
  id               BIGINT       NOT NULL AUTO_INCREMENT,
  task_id          INT          NOT NULL COMMENT '仓库任务 ID（warehouse_tasks.id）',
  container_id     INT          NOT NULL COMMENT '本任务锁定的库存容器 ID（inventory_containers.id）',
  barcode          VARCHAR(100) NOT NULL COMMENT '核对时的容器条码快照',
  device_id        INT          NULL     COMMENT 'PDA 设备 ID（pda_devices.id）',
  verified_by      INT          NULL     COMMENT '核对操作员 ID',
  verified_by_name VARCHAR(100) NULL     COMMENT '核对操作员姓名',
  verified_at      DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '核对时间',
  PRIMARY KEY (id),
  UNIQUE KEY uk_wtrv_task_container (task_id, container_id),
  KEY idx_wtrv_task (task_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='退货出库逐箱实物条码核对记录';
