-- FlowCube ERP - Migration 306
-- 小满用户级长期记忆（操作习惯）、对话反馈与分级经验库闭环
-- 幂等执行：仅 CREATE TABLE IF NOT EXISTS。

CREATE TABLE IF NOT EXISTS `ai_user_memories` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `user_id` BIGINT UNSIGNED NOT NULL COMMENT '所属员工 user_id（强隔离，绝不跨账号读取）',
  `memory_key` VARCHAR(100) NOT NULL COMMENT '同用户下唯一记忆键（如 default_warehouse / alias:远山）',
  `category` VARCHAR(32) NOT NULL DEFAULT 'workflow_habit' COMMENT 'default_warehouse|customer_alias|product_alias|output_style|workflow_habit',
  `content` VARCHAR(400) NOT NULL COMMENT '人类可读习惯描述',
  `structured_value_json` JSON DEFAULT NULL COMMENT '结构化值（如 warehouseId/warehouseName/alias/target）',
  `source` VARCHAR(20) NOT NULL DEFAULT 'explicit' COMMENT 'explicit=对话显式记住 | manual=面板手填 | suggested=确认采纳',
  `is_active` TINYINT(1) NOT NULL DEFAULT 1,
  `hit_count` INT UNSIGNED NOT NULL DEFAULT 0,
  `last_used_at` DATETIME DEFAULT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  `deleted_at` DATETIME DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_ai_mem_user_key` (`user_id`, `memory_key`),
  KEY `idx_ai_mem_user_active` (`user_id`, `is_active`, `deleted_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='小满用户级长期记忆（操作习惯）';

CREATE TABLE IF NOT EXISTS `ai_conversation_feedback` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `user_id` BIGINT UNSIGNED NOT NULL COMMENT '反馈人 user_id',
  `user_name` VARCHAR(80) NOT NULL DEFAULT '' COMMENT '反馈人姓名快照',
  `conversation_id` VARCHAR(64) DEFAULT NULL COMMENT '会话编号',
  `task_id` VARCHAR(100) DEFAULT NULL COMMENT '关联小满任务编号',
  `turn_seq` INT UNSIGNED DEFAULT NULL COMMENT '消息轮次序号',
  `rating` VARCHAR(10) NOT NULL COMMENT 'up=有帮助 | down=需纠错',
  `issue_type` VARCHAR(32) DEFAULT NULL COMMENT 'wrong_intent|wrong_product|wrong_rule|wrong_tone|missing_knowledge|other',
  `user_query` VARCHAR(1000) NOT NULL DEFAULT '' COMMENT '脱敏后的员工提问摘录',
  `assistant_reply_excerpt` VARCHAR(1000) NOT NULL DEFAULT '' COMMENT '脱敏后的小满答复摘录',
  `correction_note` VARCHAR(1000) DEFAULT NULL COMMENT '员工填写的纠错说明',
  `status` VARCHAR(20) NOT NULL DEFAULT 'pending' COMMENT 'pending=待审核 | adopted=已采纳沉淀 | dismissed=已忽略',
  `reviewed_by` BIGINT UNSIGNED DEFAULT NULL,
  `reviewed_by_name` VARCHAR(80) DEFAULT NULL,
  `reviewed_at` DATETIME DEFAULT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_ai_fb_status_created` (`status`, `created_at`),
  KEY `idx_ai_fb_user` (`user_id`, `created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='小满单轮对话赞/踩纠错反馈表';

CREATE TABLE IF NOT EXISTS `ai_experience_rules` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `scope` VARCHAR(16) NOT NULL DEFAULT 'personal' COMMENT 'personal=仅本人即时生效 | global=管理员审核后全员生效',
  `owner_user_id` BIGINT UNSIGNED DEFAULT NULL COMMENT '个人级经验归属 user_id；全局经验为 NULL',
  `scenario_tag` VARCHAR(40) NOT NULL DEFAULT 'general' COMMENT '场景标签（inventory|sale|purchase|knowledge|finance|general）',
  `trigger_keywords` VARCHAR(300) NOT NULL DEFAULT '' COMMENT '触发关键词（空格或逗号分隔）',
  `lesson_content` VARCHAR(800) NOT NULL COMMENT '沉淀的经验纠错规则说明',
  `preferred_action_json` JSON DEFAULT NULL COMMENT '可选结构化建议动作',
  `source_feedback_id` BIGINT UNSIGNED DEFAULT NULL COMMENT '来源反馈记录 ID',
  `status` VARCHAR(16) NOT NULL DEFAULT 'active' COMMENT 'active=生效 | disabled=停用',
  `approved_by` BIGINT UNSIGNED DEFAULT NULL,
  `approved_by_name` VARCHAR(80) DEFAULT NULL,
  `hit_count` INT UNSIGNED NOT NULL DEFAULT 0,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  `deleted_at` DATETIME DEFAULT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_ai_exp_scope_status` (`scope`, `status`, `deleted_at`),
  KEY `idx_ai_exp_owner` (`owner_user_id`, `status`, `deleted_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='小满分级经验库（个人即时 / 管理员审核全局）';
