# 打印 / 部署 / 运维

> **现行发布约束（2026-10-30，用户明确要求）**：发布失败即停止并保留本次 SHA、阶段、迁移状态、备份路径和原镜像身份供人工核查；不自动 tag 旧镜像、不重建或恢复旧容器、不改写 PDA 清单。前置检查失败保持原应用；停写请求开始后失败（含信号、备份、半迁移、应用或页面门禁失败）停止 backend/frontend 并保持停写，核查后向前修复。数据库 DDL 和业务数据不自动回滚。迁移前以固定完整 SHA 的候选镜像、Compose 实际迁移账户运行独立只读 helper（覆盖配置锁定 image/read_only，使用 pull_policy: never 并以 !reset 清除继承 build，兼容 Compose 2.27.0 run 无 --pull 参数，以 node 用户和 node entrypoint 执行，不启动应用或迁移器）。读取候选 SQL 和 db_migrations 求待执行集合；没有待执行触发器/函数时，不因 trust=0 拒绝。有相关待执行 SQL（含动态字符串及 ALTER FUNCTION）时，先核实际迁移数据库的 TRIGGER、CREATE ROUTINE 或 ALTER ROUTINE 权限，再核已有 log_bin=0、trust=1 或迁移账户全局 SUPER/ALL 之一；未知或查询失败在应用标签改变、停写和迁移之前拒绝。显式 DEFINER 身份未证明时拒绝；binlog 开启且 trust 关闭时，无法可靠证明函数声明的 CREATE/ALTER FUNCTION 保守拒绝。发布脚本不执行任何 SET GLOBAL，不修改或恢复数据库全局参数和权限；原 schema 权限与迁移器完整检查继续生效。同 SHA 的镜像、实例归属、全新备份 create/verify、迁移及安全/健康门禁保持。下文历史回退记录不构成当前自动恢复授权。

> **来源**：本文件由 `AGENTS.md` 的 §10 迁出（2026-09-19 文档体系重构，原文见 `docs/agents-md-archive-2026-09-19.md`），内容为无损搬运。
> **何时必须读**：改标签与单据打印、发布与部署链路、CI 门禁、备份恢复与服务器运维动作时。
> **约定**：能机器验证的规则一律以 `tests/` 守卫为准；本文件写「为什么」与「边界」，与守卫冲突时先核实代码，再同步两者。

---

## 多模式打印和任务有效期

工作站在领取任务的原连接读取打印模式。驱动位图、原生 ZPL 和 TSPL 都要携带同一次领取的送印确认。Windows 的位图与 RAW 脚本在每一份送入系统前再次确认，其他平台逐份提交前也要确认。已过期、工作站失联或确认失败时停止后续份数，保留已提交份数供人工核对。不得因驱动超时、临时文件清理失败或结果未明而换模式重发。回归在 `tests/security-print-remediation.test.js` 和 `frontend/src/components/desktop/DesktopPrintClientBridge.test.tsx`，模拟提交不能证明现场实际出纸。

## 箱贴的当前状态和历史结果

桌面 RAW 打印完成后只清理本次创建的标签临时目录。遇到临时文件占用等错误，分别等待 50、100 毫秒后再试清理，最多三次。清理失败的目录可能残留，客户端本机仅记录固定告警，不记录路径和内容。投递成功仍按成功上报，驱动报错仍保留原错误。清理失败本身不会再次送印。回归见 `tests/security-print-remediation.test.js`。

补打中心提交时再次核对来源和历史。收货来源标签与箱贴普通补打要求当前仓库权限内存在对应打印记录。无收货来源的容器换仓后仍允许在现仓新打，旧仓任务只用来判断是否有历史，不回传旧任务内容，不改变旧任务。收货标签恢复仅限有效收货来源且所有仓库均无保留记录，隐藏记录不能按已清理处理。已成功的原键重试仍先复核来源并返回原回执，新键重新检查恢复条件，避免重复建单。回归见 `tests/print-queue.smoke.test.js`、`tests/retention-reprint.smoke.test.js`、`tests/helpers/packageLabelLifecycle.js`。

条码中心查询入库、出库的最近任务时，在当前可见的任务里选最新一条，列表、状态筛选和计数一致。恢复收货标签仍核全部历史，不能把其他仓的已有任务视为从未打印。入库条码仅显示当前仓内的有效库位。设备改仓后，原任务结果保留，限仓人员无权查看的设备标识、错误原文、派发信息及关联任务号不再返回。对已领取任务的确认仍按原客户端、原领取凭据和状态核验。

收货时间线和单据活动共用打印事件核对。限仓查询按原收货来源、任务仓和设备当前范围批量校验。整批事件包含无法核对、已清理或其他仓的打印任务时，隐藏该事件，保留原始历史和其他业务事件。

PDA 手动打印以点击时的任务集合为准。只变顺序不重置已处理状态。任务有增减、离页或换人后，迟到的响应不能覆盖新列表，也不能在新会话继续放行旧分片。同一批的后续分片沿用首批打印点。历史任务已清理时，有效的仍可提交，找不到的编号计入 `failedIds`。整批不存在仍返回 404。仅收到部分结果时保留列表等待核对，不得显示整批成功。

装箱、打印记录、手动放行及失败重试都使用 `packages/package-label.js` 的同一规则。只有封好的箱子可以打印当前箱贴。改动已封箱的明细会重开箱子，出库核验随即失效。原箱改动或作废前已贴出的旧标须由现场移除，系统无法回收已送到设备的纸张。

| 原任务 | 箱子重开或作废后 | 现场核对 |
|---|---|---|
| 等待点击或排队且未领取 | 取消为 5，禁止领取、重试或放行 | 重新封箱后用新任务 |
| 已被电脑领取 | 保留原领取及回报资格，结果不明时不自动改派 | 查原打印点，核实旧标是否出纸 |
| 已成功或实际失败 | 保留原结果、时间和故障原因 | 历史成功不抵本次打印 |

迁移 349 增加 `print_jobs.package_label_invalidated_at`。查询把上次打印结果与本箱能否补打分开。新端从旧服务读不到出库箱状态时禁止新补打，确认操作仍可查原记录。旧端即使显示按钮，服务端仍按当前状态拒绝无效请求。标记失效的历史任务不计入当前进度。未标用途且来源为箱的早期记录按箱贴处理，实际放行时补全用途。同箱面单独立核算。

PDA 封箱和单箱补打按账号范围与作业仓的交集选机。不限仓账号在 PDA 选仓后同样执行该限制，不能用无仓的历史打印机。无仓机只对不限仓电脑操作保留旧兼容。放行现有任务与要求另补一份分开授权。补打中心「核对原补打」只读回执，原键查不到也不会再下发。查到原记录只描述原请求，不能推定当前标签仍有效或现场已经出纸。

出库条码列表「立即打印」、PDA 已装箱明细的待打印箱贴都用画面上的打印任务号调用 `/print-jobs/release`。若另一台电脑已处理，原任务不再派发。已失效时也不能转而放行新封箱的任务。即使当前不能再打印，按权限仍可查原回执。

一次封箱只登记一条初始箱贴。多账号同时点击时共用已排队或已领取的任务，确认已完成后明确追加才新建。缺打印机、模板渲染失败都保留记录，不报已入队。终态按原保留期清理，旧键超过回执期不得当作永久证明。验证见[分区打印专项](verification-commands.md#分区打印专项)。

## 运行诊断与后台任务

业务告警同时收到 HTTP 成功状态和钉钉数字回执码 0 后才记作已通知。失败时保留状态和有效错误号，传输异常仅记录是否超时。下次巡检仍可重试，不记录第三方原文或地址。

配置 Loki 时，正常退出在 HTTP、任务和连接池排空之后等待尾批，沿用单路发送。最多等待 2 秒，受原总期限约束并预留 250 毫秒退出。网络失败或超时仍可能丢失集中日志，应同时核对本地日志与业务回执。

小满草稿 PDF 每次导出独享一张页面画布，逐页等待 JPEG 编码后重置。并发单据不共享画布。回归见 `test:label`、`test:prelaunch-runtime` 和 `tests/ops-alert-notifications.test.js`。

采样时先记实例和 `processStartedAt`，执行一轮合成作业，五分钟内再取同实例快照。若进程重启则另起一轮。请求分位值直接比较各自样本，只对累计计数做差，空样本不可当作零耗时。

系统管理员可认证读取 `GET /api/system/runtime-stats`，响应禁止缓存。各项只描述当前 Node 进程。存活和就绪检查仍分别使用 `/api/health` 和 `/api/ready`。无需在客户端展示新提示。

- `requests` 按固定模板保留最近 300 个整秒完成的请求总数和 HTTP 400 以上错误数。范围为仓库任务详情、拣货与复核扫码、按商品及按库位盘点和打印领取。错误率为 0 至 1，比率和 P95 在无样本时为 `null`。每条模板最多取窗口内最新 4096 个耗时样本，`sampleCount` 是实际样本数，`p95Ms` 按升序第 `ceil(0.95 × sampleCount)` 个毫秒值计算。指标不包含单号、请求正文、地址参数或设备标识。
- `pool.waiting` 是当前等待连接数，`maxWaitMs` 为历史最高获取耗时。按同一进程、同一 `processStartedAt` 两次快照对 `timeouts`、`rejected` 等累计量做差。探测本身也计入连接池统计。不要跨重启或跨实例相减。时间戳是 Unix 毫秒。
- `fulfillment` 给出快速队列积压、最老等待、失败及处理时间。补扫看 `fallback.runningMs`、最近一次耗时、最近完成和成功时间。空队列最老等待为 0，尚无耗时样本为 `null`。命令提交、通知和周期补扫的顺序不变。
- `print` 按实际访问区分改派候选、成功改派批数与行数、无匹配、状态变化或锁竞争跳过、单批失败与候选查询失败。第 51 批预读不计入本轮访问。最老等待按现行打印超时口径取未过期 `status=0` 中最早的 `updated_at`，从最后一次进展计时。手动释放、人工重试或成功改派后重新计时。历史认领人不影响统计，改派仍受原认领保护。`pendingState` 为 `ok`、`empty` 或 `unknown`。后两种耗时均为 `null`。只在读取诊断时查询，合并并发，缓存 5 秒，含连接等待最多 500 毫秒，服务端 SELECT 上限 350 毫秒。不会因为读取失败代替业务端重试打印。
- 采样或探测异常不应中断业务。若需停用新增采样，下次启动前配置 `DISABLE_RUNTIME_STATS=1`，Compose 默认透传 0。原连接池、履约内存统计仍可读取。当前保持单进程合并运行。判断依据与本地负载限制见[架构计划](superpowers/plans/2026-12-12-architecture-upgrade.md)。

## Windows 更新后开始菜单重复

Windows 安装版在创建第一个窗口前调用 `app.setAppUserModelId('com.flowcube.erp')`，与安装器的 `build.appId` 一致。普通启动也设置进程标识。只有安装版带 `--updated` 重启时，应用才会在创建主窗口后核对个人与公共入口。检查不会操作其他 Windows 账号、桌面或固定项。

### 为什么同一程序会显示两次

公共快捷方式使用安装器标识。Electron 44.12.2 的[默认应用标识](https://github.com/electron/electron/blob/v44.12.2/shell/common/application_info_win.cc#L50-L64)是应用名加前缀，极序 Flow 对应 `electron.app.极序 Flow`。[通知注册逻辑](https://github.com/electron/electron/blob/v44.12.2/shell/browser/notifications/win/windows_toast_activator.cc#L210-L290)会维护当前用户的开始菜单快捷方式，使用程序名作为说明并保存通知激活标识。v0.20.1 会把这种入口当作另一个应用保留。即使两项的目标和参数一致，Windows 也可能按两个应用标识显示两项。

### 更新时如何处理

只检查两处 `Programs` 下的 `极序 Flow.lnk`、`极序 Flow\极序 Flow.lnk` 和 `极序 Flow\.lnk`。公共入口必须有安装器标识。两个目录各有且仅有一个候选，两者都必须指向当前程序。起始位置只多一个末尾分隔符仍算同一目录。不同目标、启动参数、自定义图标、其他工作目录、快捷键、提权、路径重定向、硬链接、读取异常或已有备份均保留现场。

- 普通个人副本没有通知激活标识，应用标识和说明为空或与公共入口相同。将该副本移入备份，公共入口保持原样。
- 本次经用户授权新增的例外仅适用于两处根目录下的同名入口。个人入口必须同时符合旧标识 `electron.app.极序 Flow`、说明 `极序 Flow`、程序工作目录和有效的通知激活 GUID。应用先在副本上更新标识，再回读并核对包括激活 GUID 在内的属性，备份原件并复核现场未变，最后替换个人文件。保留两个文件用于公共启动和个人通知，验收以“所有应用”只显示一项为准。其余标识或说明不匹配时不处理。

备份目录为 `%APPDATA%\FlowCube\StartMenuBackup`，保留相对路径，文件名追加 `.bak`。如需人工还原，退出程序后核对 `shell:programs` 中的原位置。若已有文件，先核对并另存，禁止覆盖。仅在原位置空闲时复制原件并去掉末尾的 `.bak`。仅名为 `.lnk` 的文件也沿用这个原名。保留备份目录，更新核对会跳过已还原的入口。后续通知注册仍可能由 Electron 维护。

### 验收

运行 `npm run test:audit-client`。在原生 Windows 中分别验证普通副本、带通知激活信息的旧入口和自定义入口。普通副本覆盖三种位置。通知场景用同版 Electron 创建带激活标识的个人快捷方式，先用正式版复现 `Get-StartApps` 两个标识，再用隔离配置构建候选包。通过 `--updated /S --force-run` 静默更新，复核公共文件摘要、个人原件备份、激活标识、程序目标和索引。重复更新并普通启动后仍应只有一个应用标识。另验还原、不同目标和带参数的入口。安装目录逐文件比对、系统索引、交互桌面的实际显示和通知点击分别记录。

## 桌面电脑状态和打印恢复

新版桌面每次领取从请求前计时，按响应的 `expiresAt` 与 `dispatchedAt` 之差限制总时长，按 `clientOfflineReclaimSeconds` 限制离线时间。成功心跳只能在有效期内续离线时间。旧服务未返回这两类信息时分别用原默认值 30 分钟和 120 秒。自定义回收时间要与服务端同步升级，旧客户端没有逐份核验。

查询本机打印机最多等待 60 秒，逐份送印前的页面确认最多等待 5 秒。过期、会话撤销、页面重载或系统休眠后停止后续投递。已经交给系统的单份仍等原回执，不能按超时推断未出纸，也不自动重投。最后一次确认与驱动实际接收之间仍可能断线，需人工核对。回归见 `DesktopPrintClientBridge.test.tsx` 和 `tests/security-print-remediation.test.js`。

Windows RAW 标签提交按份检查写入字节数、[结束打印页](https://learn.microsoft.com/en-us/windows/win32/printdocs/endpageprinter)和[结束作业](https://learn.microsoft.com/en-us/windows/win32/printdocs/enddocprinter)的结果。任一步失败即停止余下份数，回执保留首个错误。多份任务列出此前已提交的份数。请先核对本机打印队列和实物，确认缺少的标签后再人工补打。系统提交成功不能证明已经出纸。回归见 `tests/security-print-remediation.test.js`。

「打印机管理」每 15 秒刷新当前可见列表，切回时立即查询。电脑在线表示收到本机心跳，不能用来确认打印机已连接、有纸或已出纸。停用状态优先，刷新失败时已有列表显示状态未知。电脑名称在设备的更多操作中修改，同一电脑的设备共用名称。

本机没有绑定信息时，停止凭据轮询、心跳和领取。绑定完成、会话切换或网络恢复后重新检查。已绑定且有消费权限的电脑每 20 秒独立发送心跳，切页或长批次不暂停。同一电脑复用原绑定新增设备时只唤醒领取，继续完成在途批次。已明确失效的绑定停止提交后续标签。交给操作系统的任务只重试回执，不因上报失败自动补打。

桌面消费端每次只领一件，处理完该件的回执再领取下一件，每轮最多三件。长作业期间其余标签留在服务端，仍按原仓库、用途、区域和批次分配。连续三件比原先多两次领取请求。有任务的轮次结束后等 4 秒，空轮退避到 8 秒、15 秒。复联时丢弃断网前迟到的领取结果，立即查询可领取任务。已经提交 RAW 的任务收到 409 就停止重试回执，网络错误仅尝试上报原回执，最多三次。未收到确认时先查原工作站和打印队列，核实纸张后再人工决定是否补打。

旧版安装包仍可按原协议批量领取，服务端默认三件、上限十件。单件领取需要安装含此改动的桌面版本。旧版工作站若在长批次中失联，恢复前应核对在途批次和已出纸张，避免新旧标签重复使用。

读取文件或系统密钥临时失败不改写电脑身份，连续三次失败后每分钟重试。已有密文反复无法解密时显示恢复指引。管理员主动绑定并确认恢复后才继续，重置身份仍需服务器明确拒绝原身份。若选择取消、临时文件占用或当前账号或服务器已切换，不因本次恢复自动重置。重新绑定后核对同一电脑的其他设备和未确认出纸的任务。

## 仓库、用途与货架区域分配打印任务

手工添加打印机时，非空仓库须在写入事务中锁定并确认存在。换仓时按编号升序锁定新旧仓，删仓先提交则拒绝新绑定，绑定先提交则删仓仍被已有引用拦截。保留停用仓、空字符串和 `null` 的兼容处理，无仓仅限不限仓账号。无效编号返回 400。换仓仍须核对双方范围、工作站、待打印任务和用途绑定。

在「货架管理 → 区域管理」按仓维护区域。货架选择所属区域，库位按同仓货架编码关联，库存条码按当前库位解析。区域改名同步货架的区域名称，不重编库位、货架或条码。没有货架信息的收货、箱贴、面单等任务按仓库和用途选机。

商品本身无仓库归属。自动选仓时只统计账号可见、打印机启用且电脑凭据有效的商品标签绑定。另一仓只有停用占位时可选唯一可用仓。两仓均有有效设备时，即使只有一台在线，也不自动选仓。

在连接打印机的电脑上打开「设置 → 打印机管理 → 绑定打印机」。同一电脑可绑定多台，同名设备按电脑区分。同一台共享网络打印机只选一台电脑负责出纸，搬机用原记录的「重新绑定到本机」。每个用途独立选择全部或多个区域。全部区域自动覆盖新增区域。按区拆分时先让一台覆盖全部，再添加其他设备并收窄原范围。

迁移 356 为 `printers` 新增 `print_mode`（默认 `driver`），支持按设备独立选择打印模式：
- `driver`（系统驱动通用，默认）：桌面端将 1-bit 标签位图按真实毫米尺寸、0 边距、最近邻无缩放交给 Windows GDI（`print-gdi-bitmap.ps1`）或 CUPS 系统驱动输出，适配斑马、佳博、芯烨、汉印、得力、快麦、TSC 等所有已安装系统驱动的打印机；纯指令 ZPL（如电子面单或手写 ZPL 模板）自动回退 ZPL RAW。
- `zpl_raw`（ZPL 直打）：桌面端将光栅标签切分为 64 行短条带并进行 ZPL-II 标准 ASCII RLE 压缩，指令间和末尾补齐 `\r\n` 换行后经 RAW 发送，兼容真斑马及小缓冲 ZPL 仿真机。
- `tspl_raw`（TSPL 直打）：将同一 1-bit 位图按 TSPL `BITMAP` 极性（`0=黑, 1=白`）编码后经 RAW 发送；遇到纯 ZPL 指令明确报错提示，不静默发送。
「设置 → 打印机管理」支持随时切换打印模式并通过 `POST /api/printers/:id/test-print` 发起测试打印核对出纸；「分拣格管理」支持单格（`POST /api/sorting-bins/:id/print-label`）与批量（`POST /api/sorting-bins/print-labels`）打印 75×50mm Code128 分拣格条码（自动按本仓 `location_label` → `rack_label` → `container_label` → `inventory_label` 选机，供 PDA 分拣/复核扫码）。回归见 `npm run test:print`（`tests/label-multi-mode-print.test.js`、`tests/sorting-bin-print-label.test.js`），实际出纸与扫码清晰度仍需在 Windows 真机现场验收。

升级后仓内分配优先于公司级默认。旧桌面尝试把已分区或已有其他设备负责的用途改为公司级默认时会被拒绝。升级桌面端后在「打印机管理」核对设备、用途和区域。PDA 按库位打印盘盈标签时只取该库位的任务，按商品操作时汇总该商品各库位的任务。

仓内已配置用途必须覆盖全部启用区域。调整用途、移除设备、停用和新增区域时校验覆盖，电脑暂时离线不会使配置失效。仅有进行中期初建账批次的仓库可带缺口保存并收到具体缺口说明。补齐配置前缺少匹配机器的作业仍不跨区派发。新增区域前若所有机器都限定了范围，可先让一台覆盖全部。

服务端只从启用状态为 1、用途匹配、电脑凭据有效的打印机中选机。停用或状态异常的设备不接新任务。先看在线状态，再优先匹配指定区域，按队列负载、健康度、设备 ID 排序。同仓同用途一次提交集中到一台，混合区域需要同一台覆盖所有涉及区域。PDA 每 100 条一片，后续片沿用首片已派发任务的批次和打印机。已分配的设备全部离线时保持排队，沿用原过期时间。扫描器仅在整批均未领取时改派。任何一张已被领取则该批不再自动改派。失联、超时或回执不明时核对现场纸张，再通过打印记录处理。

PDA 释放、收货补打、打印记录补打与失败重试都会核对同一仓库、来源对象和用途的标签。仍在排队或已领取时，补打沿用该任务号，即使有两个账号使用不同请求键也一样。后继任务入队时，同一事务终止它所覆盖的旧待打印和失败记录。后继任务清理后，旧记录仍不能释放或重试。后来另行登记的标签保留。需要再打一份时，从补打入口发起新请求。旧键重放返回原结果。已领取后失败或回执不明的任务不能用普通释放重试，须先核对现场纸张，再对当前失败记录明确重试。

容器换仓后，旧仓的打印任务不能释放或重试，双仓账号也应按现仓补打。收货整单、明细和按码补打按仓选机。本次新建和从待手动打印转入队列的标签写入同一批次。先前已排队或已领取的任务保留原打印机和原批次，其区域不参与新批次选机。普通释放同样只按本次需派发的任务选机，显式续片仍沿用首片。若新批次跨区，必须由一台打印机覆盖所有涉及区域。领取任一张后，剩余标签不能因该电脑离线而自动改派。

盘盈登记时没有可用标签机，登记回执和盘盈明细仍保存未分配的任务号。恢复绑定后，在 PDA 原盘点页面点击打印即可重新选机和渲染。无机记录仍计入 `noPrinterCount`，不计入可立即打印的 `printJobIds`。渲染失败另计，保留失败记录供补打。

如果 ERP 随后补打也因缺机失败，PDA 仍提交登记时的原任务号。系统核对盘点单、未贴标的明细、待激活容器及同源标签历史。只有原登记和后续补打都在同仓、都因缺机失败且从未派发或领取，才按当前批次放行最新一条。回执返回实际入队的任务号。重复点击沿用这条任务，原号和早先的补打在入队时被标记为已替代。若盘点单正被其他人修改，请刷新后核对。已贴标、已领取或结果不明时，先核实现场纸张。取消盘点会同时终止作废盘盈容器尚未领取的排队和待手动打印任务，已领取和已完成的记录保留。

历史任务指向异仓打印机或电脑时，原机即使在线也不能领取。清扫器仅对由用途绑定或负载分配的未过期、整批从未领取的任务尝试改派，目标须符合任务仓库、用途和全部来源区域。指定设备、分配来源不明、已领取过或部分领取的批次留在原处供核查。

离线和错仓改派沿用打印清扫器，默认每分钟触发一次。每个扫描周期先记下当前最大任务 ID，按候选批次最小任务 ID 升序，每次最多复核 50 批。多读的一批只判断是否继续。前面 50 批都没有覆盖其区域的在线设备时，下一次从第 51 批开始。到达末尾后，下个周期再检查队首和新增批次。游标留在进程内，重启从头检查。批次很多或频繁重启时仍可能超过原过期时间。

改派与领取先锁原电脑，再锁任务。改派写入前对选中的绑定、打印机和电脑做锁定读，复查用途、区域和在线状态。遇到配置改动或目标正被写锁占用，暂留原机，下个周期重新选机。改派逐批提交，只更换打印机，成功返回改派的任务行数。一批更新行数不符时整批回滚，其余批次可继续。页查询失败保留断点。清扫日志的 `print_job_reroute_failed` 表明本轮有异常，单批处理异常附失败批数和首条错误。排查时先核实原电脑状态、区域覆盖、领取和过期记录，不能直接重放整页。

迁移 344 保留存量货架与绑定，345 记录补打原因，346 转入仓内用途。迁移 348 订正因停用专机和异仓默认造成的遗漏，优先保留本仓有效专机。旧库存标签机可接续库存条码、库位、货架和取货标签。产品条码、箱贴和面单只恢复同用途的公司默认。停用机保持停用，人工分区保留。已存在的同机同用途公司与仓内重叠记录保留，按仓内配置优先处理。

348 缺少 346 回执时跳过订正。来源机、占位机或绑定的修改时间晚于 346 回执，或没有旧占位依据的缺项不自动扩充。时间只精确到秒，若在 346 执行同秒调整过设备或绑定，或曾手工解绑但仍有同用途的历史占位，请在升级后核对实际用途。

若公司库存机和电脑均无仓，346 可能为它新增公司级用途。只有用途记录与 346 回执同秒、与原公司库存机编号和编码一致、绑定编号晚于原公司库存绑定及本仓库存和停用专机绑定，且均未指定区域时，才允许本仓库存机接续该用途。早于回执的同用途公司专机继续优先。若执行跨秒，或同秒有人工修改，仅凭现有时间字段不能还原来源，须核对实际用途。

无仓库存机仍会派生新用途时，348 将已有明确归属的旧公司专机保留在原公司位置，避免再次运行 346 时出现新的公司默认。仓内只有一台同用途旧停用机、原设备与绑定未改且均无指定区域时，按专机实际归属供本仓有权限的账号使用，不能派给其他仓。

当仓内同用途只有一台旧停用机，且同用途公司默认的电脑和打印机均无仓库归属时，不限仓账号可继续使用原默认。两份绑定和两台打印机均须不晚于 346 回执，绑定均未指定区域。此兼容规则不参与整批改派。限仓账号仍须使用本仓设备。

手动打印散件盒条码时，若无可用设备或标签渲染失败，服务端保留失败记录（`status=3`），接口返回 `queued=false`、`jobId=null`。仅实际入队时返回 `queued=true` 和任务编号。

升级前后核对每台电脑的本机打印机名、仓库和用途。按迁移登记顺序升级，不要对人工调整后的绑定单独重放 346。现场验收需用两台电脑分别验证近端出纸、跨账号提交、分片、拔网线和人工核对。

### 分拣格条码与测试打印的确认和重试

- 格号以最终编号为准。新增单格和批量建档拒绝首尾空白，可打印仓中这类历史格号也不能新印，须先人工核对。不要把格号自动去空白后当作另一格。历史档案、排队任务、自定义模板和已完成回执保持原样。
- 勾选来自当前仓库和筛选结果的前 100 格。关闭、换筛选后重新核对。原列表刷新保留手动取消，不自动选中新增、换号或移回的格。数据尚在刷新、失效或选项过期时禁止用旧选择投递。
- 同一确认中，分仓按原用途选机。没有绑定的仓跳过并计数，已绑定但离线的仓允许排队。可打印部分全部生成后在同一事务写入任务与回执，任一失败整次不入队。每仓各自共用批次号，已领取或结果未知不能自动改派。此规则只用于操作员直接发起的分拣格打印，不改变收货等业务成功后标签失败的处理。
- 批量打印在第一张可印标签上通过事务连接读取默认模板，同批复用该布局。条码、仓库和容量等变量仍逐格填入。没有可用布局时走原内置版式。下一次确认重新读取默认模板，不跨批缓存。回查原结果或全部格位未绑定打印机时不加载版式。
- 单格、批量、指定设备测试与人工重试的有键请求按账号、动作和来源核验。回查重新核对现有权限、设备仓、原仓与当前来源。人工重试原键只回查原任务。回执只带任务标识与结果摘要，入队不代表已出纸。旧版无键调用保留，不保证重复点击去重。
- 新版网页发起格位或测试打印时，先确认回执服务能查询最终请求键。若服务器提供的时刻与本机相差超过 30 秒，首次发出前用服务器时间生成并复查最终键。重试不改原键或延长保留期。原结果未知时保留记录，换服务器、查到异常回应、旧服务不能证明原键未办理或超过期限时不得自动补发。核对队列与纸张后再明确发起下次打印。
- `npm run test:print` 覆盖列表缓存和乱序响应、格号冲突、分仓整批、失败回滚、回执恢复、权限变化、旧端和时钟偏差。跨电脑的实际出纸、离线恢复和 PDA 扫读需另验。

## 历史工作树与发布取证的长期保留

清理已并入主线的工作树前，先确认提交可从 `origin/main` 找回、工作树无未提交改动且没有进程占用。逐项检查被 Git 忽略的验收输出与本机配置；需要留存的内容放入固定的私有归档目录，记录原分支、提交、逐文件 SHA-256 和归档 SHA-256，实际从归档读回逐文件校验后才移除工作树。`node_modules`、构建目录等可重建文件无需长期保留。归档不设置自动到期；恢复时先建立独立工作树，不覆盖当前 `main`。

公开仓库不得存放含本机凭据、生产取证或真实业务数据的归档、Git bundle 与清单。单机归档只防误删，不等于异地备份；在有授权的加密备份目标之前，必须明确记录这个限制。2026-09-25 的逐分支结果、归档位置与恢复方式见 `docs/worktree-retention-2026-09-25.md`。

## 发布 SSH 与救援

- 网页、PDA 和桌面发布分别使用 `flowcube-release-web`、`flowcube-release-pda`、`flowcube-release-desktop`。各环境分别保存 `FLOWCUBE_WG_PRIVATE_KEY` 和 `FLOWCUBE_WG_CLIENT_IP`，允许 `main`，桌面另允许正式 `v*` tag。共用仓库变量为 `FLOWCUBE_WG_ENDPOINT`、`FLOWCUBE_WG_SERVER_PUBLIC_KEY` 和 `FLOWCUBE_WG_SERVER_IP`。Web 只读诊断共用网页 peer 和并发组。
- 生产机通过 `wg-quick@flowcube-wg` 监听 UDP 51820，每个 peer 绑定各自固定的 IPv4 地址，隧道只允许到本机的 TCP 22，禁止转发；同时由 `flowcube-wg-ws.service`（模板见 `deploy/systemd/flowcube-wg-ws.service`，运行 `scripts/wg-ws-relay.js --mode server`）仅在回环 `127.0.0.1:15182` 提供经 Caddy 域名正式证书反代的 `wss://<域名>/_ops/wg-tunnel` 预认证桥接入口，避开海外 GitHub Actions Runner 与境内 ECS 之间的跨境 UDP 51820 握手回包丢弃。升级阶段使用双方既有 WireGuard X25519 密钥对派生 HMAC-SHA256 与一次性 nonce 做零知识预认证（未授权请求直接返回 404），通过后仅向本机 `127.0.0.1:51820` 转发合法 WireGuard 报文；境内管理端仍可直接走原生 UDP 51820。发布仍以原部署主机名/端口核对 SSH 主机公钥，目标地址由 SSH 配置绑定到隧道。
- `FLOWCUBE_WG_ENDPOINT` 支持 `wss://<域名>/_ops/wg-tunnel`（默认生产配置，由 `scripts/setup-release-tunnel.sh` 拉起本地 `flowcube-wg-ws-relay` systemd 单元并将 `flowcube-wg` 指向回环端口、MTU 1280）或直连 `<host>:51820`；拒绝明文 `ws://`。GitHub runner 从 `/etc/wireguard` 下的 root 专用临时文件加载私钥，兼容 Ubuntu 26.04 的 AppArmor 文件访问范围，隧道脚本退出时删除该临时私钥。
- 变更隧道、凭据或入站规则时，从 `main` 手动运行 [Probe release SSH](../.github/workflows/probe-release-ssh.yml)。三端探针使用各自的正式环境，检查 SSH 服务端报告的来源和目标地址，并试读 SFTP 当前目录。公网 22 收紧前先验证三端探针、管理 SSH 新连接和阿里云 VNC 救援，再在收紧后复测，并检查网站健康与就绪接口。
- 显式启用应急本机中转时，默认使用已配置的 `flowcube-prod` SSH 别名。管理 peer 与发布 peer 各用自己的 WireGuard 凭据。若隧道不可用，从阿里云控制台 VNC 救援进入实例检查 `wg-quick@flowcube-wg`、防火墙和维护凭据，或在控制台为已核准的管理来源临时恢复 TCP 22。

## 现行业务与发布约束

Tests 直接运行规则接线测试，Security Scan 在 PR 对照主线核查[受保护变更记录](project-working-guide.md#规则复查)。月度检查只读，不使用部署凭据。两道 PR 必过检查仍以当前提交为准。

- **全部自动打印改为手动点击打印 + 补打中心兜底（2026-12-09）**：迁移 `325_print_jobs_awaiting_print.sql` 将 `print_jobs.idem_scope_live_guard` 扩展覆盖 `status=4`（`AWAITING_PRINT` /「待手动打印」）。所有原自动打印路径（采购收货、退货质检合格待上架、整件拆多小箱、多箱合并整件、盒还原整件、整件拆出散件盒、扫散件盒拆零取货、打包封箱、电子面单异步取号、盘点审批增减、报废/手动出库、库存导入及改单减量拆分）均改为落 `status=4`（桌面客户端 `claimClientJobs` 只领 `status=0`，绝不自动出纸，也不会 TTL 误判超时）。操作员在对应 PDA 界面点「打印」按钮经 `POST /api/print-jobs/release` 幂等释放为 `status=0`（若此前未绑打印机或未渲染 ZPL，则释放时动态选机并渲染最新数量标签；前端 `PdaManualPrintButton` 按每批 100 条分片释放；打包页点「打印箱贴」对已有 `status=4` 记录原地释放而非重复建孤儿任务；`printSummary` 同步统计 `awaitingPrintCount`）；即使忘记点击打印，因 `print_jobs` 已有 `status=4` 记录，ERP「条码打印查询（补打中心）」默认即可查到并筛选「待手动打印」，点「立即打印」即可出纸。作废容器（`voidPendingPrintJobsForContainers`）、作废/重开箱子与取消仓库任务同步终结 `status IN (0, 1, 4)` 的待打印记录，且 `releasePrintJobs` 拒绝释放已作废箱子/容器关联任务；原显式手动打印入口（商品/库位/货架/散件盒页/补打中心/打包页「打印箱贴」）保持点击即打。
- **非散件盒数量变化一律登记新条码（2026-12-09）**：除散件盒（`B` 码 / `container_type=2`，可复用固定条码）外，任何整件/小件条码（`I` 码等 `container_type=1`）只要发生数量变化且仍留有余量（`remaining_qty > 0`），无论是新建还是原箱扣减留余，均必须同事务登记最新数量的待手动打印记录（`print-jobs.label-command.js` 的 `enqueueQtyChangedContainerLabels` 与 `inventory.split.js`），降级不回滚业务事务。回归见 `tests/container-split-recovery.test.js`。

- **发版钉钉误报与迁移触发器前置拦截（2026-12-06，v0.16.0 发版复盘）**：
  - **PR 阶段禁止新增触发器/函数迁移**：生产 MySQL 开启 binlog 且 `log_bin_trust_function_creators=0`，新增含 `CREATE/ALTER TRIGGER` 或 `FUNCTION` 的迁移会在生产 `migration-preflight.js` 阻断并触发部署失败钉钉告警。`backend/scripts/migration-preflight.js` 抽离 `findSensitiveMigrationDdl`，`tests/migration-preflight.test.js`（已接入 `npm run test:audit-tooling` 与 CI）冻结历史已执行迁移白名单（`238/239/240/241/301`），拦截所有新增含触发器/函数的迁移（含可执行注释与动态字符串），要求改由后端同事务实现。
  - **`monitor.sh` 避开活跃部署锁（有界宽限）**：`scripts/monitor.sh` 在探测前对 `DEPLOY_LOCK_FILE`（默认 `/tmp/flowcube-deploy.lock`）做只读非阻塞 `flock -s -n 7` 检测；仅当部署锁正被活跃持有且持续时间处于 `0 <= age <= DEPLOY_LOCK_MAX_AGE_SECONDS`（默认 1800 秒）时跳过本轮巡检并记录日志，避免正常发版切流撞上 5 分钟 cron 刻度误报钉钉。部署失败退出会自动释放锁，`server-update.sh` 获锁后刷新锁文件 mtime；若部署锁超时卡死、已解锁或时间戳异常，监控继续全量执行并正常报警。回归见 `tests/ops-alert-notifications.test.js`。

- **发版可靠性加固（2026-12-04，v0.15.4 27 分钟停服事故后）**：
  - **门禁权限契约前移**：新增 `tests/smoke-pages-permission-contract.test.js`（纳入 `test:audit-tooling` 与 `test.yml`），在 PR 阶段静态核对 `scripts/smoke-pages.node.js` 的 ERP/PDA 路径注册及受限账号 `LIMITED_SMOKE_PERMISSIONS` 与 `frontend/src/router/routeDefinitions.ts` 权限声明，防止因测试脚本权限对照漂移拖到生产迁移后触发停写。
  - **传输低速熔断与并行构镜像**：`scripts/receive-deploy-artifact.py` 的 `curl` 增加 `--speed-limit 262144 --speed-time 15` 低速熔断（连续 15 秒低于 256 KB/s 立即回退 WireGuard SCP，不再死等 150 秒）；`scripts/transfer-release-asset.sh` 对 `>= 50 MiB` 大安装包回退升级为 4 流分片并行 SCP 并继续校验字节数与 SHA-256；`.github/workflows/deploy-browser.yml` 在等待 `Tests` / `Security Scan` 之前并行完成镜像构建与 SBOM 归档，但仍严格在全量检查绿灯后才建立 SSH 并部署生产。
  - 正式发布通过三端和下载验收后，按[发布工作树收尾](RELEASE.md#发布工作树收尾)检查临时工作树及本地和远端分支。分支处理和生产镜像处理分别记录，异常不重发。
  - **发布成功后自动清理镜像**。三端正式发布和验收全部成功后，按 [镜像与磁盘收尾规则](DEPLOY.md#发布成功后的镜像与磁盘收尾) 保留当前及上一正式版和其他必要镜像。只读诊断和验收命令不清理。专项见 `npm run test:release-images`。
  - **断点续跑与只读盘点**：`scripts/release-prod.sh` 支持 `--resume --browser-run-id=<id> --pda-run-id=<id>` 复用已触发运行继续等待/推 tag/验收，`scripts/complete-release.js` 在远端同名 tag 已指向同一提交时幂等跳过重推；新增只读脚本 `scripts/prod-disk-audit.sh` 单连接盘点容器、磁盘、IO 与无引用镜像。
  - **Caddy 503 维护页兜底与客户端自动重连**：`docker/Caddyfile` 模板新增 `handle_errors` 拦截上游 `502`/`503`——对 `/api/*` 返回 HTTP `503` + JSON `SERVICE_MAINTENANCE`，对网页请求返回 HTTP `503` 中文维护页（不返回 200 且不复用正常标题，兼容 `monitor.sh` 与 `server-update.sh` 探针）；前端与桌面端在 `frontend/src/api/client.ts`、`frontend/src/lib/maintenance.ts` 与 `frontend/src/components/ServiceMaintenanceBanner.tsx` 识别 `503 SERVICE_MAINTENANCE` 后抑制刷屏错误 toast，展示维护提示横幅并定时探测 `/api/ready` 自动刷新恢复。
  - **桌面更新 Ed25519 在线验签纳入发版核验**：`scripts/verify-live-release.cjs` 在检测到本地或环境变量 Ed25519 公钥时自动核验线上 `latest.json` 与 `/api/app-update/latest` 签名。
  - **后端镜像无损瘦身**：`Dockerfile.backend` 在两处 `npm ci` 同层清理 `/root/.npm` 缓存、`*.map` / `*.d.ts` 与 `exceljs/dist`、`pdfjs-dist/web`、`pdf-parse/dist/pdf-parse/web` 纯浏览器打包产物，并在构建期通过 `backend/scripts/check-runtime-deps.cjs` 验证所有核心运行依赖（含 `exceljs` 真实读写与 `pdf-parse` 加载）。

- **免费桌面更新清单 Ed25519 离线签名、CI 提速与 3.5 GiB 低 IO 运维加固（2026-12-03）**：
  - 桌面端更新链路新增零成本 Ed25519 离线清单签名能力（`desktop/lib/manifestSignature.js`、`desktop/lib/updateCheck.js`、`backend/src/modules/app-update/app-update.service.js`、`scripts/release-desktop.js`、`scripts/publish-desktop-workflow.sh`、`scripts/keygen-desktop-manifest.js`）。清单规范化载荷绑定 `version / sha256 / filename`；`publish-desktop-workflow.sh` 在 GitHub Actions 发布 runner 内存完成加签并仅通过 `--signature=<base64> --signature-alg=ed25519` 传给 `release-desktop.js`（私钥绝不经 SSH 传入生产机），且启用公钥验签后若缺少私钥或密钥对不匹配会在接触服务器前直接熔断，防止发出未签名清单锁死自动更新。运行 `node scripts/keygen-desktop-manifest.js` 可在本机 `~/.config/flowcube/` 免费生成 `0600` 私钥与公钥，配置 GitHub Environment Secret `RELEASE_MANIFEST_ED25519_PRIVATE_KEY`（环境 `flowcube-release-desktop`）与 Variable `FLOWCUBE_UPDATE_MANIFEST_PUBLIC_KEY` 即可一键开启强制验签。
  - 桌面端正式安装包（`app.isPackaged=true`）强制 `printClientIdentity` 仅通过 `https:` 存取工作站凭据；`flowcube:show-message-box` 收口 `type` 白名单、按钮数量（≤6）与下标钳制。
  - CI 工作流统一 `actions/setup-node` commit SHA、全量补齐 `cache: npm` 与 `test.yml` 作业 `timeout-minutes`；`build-desktop.yml` 移除 9 个历史 `DEBUG —` 步骤并通过 `FLOWCUBE_SKIP_RENDERER_BUILD=1` 消除渲染层双构建。
  - `scripts/lib/ops-common.sh` 提供 `run_low_io`（Linux 下 `ionice -c3 nice -n19`）并接入 `backup-db.sh` / `restore-check.sh` 压缩与解压流；`restore-check.sh` 在未显式传入 `RESTORE_IMAGE` 时优先复用本机运行中 `SOURCE_MYSQL_CONTAINER`（默认 `flowcube-mysql`）的精确本地镜像 ID（避免生产机离线/无法访问 Docker Hub 时因拉取未预置的新 digest 导致每周一演练失败，2026-12-07 事故修复），无运行源容器时依次回退本地固定 digest / 本地 `mysql:8.0` / 固定 digest，并把 `docker run` 失败 stderr 净化后透出到错误日志与钉钉告警；同时显式限制 `--innodb-buffer-pool-size=128M`，并用 `-e MYSQL_PWD=...` 替代命令行明文密码；`docker/Caddyfile` 升级 `encode zstd gzip`（SSE 路径仍独立绕过）；`.gitignore` 显式忽略 `output/`。回归守卫位于 `tests/wave1-hardening-guards.test.js` 与 `tests/ops-monitor-restore.test.js`。

- **Nginx 反代长连接与压缩、MySQL 缓冲池与打印空转止血（2026-11-30）**：`docker/nginx.conf` 启用 `upstream backend_api`（`keepalive 32`）并在 `location /api/` 使用 HTTP/1.1 与 `proxy_set_header Connection ""`，同时在 `server` 块开启 `gzip`；为 `/api/assistant/chat-stream` 配置独立 SSE `location`（关闭 `proxy_buffering`/`proxy_cache`/`gzip`，`proxy_read_timeout 180s`），`docker/Caddyfile` 域名与 IP 站点均对 SSE 绕过压缩并设 `flush_interval -1`。`docker/mysql/my.cnf` 基于 3.5 GiB 生产内存设置 `innodb_buffer_pool_size = 768M` 与 `innodb_redo_log_capacity = 256M`（保持 `innodb_flush_log_at_trx_commit=1` 不变）。桌面打印客户端心跳（20s）与自适应领单（4s→8s→15s）解耦，后端 `claimClientJobs` 无待打任务时无锁快返 `[]`；过期打印任务与 refresh 会话清理改为 `LIMIT 500` 有界分批删除，迁移 `309_add_perf_indexes.sql` 幂等补齐 `print_jobs(status, updated_at)` 与 `operation_logs(path(100), status_code)` 索引。

- **打印模板编辑器**在小窗口优先显示单据纸面，可用「字段列表」「属性面板」分别展开工具。小字和分隔线旁的留白可用于点选。点选、展开面板、切换预览和缩放画布都保留模板的毫米坐标。坐标、尺寸、字号、列宽、最小行高和页边距的连续录入按一次字段编辑记录撤销，按 Enter 或离开字段结束。纸张尺寸与页边距在完成输入后应用，其余数值按合法范围即时更新，删除、拖动等动作单独保留历史。A4 编辑器屏幕预览的商品编码优先在常规断点换行，连续长码可在列内折行并悬停核对全文。切换实际纸张时，单据和标签的画布元素随纸张缩放，单据同时调整表格列宽和行高。实体出纸需现场验收。

- **条码打印查询（2026-11-13）**：表格分别显示条码业务状态和最近打印任务状态。独立打印记录弹窗展示打开时的任务，轮询可更新同一任务回报。出现另一个最新任务时，先关闭再从该行重新打开。关闭回到原行入口，原行消失时回到查询按钮。这里能核对的是任务和客户端回报，实际出纸需要到现场核对。

- **0.13.5迁移后的写入回退（2026-10-14）**：288的当前商品数量政策、289的收货来源量、290–291的同源普通退货净额证明、292的按分资金执行证明均由新后端维护。0.13.4不认识这些证明及其消费者；字段可空、SQL可启动或240记账契约存在均不能证明其继续写入安全。新镜像声明 `io.flowcube.quantity-return-cash-contract=1`，部署在停写前核目标标签；进入迁移窗口后，旧实际镜像须同时具备此标签与原240契约才允许应用自动回退。缺标签、核验失败或迁移未完成时失败保持后端停止，不自动复活0.13.4；重试仍按实际旧镜像核验，不能凭已执行迁移放行。恢复必须核查迁移/新事实，再从同SHA完整CI产物向前发布兼容后端；数据库不降级，也不用旧备份覆盖新数据。`tests/audit-deployment.test.js`执行实际部署shell的隔离CLI回归，并反证删除目标门或旧镜像门会错误执行迁移/恢复旧写入；不连接业务库，不包含两项受阻业务探针。

- **B5 运单与打印说明（2026-10-03，本地实现）**：无平台编码的手工待取号/失败沿用录号；有旧平台编码只说明已配置、需核取号进度，失败后沿用原重试或录入已有单号，不由 DTO 推断平台已开通或必定成功。直连未提交平台时沿用补寄件资料与重试；已发送平台或结果待核实说明查询原单，取号中等待，不新增取号身份或自动重试。已取号不代表面单已出纸，`official_platform` 继续提示快递官方打印。运单作废确认/成功只称“本地记录”，不表示官方取消；后端直连提交及状态拒绝规则保留。打印查询保持条码业务状态与最近任务分开；排队/打印中是回执待确认，成功是客户端成功回报且需现场核纸，失败/超时先核工作站、打印机和纸张再按原补打处理。运单 DTO 没有打印任务 ID，条码查询关键字只支持记录编码/标题，故运单入口只查看物流类别记录，不宣称定位本运单原任务。最小组件回归：物流 `detail.continuity.test.tsx`、`DirectShipmentDialog.test.tsx` 与打印查询 `index.continuity.test.tsx` / `index.test.tsx` / `index.handoff.test.tsx`；不替代官方平台或物理打印证据，整批 lint/类型/构建与 GUI 由本批最终验收统一执行。

- 标签队列只接受 ZPL；单据走浏览器打印/导出。入队复用 `enqueue*LabelJob` / reprint 入口、job_unique_key 与活跃期唯一约束。
- 历史口径（2026-09-14，早于 PDA 装箱和收货补打）。现行箱贴规则见[箱贴的当前状态和历史结果](#箱贴的当前状态和历史结果)。当时执行的约定为 订单类页面只用于看进度，**销售订单不显示条码打印**（出货侧不打条码），**收货订单只保留任务进度、不展示打印记录**。记录页只列**唯一码**：入库/出库分别要求容器/箱贴最近一条 `print_jobs` 存在，且入库额外排除 `source_ref_type='plastic_box_create'`（可复用空盒即使打过标签也不进，直接调接口返回 `PRINT_BARCODE_NOT_UNIQUE`，请在塑料盒页新增的「打印条码」`POST /api/plastic-boxes/:id/print-label` 重复打印——那是重复打印不是补打）；物流取自 `print_jobs`；货架/库位标签本就不在取数范围，各页有自己的打印入口。**注意两个 `B` 码不同**：拆分散货（`container_split` / `sale_order_adjustment_return`）每次新建、指向唯一一批货，照常记录；只有空盒是复用码。无可用打印机时也要留记录（用户选方案 A）：容器标签/箱贴/面单落一条 `printer_id=NULL`、状态失败、`no printer available` 的记录，迁移 `242_print_jobs_allow_no_printer.sql` 允许 printer_id 为空；对象因此可见可补打，物理打印不受影响（claim 按 printer_id 过滤，NULL 行不会被领取）；返回值带 `unprintable`，收货/拆分的 `noPrinterCount` 与提示文案据此区分「已排到打印机」与「只留了记录」，回执统一引导到「打印记录」页补打。另修：出库计数查询把最新任务子查询别名写成 `j` 而状态条件按 `pj` 拼，一带状态筛选就报 `Unknown column 'pj.status'`，已统一为 `pj`。回归见 `tests/print-queue.smoke.test.js`；**入口归属**由 `npm run test:print-entry` 机械守住（逐个找出 URL 含 `/print-label` 或 `/reprint` 的前端端点，再定位调用页）：补打端点 `/print-jobs/barcodes/reprint` 的调用页必须且只能是打印记录页；其余 5 个入口（商品/库位/货架/塑料盒/打包页箱贴）必须在白名单里逐条写明理由且不被命中即失败；销售侧页面（`pages/sale/**` 与 `Sale*` 组件）不得引用任何打印端点；记录页的塑料盒排除必须同时出现在列表与计数两处查询。细节与未做项见 `docs/barcode-reprint-scope-2026-09-14.md`。
- **打印记录区分缺设备与超时（ACCEPT-008）**：原始 `FAILED + printer_id IS NULL + error_message='no printer available'` 派生为 `unassigned` /「未配置打印机」，提示「绑定打印机后到打印记录补打」；入库、出库、物流的标签、状态筛选、列表总数及页面上下文计数共用此口径。仍绑定打印机的 TTL 失败和客户端失联属于「超时待确认」，入库排队/打印超出配置阈值也保留超时；普通渲染失败即使没有打印机也仍为「打印失败」。取消收货优先显示已取消。不改原始任务状态、回执或自动补打行为。`test:print`、`smoke:print-queue` 的三类真实 HTTP/隔离库矩阵与条码查询页面用例覆盖；物理走纸仍需设备验收。
- **收货详情打印摘要**按每个容器的最近一次任务分别计未配置打印机、排队、打印中、超时、打印失败及成功回执，超时任务只计入超时。PDA 收货回执分别显示没有可用打印机和打印准备失败，两种降级均继续登记收货并到打印记录核对补打。旧收货回执只有未打印合计时沿用合计提示。回执成功只说明打印客户端报告完成，现场仍需核纸。
- **作废容器不得补打，撤回须终结「未领取」任务（2026-09-27）**：撤回收货把容器置 `VOID(3)` 并归零剩余量，但收货单只回到**「待收货(1)」而不是「已取消」**，容器既有的 `print_jobs` 也不删除——所以只按打印状态派生会把它显示成「已打印」并允许补打，打出 qty=0 的无效标签；该单重新收货还会生成新条码，两码并存互相混淆。修法分**入口侧**与**在途侧**，只堵一条都不算修好：① **入口侧**——入库补打接口在容器行锁内（`SELECT … WHERE id=? AND deleted_at IS NULL FOR UPDATE`）校验容器状态，`VOID` 抛 `PRINT_BARCODE_CONTAINER_VOID`，且**不能只靠前端禁用**（`canReprint` 只是提前告知，接口可被直接调用）；② **在途侧**——容器作废后其**尚未被领取**（PENDING）的打印任务必须一并终结，因为领取端 `claimClientJobs` 只查任务与打印机、**不校验业务对象**，已入队的任务否则会被照常领取并出纸。终结复用 `FAILED` + `container voided`（**不新增终态**：`print_jobs.status` 仍只有 PENDING/PRINTING/DONE/FAILED，全仓也没有「取消打印任务」路径），且**只动 PENDING**——PRINTING 可能已经把标签打出来了，放回可领取只会重复出纸，与 `reclaimJobsFromOfflineClients` 的取舍一致。**显示/筛选/计数必须同口径**：显示按容器状态派生 `voided`，则 `inboundStatusClause` 除新增 `voided` 分支外、**其余每个分支都要排除 VOID**（否则「筛已打印」会把显示为「已作废」的行一起收进来），`normalizeBarcodeRecordStatus` 白名单与前端状态选项同步加 `voided`，计数查询与主查询共用同一子句故自动一致。**业务边界：只收紧 VOID**；`EMPTY`（正常扣空）/待上架/待质检/拒收的容器仍有实物，补打是正当需求。
- **取货标签（`I` 码，`source_ref_type='plastic_box_pick'`）另有一层收紧（2026-09-29 批 B4，B4 补充项已订正）**：取货标签的语义是「属于**某个确定任务**的取货身份」，归属判定分两条路，都必须落在**确定的盒取货记录**上：
  - ① **容器当前锁定于某任务**：只在**那个任务**下找 `source_container_id` 非空的拣货行——进行中任务的正常补打；找不到拒绝 `PICK_LABEL_SOURCE_MISSING`。
  - ② **容器未锁定**：必须**同时**满足「容器**已被扣空**（`EMPTY(2)` **且余量 0**）」+「该容器**唯一一条**盒取货拣货行、其任务为**已出库终态(7)**、且未请求取消」才放行。这正是取货标签的设计场景——变量取自**真实 PICK 行**而非容器余量，本就为了货已出库、容器被扣空转 `EMPTY` 并解锁之后仍能打出**原取货量**（详见 `enqueuePickLabelJob` 注释）。**取消 / 进行中 / 容器未扣空 / 多条候选 / 任务缺失**一律拒绝 `PICK_LABEL_NOT_IN_TASK`：归属不确定时宁可不打，**绝不从同一容器的其它后续任务猜**（容器未扣空时根本不进这条分支，不拿它去覆盖别的状态）。
  **这不改变上一条 VOID 边界**——上一条说的是通用库存标。实测（批 B4 + B4 补充项）：取消归还后原任务**不能再**补打该码；已出库 `EMPTY` 后**可以**按真实 PICK 补打原取货量；取消归还后被下一任务当**普通整件**复用的码（`source_container_id` 为空）**不得**认回旧标签。回归 `npm run smoke:pick-label-reprint-lifecycle`（3 项，全真实链：`finish` 入队 → **真实 `claim-client` + `complete-client`** 收口箱贴 → `pack-done` → 任务出库 7）。
  锁序（收货来源已于2026-10-10续修改为任务→容器，详见文末）：非收货来源补打取 `inventory_containers` 单行锁（当前任务锁 `locked_by_task_id` 与容器状态在**同一条 `FOR UPDATE`** 里读出，判据只此一个来源），`voidReceipt` 走「`inbound_tasks` → 库存维度 → 容器」，收货补打与撤收同向先取单头、再取容器，**刻意不加维度锁**（单资源锁比多资源锁安全）。**显示层必须把「业务状态」与「最近任务结果」当成两个维度**（2026-09-27 GUI 验收发现：作废曾把任务结果整个覆盖掉，VOID 行只剩「条码已作废」，看不出这张标签当初打没打出来）：入库条码行同时给出 `barcodeStatusKey`（行级业务状态：作废/取消/正常）与 `latestJob.statusKey`（**最近一次打印任务自身的结果**），前端「条码状态」列只画前者、「打印机 / 最近任务」列只画后者。作废终结的任务结果是 `voided_job` → 「未出纸（容器已作废）」，**不得复用「打印失败，可尝试补打」**（补打入口对作废容器是拒绝的）；其余任务结果（已打印/打印失败/超时/未配置打印机）语义保持不变。
回归 `npm run test:print-barcode-void`（纯离线：派生/归一化/逐分支筛选/两个维度互不覆盖）与 `npm run smoke:print-barcode-void`（独立库：拒绝且不新增任务、终结 PENDING、两种并发顺序、产品补打确实持锁、作废行两状态并存）；前端另有组件与格式化用例。八项反向破坏均精准红。
- 打印成功/失败回执均须携带本次 `ackToken`，以 PRINTING + 令牌 CAS 更新；缺令牌返回 400、旧令牌返回 409。旧客户端不能再无令牌上报失败，应同步更新桌面消费者；状态不明保留超时人工确认，不自动重打。领取查询与 CAS 都排除过期任务。
- 面单要求 `waybill` 绑定，其他标签也按各自用途选机。没有仓级用途规则时才考虑符合仓库范围的历史公司级绑定。有仓级规则但区域未覆盖时，不能改投公司级设备。未绑定用途的打印机不接单。
- 打印任务详情、重试和全部成功或失败回执路由只接受安全范围内的正整数任务编号，无效编号返回 400 `INVALID_ID`。合法编号仍校验账号权限、仓库范围和相应工作站凭证。
- 重复入队命中活跃任务时，接口返回原队列内容快照，不返回新模板重绘结果。入队 copies 必须为 1–100 的数字整数，缺省为 1；桌面将多份内容组装为一次 RAW 提交。单份保留原始模板，模板含 ^PQ 时拒绝再叠加任务多份，避免数量相乘；提交后核销失败只重试回执。
- ZPL 业务字段统一清洗 ^/~ 和控制字符，可信模板正文保留；变量仅单次回调替换，不递归展开。条码保留合法首尾空格。画布标签及内置兜底统一由后端随包中文字体生成黑白点阵，PNG 预览与 ZPL ^GFA 使用相同像素；模板 layout.dpi 支持 203/300，旧模板默认 203，^PW/^LL 按该 DPI 输出。条码使用整数点模块宽及静区，HRI 计入元素高度，非法/太小/越界须报错。手写 ZPL 与历史任务快照保留原处理规则。实现与验收范围见 `docs/label-raster-2026-09-11.md`；库存退货标签入队回归从实际 ^GFA 点阵独立解码条码，不能再检查 ZPL 明文包含条码；真实走纸仍需设备验收。
- `smoke:print-queue` 必须在第 3 节独立测试库运行，覆盖回执、过期、并发、路由、份数及事务回滚；模拟 RAW 不等于真机验收。2026-09-09 七项修复及修复前证据见 `docs/label-print-audit-2026-09-09.md`。
- 桌面客户端拉取打印任务，按打印机绑定、client_id 和心跳派发，与登录账号无关；保留 claim 行锁/CAS、ack_token、超时回收。
- 桌面打印客户端的成功心跳与空领取是周期性技术请求，不写入新的操作日志；失败请求、实际领取、打印完成与失败回执仍记录。操作日志页面和导出隐藏历史成功心跳及领取请求，原有数据库记录保留供排障；判断实际打印次数以打印任务与回执为准。
- HTML 单据模板 image 与 ZPL 标签分开；编辑器预览与打印渲染、旧 layout_json 默认值保持一致。
- 空库经001—296后，219曾把默认产品条码标签的 `elements` 写为JSON字符串，令模板列表校验整页失败。297仅恢复与内置079种子“规格→型号”后完整内容精确匹配的系统标签数组，保留ID、当前默认选择及自定义/未知/截断布局；不放宽列表与保存校验。`qa-new-database.smoke.test.js` 真实执行新库CLI、读取列表及销售默认模板，并通过默认产品标签生成光栅ZPL；管理员页面预览和实际走纸需分别验收。新装配置及迁移权限见 `docs/DEPLOY.md` 的“全新空库初始化”。
- 条码标签 type 5–10 支持按需拖入商品身份、仓库、库位、批次/日期及对应货架/箱子信息，原默认布局不变。真实预览与打印共享取值；缺字段留空，容器取数复用调用事务，保存不固化样例业务值。字段清单与取值口径见 `docs/label-optional-fields-2026-09-09.md`。
- 打印模板新建/编辑默认用对应类型最新可查看业务记录辅助排版与预览；取数同时要求模板查看与原业务查看权限，沿用仓库范围。无记录或无来源查看权限时保留布局并使用排版示例，网络错误明确提示并可重试；标签和已授权的商品明细缺字段时保持空白。单据编辑画布用极序标识和虚构的企业、仓库、往来及收货资料，不把公司的 Logo 或联系方式用作排版样本。新建页面直接带有该类型的出厂布局，取数完成或重试不会重建画布。保存仅包含字段与几何，不包含样例业务值。空数据回归使用本测试新建仓库范围，不假设共享测试库全局为空；全局打印类型绑定夹具须保存并完整恢复原记录，不重复插入已有唯一键。取数只读、不入队，类型/登录会话隔离，隐藏页不新取数。接口、类型映射与验证见 `docs/print-template-real-preview-2026-09-09.md`。
- `main` 是发布来源，更新主线只触发检查与桌面验证构建。网页和 PDA 由正式发布入口显式触发。浏览器和桌面发布前必须等待**实际待发布 SHA** 的 Tests 与 Security Scan 成功，旧 SHA、失败、取消或超时不放行。桌面手动 checkout_ref 用实际 git HEAD，版本输入须匹配其 package。联合发布的 PDA 等本次编号对应的同 SHA 网页部署成功。
- **部署临界区共用 `flowcube-server-deploy` 且不取消执行中的任务**：浏览器部署、桌面正式发布与 PDA 的 publish job 串行；桌面 push main 仅验证构建，PDA 等待浏览器的 job 不占部署组。服务器 `flock -w 1800` 是兜底。浏览器部署步骤 150 分钟 / job 210 分钟，预算覆盖上传 2700 秒、合并 610 秒、等锁 1800 秒、部署 2400 秒及回退宽限 600 秒，另容纳 HTTPS/中转尝试 545 秒和预检等开销；不能只增加内层而让外层先强杀。
- 跨境直连不可用时，已授权操作端可中转**本次 run/attempt 的同一 GitHub artifact**：可先创建同路径 `.relay.pending` 申请最多 300 秒等待，再验证 GitHub artifact ZIP 的 `digest`、唯一归档条目和大小，再通过复用 SSH 上传到 `/tmp/flowcube-images-<run>-<attempt>.tar.gz.relay.partial`，上传完成后原子改名为 `.relay`。接收器在直连前及下载失败后检查该文件，必须匹配 runner 计算的归档字节数与 SHA256 才采用；符号链接、大小/摘要不符均拒绝。不得本地重建镜像或绕过后续 OCI revision、迁移、页面和回退门禁。CI 收尾清理本轮中转文件。
- 只读服务器诊断在连接前验证进程数（十进制 1 至 200）和绝对路径，再将经过验证的参数逐项传给固定的采集脚本。路径用空格分隔，可用 ASCII 字母、数字和 `._/@+-`，禁止连续两点。诊断与桌面附件恢复的 checkout 均关闭凭据持久化。
- 后端镜像的启动脚本由 root 持有，模式为 0755。入口调整挂载目录权属后再将业务进程降权到 node。
- GitHub 草稿 Release 可能无法按 tag 查询；附件核对与重试清理须使用已取得的 Release ID，发现已有草稿则复用，不能重复创建。若桌面安装包已上线且附件已上传，仅草稿转正失败，从 `main` 运行 `recover-release-asset.yml`，恢复作业使用桌面发布环境 `flowcube-release-desktop`。作业通过环境保护之后取得附件写权限。传原 tag、tag 构建 run ID 和已核验的正式 HTTPS 站点（不依赖历史 `ERP_ORIGIN` Secret）：只下载原 CI artifact，校验原构建 SHA、同提交测试/浏览器/PDA、线上包摘要及 GitHub 附件摘要后转正，不重新构建或改写线上包。原失败运行保留，补发布运行独立记录。
- PDA 与桌面包统一调用 `scripts/transfer-release-asset.sh`：PDA 传递本轮 APK artifact ID，桌面 EXE artifact 必须在正式发布前上传；接收器只接受指定的唯一 APK/EXE 文件名，并核对 runner 字节数与摘要，SCP 回退同样复算摘要。中转路径分别为 `/tmp/flowcube-pda-<run>-<attempt>.apk.relay`、`~/.flowcube-release-relay/desktop-<run>-<attempt>-<原始EXE文件名>.relay`；可提前以 `.relay.partial` 写入再原子改名，桌面中转与发布使用同一 SSH 账号，家目录内的中转目录权限为 0700。接收器边复制边按 runner 的字节数和 SHA256 校验，在本次随机私有发布目录中原子落盘。中转端清理本次 run/attempt 的标记和残件，发布端的 EXIT trap 清理随机目录。
- 账款与对账验收使用拆分后的 `/payments/{payable,receivable}` 和 `/reports/reconciliation/{payable,receivable}`；旧入口会重定向，不可断言停留在旧地址。真实浏览器夹具须读取项目 HashRouter 别名规则，不能用不跳转的模拟页面掩盖失配。
- 镜像 HTTPS 接收器须兼容生产 Python 3.6：文本输入使用 `universal_newlines=True`，临时文件清理捕获 `FileNotFoundError`；禁止依赖 `text=True` / `unlink(missing_ok=True)`。完整成功路径兼容回归见 `tests/deploy-artifact.test.js`。
- **跨境上传按实际方向核对**：runner → 服务器上传和服务器 → 外网下载不能互相推算。历史记录的入站聚合约 97 KB/s 只说明当时链路慢，不证明当前网络完全不可达，也不保证增加并行度一定加速。镜像优先由服务器通过 HTTPS 下载本次 CI 的临时 artifact，150 秒下载预算、1100 秒远程执行预算（含最多 900 秒中转等待）；签名 URL 仅走 stdin，GitHub token 留在 runner。ZIP 只允许唯一预期归档，核对大小和 SHA256 后原子落盘；无 Python/curl、网络错误、摘要不符均明确降级。失败时保留 8 片并行 SCP 上传；单片和整批同为 2700 秒，避免 900 秒的单片先结束。按序合并后核对字节数，随后仍由 `server-update.sh` 核对 SHA-256 与 OCI revision。SSH 控制指令复用连接，八个 SCP 数据流各用独立控制连接以保留并行 TCP。`always()` 清理步骤只清本次 run/attempt 的归档、bootstrap、接收脚本、下载临时目录和分片目录，并删除本次 Actions 临时镜像 artifact（保底保留期 1 天）；SSH 续行中不得插入注释截断远程命令。
- **用户已取消固定 15 分钟目标，可靠性与可恢复性优先**：统一入口 `npm run release:prod` 等同 SHA 的 Tests、Security、Browser、PDA、桌面 main 验证构建完成后才推桌面 tag，再等待对应 tag 的桌面发布并核对线上版本。桌面 Release 附件失败必须报红；main 验证构建不能代替 tag 发布。最终逐包流式下载 EXE/APK、核对 SHA256，不再仅检查清单字段；现行代码每包最多 120 秒 / 1 GiB，取消总时长目标不改变已有阶段超时。网络降级或 runner 排队须如实报告。历史实施与本地证据见 `docs/release-flow-speed-2026-09-22.md`。
- 发布技能已补齐原包恢复、实际发布顺序和结果记录要求。一次成功、恢复完成与真机验收分别报告；跨境人工中转不能算无人值守验证。一次构建、统一编排与同地域产物存储属于待实施建议，见 `docs/release-pipeline-optimization-2026-09-22.md`；v0.10.3 的实际耗时与失败记录见 `docs/release-v0.10.3-result.md`。
- **正式发布默认云端直传**。唯一入口 `npm run release:prod` 默认由 GitHub Actions 与服务器完成 HTTPS 直拉或 WireGuard 分片 SCP。常规发布无需本机代理，也不会启动本机中转。中断后先核对原运行，续跑规则见[发布说明](RELEASE.md)。
- **应急本机中转**。直传连续失败时，可显式设置 `FLOWCUBE_USE_LOCAL_RELAY=1`。入口在触发前检查 `FLOWCUBE_RELAY_PROXY` 或 `HTTPS_PROXY` 以及 `flowcube-prod` SSH 别名（可用 `FLOWCUBE_RELAY_SSH_TARGET` 指定），预检失败即停止。使用中转时保持本机在线。中转只取同一 SHA、工作流、事件和尝试轮次的原产物。网页与 PDA 绑定本次运行编号和 main，Windows 绑定版本标签的推送事件。
- **中转核验**。下载原压缩包后核验摘要与唯一成员，超过 16 MiB 的产物按大小动态计时、最多四路分片并行上传，支持单片重试，在远端核对 SHA256 并合并。生产接收器独立核对构建端记录的字节数和摘要。同名旧产物不得替代本次重试的产物。`ready` 只表示可接收，须核对实际接收和发布结果并记录实际路径。退出时清理本次中转进程、暂存文件和 SSH 连接。历史恢复记录见 [v0.10.8 发布结果](release-v0.10.8-result.md)。
- **页面验收运行依赖离线交付**：`scripts/browser-smoke` 锁定 `playwright-core@1.55.0`，与预装 `mcr.microsoft.com/playwright:v1.55.0-noble` 一致。CI 随后端镜像安装，门禁从运行容器复制至本次临时目录、只读挂载，不在生产 npm 下载。每轮验收复用一条浏览器 API 连接，换账号清上下文，PDA 独立标签，成功/异常关闭浏览器和容器并清理依赖副本；保留全部页面、权限和错误断言。版本升级必须同时更新依赖锁、镜像及运行时版本断言，并跑 `npm run test:browser-smoke`。
- **PDA 等待预算随浏览器部署对齐**：`wait-release-checks.js` 仅在必需工作流包含 `deploy-browser.yml` 时默认等 225 分钟，PDA 步骤上限 230 分钟；普通 Tests/Security 检查仍为 25 分钟。目标 SHA 没有工作流仍在 5 分钟快速失败，失败/取消仍立即拒绝，不能把加长等待当成放松发布门禁。契约与执行回归在 `tests/deployment-resources.test.js`、`tests/audit-tooling.test.js`；本次问题与证据见 `docs/harness-changes-audit-2026-09-22.md`。
- **`Build PDA APK` 的「等浏览器部署」与「持有部署组」必须分处两个 job**：把「等待组内另一个成员完成」的步骤放进持有该部署组的 job 就是自锁——PDA 等浏览器部署、浏览器部署等 PDA 释放组，GitHub 不报错、只表现为长期 pending。拆分方式、artifact 传递与守卫见 §0.1；事故经过见 `docs/release-v0.9.17-result.md`。
- 发版必须读取 `release-flowcube` 技能。同步三端 package/lock、PDA versionName/versionCode 与 `backend/apk/version.json`，以及官网更新摘要 `frontend/src/pages/landing/updates.ts`；同版本重跑不应虚增版本号或发布时间。脚本用实际存在路径，不照搬旧 `.Codex/skills` 路径。
- **发版收尾的加固（当时做法）**：`Build PDA APK` 曾有 push 路径过滤；补跑用 `checkout_ref` 以实际检出的提交作为「等浏览器部署 / 服务器 HEAD 校验」的基准，`wait-release-checks` 对「该提交根本没有运行」约 5 分钟快速失败。v0.11.0 后路径过滤已移除。现行发布入口显式触发网页和 PDA，详见 `docs/RELEASE.md`。桌面 EXE 上传走 `scripts/publish-release-asset.cjs`（确保 Release → 删同名 → 重试/超时 → 校验远端大小 → 最后 `draft=false` + latest），不用会挂起且不校验的 `gh release upload`。PDA 工作流 `preflight` 在构建前核对版本清单，再比对线上 `/api/pda/version`；同 versionCode 换包会被拒绝。发版后必须跑 `npm run release:verify -- --origin https://<生产域名>` 实际下载并核对 EXE/APK；禁止在本机重建或复制安装包。历史背景见 `docs/release-v0.9.20-result.md`。
- 桌面图标在 `desktop/build/`；Windows 保持 `signAndEditExecutable: true` 写入图标和元信息，并用 `signExecutable: false` 保持当前不签名策略，不能以关闭资源编辑代替关闭签名。Windows CI 打包后执行 `scripts/verify-desktop-icon.cjs` 校验实际 PE 内嵌图标摘要。
- 生产安装包由 Windows CI 构建；迁移由 `scripts/server-update.sh` 部署链执行。不能直接改服务器代码，不能默认跳过发布门禁。
- Docker 构建上下文由根 `.dockerignore` 排除真实环境/密钥、本机依赖、历史安装包、日志和工具目录；运行配置从部署环境注入。新增构建依赖需确认未误排除，不能为构建成功把真实 .env 或 node_modules 加回上下文。
- GitHub runner 构建带 SHA 标签与 OCI revision 的 Linux amd64 镜像；生产仅加载并核实 CI 产物，禁止生产编译。发布失败即停止并保留本次 SHA、阶段、迁移状态、备份路径和原镜像身份供人工核查；不自动 tag 旧镜像、不重建或恢复旧容器、不改写 PDA 清单。前置检查失败保持原应用；停写请求开始后失败（含信号、备份、半迁移、应用或页面门禁失败）停止 backend/frontend 并保持停写，核查后向前修复。数据库 DDL 和业务数据不自动回滚。迁移前以固定完整 SHA 的候选镜像、Compose 实际迁移账户运行独立只读 helper（覆盖配置锁定 image/read_only，使用 pull_policy: never 并以 !reset 清除继承 build，兼容 Compose 2.27.0 run 无 --pull 参数，以 node 用户和 node entrypoint 执行，不启动应用或迁移器）。读取候选 SQL 和 db_migrations 求待执行集合；没有待执行触发器/函数时，不因 trust=0 拒绝。有相关待执行 SQL（含动态字符串及 ALTER FUNCTION）时，先核实际迁移数据库的 TRIGGER、CREATE ROUTINE 或 ALTER ROUTINE 权限，再核已有 log_bin=0、trust=1 或迁移账户全局 SUPER/ALL 之一；未知或查询失败在应用标签改变、停写和迁移之前拒绝。显式 DEFINER 身份未证明时拒绝；binlog 开启且 trust 关闭时，无法可靠证明函数声明的 CREATE/ALTER FUNCTION 保守拒绝。发布脚本不执行任何 SET GLOBAL，不修改或恢复数据库全局参数和权限；原 schema 权限与迁移器完整检查继续生效。
- 发布辅助负载边界：Docker 请求由 `scripts/lib/runtime-guards.sh` 设时限；处于 CI 总时限内时共享信号范围，保证停止应用和证据收尾可执行，宽限为 600 秒；页面验收顺序执行，每次 1 CPU / 1 GiB（不额外交换）/ 256 进程，容器内 14 分钟，超时/中断清理本次容器，失败停止应用并保持停写。浏览器镜像须预装，部署前检查存在且 `--pull never`；磁盘不足直接失败，禁止门禁自动 prune。监控用独占锁拒绝重叠，Docker 5 秒、TLS 10 秒，失败必须记为异常。详见 `docs/DEPLOY.md` 和 `tests/deployment-resources.test.js`。这些改动已随 v0.9.3 于 2026-09-05 正式部署；候选 89 项部署/运维/CORS/客户端回归通过，同 SHA 的 Tests、Security 与实际生产页面/对账门禁均成功。实际容器资源限制、镜像提交号、线上清单与发布结果见 `docs/release-v0.9.3-result.md`。
- 生产权限验收账号（2026-09-09 用户明确长期保留）：`smoke_limited`（ID 8）恢复启用，仅保留 dashboard.view / inbound.order.view 两项权限，发布完成后不删除。口令已轮换为随机值，原会话撤销；发布脚本通过 `SMOKE_LIMITED_USERNAME` / `SMOKE_LIMITED_PASSWORD` 安全配置读取，不再内置固定口令，也不自动恢复其他已删除账号或跳过权限验证。GitHub Secrets 在部署时注入门禁容器，缺少任一配置立即失败。该长期授权替代 v0.9.10 的一次性恢复约定，见 `docs/release-v0.9.13-result.md`。
- 桌面更新清单由 `scripts/release-desktop.js` 写入 `/var/www/flowcube-downloads/latest.json`；`backend/downloads/` 已废弃。
- Windows 安装版启动后检查可信 HTTPS 清单并在后台下载，主进程保存进度和结果，页面重载后通过 preload 读取当前状态。安装包按 SHA-256 缓存，下载后和启动安装前都校验摘要。用户点击「重启升级」后，主进程重新拉取清单、核对版本/URL/摘要，再向 Windows 请求启动安装器。启动安装器成功后退出，授权被取消时保留客户端和已验证的安装包。安装包重定向逐跳校验 HTTPS，沿用系统证书校验。用户流程见[桌面端自动更新说明](换服务器与桌面端自动更新说明.md#windows-桌面端怎样更新)。
- PDA 已发布状态由不入 Git 的 `backend/apk/published-version.json` 指向唯一 APK；CI 先落安装包再原子替换清单。`backend/apk/version.json` 是构建目标/旧部署兼容清单，不能让浏览器 git reset 把未发布 APK 的版本提前对外公布。PDA 发布只更新挂载产物，不重置 Git 或重建后端；发布失败不改写 version.json 或启动旧镜像；published-version.json 继续指向实际发布包。
- 审计目录中的原始`.log`保留工具输出字节与摘要，`.gitattributes`仅对这两轮归档日志关闭源码空白检查；业务源码、配置和Markdown继续检查空白。
- Gitleaks 审计证据误报只允许豁免经核实的固定非认证值，不能排除整个证据目录；当前四个测试调拨幂等键及一份源码SHA256采用精确匹配，原因写在`.gitleaks.toml`。
- 依赖审计安装/网络/JSON 错误必须失败，不能视为零漏洞；扫描完整依赖树，直接和传递依赖的所有 high/critical 均阻断，不能用 omit=dev 排除 Electron 分发运行时。v0.9.14 起上传依赖 multer 最低为 2.3.0，前端工具链 js-yaml 4.x 锁定安全补丁 4.3.2；上传与 Logo 接口只接收单文件、拒绝未使用的 multipart 文本字段，数量超限返回 HTTP 400（`test:upload` 离线回归并纳入 Tests CI），升级后仍扫描完整依赖树。当前 HashRouter 使用 React Router 7；后端 qs 安全补丁由 overrides 固定最低修复版，移除覆盖前重新审计上游依赖范围。
- **依赖升级要按 major 分别核对行为，不能拿「CI 全绿」当通行证；未升级项必须逐项记录可核对理由**：2026-09-18 合并 14 项 CI 全绿升级（含 express-rate-limit 8、eslint 10 两个 major，均实测无行为差异），并刻意保留 zod 4 / vite 8 / @types/node 26 / @zxing 0.23 四项——理由与失败证据见 `docs/dependency-upgrade-2026-09-18.md`。两条实测教训：**失败检查名会误导工作量**（vite 8 的检查名叫「静态检查（lint + 类型）」，实际死因是 `npm ci` 的 ERESOLVE——插件 peer 还要求 vite ^6，属插件生态协调升级）；**依赖类型必须跟随运行时**（项目运行时锁 Node 22，故不采纳 @types/node 26，否则等于用未来运行时的类型检查今天的运行时）。另：前端 `tsconfig.app.json` 的 `lib` 已由 ES2020 显式提到 ES2022——`lib` 只管类型可见性、不改构建产物（emit 目标仍由 `target` 与 Vite 的 esbuild target 决定），此前能通过只是靠 `@types/node` 的 lib 引用顺带提供，属对传递依赖的隐性依赖。
- **部署磁盘预检必须自解释（2026-09-19）**：`deploy-browser.yml` 上传前的 `df -Pm /tmp APP_PATH ≥ 6144MB` 预检原为 `test "$(df …)" -ge 6144`，余量不足时 ssh 只返回 1、无任何输出，与「SSH 连不上」日志上完全一样；11:04 起连续 3 轮失败只能事后推断（`8a2a748`/`d7cb1cc`/`a654aac`，线上停在 `ea13046`）。现先打印各挂载点实际余量再判定，并区分「磁盘不足 / SSH 取不到 / df 返回空」；守卫见 `tests/deployment-resources.test.js`（反向验证：退回静默 `test`、把 awk `NF<2` 分支改回 `exit 1`（`exit` 会跳到 `END` 被覆盖成 0）、删掉 SSH 失败分支，都必须失败）。**低磁盘时人工清理后重跑，不得自动 prune 或清回退镜像**；经过、清理记录与根因修复见 `docs/deploy-disk-precheck-2026-09-19.md`（根因：桌面发布的中转目录 `/tmp/flowcube-desktop-release/${tag}` 从不清理，累积 1.3G；现已用 `EXIT` trap 自清并由守卫守住）
- 运维容器解析复用 `scripts/lib/ops-common.sh` 的 `resolve_container()`，不硬编码 Docker 容器名。备份先写临时文件、验证后落正式文件；失败清残留并告警。
- 恢复演练默认总时限900秒、768m内存、1 CPU、256进程，禁网络与额外swap；正常、超时或TERM退出清理自有容器及匿名卷，外层exec GNU timeout保证信号传递。新鲜度按备份文件修改时间判断，自动演练默认拒绝超过 48 小时的文件（`BACKUP_MAX_AGE_HOURS`）；显式指定历史备份只检查恢复能力并提示过期。没有新销售单不能判定备份损坏。MySQL 连接数探针在容器内认证，查询失败或无效值必须记录异常，不得回退为零；隔离回归见 `tests/ops-monitor-restore.test.js`。
- 慢查询监控按慢日志的 UTC `# Time:` 只统计当前日志最近24小时条数，数量进入性能摘要和日报，不再按条数即时报警。日志读取失败或时间格式不受支持时仍告警，历史日志不得为消警而清空。
- 备份可恢复性口径（2026-09-14 事故后）：mysqldump 可能把触发器函数体残留的结尾分号导出成 `... ); */;;`，直接导入会 1064。`scripts/restore-check.sh` 导入前只把该分号移出可执行注释（不改写备份文件），并透出 MySQL 真实报错以区分「文件损坏」与「导入语法问题」；`docs/runbooks/failure-recovery.md` 的手工恢复用同一口径。备份是否可恢复以完整导入临时 MySQL 为准，不能只看文件存在或 `gzip -t`。隔离回归见 `tests/restore-trigger-normalize.test.js`。
- 库存漂移巡检只报警，不自动修库存缓存掩盖根因。调度器与服务器 cron 是不同机制，改动时检查 scheduler、install-cron 和部署同步链路。
- 故障处理先读 `docs/runbooks/failure-recovery.md`，确认现场与备份后执行已授权操作；测试与生产严格区分。
- CORS 规则集中在 `backend/src/config/cors.js`：`CORS_ORIGIN` 支持逗号分隔的精确来源，Electron 的字符串 `null` 由 `CORS_ALLOW_NULL_ORIGIN` 单独控制；内置 Android PDA 当前源码默认来源为 `https://localhost`。不要为兼容客户端而打开任意来源反射。2026-09-05 发布 v0.9.3 时，生产仍保留既有反射兼容配置；这是当时快照，不代表当前生产配置。收窄来源前须先只读核对现行配置并完成实际客户端验证；测试见 `tests/cors-policy.test.js`，部署说明见 `docs/DEPLOY.md`。
- 2026-09-04～05 生产环境核查与恢复见 `docs/production-environment-check-2026-09-04.md`：用户授权普通重启后，9 月 5 日 00:12 网站/SSH 恢复。已完成现有 50 GiB 云盘的系统分区扩展（使用率约 66%）、.env 0600、SSH 密钥登录、宿主 Node 22.23.2，以及停用仅支持单队列网卡上不适用的 ecs_mq 优化；配置/数据库/分区表已备份至服务器和 Mac。生产 MySQL 实测 8.0.45，135 表，232 份 SQL 无缺失，另有 1 条历史迁移记录。备份误报、连接数探针和 CORS 配置能力修复已随 v0.9.3 部署（CORS 实际来源配置未收窄）；自动异地备份目的地尚未配置。云盘读写受限已由云平台确认，具体占用进程根因仍不明，避免重跑无时限的整盘 Docker 统计。

### 2026-09-23 PDA 原生扫码构建门禁

- PDA 构建工作流在 Capacitor 同步后、正式 APK 签名前运行 `:app:testDebugUnitTest`，覆盖厂商扫码模式恢复和广播条码校验；`tests/deployment-resources.test.js` 守住执行顺序。此门禁证明 JVM 逻辑与 Android 工程可构建，现场设备扫码仍须独立验收。实现与边界见 `docs/pda-scanner-broadcast-2026-09-23.md`。

### 2026-09-22 打印授权与静态响应头整改

- 打印任务详情、三类条码补打、领取、完成、失败、重试都检查用户仓库范围；领取在候选 SQL 内过滤，不能先领取再隐藏。无仓任务对限仓用户拒绝访问，完成仍须通过原工作站与 ackToken 校验。
- 原始 `POST /print-jobs` 不接受业务来源引用；业务标签使用对应业务入口读取真实来源。显式打印机同时检查打印机仓库范围，全局共享打印机沿用既有共享语义。PDA 原始打印携带当前设备会话仓库。
- `docker/nginx-security-headers.conf` 由 Dockerfile 复制到 `/etc/nginx/snippets/security-headers.conf`。Nginx 每个自设 `add_header` 的 location 都显式包含安全头片段，防缓存头覆盖继承。`npm run smoke:nginx-headers` 用独立 Docker 容器检查真实 200/404/502 响应及缓存策略，完成后删除本测试容器。
- 前端 Vitest 升至 4.1.11，修复开发测试服务相关依赖公告；锁文件与 Node 22 的 `npm ci`、完整前端验证一起验收。此修改不代表生产部署或真机验收。

- 发布等待中的 GitHub 状态读取最多尝试 3 次：网络/超时及 HTTP 429/502/503/504 以 1 秒、2 秒间隔重试，仍受总等待预算限制；401/403/404、损坏结果及 CI 失败立即拒绝，不输出原始网络异常中的地址或凭据。行为回归位于 `tests/release-orchestration.test.js`。

### 2026-09-23 CI SSH 与跨域加固

- 四个 SSH 工作流只使用 GitHub Actions 变量 `FLOWCUBE_SSH_KNOWN_HOSTS` 中独立核对的服务器公钥材料；`scripts/setup-ci-ssh-trust.sh` 离线验证目标主机/端口，开启 StrictHostKeyChecking，不使用网络扫描兜底。缺失或不匹配即阻断，上传清理也须可信配置成功后执行。服务器轮换主机键时先经服务器控制台等独立渠道核验再更新变量。
- 变量内容为标准 known_hosts 公钥行；非 22 端口主机字段用 `[host]:port`。v0.11.0 发布准备时，现有本机固定的主机键与经严格 SSH 连接读取的服务器本地公钥指纹一致，仓库 Actions 变量已设置；这只证明当前信任材料就绪，不代表部署成功。
- `release:prod` 在 push 前调用 `scripts/check-release-ssh-trust.sh`，读取仓库 Actions 变量并以部署配置的实际域名/端口运行同一离线校验器，不改本机 SSH 配置。v0.11.0 首次部署因变量只有 IP、CI 使用域名而失败；本机 SSH 别名可用不证明 CI 的主机键查找可用。对应回归见 `tests/release-orchestration.test.js`。
- 正式发布入口在网页与 PDA 各记录一个显式触发的运行编号。PDA 前置门核对版本，同版已发布时跳过构建。构建并发组绑定目标 SHA，后续提交不能取消另一 SHA 的构建。触发、运行身份和并发绑定由 `tests/release-orchestration.test.js` 守住。
- 本机中转对失败的大分段先有界重试，再只把该分段拆成 256 KiB 子区间；其余已完成分段保留在本轮下载中。完整 ZIP 和原文件仍按 GitHub 摘要、大小、唯一成员及接收端 runner 预期摘要核对，不能以分段完成数代替验收；见 `tests/local_release_relay_test.py`。
- smoke 凭据由 `ssh-smoke-stdin.sh` 经 NUL 分隔 stdin 传输，远端 shell 内建 read 后导出，不再出现在 SSH 命令参数。仍属于远程进程环境，不能将此描述为消除了所有凭据可见性。
- 浏览器部署的复用 SSH 从首个预检连接起配置 `ServerAliveInterval 30`、`ServerAliveCountMax 10`；仅给后续命令加参数不能改变已建立 master 的策略。配置阶段通过离线 `ssh -G` 输出四项连接策略，不输出完整配置。HTTPS 接收失败进入原有界兜底前，仅释放此 runner、本目标的 master，重新建立连接。主机键、包摘要、迁移、页面门禁及回退预算保留。守卫 `tests/deployment-resources.test.js` 用真实 OpenSSH 解析和原预检脚本执行验证，删除保活项或把释放命令改为仅查询会失败。
- 2026-10-08 第二轮部署中，中转归档已在服务器验收，而 runner 接收命令等满 1100 秒，后续复用连接的兜底命令再超时；当时未进入迁移/切换。首连接缺少应用层保活已离线复现，连接具体在哪个网络节点失效尚无抓包证据，不能据此认定某个防火墙或运营商故障。[OpenSSH 文档](https://man.openbsd.org/ssh_config#ServerAliveInterval)说明默认 0 不发送应用层保活，次数上限控制无响应连接的退出；本次发布的恢复结果另见版本结果文档。

### 2026-09-26 打印统计与打印机健康的仓库范围

- 打印任务列表 `findAll` 与详情 `findById` 早已按 `req.user.warehouseIds` 过滤，但 **`/stats`（`getStatsCounts`）与 `/printer-health`（`listPrinterHealth`）原是无参数调用**：限仓用户打开打印中心，统计照样报出全公司的待打/失败任务数，健康页列出全部仓库打印机的错误率与延迟。同一份数据、两个出口、两套口径——列表看不见的，统计照样看得见。
- 现两处都接 `scopeWarehouseIds`（controller 传 `req.user?.warehouseIds ?? null`）：**统计按 `print_jobs.warehouse_id`**、**健康按打印机 `printers.warehouse_id`**，与列表同口径——`/stats` 的 `pending` 必须等于 `/api/print-jobs?status=pending` 的 `pagination.total`。不限仓（`roleId=1`，`warehouseIds` 为 null）保持全量；限仓时 `scopeFilter` 生成 `IN (...)`，绑 null 仓的全局共享打印机与「无打印机」`print_jobs` 行不出现在限仓结果里，那是给不限仓账号看的。
- 回归 `tests/print-jobs-warehouse-scope.smoke.test.js`：§A 用增量断言对历史残留免疫、§B 统计与列表同口径且列表无他仓单据、§C 健康过滤并逐台回库核对打印机绑仓。
- 生产 CORS 启动时拒绝反射与 `*`，部署前须明确 Web/PDA 来源及独立 Electron null 开关。v0.11.0 发布准备中已保留服务器本地原配置备份并设置 Web、当前内置 PDA 及 Electron 所需来源；更改在应用重启后生效，实际客户端仍须验收。

## 关键操作回执事务与「事务内读打印任务」（2026-09-29 批 C2）

工作站领取任务时，`listJobsByIds(ids, { includeAckToken: true, exec: conn })` 使用领取事务的连接读取内容，并核对每件任务的编号、状态及本次令牌。读取失败或缺项时整批回滚。提交后仍使用原连接，只回查有效任务编号和令牌，排除仓库或工作站不再匹配、凭据已撤销、箱贴已作废、已回收或令牌已变化的任务。此时若复核或响应传输失败，已提交的领取仍需按结果未知处理，不能自动改派或补打。验证见 `tests/wave1-perf-and-xiaoman.test.js`、`tests/print-queue.smoke.test.js` 和 `DesktopPrintClientBridge.test.tsx`。

完成箱子（`finish`）的回执与业务现为**同一 conn、同一事务**。打印任务是本事务刚 INSERT 的行，回执构建必须用**同一个 conn** 读，因此：

- `print-jobs.query.findById(id, scopeWarehouseIds = null, exec = pool)`
- `print-jobs.dispatch.getDispatchHintForJob(printerCode, jobId, exec = pool)`

两者新增**可选** `exec`（不传时仍是 pool，**旧调用行为不变**）；其中打印机 / 打印客户端读取**也走 exec** —— 调用方已持事务连接时不再借 pool 的第二条连接，避免自阻塞与读到旧快照。

**注意**：`findByIdWithExecutor` 缺行是**直接抛 `PRINT_JOB_NOT_FOUND` 404**，`getDispatchHintForJob` 里的 `if (!job)` **兜不住**这个抛错。所以事务内若误用 pool 读未提交的 job，后果是 **404 导致整笔回滚**，**不是**"读到 unknown / 缺失值"。

回归 `tests/pack-finish-receipt-tx.smoke.test.js`（9 项，含 commit / 回执写入 / 回执构建读三种故障注入各自全量回滚 + 原键可重试）。**本批改动了共用的打印任务查询，发版前全量门禁待跑。**

## 标签入队失败的两类降级计数

`buildLabelBody` 在业务连接内读取可用的默认标签模板。未配置模板或无法解析且无替代模板时，使用内置布局和本地点阵渲染。入队失败时只写 `status=3` 的失败记录供补打，**不回滚**调用方事务（收货 / 容器拆分 / 还原整件 / 完成装箱都是「货已经动了」的事实记录）。

两类失败原因必须**分开计数**，否则界面会说错原因：

| 原因 | 触发 | `error_message` | 计数字段 |
|---|---|---|---|
| 无可用打印机 | 该仓库/用途解析不到可用 `printers` | `NO_PRINTER_REASON` | `noPrinterCount` |
| 渲染失败 | 光栅 worker 的 `error` / `exit`（`LABEL_RENDER_FAILED`）、繁忙（`LABEL_RENDER_BUSY`）、超时（`LABEL_RENDER_TIMEOUT`） | `label render failed: <code>` | `renderFailedCount` |

注意：**改坏模板构造不出「渲染失败」**——模板解析失败只会降级返回 `null` 并回退光栅渲染，不抛错。要真实触发只有 worker 故障/繁忙/超时。回归见 `tests/label-render-degrade.smoke.test.js` 与 `smoke:plastic-box-batch-a`（后者用 `require.cache` 打桩注入，默认透传真实实现）。

收货回执使用 `noPrinterCount` 和 `printFailedCount` 区分两种失败，容器拆分与还原整件使用 `noPrinterCount` 和 `renderFailedCount`。核对渲染降级时应同时检查失败任务的原因、两个回执字段和库存事务结果。完成装箱的回执走对应的打印调度提示。

## 2026-09-29 · 发布门禁的「页面标题必须与产品同源」（attempt 2 事故）

`Deploy Browser App` 在 v0.11.4 的第二次尝试中失败，**根因不是产品缺陷，而是验收脚本过期**：

- 页面真实标题早已是 `frontend/src/pages/pda/split.tsx` 的 `PdaHeader title="塑料盒作业"`
  （PDA 工作台菜单 `pda/index.tsx` 也是同名的「塑料盒作业」，**菜单与页面同源一致**）；
- 而 `scripts/smoke-pages.node.js` 仍期待旧名「塑料盒拆分」⇒ **真实页面 20s 超时**；
- `tests/browser-smoke-live.test.js` 的 fake 标题也硬编码旧名 ⇒ **fake 流程通过、真实页面失败**。

**做法（已实施）**：两处均改为**读真实 `PdaHeader` 字面量**
（`smoke-pages.node.js` 新增 `readPdaHeaderTitle()`；`browser-smoke-live.test.js` 顶部读源得到 `pdaSplitTitle`），
使**验收夹具与产品同源**；**保留**负例（`broken-pda`）、权限断言与**原 20s 超时**；
**不**跳过页面、**不**为迎合旧脚本改产品标题。服务端可行：`scripts/server-update.sh` 先
`ROOT="$(cd "$(dirname "$0")/.." && pwd)"; cd "$ROOT"`，**cwd 为项目根**且含完整 `src`。

**反向验证（按实际日志口径）**：临时把 **fixture 的呈现标题**改回旧名，而**期望仍取自读源真值** ⇒ 该 happy 流程**失败**
（日志报「渲染塑料盒作业未就绪」）；**恢复 fixture 呈现后 6/6 通过**。
另：**第二轮正式 CI 已直接证明**旧 smoke 期望与新页面不匹配时会失败（即本次事故本身）。

**部署侧的准确表述（务必照此）**：该次 **265–268 四个迁移已执行并留存**，
**应用镜像已回退到部署前并检查健康**（日志原话：「已恢复部署前应用镜像并检查健康；**数据库迁移未回滚**」），
**版本未完整发布、未打 tag**。**不得**写成「未迁移」或「什么都没部署」。
详见 `docs/release-v0.11.4-attempt2-failure-2026-09-29.md`。


## v0.12.0 首轮发布受阻与本地构建依赖候选（2026-10-03）

首轮0244640同SHA业务Tests与桌面验证通过，Security audit失败，浏览器/PDA发布门禁拒绝；线上最近核对0.11.5，无本版tag或生产迁移。用户批准调整构建依赖后，第二候选使用固定builder26.15.3/get5.1.0兼容适配及单点安装补丁，保留超时/503重试/代理/TLS/摘要；裸override已撤回，不与当前适配方案混称。18项真实下载专项及最低Node22.12实际运行通过，官方NSIS下载/固定摘要/提取通过，不能当Windows安装证明。适配补丁的原/结果文件摘要都固定，安装布局或版本漂移拒绝；当前签名禁用，未来签名旁路另验。新回归 `npm run test:builder-download-compat` 在独立 CI job 安装桌面依赖、显式补丁后执行。

样式用Tailwind4官方PostCSS接点并保留旧主题/视觉尺度，真实浏览器旧基线对比由 `npm run test:style-compat` 在browser-smoke-runtime job执行；隐藏项/汇总栏/响应式及交互已扩至2070项0差异；桌面hover/focus与弹窗、现代Chromium触摸模拟通过，独立SPEC/QUALITY已ACCEPT覆盖范围，代表电脑业务页18张浅深截图已观察，对账来源跳转自然成功，PDA仓库页/往来页仍未补验。四目录完整audit本地均0；远端新SHA门禁还未运行。Tailwind4最低Chrome111，而PDA默认minWebView60，实际设备内核未核实，不能把电脑验收当旧PDA兼容或提前发布。正式入口、TLS/摘要与回退门禁不变；首轮失败、中间撤回及现候选依据见 `docs/release-v0.12.0-result.md`。

2026-10-04 用户在获知PDA内核最低要求与待验边界后再次明确发布，当前轮次按先自动验收、设备到场后补验的授权推进正式门禁；不把设备内核尚未确认写成兼容通过。此前保留本地候选的安排已由最新发布指令更新。

第二轮f88d801安全/业务门禁19job通过，夹具样式hover能力检查失败，浏览器/PDA发布被挡住，没有生产切换。仅调整测试浏览器初次启动的桌面hover能力设置，实际鼠标/媒体双断言与2070旧基线保留，必须重新经新SHA完整门禁；详见本版结果。

最终发布完成（2026-10-04）：14e97aa同SHA Tests20job、Security6job、Browser/PDA/main桌面以及v0.12.0 tag桌面均success；正式入口和独立release:verify均12/12，EXE/APK下载摘要匹配，生产前后端revision及269–275迁移/20索引/21外键最终结构只读核对通过。PDA0.12.0/150；真机内核111最低要求、扫码/Windows更新弹窗/纸张仍待验。原失败与中转耗时保留，详见本版结果。

 2026-10-06 安全扫描的发布与打印契约

- 手动桌面/PDA 目标只接受 main 历史中的冻结 SHA/版本 tag；构建无发布凭据，PDA 签名与发布分别在 fresh runner，发布下载精确 artifact ID 并校验 SHA/run/字节。NSIS/Gradle 校验前不得执行归档内容。所有外部镜像使用固定摘要，发布前生成并保留镜像 SBOM/来源记录。详见 `docs/security-release-remediation-2026-10-06.md`。
- PDA fresh signer 的 `apksigner` 可为签后 APK 生成独立 `<APK>.idsig`（V4 增量安装侧文件），而当前发布只交付 APK。签名及 APK 验签成功后只移除本次准确输出路径的普通、非符号链接 `.idsig`，再绑定签后字节来源；不关闭 APK 签名方案、不扩大 artifact 白名单、不通配删除或忽略另名条目。`tests/security-release-artifact.test.js` 执行实际 workflow shell，覆盖正常侧文件、另名侧文件、符号链接以及删除处理块后的失败反证。本地 SDK 34/合成密钥实签名已复现生成侧文件及原清单拒绝；正式 SDK 35/发布密钥、最终 SHA 的签名及上传结果仍由远端运行单独核验。
- SBOM 扫描两镜像串行，各容器限制 2 GiB 内存（含 tmpfs、不追加 swap）、2 CPU，缓存 tmpfs 上限 1 GiB 且显式 `mode=1777`，继续禁止网络、额外 capability 和根文件系统写入。固定 Syft 镜像原 `/tmp` 为 root 的 0755；挂载未声明权限时，runner UID 不能创建缓存或提取层。按 [Syft 1.54.0 官方配置](https://oss.anchore.com/docs/reference/syft/configuration/) 设置 `SYFT_CHECK_FOR_APP_UPDATE=false`，不放开网络。Syft 缓存全部未压缩镜像层；固定 Node amd64 层、当前锁定的生产依赖和 Linux musl canvas 的最低合计 294607349 字节已超过旧 256 MiB，尚未计字体、npm cache 及新增层。`tests/security-image-sbom.test.js` 校验实际 CLI 预算、UID 与临时目录权限，并反证旧上限和删除权限设置。固定摘要的真实 Syft 已对两份含真实 npm 包元数据的 tiny 镜像归档复现旧权限失败、修后生成两份非空 CycloneDX SBOM；这不代表最终应用镜像 SBOM，完整镜像仍须最终 SHA 的 CI 实扫，扫描失败不得跳过。
- Gitleaks fallback 与 Syft 容器显式使用 runner 的 UID/GID 写报告；固定镜像默认 root 在 `cap-drop=ALL` 下不能写 runner 拥有的 755 绑定目录。两套 CLI 回归保留删除用户绑定即失败的反证，不通过放宽报告目录权限或扫描豁免解决。
- 独占临时 MySQL runner 就绪只认容器内 `127.0.0.1:3306` 的 TCP `SELECT 1` 使用本批随机口令认证成功；初始化时 `--skip-networking` 的临时 socket server 不算就绪，`mysqladmin ping` 在 Access denied 时仍返回 0。保留 90 轮重试、2 秒失败间隔及末次确认，单次连接限 2 秒，最后认证未通过即非 0；不输出口令、不改变实例归属门与精确清理。入口守卫及 stub CLI 覆盖延迟就绪、永久认证失败、仅 socket 服务和删除 TCP 绑定的失败反证；真实独占实例及最终 SHA CI 单独验证。
- 常规应用部署保留唯一、running/healthy 的现有 MySQL 容器，停写前对该容器执行 TCP 认证 `SELECT 1`；口令只在容器内通过 `MYSQL_PWD` 展开。现有容器停止、不健康、缺健康状态、重复或认证失败均明确失败，不自动恢复、重建或按新版 Compose pin 拉取数据库镜像。没有容器时，先确认声明为固定摘要且该镜像已在本机，再以 `--pull never --no-deps` 首次启动并核健康与实际 SQL；缺镜像须在维护窗口预装，禁止联网兜底或改用浮动 tag。首次观察设 30 秒截止点、最多 15 次，不重复启动；执行中的命令仍受各 5 秒超时与 10 秒强杀宽限约束，单次连接限 2 秒。应用切换及回退均带 `--no-deps`，数据库镜像升级另走维护窗口。`tests/audit-deployment.test.js` 执行隔离 CLI 的真实部署 shell，覆盖两种启动路径、认证/健康失败，以及删除健康门或应用 `--no-deps` 的失败反证；真实数据库与生产容器是否保持原 ID/启动时间由独立运行核验。

2026-10-07 发版前实时 audit 新发现三项公告，按官方修复版本最小升级：[proxy-addr 2.0.8](https://github.com/advisories/GHSA-jqcg-44mw-7w3h)、[Capacitor Android/Core 8.4.3](https://github.com/advisories/GHSA-rvm3-566m-v7fv)、[source-map-js 1.2.2](https://github.com/advisories/GHSA-68fv-2mgg-jv7q)。Android/Core 固定同版满足 peer；保留现有 CLI、Gradle、SDK 和自定义插件。四目录完整 audit 归零；前端 1714 用例、lint、类型、ERP/PDA 构建与 sync、原生单测和 clean assembleRelease 均通过。8.4.3 SystemBars 的键盘/安全区行为须真机后补；同 SHA CI、签名和下载摘要仍分别核验。

Gitleaks 全历史初次识别三项 generic-api-key，实际是两份合成 GUI 证据 URL 的 requestKey（供应商退款创建/收到款），以及离线容器拆分的固定幂等请求键。只精确匹配这三个已核实完整值，不豁免目录、规则或其他密钥；原失败报告与修后扫描分别保留。
- 管理员绑定打印机时由桌面端自动取得或复用随机凭据；所有消费同时核登录、站凭据与本次 claim/ack，旧公开 ID 不再鉴权。工作站认证依赖迁移 277 和支持本机安全存储的桌面端；模板/ZPL 预算超限明确拒绝，业务标签渲染失败仍降级、不回滚业务事务。详见 `docs/security-print-remediation-2026-10-06.md`。

## HTML 单据的长企业资料文本（2026-10-04，R1）

`TemplateRenderer` 的既有文本元素是绝对定位固定框，原 `overflow: hidden` 会裁切超长名称/地址。本轮仅为 `customerName`、`supplierName`、`receiverAddress` 接入局部 `PartyPrintText`：保留完整数据，按实际文本框 scroll/client 尺寸换行并逐步缩小字体，物理字号下限 8pt；原模板已小于 8pt 时保持原字号，不再缩小。模板保存值、其它元素、表格分页、条码和 ZPL 引擎沿用原实现。

达到下限仍溢出时，预览提示增大对应模板文本框；`OrderPrintOverlay` 的应用打印按钮等待既有图片解码和字体就绪后，先同步恢复100%物理尺寸再复测，确认溢出则拒绝发起打印并恢复员工原预览缩放，保留本次物理尺寸的改模板提示。固定像素padding和整数DOM尺寸不是严格等比，不能用放大预览的fit代替打印尺寸；合法打印后也恢复原缩放，beforeprint不覆盖按钮保存的原缩放。未挂载字段不参与判定；隐藏/零尺寸框标记为尚不能测量，不能当成 fit 或溢出，给出可解释提示，显示后复测。不可测量不会误封其它合法模板；原 KeepAlive 活跃与打印代次守卫仍生效，等待中的重复点击只接受最新请求。此保护针对应用打印按钮，不能宣称拦截浏览器系统菜单、外部打印端或所有物理裁切原因。

`TemplateRenderer.profile.test.tsx` 使用真实组件与受控 DOM 测量适配器，覆盖完整长文本、可适配、8pt 仍溢出、原小字号、预览缩放、隐藏后显示和字体等待后的重新测量；新增非等比例固定padding/点转像素/整数DOM尺寸回归，证实150%可容纳而100%溢出时不发起打印并恢复原缩放、合法打印afterprint仍恢复。修正前新场景自然exit1，修正后与既有Overlay测试合计16/16自然exit0。jsdom 适配器不代表真实排版或物理出纸，字体、打印介质、页面边界和实际样张仍待 GUI/现场验收。名称/地址 Excel 换行及行高详见财务主题文档。

## 钉钉服务器与作业异常预警（2026-10-04 本地改动）

服务器文本使用 `scripts/lib/ops-alerts.js` 正确JSON编码，保留换行、引号和反斜杠；正文最多8000 UTF-8字节，超长显式提示，仍核对HTTP和钉钉errcode。宿主cron需要Node22，不依赖后端容器。公共库只在当前 PATH 找不到 Node 且 `/usr/local/bin/node` 可执行时补入该系统目录，保留调用方已选定的 Node。2026-10-07 生产宿主以 cron 默认 PATH `/usr/bin:/bin` 复现旧路径失败；候选公共库在同一受限环境下实际运行 Node 22.23.2，合成消息编码与接受响应校验通过，未发送通知。部署后还须核对安装脚本摘要。异常消息依次显示影响、异常（严重项优先）、恢复项、数据安全、服务、资源和处理位置；正常日报一行。收到日报只证明日报任务执行，不能推出监控正常或备份可恢复。

监控保留独占锁和有界探针，`.monitor.state`升级为0600 JSON并兼容旧ok/bad状态。当前观察与已成功通知分开，新故障、等级变化和逐项恢复立即通知；发送失败不确认，下次巡检重试；持续异常仍按`REMIND_HOURS`（默认24小时）提醒。首次升级无法还原旧故障明细，因此对当前异常重报一次。容器ID变化或计数减少重取基线；只按近30分钟采样新增重启次数报警（默认大于3），初次采样不拿历史累计数报警。

数据安全摘要只读取备份文件大小/修改时间与自动恢复演练结果；文件体积达标不代表可恢复。监控找不到达标文件或最新文件超过`BACKUP_STALE_HOURS`（默认30小时）进入严重异常；日报另检查今日文件。自动恢复演练在原校验完成后写`.restore-check.status.json`，失败写失败状态；显式历史文件验证不覆盖自动记录。缺少记录显示未记录，有记录超过8天提示核对。日报要求最近监控采样不超过15分钟，过期写明待核实。

应用侧旧经营预警替换为作业异常预警（`operation-alerts.service.js`），每5分钟扫描（仍可用`DINGTALK_ALERT_INTERVAL_MS`调节）。首批只覆盖销售出库当前打包/待出库任务的最新箱标签失败或排队超时，以及有有效拣货/分拣任务且距最后作业8小时/4小时的波次；最近作业取波次/任务更新时间与成功扫码时间。取消、改单挂起、已结束任务、已补打替代的历史失败不提醒。每类查询最多最近50项，每条消息最多10项，超界明确提示页面核对；显示单号、仓库、箱码、持续分钟和处理位置，链接仅为辅助入口。群机器人无逐人仓库授权过滤，应配置到获准查看这些作业信息的群。

按资源与异常阶段去重，新增/变化即推送，持续同项24小时提醒；发送失败不确认。应用去重为进程内状态，应用重启后当前异常可能重报一次。普通缺货/呆滞/逾期账款仍保留原站内通知；库存缓存漂移独立报警继续保留，报警本身不推进作业、重打标签或修复库存。登录后的跳转逻辑本批没有调整。

新回归`tests/ops-alert-notifications.test.js`已接入Tests CI的运维回归步骤。实际钉钉接收、同SHA远端CI及生产cron/应用生效需发版后独立核验，不能从本地测试推断。

## 2026-10-07 · 组合页发布验收

现结和月结页面共用「供应商往来」「客户往来」标题；采购、报表、仓库运营也通过 `MergedPage` 注入组标题。`smoke-pages.node.js` 对九条已覆盖的组合路由，同时核可见 h1、对应 nav 的 `aria-label`、可见 `aria-current=page` 链接文案与精确目标 hash；四条财务路由继续核应付/应收、现结/月结的可见业务说明。不得仅匹配导航里常驻的子页文字。原 20 秒等待、错误标记、受限账号 403、PDA 新标签与浏览器 finally 清理继续生效。

真实 Chromium 夹具独立读取 `mergedPageGroups.ts` 和实际财务 `COPY.description`，呈现新组合页结构。旧标题、错误当前视图、错误 href、错误财务组件均须失败；原 PDA/权限/渲染错误反例保留。第五次发布在旧完整标题等待中超时，276–280 迁移已执行，应用镜像已回退并核健康，数据库没有回滚；不能称作完整发布成功。最终同 SHA 发布门禁仍须在实际新应用上执行。


### 打印模板的保存与启用

- 在「设置 → 打印模板」新建模板时，选择单据或标签类型。已有模板的类型固定。首张可用模板自动启用，后续新建或编辑其他模板不会更换默认项。编辑当前默认模板会影响后续打印，原有队列内容保持不变。
- 新增模板时，空表还没有可锁定的模板行，不同类型也可能竞争同一索引空隙。服务先在当前数据库取得模板新增锁，再在同一连接开启事务，锁定同类模板并核对名称和默认项。提交或回滚后释放新增锁。等待超时提示稍后再试，不自动重发。若提交已成功而解锁结果不明，销毁该连接并保留提交结果。编辑、切换与删除继续按原行锁规则处理。
- 更换版式时，在同类型的目标模板上点「更多操作 → 设为默认」。先切换默认才能删除原模板，每种类型至少保留一张可用模板。旧的手写 ZPL 模板保留原正文及纸型，编辑器只支持改名。需要重新排版时新建画布模板。
- 异常模板在列表单独标明，正常模板仍能编辑和打印。先确认原布局可以舍弃，再点「修复」并确认恢复该行的出厂纸张及布局。读取、预览和升级都不会自行修复手调版式。
- 旧库存在多个默认项时，按编号使用第一张可用的已选模板。没有可用的已选项时，单据选第一张可用模板，标签选最近更新的可用模板。管理页和标签队列遵循相同规则，成功写入后才整理该类型的默认标记。没有替代模板时，超出打印预算或违反点阵几何限制的模板仍按失败记录处理，业务事务保持原有降级行为。

### 默认单据和标签版式

- `backend/src/modules/print-templates/builtin-layouts.js` 定义销售、采购、退货三种单据和货架、库存、物流箱贴、商品、散件盒、库位、取货七种热敏标签。新建和恢复布局读取同一来源生成的前端字段。未配置模板时，标签渲染和小满的销售、采购订单导出也从这里取得默认值。发货清单使用自己的 A4/A5 版式及现有显示选项，承运商返回的电子面单不参与调整。
- 迁移 350 按类型、原名、原纸张、系统创建、仍为默认和完整旧布局逐一匹配。只更新符合全部条件的旧种子，保留原修改时间。仓库任务和取货两类仅在该类型一条记录也没有时补入。用户自建、修改过、已取消默认的记录都保留。已入队任务的内容、领取状态、补打校验、分区及工作站不随模板变化。
- 迁移 351 仅升级 350 的四种默认单据和库存、商品、散件盒、取货标签。352 仅升级 351 的四种默认单据。353 仅更新 352 的默认 A4 销售订单。354 匹配 353 的销售单、352 的采购单、退货单和仓库任务单。每次都要求仍为系统创建的默认项，名称和纸张逐字相符，完整布局 JSON 与前一次出厂值相同。已修改的模板可以先在编辑器中预览“恢复默认布局”的效果，保存才生效。发布代码和迁移不会替换公司资料。
- 迁移 355 仅移除与 354 完全相同的系统默认仓库任务单模板。原有自定义任务单留在库内，模板列表、编辑、默认选择及预览不再提供类型 4。其他模板编号不变，仓库业务任务、装箱和 PDA 作业不变。
- 默认 A4 单据统一使用白底，左侧是单据资料，右侧是 42 × 9 mm 等比标识和企业联系方式。备注取本单填写值，放在明细前。销售单抬头列制单人，客户独占一行，下方是收货人、联系电话及收货地址。销售单和两类退货单不印仓库。采购、收货和退货取各自经办人。采购单按入库仓库和供应商列示，创建日期和选填的预计到货日期分开。收货订单使用应到数量和来源采购单号，来源明细确有多个采购单时列混合采购。
- 只有发货清单保留收货人签字、签收日期和异常说明，随最终显示的明细末行打印一次。按所选批次列销售单号和出库时间。预览、打印和 Excel 都按实际装箱列明细。同一商品分装在不同箱时分别列数量，同箱同品多次扫码合并为一行。清单不再附商品与箱号对照表，抬头和分节标题不列跨商品数量汇总。没有出库时间而有订单日期时明确标为订单日期。客户资料、批次和箱头均不印内部仓库，软件内的批次选择仍可看仓库。发货方联系方式随抬头重复。
- 旧版式没有 `printStyle` 时继续用原渲染方式。新版标签用单色位图区分用途，品名或库位优先，条码下保留明文。只去除数量小数末尾的零，条码、商品编码保持原文。库存、商品、散件盒和取货的 75 × 50 mm 默认品名框按实际点阵测量，优先保留完整型号和角度。长名称先换行、缩小字号，再按整点收窄字宽。框仍放不下时中间省略，保留首尾。条码区独立。预览和发送给打印机的 ZPL 复用点阵。出纸方向、浓度、实际边距和扫码仍要在客户打印机与 PDA 上核对。
- A4 默认单据和发货清单仅 Logo 保留原色。上线前在“公司信息”核对企业全称、联系人、电话、地址和横版图片，尤其检查原系统占位名及旧名片。前端与后端均按公司设置取图，模板和迁移不保存客户图片。服务端只解码受支持的图片字节，图片不能读取时仍可打印。Excel 共用等比 PNG，重复打印标题行，页脚由表格软件计算页码。桌面端分页、Excel 分页和小满 PDF 分别验收。
- 发货清单 Excel 将抬头至列名设为连续的重复打印行。装箱和未发货共用商品、数量、单位及核验列，数量分别显示本箱实发和剩余未发。待发商品的订购数与累计已发数放在核验与说明列，每条待发明细标明“未发货”。数量沿用清单返回值，导出不重新计算待发量。
- 小满在确认前后都按所选销售或采购订单模板导出 PDF 和 Excel，没有专用草稿版。标题、字段及金额栏跟随订单模板。编号仅用真实单号，尚未保存时留空。备注和采购预计到货取自开单提案，缺少的资料留空。导出不改变保存、审批或占库状态。自定义版式仍按已选字段导出。长表按页重复表头。Excel 按一页宽打印，明细根据列宽与换行调整行高，数量、单价和金额保留数值类型。正式销售订单的商品金额、折扣、订单金额随末行各列示一次，收货单不显示采购价。退货从详情读取退货单号和明细，销售退货的预计、实际以及历史金额待核标记与详情一致。

### 2026-10-09 销售默认打印金额兼容

销售打印保留历史 `totalAmount` 毛额含义，新增 `discountAmount` 与 `netAmount`（展示折后订单金额）。仅销售字段面板增加这两个可选字段；采购、退货、标签/ZPL不改金额绑定。明细单价复用单价格式入口，金额仍两位。

前端读取模板时，`withSalePrintTotals` 仅对销售/A4/默认种子名称/系统创建、且整个布局精确等于079历史默认种子的模板提供内存副本：原毛额改标“商品金额”，追加折扣与订单金额，顺移备注。列表读取与详情读取相同，不写库、不执行迁移、不改变已执行079；任何已改字号、坐标、表格、页边距、元素或非销售的模板保持原样。自定义模板可由用户在编辑器主动使用新增字段，不自动保存；重复读取不重复加元素。长地址超出原固定文本框仍沿用 PartyPrintText 物理字号下限与拒绝裁切保护，需要增大该模板文本框，金额修复不绕过该保护。

对应前端测试：`api/print-templates.sales.test.ts`、`lib/orderPrintData.test.ts`、`lib/format.test.ts`、`commercial/printCommercial.test.ts`。

## 2026-10-10 打印请求资料

打印目的 `request_purpose` 与派机 `dispatch_reason` 分开。自动业务新标签记录 `initial`；原中心、收货详情及明确重复打印入口记录 `reprint`。普通“打印标签”入口无法确定初打或补打时保持 NULL，旧任务也不按派机原因、时间桶或历史数量猜目的。重试同一任务沿原任务资料，原意图回放返回原回执。

迁移 287 只增可空目的、请求人姓名快照和已知来源任务 ID；字段与单列索引按 information_schema 实际形状核对，未知形状拒绝。入队从真实操作账号保存姓名，账号后续改名、停用或删除不改变留存快照；缺值显示未记录。来源仅记录实际已知物流克隆任务，保留期清理仍按原规则，不增加外键或永久历史承诺。原始打印 HTTP 载荷不能冒填这类业务资料。

条码查询只读展开请求 ID、请求人/时间、请求份数、实际对象引用、客户端回报时间和异常；成功回报仍需现场核纸。份数是请求份数，不是实际纸张次数；未留回报时间不借更新时间推断。新展示 DTO 不包含 ZPL、ACK令牌或工作站凭据，既有范围别名与批量读取保持。标签模板、条码身份、库存/账款、派发认证、补打意图和清理口径不因展示资料而改变。

## 2026-10-10：补打事务与保留期

中心入库/取货标签、出库箱贴、物流任务以及既有收货详情整单/明细/条码服务，共用稳定手动补打意图回执。同事务创建任务与成功回执；详情事件也在此事务中。job_unique_key由operation请求身份及条码身份生成，不使用Date.now或10秒桶作为意图。派发提示在同一连接计算并保存到回执，重放返回原任务结果，不宣称已出纸。无设备和渲染失败均留失败任务；同键重试回原失败任务，修配置后主动再补使用新键。

DONE/FAILED30天清理口径不变，PENDING/PRINTING仍保留。中心普通补打要求现存历史；经本轮明确授权，同页增加有效收货来源的显式恢复模式，列表和计数只选无现存打印历史、有效未删收货头/归属明细、非VOID且非legacy的容器。恢复写操作仍需PRINT_JOB_REPRINT与当前容器/单头仓范围，不接受裸条码或创建库存，不新增详情GUI按钮。当前权限/仓范围在写重放及回执读取两处复核。回执沿用7天保留，未验证物理打印、生产规模迁移或外部物流取号；物流用例只复制合成已有打印内容。

续修的中心、详情以及原回执读写统一核当前来源；收货单头在容器之前锁定，复读容器归属防止peek后变化，回执绑定原容器/单头/明细/商品及来源身份。删头、错明细、VOID或当前权限/仓范围撤回均不能凭旧回执放行；有效非收货来源标签保留原用途规则，恢复模式只接受inbound_task来源。取货标签仍保留真实PICK归属守卫。新手动意图键为reprint-v2-<毫秒创建时间>-<唯一值>；旧回执存在则按原键读取，回执清理后拒绝未知旧格式或过期原键，回滚新插入的operation请求，不新增任务。时间只用于保留期门，不用于job去重；任务唯一键仍绑定operation ID。全局operation_requests清理不改。


## 2026-10-17 · PDA 会话清理与运维机器人安全设置

PDA 会话表由迁移 `080_create_pda_device_sessions.sql` 创建，只有 `expires_at`、`revoked_at`、`last_seen_at`、`created_at` 等现行列，没有 `updated_at`。`pda-session-cleanup` 每轮最多删除 1000 条失效会话：有撤销时刻按撤销时刻保留 30 天，未撤销按到期时刻保留 30 天，恰好 30 天仍保留。未到期且未撤销的有效会话不会因创建或心跳时间较早被清理；很早到期但最近才撤销的记录保留新的撤销审计窗口。不新增迁移、不改变心跳续期、吊销、仓库范围与鉴权规则。

运维公共发送器原有 HTTP 状态与严格数字 `errcode=0` 校验保留；HTTP 200 的 `errcode=310000` 已会记录拒绝并返回 1，不应再列为“当前忽略错误码”。监控只有发送成功才确认去重，失败保留下一轮重试；日报保留发送退出码，备份/恢复/部署失败仍保留各自原失败退出码，不由通知覆盖业务结果。

在原 `DINGTALK_WEBHOOK` 之外，增加可选 `DINGTALK_SECRET`（运维机器人的加签密钥）、`DINGTALK_KEYWORD`（机器人已配置的一个关键词，作为正文前缀）。二者环境变量优先，空缺时从各调用脚本 `PROJECT_DIR/.env` 的同名单行纯文本键读取，沿 webhook 的读取格式，不执行 `source`/`eval`。与后端 `DINGTALK_ALERT_WEBHOOK` / `DINGTALK_ALERT_SECRET` 独立，不借用后端密钥。未配置可选项时原 URL 字节与正文保持。签名采用项目后端已有的 timestamp + 换行 + secret 的 HMAC-SHA256/base64 算法，URL 参数正确编码并替换旧 timestamp/sign；密钥只经进程环境传入，不新增日志或命令行密钥参数。关键词在 UTF-8 8000 字节限额内保留于前缀；关键词本身过长或加签 URL 无效时发送前明确失败，不降级裸发。

离线回归追加到已接 Tests CI 运维步骤的 `tests/ops-alert-notifications.test.js`：真实 scheduler 闭包只接本地 SQL 边界，并以现行迁移列与有限 SQL 语义模型核对保留窗口；真实 shell 发送器只接假 curl，核对 310000、HTTP/JSON/传输失败、独立 HMAC、关键词截断及合成配置优先级。旧错列与缺少可选安全设置的失败证据必须保留。该模型不等于 MySQL 实际执行，假响应不证明真实钉钉接收；没有读取真实凭据、修改生产 cron 或发送通知。部署备份、异地备份与优雅退出仍按独立方案核验，不纳入本批完成声明。

## 2026-10-17 · A37 迁移前备份门禁

本批独立于 cron 日常备份：在部署锁、业务停写及原兼容性闸门内，先为候选完整 SHA 创建全新 0700 目录，执行转储并生成 0600 原子回执，再独立核字节摘要、来源和迁移前记录，最后才授予迁移权限。旧备份、旧 SHA/运行回执、来源变化、转储/容量/文件权限/中断失败均不能继续迁移；非标准 Docker 来源或无同等备份契约的非 Docker 路径拒绝，不猜库。没有执行 cron 的保留期删除，也不新建云资源或凭据。

现行源码预算更新为：备份创建/回执核验合计 300 秒、部署 2700 秒 + 600 秒回退，部署步骤 165 分钟、job 224 分钟；PDA 225 分钟脚本与 230 分钟等待步骤未缩短。本段取代本文件较早的 2400 秒/150 或 160 分钟预算快照。实现细节与失败边界见 `docs/DEPLOY.md` 新增 A37 节。

回执记录实际源镜像 ID/数据库 UUID/版本/迁移状态和备份摘要，但固定 `restorationVerified=false`，不把 gzip/建表检查称为已可恢复。迁移失败继续沿用停写/向前恢复与 288–292 写契约，切旧镜像不撤销 DDL、不自动覆盖数据库。离线假命令与文件回归仅验证代码保护，真实 MySQL、备份和恢复演练尚未执行；A43 的异地备份及恢复镜像来源闭环仍未完成。

恢复演练用专属具名卷、归属标签和同卷 `flock`，资源存在时先核归属，结束按容器 ID 和卷标签清理。日志记录导入实例的镜像 ID、UUID 及版本。该演练核导入与表行数；恢复切换还须保留原卷和源镜像、在独立实例验证业务并记录数据截止时间。见 [部署说明](DEPLOY.md#数据库入口与独立恢复) 和 [故障恢复手册](runbooks/failure-recovery.md#数据损坏恢复用备份)。


### A41/A42 生命周期与退出

优雅退出及就绪判断已随 v0.13.6 合入发布代码。当前操作与验收边界见[部署说明](DEPLOY.md#a41a42-生命周期与退出)。下文实验结果按当时环境解读。

`SIGTERM` / `SIGINT` 及原有致命异常共用退出链：立即进入 draining，停止 HTTP 接入与全部已登记定时循环，再等在途 HTTP、后台工作和启动探测，最后 `pool.end()`。整个流程共用 25 秒截止；正常排空退出 0，超时、HTTP 关闭或关池失败退出非零；重复信号不重复关闭，退出中致命错误升级为失败。调度器、幂等回执即时/周期清理、打印三支并行清理及采购内存快照均统一登记，不再启动下一轮；履约提示仍沿现有可丢弃/有界队列策略，只等待当前工作，不在退出时无限清空。业务 SQL、TTL、权限和数量/金额口径未改。

`/api/ready` 保留现有 2 秒探测、1 秒缓存、并发合并与响应信封；draining 在缓存前及在途探测后检查，返回 503 `NOT_READY`。健康存活接口保持原用途。新业务在 CORS 与健康接口之后、业务限流/正文解析之前返回 503 `SERVER_DRAINING` 并关闭连接；现有 CORS Origin=null 的显式批准开关及权限校验原样保留，不借此次改动开放来源。

普通 Compose 后端候选补齐已有 prod 的 ready 健康检查，使用 127.0.0.1 避免 localhost 地址族差异，`stop_grace_period: 30s` 给应用 25 秒排空留出余量。此处只完成候选配置解析，不实际启用，不代表 Docker/生产信号、反代摘流或真实 MySQL 连接池验收。Docker 的 unhealthy 只标识健康状况，不能据此声称自动重启或业务写入已经完成。

`npm run test:round2-runtime` 加入 `tests/runtime-shutdown.test.js`，沿现有 Tests CI 接线。新增用例在 VM 中执行实际入口/工具，所有 app、SQL 与调度任务依赖均为本地 fake；子进程信号只发给本测试创建的合成进程，不加载真实 dotenv/app/mysql2。覆盖 ready 缓存/在途竞态、停止与排空、不重入、重复信号、启动中退出、任务/HTTP/关池挂起、关池失败及超时非零；三支打印清理不能因一支失败而提前完成。反向破坏与审查证据见本轮独立核验报告。真实数据库、容器停止、生产、PDA、扫码及实际出纸均未验证；发版前仍须按现行完整门禁与正式授权执行。

HTTP 连接关闭还不能证明业务 Promise 已完成。路由装配完成后，`httpDrain` 遍历现有 Express 4 路由、中间件与错误层，保持原 handler 的 this、参数、arity、next 和拒绝语义，只登记返回 Promise 的执行期。退出必须等这些异步工作动态归零，客户端提前断开或已经回包都不能提前放行；等待仍受同一 25 秒期限约束。归零检查留到下一事件循环，使原有 unhandledRejection 策略先决定致命错误，避免关池成功掩盖失败。这是当前 Express 4 返回 Promise 的业务链保障；不把未返回/未登记的独立尽力而为通知或日志视为持久化完成承诺。

### 打印清扫的启动与退出

后端启动入口在数据库探活成功且进程尚未进入退出时显式启动打印清扫。导入 Express 应用或打印服务只加载业务能力，单独挂载应用的测试也由此保持清扫静默。清扫继续走进程生命周期管理，停止接入时取消下一轮并等待在途的过期处理、工作站离线任务回收和历史清理。保留 `DISABLE_PRINT_JOB_SWEEPER=1`、`PRINT_JOB_SWEEP_MS=0` 和原有间隔、保留期设置。

### 2026-10-21 QA 岗位回归 CI 分离

岗位撤权的真实 MySQL/HTTP 反例、并发回滚和空库初始化由 Tests 的独立“岗位权限与空库初始化（独立数据库）”job执行，使用独立服务数据库及本轮随机生成的认证配置；不登记 N+1 白名单。`smoke:credit-override` 保留原授信业务回归，新岗位专项转到 `smoke:qa-role-upgrade`。新装与已有系统升级的入口和严格拒绝边界见 `docs/DEPLOY.md`。推送候选分支不代表合并、部署或验收通过。

### v0.13.8 发版前依赖与样式门禁

2026-10-24 初始候选 e1fe59b 的安全门禁发现后端与桌面高危依赖，浏览器部署在切换前拒绝；保留原失败运行记录。桌面固定 Electron 44.9.3 / undici 7.30.1，传递 undici 6.29.1、fast-uri 3.1.9；原构建下载补丁与 builder 26.15.3 不变。后端校验器安全升级的兼容处理见 backend-api-sql-conventions.md，仍须完整门禁。

样式基线的 16 项差异来自已从产品页退役的 text-page-title 未再进入 Tailwind 自动扫描候选集；仅给独立夹具补该既有工具类的显式编译输入，保留 v3 golden 全部原值与比较项。不是修改产品字号或放宽比较容差。首次正式入口另有本机代理访问 GitHub API TLS 超时，发生在推送前；本次命令为 api.github.com/github.com 设置代理例外，中转继续使用现有代理与原 CI 产物，不能据此称为脱离本机的托管链路。最终 SHA、运行与三端验收写入本版结果。

### 后台物流停用与集中日志故障

生产 Compose 将 `LOGISTICS_WORKER_ENABLED` 传给后端。值为 `0` 时停止注册取号及轨迹定时任务，其他已有业务入口按原权限和规则处理。集中日志接收端返回非成功状态或网络超时会输出限频的本地错误，原业务日志仍同步输出，业务接口无需等待远端。

### 发布后核对下载地址与安装包

`scripts/verify-live-release.cjs` 先核对健康状态、桌面两份清单和 PDA 版本接口。任一项失败，两端安装包都不下载。两端只接受本站 HTTPS 的正式路径，清单和文件均不跟随跳转。下载参数与补跑条件见[发布说明](RELEASE.md)。离线回归 `node --test tests/release-live-verify.test.js` 使用临时签名密钥和合成安装包，已接入 `test:release-tooling`。

### Windows 同版发布身份

发布前核对 GitHub tag、草稿附件和服务器版本目录的来源提交与 SHA256。先准备未公开草稿，服务器发布原 EXE 并切换清单，最后回读公开清单及其实际包、比对 GitHub 附件后转正。重新运行使用原 run ID 与精确 artifact ID。临时 EXE 隔离准备、完成后原子落入规范目录，按内容校验再更新 latest/current；安装包公开权限为 0644。版本保留策略保存已绑定历史版本的身份文件。故障顺序和恢复入口见 [发布说明](RELEASE.md)。

后台保留期清理按原截止日期分批。操作回执每分钟最多 500 条且仍保留 7 天。巡检清理默认每 15 分钟错开启动，扫描、库存、操作日志和事件按 500 条分批，每轮最多派发 4 条语句，超过本轮 500ms 预算停止派发后续批次。已经发出的 SQL 由数据库完成。事件表轮流清理。手动清理操作日志沿原行为。库存流水保留天数与周转报表的可证明窗口使用同一配置。

### Web 旧标签跨版本资源

在同一个部署锁内保留一代已发布的旧摘要资源。先核镜像 ID、Compose 服务来源和文件格式，准备完成后原子切换留存指针。Nginx 优先提供新镜像中的资源，旧哈希未命中才查上代，资源 404 禁止缓存。当前入口继续不缓存，构建和留存的静态资源上限 64 MiB。见 [部署说明](DEPLOY.md#浏览器跨版本资源留存)。

### 成对备份与异地状态

日常数据库备份配对小满持久目录的流式归档，记录真实容器/卷身份、独立时间点和文件摘要。数据库独立成功后保留 SQL，缺小满归档时告警并停止生成成对回执。异地可选服务按周期复制，先传两种数据文件，再传本轮冻结的回执名单；同名冲突报错。启用宿主监控的异地探测后，可用成对回执新鲜度与上轮成功状态推送故障。实际配置和恢复责任见 [部署说明](DEPLOY.md#日常成对备份与异地副本)。

失败任务重试锁定当前来源和任务；容器已删除或作废、未配置打印机或打印内容为空时保留失败记录。相同来源已有有效任务导致重试冲突时返回 409。


### 备份演练与发布暂存

首次安装 cron 会创建备份目录并安装缺少的任务，后续保留已有任务与自定义时间。恢复演练把 SQL 查询异常和演练容器清理失败计入失败状态，完成清理后才报告通过。桌面发布为每次任务创建私有远端临时目录，按文件只读挂载脚本与产物，由容器的 node 用户访问下载目录。准备 GitHub 草稿前，发布命令用同一 node 身份与可写挂载检查下载目录、当前版本、暂存及保留期清理实际需要的目录写入和搜索权限。预检只读元数据，缺失目录检查最近的已有父目录，错误时报告阻塞路径。

核对迁移 219 遗留的单据或标签模板时，在已核准的数据环境运行 `node backend/scripts/audit-template-elements.js`。结果只有模板 ID、类型与分类。`encoded-array` 表示字符串可解为数组，`needs-original` 表示需要对照原模板或备份。


### 原生安装包更新与 Windows RAW 打印

桌面安装包的主进程只从随包资源 `renderer/native-update-origin.txt` 读取更新源。构建使用 `VITE_ERP_PRODUCTION_ORIGIN`，仅 HTTPS 启用更新。修改业务 API 地址后仍向原发布站检查版本。清单、下载和跳转均锁定该来源。GitHub 附件仍可由发布站的 `/current/` 镜像交付。

安装前先重取清单和摘要，启动时复核文件及上级目录的重解析点，并在只允许共享读取的文件句柄上再次计算 SHA-256。句柄持有至系统接受启动。当前 Windows 发布配置保留未签名策略。启用 Authenticode 的前置工作包括确定发布者证书及轮换重叠期，在受保护的 Windows 发布环境配置签名，验证安装器和卸载器签名及可信时间戳。先发布能识别签名的过渡版本，再要求可信链与预置发布者证书同时匹配，并用实际 Windows 普通账户验证 UAC、拒绝签名不符、取消和再次启动。

Windows RAW 打印直接运行安装包 `app.asar.unpacked/lib/print-zpl-raw.ps1`。每份标签使用独立私有临时目录中的独占文件；Windows 依赖用户临时目录的 ACL。提交子进程超时为 30 秒，同时最多接收 8 个批次，按批逐份提交，失败后结合打印机队列核对实际结果。桌面入口使用独立 CSP 文档，禁用子框架导航和默认 Chromium 权限。

### 2026-11-30 Windows 批打合入、窗口状态持久化与定期更新（Wave 4）

- **Windows ZPL 多份单进程批打**：`desktop/lib/print-zpl-raw.ps1` 支持 `-Copies` 参数，在同一 PowerShell 进程内只编译一次 `Add-Type` P/Invoke 并在循环中提交全部份数；`desktop/lib/localPrint.js` 标记 `printZpl.supportsBatchCopies = os.platform() === 'win32'`，`desktop/lib/printBudget.js` 在此模式下单次传入全部 `copies`（非 Windows 与无标记回调保持逐份调用兼容）。物理出纸效果须在 Windows 真机验收。
- **窗口状态记忆与定期查更新**：`desktop/main.js` 与 `desktop/lib/windowState.js` 将窗口坐标、尺寸与最大化状态持久化至 `userData/window-state.json`，无论首次启动还是恢复历史坐标均按 `workArea`（扣除任务栏/Dock）钳制尺寸、坐标及 `minWidth/minHeight`（防止小屏或 125%/150%/175% 缩放下 `minHeight: 640` 顶穿任务栏）；`ready-to-show` 先 `win.show()` 再按需 `win.maximize()`，并在 Windows 最大化后持续比对 `getContentBounds()` 与 `workArea`，若系统/DPI 导致客户区仍溢出任务栏则通过 `flowcube:workarea-inset` 向壳层注入精确安全内边距；安装包模式在首次延迟检查外追加每 4 小时定期复查更新（`.unref()` 不阻止退出）。回归见 `tests/wave4-desktop-and-batch.test.js`、`tests/audit-desktop.test.js`。


### 2026-12-06 安全与门禁加固（Batch 1）

- **桌面更新清单验签 fail-closed**：`desktop/lib/updateCheck.js` 在未加载到内置/环境 Ed25519 公钥时直接拒绝更新，不再静默跳过验签；`scripts/build-frontend-bundle.js` 构建 Electron 包时强制要求 `FLOWCUBE_UPDATE_MANIFEST_PUBLIC_KEY`（或随包公钥文件），仅本机临时测试可用 `ALLOW_UNSIGNED_UPDATE_MANIFEST=1` 跳过。回归见 `tests/audit-desktop.test.js`、`tests/wave1-hardening-guards.test.js`。
- **PR CI 补齐前端生产构建门禁**：`.github/workflows/test.yml` 的 `static` 作业在 `tsc -p frontend/tsconfig.app.json --noEmit` 后新增 `npm --prefix frontend run build`。

### 2026-12-07 生产韧性与 CI/供应链二轮加固

- **桌面端打包公钥与下载上限**：`desktop/lib/updateCheck.js` 在 `app.isPackaged` 打包态下禁止由 `FLOWCUBE_UPDATE_MANIFEST_PUBLIC_KEY` 环境变量覆盖内置验签公钥（防 Windows `perMachine` 安装提权面），并为安装包下载增加 512 MiB 硬上限；回归见 `tests/audit-desktop.test.js`。
- **MySQL binlog、迁移前备份与 cron 日志**：`docker/mysql/my.cnf` 显式配置 `binlog_expire_logs_seconds = 259200`（3 天），收口单机云盘 binlog 膨胀；`scripts/lib/pre-migrate-backup.js` 将 `verify` 超时由 20s 调整为 80s（`create` 210s + `verify` 80s 保持在 300s 外层预算内）；`scripts/backup-db.sh` 新增低 IO 清理超 14 天的历史 `pre-migrate-*` 目录（至少保留最近 3 份）并对超 5 MiB 的 5 个宿主机 cron 日志自动截尾。
- **发布隧道与 Nginx 安全细节**：`scripts/wg-ws-relay.js` 热路径刷新 peer 改为非阻塞异步 `execFile`（3s 超时）并在 `SIGTERM` 增加 5s 强退兜底，`deploy/systemd/flowcube-wg-ws.service` 补齐 `MemoryMax=256M` / `TasksMax=64` / `TimeoutStopSec=10`；`docker/nginx.conf` 为 `/versions/` 补齐安全响应头、为 `/api/` 设 `proxy_read_timeout 120s`、为 `/api/assistant/chat-stream` 设 `client_max_body_size 2m`。
- **CI 供应链与效率收口**：`.github/workflows/security-scan.yml` 固定 `github/codeql-action/upload-sarif` 至 commit SHA、收紧顶层 `permissions` 为 `contents: read` 并为全部 job 补齐 `timeout-minutes`；`.github/workflows/test.yml` 为第 5 个 MySQL 容器（`consistency-audit-20260926`）补齐 tmpfs 与 5s 健康检查，并为两个工作流启用 PR 级 `concurrency` 自动取消。

### 依赖变更验收

[依赖管理](verification-commands.md#依赖管理)规定月度审核、安全修复和打印专项。桌面打包下载器的 Electron、Undici 精确版本与下载回归同步修改。MySQL 认证公钥通过已确认的容器取得，操作见 [部署说明](DEPLOY.md#mysql-首次认证与重连)。

## 桌面构建下载器依赖

`desktop/build-support/builder-downloader.cjs` 直接使用 `@electron/get`、`undici`、`http-proxy-agent` 和 `https-proxy-agent`。四项均在桌面端开发依赖中直接声明。安装后用 `npm run test:builder-download-compat` 核对清单、锁定版本及本地下载与重试。修改版本时同时核对 `overrides` 和构建器的兼容补丁。
