# 小满 2.0 会话与工具审计复盘

小满 2.0 已从旧版私有本地 JSONL / `tasks-v2` 文件存储迁移至 MySQL 持久层（迁移 `310_create_ai_agent_v2_tables.sql`）：

- `ai_sessions`：用户级强隔离（`user_id`）会话元信息、上下文压缩摘要与 Token 统计；
- `ai_session_messages`：完整多轮对话、模型推理轨迹（`reasoning_content`）、工具调用与结构化 `ui_blocks`；
- `ai_action_proposals`：所有 R2 写入提案、预检新鲜度哈希、稳定幂等键（`request_key`）与写后回查验证结果；
- `ai_tool_audit_logs`：每次工具调用的脱敏参数、权限裁决、耗时与错误码记录。

## 观测与复盘方式

1. 具备 `knowledge.manage` 权限的管理员可通过 `GET /api/assistant/audit-logs`（支持按 `userId`、`toolName`、`status`、`limit` 筛选）查看工具调用成功率、权限拦截与报错分布；
2. 结合 `GET /api/assistant/feedback/queue` 查看员工点踩纠错队列，并通过审核将共性经验沉淀到全局经验库（`ai_experience_rules`）或更新对应业务 Playbook（`agent/src/playbooks/index.js`）。
3. 历史旧版 `agent/data/tasks-v2/` 与 `agent/data/conversations/` 已在重构中清除，不再依赖本地同步落盘文件。
