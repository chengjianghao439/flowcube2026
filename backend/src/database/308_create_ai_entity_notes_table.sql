-- FlowCube ERP - Migration 308
-- 小满全公司共享往来对象习惯备注表（客户 / 供应商 / 商品）
-- 幂等执行：仅 CREATE TABLE IF NOT EXISTS。

CREATE TABLE IF NOT EXISTS `ai_entity_notes` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `entity_type` VARCHAR(16) NOT NULL COMMENT 'customer=客户 | supplier=供应商 | product=商品',
  `entity_id` BIGINT UNSIGNED NOT NULL COMMENT '对应主数据表 ID（sale_customers / supply_suppliers / product_items）',
  `entity_name` VARCHAR(160) NOT NULL DEFAULT '' COMMENT '对象名称快照（便于快速检索展示）',
  `category` VARCHAR(32) NOT NULL DEFAULT 'general' COMMENT 'shipping_pref|product_pref|billing_pref|moq_leadtime|pricing_terms|delivery_pref|general',
  `content` VARCHAR(500) NOT NULL COMMENT '全公司共享的往来习惯或业务备注（入库前脱敏）',
  `structured_value_json` JSON DEFAULT NULL COMMENT '可选结构化提取字段（preferredCarrier/avoidCarrier/minFreeShippingAmount 等）',
  `source` VARCHAR(20) NOT NULL DEFAULT 'manual' COMMENT 'explicit=对话显式记住 | manual=面板录入',
  `is_active` TINYINT(1) NOT NULL DEFAULT 1 COMMENT '1=生效 | 0=停用',
  `created_by` BIGINT UNSIGNED NOT NULL COMMENT '创建人 user_id',
  `created_by_name` VARCHAR(80) NOT NULL DEFAULT '' COMMENT '创建人姓名快照',
  `updated_by` BIGINT UNSIGNED DEFAULT NULL COMMENT '最后修改人 user_id',
  `updated_by_name` VARCHAR(80) DEFAULT NULL COMMENT '最后修改人姓名快照',
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  `deleted_at` DATETIME DEFAULT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_ai_en_entity` (`entity_type`, `entity_id`, `is_active`, `deleted_at`),
  KEY `idx_ai_en_type_active` (`entity_type`, `is_active`, `deleted_at`, `updated_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='小满全公司共享往来对象习惯备注（客户/供应商/商品）';
