# 极序 Flow 体检剩余修复实施计划

> **执行方式**　使用 subagent-driven-development 分项执行，或使用 executing-plans 按顺序接续。以勾选项跟踪实际进度。

**目标**　统一出库箱贴从封箱到重打的判断，解决两份表格方案的冲突，降低盘点、登录与助手后续修改的相互影响，验证整套候选可以从干净目录还原。

**架构**　沿用分模块的单一后台。装箱负责箱贴可用性，打印负责任务、回执与展示。前端页面保留作业状态的唯一所有者。保留既有库存锁序、金额精度、岗位、权限、仓库和幂等约束。

**技术栈**　Node 22、Express、MySQL 8、React、TypeScript、Vitest、Node 测试器。

## 0　交接与基线

- [x] 核对原工作区 `codex/fix-pda-device-warehouse`、远端 main 与起点 `46a04fd807c8ff8ee578c8cbcd265de66995a59a`。既有 235 项修改与 67 个新增文件均按路径核对，原暂存区为空。
- [x] 建立本机独立分支 `codex/project-review-20261213`，按文件用途清单保存既有工作，底稿 `112964f88ecba09ff8fa7213dd9b386cd07de8e6`。既有文件清单、内容校验值和还原包在本机 `output/project-repairs-20261213/`。保留旧表格工作树及其他分支。
- [x] 按锁文件恢复前后端、桌面测试和浏览器依赖。初始 `npm run test:print` 与桌面表格、会话、盘点恢复前端抽查通过。
- [x] 集成人统一写迁移、生成契约、公共脚本、CI 和主题说明。独立子项在候选工作树串行处理。核对文件摘要无并行修改后同步到原目录，不改原暂存区。本轮只做本地提交与验证。

## 1　装箱与打印

- [x] 阅读 `backend/src/modules/packages/packages.service.js`、`print-jobs` 目录中的登记、查询、释放、领取、回执与清理链，查明箱贴复用和作废条件。先在 `tests/` 用真实业务入口断言开箱、作废后两种入口均拒绝新请求，原回执仍可按权限读取，已打印状态与时间不变。对旧代码运行并检查失败原因。
- [x] 在装箱模块集中箱状态判断，限制旧任务重新入队，单独表达旧版标签失效。重封只登记当前内容一次。原有已领取任务保留待核实的事实，历史记录决定不了新箱贴的完成状态。核对库存标签和物流面单未受影响。
- [x] 在 `print-jobs.query.js`、状态派生和 `frontend/src/pages/settings/barcode-print-query/` 明确原因和新旧端兼容策略。更新 `docs/print-deploy-ops.md` 与 `docs/inventory-transaction-invariants.md`。接入 `npm run test:print` 及 `npm run smoke:print-queue` 所在门禁。
- [x] 用专属合成库核对加货、减货、作废、真实失败、无设备、并发、重封、重复请求、撤权。检查对象包括两只箱之间的隔离和出库要求。

## 2　表格

- [x] 比较旧表格分支和当前的 `frontend/src/components/shared/{useTableColumns.ts,DataTable.fluid.test.tsx}`，先合并两方独有用例。在两套旧算法下分别复现失效断言。
- [x] 保持手工宽度、比例记忆、新增列、纯比例和混合列的约束。使用 `npm --prefix frontend run test:unit -- src/components/shared/DataTable` 复验两组用例以及拖动、取消和重置。核对小窗、正常窗口及历史偏好下的发票、供应商、销售示例。同步前端规范。

## 3　PDA 盘盈

- [x] 在 `frontend/src/pages/pda/stockcheck.*.test.tsx` 补足盘盈输入和恢复行为，核对无权限及切换上下文。先证明回归能检出丢失输入或重复提交。
- [x] 将 `stockcheck.tsx` 内盘盈展示与输入分离。父页面继续管理扫码、草稿、版本、回执、打印及提交。用 `npm --prefix frontend run test:unit -- src/pages/pda/stockcheck src/pages/stockcheck` 与 `npm run test:inventory-pda-boundary` 验证。电脑端仅下发与查看，保留原有草稿管理规则。

## 4　会话与助手

- [x] 先在 `tests/module-boundaries.test.js` 或现有前端会话契约中保护依赖方向。在 `frontend/src/api/client.ts` 附近拆出地址和版本来源，将续约与退出动作交由启动层接入，保留接口调用方式和重试条件。
- [x] 运行 `npm run test:frontend-session-contract` 和 `npm --prefix frontend run test:unit -- src/api/ src/hooks/useAuth`。验证切账号、切地址、切仓、断线、旧响应和不能自动重放的请求。
- [x] 核对 `agent/src/tools/domain-write.js` 与调用方，按业务分隔实现，共用确认、权限、变更与幂等校验。通过 `npm run test:agent` 验证确认后单据变化、权限收回、重复点击。使用合成数据，全程不连模型服务。

## 5　说明、门禁与交付核对

- [x] 对照各包实际脚本逐一修正验收手册中的失效入口，增加可反向验证的脚本名检查。为前端、库存、验收手册提供现行入口，标识换班和多箱暂存的历史说明。核对运行窗口采样和测试库清理边界。
- [x] 首轮以 `ea01c023` 与原目录逐路径比对，在干净目录执行前端 lint、`tsc --noEmit -p tsconfig.app.json`、构建、单元、后台及隔离回归。覆盖空库、旧版升级、迁移幂等与恢复对账。首轮有三条检查未通过，按第 6 节补正。最终结果以修正后同一提交的验收记录为准。
- [x] 本轮只在本地保留独立候选和原工作区。不合入主线、不推远端、不发布。Windows 升级、PDA 真机及实体打印仍需现场签认。遇重复派发、越仓、账实不符、回执丢失或恢复差异时停止交付，保留证据。

## 6　从复验发现的问题

- [x] 用真实测试后台打开电脑端盘点详情、PDA 登记、审批、落账和电脑端结果，核对库存明细与汇总。验收销售、供应商和发票列宽的旧设置、拖动、取消和重开。
- [x] 在新目录还原首个候选，补齐退回库位测试的真实依赖，更新已经下架的盘点入口断言和收货后打印回报断言。只读空箱不显示装货指引，打印详情区分固定故障原因。
- [x] 用反向用例复现并修复打印响应迟到、任务部分缺失、装箱后失去仓库权限仍可查原结果、盘盈明细晚到时误示零实盘和取消后迟到复扫。保留原请求、账号权限与仓库范围隔离。
- [x] 经本机合成采购、销售和结算数据演练，从独立备份恢复到新的空库，核对全表数据、库存、销售、对账单及工作簿，完成恢复后业务写入。现场版本、客户备份与实物测试另验。
- [x] 完整前端回归发现出库手输测试有时在按钮出现之前点击。改为等待可点击的原结果入口并核对新增查询。隔离副本移除点击时，新增查询断言按预期失败。
