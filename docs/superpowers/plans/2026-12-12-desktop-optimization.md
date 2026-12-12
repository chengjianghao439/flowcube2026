# 桌面端整体优化实施计划

> 按 subagent-driven-development 依次实施和审查，下列清单记录进度。基于 46a04fd807c8ff8ee578c8cbcd265de66995a59a 和当前工作区已有的 PDA、分区打印修改。

**目标**　让仓库、销售和财务在常用分辨率下能直接操作，减少启动等待、空闲开销与退出时的误操作。

**架构**　Electron 主进程负责窗口生命周期，React 工作区统一处理未保存状态。表格使用共享布局与虚拟行，连接探测只有一个负责人，打印状态跟随工作区可见性，本机打印消费独立运行。

**技术栈**　Electron、React、TanStack Query / Virtual、Vitest、Node 测试、Chromium 本地合成接口。

## 1　窗口、退出和更新

- [x] 先在 tests/audit-desktop.test.js 和 frontend/src/components/desktop 的组件测试复现连续崩溃、重复关闭、两份脏稿退出；运行 node --test tests/audit-desktop.test.js 与 npm --prefix frontend run test:unit -- src/components/desktop。
- [x] desktop/main.js 限制短时间内自动重载次数，失败后提供受控手动重试。恢复窗口时校正离屏位置，保留单实例与原生更新安全校验。
- [x] frontend/src/hooks/useDirtyGuard.ts、lib/electronUnloadGate.ts、components/desktop/DesktopQuitUnloadBridge.tsx 统一一次退出只确认一次，普通退出与更新都识别未保存表单，取消不清输入，下次退出仍受保护。检查更新失败或取消后能否再次操作。
- [x] 验收模拟窗口重启、升级、退出零份到多份草稿，分别记录真机限制。

## 2　启动、弱网与重连

- [x] 在 frontend/src/config/api.ts 和 components/erp/ErpDesktopConnectionGate.tsx 对应测试中覆盖延迟正文、重试、恢复与切页保留输入。先看延迟正文超时和重复请求断言失败。
- [x] main.tsx 与 lib/erpApiBootstrap.ts 在首屏挂载前只解析地址；桌面复用单一探测，五秒包含正文，登录页可达，失败后支持主动重试和网络恢复。沿用已有提示。保留网页与 PDA 行为。
- [x] 验收 npm --prefix frontend run test:unit -- src/config src/components/erp src/main.sentry-resilience.test.tsx 和本地打包模拟断网，首屏不等待接口，单次约五秒可重试。

## 3　表格、工作区与小屏

- [x] 用 frontend/src/components/shared/DataTable.fluid.test.tsx、DataTable.virtual.test.tsx 和布局测试验证未指定宽度的列、手工列宽、隐藏面板、键盘定位及 199/200 行边界。
- [x] useTableColumns.ts 统一缺省权重与最小宽度分配，保留手动调整。DataTable.tsx、VirtualTableBody.tsx 降低中等列表挂载量并暂停隐藏表格观察。窄屏保留业务标识列与主要操作，避免挤占正文或遮挡表头。
- [x] 通过 frontend/src/styles/desktop-page-samples.css 收紧 AppLayout 导航，并优化搜索与查询弹窗的窄屏交互。检查表单聚焦、键盘查询、选择后返回、输入与滚动恢复。沿用菜单并精简重复操作。
- [x] 通过 npm run test:frontend-unit 覆盖共享组件和布局，复测 74 个入口、12 个窄窗口列表、货架 199/200/1000 行，检查异常宽表、虚拟行和缩放。

## 4　打印与资源

- [x] 在 frontend/src/components/desktop/DesktopPrintClientBridge.test.tsx 和打印机页面测试覆盖未绑定、短时读取失败、重新绑定、失效、切回刷新、编辑中的别名。
- [x] DesktopPrintClientBridge.tsx 区分未绑定和临时错误，未绑定停轮询，绑定通知重新激活，已绑定电脑后台继续消费。hooks/usePrinters.ts 与 pages/settings/printers/index.tsx 只在页面可见时更新电脑状态，别名改为按需编辑，同机共用。
- [x] 运行 npm --prefix frontend run test:unit -- src/components/desktop src/pages/settings/printers src/pages/readonly-actions.test.tsx，确认切回更新与后台打印不冲突。

## 5　统一验收

- [x] 核对相关 diff、docs/frontend-pda-conventions.md、docs/print-deploy-ops.md、docs/workspace-filter-return.md 和现有 CI 入口，执行桌面专项、前端单测、应用类型检查、lint 和隔离目录的桌面构建。用本地模拟数据复测本次修改，收尾浏览器和模拟服务。
- [ ] Windows 实机验证安装更新和取消 UAC、多屏缩放、长时运行、双电脑真实打印与中断回执。没有对应设备时单列待验，不据模拟结果声称通过。提交、推送与发布不在本次授权中。

## 本地交接记录

- 2026 年 12 月 12 日，工作目录 `/Users/chengjianghao/flowcube`，分支 `codex/fix-pda-device-warehouse`。开始与结束时 HEAD 均为 `46a04fd807c8ff8ee578c8cbcd265de66995a59a`。工作区已含 PDA 共用设备和区域打印的未提交改动，保留原改动。由主任务整合窗口、界面、打印及回归文件，未提交、未推送、未合入或发布。
- 按上述范围执行。在退出保护中另补快递账号和资金账户表单登记。为现有货架区域与 PDA 作业仓补齐测试数据，未改变财务账款或 PDA 执行规则。打印额外覆盖同机新增设备时正在执行的三张标签、密文不可读后主动恢复和失效后暂停下一张。
- Node 22.23.2 下通过 `npm run test:frontend-unit -- --maxWorkers=5`（471 个文件，4,174 项）、`npm run test:audit-client`（58 项）、`npm run test:print`、`npm run test:print-entry` 和 `npm run test:agents-md-guard`（10 项）。另用 `node --test` 运行 security-print-remediation、style-design-baseline、wave4-desktop-and-batch 和 pda-color-mix-fallback 四个测试文件（39 项通过）。桌面主进程、预加载与两个打印模块的语法检查通过。
- 前端 `tsc --noEmit -p tsconfig.app.json`、`npm run lint`、Vite 桌面模式隔离目录构建与 `git diff --check` 通过。lint 仍有 PackStateViews.tsx、pdaRoutes.tsx 两处原有 Fast Refresh 警告。上述前端与离线专项不能代替发版前后端全量和独立测试库回归。
- Chromium 通过本机回环接口模拟桌面端和合成数据，复测 74 个路由，含 53 个首表及 12 个窄屏抽查。1366 × 768 下超出容器的首表从 23 张降为 6 张，未再出现宽度超过 3,000 px 的首表。新建处置单仅测到缺少来源参数时的拦截。复测图表见本次对话随附的《桌面端优化复测》。已关闭专用浏览器会话及本地服务，未连接生产数据或向实机发送打印。
- 后续[架构升级与统一验收](2026-12-12-architecture-upgrade.md#本地结论)已覆盖本批桌面优化。两处 Fast Refresh 警告通过拆出组件消除，最终严格 lint、双端前端构建和隔离库回归通过。Windows 安装器、系统缩放与实体打印仍按第 5 节待验。
