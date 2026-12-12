# 极序 Flow 架构升级实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**目标**　先解决分区打印等待和新旧终端兼容，再降低销售、库存、财务之间的改动风险。每项都能独立验收和停止。

**架构**　保留同一代码仓库、模块化单体和 MySQL 本地事务。前端共享业务契约，桌面端、网页、PDA 保留各自入口。后台进程分离为可选项，先测量，再决定是否投入。

**技术栈**　Node.js 22、Express、mysql2、Zod、React、TypeScript、TanStack Query、Electron、Capacitor、Node Test、Vitest。

---

## 计划边界

2026-12-12 已在本地完成 A 至 G 和 H1 评估，保留合并进程。打印专项记录见[离线打印改派](2026-12-12-print-reroute-fairness.md)。本地验证与现场待验范围见文末。基线为 `/Users/chengjianghao/flowcube` 的 `codex/fix-pda-device-warehouse`，HEAD 为 `46a04fd807c8ff8ee578c8cbcd265de66995a59a`。评估包含本地未提交的共用 PDA、分区打印和桌面端优化。打印排队问题来自合成数据模拟，未认定发生过线上事故。以下工期为单人净开发与本地验证估算，不含排期、外部等待、生产发布或实机验收。

| 轮次 | 工作包 | 建议投入 | 何时结束 |
|---|---|---|---|
| 第一轮　现场稳定 | A 打印改派、B 版本兼容、C 运行监控 | 5–8 人日 | 可改派批次能轮到，新旧端不会误写，能判断延迟出在哪里 |
| 第二轮　开发边界 | D 事务样板、E 接口契约、F 模块解耦 | 6–10 人日 | 各选一条业务链验证，未改变既有业务结果 |
| 第三轮　盘点样板 | G 前后端拆分 | 4–7 人日 | 双设备、断网重试、审批与落账结果保持一致 |
| 第四轮　按需扩展 | H 后台任务隔离 | 通过启动条件后再估算 | 有证据表明需要拆分，且故障演练通过，才切换运行方式 |

**实际执行顺序**　优先完成 A，再核对 B、C 和 H1，随后处理 D、E、F、G。销售与仓储共用既有事务，盘点按对照组、前端、只读和写入逐步拆分。各工作包均按本地结果复核，原估算不代表实际耗时或其他模块的升级工期。

### 不变的业务约束

- ERP 负责决策和审批，PDA 按当前作业仓与岗位执行。共用设备每次只在一个有效仓作业，单仓账号自动进入，多仓账号沿用仓库图标切换。切仓后旧请求和缓存不能污染新仓。
- 库存事实仍取 ACTIVE 容器，保持原锁顺序、库存同步入口、数量与金额精度、请求键及回执规则。库存与账款事实仍由后端在同一业务事务内提交。
- 打印按电脑、仓库、用途和货架区域分配。一个批次集中出纸，已领取或出纸结果未知的任务不得自动重派。未绑定电脑保持静默，保留期初覆盖缺口例外。
- 本计划不要求微服务、Redis、消息中间件、换数据库、全量 TypeScript 重写或重做 UI。暂不单独拆桌面端和 PDA 仓库。

## 实施准备

- [x] **核对起点。** 先运行以下只读检查。核实执行基线包含 `backend/src/database/344_warehouse_print_areas.sql`、`tests/print-areas.smoke.test.js`、`frontend/src/pages/settings/printers/BindingDialog.tsx`。若仅有 HEAD，先按实际工作区补齐依赖关系，避免直接在缺失前置功能的空分支上实施。

```bash
git status --short --branch
git rev-parse HEAD
git worktree list
git diff HEAD --stat
git ls-files --others --exclude-standard
if [ -f "$HOME/.config/flowcube/dev-env.sh" ]; then source "$HOME/.config/flowcube/dev-env.sh"; fi
node --version
```

- [x] **核对基线和归属。** 记录执行时远端主线、工作区未提交项、当批文件和唯一集成人。同一文件里已有其他工作时按差异块区分，不覆盖、不顺带提交。将已有故障与本轮新引入的问题分开记录。
- [x] **准备验收。** 先读 `docs/verification-commands.md` 和涉及的主题文档。数据库测试仅用归属明确、已迁移的独立回环测试实例，`NODE_ENV=test`、显式 `DB_*`、库名 `flowcube_<用途>_test` 和可写的 `APP_UPDATE_DOWNLOADS_DIR`。运行 `node -e "require('./tests/helpers/testEnvironment').validateTestEnvironment()"`，不得输出凭据。模拟打印端口仅记调用次数，不发送到真实设备。
- [x] **确定验证方式。** 开发中仅执行复现和高风险改动所需的最小检查。每项先用旧实现或故意破坏的新规则证明测试能失败，再验证修复。新增守卫挂入已有脚本或同步接入 `package.json`、`.github/workflows/test.yml`。准备发布时统一验证，不把计划中列出的命令计为已经通过。

## 第一轮　现场稳定

### A　离线打印改派能轮到后续批次

[独立实施清单与可复现实例](2026-12-12-print-reroute-fairness.md)

- [x] 在 `tests/print-areas.smoke.test.js` 验证 49、50、51 个前置受阻批次及循环返回。重点证明第 51 个可改派批次能在第二轮被检查。
- [x] 调整 `backend/src/modules/print-jobs/print-jobs.dispatch.js` 的候选扫描，复用 `print-dispatch.js` 整批选机，并为改派增加目标配置锁定复核。双连接验证复现死锁后，改派与领取统一先锁原电脑再锁任务。首版按扫描周期轮转，无法匹配的批次推迟到下一周期。保留每轮最多处理 50 批，不增加数据库表。
- [x] 验收跨仓隔离、部分已领取整批不动、回执中断不重复出纸。若游标方案在预期积压量下仍会超过任务过期时间，先实测积压和查询耗时，再决定是否持久化下次尝试时间。不能靠无限增大批量或延长有效期掩盖问题。

### B　客户端和服务端协商可用功能

**范围**　修改 `backend/src/modules/system/system.routes.js`、`backend/src/modules/system/system.controller.js`，新增 `frontend/src/api/client-capabilities.ts` 和对应测试，接入 `frontend/src/pages/settings/pda-devices/index.tsx`、`frontend/src/pages/settings/printers/index.tsx`、`frontend/src/api/pda-session.ts`。沿用 `frontend/src/pages/pda/bind.tsx` 现有交互。

- [x] **先锁定兼容矩阵。** 取基线与候选版本的真实请求、响应结构生成脱敏夹具。用 `frontend/src/pages/settings/pda-devices/index.permissions.test.tsx`、`frontend/src/api/pda-session.test.ts`、`frontend/src/pages/readonly-actions.test.tsx` 覆盖四种组合。对旧客户端实际无法理解的动作明示限制，不能把共用设备悄悄改成固定仓。

| 客户端 | 服务端 | 预期 |
|---|---|---|
| 旧 | 旧 | 固定仓登记、原有打印与查询保持基线 |
| 新 | 旧 | 原有固定仓可用，不发送共用仓空值、区域覆盖写入或旧服务不支持的删除请求 |
| 旧 | 新 | 旧请求体和原有回执仍可用。未验证旧端安全处理共用设备前，保留固定仓设备供旧端使用 |
| 新 | 新 | 权限与能力同时满足时支持共用、分区打印和停用后删除 |

- [x] **定义服务端声明。** 在现有系统路由认证后新增 `GET /api/system/client-capabilities`，保持统一响应信封。只返回功能及协议，不返回用户资料、设备身份或仓库明细。下例为全部前置条件具备时的目标数据。只声明迁移和服务均已就绪的功能。

```json
{
  "success": true,
  "data": {
    "schemaVersion": 1,
    "sharedPdaWarehouse": true,
    "disabledPdaDelete": true,
    "printerAreas": true
  }
}
```

- [x] **接入前端。** 复用 `payloadClient` 和 TanStack Query，按服务地址、会话代次缓存，切服务器或换账号丢弃旧结果。旧服 404、未知协议、缺失字段保守关闭对应新增写入。超时和 5xx 允许后续重查，不能永久记作旧版本。401 按原认证逻辑，403 不重试提权。能力缺失不能让既有区域配置被空数组覆盖。
- [x] **核对权限与界面。** 保留设备页已有 `useGlobalPolicyWriteCapability` 与服务端仓库范围检查。登录前不依赖需认证的能力接口。PDA 以服务端会话返回的有效作业仓为准，服务声明不授予执行权限。避免添加平时可见的提示或要求普通用户注册电脑。
- [x] **验收并止损。** `npm run test:api-route-contract`、`npm run test:route-permission-contract`、`npm run smoke:pda-device-session`、`npm run smoke:warehouse-scope`。验证未登录请求被拒，固定仓请求仍可用、无权账号不能设共用。发布顺序为兼容后端先行，随后升级新端。无法识别共用设备的旧端完成升级验证后才开放共用设备登记。出问题先关闭对应新写入口，保留查询和已有数据。同步 `docs/frontend-pda-conventions.md`、`docs/finance-permission-time.md`。

### C　先测量再决定扩容

**范围**　复用 `backend/src/utils/boundedPool.js` 的 `getAcquisitionStats()`、`backend/src/modules/fulfillment/fulfillment.refresh.js` 的 `getRefreshStats()` 和已有请求上下文。打印扫描计数来自 A。新增 `backend/src/utils/runtimeStats.js`，在系统模块增加只限系统管理员的只读诊断，复用原日志设施。保留 `/api/health` 与 `/api/ready` 的现有职责。

- [x] **定义基线。** 记录扫码提交、任务详情、打印领取的请求量、错误率、P95，连接等待数和超时增量，履约最老待刷新时长、补扫时间，打印候选批数、改派数、未匹配数、最老待打印时长。按模板路径和时间窗聚合，标明毫秒或秒及采样量。不得以订单号、设备号或个人信息作为指标维度。
- [x] **校验访问与开销。** 扩展 `tests/round2-observability.test.js` 和 `tests/runtime-maintenance.test.js`。以普通用户访问返回 403、匿名访问返回 401、管理员只读可见作为验收条件。模拟连接池超时、后台卡住、指标源失败，分别区分零值、未知和无样本。指标采集不得逐请求全表扫描，不输出原始打印内容或凭据。
- [x] **比较相同工作负载。** 在隔离环境对同一批数据分别跑空闲、扫码与打印并发、叠加后台补扫，记录至少三组配对样本。复核 `npm run test:round2-runtime` 和 `npm run test:prelaunch-runtime`。首次仅输出指标和诊断，不增加常驻弹窗。若采集抬高延迟，先停用新增采样，保留既有健康探针。同步 `docs/print-deploy-ops.md`。

## 第二轮　划清开发边界

### D　先统一一条事务，再决定推广范围

**范围**　`backend/src/modules/pda-devices/pda-devices.service.js` 的 `setStatus`，已有 `backend/src/utils/tx.js`，`tests/tx-and-lock-order.test.js`、`tests/pda-device-session.smoke.test.js`。本次静态统计在 93 个业务文件找到 284 处直接开启事务的调用，这只是维护范围，不能直接当成缺陷清单。

- [x] **建立对照。** 记录启用、停用、重复停用、停用时另一连接改仓的响应、会话数和数据库结果。向吊销会话步骤注入失败，验证设备和票据一起回滚。去掉同一连接传递时用例应失败。
- [x] **缩小替换范围。** 只替换 `setStatus` 的外层事务开关、回滚、连接释放。保留预读、事务内锁行、范围复核、非 active 一律吊销、原返回结构。既有 `remove` 已使用 `withTransaction`，不重复包裹。下列为目标事务主体，放在原状态校验与预读之后。

```js
return withTransaction(async conn => {
  const [[row]] = await conn.query(
    'SELECT id, warehouse_id FROM pda_devices WHERE id = ? AND deleted_at IS NULL FOR UPDATE', [id])
  if (!row) throw new AppError('PDA 设备不存在', 404)
  assertBoundWarehouseInScope(scopeWarehouseIds, row.warehouse_id, 'PDA 设备')
  await conn.query('UPDATE pda_devices SET status = ? WHERE id = ?', [status, id])
  const revokedSessions = status === 'active' ? 0 : await revokeSessions(id, '设备状态变更', conn)
  return { ...await findById(id, scopeWarehouseIds, conn), revokedSessions }
})
```

- [x] **验证。** `npm run test:tx-lock-order`、`npm run test:engine-transaction`、`npm run smoke:pda-device-session`。成功只提交一次，异常只回滚一次，无迟到的独立写入。失败则保留原方法，停止推广。
- [x] **按类型登记例外。** 区分普通事务、上层传入连接、幂等回放、需要保存特殊失败回执、提交后发送通知五类。禁止直接替换 `rollbackScan` 和 `commitFulfillment`。同步 `docs/backend-api-sql-conventions.md` 和 `docs/inventory-transaction-invariants.md`。

### E　把接口字段和运行时语义放在一起验证

**范围**　以设备创建、更新和 B 的能力接口为样板。复用 `backend/src/modules/pda-devices/pda-devices.routes.js` 中的 Zod 定义，抽到同目录新建的 `pda-devices.schema.js`。新增 `scripts/generate-device-contracts.cjs`、`frontend/src/generated/device-contracts.ts`、`tests/device-contracts.test.js`，由 `frontend/src/api/pda-devices.ts` 引用生成类型。

- [x] **定义契约。** 将无依赖的 schema 与路由装配分开。以同一字段定义生成传输类型，不启动服务或数据库。保留既有错误码、字符串裁剪、输入长度和正整数限制。前端类型的验收样例如下，生成文件不手改。

```ts
export type CreatePdaDevice = { deviceName: string; warehouseId: number | null }
export type UpdatePdaDevice = { deviceName?: string; warehouseId?: number | null }
```

- [x] **做反例。** 创建时缺少仓库字段必须拒绝，更新时省略必须保留原值，显式 null 仍需权限。0、空字符串、小数和未知协议不能当作共用仓。另测旧端响应缺能力字段、新端收到额外字段。使用模拟值，绑定密钥不得进入样例、产物或日志。
- [x] **接入 CI。** 生成器支持 `node scripts/generate-device-contracts.cjs --check`，内存生成并逐字对照，漂移退出非零。接入现有 `test:api-route-contract` 及对应 CI 步骤，保留路由存在性检查。故意改错空值类型证明失败。前端执行 `npm --prefix frontend run test:unit -- src/pages/settings/pda-devices src/api/pda-session.test.ts` 和应用类型检查。若无法准确生成特殊字段，先保留手写适配和契约用例。同步 `docs/backend-api-sql-conventions.md` 与 `docs/frontend-pda-conventions.md`。

### F　销售与仓储协作只经过明确入口

**范围**　`backend/src/modules/sale/sale.service.js`、`backend/src/modules/warehouse-tasks/warehouse-tasks.pick.js`、`backend/src/modules/warehouse-tasks/warehouse-tasks.sort.js`，新增 `backend/src/modules/sale/sale.picking-sync.js`。依赖守卫建议新增 `tests/module-boundaries.test.js`。

- [x] **冻结现有行为。** 静态基线覆盖 64 个业务目录、155 条去重有向依赖、13 对直接双向引用。用语法树读取相对路径的静态 `require`，包含函数内引用。按具体依赖边记录试点，不用总数增减断言业务正确。
- [x] **只抽一件事。** 先核对 `syncPickingByWarehouseTaskWithinTransaction(conn, id, { taskId, taskNo })` 及其内部依赖，移入独立文件，由原销售服务兼容导出。拣货和分拣改为只引用该入口。由原外层用例负责提交或回滚，入口只使用传入连接。若需反向导入整个销售服务，先缩小依赖，再迁移调用方。
- [x] **防止回流。** 守卫禁止上述两个调用方重新加载完整销售服务，试点文件不得另借连接、提交或回滚。故意恢复其中一个旧引用，测试必须失败。接入 `test:engine-transaction` 和现有 CI。核对销售改单暂停、首次拣货与取消竞争、同仓进度、拣货与复核岗位。执行 `npm run test:inventory-lock-order`、`npm run smoke:sale-adjustment`、`npm run smoke:role-segregation-pda`、`npm run smoke:concurrency-guards`。若锁序或结果变化，恢复调用方原入口，保留原事务。同步 `docs/business-semantics.md`。

## 第三轮　盘点前后端拆分样板

### G　先提取纯计算，最后处理写入

**范围**　前端 `frontend/src/pages/pda/stockcheck.tsx`、`frontend/src/api/stockcheck.ts`、`frontend/src/pages/pda/stockcheck.scan-ui.test.tsx`，后端 `backend/src/modules/stockcheck/stockcheck.service.js`、`tests/stockcheck-transaction-lifecycle.test.js`。原文件分别约 2,238 行和 1,959 行。验收依据为行为保持、职责可独立测试。

- [x] **G1 记录对照组。** 固定同仓双账号、双设备、跨库位、数量为零、重复条码、网络中断和仓库范围撤销的合成样本。分别记录交互、请求键、回执、正式版本、容器变化、库存缓存和审批状态。相同请求重放不能重复计数。
- [x] **G2 前端。** 先将 `scanVersions` 移到同目录新建 `stockcheck-versions.ts`，测试大小写、零盘和正式版本。再把草稿与冲突处理移入 `useStockcheckDraft.ts`，页面仅组合视图与扫码。打开时读取的写入版本不能被轮询静默覆盖，切换账号、服务器或仓库不会复用他人草稿。保留现有扫码焦点和录入顺序。
- [x] **G3 后端只读。** 先提取 `stockcheck.query.js`，迁移查询与整形。对照单据明细、各仓库范围、空范围和锁定容器。账面扫描查询仍排除 `locked_by_task_id` 非空记录。现有 service 保持兼容导出。
- [x] **G4 后端写入。** 将按商品和按库位的保存移入 `stockcheck.scan.js`，在同一处保留专有回执、`expectedFormalVersion` 并发检查和失败收尾。审批、提交落账最后单独核对，原有权限、路由和事务归属不动。禁止 ERP 直接改物理库存。
- [x] **本地验收。** 每步能单独恢复旧入口。执行 `npm --prefix frontend run test:unit -- src/pages/pda/stockcheck.scan-ui.test.tsx`、`node --test tests/stockcheck-transaction-lifecycle.test.js`、`npm run test:inventory-pda-boundary`、`npm run test:stock-cache-write`、`npm run smoke:inventory-pda-boundary`、`npm run smoke:stockcheck-cycle-scheduling`。用两套独立会话模拟两台 PDA，验证旧版本冲突时保留本机输入、同仓可接续、跨仓拒绝。实体设备另验。任何账实、权限或幂等差异都阻止扩大范围。同步 `docs/inventory-transaction-invariants.md` 和 `docs/frontend-pda-conventions.md`。

## 第四轮　后台任务按证据分离

### H　先做是否拆分的决策

**范围**　`backend/index.js`、`backend/src/scheduler.js`、`backend/src/utils/runtimeLifecycle.js`、`backend/src/modules/print-jobs/print-jobs.dispatch.js`、`backend/src/modules/fulfillment/fulfillment.refresh-queue.js`、`backend/src/modules/fulfillment/fulfillment.fallback.js`、`docker-compose.yml`、`docker-compose.prod.yml`。

- [x] **H1 决定是否继续。** 使用 C 的配对数据。建议判据为至少两组复测都显示叠加后台任务后关键请求 P95（95% 的请求在这个时长内完成）较基线增加 20% 以上，并能通过限制后台并发复现和缓解，或存在必须独立扩容的明确需求。该阈值是拟定的判断线。若瓶颈来自慢 SQL、缺索引或磁盘，先治理对应问题。无拆分收益时保留合并运行并结束本轮。
**H1 已结束本轮。** H2 至 H5 是达到拆分条件后的备选步骤，本轮不启动。

- **H2 确认可恢复性。** 逐项登记任务触发点、唯一执行者、重试及幂等依据。现有履约快速通知在提交后写入进程内队列，另有定期补扫。先在隔离环境模拟提交成功后进程立即退出，测量遗漏与补扫时延。若需要跨进程保留通知，在同一业务事务记录待处理事件，按资源与变更版本去重，消费成功后标记完成。保留周期补扫。打印复用现有任务表，禁止第二套消费者自动重派已领取任务。
- **H3 分离启动角色。** 建议新增 `FLOWCUBE_PROCESS_ROLE`，默认 `combined` 保持原部署，`api` 只接 HTTP，`worker` 只跑登记的后台任务。逐一排查导入模块时启动的定时器。过渡时按任务名单互斥启用，先用单个后台进程，部署重叠期间用数据库租约和所有权校验避免重复执行。API 与后台连接池预算之和不超过核定容量。后台要有自己的存活与任务进度检查，不能通过 API 的健康状态推断。
- **H4 故障演练。** 用 `tests/runtime-shutdown.test.js`、`tests/fulfillment-refresh.test.js` 覆盖任务未结束时停机、双实例抢占、租约过期、重启补消费和通知重复。执行 `npm run test:round2-runtime`、`npm run test:fulfillment-refresh` 和隔离库 `npm run smoke:round2-runtime`。要求单次业务效果、在途任务有明确结论、无双重调度，关键接口延迟改善且积压可清空。
- **H5 切换边界。** 首次只迁一个低风险任务，先在合并模式下逐项转交所有权，保持其余调度有唯一执行者。只有履约、打印各自通过恢复演练并完成全部转交，才能启用只接 HTTP 的 API 角色。若回到合并运行，先让独立执行者停止领取、完成在途任务、释放租约，再恢复单一调度。新增表或索引按届时迁移最大编号加一，幂等、可前向修复，禁止删除旧字段。同步 `docs/DEPLOY.md`、`docs/print-deploy-ops.md`、`docs/verification-commands.md`。

## 本地实施记录

### B 兼容与并发

- 系统声明由 `system/client-capabilities.js` 与系统路由提供，前端通过 `api/client-capabilities.ts` 接入设备、仓库选择、打印机和货架。旧固定仓及旧用途查询以基线接口结构核对，旧 PDA 仍限固定仓。未安装旧版二进制。先升级服务器和迁移，再升级所有相关客户端。
- 服务端最初 6 项声明用例失败。前端反例先发现 13 处缺失，包括不支持选仓仍发请求、无有效作业仓也保存票据、旧服务仍可删除和丢失旧库区。后续同地址回切、旧服离线误报、同址降级、读取失败保留草稿与用途覆盖均先复现再修复。
- 应用类型检查、设备等 11 个前端文件 122 项、`test:api-route-contract`、`test:route-permission-contract`、`smoke:warehouse-scope`、搜索范围、`smoke:pda-device-session`、`smoke:print-queue` 通过。按 CI 先测范围再测设备，发现两个测试夹具把固定角色 7 当作全权账号，污染预置仓管岗。改为按专属编码建测试角色，在新迁移隔离库按相同顺序验证，限仓管理者和无管理权作业员均被拒绝。

- 浏览器联调复现共用机心跳已轮换、盘点读取仍用旧票时丢失已选仓。延迟续期响应或延迟旧票请求模拟两种先后顺序，修正前实测盘点读取 403 后无法进入。修正后两种顺序都在同一身份和仓库下仅重试一次，实测详情由 403 恢复为 200。未放开禁止自动重放的写请求。

- 打开登记弹窗后，同址服务在 30 秒缓存期内降级，浏览器代理首先捕获到 1 次不兼容写入，已由测试代理阻断。改为受保护的写入前主动重读声明。0 和 31 秒两组单测先失败再通过，实测服务改回 404 后写请求为 0，保留设备名并能改选固定仓。管理员可正常创建共用设备、停用再删除。真实后端配两套浏览器存储验证点击仓库图标切仓、固定设备隐藏切换及同仓换票。未连接正式环境。

- 用两个合成电脑身份绑定同一仓的货架条码。浏览器将东侧打印机从全部收窄至东区，数据库回读和选机结果均为东区交东机、西区交西机。再将东机改成只接西区时，服务端拒绝覆盖缺口，弹窗保留输入且两边实际分配未变。未绑定的浏览器没有提示注册。

### C 运行诊断与 H 决策

- `middleware/requestLogger.js`、`utils/runtimeStats.js`、系统诊断路由、打印改派与履约补扫记录汇总。短时探测只在管理员读取时执行。旧实现中匿名、普通账号、采样与耗时断言失败，破坏管理员判断、P95 取值、过期过滤、目标锁跳过计数均触发失败。人工重试保留历史领取人的实库用例先失败，现按当前待打印状态和最后更新计时。停采开关已透传。
- `test:round2-runtime`、`test:prelaunch-runtime`、`smoke:round2-runtime`、`test:fulfillment-refresh`、`test:print` 通过。诊断实测匿名 401、仓库账号 403、管理员 200。对前置 49、50、51 和 100 批不匹配的真实打印数据，访问数、未匹配数、整批改派数与改派行数均按实际断言。

- 在独立事务分别生成 2500 条合成打印记录，执行同一条待打印时长探测及 `EXPLAIN ANALYZE`。只有 1 条未过期候选时优化器选 `idx_print_jobs_expires`，1800 条未过期候选时选 `idx_print_jobs_status_updated`。两组均查到约 38 秒的最早有效等待，回滚后无残留。不强行指定索引。

**测量方法**　Node 22.23.2、MySQL 8.0.46、应用连接池 10，独立回环 HTTP 和合成数据。使用与 `prepareSmokeContext` 相同的仓管、设备和本地虚拟打印机，在库订单 20 张参与补扫。预热 15 轮后轮换 5 种工况顺序，做 5 组配对。每轮向 `POST /api/scan-logs` 提交一次拣货、读取一次该仓储任务详情、向 `POST /api/print-jobs/claim-client` 领取一条新合成任务。串行表示无并发竞争。后台每轮共同触发真实履约补扫、快速队列和待改派扫描。关闭自动调度，持续模式在上一轮返回后立即运行，限速模式额外等待 100 毫秒。未向打印设备发送数据。

同键重放每工况 120 轮，检查返回原回执，含预热共领取 3015 条不同任务，扫码只留 1 条记录。逐箱新写每工况 60 轮，每次使用新条码与新请求键，含预热共写入 1515 条扫码且领取 1515 条不同任务。下表为客户端计时每组 P95 的中位数，单位毫秒。补扫轮次与末次耗时也取组间中位数。连接峰值为每 3 毫秒采集一次获取中的连接数的最大值，未捕获瞬时等待也可能为 0。

| 扫码方式 | 工况 | 扫码 P95 | 详情 P95 | 领取 P95 | 补扫轮次 | 末次补扫 ms | 等待峰值 |
|---|---|---:|---:|---:|---:|---:|---:|
| 同键重放 | 串行 | 6.73 | 6.65 | 7.16 | 0 | — | 0 |
| 同键重放 | 三路并发 | 8.15 | 7.87 | 8.18 | 0 | — | 0 |
| 同键重放 | 并发叠加一次补扫 | 8.66 | 8.04 | 8.75 | 1 | 92 | 2 |
| 同键重放 | 并发叠加连续补扫 | 8.75 | 8.15 | 9.05 | 11 | 73 | 1 |
| 同键重放 | 连续补扫间隔 100 ms | 9.43 | 8.82 | 9.64 | 5 | 84 | 0 |
| 逐箱新写 | 串行 | 10.00 | 13.36 | 9.22 | 0 | — | 0 |
| 逐箱新写 | 三路并发 | 15.56 | 13.88 | 12.79 | 0 | — | 0 |
| 逐箱新写 | 并发叠加一次补扫 | 15.11 | 12.41 | 11.59 | 1 | 125 | 2 |
| 逐箱新写 | 并发叠加连续补扫 | 18.00 | 15.59 | 12.56 | 8 | 91 | 0 |
| 逐箱新写 | 连续补扫间隔 100 ms | 17.61 | 15.83 | 12.82 | 4 | 116 | 1 |
| 拆分销售后逐箱复测 | 串行 | 10.46 | 12.20 | 8.32 | 0 | — | 0 |
| 拆分销售后逐箱复测 | 三路并发 | 16.68 | 14.22 | 13.47 | 0 | — | 0 |
| 拆分销售后逐箱复测 | 并发叠加一次补扫 | 15.04 | 12.90 | 11.95 | 1 | 113 | 1 |
| 拆分销售后逐箱复测 | 并发叠加连续补扫 | 16.49 | 13.29 | 12.61 | 8 | 93 | 0 |
| 拆分销售后逐箱复测 | 连续补扫间隔 100 ms | 16.68 | 13.83 | 12.53 | 4 | 116 | 1 |

<details>
<summary>查看逐组 P95，依次为扫码、详情、领取，单位毫秒</summary>

| 场景与组次 | 仅并发 | 一次补扫 | 连续补扫 | 间隔 100 ms |
|---|---:|---:|---:|---:|
| 重放 1 | 8.30 / 8.07 / 8.53 | 8.49 / 8.04 / 8.75 | 9.35 / 8.31 / 9.63 | 9.43 / 8.82 / 9.64 |
| 重放 2 | 8.00 / 7.51 / 8.13 | 8.10 / 7.74 / 8.52 | 8.84 / 8.28 / 9.05 | 10.87 / 10.28 / 11.60 |
| 重放 3 | 8.32 / 7.89 / 8.70 | 8.66 / 7.78 / 8.51 | 8.70 / 8.15 / 8.61 | 9.71 / 9.19 / 9.86 |
| 重放 4 | 8.15 / 7.87 / 8.18 | 9.45 / 8.87 / 9.58 | 8.60 / 8.01 / 8.73 | 8.28 / 7.76 / 8.45 |
| 重放 5 | 7.99 / 7.59 / 8.05 | 8.85 / 8.15 / 8.97 | 8.75 / 8.04 / 9.05 | 8.30 / 7.86 / 8.69 |
| 新写 1 | 14.24 / 10.47 / 11.09 | 14.56 / 11.05 / 11.49 | 15.67 / 11.45 / 11.75 | 14.03 / 11.52 / 10.92 |
| 新写 2 | 13.51 / 11.20 / 11.09 | 13.54 / 11.19 / 11.30 | 23.69 / 16.82 / 16.91 | 36.79 / 27.07 / 27.25 |
| 新写 3 | 15.56 / 13.88 / 12.79 | 15.11 / 12.41 / 11.70 | 15.32 / 13.23 / 12.56 | 15.94 / 13.27 / 12.82 |
| 新写 4 | 17.01 / 16.03 / 14.15 | 16.78 / 15.80 / 11.59 | 18.00 / 15.59 / 14.67 | 18.17 / 15.83 / 13.06 |
| 新写 5 | 18.66 / 20.33 / 15.09 | 17.63 / 17.23 / 11.95 | 18.31 / 18.35 / 12.27 | 17.61 / 17.04 / 11.54 |
| 复测 1 | 13.43 / 10.51 / 10.73 | 12.80 / 9.46 / 9.78 | 13.73 / 10.51 / 10.95 | 13.57 / 10.53 / 10.43 |
| 复测 2 | 13.76 / 10.84 / 10.60 | 13.64 / 10.85 / 10.95 | 16.49 / 13.29 / 12.61 | 16.68 / 13.83 / 13.97 |
| 复测 3 | 16.68 / 14.22 / 13.47 | 15.04 / 12.90 / 12.94 | 15.80 / 13.04 / 12.38 | 15.91 / 13.81 / 12.53 |
| 复测 4 | 17.38 / 19.15 / 13.97 | 16.25 / 15.88 / 12.01 | 18.43 / 15.84 / 13.44 | 18.37 / 15.91 / 14.72 |
| 复测 5 | 19.12 / 18.60 / 14.12 | 17.86 / 18.24 / 11.95 | 24.70 / 21.61 / 15.68 | 17.94 / 16.66 / 11.94 |

</details>

**结论**　拆分销售协作入口后用另一套空库按逐箱新写的规模复测，另写入 1515 条扫码并领取 1515 条不同任务。三轮均无 HTTP 失败、连接超时或排队拒绝，结束时待刷新队列和待领取打印任务均已清空。叠加一次补扫时，15 个配对组的三个接口均未出现超过 20% 的增长。无间隔连续补扫时有三组超过判断线。新写第 2 组和复测第 2 组间隔 100 毫秒后仍慢，只有复测第 5 组的扫码从慢 29.2% 变为快 6.2%，未达到至少两组可复现且可缓解的条件。保留合并进程，不新增消息表、租约或第二套调度。单机合成压力不能推算生产吞吐，单个大任务的首次写入样本会随进度增长。现场仍须用生产负载分布另行观察。

### D 设备启停事务

- 只把 `pda-devices.service.js` 的 `setStatus` 外层改为 `withTransaction`。`test:tx-lock-order` 在原收尾顺序下 6/6 通过，要求使用包装器后原实现 3 项失败，迁移后 6/6 通过。`test:engine-transaction` 与实库 `smoke:pda-device-session` 前后均通过，后者 52/52。移除吊销连接参数有两项失败，去掉锁内仓库复核有一项失败。
- 启停均返回 200。吊销数与剩余有效票数分别为停用 1/0、重复停用 0/0、有遗留票据的重复停用 1/0、重新启用 0/0、重复启用 0/1、报废 1/0。双连接观测到等锁，改仓先提交后原仓停用被拒绝，错误为 403 `WAREHOUSE_SCOPE_DENIED`，设备在新仓仍启用，旧票为零。
- 离线守卫包含吊销写入后延迟失败。另在独立测试库对原实现、现实现分别做内存故障注入。在同一连接确认已写停用且吊销一张票后抛错，事务外重读均为启用和一张有效票。未推广到不同收尾语义的业务。

### E 设备字段契约

- `pda-devices.schema.js`、`system/client-capabilities.schema.js` 为独立定义，`scripts/generate-device-contracts.cjs` 生成 `frontend/src/generated/device-contracts.ts`。前端设备 API 和功能协商引用产物。原路由校验、服务端管理权限和旧版客户端降级均保留。
- 未接路由复用和能力写缓存前校验时，两项对应测试按预期失败。删除生成文件或移除创建仓库的 `null` 后，`--check` 退出 1 且不改写内容，恢复后退出 0。`test:api-route-contract` 通过，内含生成对照和 13 项设备、能力用例。`test:route-permission-contract`、设备和会话前端 4 文件 41 项、应用类型检查通过。

- 页面原先保存时总是回传旧仓。两组仅改名和一组仅换仓测试先失败。编辑页改用打开时的快照比较，仅提交变更字段，列表刷新不改变基准。相关前端 3 文件 20 项与类型检查通过。

### F 销售与仓储协作

- `warehouse-tasks.pick.js` 与 `warehouse-tasks.sort.js` 移除两处完整销售服务引用，改用 `sale.picking-sync.js`。抽出纯格式化 `sale.format.js`，原销售服务兼容导出。模块目录间 155 条依赖、13 对双向引用的总数未变，控制器还有其他销售操作。验收针对这两处调用。静态检查解析相对路径字面量，包含函数内加载。
- 迁移前 `module-boundaries.test.js` 有 3 项失败，迁移后 5/5 通过。复原旧引用和注入违规事务动作时均能检出。原来只认识旧文件的 3 个测试夹具补入真实依赖。20 组输入的 SQL、参数、事件、错误和返回格式与原实现相同，另以 4,608 组组合对照格式化和北京日期边界。
- `test:engine-transaction`、`test:inventory-lock-order`、`test:sale-order-contract`、`test:disposal-handling`、`test:sale-commercial`、`test:finance-lock-order` 通过。拆分前后分别用独立测试库执行 `smoke:sale-adjustment`、`smoke:role-segregation-pda`、`smoke:concurrency-guards` 均通过，补跑 `smoke:sale-commercial-partial-cancel` 验证首次拣货与取消竞争也通过。

### G 盘点

- G1 在拆分前以隔离数据库创建两名作业员和两套设备会话。基准账面 7，同时提交 4 与 5，结果为一次 200、一次 409，正式结果只有一条。盘零后丢弃响应正文，查原键取回零盘回执再重放。异位扫码先用旧箱版本被拒，再按已核实的零盘版本提交并更正数量。归位复核后实盘为 6。盘点状态 1 → 4 → 5 时容器及库存缓存始终为 7，ERP 直接落账 403，PDA 执行至 2 后均为 6，原键重放不变。
- 已复现本人扫码结果在异仓设备、查看权撤销和仓库范围收窄三种情形仍返回 200。回执现在按实际命中动作核验当前查看权限、原单及设备仓。三条反例全部返回 403，同仓成功与失败回执均可恢复。增补条码填零与多商品称重后实库 10/10、作业边界 15/15、角色专项 8/8。多商品库位保存核对账面 6 和 2.25 均未变化，实盘分别为 5 和 2.01，差异为 −1 和 −0.24。基线、动作和断言保存在 `tests/stockcheck-multi-device.smoke.test.js`、`tests/stockcheck-work-receipt.test.js`。

- G2 把按条码的版本读取移入 `stockcheck-versions.ts`，草稿与冲突处理移入 `useStockcheckDraft.ts`，由 `StockcheckConflict.tsx` 给出逐行核对。实测两台模拟 PDA 分别输入 5 和 6，后者先提交。旧页面收到 409 后本机数变成 6，现保留 5。选择「载入最新」读回 6，选择「继续本机」仍为 5，只有再点一次提交才写入 5，另一端刷新见 5。服务端每次均只有一行。破坏大小写或零盘识别时对应单测均失败。
- 使用回环代理在后端完成后切断响应，临时阻断回执查询。商品和库位场景实测同一非空请求键被送达 4 次，数据库只记 1 箱。恢复网络后查询原结果，无新增写入。初次复测库位模式时发现重载后可在未决期间进入商品和提前送审，修订后 360 × 720 视口见两处禁用，查询成功后恢复。真实 Hook 用例覆盖跨模式及弹窗阻断、核对原单与商品或库位、切仓或更换设备后不显示旧数据、过期未送出时不遗留错误占位、只读返回。延迟提交锁及旧版无归属记录的反例已补入 `stockcheck.recovery.test.tsx`，核对码可定位同模式的第二条，清除失败后不丢原键。浏览器使用两套隔离存储及合成身份，未模拟硬件扫码头和系统级掉电。

- G3 由 `stockcheck.query.js` 负责列表、详情、待盘任务和扫码明细，由 `stockcheck.versions.js` 共享判零及版本计算，服务保留原有 18 个导出。对同一冻结库进行 70 次对照，157 条 SQL 及参数一致，44 次成功、16 次拒绝、10 次单据不存在的结果均与拆分前一致。拆分前的模块归属测试先失败。分别破坏排除任务锁定、正余量、权限、盘零和版本精度的 11 个反例均触发失败。再分别移除列表、总数或待盘的仓库条件与参数，新增 5 个反例均被拦截。

- G4 将两种保存和失败回执移入 `stockcheck.scan.js`。审批和落账的函数体保持一致。双商品重算先测出两次逐行更新，改为 `JOIN JSON_TABLE` 后一次写入，空集合跳过。隔离库核对 ID 为无符号 BIGINT，数量为 DECIMAL(14,2)。在临时表内，原写法与批更新都能写入 999999999999.99，并拒绝正负越界值。10 项内存故障注入均触发断言。
- 复核发现三处既有偏差。按商品提交异仓库位曾返回 200，历史串位明细会带出异仓编号和编码。现拒绝异仓、新填已删除或无效库位，旧行隐藏异仓信息且可按原版本在本仓重新核实。称重商品实盘 2.01、账面 2.25 时回执原有浮点尾差，现与明细同为 −0.24。超量时指引使用现有「登记盘盈建标」，两种入口均继续拒绝把额外实物写到原条码。上述反例先失败，修复后双设备实库 11 项、事务离线 52 项通过。
- 加固库位归属后，冻结库再比对 70 组，返回值、权限结果和 18 个公开方法一致。157 次读取中 121 次 SQL 和参数原样不变，另 36 次逐一核实为详情、逐箱和库位预期三类查询补充的本仓限定及投影。未改变原对照样本。

### 最终复核和追加验证

- `backend/src/modules/printer-bindings/printer-bindings.service.js` 拒绝旧桌面向已由其他打印机或区域规则管理的用途写入冲突默认值。原先旧请求返回 200 并改写默认，实际派发仍选原机。现返回 409 并保留原分配，同台全仓仍可用。`tests/printer-binding-scope.smoke.test.js` 两处反例先失败，修复后 19 项通过。`tests/print-areas.smoke.test.js` 另覆盖同一台设备指定区域。
- `frontend/src/pages/pda/stockcheck.tsx` 缓存新任务的商品与库位。先在 A01 登记 901，再切至 B02，`stockcheck.recovery.test.tsx` 原来收到 902、901，修复后本库位只有 902，按商品仍汇总 901 和 902。
- `tests/retention-reprint.smoke.test.js` 和 `tests/helpers/changeRecordsPrint.js` 的 5 项与 4 项旧断言分别失败。它们在首张尚未打印时就要求新建一张。现在通过专用模拟工作站领取并回报完成，再测人工追加、渲染失败、事务回滚、快照和七天期限，保留独立补打增加一条记录的断言。另测两名操作员用不同请求键，同时从收货详情与打印记录请求同一标签。两份回执只有一个任务号，领取完成后重试仍无新任务。临时在进程内把在途复用限制为同一账号，跨账号测试失败，撤去变异后通过。
- 两处既有 Fast Refresh 警告使 `npm --prefix frontend run lint -- --max-warnings 0` 返回 1。将 `PdaCheckRedirect` 和 `PackDoneScreen` 分别移至独立组件文件。与原文件逐段核对，路由树、跳转及打包函数体未变化。去掉历史替换时，`pdaRoutes.check.test.tsx` 检出 PUSH，保留替换后四个路径通过。严格检查已无警告。
- 补齐合成货架所属区域、打印用途和跨仓拒绝样本。无效打印任务编号曾使多个入口返回 500，现通过统一参数校验返回 400。旧的文案守卫、登录模拟请求和打印工作站样本均已复测。部署工具的两项一秒超时用例在高并发本地运行时失败，单独复跑整个 `test:audit-tooling` 为 220/220，通过时没有放宽超时。

## 交付与发布检查

- [x] 每个工作包结束记录实际路径、验证命令、退出结果、反向验证证据与剩余风险。若需提交，先列文件和用途，核对差异后按工作包明确暂存。业务、主题说明、守卫和 CI 接线同批。未授权时不提交、不推送、不发版。
- [x] 本地统一执行下列受影响端检查。打包输出使用独立目录，避免覆盖本地已有构建。数据库命令只在已核实的隔离环境中执行，仍按主题文档补齐涉及的专项和全量回归。

```bash
git diff --check
npm run test:agents-md-guard
npm --prefix backend run lint
npm --prefix frontend run lint -- --max-warnings 0
(cd frontend && node node_modules/typescript/bin/tsc --noEmit -p tsconfig.app.json)
npm run test:frontend-unit -- --maxWorkers=4
build_root="$(mktemp -d)"
npm --prefix frontend run build -- --outDir "$build_root/desktop"
npm --prefix frontend run build:pda -- --outDir "$build_root/pda"
```

- [x] 隔离库至少按影响范围跑 `npm run smoke:mainline`、`npm run smoke:concurrency-guards`、`npm run smoke:p0-regression`、`npm run test:integration`。涉及财务补 `npm run test:accounting`、`npm run smoke:finance`。每次执行前确认测试数据归属和清理范围。Windows、真实双机出纸、Android 扫码及断网恢复独立记录，不用模拟结果替代。
- [x] 这些停止和恢复策略供开发验证及获授权后的运行切换使用。正式发布失败按现有预案停止、保留现场，不自动回滚应用、回放打印或逆向迁移。状态分别标明已实现、已提交、已推送、已部署、已验证。

### 本地结论

2026-12-12，当前分支本地实现完毕。未暂存、未提交、未推送、未部署，生产版本与现场终端未改动。H1 已完成评估，维持合并运行。正常叠加一次补扫的 15 组配对中，关键请求 P95 增幅最大约 17.1%。连续补扫有 3 组越过 20%，引入间隔后其中 1 组恢复，未达到拆分条件。

| 验证项 | 实测结果 |
|---|---|
| 前端与桌面 | 477 个测试文件，4,271 项通过。严格 lint、应用类型检查、桌面与 PDA 两种前端构建、Electron 主进程、预加载与打印模块语法检查通过 |
| 后端与工作流 | 后端 lint、工作流语法、生成契约、数据库结构严格对账及差异检查通过。隔离 MySQL 的声明表全部存在，迁移已到 346。集成测试 112 项、角色升级 52 项通过 |
| 本地执行范围 | 核对 `.github/workflows/test.yml` 的根目录 npm 脚本。184 个固定脚本，加 15 个矩阵脚本，按名称去重后 199 个均在本地成功执行。包含复测结果，脚本内的用例存在重合。另执行工作流中的直接 Node 检查。未触发远端 CI |
| 补打与变更审计 | `smoke:retention-reprint-owned` 38 项通过、另有 2 项观察记录。`FLOWCUBE_CHANGE_REGRESSIONS=1 npm run smoke:change-records-owned` 28 项通过，后续串行 24 个文件全部退出 0 |
| 浏览器和设备模拟 | 验证固定仓、共用仓、停用删除、同地址换版、双端盘点冲突与断线查回。两个模拟桌面共用一个账号，同名打印机分别承接东西两区，触发 5 次与 4 次领取，各调用输出一次，服务端收到两条完成记录。未绑定时无自动注册、心跳或领取 |
| 收尾 | 浏览器会话已关闭并核对退出。专用临时实例按本批身份逐个清理。复用的本次测试实例已确认持久卷和实际数据目录，正常停止后保留测试卷。Colima 的 flowcube 配置恢复到停止状态 |

截图、负载对照和按脚本列出的复测记录位于本地 `output/architecture-20261212/架构升级验收.html`。它含合成数据，独立于提交内容。Windows 安装与升级、取消系统授权、多屏缩放和长时运行，Android 实体扫码与弱网恢复，双电脑按区域实际出纸及断线核纸仍需现场验收。
