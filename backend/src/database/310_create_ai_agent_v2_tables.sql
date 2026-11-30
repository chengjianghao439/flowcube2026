-- FlowCube ERP - Migration 310
-- 小满 2.0 自主 Agent 持久层：会话、消息与工具调用轨迹、通用写入提案与工具审计日志
-- 幂等执行：仅 CREATE TABLE IF NOT EXISTS，不回改历史迁移。

CREATE TABLE IF NOT EXISTS `ai_sessions` (
  `id` CHAR(36) NOT NULL COMMENT '会话 UUID',
  `user_id` BIGINT UNSIGNED NOT NULL COMMENT '所属员工 user_id（强隔离，绝不跨账号访问）',
  `title` VARCHAR(160) NOT NULL DEFAULT '新对话' COMMENT '会话标题',
  `status` VARCHAR(24) NOT NULL DEFAULT 'idle' COMMENT 'idle|running|awaiting_approval|archived',
  `summary_text` MEDIUMTEXT DEFAULT NULL COMMENT '长会话早期轮次自动压缩摘要',
  `summary_through_seq` INT UNSIGNED NOT NULL DEFAULT 0 COMMENT '已压缩截止消息序号（含）',
  `active_context_json` JSON DEFAULT NULL COMMENT '最近一次注入的页面/路由上下文快照',
  `unlocked_tools_json` JSON DEFAULT NULL COMMENT '本会话通过 discover_tools 已解锁的 Tier-2 工具名列表',
  `total_input_tokens` BIGINT UNSIGNED NOT NULL DEFAULT 0,
  `total_output_tokens` BIGINT UNSIGNED NOT NULL DEFAULT 0,
  `last_message_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  `deleted_at` DATETIME DEFAULT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_ai_sessions_user_recent` (`user_id`, `deleted_at`, `last_message_at`),
  KEY `idx_ai_sessions_user_status` (`user_id`, `status`, `deleted_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='小满 2.0 用户会话表';

CREATE TABLE IF NOT EXISTS `ai_session_messages` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `session_id` CHAR(36) NOT NULL COMMENT '所属会话 ID',
  `user_id` BIGINT UNSIGNED NOT NULL COMMENT '冗余所属员工 user_id，防越权读取',
  `seq` INT UNSIGNED NOT NULL COMMENT '会话内单调递增消息序号',
  `role` VARCHAR(20) NOT NULL COMMENT 'user|assistant|tool|system_event',
  `content` MEDIUMTEXT NOT NULL COMMENT '文本内容（tool 角色为脱敏/裁剪后的工具回执 JSON）',
  `reasoning_content` MEDIUMTEXT DEFAULT NULL COMMENT '模型推理链内容（DeepSeek reasoning_content 等，仅用于续轮与轨迹展示）',
  `tool_calls_json` JSON DEFAULT NULL COMMENT 'assistant 发起的 tool_calls 数组',
  `tool_call_id` VARCHAR(128) DEFAULT NULL COMMENT 'tool 消息关联的 tool_call_id',
  `tool_name` VARCHAR(80) DEFAULT NULL COMMENT 'tool 消息对应的工具名',
  `ui_blocks_json` JSON DEFAULT NULL COMMENT '随本轮正文内联渲染的通用 UI 块（data_table/kpi_cards/entity_links/export_actions/citations/alerts）',
  `metadata_json` JSON DEFAULT NULL COMMENT '附加元数据（如耗时、proposalId、页上下文等）',
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_ai_msg_session_seq` (`session_id`, `seq`),
  KEY `idx_ai_msg_user_session` (`user_id`, `session_id`, `seq`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='小满 2.0 会话消息与工具调用轨迹表';

CREATE TABLE IF NOT EXISTS `ai_action_proposals` (
  `id` CHAR(36) NOT NULL COMMENT '提案 UUID',
  `session_id` CHAR(36) NOT NULL COMMENT '所属会话 ID',
  `message_id` BIGINT UNSIGNED DEFAULT NULL COMMENT '触发提案的 assistant 消息 ID',
  `tool_call_id` VARCHAR(128) DEFAULT NULL COMMENT '关联的 LLM tool_call_id（确认/拒绝后用于回灌工具结果并续跑）',
  `user_id` BIGINT UNSIGNED NOT NULL COMMENT '发起员工 user_id',
  `tool_name` VARCHAR(80) NOT NULL COMMENT '待执行的 R2 写工具名',
  `risk_tier` VARCHAR(8) NOT NULL DEFAULT 'R2' COMMENT '风险级别（R2）',
  `request_key` VARCHAR(128) NOT NULL COMMENT '稳定幂等请求键（prop-<id>，结果未知时不换键）',
  `idempotency_action` VARCHAR(128) DEFAULT NULL COMMENT '回执查询用的领域 action 名',
  `status` VARCHAR(24) NOT NULL DEFAULT 'pending_confirm' COMMENT 'pending_confirm|confirmed|executing|result_unknown|verifying|succeeded|failed|expired|rejected|escalated',
  `revision` INT UNSIGNED NOT NULL DEFAULT 1 COMMENT '预览版本号（防并发确认过期快照）',
  `args_json` JSON NOT NULL COMMENT '校验后的工具调用参数',
  `preview_json` JSON NOT NULL COMMENT '通用前端 ApprovalCard 渲染模型',
  `export_model_json` JSON DEFAULT NULL COMMENT '可选草稿导出数据模型（复用 draft-export.js）',
  `preflight_hash` CHAR(64) NOT NULL COMMENT '提交前新鲜度校验摘要',
  `warehouse_ids_snapshot_json` JSON DEFAULT NULL COMMENT '提案涉及仓库 ID 列表（二次复核仓域）',
  `expires_at` DATETIME NOT NULL COMMENT '预览过期时间',
  `result_json` JSON DEFAULT NULL COMMENT '写入成功后的结构化回执',
  `verification_json` JSON DEFAULT NULL COMMENT '写入后回查验证结果',
  `error_json` JSON DEFAULT NULL COMMENT '失败或需人工核对的结构化错误',
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_ai_proposal_request_key` (`request_key`),
  KEY `idx_ai_proposal_session` (`session_id`, `created_at`),
  KEY `idx_ai_proposal_user_status` (`user_id`, `status`, `updated_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='小满 2.0 通用业务写入提案与幂等执行表';

CREATE TABLE IF NOT EXISTS `ai_tool_audit_logs` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `session_id` CHAR(36) DEFAULT NULL,
  `proposal_id` CHAR(36) DEFAULT NULL,
  `user_id` BIGINT UNSIGNED NOT NULL,
  `user_name` VARCHAR(80) NOT NULL DEFAULT '',
  `tool_name` VARCHAR(80) NOT NULL,
  `risk_tier` VARCHAR(8) NOT NULL DEFAULT 'R0',
  `status` VARCHAR(24) NOT NULL COMMENT 'ok|denied|error|proposed|recovered',
  `duration_ms` INT UNSIGNED NOT NULL DEFAULT 0,
  `redacted_args_json` JSON DEFAULT NULL,
  `error_code` VARCHAR(64) DEFAULT NULL,
  `error_message` VARCHAR(400) DEFAULT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_ai_audit_user_created` (`user_id`, `created_at`),
  KEY `idx_ai_audit_tool_created` (`tool_name`, `created_at`),
  KEY `idx_ai_audit_session` (`session_id`, `created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='小满 2.0 工具调用审计与观测表';
