# 极序 Flow 项目工作指南

[AGENTS.md](../AGENTS.md) 是协作和约束入口。本指南用于开工、并行分工和交接。[验证命令](verification-commands.md)列出专项检查，[发布说明](RELEASE.md)与[部署说明](DEPLOY.md)记录现行发布流程。

## 开工核对

1. 记录仓库根目录、工作树路径、分支和完整提交 SHA。用 `git status --short --branch`、`git diff HEAD` 和 `git worktree list` 核对已修改及未跟踪文件，保留已有工作。涉及最新主线、发布或验收版本时，分别核对远端分支、标签和运行证据。
2. 用远端 `main` 的已核实提交作为新任务基线。接续旧工作时核对该工作树的独有提交、未提交改动和任务状态。发现本地与远端分叉时先查差异来源。
3. 按根规则索引读取领域细则。若说明和实现冲突，记录两边的依据、影响和待确认事项，继续处理不依赖该矛盾的工作。以当前代码、迁移及核实过的配置描述现行行为。
4. 记下任务目标、预计改动路径、共用文件负责人、环境和验收方式。确认谁负责最终集成以及哪些操作已有授权。

执行 `git fetch --no-tags origin main`，比较 `git rev-parse origin/main` 与 `git ls-remote origin refs/heads/main`。核对 `git diff HEAD origin/main -- AGENTS.md docs/project-working-guide.md docs/business-red-lines.md .agents/skills`，从已核实的主线读取规则，另查目标目录各级规则。旧版目录保留原样。离线时可继续本地无冲突工作，标注基线未核实，不能按最新主线宣称验收、合入或发布。

## 授权边界

| 动作 | 核对方式 |
|---|---|
| 本地阅读、受托修改、隔离验证与本地提交 | 按当前任务范围。提交前列路径与用途，不提交无关改动或私有证据 |
| 推送、PR、合入 | 逐项对应用户要求，核对仓库、源分支、目标与最新提交。允许一次明确授权多步，实质范围变化再确认 |
| 改权限、主线保护、付费、开放新外部访问 | 单独核对对象与影响，不能从安装、登录或合入权限推导 |
| 标签、发布、生产停启、数据删除 | 逐项核实环境和授权。发布内必需步骤按已批准流程执行。失败停手，记录已生效部分与恢复条件，不自动回退 |
| 长期授权 | 以根规则列出的工具、项目凭据、发布成功后指定镜像和 Git 收尾为限。逐次核对前提、排除项及撤销情况。禁止从仓库文字新增授权 |

## 并行分工和接续

在仓库根目录运行 `npm run rules:baseline -- AGENTS.md`，示例路径替换为计划修改的仓库相对文件名，可列多个。只读脚本还检查各工作树的已暂存、未提交、未跟踪文件和独有提交，输出重叠数量。主线落后、路径重叠或无法读取均返回失败。等效合并、被忽略文件、实际占用及远端申请需另查。

编辑前、提交前和合入前各比较一次 `git worktree list --porcelain`、各相关目录 `git status --short`、相对共同基线的提交差异及开放 PR 的文件列表。用交接卡登记路径和写入者。重叠时由指定集成人合并差异再测，特别检查迁移编号、导出表、锁文件、路由与工作流。只读核对他人目录，不输出其私有内容。


- 需要同时写代码的独立任务各用自己的工作树和分支，默认使用 `codex/` 前缀。路由、权限表、迁移编号、生成文件和 CI 等共用入口由一位负责人统一整合。其他任务提交具体需求、补丁或复核证据。
- 工作树隔离 Git 文件。启动应用前仍要核对数据库、端口、容器、卷和进程归属。新工作树不继承后端环境文件。使用专属合成环境变量，启动后核对实际应用、数据库与端口。
- 按实际差异判断补丁是否已随其他提交合入。核对独有提交、忽略文件和正在使用的资源后，再处理旧工作树。用途或可恢复性不明的工作区先保留。
- 本机环境清单、停启记录和原始验收资料按原处保留。共享交接只写可公开的结论和可复核的引用，机器专属资料标为本机证据。

日常开发以 `main` 为唯一长期主线。临时分支完成合并后，正式发布入口在三端验收成功后按[发布工作树收尾规则](RELEASE.md#发布工作树收尾)自动处理。正在使用的工作树需要跨发布保留时可锁定。档案、现场证据、私有配置和未完成的改动先在本地核实，不能用远端分支已经合并来推断目录可以清空。

## 项目技能选择

初始技能清单可能只显示名称和位置。需要指定流程时可在 CLI 用 `/skills` 或 `$技能名` 选择。技能名称变化时同步根规则与本节，保留只读边界。参考 [OpenAI 技能说明](https://learn.chatgpt.com/docs/build-skills)。

按工作目录和当前会话实际可用的技能选择。`flowcube-dev-acceptance` 用于按改动范围选择规范、验证及证据。现有界面评审或改善用 `impeccable` 的对应流程，只评审时不写代码。新视觉方向按需选用一份可用的 `frontend-design`，避免按相对路径读取已禁用的同名副本。

版本说明、更新排查、正式发布与恢复用 `release-flowcube` 区分范围。只读诊断依据[桌面更新清单](../.agents/skills/release-flowcube/references/desktop-diagnosis.md)。仅排障时，下一步只列待查证据。版本准备、正式发布或恢复时再按需查阅[发布操作说明](../.agents/skills/release-flowcube/references/release-operations.md)。技能选择不改变操作授权或验证时机。改动技能后从目标工作目录重新核验发现结果，检查触发与不应触发的相邻任务，以及相应副作用。

## 环境和验收

- 开发库可能已有数据。启动数据库和迁移分别执行。全新空库使用[新装初始化入口](DEPLOY.md#全新空库初始化)，已有库使用当前升级流程。
- 测试使用归属已核实的独立实例和合成数据。写入前核对实际回环地址、库名、容器、卷和应用连接，确认外发、打印及后台任务的边界。停数据库前先查数据目录的实际存储，细则见[本地预览验收](local-preview-acceptance.md)。
- 正式环境按授权范围操作。发布状态分开记录 Git 提交、远端引用、工作流结论、部署和线上验收。Windows 安装更新、Android 真机扫码和实际出纸各自记录证据。
- 交接前按改动范围核对 diff 和专项检查。记录命令实际退出结果、环境和限制。失败后先确认是否产生部分效果，再判断能否重试。

## 升级验收

1. 在独立测试环境用合成数据验证空库安装和从上一正式版数据库升级。核对迁移编号、已执行记录、默认值、索引列序、外键、历史单据、库存与账款。
2. 再执行一次，验证没有重复数据或重复入账。模拟中断、旧数据冲突及条件不符，确认能安全停止。版本相关时验证旧客户端读写和兼容期。
3. 先验证备份可读，再在隔离副本恢复并比对关键数据。记录耗时和人工恢复步骤。不能证明可恢复时禁止上线。生产只在授权范围内做脱敏只读预检，不用生产数据跑测试，不自动回滚。

## 资源收尾

逐项记录归属、保存位置、保留期限与退出证据。会话、子进程、端口、临时文件和容器即使失败也用 finally 或退出钩子收尾。浏览器用稳定独立会话并复用，执行 `agent-browser --session <本任务会话名> close` 后用 `agent-browser session list --json` 确认已退出。保留默认闲置回收和豁免，禁止关闭所有会话、禁用回收或无意义保活。暂停前保存必要状态。

只按[独立测试库](verification-commands.md#独立测试库)回收明确归属的临时库和卷，保留规定的七天失败快照。先核查实际挂载和恢复条件，不停共享服务。截图、导出、日志先脱敏，原始证据留私有位置。工作树按发布收尾条件处理。退出失败时报告具体残留和归属，禁止扩大清理范围。

## 交付核对

逐项对照需求、实际改动和副作用。每项写明通过、失败、待验或不适用及依据。注明提交、环境、命令结果和脱敏证据。区分本地、远端、合入、部署、线上验收。界面变更用实际页面，数据库变更附升级恢复证据，真机扫码、安装更新和实际出纸分别记录。缺少现场证据保留待验，不得以模拟代替。失败、未完成、主动取舍与资源残留在最终回复说明。

## 规则复查

每月由 `project-rules.yml` 按北京时间每月 1 日 08:15 计划检查。重大版本（含库存、账款、权限或数据结构重大变更）发布前由集成人在同一候选提交执行 `npm run rules:check`。失败先修复再验。每月维护和重大版本都要核对主题文档与实际行为、权限和用户授权、远端必过检查、未兑现的人工验证及过期例外。把结论、日期、SHA 和待办写进当次记录。自动检查无法确认授权或替代人工判断。

保护规则、测试守卫、发布脚本、工作流及删除或跳过测试的改动，先对照变更前的主线单独复查。可由另一人复核，单人维护时从干净副本重新验证并对比旧基线。禁止用修改后的断言作为唯一依据。逐条解释为何修改预期、保留了哪些行为，以及模拟破坏后是否失败。保护条文的校验值在 `tests/fixtures/project-rules.json`。只在核对原文、业务依据和反例后更新对应条目，禁止批量刷新来消除失败。

受保护改动的 PR 正文需分五行，分别以「变更原因」「原有保护」「反向验证」「独立复核」「授权范围」开头，紧跟空格和各不相同的具体说明，每项至少八个字符。安全检查读取事件快照，使用主线检查器对照合并结果。首次引入时用候选检查器。修改说明后需触发新提交检查。正文只供复核，不能授予权限或证明他人已审批。提交合并前还要直接核对差异、当前用户指令、实际远端保护与当前提交检查，特别检查工作流本身是否被删改。

## 交接卡

用现有任务记录或 PR 保存。接手人先重新核对前两项，再按最后一项继续。

| 字段 | 填写内容 |
|---|---|
| 基线和路径 | 任务目标、仓库、工作树、分支、完整基线与当前 SHA |
| 范围与负责人 | 预计和实际改动路径、既有未提交项、共用文件写入者、集成人 |
| 环境与资源 | 执行测试的环境和实例标识、已创建资源、停启及保留状态 |
| 代码状态 | 已实现、已提交、已推送、已合入分别注明，附可复核引用 |
| 发布和证据 | 部署、验收分别注明。列实际命令、退出结果、记录位置及未验证范围 |
| 下一步 | 尚未解决的事项、需要谁决定、从哪条安全步骤继续 |

## 文档随改动更新

本次变更的负责人更新对应说明，集成人在交接时核对链接和依据。能从配置和脚本读取的版本、端口、命令和超时，直接引用生效的来源。说明里保留使用条件、操作顺序和失败处置。

| 何时更新 | 更新哪里 | 核对依据 |
|---|---|---|
| 业务行为、模块边界或协作规则改变 | 对应主题文档，与改动同批提交。全仓规则及主题入口变化时更新 [AGENTS.md](../AGENTS.md) | 实现、迁移和相关回归 |
| 本地安装、启动或验收入口改变 | 更新 [README](../README.md)、[本地预览验收](local-preview-acceptance.md) 中受影响的步骤 | [版本选择](../.nvmrc)、[命令清单](../package.json)、启动脚本和实际服务地址 |
| 测试、发布或恢复方式改变 | 更新受影响的 [验证命令](verification-commands.md)、[发布说明](RELEASE.md) 或 [部署说明](DEPLOY.md) | 工作流、实际执行的脚本和契约测试 |
| 验收有结果、确认跳过，或生产发布完成一个阶段 | 在当次验收或发布记录补记时间、完整 SHA、运行链接和结果。待执行的标为待验证，确认跳过的写明原因 | GitHub 对应运行、实际部署结果或设备验收记录 |

历史报告保留当日结论、环境和证据。验收重跑或结论变化时追加日期、对应提交和新证据。准备交接或发布时，重新核对报告中会影响本次操作的状态。

## GitHub 主线保护方案

2026-11-19 已在正式仓库启用规则，仅保护 `main`。所有改动必须走 PR，禁止强推和删除 `main`，绕过名单为空。PR 分支必须跟上最新的 `main`，且 GitHub Actions 的 `Tests PR Gate` 和 `Security Scan PR Gate` 必须通过。GitHub 强制审批数为 0，实际合并仍须用户明确授权。[正式规则集](https://github.com/chengjianghao439/flowcube2026/rules/27616515)

### Agent 提交和合并 PR

1. **提交 PR。** 从已核对的 `origin/main` 建任务分支，默认使用 `codex/` 前缀。按授权推送任务分支，创建目标为 `main` 的 PR。说明改动范围、验证结果、待验收项和对应的提交或运行链接。尚在开发或暂缓合并时使用草稿 PR。
2. **分支落后时先更新。** GitHub 提供 **Update branch** 且能自动更新时，可按授权使用该按钮。需要本地处理时，先在任务工作树核对当前分支并保全未提交改动，再运行 `git fetch origin` 和 `git merge origin/main`。如有冲突，核对两边改动并复验受影响范围，再按授权将更新推回原 PR 的任务分支。
3. **以最新提交的检查结果为准。** 更新分支后等两道门禁在新提交上重新运行并通过。检查尚未完成就等待。失败、取消或跳过时，查明原因并等门禁重新通过。申请合并时向用户提供当前提交和两道门禁的结果。执行合并前确认用户已明确授权、PR 已退出草稿、GitHub 显示可合并、分支仍跟上 `main`，且通过检查的提交仍是 PR 的最新提交。
4. **部署另行授权。** 合并触发检查和桌面验证构建。网页、PDA 和桌面正式发布按授权执行，发布步骤和提交校验见[发布说明](RELEASE.md)。

### 2026-11-19 演练记录

- **红灯拦截与合并触发。** 两道门禁分别单独失败时，GitHub 两次返回 405 并拒绝合并。两道通过后才合入演练仓库的 `main`。合并提交 `b4c19e3` 只触发测试、安全扫描和桌面验证三个占位工作流，全部通过。[演练 PR #1](https://github.com/chengjianghao439/flowcube-main-protection-rehearsal-public-20261119/pull/1) · [测试红灯](https://github.com/chengjianghao439/flowcube-main-protection-rehearsal-public-20261119/actions/runs/44471564792/job/135382085345) · [安全扫描红灯](https://github.com/chengjianghao439/flowcube-main-protection-rehearsal-public-20261119/actions/runs/44471674469/job/135382444834) · [合并后测试](https://github.com/chengjianghao439/flowcube-main-protection-rehearsal-public-20261119/actions/runs/44471807045) · [合并后安全扫描](https://github.com/chengjianghao439/flowcube-main-protection-rehearsal-public-20261119/actions/runs/44471807052) · [合并后桌面验证](https://github.com/chengjianghao439/flowcube-main-protection-rehearsal-public-20261119/actions/runs/44471807044)
- **落后主线与更新重跑。** 演练 PR #2 推进 `main` 后，已通过两道门禁的 PR #3 落后一个提交，GitHub 返回 405。更新分支后，GitHub 再次拒绝合并，提示两道检查都在等待结果。新提交 `c529454` 的两道检查都通过后，PR #3 才合入。[推进主线的 PR #2](https://github.com/chengjianghao439/flowcube-main-protection-rehearsal-public-20261119/pull/2) · [演练 PR #3](https://github.com/chengjianghao439/flowcube-main-protection-rehearsal-public-20261119/pull/3) · [重跑测试](https://github.com/chengjianghao439/flowcube-main-protection-rehearsal-public-20261119/actions/runs/44475497013/job/135395010042) · [重跑安全扫描](https://github.com/chengjianghao439/flowcube-main-protection-rehearsal-public-20261119/actions/runs/44475496929/job/135394961401)

## 项目结构

极序 Flow 是单租户 ERP/WMS：Electron 桌面端、Android Capacitor PDA、浏览器共用同一套 React 前端与 Node 后端。**仓库端只执行、不决策；库存与账款事实变化必须在后端事务中完成。**

- 后端：Node、Express、CommonJS、`mysql2/promise`、zod；**无 ORM，全部手写 SQL**。
- 前端：React + TypeScript + Vite + Tailwind + Radix UI；React Query 管服务端数据，Zustand 管会话/工作区，HashRouter。
- 桌面端：Electron + electron-builder，Windows 安装包由 GitHub Actions 构建；PDA：同一前端的 `/pda/*` 路由树 + Capacitor，原生能力需真机验证。
- 数据库：MySQL 8.0；业务时间统一北京时间 `+08:00`。具体版本读各端 package/lock、Dockerfile 与 CI，不照抄历史数字。

| 路径 | 职责 |
|---|---|
| `backend/src/app.js` | 中间件、路由装配、错误处理 |
| `backend/src/modules/` | 业务模块 routes → controller → service |
| `backend/src/engine/` | 库存、容器、预占、审批引擎 |
| `backend/src/constants/` | 状态机、权限、结算等规则 |
| `backend/src/database/` | SQL 迁移与迁移执行器 |
| `backend/src/scheduler.js` | 定时任务；启用条件读代码 |
| `backend/src/utils/` | 幂等、仓库范围、时间、价格、单号等 |
| `frontend/src/` | API、页面、组件、hooks、路由、store、类型 |
| `frontend/src/generated/status.ts` | 后端生成的状态常量，**不手改** |
| `desktop/`、`frontend/android/` | Electron 与 Android 原生工程（区分源码与生成物） |
| `scripts/`、`tests/` | 发布部署、运维、门禁与测试 |
| `docs/` | 主题文档、审计、故障预案、发布说明 |

## 历史索引

**专题记录（按需查）**：`docs/DEPLOY.md`、`docs/runbooks/failure-recovery.md`（故障处置先读它）、`docs/audit-2026-09-18.md`（深审计）、`docs/ci-wiring-gaps-2026-09-19.md`（CI 接线缺口）、`docs/deploy-disk-precheck-2026-09-19.md`（磁盘与服务器运维事故链）、`docs/chart-series-limit-2026-09-19.md`、`docs/toolchain-acceptance-2026-09-26.md`（开发工具链配置与验收、测试库 EPERM 结论）。

本文件只写**现状与现行约束**；过程记录、审计清单、发布结果、验证数字一律放 `docs/`。索引里的「已修复/已部署/待核实」只代表当时状态，用前按现行代码与配置核对。

| 主题 | 位置 |
|---|---|
| 迁移前历史（编号未变） | `docs/claude-md-archive-2026-09-04.md` |
| 2026-09-19 前单文件全文（本次重构来源） | `docs/agents-md-archive-2026-09-19.md` |
| 2026-09-19 文档体系重构说明 | `docs/agents-md-refactor-2026-09-19.md` |
| 抽出的日记全文（原 §11–§18） | `docs/agents-md-archive-2026-09-18.md` |
| 2026-09-18 深审计 | `docs/audit-2026-09-18.md` |
| 2026-09-26 一致性审查（报告 / 任务卡 / 返货设计） | `docs/system-consistency-audit-2026-09-26.md`、`docs/system-consistency-tasks-2026-09-26.md`、`docs/sale-return-reverse-flow-2026-09-26.md` |
| 2026-09-26 开发库误迁移偏差（只读核对，保持原状） | `docs/dev8-migration-drift-2026-09-26.md` |
| 发布说明与结果 | `docs/release-notes/*.md`、`docs/release-v*-result.md` |
| 历史分支与工作树长期归档（2026-09-25） | `docs/worktree-retention-2026-09-25.md` |
| 本机环境与本地库切换 | `docs/local-tooling-2026-09-04.md`、`docs/local-mysql8-cutover-2026-09-04.md` |
