-- FlowCube ERP - Migration 327
-- 订单出库前拍照留证表：独立存放出库前现场实拍照片（PNG/JPEG/WebP），与主表解耦，出库后永久锁定不可删除。

CREATE TABLE IF NOT EXISTS `warehouse_task_ship_photos` (
  `id`               BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `task_id`          BIGINT UNSIGNED NOT NULL COMMENT '关联仓库任务 ID（warehouse_tasks.id）',
  `sale_order_id`    BIGINT UNSIGNED DEFAULT NULL COMMENT '关联销售单 ID（退货出库为空）',
  `warehouse_id`     BIGINT UNSIGNED NOT NULL COMMENT '仓库 ID（范围校验）',
  `mime_type`        VARCHAR(32)     NOT NULL COMMENT '图片 MIME 类型（image/jpeg|image/png|image/webp）',
  `byte_size`        INT UNSIGNED    NOT NULL COMMENT '图片字节数',
  `sha256`           CHAR(64)        NOT NULL COMMENT '图片 SHA-256 摘要（同任务幂等防重）',
  `photo_data`       MEDIUMBLOB      NOT NULL COMMENT '图片二进制内容（前端压缩后通常 150-300KB，上限 5MB）',
  `remark`           VARCHAR(120)    DEFAULT NULL COMMENT '可选备注',
  `uploaded_by`      BIGINT UNSIGNED DEFAULT NULL COMMENT '上传人 ID',
  `uploaded_by_name` VARCHAR(50)     DEFAULT NULL COMMENT '上传人姓名',
  `created_at`       DATETIME        NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_wt_ship_photos_task_sha` (`task_id`, `sha256`),
  KEY `idx_wt_ship_photos_task` (`task_id`, `id`),
  KEY `idx_wt_ship_photos_sale` (`sale_order_id`, `id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='仓库任务出库前留证照片';
