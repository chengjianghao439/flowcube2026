# v0.18.0 发布前 32 组回归修复计划

**目标**　以本机 2026-12-12 发布前检查的 32 组失败为基线，先恢复每组真实断言，再从干净测试库重跑本轮完整回归。不改变 ERP 审批和 PDA 现场执行边界，不削弱岗位隔离，不删失败用例或扩大豁免。

**实施方式**　Node 22、MySQL 8.0、React 与 Vitest。按独立文件范围隔离处理，执行方式见 dispatching-parallel-agents。由主工作树负责合并、共享辅助函数审阅及最终回归。仅作本地修改和验证。

**依据**　`codex/inventory-pda-boundary` 的 `6a29d8538d3227b85ed5b7b882e6f24b05fd2bfc` 加现有未提交改动。先核对失败断言与新业务流程，复现后最小修改，保留反向检查和失败证据。以下为初始命令与文件索引。

## 1. 分拣格批量查询、销售与仓库权限

- [x] 核对原失败并定位实际调用链。
- [x] 在 backend/src/modules/warehouse-tasks/warehouse-tasks.sorting-bin.js 的自动补分中一次查询所有目标仓的空格，保留每仓事务和锁内复核。修正部分取消的真实作业身份和清理，分开验证缺仓、越权及无现场资格。同步检查拣货权限与共享返回键监听。
- [x] 在隔离环境按下列命令验收，全部必须退出 0。

- `npm run test:query-loop` 运行 `node --test tests/query-loop-policy-contract.test.js && node tests/query-loop-contract.test.js`
- `npm run test:sale-commercial` 运行 `node --test tests/sale-commercial-cleanup.test.js tests/sale-commercial-cancellation.test.js tests/sale-commercial-contracts.test.js tests/sale-commercial-delivery.test.js tests/sale-commercial-financial.test.js tests/sale-commercial-refund-budget.test.js tests/sale-commercial-return-contracts.test.js tests/sale-commercial-source-metadata.test.js tests/sale-commercial-unit-preservation.test.js tests/sale-commercial-units.test.js`
- `npm run smoke:sale-commercial-partial-cancel` 运行 `node tests/sale-commercial-partial-cancel.smoke.test.js`
- `npm run smoke:audit-remediation` 运行 `node --test --test-concurrency=1 tests/audit-remediation-security.smoke.test.js tests/audit-remediation-pda.smoke.test.js`
- `npm run smoke:security-scan-remediation` 运行 `node --test --test-concurrency=1 tests/security-migrations.smoke.test.js tests/security-scope-warehouse.smoke.test.js tests/security-session-family.smoke.test.js && node tests/security-print-credentials.smoke.test.js`
- `npm run test:wave-and-route-guards` 运行 `node --test tests/auth-middleware-perf.test.js tests/logistics-route-params.test.js tests/purchase-price-history.test.js tests/route-id-param-guard.test.js tests/sale-price-history.test.js tests/sale-packing-list.test.js tests/settings-and-profile.test.js tests/wave1-hardening-guards.test.js tests/wave1-perf-and-xiaoman.test.js tests/wave2-perf-guards.test.js tests/wave3-xiaoman-upgrade.test.js tests/wave4-desktop-and-batch.test.js`

## 2. 散件盒、取货标签及装箱

- [x] 核对原失败并定位实际调用链。
- [x] 从真实放货、拆分等准备请求追踪到装箱明细，给正向调用补绑定本仓的设备及原权限，保留拒绝、配额、重放、并发和打印断言。停用设备核对保留仓库和有效会话归零。
- [x] 在隔离环境按下列命令验收，全部必须退出 0。

- `npm run smoke:plastic-box-batch-a` 运行 `node tests/plastic-box-batch-a.smoke.test.js`
- `npm run smoke:plastic-box-pick` 运行 `node tests/plastic-box-pick.smoke.test.js`
- `npm run smoke:pick-code-downstream` 运行 `node tests/pick-code-downstream.smoke.test.js`
- `npm run smoke:pack-quota` 运行 `node tests/pack-quota.smoke.test.js`
- `npm run smoke:pick-label-reprint-lifecycle` 运行 `node tests/pick-label-reprint-lifecycle.smoke.test.js`
- `npm run smoke:pack-remove-void-replay` 运行 `node tests/pack-remove-void-replay.smoke.test.js`
- `npm run smoke:pack-finish-receipt-tx` 运行 `node tests/pack-finish-receipt-tx.smoke.test.js`
- `npm run smoke:pack-done-replay` 运行 `node tests/pack-done-replay.smoke.test.js`

## 3. 收货、调拨、盘点、期初和集成

- [x] 核对原失败并定位实际调用链。
- [x] 核对收货申请与全箱复扫、在途差异、期初批次与审批、盘点提交和落账。补齐流程前置条件再验证原预占、库存、回放和越仓拒绝。对废止接口保留拒绝断言。
- [x] 在隔离环境按下列命令验收，全部必须退出 0。

- `npm run smoke:audit-inventory` 运行 `node tests/audit-inventory.smoke.test.js`
- `npm run smoke:confirmed-audit` 运行 `node --test tests/confirmed-audit.smoke.test.js`
- `npm run smoke:inbound-progressive-putaway` 运行 `node --test tests/inbound-progressive-putaway.smoke.test.js`
- `npm run test:integration` 运行 `node tests/integration.test.js`
- `npm run test:security-scan-remediation` 运行 `node --test tests/security-api-ingress.test.js tests/security-image-sbom.test.js tests/security-import-budget.test.js tests/stock-import-retry.test.js tests/security-import-profile-integration.test.js tests/security-print-remediation.test.js tests/security-release-artifact.test.js tests/security-release-boundaries.test.js tests/security-release-target.test.js tests/security-scope-pda.test.js tests/security-scope-reconciliation-pagination.test.js tests/security-scope-search-approvals.test.js tests/security-session-cleanup.test.js tests/security-session-family.test.js tests/security-scope-inbound-transfer.test.js tests/security-scope-plastic-box.test.js tests/purchase-create-scope.test.js tests/reports-date-scope-bindings.test.js tests/procurement-read-replay-scope.test.js tests/inventory-abc-scope.test.js tests/security-notification-print-import-scope.test.js tests/finance-document-scope.test.js tests/ordinary-sale-receipt.test.js tests/scope-leaf-forwarding.test.js tests/procurement-create-intent.test.js tests/global-policy-capability.test.js tests/global-default-policy-scope.test.js`
- `npm run test:loop-closure-guards` 运行 `node --test tests/procurement-full-loop-guards.test.js tests/sale-full-loop-guards.test.js tests/procurement-sale-synergy-guards.test.js tests/finance-full-loop-guards.test.js`

## 4. 路由与服务依赖、返货核验和审计日志

- [x] 核对原失败并定位实际调用链。
- [x] 逐个核对实际模块依赖、参数和中间件顺序，按职责补齐测试替身。离线用例不加载数据库或真实配置。验证返货逐箱核验、销售关联、扫码日志、审批及权限拒绝路径。
- [x] 在隔离环境按下列命令验收，全部必须退出 0。

- `npm run test:accounting` 运行 `node --test tests/shipment-financial-context.test.js tests/accounting-sale-money.test.js tests/settlement-due-date.test.js tests/payment-input-precision.test.js tests/payment-tail-allocation.test.js tests/sale-ordinary-return-money.test.js tests/cash-money.test.js tests/cash-history-boundaries.test.js tests/purchase-cash-money.test.js tests/purchase-cash-execution-scope.test.js tests/purchase-cash-execution.test.js tests/sale-ordinary-cash.test.js tests/gui-financial-source-guards.test.js`
- `npm run test:audit-client` 运行 `node --test tests/audit-desktop.test.js tests/audit-return-putaway.test.js tests/audit-pda-publish.test.js tests/workspace-history-bootstrap.test.js`
- `npm run test:container-split-recovery` 运行 `node --test tests/container-split-recovery.test.js`
- `npm run test:disposal-handling` 运行 `node --test tests/disposal-handling.test.js tests/disposal-handling-create.test.js tests/disposal-handling-target-guards.test.js tests/disposal-handling-facts.test.js tests/disposal-handling-release.test.js tests/disposal-conversion.test.js`
- `npm run test:disposal-transition` 运行 `node --test tests/disposal-transition.test.js`
- `npm run test:inbound-edit` 运行 `node --test tests/inbound-task-edit.test.js tests/inbound-task-edit-contract.test.js tests/inbound-task-edit-receipt.test.js tests/inbound-task-edit-sources.test.js tests/inbound-task-edit-create.test.js tests/inbound-edit-runner.test.js tests/inbound-create-idempotency.test.js tests/inbound-mixed-cost.test.js tests/inbound-short-receipt.test.js`
- `npm run test:inventory-reservations` 运行 `node --test tests/inventory-reservations.test.js tests/inventory-reservation-snapshots.test.js`
- `npm run test:party-profile` 运行 `node --test tests/party-profile.test.js tests/sale-order-capacity.test.js`
- `npm run test:pda-audit-log-api` 运行 `node --test tests/pda-audit-log-api.test.js`
- `npm run test:pda-audit-log-migration` 运行 `node --test tests/pda-audit-log-migration.test.js`
- `npm run test:purchase-return-lock-budget` 运行 `node --test tests/purchase-return-lock-budget.test.js tests/return-payment-lock-order.test.js`
- `npm run test:upload` 运行 `node --test tests/upload-limits.test.js`

### 实库复验补充

- [x] 复现首批落账后原文件续传误报成功。新增五种非待核实状态的失败用例，修复后按原场景复查批次明细、失败行及库存余量。

## 5. 合并与全量复验

- [x] 按路径审查与合并改动，同步 `docs/verification-commands.md` 等涉及的规则，运行 `git diff --check HEAD`。
- [x] 新装、从 v0.17.1 升级及迁移重跑，比较结构和权限。逐组复验 32 个入口，保留原负向场景。
- [x] 按上一轮发布前检查运行所有本地静态检查、真实数据库回归、集成测试、前端全量、类型检查、前后端 lint 和网页与 PDA 构建，单列原失败与新增失败。
- [x] 核对临时测试实例归属、数据目录和挂载，验证备份、收尾，保留不含凭证的报告和逐组明细。不提交或发版。
