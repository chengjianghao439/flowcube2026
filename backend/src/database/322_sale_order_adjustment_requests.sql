-- 322: 执行期销售单改单申请表（销售提交改单申请 → 挂起对应仓库任务 → PDA 仓库同意后才生效）
-- 幂等建表，遵循 DECIMAL(_,2) 数量/金额精度政策，不引入 TRIGGER/FUNCTION。

CREATE TABLE IF NOT EXISTS sale_order_adjustment_requests (
  id BIGINT PRIMARY KEY AUTO_INCREMENT,
  request_no VARCHAR(40) NOT NULL COMMENT '改单申请单号（ADRYYYYMMDDNNN）',
  sale_order_id BIGINT NOT NULL COMMENT '关联销售单 ID',
  sale_order_no VARCHAR(64) NOT NULL COMMENT '销售单号快照',
  warehouse_task_id BIGINT NOT NULL COMMENT '对应挂起的仓库任务 ID',
  warehouse_id BIGINT NOT NULL COMMENT '仓库 ID（用于仓库范围与 PDA 设备仓过滤）',
  status TINYINT NOT NULL DEFAULT 1 COMMENT '1=待PDA审批 2=已同意执行 3=已拒绝 4=已撤回',
  payload_json JSON NOT NULL COMMENT '销售提交的完整改单请求载荷',
  diff_snapshot_json JSON NOT NULL COMMENT '改前/改后商品明细与总额对比快照',
  reason VARCHAR(255) DEFAULT NULL COMMENT '销售申请改单原因',
  requested_by BIGINT DEFAULT NULL COMMENT '申请人用户 ID',
  requested_by_name VARCHAR(64) DEFAULT NULL COMMENT '申请人姓名',
  requested_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '提交时间',
  reviewed_by BIGINT DEFAULT NULL COMMENT 'PDA 审批人用户 ID',
  reviewed_by_name VARCHAR(64) DEFAULT NULL COMMENT 'PDA 审批人姓名',
  reviewed_at DATETIME DEFAULT NULL COMMENT 'PDA 审批时间',
  review_remark VARCHAR(255) DEFAULT NULL COMMENT 'PDA 审批备注/拒绝原因',
  adjustment_id BIGINT DEFAULT NULL COMMENT '同意后若触发物理拆箱/归还，关联的 sale_order_adjustments.id',
  adjustment_no VARCHAR(40) DEFAULT NULL COMMENT '关联改单物理确认单号',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uk_soar_request_no (request_no),
  KEY idx_soar_sale_status (sale_order_id, status),
  KEY idx_soar_task_status (warehouse_task_id, status),
  KEY idx_soar_wh_status (warehouse_id, status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  COMMENT='销售单执行期改单申请（须 PDA 仓库同意后才生效）';
