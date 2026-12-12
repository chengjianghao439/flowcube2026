# PDA 多人作业与分格修复实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**目标**　修复接手复验的五个问题，保留现有 PDA 精简界面、同仓进度查看与跨班接续方式。
**设计**　正式记录提供版本，写入前在事务锁内核对，原请求回放先于版本检查。扫码查询只读，自动补分统一走本仓有序队列，业务提交后再尝试补分，失败可重试。
**技术栈**　Node 22、Express、MySQL 8、React Query、Vitest。
**基线**　codex/inventory-pda-boundary，6a29d853 叠加本地未提交改动。仅在当前任务分支集成，不提交或发布。

## 一　期初和盘点并发保护

- [x] 在 tests/role-segregation-pda.smoke.test.js 用两名仓员复现旧页面覆盖新标签、旧客户端无版本覆盖盘点。补充 tests/inventory-pda-boundary.smoke.test.js 的合法请求与回放。
- [x] 在 backend/src/modules/import/import.stock-init.js、import.routes.js 和 frontend/src/api/stock-init.ts、frontend/src/pages/pda/stock-init.tsx 传递明细版本，保护缺失、原箱、新标、复扫和撤回重核状态。冲突拒绝并提示核对最新记录。
- [x] 在 backend/src/modules/stockcheck/stockcheck.service.js 和同模块路由、前端 stockcheck.tsx 及 API 收紧按商品与按库位写入。旧请求缺版本不能替换已有正式数据，保持既有回执与跨入口冲突保护。

```js
assert.equal(itemOverwriteAttempt.status, 409)
assert.equal(itemOverwriteAttempt.data?.code, 'FORMAL_SCANS_CHANGED')
```

## 二　自动分格权限、顺序与恢复

- [x] 扩充 tests/sorting-bin-recovery.smoke.test.js 与现有销售冒烟，覆盖只读查询零写入、只读补分拒绝、真实销售取消释放、同级先到先得，并保留主管手工分格与并发保护。
- [x] 调整 backend/src/modules/sorting-bins/ 下 routes、controller、service。扫码 GET 零写入，PDA 自动补分使用执行权限、会话仓和稳定请求键。同仓查看继续开放。
- [x] 在 backend/src/modules/warehouse-tasks/ 下分格、派发、打包、取消及拣货链路和 backend/src/modules/sale/sale.service.js 对齐提交后的补分时机。按待分拣优先、加急优先、同级先到先得，失败不得回滚已提交业务。
- [x] 在 frontend/src/pages/pda/sort.tsx、frontend/src/api/sorting-bins.ts 与 sort.recovery-handoff.test.tsx 验证只读零触发、失败可见、手动与轮询重试，避免重复请求与无限循环。

```js
assert.equal((await assign(task1, mark + '-reader', reader)).status, 403)
assert.equal((await row('sorting_bins', bin1)).current_task_id, task2)
```

## 三　集成检查

- [x] 同步 docs/business-semantics.md、docs/frontend-pda-conventions.md、docs/inventory-transaction-invariants.md、docs/verification-commands.md，复用已接入 package.json 与 CI 的检查，并核对新增行为在旧代码下确实失败。
- [x] 仅在专属回环 MySQL 8 测试库执行以下测试，预期全部退出 0。再跑前端受影响的 Vitest、TypeScript、ESLint、PDA 构建及差异检查。留存验证结果，区分设备未验范围。

```sh
npm run smoke:role-segregation-pda
npm run smoke:inventory-pda-boundary
npm run smoke:sorting-bin-recovery
npm run smoke:mainline
npm run test:inventory-pda-boundary
npm --prefix frontend run test:unit -- src/pages/pda/ src/components/pda/ src/router/ --maxWorkers=3
frontend/node_modules/.bin/tsc -p frontend/tsconfig.app.json --noEmit
git diff --check HEAD
```

## 执行结果

2026-12-12 在 `codex/inventory-pda-boundary` 完成集成，基线和当前提交均为 `6a29d8538d3227b85ed5b7b882e6f24b05fd2bfc`。保留接手时的工作区修改，未暂存、提交、推送或部署。本次没有新增迁移。

1. 期初逐项校验明细、快照、在库箱、审批轮次和标签复扫版本。核实冲突保留输入供核对，零实盘后新上架的箱须另行核实，原键回放同时校验批次。
2. 盘点商品和库位写入拒绝缺版本与旧版本，区分未盘和零盘，跨库位更正核对原箱版本，覆盖原来没有账面箱的实扫库位。版本拒绝留下可查询的失败回执。
3. 只读扫码不分格，PDA 补分绑定执行资格、设备仓和请求键。销售派发、取消及归还、打包、拣齐、波次和建格都在事务提交后触发同仓队列。保留主管手工补分。排队任务持续可见，手动刷新和轮询均能重试，补分后的自刷新不会重复提交相同队列。
4. 前端重试测试实际放在已有真实 React Query 环境的 `sort.recovery-handoff.test.tsx`。盘点串位与期初零盘测试分别放在 `stockcheck.scan-ui.test.tsx` 和 `stock-init-reverify-and-staging.test.tsx`。原有历史审计补齐撤回申请、逐箱核实和盘点审批，保留原库存断言。

Node 22.23.2 与回环 MySQL 8.0.46 隔离库下，8 组冒烟、10 组契约检查、58 个后端专项与 609 个前端用例通过。TypeScript、前后端 ESLint、PDA 构建和差异检查通过。前端路由仍有一条既有 Fast Refresh 警告。详细结果与命令见本机 `output/pda-review-20261212/修复复验.md`。专属测试容器及数据卷已清理。

上线前须协调 PDA 更新。旧版没有版本字段的首次核实或盘点提交会收到 409，已成功的旧键仍可查询回放。全量发布回归、实体 PDA 跨班扫码、断网恢复和实物标签打印复扫待发版前验证。
