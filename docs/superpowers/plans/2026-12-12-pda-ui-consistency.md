# PDA 界面一致性修复 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal**　修复 2026-12-12 PDA 界面检查的 12 项问题，并用同一批合成数据复验。
**Architecture**　保留现有路由、仓库范围和执行权限。用已有角色判断区分执行与只读，扫码指引和按钮根据当前作业状态显示。归还详情只增加来源容器已有的展示字段，沿用既有查询和数量计算。
**Tech Stack**　React、TypeScript、Tailwind、Express、MySQL、Vitest、agent-browser。

---

基线为 `codex/inventory-pda-boundary` 的 `6a29d853` 与接手时未提交改动。原始证据在 `output/pda-ui-20261212/screens/`。以下页面路径相对 `frontend/src/pages/pda/`，组件路径相对 `frontend/src/components/pda/`。

### 第一批　扫码与操作权限
- [x] **01**　`split.tsx` 根据 fixedMode 为 cases、split 提示整件 I 码，repack 提示散件盒 B 码，自由模式保留两者。用 59、73、74、75 对照实际拒绝规则。
- [x] **02**　`receive.tsx` 的 ReceiveEditor 同提交区复用 canReceive。查看岗显示进度和只读标识，禁止填写箱数与试算，保留商品切换。用 90、97 对照 08。
- [x] **03**　`stockcheck.tsx` 按权限区分盘点列表、商品、库位、空记录和操作提示。只读仍可切换和看详情。用 94、98 对照 42、57。
- [x] **07**　`index.tsx` 与 `PdaContainerOpsShell.tsx` 入口写查看清单。实际待打数和扫码提示留在 `PdaNewBarcodeConfirmCard.tsx`。用 05、78 核对。
- [x] **08**　`receive.tsx` 由数量校验派生禁用原因，覆盖空箱、部分未填、非法精度、超收、提交中与有效总量，保留幂等和重复收货二次确认。对照 08、52、76、99。

### 第二批　共用控件与窄屏
- [x] **04**　调整 `PdaScanner.tsx`、`PdaShortageDialog.tsx`、`PdaContainerOpsShell.tsx` 和 `receive.tsx`、`stock-init.tsx`、`stockcheck.tsx`、`sale-return-receive.tsx`、`picking-sku.tsx`、`task.tsx`、`ship.tsx` 的小控件，统一报缺入口。测 17、18、53、55、65、71，目标 44 × 44 CSS 像素。
- [x] **05**　`picking-sku.tsx`、`task.tsx`、`sale-return-putaway.tsx` 等用高对比语义文字色。对照 15、17、18 的两种主题，目标普通小字对比度至少 4.5∶1。
- [x] **09、10**　`stockcheck.tsx` 零扫码提前展示未扫数量和账面量，保留二次确认和盘盈例外。缩短建标按钮并复验 57、72、83，320 和 360 宽图标均在按钮内。
- [x] **11、12**　`inventory-query.tsx` 精简底栏并保留详细帮助，`adjustment.tsx`、`putaway.tsx` 区分入口、列表和当前步骤。复验 11、32、33、34、64、67、81、87。

### 第三批　归还展示与交付
- [x] **06**　核对 `backend/src/modules/warehouse-tasks/warehouse-tasks.{cancel-return,adjust}.js` 现有查询，透传容器单位与可用商品编码。在 `frontend/src/api/warehouse-tasks.ts`、`cancel-return.tsx` 和 `adjustment.tsx` 对齐展示，保留应归还和账面区别。缺信息不猜单位，用 31、33 和旧字段样本验证。
- [x] **回归**　先在 `receive.test.tsx`、`stockcheck.scan-ui.test.tsx` 等现有行为测试中复现旧行为，修复后运行 `npm --prefix frontend run test:unit -- src/pages/pda src/components/pda`。运行 `frontend/node_modules/.bin/tsc -p frontend/tsconfig.app.json --noEmit`、受影响文件 ESLint、`git diff --check`，核对实际本地接口与页面。
- [x] **交付**　同步 `docs/frontend-pda-conventions.md` 和 `docs/backend-api-sql-conventions.md`。保存新截图、对照索引与验证边界，关闭本次浏览器会话。保留原始图册与开发预览，不提交、推送或发布。


### 本地验收记录

- 修复前的新增用例复现了码型、收货、只读、盘点、导航和归还字段问题。复查又发现查看岗会将尚未盘点的商品预览成零实盘，并在同仓刷新后继续展示打开时的记录。补充按商品与按库位刷新、返回及有盘盈时正常提交的测试，已通过。
- 在修改前的测试文件上复现了分拣用例仍传交接任务 ID。依据现有分拣接口和同仓接续规则，更新 `tests/change-handoff.test.js`，覆盖商品编码与备用码精确匹配、同仓命中及跨仓不可见。未更改分拣服务。
- 前端页面与组件 48 个文件、444 项测试通过。交接、库存边界、扫码焦点、列表刷新、PDA 颜色回退合计 30 项通过。应用 TypeScript 及 `git diff --check HEAD` 通过。受影响前后端文件 ESLint 无错误，`frontend/src/router/pdaRoutes.tsx` 第 46 行的 Fast Refresh 警告在改前快照上也能复现。
- `output/pda-ui-fix-20261212/index.html` 可切换场景和明暗主题。47 个场景、94 张新截图，83 张配有对应原图。实测表 46 行。图册已在本地浏览器逐个切换并检查图片解码，压缩包完整性检查通过。本任务命名浏览器会话已关闭，开发预览保留。
- 使用本地 Chrome 和合成数据，未在实体 PDA、旧 Android WebView、扫码枪或真实打印机上验收。全量构建及发布回归待发版前验证。工作区未提交、推送或发布。
