# 极序 Agent（小满 2.0 — 自主业务智能体运行时）

> 参考 Codex / Claude Code 的 Agent Harness 架构重构：彻底移除硬编码意图分类、正则分流与预设任务图，由大模型自主完成需求理解、任务拆解、工具编排、遇错纠偏与结果验证；极序仅提供**标准化正交业务原语、分层业务知识/Playbook，以及不可绕过的权限、安全与数据一致性闸门**。

## 架构目录

- `src/loop.js`：单一统一 Agent Loop（并行只读调度、同轮 R0 只读去重缓存、高频写工具按权限预装载、单轮多提案批量挂起与防空引导语、优雅中止落库、异步后台会话标题）
- `src/policy.js`：四级风险策略（R0/R1/R2/R3）与通用写入执行引擎（权限/仓域二次复核、新鲜度比对、在途执行 30s 防重 `409 PROPOSAL_IN_PROGRESS`、稳定 `X-Request-Key`、`RESULT_UNKNOWN` 回执恢复、写后回查验证）
- `src/tools/`：单一声明式工具注册表（15 个 Tier-1 核心原语 + `tools.discover` 按需解锁 4 个扩展读原语与 12 个 R2 写原语 + `math.calculate` 整数分计算器）
- `src/playbooks/index.js`：模块化领域 SOP 手册（含停止收敛原则，按需通过 `playbooks.read` 加载）
- `src/context.js`：分层 System Prompt、`<untrusted_data>` 隔离、孤立 `tool_calls` 协议自愈与长会话自动压缩引擎
- `src/llm.js`：OpenAI 兼容 & DeepSeek 流式 Provider（支持 `reasoning_content`、增量 `tool_calls`、25s 首字节超时安全重试 1 次与真实 `AbortSignal` 中断；模型名严禁硬编码，统一读取 `AGENT_MODEL_NAME`）
- `src/flow.js`：极序正式 REST API 客户端（透传调用人 JWT + `X-Client-Id` + `X-Request-Key` + `X-Company-Id`，零直连业务数据库）
- `src/runtime.js` / `src/store.js`：运行时入口与存储接口（生产由 `backend/src/modules/assistant/session-store.mysql.js` 注入 MySQL 持久层，迁移 `310_create_ai_agent_v2_tables.sql`，低 IO 定时留存清理由 `backend/src/scheduler.js` 负责）
- `eval/run-live-eval.mjs`：10 场景结果导向真模型 Eval 基准（`npm run eval:agent`）

## 运行与测试

```bash
# 离线单测 + 12 项 R2 写工具后端真实 Zod Schema 契约守卫（已接入 CI）
npm run test:agent

# 真模型结果导向 10 场景 Eval（需配置下方环境变量）
npm run eval:agent
```

环境变量配置（注入于 `backend` 容器或 `.env`，严禁写入代码）：
- `AGENT_MODEL_BASE_URL`
- `AGENT_MODEL_API_KEY`
- `AGENT_MODEL_NAME`（如 DeepSeek v4.flash 对应服务商模型 ID）
- `AGENT_FAST_MODEL_NAME`（可选，用于会话标题生成与上下文压缩）
