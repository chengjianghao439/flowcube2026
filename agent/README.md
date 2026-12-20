# 极序 Agent（小满 2.0 — 自主业务智能体运行时）

> 参考 Codex / Claude Code 的 Agent Harness 架构重构：彻底移除硬编码意图分类、正则分流与预设任务图，由大模型自主完成需求理解、任务拆解、工具编排、遇错纠偏与结果验证；极序仅提供**标准化正交业务原语、分层业务知识/Playbook，以及不可绕过的权限、安全与数据一致性闸门**。

## 架构目录

- `src/loop.js`：单一统一 Agent Loop（并行只读调度、同轮 R0 只读去重缓存、高频写工具按权限预装载、单轮多提案批量挂起与防空引导语、优雅中止落库、异步后台会话标题）
- `src/policy.js`：四级风险策略（R0/R1/R2/R3）与通用写入执行引擎（权限/仓域二次复核、新鲜度比对、在途执行 30s 防重 `409 PROPOSAL_IN_PROGRESS`、稳定 `X-Request-Key`、`RESULT_UNKNOWN` 回执恢复、写后回查验证）
- `src/tools/` 统一注册 26 个工具，包括 15 个核心工具（含 `math.calculate` 和 `memory.manage`）、4 个扩展读工具和 7 个 R2 写工具。销售草稿、销售占库、采购草稿按权限预装，其他扩展工具经 `tools.discover` 按需加载。
- `src/playbooks/index.js`：模块化领域 SOP 手册（含停止收敛原则，按需通过 `playbooks.read` 加载）
- `src/context.js`：分层 System Prompt、`<untrusted_data>` 隔离、孤立 `tool_calls` 协议自愈与长会话自动压缩引擎
- `src/llm.js`：OpenAI 兼容 & DeepSeek 流式 Provider（支持 `reasoning_content`、增量 `tool_calls`、25s 首字节超时安全重试 1 次与真实 `AbortSignal` 中断；模型名严禁硬编码，统一读取 `AGENT_MODEL_NAME`）
- `src/flow.js`：极序正式 REST API 客户端（透传调用人 JWT + `X-Client-Id` + `X-Request-Key` + `X-Company-Id`，零直连业务数据库）
- `src/runtime.js` / `src/store.js`：运行时入口与存储接口（生产由 `backend/src/modules/assistant/session-store.mysql.js` 注入 MySQL 持久层，迁移 `310_create_ai_agent_v2_tables.sql`，低 IO 定时留存清理由 `backend/src/scheduler.js` 负责）
- `eval/run-offline-eval.mjs` 使用内存会话、模拟响应和合成数据，比较同参并发读取、不同参数对照、异常回执、模型中断与预检失败。任一检查未通过即返回非零退出码。
- `eval/run-live-eval.mjs` 提供 10 项真模型评测，需要另行配置模型并确认费用与数据范围。

## 写入与核验

确认卡展示即将提交的业务操作。销售、采购、退货、调拨和报销可生成草稿，销售占库操作已有订单。`stockcheck.create_draft` 保留历史工具名，确认后立即将普通盘点任务下发至本仓 PDA。员工只要求保存盘点草稿时先说明限制并询问，未明确同意不得下发。旧版盘点卡须先刷新预览，重新确认后才可执行。

核对草稿时，按卡片上的商品编码、原销售行或成套出库组件区分同名明细，同时检查备注、采购预计到货日期和仓库。销售指定承运商时需要查看承运商档案的权限。可指定有效编号，也可用唯一匹配的完整名称。重名时由员工选定编号。未指定承运商的草稿沿用原权限。确认、查看历史和找回回执都要按当前权限判断。旧卡缺少必要展示时先刷新并重新确认，已经成功的操作仍沿用原回执。

业务请求发出后断开连接，先用原请求键核对回执。创建接口缺少有效单据编号或回执编号冲突时保持待核对。业务接口明确成功后回查原单，详情暂时不可用时显示“已保存，待核验”，重新核验只读原单。确认前权限、仓库或预检内容发生变化时停下复核，具体处理见[小满会话复盘](../docs/xiaoman-conversation-review.md)。

同批操作逐项保留提案、版本和请求键。工作台和桌宠遇到内容相同的卡片会明确提醒。需要两笔时可以分别确认，或按提示批量确认。旧客户端没有确认重复项时，保留后续相同卡片待核对。回执未知时先查原请求。批量续跑同时核对原写工具数量和卡片终态，分别报告成功、失败、取消和未能提交的数量。

已保存单据的回查同时核对原单编号、已知单号及跳转目标。旧核验记录冲突时，卡片和已保存单据的导出均等待重新核验。待确认的预览仍可按授权导出。长会话按用户与会话的顺序分页读取，摘要之后按卡片编号补充待核对状态和最新回执。工作台长记录只挂载可见区域和缓冲项，待处理卡片保留在会话尾部。

## 运行与测试

```bash
# 离线单测与全部 7 个 R2 工具的后端 Zod 契约守卫（已接入 CI）
npm run test:agent

# 本地离线评测，可追加另一个本地工作树的 agent 目录以对比版本
node agent/eval/run-offline-eval.mjs

# 真模型结果导向 10 场景 Eval（需配置下方环境变量）
npm run eval:agent
```

离线评测对每个读场景先预热 3 次，再测 30 次。输出首个文本事件和整轮耗时的 P50、P95，另列单轮调用次数、缓存命中和输入输出 Token 估值。估值按仓内算法统计字符，不含供应商分词、推理、网络、真实业务耗时或账单。比较时应使用同一台机器、Node 版本和脚本，单次计时波动不作为门禁。

环境变量配置（注入于 `backend` 容器或 `.env`，严禁写入代码）：
- `AGENT_MODEL_BASE_URL`
- `AGENT_MODEL_API_KEY`
- `AGENT_MODEL_NAME`（如 DeepSeek v4.flash 对应服务商模型 ID）
- `AGENT_FAST_MODEL_NAME`（可选，用于会话标题生成与上下文压缩）
