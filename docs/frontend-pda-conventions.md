# 前端与 PDA 约定

待办中心进入和手动刷新时，只有具备仪表盘权限才读取通知。顶部铃铛和待办中心使用同一查询键。撤权后隐藏旧提醒，其他待办仍可独立刷新。

PDA 网络检测由当前订阅者共享。最后一个订阅退出时取消在途探测、延时复查、心跳和事件监听。断网、重连和主动重试后只接受当前探测结果，旧请求迟到不能恢复作业或盖掉新结果。关键提交仍由各作业流程复核。

客户退款按服务、账号、创建或执行动作保留本机待核对记录。新建只保存请求键、时间及来源和内容摘要，不持久化客户、销售单号、金额、账户或备注。执行按退款单编号分开记录。重开窗口后可查询上次结果。明确核对成功才可将相同内容作为下一笔新业务提交。首次明确收到表单校验、超额、账户或关联销售单不存在的业务拒绝，允许修正后重提。

新建需要浏览器支持安全摘要和可写本地存储。同一客户端内对同一动作防重，支持 Web Locks 的环境额外协调同源窗口。多设备仍以各原请求键和服务端可退余额为准。断线、刷新、跨单核对、撤销权限和重新登录均须单测。

工资页收到列表截断标记时标明当前显示范围。员工可按工号或姓名检索，工资单按六位年月检索。查询条件属于当前列表，清空后恢复未筛选的查询。验收时还要覆盖列表末尾的记录、输错月份、无匹配以及两次发薪之间的余额变化。

发票登记和状态变更发出前，按服务、用户、账套和动作在本地保存原操作键、时间、目标和内容摘要，不保存表单正文。响应中断先查询上次结果。查无回执时，只有支持新回执协议、在安全时限内、原表单内容一致并由用户再次确认，才能复用原键重试。跨窗口处理完毕、权限变更、切换服务或账套时，旧表单不得继续提交。销售详情的发票信息按账套和查看权限隔离。

小满长会话按可视范围挂载消息。用户点击“回到底部”时，虚拟列表直接定位至末尾，避免途中重测行高打断平滑滚动。短会话沿用动画并尊重减少动态效果设置。验收要分别从首段、中段返回末条，同时确认查看早期消息时不会被强行拉走。


官网和预览页面优先展示桌面下载接口返回的版本。接口没有版本时，只标出最近更新说明的版本，避免将文档版本误认为已发布的安装包。站点维护页保留自动刷新和手动重试，应用内维护条使用适配主题的不透明底色。知识库选中行和小满输入框使用主题颜色。

## 现行操作入口

- 电脑端盘点只编制、下发、撤销草稿和查看正式进度。盘盈输入及展示由 `StockcheckSurplus.tsx` 负责，`stockcheck.tsx` 管扫码、草稿、校验、版本、原键、提交和打印。商品与库位视图都按放行权限展示已有任务，只读用户不能登记。明细晚于回执时，按盘盈记录 ID 去重，凭核实的原商品、库位和条码支持打印、复扫。明细更新前不显示过期实盘数，不允许按零提交或送审，用户可主动刷新。
- `pdaPackRecovery.ts` 核对原任务、原箱和旧动作。打包页和待确认页查原箱回执，身份冲突时保留原请求。查到旧回执不触发新打印。补打中心展示上次结果和当前资格，缺少箱状态的旧服务不能启动新补打。普通仓员只读查看空箱时不显示扫码或作废指引。箱贴和打印详情通过 `formatPrintIssue` 把无打印机、电脑离线、库存条码作废和标签生成失败区分显示。设备原始回报留在后台，打印电脑离线时先核对现场是否已出纸。
- `api/clientBase.ts` 统一保存请求实例、服务地址、修订号和地址变更订阅。`api/client.ts` 保留原有导出。请求层不能反向导入登录或设备业务。应用入口 `main.tsx` 启动即同步导入 `@/api/installClientSession`，装配退出、换票及心跳。新建需要这些能力的独立入口也须先装配。回归见 `npm run test:frontend-session-contract` 和 `frontend/src/api/client.*.test.*`。
- 装箱有管理权限的复核员可放行本仓已有箱贴，额外补打还要 `print.job.reprint`。最后一箱缺机或生成失败时保留告警。确认页和打包页读到旧记录仅报告当次结果。切换仓库时隐藏已知属于其他设备或作业仓的打包记录详情，保留阻断和原键。切回原设备、原仓再核对。补打中心查询未知记录时不自动重发。
- 操作与恢复按[当前验收入口](verification-commands.md#当前验收入口)复验。查看盘点、打印或会话历史章节前，先核对现行代码和迁移。未看到成功回执时不要凭当前进度自动重发。

## 资金表单的原结果核对

资金账户列表按账号、会话与服务地址隔离。首次开户、互转或录入其他收支前，页面先确认列表响应声明 `fundRequestVersion=1`。旧服务未声明支持或列表读取失败时，页面禁止这三项提交，仍可核对已有请求和编辑已加载的账户资料。

这三项写入采用[带版本的请求格式](backend-api-sql-conventions.md#资金操作回执)，避免加载列表后服务切回旧版仍能入账。每次提交和重试都通过 Web Locks 协调同一操作，其他窗口持锁时不排队补发，缺少锁能力时仅能核对已有请求。开窗后才收到另一窗口的请求键，点击核对或重试也会关联原键。另一标签页核对完成并清除原键时，本页关闭并重置对应的待确认表单。独立的账户资料编辑与其他操作继续保留。

开户、内部互转和其他收支各自保留一笔待核对操作。提交前按登录账号、原服务地址和动作保存请求键、正文摘要与时间，银行资料及收支正文不写入本地存储。遇到超时、授权变化或服务异常，重新打开同一弹窗点「核对结果」。刷新后仍可核对。若服务未查到结果，可填写原内容点「按原内容重试」。页面先查原键，校验服务支持、请求内容和回执期限，全部符合才会用原键再发送。查无记录不能证明未执行，旧服务无确认能力或接近七天保留期时应人工核对账户与流水。

已确认成功会刷新账户、流水和资金看板。明确输入拒绝或原操作有失败回执后，可以改正内容重新提交。账户资料编辑与余额调整继续使用各自入口。金额按分校验，发生日期使用真实日历日期。详见[资金开户、内部互转和其他收支](finance-permission-time.md#资金开户内部互转和其他收支)。

## 客户端功能协商

`api/pda-devices.ts` 与 `api/client-capabilities.ts` 引用 `generated/device-contracts.ts`。修改传输字段后从仓库根目录执行 `node scripts/generate-device-contracts.cjs`，不手改产物。编辑弹窗以打开时的设备为准，仅提交变更字段，改名时省略仓库，选择不限仓显式传 `null`。能力响应先经 `decodeCapabilities` 解码，新增字段不影响已知能力，静态类型不能代替运行时判断。

登录后通过 `GET /api/system/client-capabilities` 读取协议 1，按服务器地址及其修订号、用户、登录代次分别缓存。只接受逐项严格布尔真值。能力只控制协议选择，不能授予岗位权限。404 表示老服务，货架沿用原来的 `zone`。未知协议、缺项、403 或临时不可用均关闭对应的新写入，不把字段缺失当作空区域。超时和 5xx 允许重查，401 沿用登录续期。展示时可在 30 秒内复用声明。提交共用设备、停用设备删除、打印机用途或新旧库区配置前均重新请求声明，协议改变时保留输入并按新页面状态重新操作。切换服务或登录后，区域、打印机和设备表单及仓库选项按新归属重新读取。

固定仓登记、原有设备换票和续期不依赖新接口。共用设备由服务端给出唯一生效仓或返回可选仓，显式选仓和切仓须先协商。登录前绑定流程不变。旧服务可查打印机和用途，缺失的在线信息显示为状态未知。不能读取完整的用途与区域时禁止覆盖绑定。先升级兼容后端与迁移，再升级客户端，旧版 PDA 仅使用固定仓设备。确认现场端均能处理选仓后再开放共用机登记。

PDA 构建和浏览器 `/pda` 页面发起业务请求时，即使本机缺票也带 `X-Client: pda`，保证旧服务按 PDA 校验。登录、令牌刷新、能力协商和设备会话接口沿用各自协议，不触发设备换票循环。

并发请求遇到 `403 PDA_SESSION_REQUIRED` 时，只等待同一登录、服务器和设备绑定的在途心跳。优先复用已轮换的同仓票，否则合并为一次原仓换票。共用设备重新确认服务能力后指定原仓，固定仓保留无选仓参数的协议，保存前核对返回仓库。待选仓、无法确认原仓、撤权、停用、切换账号、服务器、设备或作业仓时均不自动重放旧作业。同仓恢复最多重试一次，`automaticReplay: false` 继续禁止重试。

PDA 原生端换票成功后，从新票生效时起重新计算四小时心跳间隔，避免第一条重试成功便让其他在途请求的票据失效。计时只保留在内存中。冷启动恢复原登录且未重新登录时，从本机读取的旧票在首次业务请求成功后仍触发心跳。

工作台重新取票时，若自动进入另一仓，按切仓处理，丢弃原仓迟到的结果。遇到登录过期的 401，无论已取得新登录令牌还是等待本次续期，重试前都要核对首次派发的作业仓。分拣格自动分配等由票据确定仓库的写入只允许同仓重试，沿用原请求键和正文。

## PDA 冷启动换人和 Android 系统栏

登录请求不带旧设备票据。PDA 认证成功后，`useLogin` 在写入登录状态前同步清除旧票据、上次作业仓、待选仓列表与标签打印机缓存，保留设备绑定与待核对记录。原生存储按队列先删旧票、再存新票。等待换票、临时断网或需要选仓时，工作台不显示旧仓和作业入口，不加载待办和打印机。取得新票后才按本次作业仓加载。登录失败、ERP 登录和原会话续期均不触发上述清理。

Android 主窗口的状态栏透明，状态栏和导航栏图标按系统窗口底色显示。启动插件沿用系统默认样式。`themeStore` 在初始化和系统日夜模式变化时调用 `SystemBars.setStyle` 同步两条栏，页面继续按用户选择显示浅色、深色或跟随系统。验收时在 Android 14 和 15 上分别检查冷启动和日夜切换，核对顶部时间与电量、底部返回键和页面操作区。

自动回归沿用 `npm run test:frontend-unit -- src/hooks/useAuth.pda.test.tsx src/api/client.session.test.tsx src/store/themeStore.test.ts`。系统栏单测检查窗口资源、启动配置与原生调用，实际显示需在设备上核对。

## 共用 PDA 路由与打包视图

从 `/pda/ship/:id` 切换任务或完成后继续出库时，替换到 `/pda/ship`，同时清除原任务的扫码状态和照片。指定任务从第一箱起核对归属。读取失败、无有效箱、已出库或挂起时不显示该单的物流箱扫码栏。无箱的退货出库沿用独立的实物核对流程。

拣货退回列表与详情共同核对申请、任务状态、待归还容器和待拆箱包裹。空明细不能证明已完成。已取消、已出库、未申请和无待还货物分别显示对应状态。只有待拆箱包裹时仍可扫箱。保留原操作的结果核对入口。

`router/pdaRoutes.tsx` 供 ERP 和 PDA 共用，保留路由定义和权限包装。原复核入口由 `router/PdaCheckRedirect.tsx` 替换当前历史记录，只有正的安全整数任务号才随链接传到分拣复核页。打包页继续调用 `pages/pda/pack/PackStateViews.tsx` 判断前置状态，完成页组件单独放在 `pages/pda/pack/PackDoneScreen.tsx`。路由工厂和普通渲染函数与组件分别导出，便于开发时热更新。

## 修改密码与未保存工作

从用户菜单或「我的信息」修改密码，提交时检查工作区全部标签登记的未保存修改。选「继续编辑」保留登录和草稿，不发送改密请求。单据已保存时直接提交。确认放弃后若改密失败，原草稿继续受保护。改密成功后仍按原流程使旧凭据失效并退出登录。

## 桌面连接、表格与窗口

`DataTable` 在可继续滚动的一侧显示阴影，固定首尾列时贴在内缘。设置了 `scrollLabel` 时使用指定名称，未指定且横向溢出时按表头自动命名。两种情况都标明滚动区域（`region`），仅在可横向滚动时加入键盘顺序。在固定列生效时，键盘聚焦中间表头的排序或调宽按钮，应同时露出列名。列宽超出中间可见区时，优先露出当前按钮。销售、采购、收货等明细的滚动区由 `TableScrollArea` 提供，表头吸顶和横向滚动共用同一个容器，内表不重复停靠。单据作业进度、操作记录和展开后的交接表也沿用该容器，按各自的标题标明名称。窄列中不可断开的内容如果溢出，单元格可聚焦并按列名识别。手动调整宽度不应触发排序或全选。`SummaryStrip` 按数值所需宽度换组，业务日期、常用单号和区间单位保持连贯。

商品摘要中的供应商型号和短编号作为一组换行，长值仍可在单元格内折行。报表的天数区间、金额、日期和操作列须同时核对，避免只为一列让出位置却裁掉另一列的读数或按钮。

打印模板编辑页在画布实际挂载后测量可用宽度，扣除常驻滚动条。新建和打开已存单据模板时，宽度够用就并排显示字段、纸面和属性。两侧面板会使自动比例低于 64% 时，有内容的纸面默认收起两侧，空白模板先展开字段。窄窗口一次展开一个面板，单栏也放不下时改在纸面上方展开。手动缩放后保持用户比例，点击“适应”或切换模板可恢复自动缩放。热敏标签保留原面板与渲染方式。

单据画布编辑时，小字段和细线可借用相邻空白，将可点范围尽量补足到 24 × 24 像素。不得侵入邻项、越过纸边或改变原有图层顺序。点选范围只用于屏幕操作，预览、框选、保存和打印均沿用实际的毫米位置与尺寸。单击只选中，移动、调整尺寸和修改列宽时，沿可拖动方向移动至少 3 像素才开始记一次撤销。用 Tab 或 Shift+Tab 逐个浏览画布字段时，只选中当前字段，方向键和删除不影响之前经过的项。多选由 Shift 点击或框选明确触发。

`text-primary` 和 `text-primary-ink` 使用文字色，可用的实心按钮继续使用原主色。电脑端禁用的主按钮和描边按钮改用中性底色，数量与前置条件保留可读的文字颜色，仍由原生 `disabled` 控制。不可用的选择框仍要读清当前选项和前置条件，包括先选仓库和收入账户。`ScrollableRegion` 在有名称且内容溢出时加入键盘顺序，月度图表的月份、金额和单数由文本表格提供。图表缩短时，在内部图形更新后重新测量，避免多余的停靠点。日历翻月按钮沿用中文，退出回到日期框。区域选仓和资金表单复用现有字段名称。

桌面端先解析服务器地址并挂载连接界面。同一地址的启动检查共用进行中的请求和 10 秒内的首次结果，5 秒超时覆盖响应正文。失败页支持手动重试和前往登录。检查中收到的网络恢复事件合并为一次，仅原检查失败时补查。未通过检查时从登录页返回也会复查。业务页切换不重建整个工作区。

流式表格的缺省列宽与本表指定列使用相同量级。普通列可显式声明窄于 96 px 的像素参考值。操作列默认至少 128 px，只有显式 `minWidth` 可覆盖。纯比例列沿用原权重。已有手动像素宽度优先，历史比例记忆为新增列提供平均权重，不回写覆盖用户设置。发票勾选列默认 52 px。启用了虚拟滚动的 DataTable 从 80 行开始渲染可视行及缓冲行，独立明细编辑器仍使用原来的 200 行阈值。隐藏面板停止表格尺寸观察，恢复时再测量。

销售、采购列表在横向溢出时按需固定单号和操作。容器须至少 640 px，首尾仍是这两列且合计不超过可视宽度的一半。选择模式或列重排打破该条件时允许完整滚动。960 至 1180 px 窗口收紧顶部导航。查询弹窗优先选中可用文本框，输入法确认和长按回车不触发字段查询。全局搜索快捷键避开弹窗及输入法，退出搜索后返回原控件。

桌面更新入口共用更新面板。普通关窗和菜单退出共用一个原生确认框，更新重启沿用未保存确认，按已登记页签列出标题。取消后仍保护已登记的修改。渲染进程异常终止或主文档加载失败时合并重复事件，最多连续自动重载两次，稳定运行 30 秒后重新计数。持续失败时提供手动重试或退出。副屏移除、显示参数变化或第二次启动时校正离屏窗口。崩溃重载无法找回只保存在内存中的输入。

编辑已有打印机时先重读用途，初始用途和区域保留为本次编辑依据。无改动不提交空用途。临时读取失败保留打开的用途和区域草稿，恢复后才允许保存。改绑与编辑都由服务端校验原绑定，防止后一台电脑以旧配置覆盖别人刚保存的用途。

## 默认打印版式与预览

单据编辑、预览和业务打印共用 `StandardDocument.tsx` 的字段及明细表。出厂样式由 `printStyle` 标记，旧模板继续识别原有字段。预览包含全部商品，编辑时的示例行数不限制打印。切换 A4、A5 或 A6 时，出厂模板按目标纸张生成，手调模板从最近一次编辑的布局缩放字段、表格列宽、行高及字号。自定义标题沿用输入文字，出厂标题随采购收货和两类退货单切换，保留已取消标记。“恢复默认布局”在当前纸张上重建元素，可撤销，保存后才写入模板。

新建时直接显示完整的同类出厂布局，不依赖预览数据。切换类型只对未保存的新模板开放。纸张预设和手工尺寸共用换纸逻辑，每次换纸可撤销、重做。点击或拖入字段时按当前纸面限制宽高与位置。每张单据只放一张商品明细表，删除后可重新插入。仅缩放视图时毫米坐标不变。标签等待当前内容点阵绘制成功后才能保存，失败时可重新绘制。空白单据、仅有装饰的单据和空白标签均不可保存。

保存期间锁定编辑操作，成功后以提交内容和服务端返回的版本为准。新建成功后关闭新建工作区，当前仍在该页时进入新模板。后台刷新不改写本地编辑，版本冲突时保留现场，用户确认并成功重新读取后才放弃本地修改。业务打印分别显示加载失败、没有模板和模板异常，读取时或无可用版式时禁用打印。

销售单没有收货资料时预留手写线。采购单按基本单位显示已存换算单价，金额仍按分显示。单据日期取 `createdAt`，预计到货单独取 `expectedDate`。收货复用采购版式，日期下方的业务资料使用来源采购单号，备注只取本单 `remark`。应到数量取 `orderedQty`，不显示单价和金额。销售退货、采购退货须读取该单详情后打印，核对单据归属和查看权限，不能直接拿列表摘要拼空明细。标准单据的文本框沿用打印前的实际尺寸测量。

单据字段列表按各类业务的字段提供选项，保留仓库和打印日期供内部版式使用。设置中的单据类型只有销售、采购和退货，类型 4 已停用，七类标签沿用原编号。已有自定义列可保留或移除，新增单据列限系统支持的字段。单据模板编辑器使用极序横版标识和虚构的公司、客户、供应商、经办人、仓库、收货信息与备注。编辑器不查询企业抬头或企业 Logo。已有权限的单据保留来源、类型、日期、金额和商品明细，隐藏行备注，缺少的明细不补示例。没有来源时，已有字段可用通用长短品名预览。示例内容只在模板画布内显示，保存只包含布局。热敏标签保持原有取数方式。

业务打印时，默认 A4 订单在左侧列出标题、单号、日期，右侧按公司资料显示等比例 Logo、企业全称、联系信息和地址。空资料不填示例值。发货清单使用相同的抬头，数量只跟随具体商品，联系方式读取发货方资料。客户资料、批次标题和箱头均不打印仓库。除原图外单据使用灰阶。保存公司资料后刷新打印抬头和发货清单，上传标识后刷新图片。预览关闭、切换模板或切换发货批次会取消仍在等图片解码的打印请求。

默认销售订单的制单人取订单记录的 `operatorName`，打印时沿用 `operator` 字段。标有 `labelStyle: 'inline'` 的单据文字使用白底、等宽标签列，未标记的历史字段保持原样。默认销售单和退货单的往来单位独占整行，采购和收货保留入库仓库。备注独占与明细同宽的一行且下边紧贴明细时，打印和预览可随文字增高，空白时收起。移开、缩窄或与其它字段并排时保留画布坐标。

桌面端仅在 `@media screen` 下限制根节点高度并隐藏外层滚动条，打印时允许长订单和发货清单自然分页。`printPaper.ts` 统一处理纸张边距。新建单据上下预留 10 和 14 mm，无边距的旧单据仍为上下各 8 mm。编辑器与未保存保护使用同一份载入值。长明细重复列名，完整且与正文分开的 A4 抬头在每页重复。默认销售订单的制单人随抬头重复，收货信息和备注只在明细前展示一次，末行后仅有金额汇总。其他出厂单据也不预置签字栏，保留旧版和手工设置的签字字段。支持 CSS 页边框的打印引擎在每页标出单号、第几页和总页数。自定义版式若抬头与正文交叉，不强行复制抬头。

发货清单分箱列明每个商品和本箱数量，不再显示反查开关和对照表。箱号、箱码和列名按箱随明细分页，未发货明细独立重复表名和列名。勾选项改变时，签收栏跟随实际显示的最后一张表，和末行一起打印一次。箱内明细允许跨页，避免整箱被推到下一页。

热敏标签的预览和保存共用同一纸型。58、75、80 mm 预设写回对应纸型，画布中的毫米宽高继续决定实际尺寸。

## 分区打印交互

货架页在当前仓选择区域，区域管理提供新增、改名和启停。打印机管理页按所属电脑显示同名设备，每台设备按用途分别选择覆盖区域。管理员点击绑定时才自动准备本机身份，正常复用已保存的信息。未绑定电脑登录保持静默，已有绑定失效才显示重新绑定入口说明。PDA 不增加选区或选打印机操作，原始库存条码请求只提交用途和作业仓。

## 删除已停用的 PDA

设备列表的「有效登录凭证」统计未撤销且未到期的设备会话。作业员已退出或终端离线时仍可能有记录，不能据此推算在线人数。改绑仓库会撤销旧会话，PDA 随后按设备和账号权限重新核对作业仓库。同仓恢复可能自动完成，不能承诺账号会立即退出或必须重新登录。停用会禁止继续作业。重置密钥需用新二维码重新绑定。绑定页手输的二维码内容含密钥，输入时遮挡，提交时清空，即使绑定失败也不回填。商品等普通条码仍保留原有的手输纠错行为。

在「系统 → PDA 设备」中，只有具备设备管理权限的账号能看到已停用设备的「更多操作 → 删除」。确认框显示设备名称和设备码。取消不提交，确认后刷新当前筛选结果。已删除设备需要重新登记才能再次使用。

## 2026-12-12 PDA 数量录入与键盘

- 收货页只有一种商品且可录入时直接显示数量卡。多商品继续保留选择，查验账号仍能查看进度。输入取得焦点或视口缩小时，在可滚动的内容区内露出当前数量和所属标签，保留底部操作栏。使用短视口复测逐箱、等量批量、第二箱和长名称，真机键盘另验。

- 收货、销退收货、拆箱与还原、盘点、期初、其他及报废出库的单个数量框共用 `src/lib/pdaInput.ts`。箱数和只允许整数的商品使用 `inputMode="numeric"`、步长 1。允许小数的商品使用 `inputMode="decimal"`、步长 0.01。旧接口缺少数量设置时保留小数输入能力。输入法可能忽略键盘提示，粘贴和提交仍须校验。
- 批量收货、逐箱收货和等量拆箱时，只有正在输入的字段收到回车才会移到同组下一项。末项回车收起键盘。拆箱的逐箱清单保留文本值，支持空格、中文或英文逗号粘贴，用“下一箱”或回车分隔，不触发业务提交。散件盒清点弹窗沿用回车确认本盒的交互。
- 账号、商品码、库位码和手输条码可输入字母。登录时账号回车切到密码，检索框提示搜索。手输条码时，输入法选词和按住回车不会重复触发扫码。自动刷新、打开作业页或硬件扫码都不抢焦点。
- 其他及报废出库允许清空扣减量并重新填写。空值、非正数、小数位不合规、超箱内余量或合计超单据行应出量时，保留原输入并提示原因，修正或移除该箱后再继续扫码和确认。

## 2026-12-12 PDA 同仓查看与小屏作业提示

- 收货和上架分别检查岗位资格。工作台常用作业和分类共用同一套入口名称，按路径保留个人排序。分类预览按单个作业名称换行，避免在小屏上拆散同一项。没有现场作业资格时，工作台和作业页共用简短标题“未授予库房现场作业资格”，在 320 像素宽度下检查整行可读。按商品拣货时，订单明细在标题与扫码栏之间独立滚动，键盘移入某行仅用于查看，按下或点击后才选为当前订单。只有查看权限时使用进度名称。盘点按扫码、提交、审批或查看使用对应标题。列表、详情和可访问名称按当前步骤显示动作或查看进度。查验员仍可查看销售退货商品的应退、实收和质检数，不显示数量输入和提交确认。放行已有打印任务按 `PRINT_RELEASE_PERMISSIONS` 单独检查，批次、权限或登录会话变化后停止旧放行流程。
- 小屏优先保留任务号、步骤和当前扫码对象。作废、编辑常用、震动开关和失败后的重试按实际可点范围检查，目标至少 44 × 44 CSS 像素。不可用按钮仍要能读清未满足的条件，保持原生禁用状态。

- 工作台分组收起时允许入口摘要按屏宽换行。复核员的权限说明和服务端提示统一使用“拣货批次”。

- 出库工作台按实际岗位显示操作入口或进度入口。复核员默认进入复核确认，拣货列表只提供查看进度。普通仓员可查看复核和装箱进度，不能扫码复核、自动建箱或修改箱子。系统管理员可操作全部步骤。ERP 权限页禁止勾选冲突权限，整组全选也会跳过。

- 同仓人员可以切换商品，查看采购收货的应收、已收、待收和单据进度。只有具备收货执行权限时才显示逐箱录入、批量填充和提交区。空白、箱数不完整、非法数量和超收在操作前给出原因，有效时显示本次总量与单位。重复收货仍走原确认和请求键流程。
- 商品和库位仅在盘点中（状态 1）且有录入权限时可修改。同一阶段轮询保留本机输入与打开时的版本依据。送审或驳回后回到本单明细列表，关闭旧录入和确认弹窗。待审（4）与已批（5）的数量只读，原扫码请求仍可查回执，不再重发。待审时有审批权的人员可在 PDA 确认或驳回。送审版本变化时关闭旧审批框。已批后有落账权限且没有未决请求时可执行落账。
- 商品、库位和盘盈提交在等本机锁或重试查回执时遇到送审，停止本次发送。对已经发出的请求，同一作业人员在原设备、原仓、原单继续接收结果。首次提交的明确拒绝即使晚于批准也能解除该笔阻断。只读页面保留失败或断网原因，不提示重新提交。网络中断、查无记录或重试被拒仍保留原键，恢复联网后核对原结果，查明前不可落账。
- 只读查看随查询刷新已保存的扫码记录，商品实盘和差异以正式实盘数为准。尚无实盘值时显示“待盘”和“待核”，明确提交的 0 仍显示 0。只读查看返回列表不提示丢弃草稿。
- 盘点由 `stockcheck-versions.ts` 区分空记录、整品零盘与逐箱版本，`useStockcheckDraft.ts` 按服务器和登录代次、账号、设备绑定、作业仓与盘点单隔离本机编辑。同设备同仓正常换票保持作业上下文。切仓、换账号、改服务或明确撤权后不恢复旧草稿。草稿仅存页面内存，不能承诺退出、强制结束或会话过期后还能恢复未提交内容。
- 按库位抽盘时，按商品扫码、按库位扫码和盘盈登记都限制在本单所选库位内。库位显示「已核对」也包含确认过的空位。商品在多个库位有货时，未核对齐前显示待盘，不能提审。没有登记库位的条码可现场实扫或按商品整组核对。拣货占用时提示刷新核对，暂停该商品及关联库位的提交，暂缓整单送审或落账，不在锁箱数量上预告盘亏。
- ERP 刷新某商品账面后，该商品和本单所有库位的旧版本均失效。空位也可能有串位货，整仓或按商品建单时，现场扫码进入列表外的库位使用详情返回的 `emptyLocationVersion`。冲突后重新核对时取最新版本。
- 库位草稿同时保存打开时各商品的 `countedLocationIds`，只包含本单当前可见的已核对位置，0 表示无库位的原箱已按商品核对。串位箱优先沿用原箱扫码版本。原箱没有扫码行且账面位置已核对时，冲突页显示“原箱已盘零”，重新确认后带 `expectedScanVersion: 'zero'`。后续登记盘盈仍保留原箱的盘零依据。
- 服务端发现盘点版本冲突时保留本机数量，冻结扫码及提交，核对已保存和本机的条码、数量与所在库位。「载入最新」采用已保存的整组结果。「继续本机」保留本机修改和主动移除，未改行和同事新增行沿用已保存内容。两者都不会自动重提，再写时带核对时的版本。读取失败可重新读取。
- 盘盈建标与两种扫码共用同单提交限制。点击确认后先保存请求键、明细和原始内容。响应中断或刷新后按原键查回执，核对单号、明细、库位、数量和条码。查无回执时，按原内容重试前重新读取盘点单，核实作业仓和服务端的 `supportsSurplusReceipts` 标记。旧服务端缺少该标记时暂停建标和重发，仍可核对原结果及使用其他盘点功能。七天保留期届满前两分钟停止重发。另有实物需要登记时，先确认上一次结果，再新建一次登记。
- 新版盘盈原始记录和本机指纹包含 `surplusRequestVersion: 1`。首次登记和重试都把表单放在 `payload` 内，旧服务会拒绝该格式。没有版本的平铺未决记录仍按原指纹查询，升级后即使支持盘盈回执也不提供重发。
- 按库位登记盘盈时，读取全部可选商品的数量精度，即使还未扫码也按所选商品校验。单箱数量上限为 9999999999.99，备注最多 300 字。若原样重试被业务校验拒绝，按原键复查，确认失败后才允许改正内容重新登记。查无回执、权限变化、原键冲突或结果不明时保留待确认记录。
- 盘盈建标后，详情刷新前保留返回的打印任务和提交时的商品、库位。按库位打印只汇总该库位，按商品打印汇总该商品各库位，同一任务在本次选择中只出现一次。
- 商品和库位录入共用提交阻断。回执未明时暂停录入、盘盈建标与复扫、申请审批和落账，查询按原账号、服务器、设备与作业仓核实，还要核对盘点单和明细或库位。旧仓、旧设备的未决记录在全局待确认页隐藏原内容与操作，查回原结果或重试不能清掉别人的记录。只读用户仍可查看与返回。
- 历史版本缺少设备和仓库归属的记录不自动查询或重发。受阻页与待确认页使用同一匿名核对码，供人工核实后逐条清除。清除按当前记录的完整归属及原键匹配，写入失败仍保留记录。已记录归属的操作不能借此跨仓清除。
- 商品盘点未扫条码且没有盘盈建标记录时先显示“核对零实盘”，有账面条码时列出未扫数量、账面量及盘亏影响。提交前仍需二次确认。建标说明留在按钮外。
- 拆整件及拆出散件盒提示整件库存码（I），还原整件提示散件盒码（B）。工作台和拆合入口只说明待确认条码的数量及查看入口，清单根据待打印任务与执行权限提供打印或扫码动作。查货底栏简写，正文保留完整码型帮助。
- 手输确认与取消、报缺、收货快捷操作、期初登记缺失等目标点击区至少 44 × 44 CSS 像素。浅底和深底上的待拣、待上架、数量与单位使用高对比文字色。禁用按钮同时表达原因时使用可读的中性底色和文字。
- 工作台与列表使用“改单截停”，详情按作业内容显示“改单归还”或“改单拆箱”。返回目标为“改单列表”或“上架列表”。仓库仍只反馈能否截停，ERP 负责最终决定。
- 拣货退回和改单归还共用 `PdaReturnContainerInfo`。缺品号时直接列出商品名，缺单位时提示核对。套内配件的本任务应归还量与条码账面量分列显示。

## 2026-12-12 PDA 商品扫码绑货架与库存查询「按商品找货」联动

- **新增 PDA「商品绑货架」（`/pda/rack-binding`，`frontend/src/pages/pda/rack-binding.tsx`）**：收纳在工作台「更多功能」区，路由挂 `PdaRoutePermission`（`mode="any"` 放行货架/库位查看、更新或移库权限）。采用 `PdaFlowSteps` 两步扫码流：① 扫货架码（`H…`/`RCK…`/编码）或库位码（`R…`/编码）锁定本仓位置并展示该位置已绑商品清单；② 连续扫商品条码（`P…`/商品条码/货号）或同仓库存箱码（`I…`/`B…`）即刻绑定（支持开启「新扫商品直接设为主位」、单条切换主位与 `PdaDialog` 二次确认解绑）；无写权限时自动收拢为同仓只读视图。
- **升级 PDA「库存查询」（`/pda/inventory-query`，`frontend/src/pages/pda/inventory-query.tsx`）**：顶部通过 `PdaSegmentedControl` 提供「扫码查货 / 按商品找货」切换（严格不设 `autoFocus`）。扫码模式支持库存码（`I…`/`B…`，结果卡附显商品绑定货架）、库位码（`R…`）、货架码（`H…`/`RCK…`，展示该货架已绑商品与在库容器）及商品条码（`P…`）一码自动分流；「按商品找货」支持输入品号/名称/货号或扫码检索，展示本仓绑定主/备选货架与库位（零库存亦可见）、总在库/可拣/锁定三联汇总及实际容器分布，持写权限者可一键跳转 `/pda/rack-binding` 管理绑定。
- **双账号/双设备协同拣货进度同步（`task.tsx`、`picking-sku.tsx`、`picking.tsx`、`warehouse-tasks.query.js`）**：`warehouse-tasks.query.js` 的 `findById` 在既有 `checkBarcodes` 查询中顺带返回 `pickerName` 与 `pickedAt`（零额外 SQL）；`/pda/task/:id` 以 `task.items` 为实时已拣/剩余/进度条事实源合入推荐明细，在拣货中按 5s 轮询 `getTaskByIdApi`（`getPickSuggestionsApi` 15s 兜底轮询 + 任务已拣指纹变更立即触发 `refetchSug()`），商品卡直接展示已拣箱码及扫码人，遇到扫码冲突/余量不足立即重读任务与推荐；一旦任务已离开拣货状态（如同事扫完末箱进入「待分拣」），立即隐藏旧商品卡与扫码槽并展示下一阶段交接入口；`/pda/picking/sku/:productId` 提升至 5s 轮询且扫码报错即刻重读，`/pda/picking` 双列表提升至 10s 轮询并补齐 `refetchOnWindowFocus` / `refetchOnReconnect`。
- **分拣排队与重试**。分拣页持续展示无格任务。仅在线且拥有分拣执行权限的作业员在分拣模式、同仓同时存在空格和等待任务时触发补分。只读或复核模式不发起补分。失败保留排队信息和提示，点刷新或下一轮 15 秒轮询可重试。队列未变且结果未知时沿用原键，成功后的自刷新不重复写同一队列。
- **拆合与散件盒拆分为两个独立页面**：将原 `/pda/plastic-box` 拆分为「整件拆合」（新增 `/pda/case-ops`，含整件拆成多小箱、多箱合并整件及待确认新条码）与「散件盒」（沿用 `/pda/plastic-box`，含整件放入盒、盒还原整件、整件拆出散件盒、待补散件盒提醒及待确认新条码），共用 `PdaContainerOpsShell.tsx`，工作台「库内作业」分区拆为「整件拆合」与「散件盒」两个独立入口。
- **全 PDA 统一顶栏下方区域、移除贴顶灰底补充条、冗余进度占位卡与多余双层 tab**：移除全站 8 个单据详情页（`pack.tsx`、`adjustment.tsx`、`cancel-return.tsx`、`sale-return-putaway.tsx`、`sale-return-receive.tsx`、`stockcheck.tsx`、`transfer-in.tsx`、`transfer-out.tsx`）紧贴 `PdaHeader` 的通栏 `bg-muted/40 border-b` 灰底条与 `SortCheckPanel.tsx` 通栏灰底进度条，统一将上下文信息收口为正文首张轻量圆角卡片（`stockcheck.tsx` 并入实盘/账面概览卡首行）；删除退货上架（`sale-return-putaway.tsx`）与扫码上架（`putaway.tsx`）中部冗余的大卡片式进度条占位，统一复用 `PdaHeader` 内置细进度条并保持 `PdaFlowSteps` 紧贴顶栏下方；消除全站一页双层 tab 与已完成历史 tab——`stockcheck.tsx` 删去二层「待盘 / 已盘 / 全部」tab（默认只展示待盘，已盘收进底部默认折叠条供重扫）、`SortCheckPanel.tsx` 删去二层「全部 / 未确认 / 已确认」筛选 tab（默认只展示未确认，已确认默认折叠）、`purchase-return.tsx` 删去「已出库」历史 tab 仅留「待拣货 / 待出库」、`split.tsx` 在 `?target=cases` 下隐藏方向切换 tab 避免与录入方式 tab 叠放；移除 `ship.tsx` 有待出库退货任务时正文顶部的两行灰字扫码引导；统一 `settings.tsx` 选项切换字号为 `text-sm font-semibold`（与 `PdaSegmentedControl` 一致）。
- **精简 PDA 工作台、设备绑定、收货登记、扫码上架与出库确认页**：移除工作台（`frontend/src/pages/pda/index.tsx`）顶部冗余的「待办任务」横向汇总卡片（保留各作业图标右上角实时待办红点角标）；移除设备绑定页（`frontend/src/pages/pda/bind.tsx`）正文里重复的「输入设备码与密钥」卡片，统一收口到底栏「扫描绑定二维码 / 输入二维码内容」；移除采购收货页（`frontend/src/pages/pda/receive.tsx`）底栏可选商品扫码核对框，底栏专注收货提交操作；移除扫码上架页（`frontend/src/pages/pda/putaway.tsx`）第一步中与步骤条/底栏重复的「扫描库存条码」操作提示卡片；移除散件盒放货页（`frontend/src/pages/pda/fill.tsx`）中与顶部 `PdaFlowSteps` 重复的「当前步骤」文字提示；对齐拆分结果核对页（`frontend/src/pages/pda/split-recovery.tsx`）空态布局与 `pending-requests.tsx` 一致（操作按钮内置于 `PdaEmptyCard`、补齐副文案与 `px-4 py-4` 正文容器）；精简出库确认页（`frontend/src/pages/pda/ship.tsx`）为紧凑单据摘要（含「切换」按钮，去除底栏重复单号行）、合并「逐箱核对进度」与「逐箱核对清单」为单卡、移除 `PdaShipPhotoCapture.tsx` 冗长说明文案（保留强制至少 1 张留证照规则）。
- **升级 PDA 扫码上架推荐提示（`putawayFlow.ts`、`putaway.tsx`）**：推荐卡片展示推荐来源徽标（`绑定主库位` / `绑定主货架 …` / `备选绑定` / `同商品在库库位` / `本仓空库位`），偏离二次确认文案附带来源说明；若商品已绑货架但该货架下尚无启用库位，显式给出提醒并回落至备选推荐。

## 2026-12-10 岗位职责隔离前端收口（下架 ERP 仓库发货、改单 1A、期初审批与 2B 资格门）

- **彻底下架 ERP `/warehouse-shipping`**：删除 `frontend/src/pages/warehouse-shipping/` 及路由与测试引用，受 `tests/inventory-pda-boundary-contract.test.js` 机械守卫防回流。
- **2B 库房现场作业资格前端门控与工作台分类收纳**：`usePdaRole.ts` 放行系统管理员（`roleId === 1`）在 ERP 与 PDA 的最大权限；其他岗位的实物作业权限强制校验 `permissions.includes(PERMISSIONS.PDA_WAREHOUSE_EXECUTE)`。只读库存查询及同时具备 `stockcheck.view` 和 `stockcheck.approve` 的盘点审批可在没有现场资格时使用。工作台与 `PdaRoutePermission` 均禁止这类人员进入实物作业。PDA 工作台（`pages/pda/index.tsx`）采用「常用作业（默认 6 项主链，支持按当前账号在 `localStorage` `pda_home_pinned_ops_v1:<userId>` 自定义移入/移出与恢复默认）+ 4 大业务类折叠收纳（入库作业 / 出库作业 / 库内作业 / 特殊与系统，带汇总待办红点与子项预览）」结构，统一 4 字清晰命名与独立图标。已绑定且有待办时，作业入口显示各自的待办角标，折叠分类显示合计角标，顶部不再重复列出待办。工作台与路由同步切换至拆分后的执行权限（`stock.outbound.execute`、`inbound.order.void_execute`、`stock.init.execute`），PDA 盘点详情确认和驳回按 `stockcheck.approve` 控制。
- **共用 PDA 的登记和选仓**。ERP 登记时必须明确选择所属仓库。拥有设备管理权限且数据范围不限仓的账号可在登记或编辑时选择「不限仓作业」。共用设备绑定或登录时，单仓自动进入，多仓在绑定页或工作台选择作业仓。没有可用仓库时保留设备凭据，允许刷新。确认前不加载作业页和待办。多仓账号点击工作台原有的仓库图标或仓名即可切仓，不另加按钮或提示。切换后清理原仓查询与打印机缓存，按新仓加载待办和打印机。换班退出后，下一位操作员按自己的账号范围重新选仓。
- **改单 1A 与期初核实审批交互**：PDA `adjustment.tsx` 移除「同意修改 / 拒绝」，改为「可截停，回报 ERP」与「无法截停（必填原因）」；ERP `SaleAdjustmentRequestBanner.tsx` 承接状态 `1 / 5 / 6` 展示 PDA 现场回报并在状态 `5` 提供「确认改单生效」、在 `1/5/6` 提供「终止改单并恢复原任务」。PDA `stock-init.tsx` 展开 `bookContainers` 逐箱清单并提供「登记缺失」弹窗与「提交 ERP 差异确认（`1/2 → 5`）」「执行期初核实落账（`6 → 3`）」；ERP `inventory/index.tsx` 挂载 `StockInitApprovalDialog.tsx`（「期初待确认」入口）承接批次差异审批与驳回重核。

## 2026-12-09 PDA 新增 4 大作业入口与 ERP 边界收口（`codex/inventory-pda-boundary`）

- **PDA 工作台新增 4 个一级作业页与待办角标**：
  - `/pda/purchase-return`（「采购退货」，角标 `purchaseReturn`）：专用采购退货出库待核队列，支持多箱持久化逐箱核对（`已核 X / 应核 Y`）与发货拍照。
  - `/pda/misc-outbound`（「其他报废出库」，角标 `miscOutbound`）：双页签聚合其他出库申请与已批准报废单，扫描实际来源库存条码并填写实扣量后提交落账。
  - `/pda/inbound-void`（「收货撤回」，角标 `inboundVoid`）：展示 ERP 已发起待撤回的收货单，分区列出未上架与已上架全部库存条码，全箱逐一扫码核实后解锁撤回按钮。
  - `/pda/stock-init`（「期初核实」，角标 `stockInit`）：承接 ERP 上传的期初导入暂存批，按商品扫码确认已有箱码或选库位建新标并复扫确认，全项核实后点击落账。
- **已有 PDA 与 ERP 页面边界收敛**：
  - PDA `/pda/stockcheck/:id` 支持盘盈新建条码和复扫，现场提交审批（`1→4`），有权人员在 PDA 确认（`4→5`）或驳回（`4→1`），作业人员执行落账（`5→2`）。`/pda/transfer-in/:id` 增加在途未到货「登记差异」表单、待审批锁定提示及「确认执行运输损耗核销」入口。
  - ERP 端彻底移除直改物理库存按钮：散件盒页移除「还原整件」按钮（保留历史恢复回执查询）；库存页「出库」改为「其他出库申请」；报废详情移除「执行报废」并提示转 PDA 执行；电脑盘点管理只编制、下发任务和查看正式记录；调拨列表将「异常了结」收窄为纯无在途「短发结案」，并对 `discrepancyStatus = 1` 增加「批准到货差异 / 驳回到货差异」操作。
  - 前端所有已收口至 `pdaOnly` 的 API（移库、拆分、拆小箱、合箱、确认新条码、散件盒装货/还原、报废执行、收货撤回核验/执行、盘点提交、期初核实、调拨差异登记/执行）均强制静态声明 `'X-Client': 'pda'`，受 `tests/pda-only-client-header.test.js` 机械守卫；PDA 端登录（`useAuth.ts` 在 `/pda/login` 或 `IS_CAPACITOR_PDA`）同步附带 `'X-Client': 'pda'`，使后端为 PDA 登录签发 `clientType: 'pda'` JWT。
  - **PDA 同仓只读视图、嵌入式写按钮收拢与多 PDA 直接接续**：具备查看权限的同仓人员可只读打开收货/上架/拣货/分拣复核/打包/出库/盘点/期初/调拨/退货/改单/其他报废出库/收货撤回及 `/pda/plastic-box`（仅展示待确认新条码与待补散件盒只读提醒，隐藏拆合写入口与确认底栏；无 `pda.warehouse.execute` 的非库房岗位不可见，系统管理员（`roleId === 1`）拥有最大权限）；各只读页统一经 `usePdaWriteAccess` 收拢底栏及行内写按钮（拣货页 `报缺/破损` 与 `去拆箱/去补散件盒`、出库页退货「确认出库」与留证照片上传/删除、调拨入库页差异登记与损耗核销、改单列表「可截停/无法截停」），打包页自动建箱前先验 `canPack`。盘点（`stockcheck.tsx`，按商品与按库位均基于正式表 `scans` 直接提交并携带 `expectedFormalVersion` 并发保护，409 `FORMAL_SCANS_CHANGED` 时自动刷新最新正式清单）、其他/报废出库（`misc-outbound.tsx`）与期初核实（`stock-init.tsx`，漂移退回原箱不预填已扫核实、仅展示上次参考且须重扫/重登缺失带 `reverified: true`）均直接走正式表与定时轮询接续，不再引入额外云端暂存或离线队列层；分拣页（`sort.tsx`）不再按 `?taskId=` 锁定单任务（仅 `?mode=check&taskId=` 用于复核确认选单），采购退货队列（`purchase-return.tsx`）统一使用「待出库 / 逐箱出库」文案。

## 2026-12-09 PDA 按商品拣货、分拣格明细与多小箱拆箱（`codex/fix-pda-webview-color-mix-fallback`）

- **按商品拣货、常驻取货位置信息与已拣齐行优雅退出**：`/pda/picking` 商品列表点击商品直接进入 `/pda/picking/sku/:productId`（`GET /api/warehouse-tasks/my-sku/:productId`），按商品跨订单连续扫码落账并在整单拣齐时自动推进；扫码后在对应订单行内醒目展示「本次取货」数量（含塑料盒取货码/原盒余量/打印状态），该行全部拣齐时先暂留原位防忘记拿货数量，待点击其他待拣订单行或继续扫码时以平滑折叠渐隐动画优雅退出（不常驻堆积已完结订单）；`/pda/task/:id` 与 `/pda/picking/sku/:productId` 通过 `PdaLocationSuggestions.tsx` 常驻展示「取货位置」「塑料盒数量（无塑料盒默认不显示）」「整件数量（按单张标签余量聚合为 `N箱×M单位`，如 `2箱×20盒`）」（`planPickSuggestions` 输出完整 `locationSummaries` 不受条数上限截断），并在扫码前拦截余量大于待拣量的普通大箱。
- **分拣复核同页协同与分拣格明细（`/pda/sort`、`/pda/sort/bin/:binId`）**：PDA 工作台将「订单分拣」与「复核任务」整合为单一主入口「分拣复核」（角标汇总 `sorting + checking`，入口按分拣格或任务查看及相关作业权限开放，分拣入格与复核确认分别校验执行权，保留独立「打包作业」与「出库确认」）；`/pda/sort` 顶部提供「分拣入格 / 复核确认」分段切换（`?mode=check`），分拣格按拣货进度三色区分（已拣完绿色、拣货中黄色、未开始淡红色、空闲白色），点击占用分拣格进入 `/pda/sort/bin/:binId`（`GET /api/sorting-bins/:id/detail`）查看未取货明细、已拿货未入格明细（含拣货人）及已放入分拣格明细；拣货员放格完毕后任务进入「待复核（4）」，复核员在「复核确认」模式（`SortCheckPanel.tsx`）扫码/点选分拣格并逐件再扫箱码/取货码确认商品无误，全部扫完后自动推进至「待打包（5）」并展示「去打包装箱」交接。
- **整件拆合与散件盒作业分组重构（`/pda/plastic-box`）**：工作台入口与页头统一为「拆合与散件盒」，页面拆为两大分组——「整件拆合（不依赖散件盒）」收录「整件拆成多小箱（`POST /api/inventory/containers/:id/split-cases`，大箱 I → 多小箱 I）」与新增的「多箱合并整件（`POST /api/inventory/containers/merge-cases`，`merge-cases.tsx`，多箱 I → 1 整件 I，自动继承首箱库位、清空原箱并生成待手动打印的新整件条码）」；「散件盒作业（B 码复用盒）」收录「整件放入盒」「盒还原整件」「整件拆出散件盒」，全部 5 张卡片重构为带图标徽章、条码流向胶囊与通俗中文说明的统一样式。
- **全站手动点击打印、拆合新条码扫码确认闭环与旧条码即时无识别**：
  - **手动打印（`STATUS.AWAITING_PRINT = 4`）**：全部原自动触发的标签/面单打印改为以 `manualHold: true` 生成「待手动打印」任务，须在 PDA 点击 `PdaManualPrintButton` 调用 `POST /api/print-jobs/release` 才真正进入打印队列；漏点打印时可在 ERP「补打中心」筛选「待手动打印」一键补打（迁移 `325_print_jobs_awaiting_print.sql`）。
  - **旧条码即时失效无识别**：拆箱/拆出散件盒/合箱后原整件 `I` 条码立即清空（`status = EMPTY`），部分拆箱余量自动换发全新余量 `I` 条码（`isRemainder: true`）并继承原库位；全后端扫码入口（库存查询、拆合、移库、盘点、调拨、拣货/分拣/复核/打包、库位推荐、退货上架）统一通过 `isInvalidatedOldContainer` 将已作废/已拒收以及非散件盒的已清空旧条码判为 `404 BARCODE_UNRECOGNIZED`（可复用空散件盒 `B` 保持可扫以重新装货）。
  - **新条码扫码确认生效闭环**：拆箱、合箱、盒还原整件、整件拆出新散件盒生成的新条码一律以 `PENDING_PUTAWAY (4)` 落库（确认前不可被拣货、移库、调拨或再次拆分），拆合页统一挂载 `PdaNewBarcodeConfirmCard` + 底部 `PdaNewBarcodeConfirmBottomBar`（复用 `useNewBarcodeConfirm`）引导操作员先手动打印贴标，再在屏幕最底部扫码槽逐一扫描新条码调用 `POST /api/inventory/containers/confirm-barcode` 置为 `ACTIVE (1)` 并同步库存缓存（锁序 `lockStockDimension` → 锁容器，纳入 `test:inventory-lock-order` 守卫）；中途退出可在 `/pda/plastic-box` 顶部琥珀色提示与「待确认新条码」入口（`GET /api/inventory/containers/pending-confirm`）继续补打与补扫。
  - **PDA 全站扫码槽统一置底**：所有含扫码的 PDA 页面均须保持整页 `flex min-h-screen flex-1 flex-col` 链路（含 `/pda/plastic-box` 内全部 `KeepAliveSection` 子视图），`PdaBottomBar` 内若同时存在提交按钮与 `PdaScanner`，一律将操作按钮置于上方、`PdaScanner` 固定在最底部（已拉齐 `plastic-box`/`fill`/`split`/`merge-cases`/`stockcheck`/`pack`/`ship` 与新条码确认视图）。
  - **PDA 库内移库三步双扫复核（`/pda/move`）**：升级为「① 移前核验（扫商品条码 + 扫齐本次要搬运的全部同商品同仓库存条码 `I…`/`B…`）→ ② 扫目标库位 → ③ 移后复核（搬到位后再复扫一遍商品条码与全部库存条码，扫齐即调用 `POST /api/inventory/containers/batch-move` 单事务原子更新库位）」，新增只读商品条码识别端点 `GET /api/inventory/product-by-barcode/:bc` 并在 `getContainerByBarcode` 补返 `productBarcode`。
  - **PDA 扫码盘点散件盒强制清点输入（`/pda/stockcheck/:id`）**：整件条码（`I…`）仍保持扫码默认预填账面数（少货可改），散件盒条码（`B…` / `containerKind='plastic_box'`）扫码后**禁止预填账面数**，立即弹出「清点散件盒」输入弹窗要求现场清点并手动输入实际数量（空盒显式填 `0`，未填前底栏提交按钮阻断并标出「待清点输入」）；后端 `getScanItems` 补返 `bookLooseBoxCount` / `containerKind` / `locationCode`，`saveItemContainerScans` 对缺少实盘数的散件盒返回 `400 LOOSE_BOX_COUNT_REQUIRED`。
  - **PDA 库存查询精简（`/pda/inventory-query`）**：移除「按商品查库位」页签与顶部切换条，专注「扫描库存条码（`I…` / `B…`）查看在库信息」（后端只读查询端点保持兼容）。
- **2026-12-09 PDA 全链强闭环与防呆加固（P0~P2）**：
  - **手动打印全链覆盖**：补齐 `fill.tsx`（放货后清空状态允许扫空散件盒重新装货）、`adjustment.tsx`（部分退回拆出新码展示 `PdaManualPrintButton`）、`receive.tsx` / `sale-return-receive.tsx`（`awaitingPrintJobIds` 持久待打区 + 跳转上架前未打二次确认）、`task.tsx` / `picking-sku.tsx`（取货标未释放前 `readyToShip` 拦截 `409 PICK_LABELS_AWAITING_PRINT` 并集中补打）、`pack.tsx`（拆分至 `< 1000` 行，封箱后按 `awaitingPrint` 展示手动打印卡、全箱待打时置灰完成打包并 4 秒轮询状态）、`ship.tsx`（直连电子面单透出 `waybillPrintJobIds` 手动打印入口）；`PdaManualPrintButton` 内置按 100 条分片释放，收货/退货批量分箱单次封顶 `<= 100` 箱。
  - **强防呆与误触拦截**：
    - `receive.tsx` 底部新增可选商品扫码核对栏（透传 `scannedBarcode`）、拦截空白箱混入、切换/编辑清空 `duplicateArmed`、自动切下一商品不盲填 `boxFill`、始终保留刷新按钮、「清空」加二次确认；`sale-return-receive.tsx` 扫码拦截已完成商品、接入后端 30s 防重提交二次确认、`全部不合格` 按钮与全拒收提交均加 `PdaDialog` 二次确认。
    - `putaway.tsx` 上架查库位透传 `warehouseId` 拦截跨仓库位、首屏加载时仅校验一次缓存草稿防错箱、默认返回 `/pda/putaway` 且盲扫退货待上架条码自动跳转 `/pda/sale-return/:id/putaway`；`sale-return-putaway.tsx` 失败恢复时同步回滚本地 `done` 状态并拉取最新列表。
    - `sort.tsx` 扫商品码分拣携带 `binCode` 强校验目标格并禁用模糊 `LIKE` 匹配、下线孤立旧页 `check.tsx`（`/pda/check*` 统一重定向至 `/pda/sort?mode=check`），`SortCheckPanel.tsx` 过滤取消/改单挂起任务。
    - `ship.tsx` 逐箱扫描经 `POST /api/packages/:id/verify-ship` 服务端落库 `ship_verified_at`（迁移 `326`）、首扫即拦取消/改单挂起态，退货出库弹窗须明细加载完成并核对锁定库存条码（`I…`）方可解锁确认。
    - `transfer-in.tsx` 首扫即调用 `getContainerByBarcodeApi` 核验在途归属；`stockcheck.tsx` 扫码前置拦截跨仓条码并监听 `pda:hardware-back` 提示未提交盘点；`move.tsx` 三步草稿持久化至 `sessionStorage`、接入 `useCriticalPdaAction` 与 `pda:hardware-back` 逐级回退确认。
    - `pda/index.tsx` 新增 `pendingConfirm` 顶部琥珀色告警横幅直达 `/pda/plastic-box?action=confirm` 及「拆合与散件盒」角标，待确认页显式提示打印失败（`status=3`）条码引导补打；`useNewBarcodeConfirm` 单码确认缩短列表时保留绿色成功提示不闪退。
    - 拆合页（`split.tsx` / `merge-cases.tsx`）不再静默丢弃 `printJobIds`，PDA 默认开启打印标签；`pending-requests.tsx` 同步覆盖 `inventory.batch-move` 与 `/pda/sort?mode=check&taskId=...` 路由。
- **PDA 一级作业页顶栏统一**：全站一级作业入口页（收货订单、扫码上架、拣货任务、分拣复核、打包作业、复核任务、出库确认、调拨执行、销售退货、扫码盘点、拣货退回、改单确认、塑料盒作业、库内移库、库存查询、待确认操作等）统一采用 56px 纯单行居中标题（与工作台入口同名、不塞教学副标题与重复计数，待办计数放正文首行），仅二级单据/详情页保留简短业务主体副标题。
- **PDA 列表严禁滞留已完结任务**：`/pda/inbound` 仅展示 `status IN (1, 2)` 的待收货/收货中单据，收完转 `3（待上架）` 后立即退出收货列表并转入 `/pda/putaway`（工作台 `todo-counts` 同步将 `inbound` 收窄至 `status IN (1,2)` 并新增 `putaway` 角标）；`/pda/picking` 商品列表（`findMyTaskSkuSummary`）只汇总 `picked_qty < required_qty` 的未拣齐商品，某商品全部拣完即退场；`/pda/stockcheck` 列表和 `todo-counts.stockcheck` 统一包含盘点中、待审批、待落账的单据。已扫完未提交与已提交待审批分开显示。
- **PDA 全站任务列表卡片统一与 ERP 备注同步（`PdaTaskListCard.tsx`）**：收货订单、扫码上架、按订单拣货、复核确认（含独立复核页）、打包作业、调拨执行、销售退货、扫码盘点、拣货退回与改单确认共 11 处任务列表卡片统一复用共享组件 `PdaTaskListCard`——整卡可点、右上固定主色操作引导（`去XX →`）、主标题承载客户/供应商/调拨路径、次行统一展示「仓库 · 来源单号/经办人」、凡 ERP 表或接口具备备注字段的模块同步返回并展示「备注：…」行（空值自动隐藏，最长两行截断），中部统一进度汇总与进度条，底栏左置辅助信息、右置纯时间戳（不带「下发于」前缀，不展示单卡商品名摘要行）；同步重构 `sale-return-putaway.tsx`、`stockcheck.tsx` 详情页及 `cancel-return.tsx`、`adjustment.tsx` 详情页（顶栏下方仓库/客户摘要条、结构化待处理清单卡与高亮第二步目标卡，移除 PDA 端冗余的 `PdaHandoffSummary` 交接卡，交接审计留痕仍在 ERP 操作记录可见），并统一为全部 8 处双码配合扫码作业页（`putaway`、`sale-return-putaway`、`transfer-in`、`fill`、`cancel-return`、`adjustment`、`move`、`sort`）接入共享 `PdaFlowSteps` 步骤提示条。
- **全站「塑料盒」统一改称「散件盒」**：ERP 菜单、散件盒管理页、库存/缺货/打印模板/导出、PDA 工作台/拣货位置提示/移库/拆分/盘点以及后端 `AppError`、打印标签标题与导出文件名统一使用「散件盒」（路由、权限码与数据库枚举保持兼容不变），并将「塑料盒」加入 `tests/copy-conventions.test.js` 禁用词守卫防回流（历史 `landing/updates.ts` 版本记录按既定规则豁免）。
- **PDA 全执行链加急标识贯通**：凡任务优先级 `priority === 1`（「加急」），在出库全链路每个环节均醒目标示——拣货商品列表（`findMyTaskSkuSummary` 返回 `hasUrgent` 并置顶排序）与订单列表、按商品拣货订单行与底栏提示、按订单拣货顶栏、分拣格网格角标（「急」）与扫货入格提示卡、分拣格明细、复核确认列表与详情、独立复核页、打包列表与打包详情、出库确认（扫码箱单与退货待出库列表）。

## 2026-12-08 销售履约弹窗、执行期改单横幅与 PDA 出库交互收口（`v0.17.0`）

- **占库与取消占库弹窗精简**：`ReserveAllocationDialog.tsx` 与 `ReleaseAllocationDialog.tsx` 保持宽敞桌面 `fc-form-dialog` 布局（`1220px` / `1120px`），去除顶部冗余统计卡片与行内进度条；占库弹窗新增「占后可用」实时列（低于 0 红色警示、刚好占清琥珀色提示）并保留 `本仓可用` 库存构成悬浮参考，取消占库弹窗直观展示「释后保留 / 释放货值」与逐行 `全释` 快捷按钮。
- **修改收货/物流弹窗与详情状态横幅对齐全站基调**：`DeliveryInfoDialog.tsx` 统一采用 `fc-form-dialog` + `fc-form-dialog-body` + 共用 Radix `<Select>`（`__none__` 哨兵值）与 `<Label>`；`SaleAdjustmentRequestBanner.tsx` 与 `SaleTaskShortageBanner.tsx` 在销售详情页互斥/分阶段呈现并统一 `px-4 py-3` 与语义透明底/内部 `bg-card` 材质。
- **PDA 现场扫码与触控细节收口**：`pda/task.tsx` 修复大箱散拣拦截卡语义色（`destructive` / `destructive-ink`）并清除通用失败框避免多层红框堆叠，报缺弹窗改用 3 格 `min-h-11` 触控分段按钮 + 共用 `<Input>`，最后一扫塑料盒自动进入完成页时保留「本次塑料盒取货码」摘要卡；`pda/adjustment.tsx` 拒绝原因改用共用 `<Textarea>` 并放大快捷原因热区；`pda/sort.tsx` / `check.tsx` / `pack.tsx` 统一扫码引导提示支持整箱码与取货码 `I…` 一码到底；`pda/ship.tsx` 补齐浅底 `text-destructive-ink` 与列表底部留白（`pb-10`）。
- **PDA 360px 宽度基准与旧版 Android WebView（`< Chromium 111`）透明度样式降级兼容**：
  - **360×720（6cm×12cm 1:2）设计基准与本地预览绑定保留**：工业 PDA 全部页面与组件统一以实测可显示区 **6cm×12cm（1:2，对应 360×720 逻辑视口，扣 `px-4` 正文宽 328px）** 为硬性基准。桌面预览视口（`sm:` ≥ 640px）由 `PdaViewportFrame.tsx` 锁定内部 360×720 画布，窗口较矮时整体等比缩放以严格保持 1:2 比例不压扁，并由 `index.css` 的 `.pda-desktop-frame` 令内部 `min-h-screen`/`min-h-dvh` 贴合 720px 外框以保证吸顶/吸底栏对齐（`PdaDialog.tsx` 同步居中限幅 `328×688`）；真机/手机（`< 640px` 或 Capacitor 原生）保持全屏无外框无缩放。`secureStorage.ts` 在仅当 `__DEV_LOCAL_BACKEND__ === true` 的本机浏览器 dev 预览下将 PDA 设备凭据持久化至独立前缀 `localStorage`，使热更新与刷新不丢失绑定（正式构建与连线上后端仍恒为纯内存并自动清理残留键，原生 APK 仍走 Android Keystore）。工作台顶栏（`pda/index.tsx`）仅保留品牌标识与问候/岗位信息；新增 PDA 系统设置页（`/pda/settings`，`pda/settings.tsx`，不挂业务权限与设备绑定门控），入口统一收纳在工作台「更多功能」折叠区内：主页以单张菜单栏收起「外观与显示（点击进入专用二级页切换浅色 / 深色 / 跟随系统）」「扫码提示音与震动（点击进入专用二级页配置基于 `lib/pdaSounds.ts` 高清 DSP 音效引擎与 `store/pdaSoundStore.ts` 持久化的成功/失败各 5 套 600–3200Hz 预设 + 静音、低/中/高三档音量及震动开关，点击选项即自动试播、不设独立试听按钮，已移除旧版 `usePdaFeedback.ts` 低频发闷提示音，二级页支持 `pda:hardware-back` 返回设置主页）」「设备绑定（由系统设置带 `?from=settings` 进入 `/pda/bind` 时返回按钮与实体返回键均回到 `/pda/settings`，其余入口保持返回 `/pda`）」与「检查更新」，外部仅直接暴露「退出登录」按钮，工作台外部不再重复展示上述入口与 PDA 登录页独立明暗切换按钮；同时为 PDA 全站路由（`PdaLayout.tsx` + `PdaPageTransition.tsx`）、登录页（`pda/login.tsx`）、设置二级页与 `PdaDialog.tsx` 统一接入方向感知的 GPU 进入/退出过渡动画（进入右进左退、返回左进右退，过渡期间通过静态无交互退出残影实现真双向滑入滑出，不延迟卸载旧组件树且不残留 `transform` 破坏 `sticky`/`fixed`，自动遵循 `prefers-reduced-motion: reduce`）；同期统一 PDA 细节质感与高频交互：`PdaHeader` 返回按钮改用 Lucide `ChevronLeft` 图标并保留 `sr-only` 前缀兼容，`PdaRefreshButton` 升级 `RefreshCw` 图标与旋转加载反馈并接入各任务列表页 `isFetching`，收货/拣货/上架/复核/打包/调拨/退货/盘点/拣货退回/改单列表页加载态升级为 `PdaListSkeleton` 卡片骨架屏，`PdaEmptyState` 图标统一圆底徽章，`PdaBottomBar` 改用 `bg-card` + 轻顶部微阴影替代重毛玻璃以提升旧机滚动流畅度，`PdaScanner` 订阅 `pda:scan-feedback` 与 `onScan` 结果在扫码成功/失败时同步触发绿/红描边脉冲，并重构为去嵌套边框的一体式底部扫码槽（`rounded-xl` 轻凹槽、左侧图标右上角实时绿点状态徽标、单行聚焦扫码提示、细分割线隔开的无框主色「手动输入」按钮及等宽手输输入框，`ship.tsx` 同步移除底栏重复两行提示文案以腾出作业视口）；工作台顶栏新增只读绑定仓库标识、30s 实时时钟及「更多功能」平滑展开动效；并完成 PDA 跨页一致性收口：`pda/login.tsx` 与 `PdaConnectionGate.tsx` 补齐 `pda-root` 与 `PdaViewportFrame` 主题画幅基座、统一采用扁平 `<Button size="pda">` 与 `rounded-2xl` 卡片；新增共享 `PdaSegmentedControl.tsx` 统一 `inventory-query`/`picking`/`split` 的分段切换外观与 `aria-pressed` 语义；清理 `receive.tsx` 与 `transfer-in.tsx` 残留的 `bg-accent` 为 `bg-primary/10 text-primary`；统一各弹窗底栏按钮 `size="pda"`、收敛零散 `rounded-[6px]`/`rounded-[10px]`/`rounded-3xl` 圆角、拉齐各列表页 `px-4 py-4 space-y-3` 留白与底部安全区、统一 `pack.tsx` 返回文案为 `← 工作台` 及 `receive.tsx` 标题为「收货登记」，并补齐 `putaway.tsx`/`sale-return-receive.tsx` 进度条完成态与 `ship`/`sort`/`transfer-out`/`transfer-in` 刷新加载态；同步拉齐全部 PDA 空白/待扫码页为空态卡视觉规范（`ship`/`move`/`split` 补齐标准 `PdaEmptyCard`，`stockcheck` 补圆底图标、`inbound`/`pack` 补说明文案，`transfer` 全空合并为单张空态卡、单侧空用 `compact`，`inbound`/`picking`/`cancel-return`/`adjustment`/`sort` 空白时隐藏冗余 `0 项` 计数行）；`PdaHeader` 右侧插槽（`max-w-[7.5rem]`）最多承载 1 个紧凑动作或状态标签，打包任务列表（`pack/PackComponents.tsx`）计数与调拨页（`transfer-in.tsx` / `transfer-out.tsx`）调入/调出仓标签移至正文顶部展示，`receive.tsx` 顶栏「去上架」按钮补 `whitespace-nowrap px-2.5`。
  - **旧版 WebView 透明度与视口回退及 UI 收口**：针对工业 PDA 实机 WebView 不支持 CSS `color-mix()`（`< Chromium 111`）与 `dvh`（`< Chromium 108`）的问题，`frontend/postcss.config.js` 在 `@tailwindcss/postcss` 后接入 `frontend/postcss-color-mix-fallback.cjs` 将非 `@supports` 透明度降级声明改写为 Chromium 66+ 原生 `hsl(var(--token) / alpha)` / `rgba(...)`（合并选择器按子选择器单独补精准降级规则，不改变原不透明类与新版 Chromium `@supports` 结果），并在 `frontend/src/index.css` 为手写 `color-mix(in srgb, ...)` 补静态回退底色、新增 `.pda-min-h-viewport`/`.pda-h-viewport`/`.pda-dialog-max-h`（先 `100vh` 后 `100dvh`）替换 PDA 全部孤立 `dvh` 类；守卫 `tests/pda-color-mix-fallback.test.js`（已接入 `npm run test:style-compat`）同时守卫 `color-mix` 降级与无回退 `dvh`。同期完成 PDA 视觉与触控收口：首页出库主链与扫码引导改用 `bg-primary/10 text-primary` 使浅/暗双主题品牌层级一致、打包数量工具条与断网重试/刷新运单按钮均达 `min-h-11` 并支持 360px 折行、日期输入补 `min-w-0`、消除 `text-[11px]` 与内联进度条色值、统一 `inventory-query`/`stockcheck` 页面边距为 `px-4`、`PdaFlash` 提升至 `z-30` 并移除文案中与图标重复的字符 `✓`。

小满确认卡在执行中、回查验证中和结果待核对时均提供“核对原执行结果”。重新打开会话后仍可沿原提案查询。在途保护期内提示稍后再查，旧版误记失败的待核对卡片显示更正后的状态和提示。

## 小满会话和业务操作结果

工作台与随行小满切换会话时，不接收上一会话迟到的消息、提案和恢复结果。长会话保留滚动、焦点、最新输入和待处理卡。重复建议需要明确区分，批量处理后逐项显示真实结果。权限或仓库范围收窄后不在界面保留被遮盖的业务详情与写入按钮。

确认卡区分待确认、结果待核对、已保存待核验和已核验。结果未知时只核原执行。已保存但详情未能核实时只允许重新核验原单。遇到单号矛盾，暂不跳转或导出已保存的单据。旧版盘点草稿卡需确认实际下发结果。

## 2026-12-04 小满左右气泡、设置拆分与个人资料自助编辑

- **小满左右消息气泡**：完整工作台（`AgentWorkspace.tsx`）与随行桌面宠物（`XiaomanDesktopPet.tsx`）统一为左右气泡式布局——左侧为小满头像 + 卡片气泡（含表格或 KPI 块时自动放宽至 `max-w-[92%]`，审批卡左对齐小满列，流式态与落盘态结构一致无跳动），右侧为当前用户气泡 + 共享 `<UserAvatar />`（工作台双侧统一 `size-8` 且右侧气泡支持悬停复制，桌宠内双方消息统一 13px 字号）。
- **系统设置与公司信息拆分**：
  - `/settings/company`（`pages/settings/company/index.tsx`，权限 `settings.view` / `settings.update`）：专职管理企业 Logo（有写权者在查看态即可独立上传并显示更新时间，暗色空态使用主题语义底、仅展示实际图片时套白纸底）、工商/联系/开票等丰富企业资料，以及精简后的业务参数（仅保留 `default_warehouse` 默认仓库选择器与 `price_rate_a/b/c/d` 加价比例与 `money()` ¥100 实时试算）；默认只读、编辑后保存回只读、有未保存改动取消编辑需经 `<ConfirmDialog>` 确认；原单据编号前缀等停用项不再展示。
  - `/settings`（`pages/settings/index.tsx`，所有已登录用户可达、不设业务权限门槛，且不作为零权限账号默认登录落地页）：专职本机系统偏好——浅色/深色/跟随系统主题切换、小满随行悬浮球显示 `<Switch />` 与位置重置（仅 `assistant.use` 可见，与 `XiaomanDesktopPet` 共用 `XIAOMAN_PET_POS_STORAGE_KEY`）、版本与桌面端更新检查，以及经 `workspaceStore.addTab` 登记跳转的「公司信息」快捷入口；`GlobalSearch` 零输入命令面板同步收录「系统设置」与持权「公司信息」入口。
- **个人资料弹窗与共享头像**：`UserMenu` 的「我的信息」升级为遵循 `fc-form-dialog` 规范的可编辑「个人资料」弹窗（点击头像或按钮上传 PNG/JPEG/WebP ≤2MB，移除头像与未保存关闭/取消编辑均经 `<ConfirmDialog>` 确认，编辑态固定底栏承载「取消编辑 / 保存修改」并伴 `<EditModeBadge>` + `<UnsavedBadge>`，错误态与状态标签收口至 `<QueryErrorState compact>` / `<SoftStatusLabel>` / `<Badge>`）；共享 `<UserAvatar />` + `lib/userAvatarCache.ts` 单飞 Blob→ObjectURL 缓存复用于顶栏、个人资料弹窗与小满右侧用户气泡，并在 `performSessionLogout` / `resetSessionForServerSwitch` 统一清理。
- **已出库订单「发货清单（装箱单）」预览、打印与导出**：新增 `components/print/PackingListOverlay.tsx`（Portal 独立 `@media print`、A4/A5 切换、白底黑字纸张画布、箱码条码/验货勾选栏/未发货明细开关与本机偏好记忆、分批下拉筛选及一键导出 Excel）；多批与部分发货按「第一批、第二批、第三批…」分节展示每箱明细并在文末附「未发货明细」，全程不显示价格与金额；入口已覆盖普通销售单详情 ActionBar 与装箱进度 Tab、成套销售单详情、销售订单列表行操作（已出库/部分已出库）与物流运单列表行操作。

## 2026-12-04 PDA 现场作业闭环升级（上架/移库/查库位/打包/复核/告警）

- **扫码上架直达与待上架清单（`/pda/putaway`）**：无单号入口改为展示待上架收货单列表（按 `status=[2,3]` 过滤、支持 30s 轮询与手动刷新），并在底部支持盲扫待上架库存条码（`I…`）直接定位跳转至对应收货单；上架作业页（`/pda/putaway/:id`）同步拉取 `GET /inbound-tasks/:id/containers`，展示本单上架进度条与待上架条码清单。
- **库内移库与按商品查库位（`/pda/move`、`/pda/inventory-query`）**：新增 `/pda/move`（受 `INVENTORY_CONTAINER_MOVE` 权限与后端仓库范围/设备仓守卫，拒绝待上架容器及拣货锁定容器 `CONTAINER_LOCKED`，支持连续扫码将已上架容器调整至同仓新库位）；`/pda/inventory-query` 保留默认「扫条码」模式并新增「按商品查库位」模式（调用扩展后的 `GET /inventory/query-by-product?keyword=...`，仅需 `INVENTORY_VIEW` 权限，按 `scopeFilter` 严格限仓）。
- **复核刷新、打包进度、调拨限状态与统一待确认条**：`/pda/check` 任务列表补齐 `refetchInterval` 与 `PdaRefreshButton`；`/pda/pack` 新增「待装商品进度」折叠卡片（按 SKU 展示已装/待装与剩余件数）；`/pda/transfer` 改为服务端多状态过滤（`status=2,3`，后端 `transfer.controller.js`/`transfer.service.js` 向后兼容单值与逗号分隔多值）；`PdaNetworkBar` 聚合当前站点的普通待确认与拆分待确认计数（`usePdaSplitRecovery`），点击统一进入 `/pda/pending-requests`。

## 2026-12-03 全站浅/暗双主题、组件收口与 ERP/PDA 交互升级

- **浅/暗双主题基座与切换入口**：新增 `frontend/src/store/themeStore.ts`（`light` / `dark` / `system`，默认 `light`，持久化于 `localStorage['flowcube_theme']`），在 `main.tsx` 同步执行 `initTheme()`（不向 `index.html` 注入内联脚本，兼容桌面端 `script-src 'self'` CSP）；`index.css` 恢复 IBM 蓝阶梯度（`--blue-60` 主色 / `--blue-80` 悬停色）并补全 `.dark` 抬升层级与阴影令牌；`desktop-page-samples.css` 放开暗色作用域并将 `.fc-dialog`/`.fc-sheet` 背景改为 `--card` 语义令牌；在「系统设置 › 外观与显示」（本地偏好卡，独立于后端批量保存）、`UserMenu`、登录页与 PDA 首页/登录页均提供切换入口；打印模板纸张画布保持白纸黑字，官网保持独立。
- **硬编码清零与共享组件收口**：小满 2.0 全套组件（`AgentWorkspace`、`HabitsDrawer`、`ApprovalCard`、`AgentBlocks`、`MessageText`、`ToolTracePanel`、`MessageFeedbackBar`、`AgentAuditLogsPanel`、`XiaomanDesktopPet`）全面迁移至语义令牌与共享 `Dialog`/`Sheet`/`ConfirmDialog`/`ReportTable`/`SoftStatusLabel`，删除 1,539 行遗留 `xiaoman.css`，桌宠浮层层级降至 `z-45/46`（低于模态 `z-50`）并支持 `Ctrl/⌘+J` 与键盘开关；全站 17 处手写筛选标签收口至 `<QueryChips>`，7 处手写仓库下拉收口至 `<WarehouseSelect>`，补齐多处 `<QueryErrorState>` 与 `ReportQueryFeedback`。
- **桌面端秩序、无障碍与高频交互**：清理 `TableActionsMenu` 焦点环裁切、可点击 `SoftStatusLabel` 改 `<button>`、固定页脚按钮顺序（危险左置 `mr-auto` / 次要 / 主操作右置）并减少弹窗套弹窗；补齐报表/财务/审批/仓储数值列 `align: 'right'` + `tabular-nums` + 窄屏响应式栅格 + 弹窗表格 `overflow-x-auto`；新增共享 `PeriodPicker`（总账/会计报表/合并报表/凭证/工资）、`useGridKeyboardNav`（销售/采购明细行上下键跳转）、`GlobalSearch` 零输入命令面板（已打开页签 + 切换主题 + 小满入口）、`WorkspaceTabs` 中键关闭与 `Alt+1..9`、`DateRangeQueryBar` 预设高亮与草稿提示、`DataTable` `isFetching` 顶边细进度条、`Button` `loading` 态、权限搜索与分组全选、打印模板点击插入与未保存标记、仪表盘友好宽度标签（`1/4`/`1/2`/`3/4`/`整行`）。
- **PDA 双主题、安全区与现场体验**：`PdaLayout` 移除垂直安全区内边距，由 `PdaHeader`/`PdaNetworkBar` 承接顶部安全区、`PdaBottomBar` 承接底部安全区；`PdaFlash` 默认吸顶展示（内联槽位传 `inline`）；`AppToast` 迁移语义令牌并放大 PDA 关闭按钮至 44px；补齐出库列表/零扫盘点二次确认与 360px 窄屏折行；PDA 首页与角色徽章收敛为语义色系；`PdaScanner` 强化就绪/暂停/手输三态及仅扫码枪标记；收货页顶部任务摘要支持折叠、上架页补齐待上架进度与大号等宽库位、打包页合并重复恢复提示并在全箱完成时将「完成打包并进入待出库」置入底栏，放货/拆分/退货收货主提交动作锚定底栏。
- **第二轮全量补扫加固（打印/基础资料/单据/会计/官网/PDA 共享组件）**：
  - **打印与纸张隔离**：`OrderPrintOverlay`、`LabelRasterPreview` 与打印模板编辑器外框迁至语义双主题，`TemplateRenderer` 及模板纸张画布显式锁定深色墨字（白纸黑字），`OrderPrintOverlay` 补齐 `role="dialog"` / `Escape` / 外部点击关闭；`DesktopPrintClientBridge` 未注册本地打印横幅改为右下角浮层卡片（不再撑出 `100dvh` 桌面壳层）；`PrintPreviewZoomControls` 补全按钮无障碍标签。
  - **选择器、资金与基础组件**：`FinderTable` 统一为 `Space` 选中 / `Enter` 确认并启用 roving `tabIndex`；`CategoryTreeSelect` 与 `CategoryFinder` 支持 `leafOnly=false` 时独立选父分类、打开自动展开已选项祖先并向读屏暴露当前已选名称；`SettlementConfirmDialog` 区分加载/错误/空明细三态；资金/对账/手工应付/跨期补录弹窗补全 `<Label htmlFor>`、响应式栅格与未确认回执提示复用；`Select` 占位色改用 `data-[placeholder]:text-muted-foreground`；`Dialog`/`Sheet`/`AppDialog`/`Popover`/`Button` 补齐 `motion-reduce` 保护；`DatePicker` 包裹内联错误并支持 `ArrowDown` 重开日历；`ContainerDrawer` 与 `DocumentActivityPanel` 收口至共享 `<QueryErrorState>` / `<EmptyState>`。
  - **基础资料、单据与会计页**：`carriers`/`categories`/`kits`/`departments`/`customers`/`suppliers`/`warehouses`/`racks`/`users`/`credit-overrides` 与 `transfer`/`inbound-tasks`/`supplier-refunds`/`sale`/`finance`/`accounting` 统一响应式表单栅格、`tabular-nums` 数值/日期对齐、`<TreeTableName>` / `TableActionsMenu` / `<SoftStatusLabel>` / `<ConfirmDialog>` 复用，消除 `RefundDetailDialog` 嵌套弹窗及 `kits` 表格列跨度错位，并移除废弃的 `warehouse-structure/AppliedFilters.tsx`。
  - **官网与 PDA 共享基座**：官网与预览页修复小满体验球 `#download` 改写 `HashRouter` 的跳转冲突、暗色区焦点环改用浅天蓝 `--lp-sky`、补齐 `<=1024px` 移动端汉堡菜单与 `<=720px` 对比表行内标签、修复移动端小满球溢出裁切并删除废弃 `landing-preview/BusinessStory.tsx`；`PdaCard`/`PdaScanner`/`PdaNetworkBar`/`PdaHeader`/`PdaFlash`/`PdaSplitRecoveryPanel`/`PdaDialog`/`PdaFlowSteps` 与 `bind.tsx` 相机扫码浮层统一 `cn()` 合并、非吸顶状态条、动态顶栏高度测量、安全区、取景框及全量无障碍语义。

## 2026-12-01 PDA 全链路交互、会话与原生层加固

- **布局、安全区与导航返回**：`PdaLayout.tsx` 主容器改为 `overflow-x-clip`（修复全站 `PdaHeader`/`PdaBottomBar` `sticky` 失效），移除浏览器 `popstate` 强制回推占位历史以恢复 PDA 内部页正常返回；`PdaBottomBar` 与 `PdaDialog`、`login.tsx` 补齐 `env(safe-area-inset-bottom)` 安全区；`PdaHardwareBack` 先派发可取消 `pda:hardware-back` 事件，由打开中的 `PdaDialog` 与 `CameraOverlay` 优先消费。工作台（`pages/pda/index.tsx`）新增「换班/退出」二次确认弹窗入口。
- **核心作业页状态与输入修复**：`sale-return-receive.tsx` 与 `stockcheck.tsx` 数量框改用字符串草稿态 + 动态 `inputMode` + `roundQuantity` 精度汇总，修复小数（`0.5`/`1.05`）无法输入及 360px 窄屏挤压；`ship.tsx` 修正包裹状态展示（仅任务 `SHIPPED` 时标「已出库」，打包完成标「已打包」）、支持 `/pda/ship/:id` 深链并修复待确认恢复后 `PdaScanner` 解锁；`pack.tsx` 切换任务路由时清理跨任务选箱状态、为「作废本箱」与 `bind.tsx`「解除绑定」增加 `PdaDialog` 二次确认；`cancel-return.tsx`/`adjustment.tsx` 仅在归还成功或进入待确认时重置当前目标（扫错库位不清空当前条码）；`stockcheck.tsx`/`adjustment.tsx` 补齐路由参数 `key`；`check.tsx`/`pack.tsx`/`cancel-return.tsx`/`adjustment.tsx`/`sale-return-receive.tsx` 扫码回调统一返回 `PdaScanOutcome` 并透传 `busy`。
- **设备授权、防串仓重放与待确认统一恢复**：`pdaDeviceBinding.ts` 新增响应式订阅（`subscribeDeviceBinding`）供 `PdaRoutePermission` 实时感知设备停用；`client.ts` 在 `403 PDA_SESSION_REQUIRED` 换票时，遇设备被停用返回真实 `403 ApiClientError`（不抛 `CanceledError` 触发假待确认），遇仓库变更拒绝静默重放并返回 `403 PDA_WAREHOUSE_CHANGED`；`renewDeviceSession` 仅在明确 `401`/`403` 时清票据、瞬时网络超时保留 7 天票据；`performSessionLogout` 清理设备票据与打印机记忆，`useAuth` 登录后先换设备票据再同步打印机；`useCriticalPdaAction` 将 HTTP `408` 及 `409 REQUEST_IN_PROGRESS` 纳入未确定状态，只读 `confirmPending` 允许同设备跨仓核对结果，全量 11+ 处关键写调用点透传 `captured.config`；新增 `/pda/pending-requests` 待确认操作统一恢复页，顶部黄色横幅可直接点击进入。
- **音效、更新、打印、审计守卫与 Android 原生层**：`usePdaFeedback.ts` 在 `AudioContext` 休眠时自动 `resume()` 并配合 `MainActivity.java` `setMediaPlaybackRequiresUserGesture(false)`；`usePdaUpdate.ts` 恢复原生端启动 3 秒静默检查更新；`pdaRuntime.ts` 为 `checkPdaApiHealth` 增加 5 秒超时、修复 `waitPrintJobTerminal` 状态码提取并为 `POST /print-jobs` 附带 `X-Request-Key`；后端 `POST /scan-logs/error` 与 `POST /scan-logs/undo` 补齐 `pdaOnly`、`pdaSessionRequired()` 与 `assertTaskScope` 校验（前端 `useOfflineScan` 同步携带 `X-Client: pda`）；Android 原生层禁用混合内容（`allowMixedContent: false` / `MIXED_CONTENT_NEVER_ALLOW`），`PdaScanBridgePlugin` 瞬时恢复失败保留 `enabled` 意图下次重试，`PdaAppUpdatePlugin` 下载前清理历史缓存 APK 并在销毁时关闭线程池，`SecureStoragePlugin` 改用同步 `.commit()` 并记录 Keystore 异常日志。

## 2026-11-29 宣传首页重构与默认落地页

- **默认登录落地**：无明确有权来源路径时，ERP 登录优先落地 `/assistant`（小满，校验 `assistant.use`），无权限回退 `/dashboard`（仪表盘），再沿既有注册顺位回落至首个有权页面或 `/no-access`。固定不可关闭首标签仍为 `/dashboard`，仪表盘保持原样。
- **ERP 桌面壳层防外层滑动**：存在 `.desktop-shell-sample` 时，对 `html`/`body` 锁定 `overflow: hidden` 与 `overscroll-behavior: none`，外壳高度使用 `100vh` / `100dvh` 渐进回退，工作区滚动容器 `[data-workspace-scroll]` 补齐 `overscroll-contain`，小满桌宠浮层根容器补充 `overflow-hidden` 裁切贴边半隐溢出；官网、登录页与 PDA 不命中 `.desktop-shell-sample`，正常滚动不受影响。
- **路由分包预加载与首屏拆包**：`frontend/src/router/routeRegistry.ts` 拆分 `componentLoaders` 并导出幂等的 `preloadRouteComponent`（加载失败时清理缓存以便重试）；`TopNav` 在一级入口与下拉菜单项 `onMouseEnter`/`onFocus` 时提前拉取对应页面分包，`AppLayout` 在非省流量模式下通过 `requestIdleCallback`（回退 `setTimeout`）对当前账号有权的高频页面（`/dashboard`、`/sale`、`/purchase`、`/inventory`）预热 JS 分包，不触发额外业务接口请求。`frontend/vite.config.ts` 将 `clsx`、`tailwind-merge`、`class-variance-authority` 显式归入 `vendor-core`，避免通用按钮与主入口意外依赖 432 KB 的 `vendor-charts`。
- **小满桌宠草稿衔接与深链**：`XiaomanDesktopPet.tsx` 保存顶层 `preview` 与 `candidateKey`，草稿待确认时正常展示跳转按钮并透传 `pendingTaskId` 给 `/assistant` 完整页自动定位；复用 `MessageText` 保留 `[[菜单|/path]]` 站内跳转能力。
- **关闭态选择器门控与桌面冷启探测（2026-11-30）**：`CustomerFinder` 与 `SupplierFinder` 强制按 `open` 门控查询，关闭态不再后台抢跑拉取全表；`credit-overrides` 搜前 10 张销售单启用 `summary: true` 避免全量串行分页；`probeErpApiOrigin`/`checkErpApiHealth` 统一加 5s 超时防弱网白屏，`ErpDesktopConnectionGate` 首次挂载复用刚成功的启动探测结果避免双次串行探测。
- **小满工作台与套装巡检（2026-11-30）**：`CommercialEditor` 展开套装子件接入 `OrderXiaomanGuard` 实时巡检；小满工作台支持消息级知识引用 `citations`、一键停止生成、复制回复、发送失败撤回未发用户气泡并原地重试、合并重复加载态，窄屏保留习惯与权限入口；`ResultLinks`/`MessageText` 补齐库存、补货、客户/供应商、物流、调拨、盘点直达跳转。
- **官网宣传首页重构**：`frontend/src/pages/landing/` 统一收敛至单一作用域样式表 `landing.css`（限定 `.official-site`，替换原三份层叠旧样式），以低饱和石墨深蓝首尾呼应 + 单一极序钢青蓝主强调 + 浅冷灰白中段为配色体系；首屏破界焦点呈现 6 大差异化岗位场景的「小满多场景展厅」（`XiaomanShowcase.tsx`，含模拟操作反馈、移动端滑动计数与三大护航机制），右侧附可交互贴边小满体验球（`LandingXiaomanPet.tsx`），下方衔接正式工作台实景舱（`ProductDemo.tsx`）与供货演进（`BusinessStory.tsx`）。公开版本与下载继续走 `/latest.json`、`/api/pda/version` 与 `/api/pda/download`，版本更新摘要继续由 `updates.ts` 驱动并受 `test:landing-updates` 守卫，`pages/landing-preview/` 保持同源同步。

## 桌面单据详情、表单与操作弹窗

- 以销售订单表单（`frontend/src/pages/sale/form/index.tsx`）为单据页面基准。吸顶 `ActionBar` 显示单号、状态和当前操作。取消、作废、撤回等危险操作在按钮区最左侧成组，用描边和分隔线区分。普通操作居中，当前状态和权限允许的主动作在最右侧，顶栏按钮高 36px。
- 收货、物流和采购计划详情通过工作区标签切换或关闭返回原列表。保留原列表的查询、滚动和草稿，以及各操作的权限、待处理和重复提交保护。
- 详情的基础信息使用 `OrderFacts` 与 `OrderFact`。明细区域由 `SectionCard compact noPadding` 提供外框，表格贴边，由 `desktop-order-total` 在卡片底部显示该单据原有的合计。可编辑明细沿用原数量控件、行标识和焦点处理。
- 桌面业务弹窗使用 `fc-form-dialog`。标题固定，`fc-form-dialog-body` 承载可纵向滚动的正文，长表在自己的容器内横向滚动。页脚固定在正文之外，使用浅灰底和 36px 按钮。原生提交按钮保留所属 `form`，禁用条件及字段错误提示沿用原校验规则。可调尺寸的业务表单通过 `AppDialog` 的 `formDialog` 启用同一布局。
- 桌面表单与筛选的 `SelectTrigger` 按 `h-9` 与单行输入框对齐，长值沿用控件的换行能力。打印模板编辑器画布工具栏可保留 `h-7`，PDA 作业控件沿用原触摸尺寸。`PageHeader.description` 中的中文说明以句号“。”收尾。

逐项界面检查使用 [前端 UI 标准](ui-design-standard.md)。本轮核对顺序与证据要求见 [前端 UI 分轮检查计划](superpowers/plans/2026-11-24-frontend-ui-audit.md)。

## 2026-11-24 专项检查修复

- 销售订单导出应用经办人筛选，库位导出使用列表的已应用关键词、仓库、状态和区域。普通销售出库的表头全选保留行内已填数量，并显示半选状态。共享数据表仅对实际横向溢出的单元格区域提供键盘焦点。
- 顶栏菜单可以用 Enter、空格和方向键打开，Escape 关闭并恢复触发器焦点。ERP 兼容路由保留查询参数及定位片段。PDA 设备和固定资产按各接口的管理权限呈现写操作。
- 报表中心显示已应用日期，编辑日期不会直接执行查询。手输非法日期保留原文并提示修正，总账期间校验六位年月。完整版商品选择器沿共享虚拟表阈值挂载可见行，支持键盘定位末行并提示读取上限。
- PDA 盘点的无效、不在库、不匹配和重复条码均保留手输及纠错焦点。扫码器收到明确成功后收起手输。资金账户余额调整按[账户确认契约](finance-permission-time.md#2026-11-24-资金账户余额调整确认)刷新差额并等待经办人再次确认。

### 第二轮复查修复

- 待办中心把有事项的岗位和财务提醒放在常用入口之前。岗位和提醒分别处理首次加载、失败和带缓存的刷新失败。页头刷新两类可见数据。普通与成套销售单的历史发货安排链接回到订单信息，仓库任务深链仍可定位作业进度。
- 桌面顶栏覆盖表头的列宽把手，菜单按触发按钮到窗口底边的空间滚动。盘点、资金账户、设备与分类表单沿同类表单的贴边页脚，库存预占明细独立滚动正文。临时选单采用轻投影，嵌套选择器保留一层可见遮罩。
- 仪表盘预览全部可用卡片，显式编辑后支持键盘排序。库存价值图按原始金额格式化到分。表列自动适宽包含纯文本，商品列表默认宽度兼顾行操作。

## 2026-11-25 Web 界面复核

- 销售只读详情切换标签后仍可正常关闭。真正的在途操作、待确认回执及存储异常继续触发离开保护。销售和收货的客户、供应商筛选及库存分类读取按各自的查看权限和所属界面的活动状态启用。
- 采购建单与改单数量按正整数校验。数量输入保留用户原文，无效值在明细原处提示，纠正后再提交。商品的小数开关继续按照[数量规则](sale-shipping-quantity-policy.md)执行。
- 顶栏菜单再次点击或切换路由时收起。用户菜单可通过键盘关闭并返回触发器。全局提示放在桌面页头下方。矮窗下顶栏与登录错误态使用紧凑间距，小满和通知列表继续可独立滚动。
- 盘点操作列和仓龄仓库列按内容留宽。宽表继续提供表内横向滚动，操作随表滚动。页面区块、仪表盘卡片和销售作业区采用与页标题连续的标题层级。
- 手工凭证打开时聚焦弹窗标题，主动进入日期控件后可展开日历。报表日期保留非法原文，使用控件内联提示且阻止查询。商品、费用与凭证分录等输入有稳定的无障碍名称。固定资产数值错误就地提示，会计科目操作常显并声明所作用科目。

逐项复核与验收范围见 [2026-11-25 修复记录](superpowers/plans/2026-11-25-antigravity-ui-followup.md)。

## 2026-11-25 单据录入校验

电脑端销售、采购、收货、调拨、退货、退款、报废和盘点表单沿普通销售单的校验样式。字段错误使用 `OrderFieldError`，放在所属输入、选择器或明细旁；保存或提交时聚焦本表单的第一处可操作错误。虚拟明细先滚动再等该行挂载，保留输入和已选来源。选择商品的收货弹窗显示本次有误的数量行，筛选条件与圈选仍在。

顶部校验汇总退役。订单录入可用 `Input` 的 `onQuantityError` 把拒绝的原量、粘贴与精度问题显示在本行。原输入支持的整数与小数、零量语义、精确金额、可用额度和原请求恢复仍按各单据规则校验。权限、读取失败、服务端拒绝及待确认回执沿原业务入口反馈。

## 2026-11-25 桌面布局复测

- 桌面常用窗口在顶栏保留完整导航及搜索，工作区标签单独一行。小满欢迎态从顶部开始，优先显示快捷操作，完整使用说明可展开。已有对话仅在用户处于消息末端或主动发送时跟随新消息。
- 采购、收货、调拨、两类退货、商品录入与新建盘点的桌面控件采用 36 px 基准。多行选择器允许随文字增高。订单行内校验及各单据输入口径沿上述约定。
- 会计科目和商品分类使用树形表格。搜索自动显示祖先路径，清除后回到原展开状态。科目操作的可读名称包含编码和名称。仓库结构导航放在共享页头下方，各子页继续独立保活。普通分拣格入口进入管理列表，订单链接才带分配交接参数。
- 成套配件、补货建议、库存总览与流水、商品改价和仓龄收拢商品身份列。成套配件其余价格及版本在维护或查看入口，补货依据在需求与覆盖。成套配件与库存总览使用与新列结构对应的列宽配置。窄窗使用表内横滚，操作列随表格滚动。
- 资金看板使用区间查询和紧凑摘要，窄窗下账龄明细单列布局。账龄明细首次查询时显示「正在加载账龄…」。数据加载失败时，已获授权的导航及导出入口仍可达。条码查询与运费对账动作位于页头，报表内部维度采用分段控件，打印模板两侧面板可折叠。

逐项复测见 [反重力第二轮核对记录](superpowers/plans/2026-11-25-antigravity-stage2.md)。

## 2026-11-25 桌面弹窗与表单复查

- 小满的输入外框负责边框和聚焦反馈，内部文本域使用 `fc-composite-input` 退出独立字段装饰。单据备份、处理说明和驳回原因使用共用文本域；日期、限字输入和商品选择器搜索框沿 36 px 桌面基准。
- 占库、释放、普通及成套出库、处置、盘点和拣货批次的弹窗把编码、名称、型号、供应商型号及颜色集中到商品列。需要核对的库存与发货依据可在原行展开。窗口较窄时由表格区域承接横向滚动。
- 处置、退款、费用与会计明细的长弹窗在正文内滚动，标题和底部动作保持可达。电脑端的仓库、处理方式、负责人、收入账户、录入单位及打印分辨率使用共用选择器。供应商退款的手输日期无效时保留原文并阻止提交。
- 浅色电脑端工作区与弹窗中的普通输入、日期和选择器按 36 px 对齐。表内 32 px 紧凑控件及选择器长文本增高行为继续保留。独立字段使用共用键盘聚焦环，原生勾选控件沿用桌面主色。PDA 由各自的作业控件规则控制。
- 会计科目、打印机、还原整件、资金流水、跨期补录、采购计划、退款和库存等长弹窗沿用共用正文滚动。商品选择器、平均成本核对、经营分析和 ABC 分档使用商品摘要列，保留筛选、库存、金额和确认方式。销售趋势的指标切换支持键盘。
- 普通销售占库按行显示待占、本次占库和本仓可用量。已有预占时补充本行已占与订单量，仓名可完整换行。可承诺量大于可拣现货时直接提示可拣量。库存拆解和勾选行的占后剩余通过可用量按钮展开。操作栏按单位汇总本次占用量，只有多行订单显示勾选计数。
- 浅色电脑端的标准业务弹窗用 `fc-form-dialog` 承载通栏标题和底栏，长内容放在 `fc-form-dialog-body` 内滚动。普通无壳弹窗的底栏保持透明。登录前后共用桌面更新弹窗，下载进度可由辅助技术读取，安装期间隐藏关闭入口。
- 会计期间、总账与明细账、ABC 盘点规则、PDA 设备和快递账号绑定分别处理读取失败。列表、明细和仓库选项可在出错位置重试。读取失败时隐藏依赖该次结果的统计和操作；重试保留当前筛选和仍可编辑的草稿。
- 内容视图切换使用 `ContentTabs`，卡片内的指标、维度切换使用分段控件。承载独立路由的链接保留导航语义。列表页把当前业务步骤的主要操作放在行内，低频操作进入菜单，沿用原权限和状态判断。
- 销售快速预览与库存容器详情沿用共用抽屉材质。销售预览支持在列表中继续切单，库存详情保留模态遮罩。采购计划明细的「需求与覆盖」分别标注当前读取值和生成时的数值，历史计划缺少的指标显示为「—」。

## 构建目标与运行端

`VITE_ELECTRON` 用于浏览器和桌面共用构建的相对资源路径。Electron 运行身份来自 preload 的 `flowcubeDesktop.isDesktop`，本机打印、更新及退出确认使用运行身份。普通网页默认通过 Vite 或 Nginx 的同源 `/api` 代理。旧版已经保存的绝对地址保持兼容，恰好与当前站点同源的构建注入地址也保留绝对形式，使待确认操作能够匹配原地址。构建注入地址与当前站点同源时，仍优先于旧版曾忽略的跨源配置。网页启动只探测选中的地址，自动探测与登录不新存同源配置。Electron 优先使用注入的安装包地址，旧地址只在缺少内置地址时按现有规则兜底。PDA 浏览器预览和原生设备沿用各自的 API 选择。

Web 部署支持上一代摘要资源，供旧浏览器标签继续懒加载。新标签从当前镜像取得不缓存的入口；两代资源缺失时返回可重试的 404。资源切换本身不会刷新浏览器标签，草稿和原请求仍由当前已加载页面按现有规则处理。详见 [部署说明](DEPLOY.md#浏览器跨版本资源留存)。

## 销售与收货的共用代码

销售成交单位和打印行映射由 `frontend/src/lib/saleCommercialDisplay.ts` 提供，供履约面板、打印适配器和成交页面共用。成交草稿编辑与校验留在页面。收货选中行类型由 `frontend/src/types/inbound-tasks.ts` 定义，供选择弹窗、新建、编辑与恢复 Hook 共用。前端 `sharedPageImports.test.ts` 检查本次梳理的共享组件、工具、类型和 Hook 的导入方向。

## 成套路由与桌面打印请求契约

`npm run test:api-route-contract` 从前端实际导入的 API 客户端及桌面打印桥读取方法和路径，与 Express 注册对照。检查包含成套资料和报价、工作站心跳、领取及完成和失败回执。商业销售按动作生成的路径由 `src/api/sale-commercial.test.ts` 核对。成套和打印桥的定向单测通过真实 Axios 客户端和合成传输回包核对正文、原请求键或工作站凭据，以及响应解包。桌面打印完成或失败回执收到 API 的 409 即停止上报重试。传输失败仍重试原回执，提交给系统的打印内容只发送一次。单测验证客户端契约，实际出纸由真机验收。

## 2026-11-13 改价申请的参考价

打开改价申请并选择商品后，按现有商品查看权限读取当前商品资料。标签销售价使用 `labelSalePrice`，成本与各等级价取各自字段。等级 A 可能来自旧资料的标签价回退时，只显示资料参考并提示核对。读取失败可重试，服务端、会话、权限或商品切换后旧响应不显示。参考价和差额按单价精度展示，申请单列表的原价明确为申请时快照，提交与审批沿原规则。

## 采购申请退役

该变更随 v0.14.2 发布。[版本说明](release-notes/0.14.2.md)

采购申请功能已从运行时代码移除：页面、菜单、路由、专用 API、权限定义、状态机、搜索及审批配置/待办不再提供。补货建议保留查看与供给解释；采购计划仍可转采购订单草稿，采购订单可独立创建并沿原收货与审批流程执行。

历史采购申请表、记录、审批实例、操作日志、旧迁移和原采购订单来源字段保持原样，不新增删表或回填。旧审批配置不列出且直链拒绝读改删；旧申请回执拒绝返回；退役申请余量不再算采购需求覆盖。历史审计文档中的申请流程描述仅代表当时实现，不能作为现行操作指南。小满源码及工具目录已核查，没有采购申请专用工具或提示入口；通用API访问仍受现行正式路由约束。


### 2026-10-26 小满工作区

`/assistant` 为 KeepAlive 大页面，导航、工作区标签和标题统一为“小满”，不附加“助手”或“Agent”。页面受 `assistant.use` 权限控制，具体工具继续由服务端按当前身份、业务权限及仓库范围独立授权。顶部原待办中心入口由小满替换；登录默认落地优先进入 `/assistant`（小满），无 `assistant.use` 权限时回退 `/dashboard`（仪表盘），再按既有路由顺位回落至首个有权页面或 `/no-access`；固定首标签仍保留 `/dashboard`，`/reports/role-workbench` 及旧别名与 `REPORT_VIEW` 保留不变。

大页面左侧显示当前用户最近30项可访问记录，右侧展示对话和当前唯一有效业务预览；进入原单沿工作区注册与权限校验，不覆盖其他标签/草稿。只有此页面采用全高布局，线程和记录各自滚动，输入区保留在页内底部，记录标题完整换行。正式构建保留入口，请求复用 ERP 当前服务器的 `/api/assistant`、登录和同服务器续期，兼容 Electron `file://`；不采用独立编译的 Agent URL 或本机专用代理，不内置管理员账号。服务器或登录会话切换即清除原对话，迟到401不向新服务器续期、不退出当前会话；网络错误不自动换服务器重放。确认结果未知只显示原任务查询入口，不能把传输状态0当成确定拒绝。生产是否已部署须另核，不以构建可用代替上线证据。

换登录会话销毁原对话、取消在途请求并拒绝迟到响应。刷新从服务端安全视图找回原任务；候选选择和数量修改接续原任务，重试算版本变化后只保留一份有效确认卡。旧版本确认被拒时回读最新预览。结果未知只查询原任务，不换键重建；连接失败保留输入。收款登记与核销保持两次独立确认，未选账户不可登记；占库只展示数量/仓库，资金动作不套用商品单价。单价保留来源精度，总额按分；预览失效、失败、完成和待核对分别呈现。

小满打开已完成的销售交接记录会先调用原任务的续办接口。刷新和重新登录沿同一读取策略。复核成功后显示当前已办、卡点和下一步。复核失败时显示当次原因并清空旧交接结果的快捷入口，最近记录可供重查。没有写入确认按钮。

过期的占库、核销和退款卡保留「核对原预览」入口。新版本经服务端复核后再开放确认。确认返回 408 或提示原任务正在处理中时，页面只提供「查询原任务结果」。

打开已完成的占库或核销记录先核对当前原单。最近记录初始仅提供原单号；当前结果由续办读取。已完成记录收起原确认卡，授权的销售单和客户往来入口仍可打开。需要重新办理时由本次新预览提供确认。

小满的月结核销沿同一个按版本确认的核销卡。卡片同时显示原对账单号、原收款单号和逐笔待冲金额。差异提示可打开已注册的客户月结对账入口，页面继续核对当前访问权限。

小满的退款出账卡展示原退款单、原销售单、关联月结单、已指定退款账户、业务日期和本次金额。确认提交当前原任务及预览版本，结果未知沿原任务恢复。

小满退款补录卡显示原退款、原销售、实际业务日期与原期间。已有申请时显示申请号。调整凭证期间按已确认的审批日期显示，待审批时显示归属口径。提交申请、批准和重试执行各使用当前卡片及版本。待凭证结果提供正式跨期补录审批页入口，页面继续按现有路由授权。

小满空白页提供岗位待办示例，最近记录显示岗位待办、退货卡点及收款状态业务名称。只读结果可打开当前任务提供的正式菜单，页面沿用工作区路由守卫。查询结果无需确认卡。

最近记录以「销售单交接」标记这类查询。交接结果标题下展示已办、卡点、下一步和核对范围。当前账号能查看的销售详情提供「查看销售原单」，沿原单路由守卫打开对应销售单。缺单号时保留交接追问状态，仅补单号即可重查。继续试占时由新生成或核对后的标准占库卡提供确认。

按销售原单追查时可以用完整关联单号聚焦一笔。核实到指定退货单后提供「查看退货原单」，由现有路由按当前权限打开。资金结果保留原收款单号和客户往来入口，用户按原业务页继续。浏览器与 PDA 仍沿各自正式作业流程。

小满销售草稿可以在预览内重选商品。重选保留客户并使旧预览失效，用户在原对话重新输入商品和数量后再试算。未确认时可在二次确认后作废草稿，最近记录显示已作废。操作结果不明时回读原任务，页面以服务端返回的状态重建确认入口。

小满占库确认卡逐行展示实际占用仓库，跨仓订单可在同一张卡核对各行仓库。收款预览列出可选账户，用户可点击账户或回复一个序号或完整账户名，明确选定后再确认登记。

「先别开单」保留原草稿，「只查……库存，别开单」只返回库存查询结果。查应收因客户查看权限不足受阻时，有收付款查看权限的账号会看到客户往来入口。

小满的缺项追问只提示需要补的客户、商品或行数量。明确换话题且未生成新任务时，聊天收起原确认卡，最近记录仍能打开原任务。客户、商品或数量改口后按最新版本展示预览，信息待补时只显示追问及候选。

小满工作区在本次页面会话保存当前及上一次选中的任务编号。指代歧义时先收起当前卡片，可继续用「上一张单」等明确回复。新对话、换登录会话以及清空当前记录的换题会清除指代上下文。候选按钮或序号续接用当前任务和候选列表版本，确认按钮用当前任务及预览版本。

小满会话编号用于复盘记录。工作区首次发送时生成，点击「新对话」或切换登录会话时重建，打开已有任务时接回服务端返回的原编号。输入框提示会话在本系统留存，任务权限、候选和确认继续以当前业务接口为准。

刷新或登录后，如有多条待续办记录，工作区保持无默认确认卡。单条可确定的待确认记录或手动打开的待确认记录先走原任务核对，再显示确认入口。暂时无法复核时可以重试核对同一任务。输入历史续办澄清项使用服务端上一轮条件，换登录会话后重新建立上下文。

多步查询在同一记录显示已完成、暂停和未执行的步骤。暂停可补缺项、选候选或点「继续原任务」。确认应答不明时，「查询原任务结果」调用续办接口核对原回执。尚待确认时重新显示原确认卡，由员工单独确认。

有效的占库和核销确认卡并排显示正式快照中的确认前值和本次预计确认后值。部分占库按原行及单位显示累计已占量和本次量。核销区分收款余款、原销售应收与月结对账单合计欠款。旧快照缺字段时省略对应前后值，预览过期、待复核或结果待核期间收起预计值。原收款单打开既有明细，销售单用正式来源 ID，入口沿当前查看权限。

查库存后按条件开单时，对话先呈现原仓可用数量，再呈现同仓销售草稿。只有固定单位和数量均可核实时才提供确认卡，仍可刷新后回看。同一条件草稿要换商品时重新发起查库。采购员只看补货建议时不出现采购确认卡。仓库卡点仅显示该岗位有权查询的作业段。

小满人设为自然、聪明、细心、可靠的数字伙伴，简洁温和、不卖萌或客服腔，不反复解释人设，不假装人类经历。**当前边界：不做开放讨论，不再进入用法闲聊。** 空白页用白话写能做和不能做。在吗、名字这类招呼和少数已核对概念（预占、审批含义）只在本地短回，不调模型，也不进最近记录。页面设计、排错和使用讨论直接拒绝，并给出可打开的菜单。口语「做个订单」「开单」「下一单」进入销售草稿，缺客户或商品时追问。已支持查库存、销售草稿和占库、补货和采购草稿、台账、两段收款、仓库作业卡点、经营简报、岗位待办、退货待执行环节及收款单状态。取消、改价、通用审批、付款和发货进入业务页面办理。客户退款补录使用本节的授权确认流程。模糊品名只在当前仓库范围内给候选，不自动替换。卡点只覆盖仓库执行，本轮不扩商务；大额量级提示本轮暂无。人格与路由边界见 `agent/src/persona.js` 和 `agent/README.md`。当前 GUI 与未验范围见 `local-preview-acceptance.md`。

> 实际现金、订单总额和退货净额现行精度见 `docs/cash-cents-policy.md`。金额两位与单价高精度分开；旧不足一分的金额显示原值并待核，不能只格式化后宣称账已正确。

> **来源**：本文件由 `AGENTS.md` 的 §9 迁出（2026-09-19 文档体系重构，原文见 `docs/agents-md-archive-2026-09-19.md`），内容为无损搬运。
> **何时必须读**：改 ERP 页面/组件、列表与图表、弹窗与浮层、PDA 页面与扫码交互、或登录会话与路由时。
> **约定**：能机器验证的规则一律以 `tests/` 守卫为准；本文件写「为什么」与「边界」，与守卫冲突时先核实代码，再同步两者。

### 跨端仓库交接与扫码反馈

采购、收货、盘点、销售详情和 PDA 待确认改单在重新打开或回到可见窗口时重新读当前业务状态。采购、收货和 PDA 待确认列表沿原轮询频率，自动读回保留草稿、筛选与扫码上下文。PDA 分拣以当前商品或取货码返回的分配为准，分拣格总览缺少原任务分配时立即重读，并保留可执行的格号提示。

收货详情的提交人使用该次提交保存的姓名，缺少时显示“未记录”。销售操作记录用同单成功请求区分套内配件需求预览、发起出库和仓库实物出库。关联仓库任务按原请求显示分配分拣格。缺少可识别来源的历史请求标注“具体动作未记录”，缺失的仓库任务操作人仍显示“未记录”。

拣货后按服务端确认的任务状态显示待分拣或待出库；采购退货和返货出库进入待出库列表。销售操作日志区分发起出库与仓库实物出库。出库扫码入口说明有效物流码或箱码会立即确认本任务出库。退货上架分别展示应收、已上架、合格待上架和拒收，合格待上架按已检减拒收和已上架计算。塑料盒放货在来源识别时拒绝一件一码，服务端写入守卫继续复核。归还页以操作面板显示明确拒绝或原回执待核对。

---

### 2026-11-13 单据录入与取消

- 采购退货、销售退货与调拨在确认选品时才加入明细。取消选品不改变行数与汇总，取消换选保留原商品与数量。采购退货详情沿原采购单查看权限显示来源链接。
- 报销、商品分类、超额放行、调拨与销售编辑以打开时的值作基线。工作区关闭确认与这些表单统一使用“继续编辑”和“放弃本次修改”。普通销售列表的改单入口进入现有编辑器，按原单状态和实际编辑基线复核资格。套单保留详情入口，并标为“查看后修改订单”。报销搜索详情关闭后移除本次 `detailId`，同一结果可重新读取。
- 采购计划在已勾选的缺供应商行旁显示原因，供应商保存回读后显示实际名称，再开放“生成采购草稿”。固定资产残值率以 0.05 表示 5%。承运商、部门及账套在录入前标明必填。手工库存出库保留当前输入，在字段旁显示整数或两位小数要求以及不合规原因，合法后恢复提交。

### 2026-11-13 滞销、报废和小满文案

存放分组显示本仓入库后经过的天数。滞销状态区分从未出库与超过当前阈值未出库。通知注明商品按仓计数，采用通知配置中的阈值。报废建议将“有效在库／参考量”的定义与参考价顺序放在可展开说明中，继续使用原库存、预占、估值和写入规则。小满首页列出可协助的工作、须进入业务页面办理的动作和最近记录的收录范围。

- **其他电脑端页面精修（2026-10-25，本地实现）**：只在已复核电脑端 CSS 后追加令牌规则，保留 TSX、utility、结构与交互。搜索按真实 cmdk `data-selected` / `data-disabled` 及分组属性匹配；其内层 listbox 只作为滚动列表，不另叠浮层阴影。当前 Popover 内联挂载，顶栏毛玻璃的层叠上下文须保证搜索高于工作面、低于对话框。浮层 14px、工作面沿面板令牌，内嵌表格底角随父面板扣边框；不重复 ReportTable 合计和库存 tabular-nums utility。库存继续与主表共用浅灰表头。普通文字入口的禁用态不能继续显示可用主色及 hover 下划线，fc-button 各变体保留自身状态。仓库运营最初以流程 aria-label 将三处内联旧色映射到令牌；收尾轮已将 TSX 色源直接对齐同一令牌，保留原兼容映射，未来改文案须核对选择器。逐页状态、合成响应及明确未覆盖项见 [本轮复核记录](desktop-other-pages-review-2026-10-25.md)；不据此认定全岗位、虚拟列表大数据、PDA 或出纸通过。

- **浅色品牌样式校正（2026-10-25，本地实现）**：`index.css :root` 统一 IBM Carbon 蓝、中性与状态令牌，登录页和 ERP 浮层共用；桌面样式不再另抄一套颜色。保留 TSX、类名和交互，既有蓝色 utility 通过样式配置接品牌令牌，真实浅色语义 utility 通过桌面作用域兼容映射；`dark:` 变体不能去掉前缀当裸类，`.dark` 原令牌块保持不变。搜索框保留圆角矩形；SaleOrderDetailTabs / ContentTabs 保留源码分段形态，库存保留自身下划线，不用通用 CSS 抹平不同组件的形态。WorkspaceTabs 保留自身 2px 指示条，OrderStatusFilter 按 Radix 实际 `radiogroup` / `data-state` 呈现；行操作只调整普通主按钮，危险变体保留红色。Inter、Noto Sans SC 和既有 JetBrains Mono 随包按 Unicode 子集加载，OFL 许可证随产物分发；字体 URL 必须在构建后解析到实际文件或内联资源，不能以 dev 加载正常或 build exit 0 代替。共享根令牌与字体适用于共用入口，ERP 专属兼容映射不进入 PDA 组件；本轮未做 PDA 真机、Windows 安装或实际打印验收。逐页选择器、合成数据范围与验证结果见 [本轮检查记录](desktop-ibm-style-review-2026-10-25.md)。

- **电脑端统一呈现（2026-10-23，本地实现）**：用户确认销售列表、销售新建/详情与系统设置样板后，`AppLayout` 统一启用 `desktop-shell-sample` 和 `desktop-workspace` 作用域，共用表格、表单面板、页头、状态筛选与控件沿用确认后的浅色蓝色皮肤。`desktop-page-sample` 保留原样板页面标记；其他 ERP 页面通过共用外壳继承视觉，不逐页重写业务。官网使用独立 `official-site` 样式与确认原稿结构；PDA 和对外查询页不进入 ERP 皮肤。销售查询、默认日期、筛选、真实汇总、虚拟表格、列宽和内部滚动、单据状态、金额/数量、权限、改单只读、保存请求与未知结果恢复沿用原逻辑；不能按静态参考稿补写死的状态、配置或仓库。输入框视觉样式须让校验等语义 utility 保持优先。系统设置按接口原始键分为企业信息、单据编号、业务参数，未知键保留在业务参数，字段标签、备注、类型、原值与保存键不变；图片/时间戳继续排除在普通配置批量保存之外，Logo 沿用独立接口。样板计划见 `docs/superpowers/plans/2026-10-23-desktop-page-samples.md`；合成数据浏览器预览仅证明前端显示与交互，不等于真实业务写入或生产验收。

- **电脑端共用表头与商品列（2026-10-24，本地实现）**：普通单行原生明细/报表通过 `ReportTable` 复用 `TableColumnHeader` 与既有列宽交互，保留原行、输入、排序、复选框和合计；试算平衡等跨行/跨列报表保留原有分组语义。录入单据可显式选用 `ProductIdentitySummary` 组合商品身份，独立主数据/分析列不机械折叠；只显示接口已有字段，不补查或改写提交。真实多选列仍保留，不能用空白占位列伪装选择；不可转换的采购计划移除整列空白选择表头与表体。日历、打印画布、PDA 不进入这套表格交互。逐入口台账、预览数据边界和本批验证见 [电脑端逐页检查](desktop-ui-review-2026-10-24.md)。

- **常用工作入口（B6，2026-10-03，本地实现）**：现有待办中心使用 `DailyWork`；仪表盘已按用户2026-10-08要求移除整块常用工作，按当前账号权限展示采购与销售、仓库作业、财务往来、物流与打印的已注册日常列表。路径候选不另存权限或标题表，统一读取现有路由权限与标准标题；批次拣货仅按 `PICKING_WAVE_VIEW`，月结对账沿用 `REPORT_VIEW`，条码打印查询虽然在 settings 路径仍归物流与打印。待办中心保留原报表查看门槛，不为快捷入口额外授予报表权限；无可见入口不显示块或空组，退出/换账号/撤权实时更新。导航沿用工作区 `addTab`；已打开列表使用原标签 query 与组件实例，保留筛选、未保存输入和其他单据。仪表盘卡片排序/隐藏/编辑/保存不因移除而改变，常用工作不写入卡片载荷；不增加配置、存储、接口、PDA 跳转或采购跟进入口。回归 `DailyWork.integration.test.tsx` 使用真实 auth/workspace store、QueryClient 验证组件与待办入口，并验证仪表盘不渲染该区块、原布局保存和 KeepAlive 草稿保留；组件证据不代替真实岗位 GUI、设备或生产验收。

  B6 全量前端首次验证发现旧 `pages/dashboard/index.test.tsx` 两例直接挂载页面、未提供 Router，新增真实导航组件使其在 `useNavigate` 抛错；独立复跑两例自然红，日志 `/tmp/b6-dashboard-fixture-red.log`。仅为三次页面挂载补真实 `MemoryRouter`，不替换 `DailyWork` 或导航 hook，原卡片顺序、拖拽、保存、重挂载断言保持；两例与 B6 九例合计 11/11 通过，记录 `/tmp/b6-dashboard-fixture-green.log`，该测试 scoped lint 自然 exit0。此夹具修复不改产品导航，整套前端结论由主任务在最终代码复跑确认。

- **打印物流衔接（B5，2026-10-03，本地实现）**：运单详情从本标签路径去除 query 后读取安全正整数 ID，接口对象 ID 必须等于该原运单；本次打开/激活局部重读，不修改全局缓存。读取中、离线暂停、失败、身份不匹配或未知状态不提供新交接和写动作；仅合法原运单且本标签活跃时显示并执行失败手动重读，不能用 refetch 绕过 enabled。原销售入口需真实 `saleOrderId` 与 `SALE_ORDER_VIEW`，物流标签入口需 `PRINT_JOB_VIEW`，沿用工作区注册及标准标题。物流入口只进入 `category=logistics` 全类别查询，不传运单 ID 或运单号假冒打印任务关联。已打开录入号/寄件资料保留原对象和输入，读取失败或上下文变化禁提交，不自动关窗/覆盖/重发。全部打印类别激活时重读，读取失败保留筛选和手动重读；原收货交接隐藏旧行，其余列表可保留旧行但禁补打和来源操作。补打仍只在条码打印查询，受 `PRINT_JOB_REPRINT`；收货/批次来源导航需安全真实 ID 与目标权限。组件专项为受控证据，真实 GUI、官方平台、实际走纸和生产验证另行完成。


- 前端（桌面、浏览器、PDA）的用户列表、导出、用户选择器默认以 `hideDevelopment=1` 隐藏明确用于开发验收的账号：`codex_`、`smoke_`、`esc_`、`pc_` 前缀及 `cua_pda_test`。用户管理页仅向超级管理员提供“显示开发账号”开关，开启后列表与导出均包含这些账号；服务端在分页和总数统计前过滤。不带参数的后端接口保留完整数据供测试使用，不停用或删除账号。部门负责人若引用开发账号，列表不返回其姓名，表单只提示负责人不可用并要求更换或清空；历史关联不被静默改写。开发账号登录时，顶栏、个人信息和 PDA 问候语只显示中性身份。命名依据见 `scripts/repair-dev-test-data.cjs` 与 `docs/local-preview-acceptance.md`。
- 所有前端的角色列表、新增/编辑用户角色选择及审批流角色选择按角色编码隐藏 `smoke_` / `codex_` 开发角色；不能用 `is_system` 判断，因为开发角色可能也被标为系统角色。历史审批流引用隐藏角色或用户时只显示中性占位并保留原 ID，保存时不悄然改派。新岗位预置角色见迁移 `257_seed_job_role_presets.sql`，角色权限页可调整授予项。
- 用户管理新增/编辑弹窗按“账号信息、访问权限”分区，窄窗口单列；新增时必须主动选角色，不能预选首个可分配角色。字段错误就地提示，提交失败留在弹窗；仅超级管理员可在编辑时修改登录账号，原密码不可查看，需要更换时使用“重置密码”。编辑超管仍不传角色，非超管仍不传自行审批设置。列表仅向超管提供修改内置超管账号的入口；搜索后的导出沿用当前关键字及开发账号开关。网页删除确认框在请求失败时保留以便重试；桌面原生确认框点击后即关闭，失败后释放目标，允许从列表重新发起。
- 部门管理的树表行把业务字段放在 `dept` 内；负责人姓名、创建时间等列须从该对象读取，不能从仅有 `id/dept/depth` 的外层行取值。新增、修改、删除部门后同时刷新完整部门树与 `department-options` 缓存，使已挂载的用户新增/编辑弹窗及时看到最新部门名称和选项；部门选项接口仍允许没有 `department.view` 的用户管理场景读取。
- 部门列表标明普通账号负责人的失效状态、审批流引用数与“直属成员”口径；直属成员数不计开发账号，有权限者可从引用数进入审批流配置。树表支持行内新增子部门、全展开/收起，搜索结果展示完整部门路径；展开按钮暴露展开状态并支持方向键展开/收起。新增/编辑弹窗窄窗口单列，已禁用负责人只展示历史选中值而不可新选，字段错误就地提示，保存期间防重复提交。用户变更须刷新 `user-options` 与 `departments`；审批流配置变更须刷新 `departments` 引用数。
- 仓库访问范围弹窗必须同时取得当前授权与仓库列表后才能勾选、保存；读取失败提供重试，不能把尚未加载的空选择当成“不限仓”提交。切换目标用户先清空上个用户的选中状态，再用当前用户授权回填。
- 顶栏“我的信息”与“我的仓库权限”走仅返回登录者本人的自助接口，普通员工不需要用户管理查看权限即可查看自己的资料。
- 客户、供应商表单只提交名称、联系与结算等可编辑字段，新增与编辑均不提交 `code`；编号由服务端创建并保持，编辑态仅显示已有编号。新增成功后刷新对应 `customers` / `suppliers` 列表缓存，列表重新查询可见新编号。
- 供应商新增/编辑错误由 `BaseCrudPage` 提示一次：对应 API 调用使用 `skipGlobalError`，组件读取 `ApiClientError.message` 展示后端中文原因，前端手机号校验的响应文案也保留。客户新增/编辑仍由 `useCustomers` 的错误回调单独提示；重复名称或非法手机号时不要叠加全局 toast。
- 开发构建的页面错误只显示通用恢复提示，堆栈继续走错误上报；强制更新弹窗不暴露调试标记。承运商页面不提供 mock 平台选项，历史 mock 配置只显示中性“不可用平台”。官网版本摘要使用业务用户能理解的功能文案，不展示扫码试验及内部状态值。
- 操作日志页面及其导出隐藏开发账号作为操作人的记录；这只改变前端展示，后端缺省接口仍保留完整技术日志。
- 操作日志页面及其导出默认隐藏打印客户端成功心跳和领取轮询。打印任务以打印记录页的任务状态为准；操作日志保留打印请求错误与完成、失败回执，历史技术日志仍可由后端缺省查询排查。
- 成功登录与有效退出的操作日志以服务端已核验身份为准，列表显示“登录成功”“退出登录”；失败登录、伪造或重复退出保持匿名，请求体中的用户名不可当作可信操作人。详情仍保留方法与路径，敏感凭据不得落日志。
- 商品查找器在占库、释放或取消、出库、上架、撤回收货、盘点、调拨、退货、处置及库存调整后失效库存缓存；切换仓库时不展示上一仓的占位库存。可用量以服务端重新查询为准，提交仍由后端事务裁决。
- 电脑盘点草稿操作失败显示业务原因。PDA 重盘或取消须在确认后执行，发生错误时留在当前任务。
- ERP 浏览器直达 `#/pda/*` 与独立 PDA 构建都先读取本机设备缓存，再渲染登录、绑定及作业页。缓存读取损坏时提示重新绑定，不把本地故障误报为服务端密钥无效；浏览器调试版缓存仅内存保存，刷新后重绑，Android 原生加密存储仍需真机验证。

- 销售详情从「作业进度」核对实际出库，普通与成套销售的旧链接 `?focus=fulfillment` 打开订单信息。采购、收货和调拨继续使用各自的进度面板。

- 订单详情参照销售单分为订单信息、各自业务进度及操作记录；无装箱环节不显示装箱页签。`/api/document-activity/:type/:id` 使用类型白名单、原模块查看权限及原详情的数据范围校验，之后才能读取关联进度和记录。迁移 234 在成功响应后异步保存订单操作摘要，不随普通系统日志清理；写入失败会记录服务日志，不能视为与业务状态同事务的完整审计保证。既有业务事件继续作为业务事实源，历史未记录或已清理的操作不推算补造。普通纸张打印发起不等于物理打印成功；条码状态来自打印任务。实施与验收见 `docs/order-progress-2026-09-06.md`。

- PC 壳层：顶栏菜单行随内容换行增高（<1024px 独占一行），工作区标签单独一行；登录页 <900px 单列；全局搜索不限日期、每类 20 条游标取齐、防抖 300ms。见 docs/global-search-all-dates-2026-09-06.md。
- PC 关联弹窗：财务核销的登记/继续核销与核销详情保持宽明细工作区；继续核销打开时聚焦标题，避免日期控件自动展开遮挡明细；客户/供应商查找集中名称与编码并保留联系人、电话独立列；分类选择保留原行为，层级使用缩进。仓库访问范围展示当前勾选数量，空选仍为不限仓；个人信息和密码字段保持清晰标签。条码打印关联提示采用主题语义色，错误结果允许完整换行。此处仅约定展示，不更改核销、权限、退款或补打规则；实际验证边界见 PC 专项记录的“六组遗漏补齐”。
- PC 专项样式：库存/收货/改价/盘点/处置明细用集中商品身份；财务列表金额右对齐、汇总复用 SummaryStrip；账套创建与打印机绑定用标准 Dialog。见 docs/erp-pc-page-completion-2026-09-05.md。

- ERP 列表取消页面分页：GET 数据层按有界批次取齐（allRecords.ts 的 MAX_COLLECT_ROWS 默认 5000，超限返回前 N 行带 truncated:true）；任一批失败或总数变化整体报错，不返回残缺结果。见 docs/all-record-lists-2026-09-06.md。

- 塑料盒新建每次打开清空上次商品/仓库草稿，二者未选全禁止提交；流水读取失败明确提示并可重试，不显示“暂无流水”。共享 WarehouseSelect 在必选表单未选值时显示 placeholder，查询的“全部仓库”选项语义不变。批次拣货查询保留并提交仓库、创建起止日期，默认与重置均不限制日期；列表和详情失败提供独立重试，详情失败时隐藏执行动作。见 `docs/warehouse-assets-waves-regression-2026-09-13.md`。
- 仓库、库位、货架与分拣格表单的可见标签须关联实际控件。库位自动编码在新建或原分段完整的记录缺少任一分段时清空，禁止保存过期编码；打开时分段不完整的历史库位保留原手写编码，补齐后正常生成。货架行操作提供编辑入口；编辑清空库区、名称或备注时显式提交空串，避免被 API 的省略字段保留语义吞掉。专项检查见 `docs/warehouse-masterdata-regression-2026-09-13.md`。
- 销售详情的作业进度卡对执行中、未绑格任务显示“待分配分拣格”；分拣格管理页只向有仓库任务分配权限的主管提供补分配弹窗，按当前仓库筛选待处理任务，提交稳定请求键并刷新格位、任务与销售详情。有 `WAREHOUSE_TASK_ASSIGN` 权限的用户可从销售进度卡逐任务进入注册的 `/sorting-bins?taskId=<正整数>&warehouseId=<正整数>`，无权限者继续提示联系主管；已绑格、取消/改单挂起、离开拣货或分拣阶段均不显示入口。交接只导航，沿用工作区保留原单据与草稿；接收页使用本标签 `TabPathContext`，严格拒绝缺失、重复、非安全正整数上下文；工作区路径规范化对 `/sorting-bins` 的 `taskId`/`warehouseId` 保留空值及空重复项，避免先删空值把无效交接变为有效任务，其他页面空筛选仍沿用删除规则（回归 `workspaceRouteMeta.sorting-bin.test.ts`）；不使用服务端 `action_path`。目标弹窗通过服务端 `taskId` 精确过滤重读最新可分配资格，不依赖首分页；重开、目标变化或查询刷新中禁用旧行，读取失败隐藏写动作，目标不存在/已不适用/无仓库范围时统一提示已刷新且不能继续分配，不泄露他仓状态。仅有任务分配权限者可进入同一路由的补分配视图，但不挂载格位管理列表及结构操作。普通补分配列表在本仓按有界批次连续读取；API `listMode: paged` 仅作内部传输，精确 `taskId` 交接仍只查原任务，不改成全表扫描；只有用户点击补分配才 POST，既有任务行锁、范围与原任务请求键回执规则保留。在途 A 分配不会因交接改为 B 而更换提交身份，失败刷新资格，成功刷新任务/格位/销售缓存。组件回归见 `FulfillmentProgressCard.test.tsx`、`AssignSortingBinDialog.test.tsx`、`index.handoff.test.tsx`。PDA 扫商品发现任务无格时提示联系主管，补分配后刷新并重新扫商品码，再扫格码确认；不由 PDA 自动占格，也不跳过扫码闭环。
- **交期和逆向事项交接（A1b/A1c，2026-10-01，本地实现待独立验收）**：待办“关联单据”固定回原对象，具体动作由 `lib/fulfillmentAction.ts` 对已知单据类型、安全正整数 ID、`source=auto` 和完整系统 `source_key` 解释；标题、原因与任意 `action_path` 不作为导航指令。关联采购延期有 `PURCHASE_ORDER_VIEW` 才进入来源采购的到货安排，无权限留原销售安排并说明需采购核对；缺货与日期风险展开已有商品明细，继续展示来源采购、缺口、日期未知和已知偏晚解释，不新增采购/占库/交期计算。面板内动作先重新读取，再展开对应明细；跨采购/逆向/打印等交接在重读进行中及离线暂停（`isPaused`）期间显示不可点击的等待说明，读取失败不提供旧交接动作，普通来源链接和已填写的日期/进展保持；人工问题、处理/认领/负责人/期限和日期编辑保持，读取失败提示草稿保留，重试继续。自动条件仍存在时禁止标记已处理。
- **逆向交接只查看当前本单事实**：`return:<任务ID>` / `adjust:<任务ID>` 定位原销售 `/sale/<单据ID>?focus=progress&taskId=<原任务ID>`。销售详情仅接收本标签 `TabPathContext`，严格拒绝空、重复及不合法 `focus/taskId`；工作区规范化仅对销售数字详情路径的这两个字段补保留空值/空重复项，其他列表过滤规则保持。进入或重新激活交接时从现有销售详情 API 重读，读取中/离线暂停/失败不把旧缓存任务显示成最新待归还；任务必须在当前 `order.tasks` 且未出库/取消、仍有逆向请求标志。单仓/多仓逐任务说明仓库应在 PDA 的“拣货退回/改单确认”核对任务号并逐项扫码，完成后刷新；PC 不增加实物确认写入口，不读取逆向执行接口。过期/别单/已结束任务统一说明原任务已不在本单待处理范围。工作区全局 hash 不切换隐藏另一单或关闭已有编辑草稿。
- **采购/收货与打印接收边界**：采购/收货详情在工作区用本标签路径选择已有收货进度，旧收货 `focus=print` 安全映射现有进度，不选择已经移除的打印页签。系统打印事项有 `PRINT_JOB_VIEW` 才进入注册的 `/settings/barcode-print-query?category=inbound&inboundTaskId=<原收货ID>`；无权限回原收货进度并说明需打印岗位核对。打印查询读取本标签参数（独立无 context 页面保留 URL 参数读取），收货交接视图重读/离线暂停/失败时隐藏旧记录及操作、提供重试；普通查询与补打命令保持。上架事项只给 PC 查看待上架条码和 PDA 处理说明，不谎称 PC 扫码。回归入口：`FulfillmentTodos.actions.test.tsx`、`OrderFulfillmentPanel.test.tsx`、销售 `index.handoff.test.tsx` / `index.test.tsx` / `index.price-source.test.tsx`、`OrderDetailSections.test.tsx`、打印查询 `index.handoff.test.tsx` / `index.test.tsx`。组件与查询专项不代表真实员工、PDA 实物或生产验收。
- 客户编辑表单提供启用/停用状态，读取原状态并提交当前选择；新建仍由后端默认启用，不扩展新建字段。停用保留历史单据，引用中的客户继续拒绝删除。客户、供应商、部门和分类表单的可见标签须关联实际控件，不能只显示文本。专项与安全页面检查见 `docs/masterdata-regression-2026-09-12.md`。
- 销售分组桌面样式：客户管理列表编码/名称/联系人/电话/邮箱各自独立列、窄窗口横向滚动；其他列表复用 RecordIdentity；超额驳回用统一原因弹窗。见 docs/sales-group-ui-2026-09-05.md。

- 全局商品查找统一复用 ProductFinderModal：默认只展示身份/规格/单位/分类，仅传仓库时显示该仓可用库存；搜索覆盖名称/编码/条码/供应商型号/型号/颜色。见 docs/product-finder-redesign-2026-09-05.md。
- **商品 Finder 的新鲜度与选中一致性（2026-09-28）**：`useProductFinder` **局部 `staleTime: 0`**（全仓仅 `ProductFinderContent` 一个调用点；**全局默认不动**），使**每次参数激活**（挂载 / 关键词·分类·仓库变化）都取新值——`refetchOnMount:'always'` **只作用于挂载**，覆盖不到"重开后重复搜索原关键词""同次 A→B→A"。选中态**只存 `selectedId`**，选中对象一律**从当前列表派生**，页脚「确认选择」/双击/Enter 都回传**当前展示行**（不再回传"选中那一刻"的旧对象）；`pending`（含延迟响应）/`isError`/选中行已不在列表时**不得确认**。回归 `ProductFinderModal.stale-cache.test.tsx`；取证、反向验证与 A/B/C 见 `docs/finder-stale-cache-investigation-2026-09-28.md`。
- **客户/供应商 Finder 的选中一致性（2026-09-28）**：`CustomerFinder` / `SupplierFinder`（及通用 `FinderModal`）**只存 `selectedId`**，选中行从**当前启用列表**派生（行被移除/停用 ⇒ 派生 null ⇒ 页脚自动禁用，不回传列表之外的对象）；**搜索立刻清选择**；**debounce 期间与请求进行中、以及查询出错时，页脚 / 双击 / Space 三个确认入口都不得回调**（`Enter` 仍只是"选择"，不改既定键盘语义）；出错时显示**可重试**错误，不拿旧 data 确认。页脚与行确认**共用一个 `onConfirm(row)`**，映射只写一次。**搜索值用原始值比较**（与定时器提交语义一致）、**关闭与卸载都清 debounce timer**——否则带首尾空格或"输入后立刻关闭"会永久 pending。回归 `CustomerFinder.test.tsx` / `SupplierFinder.test.tsx`（各 9 例）；取证与 A/B/C 见 `docs/finder-selection-parity-2026-09-28.md`。

- 采购建议两视图共用 ACTIVE 实物、未发销售、有效预占与未上架采购净额；包装倍数/MOQ 按权威单位换算；调拨候选先保护来源仓需求与安全库存。见 docs/procurement-planning-2026-09-06.md。
- 业务入口合并：采购计划+补货建议=「采购建议」，报表中心/经营 KPI/利润分析=「报表中心」，仓库运营看板/批次效率/PDA 异常分析=「仓库运营」；保留原路由、参数、接口与权限。见 docs/business-centers-2026-09-05.md。
- 客户的现结账款与月结对账归入「客户往来」，供应商两页归入「供应商往来」；资金看板、账户管理、资金流水归入「资金工作区」。三个组的导航、标签与页面标题同名，子视图保持原路由及结算筛选。「按单登记」默认跨日期显示未结清账款（未收/未付、部分收/付款且余额大于零），不再限定今天起；状态筛选可查已结清或全部，清空查询不重新加日期限制。列表与导出统一支持 `status=unsettled` 及单号、单位、确认状态、日期、金额条件。全量财务指标仍使用应收/应付术语，不误标现结。客户和供应商列表的「往来明细」按 PAYMENT_VIEW 权限进入独立页面，按单位 ID 跨结算方式查看。
- 月结供应商“全部账款”待确认应付显示“待确认”状态和“确认结算”主操作；只有同时具备 `payment.view` 与 `payment.confirm` 才出现该操作（弹窗前置结算详情读取沿原查看权），原单/收货单仍可从次操作进入。已确认应付与客户月结不显示确认按钮。新建对账单候选用原账款 `id` 选择、全选和提交，已建详情的 `recordId` 是独立字段；到期日用北京时间业务日期展示，不能显示原始 ISO 时间戳。
- 客户和供应商批量导入页的帮助文案与 Excel 模板一致：结算方式可填 `现结`/`1` 或 `月结`/`2`，留空默认为月结；无效非空值显示逐行错误，不再提示已淘汰的预付定金、货到付款选项。导入成功后列表查询失效并重新读取服务端数据。
- 待处理与关注＝首页岗位摘要＋完整中心：首页岗位摘要不称为本人任务，不把可能重叠的分类总量称为唯一待办单数；「待办中心」保留 /reports/role-workbench，并作为首页附近的独立入口；巡检取消，展示收货、上架、补打、出库、价格及财务提醒。见 docs/todo-center-cleanup-2026-09-08.md。
- **待上架待办与超时提醒按容器真实状态查询**（2026-09-16 修复）：`inventory_containers.status` 的待上架是 **4**（`CONTAINER_STATUS.PENDING_PUTAWAY`），容器状态只有 1..6、**没有 0**。岗位工作台的「待上架」卡片（`reports.query.js`）与「打印后未上架超时」通知（`notifications.service.js`）此前都写成 `status = 0`，条件恒不成立：卡片永远 0 条、提醒从不出现，收完货不上架没人知道（当时生产已有 2 张单各压着 1 个待上架容器躺了 5 个多月）。改动这两处一律引用 `CONTAINER_STATUS` 常量、不写数字字面量；回归见 `tests/workbench.test.js`（断言不得出现 `status = 0`、参数必须含 4）。详见 `docs/inbound-putaway-reminder-2026-09-16.md`。
- ERP 首页标题后直接显示保存的卡片布局，不再显示常用工作快捷入口（2026-10-08用户要求）；未保存布局的默认卡片为一个「待处理与关注」区及待处理销售/今日出库/未清应收/待我审批四项摘要。趋势、业务推进和风险仍在组件库可选。所有合法已保存布局（包括空 widgets、旧默认形状）保留顺序、宽度及显隐；新卡片只追加为隐藏，不猜测旧默认而迁移、不自动保存。「展示全部卡片」与「载入推荐」只形成编辑预览，用户点保存后生效；个人便签存储和内容不改。历史布局记录见 docs/dashboard-card-order-2026-09-08.md。
- 销售订单列表用普通表格，单号/客户/仓库/折后金额/状态等列独立；默认最近七天（北京时间），range=all 不套日期；未生成应收显示「未生成应收」，不用客户结算回退值制造未付/逾期。见 docs/sale-classic-layout-2026-09-05.md。
- **前端业务日期只有一个来源**：`lib/dateTime.ts`（`todayYmd` / `beijingYmd` / `beijingPeriod` / `shiftYmd` / `formatDisplayDate`）与基于它的 `lib/dateRange.ts`（近 N 天 / 本月窗口）。**禁止用 `getFullYear`/`getMonth`/`getDate` 自己拼业务日期**——那是宿主时区语义，非 +08 环境（UTC 容器、系统重装、出差改时区）下会偏一天，会计期间更会取到相邻月份；守卫 `npm run test:frontend-date-source` 扫全前端，唯一豁免是趣味小工具（本地存储标记，不参与业务日期）。2026-09-18 据此收敛 9 处：会计模块 5 份 `currentPeriod`、`PaymentQueryDialog` 的「今天」按钮、报销明细默认日期、运费对账当前年月、`lib/dateRange.ts` 整体。单据列表默认时间窗口统一由 lib/dateTime.ts 的 defaultRangeYmds(7) 生成；操作日志与库存流水默认最近 7 天。默认值在构造查询参数处兜底（与查询弹窗初始值同源），range=all 表示看全部。全局搜索 autoComplete="off"。
- 官网展示页为 frontend/src/pages/landing/：版本摘要维护在 updates.ts，不以工作区 package 版本冒充已发布版本；清单缺失时禁用下载入口。**每版发版必须把本版补进该列表最前**（官网「版本更新」区只读它，不读 package 版本）——此前文件注释声明了这条流程、但技能与 `docs/RELEASE.md` 都没写，0.9.16–0.9.22 连漏 7 版；现由 `npm run test:landing-updates` 守住（缺当前版本 / 顺序错 / 字段不全即失败）。见 docs/landing-adoption-2026-09-12.md。

- **页内 Tab 状态保留（v0.9.10）**：子页首次激活才挂载，切换子页或工作区后保留筛选、草稿、选择、展开和滚动，关闭整个大页面才卸载；不新增跨刷新草稿存储。统一用 `KeepAliveSection` 与可见性上下文，隐藏子页暂停自身查询/轮询和浮层显示，不以关闭回调清空草稿；打印预览隐藏时撤销自身打印样式/监听，并取消等待图片解码的旧打印动作；已提交请求继续处理自身回执。原单据身份、账套切换及鉴权隔离边界保留。ABC 未保存规则切走仍有关闭保护、刷新不覆盖草稿；税务草稿与保存回执按税种隔离。覆盖清单与验证见 `docs/inner-tabs-retention-2026-09-08.md`。
- 新 ERP 页面注册到 `routeRegistry.ts` / `routePatterns`，配置 permission、keepAlive、tabIdentity、nav 或 listPath；菜单自动生成。
- API 统一经 `src/api/*.ts` + `payloadClient`，组件不直接 axios；自行提示错误时用 `skipGlobalError` 避免双 toast。
- 导出沿用列表的筛选、账套与仓库权限，但使用有界分批读取，不限于第一页 500 条；超过 10,000 条明确拒绝并要求缩小范围，读取期间总数变化或重复记录返回重试提示。不能提高公共分页上限代替导出实现。
- **导出的日期列格式**（2026-09-16 修复）：`fillSheet`（`utils/excelExport.js`，普通导出与多 sheet 导出共用）遇到 Date 值时统一指定数字格式——纯日期 `yyyy-mm-dd`、带时分秒 `yyyy-mm-dd hh:mm`——不再依赖 exceljs 默认的 `mm-dd-yy`（英文习惯，且与同一份表里用 `DATE_FORMAT` 生成的字符串列格式不一致）。**保留日期单元格类型、不转成字符串**，Excel 里仍可按日期排序与筛选。走 `DATE_FORMAT` 的字符串列原样输出；对账单导出（`exportStatementXlsx`）有自己的写入逻辑（用 `ymd()` 输出文本），不受影响。
- 服务端业务规则不复制到前端，不让前端传目标状态决定流转。生成的状态常量通过 `npm run generate:status` 更新。（2026-09-16 同步过一次：`SALE_ACTION_RULES` 的 `adjust.from` 补上 6「部分占库」、`release.blocked` 补齐，此前生成物落后于后端常量；该常量目前在前端**没有消费方**，所以那次漂移未造成行为差异，改动销售动作表时仍必须重新生成。）
- 状态展示统一 `StatusBadge` / `SoftStatusLabel` 与 `statusTone.ts` 语义色，不硬编码彩色 Badge。
- 库存总览三个数量卡只信原接口首批同一只读SQL提供的完整 `stats.quantitiesByUnit`，按基本单位分开；取齐明细不代表跨批数量同快照。缺统计字段、覆盖维度数不符或统计不完整时显示待核，不回退猜量；未知单位/数量及占位旧数据、刷新/暂停/失败不输出精确合计。保留每单位原总卡“在库减预占、最低零”公式，不改逐商品占库判定或单位换算。现有5,000条明细上限不扩大，截断明确已读取/匹配数；有完整服务端统计时数量卡与截断明细分别表达。超过3种单位在原卡内按需展开共享虚拟表格，无新弹窗/分页。回归见inventory/index.quantities.test.tsx、InventoryQuantitySummary.test.tsx、inventoryQuantities.test.ts，5000规模为jsdom模拟；预占弹窗使用下述连续快照协议；真实GUI设备验收另记。
- 收货详情的「上架状态」旁提供按需打开的「库存生效说明」，沿用共享 Popover 与可见标签生命周期，分别解释保存/打印、PDA 实收、扫码上架及整单自动结算。已实收条码可在收货中上架，现货可用量仍受销售预占影响；说明不计算库存、不改变执行权限、不增加常驻备注。组件验证见 `detail.presentation.test.tsx`，真实设备验收另行记录。
  该组件的键盘回归使用仅开发依赖 `@testing-library/user-event`/`@testing-library/dom` 模拟 Enter、Space 和 Escape，并核关闭后焦点返回原按钮。共享可见性规则由真实 `SectionVisibilityContext` 验证：隐藏时浮层不渲染，恢复保留原展开状态；已关闭后隐藏/恢复不重开。测试不调用业务写入；三种临时破坏分别证明键盘、焦点与可见性断言有效，组件已原样恢复。此证据仍是 jsdom 组件模拟，不代替真实GUI、键盘或设备验收。
- 编辑态必须可分辨：编辑已有记录的页面/弹窗标题旁用 EditModeBadge；脏检查一律与进入编辑时的基线比较，明细行用 dirtyItems() 剔除 units 等多计量单位投影。见 docs/edit-vs-default-state-2026-09-18.md。
- **打开即编辑的配置页必须有只读默认态（2026-09-18，用户澄清后）**：`/settings` 系统设置、`/permissions` 权限管理、`/carrier-accounts` 快递账号绑定、`/stockcheck/abc` 分批盘点规则这四页**打开一律是只读默认态**，点「编辑 / 编辑规则」才进入编辑态（带 `EditModeBadge`，主按钮 `保存修改`、`取消编辑`）；**保存成功后必须自动回到只读默认态**——只弹 toast 不算反馈；`取消编辑` 丢弃改动回到已保存值；脏检查只在编辑态生效。权限页在编辑态切换角色前先确认放弃未保存勾选；系统设置的 Logo 上传只在编辑态出现。记录与实测见 `docs/edit-vs-default-state-2026-09-18.md`。
- DataTable 列宽独立调整：只改目标列，超出横向滚动；所有业务列都可拖动调整顺序，表头分隔线支持拖动/双击适应内容/方向键微调；表格上方不再有「恢复默认列宽」。见 docs/table-column-resize-2026-09-06.md。
- `DataTable` 空态保留表格内跨列单元格，空态内容以横向滚动容器的可视宽度居中；宽表左右滚动时普通文案和自定义操作仍可见、可交互。
- 普通商品明细表使用 `ResizableTable` 复用同一套列宽把手和像素记忆，包含操作列；表头与调用方单元格保持相同字段顺序，不读取旧记忆重排表头。库存总览、商品/客户/供应商选择器、普通销售明细、调拨、采购/销售退货和批次商品汇总已接入；行编辑器、虚拟行及业务事件仍由原调用方持有。商品选择器不再增加空白选中标记列，沿原整行选中、ARIA与确认交互；实际批量选择复选框列保留。报表分组/合计表、打印模板等特殊表不在此批转换范围。
- `DataTable`、`ResizableTable` 与销售/采购/收货录入表共用 `TableColumnHeader`，统一标签对齐、换行和列宽把手；排序按钮、列重排事件、表体和虚拟行仍归原表。ERP作用域内表头统一12px/500、18px行高、10px×16px内边距及相同底色/底边线，不再在各业务页额外增加表头留白。统一开单实际使用的 `CommercialPicker` 普通/成套两种选品表亦复用8列 `ResizableTable`，保留参考价格、库存语义提示及原读取/选择守卫。
- `fluid` 表格默认比例布局先将有效列权重（含旧比例记忆）归一。最小表宽由每列可读下限除以该列占比取最大值计算，普通列一般为 96 px，显式窄像素参考值可更小，操作列为 128 px（均含内边距）。调用方可用 `TableColumn.minWidth` 覆盖。勾选列按页面配置另占固定宽度，业务 `<col>` 仅用归一纯百分比，由fixed-table分配余宽；不得使用Chrome会忽略的混合百分比/像素calc。窄屏在表格内部横向滚动，不压成逐字竖排；商品身份继续完整显示，操作列与其他列一起横向滚动，表头和表体不为操作列增加sticky、单独底色、左边框或阴影。手动调整后仍为用户保存的像素布局，实测宽度不超过 80 px 时向左调不放大、不保存，向右及普通宽列仍使用 80 px 手动下限。拖回原位或取消不改偏好。
- 开单提效：销售/采购新建与草稿编辑首次保存后集中列出填写问题；销售空占位行忽略、采购空商品行必须补全；销售异步定价手动改价优先。见 docs/order-entry-efficiency-2026-09-12.md。
- 销售录入的价格解释由本次客户查价响应的 `source` 区分客户价格表与等级价，价格表名称沿用 `priceLevelName`；旧响应缺少来源时明确显示来源未提供，不据 `priceLevel` 或客户配置推断命中价格表。默认商品价、手动价分别标明，编辑/改单打开的既有行显示“原订单价（历史来源未留存）”，不请求今天的客户价格倒推。`priceExplanation` 仅是界面投影，保存的 `priceSource` 仍为 `list/default/manual`，金额仍取录入数量 × 当前单价；新建、编辑、改单通过 `serializeSaleItems` 排除 `_key/units/priceExplanation`，脏检查同时排除来源解释。单价注明“每录入单位”，数量下说明基本单位数量；辅助单位尚未取得合法换算系数或读取失败时显示“基本数量：待确认换算”，不把回退系数 1 作为确证量，取得换算后才显示基本数量，商品身份分列保留。切换客户仍重新查价（含原手动价），手动输入取消在途价格请求，旧客户/商品回调不得覆盖现行数值或解释；切换录入单位沿用原量价规则，不另建换算定价源。回归见 `useSaleOrderForm.test.tsx`、`SaleOrderItemsTable.price-source.test.tsx`、`index.price-source.test.tsx`；这些组件/API mock 验证不代表生产或真实设备验收。
- 大列表优化：商品/库存/销售/履约待办/条码打印/操作日志在 ≥200 行时用共享 VirtualTableBody 虚拟滚动；隐藏列表用 useVisibleQuery 解除订阅并取消在途请求。见 docs/operations-optimization-2026-09-12.md。
- 复用 DataTable、TableActionsMenu、QueryErrorState、finder、usePermission、useDirtyGuard、useInvalidate 等已有结构；keepAlive 表单在挂载/参数变化时重置，未保存内容有退出保护。
- 弹窗内浮层与日期日历：DialogContent 居中不得用 translate-x/y-[-50%]，统一 inset-0 m-auto h-fit；PopoverContent 不用 Portal，碰撞避让边界固定视口。见 docs/dialog-datepicker-popover-clip-2026-09-18.md。
- 账款/对账六类写入或宽明细弹窗拆为 components/shared/payments/ 下独立组件，外壳统一 AppDialog（**右下角拖拽改尺寸** + 按 `dialogId` 记忆尺寸到 `localStorage: flowcube-dialog-size-{dialogId}`；**位置每次打开重新居中、不可拖动移动、也不持久化**——2026-09-19 浏览器实测，详见 `docs/local-ui-acceptance-2026-09-19.md` 第三轮）；小功能仍用轻量 DialogContent，只换外壳。见 docs/payment-dialogs-appdialog-2026-09-18.md。
- 桌面端判定使用运行时 `window.flowcubeDesktop`，不能用构建 flag 把浏览器误判成 Electron。
- 官网候选参考源码保留于 `frontend/src/pages/landing-preview/`，不注册路由、不替换正式入口；正式页面使用用户已确认的 `frontend/src/pages/landing/` 第一版。候选历史验证见 `docs/landing-preview-2026-09-12.md`，当前采用记录见 `docs/landing-adoption-2026-09-12.md`。
- 系统品牌采用已确认的蓝底双曲线 F；官网、ERP/PDA 登录页、PDA 首页通过 `SystemBrand` 复用本地哈希资源。网页 favicon/触屏图标、桌面程序/安装器、Android 普通/圆形/自适应图标与启动屏由 `scripts/generate-brand-icons.cjs` 从 `docs/branding/flow-icon-approved.png` 导出。公司 Logo 仍只用于 ERP 顶栏/单据打印，保持公司图优先及文字回退，不混用。素材、生成方式与验收见 `docs/brand-icons-2026-09-07.md`。
- 用户术语沿用“批次、滞销、存放时长、分批盘点、型号、供应商型号”，不为改文案变更权限码、路由或数据库列。
- PDA 不做离线自动重放；超时、5xx或丢失响应保留原请求键和正文，只查询本人原动作结果。`resolveServerState` 的旧任务状态兜底不再确认原提交，当前进度、历史收货量、相同条码数/盘点总数均不能代替原结果。

- PDA 收货页没有扫码框：点选「待收商品」卡片，点「打印并登记」即提交；一个商品收完后自动切到下一个未收完的。scannedBarcode 不再发送。见 docs/pda-receive-remove-scan-2026-09-14.md。
- **边收边上架（2026-10-01）**：继续收货只由任务阶段 1/2 决定，不能被上架进度覆盖；状态 2 保留“继续收货”，有实际待上架容器同时提供“扫码上架”，状态 3 执行上架。`putaway.from=[2,3]`；状态 2 当前实收已全部上架时明确“已收到的货已全部上架，仍可继续收货”，无待上架量不展示空扫码，4 真正完成与 5 已取消分别解释。收货阶段、打印/上架进度、异常分开呈现；ERP 应到/已收/未收/已上架/待上架读现有聚合，明细金额标“已上架金额”，收货未结束说明本次未结算。原硬件扫码、稳定扫描键和设备恢复保持。旧收满政策见历史 `docs/pda-receive-partial-lock-2026-09-16.md`。
- 原生绑定相机扫码使用 `useCameraScanner.ts` 的既定本地解码路径，注意预览时 WebView 背景透明、权限引导和关闭清理。浏览器预览不能证明 APK 相机功能正常。
- **PDA 聚焦规则按「这个页面要不要输入」判断**（2026-09-19 用户明确该依据）：**登录页需要输入，自动聚焦账号框是对的**；**扫码作业页不需要输入，进页面与扫码结束都不得自动聚焦输入框**（软键盘会挡住扫码视野），只有用户点「手动输入」按钮才渲染手输框并聚焦。统一用 components/pda/PdaScanner.tsx，该组件不再提供 autoFocus；判断新页面时套用同一条依据（需要键入的可聚焦，扫码/浏览类不得聚焦），不要按「统一体验」把两类页面拉平。`tests/pda-scan-focus-contract.test.js`（`npm run test:pda-scan-focus`）机械守住：除 `login.tsx`（需要输入，`autoFocus` 是正面实现）外的 PDA 页面不得出现 `autoFocus`，且 `PdaScanner` 里每处 `.focus()` 必须自身带 manual 语义——聚焦只能由点「手动输入」触发（反向验证：给作业页加 `autoFocus`、或在挂载 effect 里自动聚焦，都必须失败）。见 docs/pda-scan-default-mode-2026-09-17.md。
- **i6310pro 硬件扫码接收**：v0.10.7 原生 `PdaScanBridge` 首次加载时默认启用受保护的厂商广播，`usePdaScanner` 送往现有扫码页面；键盘事件路径继续用于浏览器预览及非厂商设备。用户已在真机确认默认直接扫码、上架页点扫码区手输及退后台后记事本键盘扫码正常。库存查询的临时扫码模式开关已随 v0.10.8 移除，统一扫码条与「手动输入」按钮也已随该版发布；本版 i6310pro 真机操作仍待单独验收。退后台恢复原键盘模式。不能为修复无焦点扫码而给作业页加隐藏输入框；真机验证边界见 `docs/pda-scanner-broadcast-2026-09-23.md`。
- **PDA 扫码条统一交互**：拣货、收货上架、分拣、拣货退回、改单确认、盘点、库存查询及其它允许手输的 `PdaScanner` 页面统一使用底部扫码条。默认不渲染或聚焦条码输入框，直接按硬件扫码键；只有点扫码条内的「手动输入」按钮才打开并聚焦手输框，点扫码提示文字不弹键盘。手输条码与硬件扫码走相同的业务处理与服务端校验；盘点数量、收货批次等业务字段仍按原流程手填。原本强制扫码的页面仍不提供手输入口。拣货页输入区上方重复的箭头提示卡已移除。
- **PDA 页面高度**：`PdaLayout` 外层已有 `100dvh` 最小高度及上下安全边距；内层页面的 `min-h-screen` 在 PDA 范围内扣除这两处边距，避免内容未满屏时仍能向下滑动一小段。内容超过一屏时继续正常滚动，不能靠隐藏溢出裁掉操作区。
- **PDA 实体返回键与息屏**：Android `MainActivity` 不拦截返回键、不强制屏幕常亮；独立 PDA 路由的 `PdaHardwareBack` 接收 Capacitor 返回事件，作业页返回上一页（没有历史时回工作台），工作台和登录页退到后台。原先为浏览器共用路由插入的历史占位仅用于非原生环境，不能在 Android 上吞掉实体返回。屏幕超时遵从设备系统设置，不由应用无限延长。
- **PDA 操作反馈只显示一条（统一收拢为 `PdaFlash`）**：PDA 布局（`PdaLayout.tsx`）不再挂载桌面 `AppToast`，改由 `PdaGlobalFlash`（复用 `PdaFlash`）统一承接 `toast.*` 全局提示；页面扫码与作业结果由 `PdaFlash` 显示，已由页面接管的 API 请求设置 `skipGlobalError`，且页面级 `usePdaFeedback()` 触发时会立即清除活跃的 `PdaGlobalFlash`，彻底消除同屏双横幅；条码刚被读取时不提前显示绿色成功，等业务校验完成后再反馈。上架页的流程反馈与回执确认反馈共用一处 `PdaFlash`；未由页面接管的 PDA 全局提示经 `PdaGlobalFlash` 居中显示且最多 1 条。保留声音与震动，但必须有可见的结果提示。扫码回归保留真实键盘监听和流程引擎，见 `frontend/src/pages/pda/putaway.test.tsx`、`frontend/src/components/pda/PdaGlobalFlash.test.tsx` 与 `docs/pda-putaway-scan-investigation-2026-09-22.md`。
- **可选扫码日志失败不占用作业状态**：`useOfflineScan` 的错误/撤销日志请求可由页面的onLogFailure接管；拣货页用原PdaFlash显示API中文错误并关闭全局重复提示，无页面接管时沿用 `PdaGlobalFlash` 全局提示，随后处理拒绝，不等待日志、不写业务待确认状态、不阻止下一次扫码。拣货页原 `finally` 释放scanning与一秒同码防抖保持。日志写失败不能冒充拣货失败或成功；撤销日志不是业务撤销动作。`auditLogRecovery.test.tsx` 用真实拣货页/扫码监听/hook/Axios错误处理/PdaFlash与 `PdaGlobalFlash`，覆盖400/500后下一次键盘扫码及日志未返回时作业按钮不忙；撤销日志当前没有拣货页控件，以测试控件调用页面实际hook的logUndo，不冒充真实撤销GUI。关键业务动作hook仍受控，证明页面scanning及可选日志不阻塞，不代替关键业务待确认状态机验收。
- 错误提示保真：AppError 未显式带 code 时后端不再兜底 CONFLICT/BAD_REQUEST 通用码；前端 resolveApiErrorMessage() 对通用码一律以后端原文优先；新增 4xx 必须带 code 或给中文原因。见 docs/acceptance-issues-fix-2026-09-17.md。
- **PDA 打包页必须显示箱贴打印状态**：`GET /api/packages?taskId=` 返回每箱 `printStatus`，打包页显示「箱贴：待派发/已打印/打印失败」并在完成打包按钮上方常驻告警（列出待处理箱与出路：重新入队打印、ERP「条码打印查询 → 出库条码」重打、启动绑定打印机的桌面端）。「箱贴未打印成功不得进入待出库」是**服务端强制规则，不放开**；放开的是「看不见原因」。调拨调出页同理显示「剩余可调量」，因为整容器调拨要求容器数量不超过剩余计划量。
- **ERP/PDA 文本显示**：ERP 业务字段、备注、异常原因、分类路径和选择结果允许换行，禁止省略号和行数截断；PDA 区分总览与详情，规则见下一条。公共表格按内容增高，选择框按内容增高，工作区标签展示完整名称并横向滚动。图表采用多行坐标标签，增加图高并允许滚动。`frontend/src/lib/textWrapping.test.ts` 以语法树检查样式，仅精确允许 `PdaOverviewText` 的总览辅助文字截断，并包含反向验证。
- **PDA 编码优先、总览与详情分层**：拣货汇总保持单列。商品总览使用 `PdaProductIdentity view="overview"`：编码在首行加粗完整显示，商品名称作为次要信息单行省略；任务列表突出单号，客户/供应商/仓库等辅助文字可用 `PdaOverviewText`。进入商品作业或任务详情使用 `view="detail"`，名称、规格等完整换行；编码与条码不省略。盘点商品全名放在详情正文，顶部优先编码。详见 `docs/pda-code-first-2026-09-22.md`。
- **PDA 拣货商品汇总**：单列卡片在商品编码、名称之外显示待拣数量与单位、已拣/共需、关联单数；有值时补充型号、颜色、供应商型号。关联单数按不同业务单计（销售单按 ID、退货单按类型及 ID），同单多任务仍展开任务选择；无单据归属的任务按任务计。只有一个任务时沿用原任务启动流程直接进入；多个任务先显示销售单号、客户、仓库和任务状态，再由用户选定任务。汇总接口一次返回所有关联任务的选择信息，不受任务池首页 50 条上限或 `GROUP_CONCAT` 长度限制。订单列表与商品汇总的数量最多显示两位有效小数，不取整。
- **PDA 列表必须即时刷新**：拣货「商品列表/订单列表」的刷新按钮同时刷新两个查询，拣货动作后作废两个列表缓存；收货、打包、复核、调拨、盘点、退货列表统一 `refetchOnMount: 'always'`。keep-alive 下组件常驻，不这样做就会出现「订单列表已空、商品列表仍显示待拣 0/2」或「ERP 刚派发的单据看不到」。`npm run test:pda-list-refresh` 机械守住：只扫 `useQuery({...})` **声明块内部**的列表类 `queryKey`（`invalidateQueries` 等同名调用不算——第一版没区分，把 21 处失效调用误报成违规；详情查询必然带 id 参数故不在范围内），且文档点名的七个 key 必须仍被扫到，防止删/改页面后守卫静默失效。
- **库位扫码按「编码或条码」解析**：PDA 上架/调拨调入**不得**用 `R<数字>`/`LOC-*` 前缀卡格式（历史库位编码是 `SH-A01`、`SMK-396842` 这类），统一交给 `GET /api/locations/code/:code`（后端匹配 code 或 barcode）；归属仓、状态、范围仍由服务端校验。迁移 245 回填历史库位 `barcode`（`R+6位ID`）。**盘点单不允许 0 明细**：创建时取不到在库商品直接报错；PDA 待盘点列表用 LEFT JOIN，历史空单也会显示并提示去 ERP 取消。
- **列表与图表的呈现约束**：`DataTable` 的操作列按普通列呈现，随整张表横向滚动；所有表头使用同一背景，表体单元格统一继承整行底色，不为操作列叠加固定定位、左侧竖线、独立背景或阴影。分布类图表（各仓库存价值分布、账户余额分布，含财务看板「账户余额分布」饼图）统一走 `frontend/src/lib/topSeries.ts` 的 `limitTopSeries`（`TOP_SERIES_LIMIT = 8`）+ 「其他 N 个」，不得按主数据条数全量成系列，也不得在页面/组件里另抄一份常量与切片逻辑，饼图「其他」切片用中性色而非轮回到 `PIE_COLORS[0]`；`npm run test:chart-series-limit` 机械守住（2026-09-19 财务看板饼图曾漏改：94 个启用账户 8 色轮转 12 轮，见 `docs/chart-series-limit-2026-09-19.md`）；图表小组件用 `ChartWidgetShell` 只在可见标签内挂载（避免在 `display:none` 容器里报 width(-1) 并渲染空图），文字/交互型小组件仍用 `WidgetShell` 以保留本地状态。操作日志列表的「操作内容」按业务接口映射成「模块 · 动作」，未映射的显示方法 + 路径，不允许整列都是「系统接口访问」。`AppToast` 对 5 秒内同类型同文案去重。
- **部门管理操作层级**：行内「新增子部门」沿用商品分类页的轻量加号样式，展开与收起作为一组次级工具按钮靠右显示；搜索结果自动展开期间继续禁用手动层级操作。
- **列表页不再常驻展示日期筛选提示条**（2026-09-16）：主列表页的日期筛选与销售、采购一致——只在查询弹窗中查看（弹窗初始值即当前生效范围），页面上只保留可逐项移除的筛选 chips；已删除退货单（销售退货）与物流运单两处历史遗留的「创建日期：X 至 Y」横条，后者取代 `docs/sales-group-ui-2026-09-05.md` 中"明确日期"的展示约定。列表计数统一用 `ListSummary`（表格下方）；物流运单沿用其"当前显示数量"口径（自动取齐上限 500，不代表业务总量）。
- **查询弹窗「重置」＝回到该页面的默认窗口**（2026-09-17）：各 `*QueryDialog` 新增可选 `resetValues`，重置把日期恢复成该页面的默认口径（单据类与操作日志/库存流水 = 最近 7 天、物流运单 = 当天、退款单/处置/放行 = 不限），不再一律跳成"今天起"。页面要传与自身 `effectiveStartDate/EndDate` 兜底一致的值（如 `resetValues={{ startDate: defaultRange.start, endDate: defaultRange.end }}`），**新增列表页时两处必须同步**，否则「重置」和「打开弹窗看到的范围」会对不上。`PaymentQueryDialog` 早已用 `clearValue` 表达同一语义（账款页默认跨日期看未结清），沿用不改。

## 前端审计修复的行为约束（2026-09-22）

### PDA 作业交互复核（2026-09-23，本地待发版）

- PDA 工作台入口的权限集合必须与目标路由 `required` 一致；拣货、复核、打包按任务查看权限显示进度，实际操作还需要对应岗位与执行权限。岗位徽标优先显示用户实际角色名称，不把未知角色 ID 猜成拣货员；开发账号身份沿用 `visibleAccountIdentity` 隐藏。
- 任务列表请求失败要显示「加载失败」及当前页重试，不能用空数组显示「暂无任务」。收货、调拨、销售退货、盘点、拣货商品视图、复核、打包、改单和拣货退回均按此处理；上架、改单及拣货退回详情读取失败也提供重试。
- PDA 登录密码可见性按钮须有动态可读名称并可用键盘聚焦；页面允许用户缩放。网络待确认黄条用深色文字。返回、刷新、扫码手输/确认/取消、盘点移除和工作台检查更新等小按钮保持至少 44px 高的触控区域。
- 上架偏离推荐库位的第二次同码实扫，只有在等待该确认时才允许同源扫码在 300ms 后再次提交；双通道回放和更短的硬件抖动继续拦截。手动输入仍只由显式按钮触发。

- **未保存页面的浏览器前进/后退**：`main.tsx` 在 `createRoot` 前初始化 `workspaceHistoryGuard` 单例，保证登录后才挂载工作区也先于 Router 监听；`KeepAliveOutlet` 只同步位置快照并在卸载时停用。单例拦截 `popstate`，先恢复当前历史条目，再询问是否离开；确认前 Router 与页面不切换，取消后仍可再次后退。恢复必须保留完整文档 URL、hash 内查询参数、文档查询参数及 `history.state`。HashRouter 有 `idx` 的历史使用 `history.go` 恢复与继续，保留前进栈；外部无 `idx` 写入使用完整 URL/state 恢复当前条目，确认后通知 Router，不保证外部未知历史的遍历位置。HTTPS 行为由 `KeepAliveOutlet.test.tsx` 覆盖；`node scripts/browser-smoke/dirty-navigation.cjs` 用独立命名浏览器验证真实 Chromium 的 `file://`、确认/取消及前进历史，并在结束时关闭并核验会话。该验证不等于真实 Electron 壳验收。
- **跨页自动取齐**：`collectAllRecords` 对稳定记录身份做跨页及批内重复检测，发现重复整体失败，不去重后伪装为完整结果。默认记录使用 `id`，无 ID 的库存聚合行保留商品、仓库及库位复合维度；聚合或非 `id` 主键接口必须由调用方显式声明：低库存是商品 `id` + `warehouseId`，授信预警是 `customerId`，待审批复用 `pendingTaskIdentity`：优先 `entryKey`，旧任务才回退 `taskId`，单据入口缺身份即拒绝（同一审批实例可以有多个任务），条码查询是 `category` + `recordId`。策略经 `payloadClient.get` 第三个参数传给 `collectAllRecords` 第四个参数，不进入 Axios 配置、参数或请求载荷；显式策略缺关键字段时整体失败。往来台账事件和承运商直接汇总仍沿用记录 `id`。无稳定身份的文本行不以内容相同判断重复。总数/页码变化、空续页、中止与有界截断保持既有规则；仅凭分页响应不能证明读取期间未发生同总数的缺失或无身份行变化。
- **仪表盘工作区轮询**：摘要、PDA 绩效、仓库运营、待审批查询使用 `useActiveWorkspaceTab` 同时控制 `enabled` 和 `refetchInterval`，隐藏的工作区及页内 section 不轮询、不响应后台失效刷新，显示后恢复；queryKey 保持共享，文档后台暂停继续由 React Query 默认焦点机制处理。`useDashboard.polling.test.tsx` 覆盖四类查询的隐藏、恢复与共享键。

## 界面术语口径（2026-09-19 全量文案审计后固化）

> 这些词原本散落在 `docs/proposals/13-条码与序列号融合.md`、`docs/release-notes/0.4.57.md`、`0.3.87/0.3.88` 等历史记录里，**因为没有写进本文件、也没有守卫，执行力度不均**——「序列号」清理干净了，「容器」「履约」却大量残留。现汇总至此，由 `npm run test:copy-conventions` 机械守住。

| 概念 | 界面统一用 | 不再使用 |
|---|---|---|
| 收货生成的库存单元（`I` 码） | **库存条码** | 容器、库存容器 |
| 散件常驻盒（`B` 码） | **塑料盒** | 容器、周转箱 |
| 打包后的包裹 | **箱 / 箱子** | 容器 |
| 拣货批量单 | **批次 / 批次号** | 波次、批次单号 |
| 库位的 `zone` 字段 | **库区** | 区域 |
| 库位的 `aisle` 字段 | **通道** | 巷道 |
| 客户或供应商（财务往来） | **往来单位** | 往来方 |
| 审批终态 | **已批准** | 已通过 |
| 账户与台账金额 | **余额** | 结余 |
| 错误码与接口原始返回 | **技术详情**（折叠，标注"反馈给管理员时提供"） | 把错误码 / 原始 JSON 直接摆给业务用户 |

> **后端的 `AppError` 消息同样算用户可见文案**：它们经 `toast.error(e.message)` 直接弹给用户，受同一套禁用词约束。`npm run test:copy-conventions` 会扫 `backend/src` 里每条 `new AppError('…')` 的消息文本（注释与标识符里的领域词不管）。2026-09-20 补这条之前，后端积了 66 处「容器」、8 处「波次」、4 处「会话/快照/回执」——前端早就改干净了，用户点一下还是能看到「容器不存在」。

**面向用户文案的禁用词**：容器、波次、主链、缓存、缓存漂移、落库、口径、科目地基、服务端、回执、拉取、渲染、会话、令牌、事实源、快照、`userId`/`createdAt`/`avg_cost` 等字段名、数据库枚举（如 `ACTIVE`）、变量名（如 `API_BASE_URL`）、`sha256`/`APK`。实现细节一律收进折叠的「技术详情」，或译成用户能懂的动作与后果。

**对外页面（`/portal/*` 与官网）另有一套更严的标准**：读者是不登录 ERP 的客户，内部财务/技术词一律不进文案。
- 命名不用「门户」（portal 直译），用「查询」——「客户对账门户」→「客户对账单查询」；菜单分组同理。
- 「核销」对客户说「已结算 / 未结算」；「只读」说「本页仅供查看」；不要出现「本司」（视角混乱）。
- 官网 `pages/landing/updates.ts` 是**历史发布记录**，如实保留当时措辞，不按今天的口径回改——这是 `test:copy-conventions` 里唯一的豁免。

**标签命名**：页内标签反映**这份单据是什么**，工作区标签反映**我在看哪一个子页**。
- 单据详情的信息页签按单据身份命名，不再一律叫「订单信息」——收货、调拨、批次、盘点、退货、申请、报销、运单各有其名（`OrderDetailSections.tsx` 的 `INFO_LABEL`）。
- 明细类页签用具体名词：「拣货明细」「退货明细」「调拨明细」「盘点明细」「库存条码」「标签打印」「装箱与打印」；不用「取货明细」「条码明细」这类含糊或同名不同物的叫法（「取货明细」曾同时指波次拣货与采购退货）。
- 合并页（采购建议 / 报表中心 / 仓库运营）的工作区标签用**子页名**（「经营概览」「批次效率」），而不是组合名——组合名会让组内切换后的标签纹丝不动，用户看不出当前在看哪个子页；标签宽度上限 7rem 也放不下「组名 · 子页名」。
- **详情页的标签用业务单号，不用数据库主键**：`routePatterns` 的兜底名（「销售单 #3260」「运单 #12」）里的数字是主键，用户在标签栏上认不出是哪张单，也与「从列表点进来」时不一致（列表入口传的是 `orderNo`）。详情页数据到位后调 `useWorkspaceTabTitle(order?.orderNo)` 换成单号；两个实现约束：用 `updateTabTitle`（不能 `addTab`，否则数据晚到会把用户从别的标签拽回来）、路径取 `TabPathContext`（不能用 `location`，keep-alive 下非激活标签同样挂载会把标题写错标签）。首帧缓存已命中时必须等待父级注册标签后再写单号；静态列表标题按现行路由名更新，不能把历史名称误当单号保留。
- **标签名控制在 7 个汉字以内**：工作区标签宽度上限 `7rem` 且 `truncate`，超了就直接看不见（`总账 / 试算平衡`、`会计期间 / 期末结转`、`合并报表 / 账套`、`商品分档与分批盘点规则` 都因此改短了）。标题里也不再用「A / B」斜杠拼接。标签元素带 `title` 悬停提示，但别指望用户去悬停。
- **菜单名、工作区标签、页面标题三者必须同名**：菜单名与标签都取自 `routeDefinitions.title`，页面标题则该写成同一个词。反例：`/sale` 菜单与标签叫「销售管理」、页面标题却写「销售订单」，而采购侧两边都是「采购订单」——只有销售侧不对称，用户从菜单点进去会以为进错了页面。跳转按钮的文案（如「查看销售订单」）也须跟同一口径。

**选择器统一**：「从弹窗里挑一条记录」的字段一律用 `components/shared/PickerField`——外观是**输入框样式 + 已选时的清除 X**，点击弹出 Finder。它合并自两个组件：表单用 `FinderTrigger`（做成输入框样、无清除），查询弹窗用 `QueryPickerField`（做成按钮样、带清除），于是同一个「选客户」在销售单表头与销售查询弹窗里长得不一样，用户不知道这里能不能打字。高度由 `className` 决定：查询弹窗传 `h-9`（与同排的 Select / Input 对齐），表单用默认 `h-10`。禁用状态同时覆盖主按钮和清除按钮。**真需要输入关键字筛选的场景（如客户列表搜索、超额放行页搜索）仍用原生 `Input`**，不要拿 PickerField 冒充输入框。

**金额显示统一**：金额一律走 `lib/format` 的 `money()`（带 `¥`）或 `amount()`（会计凭证借贷方，不带符号），不得手写 `¥{x.toFixed(2)}`——后者没有千分位，`¥1234567.89` 在列表里读不出位数；空值还会显示成 `¥0.00`，让「没有数据」看起来像「金额为零」。统一后空值一律 `—`，负数一律 `¥-20.00`。仪表盘 `components/dashboard/chartTheme` 的 `money` 就是 `lib/format` 的再导出，不要再另存实现。**数量走 `qty()`，与金额分开**：数量是 `1.2 公斤`，写成 `1.20` 是错的（金额正好相反）。`lib/format.ts` 的 `qty()` 整数就显示整数、小数保留有效位（上限 2 位，对应库存精度 `DECIMAL(*,2)`）、空值 `—`。此前全仓有 8 处各自定义的 `formatQty`/`fmtQty`/`num`/`qty`，至少 4 种口径——固定两位的把 `1.2` 显示成 `1.20`，`String(n)` 的连千分位都没有。

**唯一入口由守卫钉住**：除 `lib/format.ts` 外，任何文件都不得自己配 `minimumFractionDigits`/`maximumFractionDigits`——金额用 `money()`/`amount()`，数量用 `qty()`。上一条只拦 `¥` + `toFixed(2)`，漏掉了同义的 `toLocaleString` 写法（台账、发票、会计报表、退款、处置就是这么留下来的），改成拦特征配置项后换写法也拦得住。

**打印管线走同一口径**：单据表格的单价/金额列、合计行、单头合计，以及模板编辑器预览的明细与样例数据，全部是 `money()`——客户拿到的销售单、供应商拿到的采购单同样是给人看的，没有理由不带千分位。唯一的刻意例外是以「万」为单位的库存价值卡片（`¥1.23万`，位数本来就短），逐条登记在 `tests/copy-conventions.test.js` 的 `MONEY_ALLOW`，失效即守卫失败。单价 tooltip 里的 `toFixed(4)` 是精确值，不套用金额格式。

**数量输入联动商品精度**：商品可以设「只能整数」（迁移 254），因此数量输入框的 `step` 一律走 `lib/qtyStep.ts` 的 `qtyStep(allowDecimal)`，不再写死 `step="0.0001"`。某一行是否允许小数用 `hooks/useProductQtyPolicies.ts` 按需批量查（每批最多 500 个正整数 ID，空列表不查询；5 分钟缓存，商品保存时随 `products` 查询一起失效，与明细行数据来源无关），**查不到时按允许兜底**——宁可让用户先填、由服务端拦下，也不要因为一次查询失败就把整数框锁死。`step` 本身**不是校验**，它挡不住键入；所有数量框必须显式使用 `<Input quantity>`，在输入、粘贴及失焦提交前校验有效小数位，三位及更多直接拒绝并提示，不悄悄四舍五入；尾零不计入有效位，整数商品同步按 `step=1` 拒绝小数。销售订单提交与占库/释放/出库分配还须校验草稿。后端 `utils/qtyPrecision.js` 独立校验。金额、单价、换算率不得加 `quantity`，换算率展示保留原精度。采购单与 PDA 拆分原有只收整数的规则保持不变。

**日期输入统一**：业务日期字段一律用 `components/shared/DatePicker`——外观与 `Input` 一致，可直接键入 `yyyy-MM-dd`（失焦或回车提交，非法输入回退上一个合法值），也可点左侧日历图标弹出选择。**不得再用原生 `<input type="date">`**：它的取值格式、清除能力与空值表现随浏览器/Electron 版本变化，且与同排的 `Input` 视觉不齐。唯一例外是桌面小组件里的玩具输入（PDA 收货页的批次/效期日期输入已于 2026-12-08 随批次效期功能退役而移除）。

**确认弹窗的两种入口**：命令式 `confirmAction({...})`（`@/lib/confirm`，配合全局挂载的 `GlobalConfirmDialog`）与受控式 `<ConfirmDialog open=... />`（`@/components/shared/ConfirmDialog`）。**两者最终渲染同一个组件**，视觉与按钮文案一致，不存在「同一个操作两套弹窗」——差别只在调用方式：**默认用 `confirmAction`**（无需在页面里维护 open 状态，适合列表行内操作）；需要自己控制开关时机、或要把确认框嵌进既有受控流程时才用 `ConfirmDialog`。新增确认框不必为了「统一」回头改造既有调用点。

**句式**：
- 加载态——纯加载用「加载中…」，带对象用「正在加载XX…」；动词一律「加载」，不用「读取」。
- 成功提示——「对象 + 已 + 动词」（如「销售单已保存」，而不是「保存成功」「已保存」）。
- 兜底失败提示——「现象 + 下一步」（如「保存失败，请重试」），不写只有「失败」的裸文案。
- 空态——`EmptyState` 的 `no-data` 用标题「暂无数据」+ 一句下一步，不再写「暂无记录」等同义副文案。
- 确认框——破坏性操作默认按钮「确认执行」，普通确认「确定」；调用方按需传 `confirmText`。
- 人称——全站统一用「你」，不混用「您」。

**改文案的验证要求**：跑 `npm run test:copy-conventions`、`./frontend/node_modules/.bin/tsc -p frontend/tsconfig.app.json --noEmit` 与 `npx vitest run`；**文案若被测试断言（`frontend/src` 与 `tests` 里有 200+ 处 `toContain('中文')`），必须同批改测试**。`pages/landing` 与 `pages/landing-preview` 的 index/BusinessStory/ProductContent 是双份同源，改一处必须两处同改。

## PDA 持久化与原生扫码生命周期（2026-09-23）

- `usePendingRequests` 使用页面进程共享的 external store；多个 hook 实例添加、替换、移除同一集合，卸载重挂保持未确认记录。关键写入先通过共享快照的同步 claim 检查并占位，成功后才进入提交状态和执行器；同一事件 tick 的同 hook 或两个同 action hook 只能一个占位成功。持久化采用版本 2、登录用户 ID 与记录的封装；旧数组没有用户归属，只提取 action/requestKey 及必要 requestAction 到独立隔离存储，使用固定文案，不显示原 label/metadata，也不归给当前账号；匹配 action 仍阻断。只有当前账号的成功/失败回执才能自动解除，查无记录或异常不得用业务状态认领；保留用户明确核对未生效后的主动清理入口。用户切换或退出只清除有归属记录，不删除隔离记录；迁移持久化失败时保留原 key。旧会话的异步回调由 `sessionGeneration` 拦截。存储读取失败回退内存；写入失败保留内存 pending，不能解除关键操作阻断。持久化不可用期间不能承诺整页刷新后恢复记录；存储删除失败时，本进程禁止再次恢复旧内容。
- `usePdaFlow` 的 sessionStorage 读、写、删除均只捕获存储异常。读取失败使用初始状态；删除失败不跳过完成回调、不阻断重置；完成后不再把草稿写回。步骤业务错误仍按原流程显示。
- `useCameraScanner` 关闭与卸载都撤销当前扫描、移除监听器并停止已经请求的原生相机。异步监听器注册和支持检测每次返回后核对取消状态；晚到的 `startScan` 完成后补做 `stopScan`，模块级原生所有权跨 hook 卸载重挂共享，等待全部 stop 与监听器清理完成后才允许下一轮启动，不能只等最后一次 stop。关闭后的原生事件不得触发业务回调。原生 mock 只证明调用时序，硬件释放仍须 Android 真机验收。
- 未配置 Sentry 的 `unhandledrejection` 通过已认证的 `/system/error-report` 兜底；只发送固定错误分类与 origin，不发送任意 `reason`、业务对象、原始消息/堆栈或完整 URL。匿名状态不上报，上报失败不产生递归异常；配置 Sentry 时使用其默认 Promise 捕获，不重复 capture 或后端上报。

上述行为由 `usePendingRequests.test.tsx`、`usePdaFlow.test.tsx`、`useCameraScanner.test.tsx` 和 `unhandledRejection.test.ts` 覆盖，纳入既有前端 `test:unit`。

采购预测等返回 `snapshotId` 的分页结果，`collectAllRecords` 必须把首批 ID 传入所有续批，`payloadClient` 将其置入查询参数，并要求续批响应 ID 与首批一致。仍保留总数、页码、条数及记录身份验证；失效错误整体失败，提示刷新，不能显示部分列表。未提供 ID 的既有接口保持原自动分页行为。

## 2026-09-24 操作记录与单据活动

- 操作记录页按服务端页码查询，每页 20 条；API 显式使用 `listMode: 'summary'`，筛选变化时回到第一页，不自动抓取至 5000 条。
- 写请求在进入业务路由前先保存状态码为空的操作意图，响应发送前补全状态与单据事件。进程中断或补全失败留下“待确认”记录供排查；预写失败则不执行业务路由。打印客户端心跳与领取轮询仍按原有过滤规则处理。
- 单据已有业务创建事件时隐藏同单据的通用“创建单据”事件；关联仓库任务按类型及最多 100 个 ID 一批读活动记录，避免逐任务查询。

## 2026-09-27 商品「标签销售价」的只读展示与缓存新鲜度

- **两个价格契约并存，不要合并**：`product_items.sale_price`（"销售价"，被标签变量 `price` 与库存估值回退使用；写入面＝**新建时按价格A初始化 → 普通商品编辑不写它 → 改价审批可把它调成与 A 不同的值**）与 `sale_price_a`（价格A，供商品详情 / Finder / 价目表）是**两套存储**。详情 API 的 `salePrice` **仍按原契约取 A**，另新增只读字段 `labelSalePrice` 暴露原始 `sale_price`。
- **只在商品编辑页的「销售价格」区做只读展示**：标注「销售价（标签使用，改价审批维护）」，并说明"订单报价按客户等级价（上方「价格A~D」）或该客户的专属价目表，**与这里的标签销售价无关**"。**不得**新增经 `PRODUCT_UPDATE` 直接写该列的字段或入口（那会绕过改价审批）；**不新建卡片/弹窗**；**列表与 Finder 契约不变**。
- **审批真正完成后必须失效商品缓存**：`price-change` 审批成功后调 `invalidateAfterPriceChange`（由 `useProducts` 导出），**仅在**后端返回 `finished`（价格已由 `applyApprovedPrice` 落库）时失效 `['products']` 前缀缓存（一并覆盖详情 `[products,id]`、列表与 Finder）。否则商品编辑页会在全局 **5min `staleTime`** 内继续显示旧的 `labelSalePrice`。未 finished 的多级中间步骤不改价格、不刷新；**不使用轮询**。
- **本项只是可见性修复**：**未判定**"`sale_price` 与 `sale_price_a` 谁是权威售价"，也**未**让 A 价审批同步标签价——口径决策仍待业务方明确（见 `docs/export-filters-fix-2026-09-27.md` §18）。
- **回归**：`useProducts.priceChange.test.tsx`（**行为测试**：真实 `QueryClient` + 生产同口径 5min `staleTime`，审批完成后 `useProduct` 取到新价；摘掉失效逻辑即精准变红）。
- **编辑页的草稿与版本基线（2026-09-27，迁移 264 的续项）**：商品编辑页保存时回传的 `revision` 必须与**表单初始值同源**（不要取 render 时最新的 `product.revision`，否则"新版本 + 旧草稿"会绕过服务端 CAS）；**同一商品的后台 query 刷新不再重置表单**（按商品 id 判断是否重建，避免抹掉未保存草稿）；保存遇 **409 版本冲突**时**保留草稿**且**不自动刷新详情**，只提示员工「复制需要保留的内容 → 关闭本页重新打开 → 核对最新价格后再编辑」；冲突提示**只由全局拦截器发一次**，页面内不重复 `toast.error`。
- **编辑页的初始化快照与"关闭重开"恢复规则（2026-09-28 修复后，见 `docs/export-filters-fix-2026-09-27.md` §24）**：
  - **三样东西必须同源**：表单值、提交用的 `revision`、dirty 比较基线，都在**同一次初始化**产出的**同一个快照**上设置。**不得**再拿"随 `product` 重算的初始值"做 dirty 比较——那会把"后台数据变了"误判成"用户改过"（曾在**从未编辑**的页面上显示未保存徽标、关闭时误弹「离开确认」）。
  - **后台 refetch 不得改草稿或 dirty 基线**：初始化以**商品 id** 为界只做一次；同 id 的失效重取既不重置表单、也不改基线。
  - **真正新打开编辑页必须等本次详情刷新成功后才初始化、才允许保存**：编辑页传 `refetchOnMount:'always'`，并以 **`isFetchedAfterMount`** 判断"本次取数是否已完成"；在它之前**不渲染表单、不可保存**。**只加 `refetchOnMount:'always'` 而缺"防缓存首帧初始化"是不够的**——重挂载会**先用 fresh 旧缓存初始化**，`useEffect` 随后因**商品 id 未变**而**跳过**新到的数据，表现为"请求已发生、表单仍旧值/旧 revision"。
  - **`isFetchedAfterMount` 在失败后也会变 true**，故必须**叠加 `isError`** 才能拦住"错误快照"初始化。**首次**刷新失败 ⇒ 整页失败态 + 重试入口，**不显示**缓存旧值；**已初始化之后**的后台刷新失败 ⇒ **保留草稿**（只提示并给重试，不整页替换）。
  - **仅切换 keep-alive 标签**不卸载组件 ⇒ 草稿自然保留；**新建**不请求详情、基线为空表单。
  - **回归**：`frontend/src/pages/products/form.version-guard.test.tsx`（渲染真实 `ProductFormPage` + 真实 `QueryClient`，7 例；摘掉修复即变红）。

### 写操作的请求键（2026-09-29）

- **请求键由「提交动作」持有并在意图内保持稳定**：用 `useRef(createRequestKey(...))`（或既有的 `useIdempotentSubmit`），**成功**或**明确 4xx 业务拒绝**后才轮换；**超时 / 断网 / 服务器 5xx 一律保留**。**禁止**在 api 函数体内每次 `createRequestKey()` —— 那会让「后台已成功、响应丢失」后的重试带新键，后端当成新请求，**同一次意图被执行两遍**（2026-09-29 已退役请购转单的历史复现）。
- **载荷变化即新意图**：同一次提交内若用户**改了内容**再提交，要么换新键（上一笔已确定），要么在**上一笔结果未确认**时**阻止提交**并引导先查回执（`/api/system/request-status/:key`）——不能拿旧键提交新内容（后端会沿用上次内容，用户会以为新内容生效）。现行采购计划转单核对原仓权限、选择范围及原正文，未知结果先查原回执。
- **所有 5xx 视为「结果未确认」**：网关/代理中断、上游异常等**不能证明提交没做成**；`isUncertainError` 把 **500–599 一律**归为未确认（**只看状态码区间、不区分有无业务码**，见 `docs/finance-permission-time.md` 本次补充）。
- **弹窗保留 ≠ 页面重挂保留**：本轮只验证了**模态关窗重开**（组件未卸载、`keyRef` 在内存中保留）；**整页关闭 / 刷新后的键恢复尚未覆盖**，不得据此推广。
- **回归**：[通用幂等提交测试](../frontend/src/components/shared/payments/useIdempotentSubmit.test.ts)覆盖 5xx/4xx 判定。原请购转单用例属于已退役流程，现行路由边界由[采购申请退役回归](../frontend/src/router/purchaseRequisitionRemoval.test.ts)覆盖。

### 2026-09-29 塑料盒作业流（PDA 放货 + PC 还原整件）的恢复边界

- **PDA**：放货 `/pda/fill`（扫整件来源 → 扫目标盒 → 按来源全部放入）与作业 `/pda/split`（扫 B → 逐箱数量或等量快捷 → 生成整件码）都走 `useCriticalPdaAction`：请求键随**持久化到 localStorage** 的 pending 记录一起保存，因此**关页重挂后可扫到本功能的待确认记录**，用**校验过的 metadata** 恢复原盒/原来源/原数量快照，再查回原回执。
  - 恢复时**必须校验** `action` 里的资源 id 与 `metadata` 中的盒 id 一致、且各字段类型与取值合法——不信未知归属或残缺快照，否则会拿别人的记录去查回执。
  - 未确认期间**不得**取消、改目标，也不得按当前界面数值猜成功；确定成功后的内部复位要与「用户主动取消」的 guard 分开，否则成功那一刻的 phase 会让界面永远回不到扫码态。
  - 传输不确定判定要**优先看结构化 code**（`REQUEST_TIMEOUT` / `NETWORK_ERROR`），因为 `api/client.ts` 已把 message 规范成中文，只匹配中文会把超时误判为确定失败并清掉 pending。
  - 设备票据（`secureStorage`）在**浏览器 dev 下是内存态、不持久化**，重挂后需重新绑定——这是设计取舍，不是缺陷。
- **PC（2026-10-01 A3 本地实现）**：仅 `plastic_box.repack.<盒ID>` 改用 `useCriticalOperationRecovery`；付款和 PDA hooks 不变。提交前同步占位并写入 `flowcube_pc_repack_v1:<accountId>`，记录只有版本、账号 ID、原盒 ID、完整 action、原请求键、时间、实际 API 端点和合法数字数量参数。未知版本/非法结构/读失败不删除原记录、不放行自动写；保存失败不发送 POST。
  - 页面详情外显示当前账号所有原记录；详情与还原弹窗也能查询所有原记录，避免 B 的草稿挡住 A 的恢复入口。同盒未确认禁止覆盖；不同盒独立保留。确认 A 只更新 A 的数量、含 A 的列表缓存与 A 的详情/来源/流水，不关闭 B 或改变 B 输入。查看原盒使用现有单盒 GET，仍由服务端校验仓库范围与查看权限；异步读取还须核对详情选择代次，迟到的 A 详情不能覆盖后选的 B。
  - 刷新/重开只恢复线索，**不自动 POST、不自动补打**。`pending/not_found` 保留原键和原内容；显式重试只发送校验过的原参数。首发明确 4xx 可确认拒绝；未知原请求的重试 4xx 仍待回执。`success/failed` 只在安全清理原身份后解除阻断；清理失败显示已确认结果及“记录尚未清理”，允许再次查询/清理，禁止再次 POST。
  - 记录绑定提交时 `apiClient.defaults.baseURL` 的规范化实际端点；浏览器相对 `/api` 使用当时 origin，桌面绝对地址兼容 `file` origin。试点相关 API 传原 `baseURL` + `_erpApiFallbackTried:true`，不改全局候选地址回退。当前端点不同保留记录、提示回原服务器，不向新服务器查询或重放。普通调用/PDA 第四参数行为不变。
  - 每次发/查捕获账号、`sessionGeneration`、端点及完整原记录身份；旧账号、旧会话、旧端点或被替换记录的响应不清记录、不触发当前草稿回调。正常 token 续期不改变代次。执行权限限制新提交和重试；本人原回执查询沿用服务端现有权限规则，撤权后仍能确认已成功/失败的原操作。
  - 成功载荷运行时核对原盒和数量/条码/打印字段；明确错盒继续待确认，残缺数据只说明原状态成功并重读原盒，不能 patch 当前盒。标签降级单独提示，队列/业务成功不代表物理已出纸。
  - 实际 hook/Portal 页面/API adapter 回归：`useCriticalOperationRecovery.test.tsx`、`pages/plastic-boxes/index.recovery.test.tsx`、`api/plastic-boxes.recovery.test.ts`，以及原页面创建/流水错误用例。**本地组件/API 通过不代表真实丢响应 GUI、真机或物理打印已验**，独立浏览器验证另记。

### 2026-09-29 批 B3a：PDA 分拣页扫取货码的冻结与恢复

- 扫**取货码**（整件 `I`）与扫**商品码**走**同一个** `PUT /warehouse-tasks/:id/sort-done`，**不新增平行接口**；取货码按 `{ containerId, binCode }` 提交，商品码保持 `{ itemId, sortedQty }`。
- **结果待确认期间冻结原目标**：扫码入口、`取消/重扫` 按钮都受 `submitBlocked` 约束；页面展示的是**冻结记录**里的定位（task / 原条码 / 分拣格 / 数量），**不**从新的 `hint` 取数——重挂后 `hint` 已丢失，拿当前 hint 会张冠李戴。
- **恢复必须按 `data.allSorted` 区分部分进度与整任务完成**：`allSorted=false` 只能提示「本次已确认（x/y）」，**不得**说整个任务分拣完成；恢复成功要重置扫码态并刷新分拣格数据，避免照着旧提示重扫。
- `resolveServerState` 只认**冻结记录**，并校验**正整数 task/item 与非空分拣格码**；残缺或本批之前的旧记录一律按「无法核对」处理，**不推断成功**。正常提交路径不在 `onConfirmed` 里重复提示（避免与扫码回调双发）。
- 回归 `frontend/src/pages/pda/sort.test.tsx`（4 例：冻结定位、扫码与取消入口禁用、部分进度文案、非恢复路径不提示）。

### 2026-09-29 批 C1：PDA 打包页移出 / 作废的冻结与恢复，及后端稳定键

- **后端**：`remove-item` / `void` 接受 `X-Request-Key`（与 `add-item` 同构），动作 `package.remove-item` / `package.void` **资源级绑箱**；范围 / 设备仓校验**先于**幂等 begin；**重放分支排在明细 / 状态检查之前**（整行已删、箱已作废也能按原键取回原回执）；回执与原操作**同一事务**。**空键行为完全不变**（helper 直接 `{enabled:false}`），不带键的老调用点零影响。**新键是合法新操作**：第二次移出照常生效、新键对已作废箱仍按现有 400 拒绝——**幂等只救同一个操作**。
- **前端**：`remove-item` / `void` 改走 `useCriticalPdaAction`（原先是不带键的普通 mutation）。未确认期间**冻结原目标**：换箱、扫码、新建箱、移出、作废、完成箱子、完成整单都受聚合 `anySubmitBlocked` 约束——**handler 自身也要挡**（不能只靠按钮 `disabled`，否则冻结会被绕过）；冻结卡片显示**原任务 / 原箱 / 原明细行 / 数量**——**不**用当前 `activePackageId` 或列表状态替代原目标。
- **共用「当前待确认」位次必须保留既有成员**：链为 `add → remove-item → void → **finish** → print → finalize`。改动时漏掉 `finishAction` 会让「完成箱子」待确认时 `frozenRecord` 变 null、确认/清除落到 `finalizeAction`，**等于把既有恢复入口改回归**——本批引入该 bug 后已由组件用例钉住。
- **冻结卡片文案按 action 分派**：装箱 / 移出 / 作废各有专名，其余（完成箱子、箱贴打印、完成打包）用记录自身 `label` 组合（`上次<label>（结果待确认）`）；**不得**一律写成「装箱提交」。
- **恢复定位**：`resolveServerState` 用**冻结记录里的原箱 id** 组成 scoped action（`package.remove-item.<箱>` / `package.void.<箱>`）再查，服务端按 `resource_id` 过滤；此外 hook 自身会先用 base action 查**唯一** scoped 行。「不接受别的箱」由**服务端资源级唯一性 + 冻结 metadata 兜底**两层保证。**不**凭「列表里该明细还在不在」判本次成功——部分移出、整行移出、明细已被整行删掉，都只有回执能说清。
- 回归 `tests/pack-remove-void-replay.smoke.test.js`（7 例）与 `frontend/src/pages/pda/pack.test.tsx`（6 例：冻结定位、成功反馈收敛、恢复增量/累计、移出冻结、作废冻结、**完成箱子冻结且确认/清除落在 finish**）。
- **未验**：组件用例只 **mock** 了 hook，证明的是**页面用法**；**真实持久化重挂 / 真实丢响应**未跑（GUI 未验）。`finish` 的稳定键与事务边界属**下一小批**，本批未动。

### 2026-09-29 批 C3：完成箱子的恢复判定、旧记录兼容与整页刷新实测

- **恢复只认原键回执**：`finishAction.resolveServerState` 不再用列表 `status===2` 猜「本次完成」（那可能来自**上一次**），改为按 `record.requestKey` + scoped `package.finish.<箱id>` 查回执并校验 `resourceId` = 原箱；旧版 scoped 记录还要求 action 后缀 === `metadata.taskId`，`unverifiedOwner` 一律不据以恢复。
- **action 不绑 `taskId`**：`finishAction.action` 由 `package.finish.<taskId>` 改为 base `package.finish` —— `usePendingRequests` 按 **action 名**存 / 找记录，带 taskId 会让**换任务重挂后匹配不到原 pending**。**兼容旧记录**：页面层识别 `^package\.finish\.\d+$` 的旧记录并**沿用其 action**（记录继续阻断、**不静默清除**）；是否据以**恢复内容**另有三道严格校验；归属不明时**不展示原内容**，只提示人工核对。
- **finish 纳入本页冻结**：`anySubmitBlocked` 现含 `finishAction.submitBlocked || finishAction.phase === 'submitting'`（**不扩** print / finalize）→ 未确认原箱结果时，换箱 / 扫码 / 新建箱 / 移出 / 作废 / 完成箱子 / 完成打包都被冻结。
- **成功提示注明原任务 / 原箱**：用回执自带 `warehouseTaskId` 判断，**仅当等于当前 taskId** 才说「本任务所有箱子已完成」；该字段缺失时用中文兜底（不拼 `#NaN`）；文案里不写 literal `**`。
- **实测（真实浏览器 + 真实代理，非组件 mock）**：代理扣住 `finish` 2xx 并挡住 `request-status` ⇒ 页面进待确认、卡片显示原任务 / 原箱；**换到另一任务页**仍显示原定位（本批修掉的失效场景）；**整页刷新**（`agent-browser reload`：`navigation.type` `navigate→reload`、`performance.timeOrigin` 变化、localStorage **原 key 不变**）后**需重新绑定设备** —— **凭据仅内存是既定设计，实测页面显示「当前 PDA 未绑定设备」**；重绑后**原 key / 原 task / 原箱仍在**，放开代理点确认即复位，`print_jobs` 仍为 **1**。
  > 注意：`open` 到**仅 hash 不同**的 URL 属于**同文档导航**，不能当整页刷新；验证整页刷新必须用 `reload` 并记录 `navigation.type` 与 `timeOrigin`。

### 2026-09-29 批 C4：打包末尾两入口（`pack-done` / 箱贴补打）

- **`pack-done` 原 key 重放拿不回原回执**（后端）：状态规则原排在幂等 `begin/replay` **之前**，任务推进到 6 之后原 key 重放先被挡成 400。修法是把它移到 **replay 之后**；顺序固定为
  `锁任务 → 范围/设备仓 → 取消/改单闸 → begin/replay → 状态规则 → 打印闭环 → CAS`。**范围 / 设备仓仍在 begin 之前**（否则越权重放会绕过校验拿到原回执），**新 key 对旧状态照旧拒绝**，两者必须分别断言。
- **箱贴补打 `print-label` 的幂等键必须绑资源**：`jobUniqueKey` 只带 requestKey 时，同一个 `X-Request-Key` 被用到另一只箱上会命中前一箱的活跃 job（`createRecord` 见同 key + 同仓 + 同 jobType 即原样返回）——**后一只箱根本没进队，调用方却拿到「已加入打印队列」和别人的 job**。改为 `package_label:<箱id>:<requestKey>`；**不做截断**（截断会引入隐式碰撞），超长由 `createRecord` 明确 400 并整体回滚。
- **补打要走 service 同事务**：原实现在 controller 用 `pool` 做 begin（自动提交）、业务在另一条连接、`complete` 又在 pool —— 同时留下「队列已提交、回执未落」的半成功窗口，和「失败留 PENDING 把原 key 永久挡住」。现与 `finish` 同口径：**范围/设备仓先于 begin/replay；队列 / `dispatchHint`（须传同一 `conn`）/ `complete` 同 conn 同事务；失败整体 rollback**。缺箱在 begin **之前**明确 **404**（不留回执行、不留队列行，原 key 可重试）。
- **补打同时服务 PC 与 PDA**。路由用 `pdaSessionOptional()`。正常 ERP 请求走权限和数据范围。PDA 登录、`X-Client: pda` 或非空 `X-PDA-Session` 均触发完整设备校验，业务层比对作业仓和箱所属仓（`PDA_WAREHOUSE_MISMATCH`）。
- **历史错误回执（跨箱串 job）在「写重放」与「查询回执」两个入口都要拦**：`GET /api/system/request-status` 是前端恢复的实际入口，公共 hook 看到 `status==='success'` 就会清 pending 并按成功处理，之后再无校验点。做法是把**领域纯校验**抽到 `packages/packages.receipt-guard.js`，两个入口共用；只对 `package.print-label` 的 `SUCCESS` 校验 `data.job` 的 `refType/refId` 与 `receipt.resourceId` 一致，不一致 **409 要求人工核对原打印**——**不自动补打**（重复出纸同样是事故），也**不改写历史行**；`operationRequest` 的查询匹配语义不动。
- **前端 `print` / `finalize` 与 `finish` 同源**：action 一律**不绑 `taskId`**（改 base），旧版 scoped 记录**沿用原 action** 继续阻断（不静默消失）。恢复**只认原键回执**：`finalize` 校 `warehouse.pack-done.<原任务>` + `resourceId`（**不再用当前任务的状态**判本次成功）；`print` 校 `package.print-label.<原箱>` + `resourceId` + 回执内 `job.refId`。
  **注意旧版 scoped 记录的后缀是 `taskId`**（HEAD 原实现 `package.print.<taskId>` / `warehouse.pack-done.<taskId>`，`taskId` 缺失时是 `none`）：校验一律比对 `metadata.taskId`，**不要拿后缀比 `packageId`** —— `task 41 / pkg 700` 这类记录是合法的，比错会把它判死。print 另外要求 `metadata.packageId` 为正整数（拼 `package.print-label.<箱id>` 查回执用）。**残缺或对不上一律只阻断、不恢复**（不靠 action 后缀猜原目标），冻结卡片对这类记录**不展示原内容**。
  > **覆盖范围（勿外推）**：这些 metadata 校验只作用于**两条分支** —— `frozenRecordTrusted`（冻结卡片的**展示**）与 `resolveServerState`（hook 仅在 **`not_found` / `pending` / `failed` / 抛错** 时才调用）。`confirmPending` 的**主成功路径**（查询直接返回 `status === 'success'`）**不经过** `resolveServerState`，会直接清 pending 并 `onConfirmed` —— **该路径未被本批组件证据覆盖**（B 待查 / 全链路未验）。合法原键回执的归属由**服务端**按 `(request_key, action, user_id)` + `resource` 保证；因**无真实错目标缺陷证据**，本批**不改公共 hook**。详见 `docs/plastic-box-batch-c4-handover-2026-09-29.md` §11。
- **整页替换不能藏掉恢复入口**：`taskDetail.status !== PACKING` 的提前 return 必须带 `&& !noticePendingAction` —— 「完成打包」后台成功、响应丢失后任务已是 6，重挂时本地 `allDone` 为 false，旧写法会把「确认上次结果 / 原目标定位」整个藏掉。
- **成功提示收敛一次、用原快照、不谎称出纸**：三种成功路径（正常提交 / **查回执恢复** / 兜底确认）都走 `onConfirmed`，故 `triggerPrintPoll` / `refetch` / 离線 `dispatchHint` 警告 / `queued=false` 警告**都放这一处**（只放 mutation 会让恢复静默）；文案带**回执里的原箱条码**并点明「**仅表示已排队，不代表已出纸**」；`queued=false` 泛指「本次打印记录」，不拿当前箱补缺信息。mutation `onSuccess` 只处理 `pending`。
- 回归 `tests/pack-done-replay.smoke.test.js`（8 例，含故障注入）与 `frontend/src/pages/pda/pack.test.tsx`（**本轮最终 30 例**；root 早期独立跑的 28 例是加 `taskNo` 冻结与只读事实呈现两例之前的旧轮数）。
- **真实 GUI（**Claude 实测**，分两轮；详见 handover §8.1 / §8.2）**：
  · **第一轮（共享仓，只读事实窄修之前）**：① 补打箱贴扣 2xx → 同页冻结原 `WT…1206 / L000468` → **切到任务 1207 仍显示原定位** → 放开确认后该箱 `print_jobs` **2→2 不增**；② 完成打包扣 2xx → 任务 1207 后台已成 **6** → **离页重挂仍见恢复入口**（未被「当前任务不能打包」整页替换顶掉）→ 在仍为 5 的任务 1206 页确认时，页面只说 **`原任务 #1207 的「完成打包」已确认；当前任务以本页状态为准`**，**未把 1206 标成完成**。同轮还跑过一次真 `reload`（`navigation.type` `navigate→reload`、`timeOrigin` 变化、localStorage 原 key 不变）——**该读数来自 Claude 当时的命令输出，root 未独立复核**（标签随后不可达），**只作线索、不记已验**。
  · **第二轮（自建仓，窄修之后）**：箱件按**只读事实**呈现（`1/1 箱 / 45 件`，Claude 实测）。
  · **未验**：新独立仓场景的**「刷新后原键 / 原任务定位保留」**与**「跨目标确认不误完成当前任务」**两项 —— 不得据此称 GUI 闭环已验；也不得用未验项否定第一轮已实测证据，第一轮同样不代表窄修后的界面。
- **只读事实的加载不绑任务状态**：`packages` 查询原本 `enabled: … status === PACKING`，任务被「完成打包」推进到 6 后查询直接不发，`packages` 退化成 `[]`，页面把**没查**画成「**0 箱 0 件**」并提示「点击下方『新建箱子』开始打包」——后台其实有 1 箱 30 件。修法是放开 `enabled` 的状态条件（`taskId > 0 && !taskLoading`），**只读照常、写操作仍各自校验 `status === PACKING`**。凡「按状态开关只读查询」的地方都要检查这一条：**空查询 ≠ 数量为 0**。
- **`finalizeMut` 的冻结 metadata 补 `taskNo`**（原先只有 `taskId`，重挂后卡片只能说「任务 1207」，认不出作业单号）。注意：上文 GUI 第二幕是在**该字段落地之前**跑的，当时卡片确实只显示任务号。
- **GUI 分两轮，证据不互相替代**：**第一轮**（共享仓）已实测「丢响应 + 同页冻结原任务/原箱 + **切到另一任务仍显示原定位**」；**第二轮**（自建仓，窄修之后）实测「修后箱件按**只读事实**呈现（`1/1 箱` 而非 `0/0 箱`）」。**第二轮**的「刷新后原 key 保留」与「切 task 5 不误完成」**未验**（浏览器工具会替换标签、原记录不可复核）——不得据此称 GUI 闭环已验，也不得用未验项否定第一轮已实测证据；第一轮同样**不代表**窄修后的界面。
- **未验**：真 PDA 真机、物理打印未验——用例与 GUI 里的打印核销都是**真实 API 闭环**（`claim-client` + `ackToken` + `complete-client`），**不代表实际出纸**；`taskNo` 的 GUI 证据范围为**「提交后待确认卡片显示原单号」已验**（root 独立读过任务 1208 的 pending 记录 `metadata.taskNo = WT202609291208`，并查看当时截图 `/tmp/fc-pb-c4b-1208-pending.png`）；**刷新 / 重绑之后的定位仍未独立复核**。

### PDA 新建箱子的原请求恢复

新建箱子随动作保存原任务号、请求键和原正文。响应中断时冻结打包页写操作，查到原回执后展示原箱码。只有回执未找到，才允许操作者在原账号、原服务器和原设备上用原键、原正文重试。恢复会刷新原任务的箱子列表，只有当前页仍在原任务时才选中该箱。网页预览刷新后需重新绑定原设备。

建箱按原仓库任务记录 `package.create.<任务ID>` 回执，与建箱同事务提交。原键写重放和独立回执查询都复核当前仓库范围及设备仓。原键在任务推进后仍可按当前权限找回原箱。旧客户端可继续使用无键建箱，新客户端从首次提交起始终携带键。

### 结束收货的原提交恢复（C4，2026-10-01）

ERP 列表和详情共用 `CloseReceivingDialog` 与 `useCloseReceivingInbound`：提交捕获原任务 ID、账号、登录代次、实际 Axios baseURL、资源 action 与稳定请求键；发送与查询固定原端点、禁候选服务器回退。超时、无响应和 5xx 保留身份并提供“查询原提交结果 / 按原请求重试”；pending/not_found 不判失败，不自动 POST。查询成功须同时匹配 resourceType/resourceId 与 `{taskId,status:3|4}`，不自洽保持未知；有效 3 提示等待实收全部上架，4 提示已上架完成结算，不声称出纸。新发/重试执行权限闸门，本人自有回执查询仍可；账号或登录代次变化后旧回调失效，另一单不会被原回执关窗。未知态退出原确认弹窗覆盖，让恢复按钮真实可点。

原提交已未知时，同键重试的 4xx 只证明这次重试遭拒绝，原键继续保留供本人查询。端点切换后仍向捕获的原服务器查询/重试；原成功只反馈原服务器单号，不刷新新服务器缓存或关闭其当前弹窗。现有 failed 回执没有资源字段，依赖固定原端点、本人原 key/action 的查询归属；若返回资源字段则必须匹配原任务，否则继续未知。

这只是当前页面保留原身份，未新增跨刷新存储。刷新/重进先读服务端最新阶段与数量，不自动重发，不称跨刷新旧键已恢复。真机、物理打印及员工交接需要另验。

### 成套配件资料维护（C2，2026-10-02）

`/kits` 位于库存 → 商品资料的商品管理之后，菜单、工作区标签和页面标题均为“成套配件”。沿用 `product.view/create/update/delete`，只读账号可查看当前资料及参考依据；新增、修改、删除分别受原商品权限控制。本切片只维护资料，不接销售开单、派发、退货或打印界面。

列表走后端真实分页（`listMode: 'paged'`，每页20），筛选读取本标签 `TabPathContext`；当前接口不提供版本历史列表，页面只展示可得的当前版本。每套默认报价最多四位小数；组成引用1至50个真实商品，使用其基本单位、正数每套量（最多两位小数），整数组件拒绝小数、禁止重复商品。商品选择复用原商品查找器，不引入套内辅助包装账或虚拟库存商品。

默认分摊按明确保存组成时的组件 A 价 × 每套基本量，原 `product_a` 权重可有六位，作为只读参考原样展示；切换显式分摊不会自动把派生权重转换成四位手工输入。显式模式要求全部组件主动填非负比例（最多四位小数），个别零合法、合计须大于零。只改报价、名称、编码或启停时载荷省略未变组成，沿用原 A 价参考；组成、基本量、模式或显式比例真改才发送全部组成。保存后显示服务端版本与修订，已保存销售单仍使用其原快照。

`createdAt` 仅显示版本创建时间；`referenceSnapshotAt` 为空时显示“采样时间未单独保存”，不把创建时间冒充原 A 价采样时刻。首次打开从服务端最新读取初始化独立草稿，后台列表/详情刷新不会覆盖草稿。409 保留本次输入，先复制完整草稿（或手工备份）再显式重载核对；不自动合并、关窗或覆盖。保存和删除冻结原资源、载荷、revision、稳定请求键、端点和登录代次；无响应、超时（含首次HTTP408）及5xx保留未知状态并锁住编辑，按原请求重试，未知后的4xx也不释放原键。新请求不能使用端点切换前的资料；重试仍固定原端点，原端点成功不更新新端点缓存。此处只在当前挂载页保留原请求，未增加跨刷新商业恢复。

本批组件/API回归与类型、lint检查证明代码交互及契约；真实浏览器/API跨链验收由后续整体批次执行，不能将组件测试称作GUI、生产、PDA或物理打印证据。

C2独立规格复核后的窄修：资料列表、首次详情与显式重载共享固定的读取来源（原端点、账号ID、登录代次），GET 禁候选服务器回退，读前、读后及套用基线前均核对来源。列表来源传入维护和删除弹窗，不能因 A→B→A 切换把 B 的同号资料写回 A。切换期间或会话变化的迟到读取不初始化/覆盖草稿，仍需复制后在原来源显式重读；同一原来源的后台刷新仍不合并已有草稿。首次408为未知，不能在修改输入后释放原键另发新请求。

C2独立品质复核后的备份窄修：异步复制的成功、失败及手工备份文本只对应发起时的精确草稿/基线快照、复制代次与原读取来源。修改输入、套用保存结果或重载资料会使原备份授权失效；旧复制迟到成功不能把新输入标成已备份，迟到失败不能显示旧文本供新输入确认。“已备份草稿”仅承认当前仍对应精确草稿的展示内容。删除弹窗同样核对待删资料快照、复制代次及账号/端点来源。组件基本量复用 `Input quantity` 与 `qtyStep(allowDecimal)`；列表报价复用 `money()` 显示两位与千分位，悬浮文本保留四位精确报价，存储精度不变。

成套配件维护页采用面向员工的业务说明，不直接展示接口中的原始技术字段说明；版本创建时间、采样时间未保存提示、原组件参考和分摊模式说明仍保留。

### 成套商业销售前端（C2 第二批，2026-10-02）

2026-10-02 初版显式入口 `/sale/new-kit` 的工作区标签、页面标题均为“新建套销售”，沿用 `sale.create`。2026-10-07 标准新增已统一为下方「普通与成套统一开单」；旧深链保持兼容；2026-10-09历史普通编辑已接入统一编辑器，见本文件末尾最新说明。已有详情先识别 `commercialModel=kit-v1`，即转入独立商业页，在固定端点、账号及登录代次重读后才初始化草稿；旧缓存只可帮助判断模型，不能作为商业编辑基线。商业详情后台查询刷新不覆盖本页基线；显式重读及 409 处理均保留独立草稿，复制/手工备份的授权绑定精确草稿、基线、原来源和复制代次。

商业录入允许套与普通商品混排。新选择来自有效当前套定义，整数套数、每套报价四位；套默认价为零可预览，但不能保存正式单。原单从 `metadata.input/entry` 初始化录入量、单位、人工四位价及来源，保持已存组仓库；不从汇总物理均价或金额除数量反推。客户显式变动交由后端重新解析默认普通行；人工报价与套价依据保留。旧/停用套只有输入身份不变且目标不超过原当前目标时才能沿后端 retained 路径保留；改价、换组成或增量需重核当前可用版本，界面不自动更换。已存版本内部 ID 不冒充“第几版”。执行期改单继续使用共享表头 `headerReadOnly`。新选普通商品基本单位且仅允许整数时按整数录入，辅助单位仍保留两位原量并由后端检查换算结果；已存政策未提供时不臆测。局部“返回订单”先确认放弃未保存草稿，未知请求冻结时不能放弃。客户、仓库、承运商和地址簿通过可选 `readOwner` 透传固定读取来源与缓存键，普通默认不变；地址簿原维护命令同样在固定来源前后校验。来源变化时旧任务交接、事项链接及客户打印入口停止办理，原快照仍保留。

新单预览显式发送 `/kits/preview` 的 `{customerId,warehouseId,groups}`，本批新单统一表头仓；已存预览发送 `/sale/:id/commercial-preview` 的正式载荷及原 `expectedRevision`，沿 `sale.update + product.view`，无需 `sale.create`。输入变化、加载或失败立即使旧预览失效并禁保存；合法现货短缺仍可保存，默认正式价须大于零。金额和尾差取服务端结果；整车共享组件只计一次，独立可成套参考不能相加。预览未分配日期；保存后原履约面板读取真实 `delivery.commercialGroups.readyDate` 及未知解释，保留原采购链接、日期安排及事项办理。面板可选 `readOwner` 固定其读取与原办理命令来源；普通默认 query key/API 参数与流程不变。

详情先展示商业当前目标/金额与原快照，实物明细分开；不重复计总额。商业实发直接读取后端 `dispatch` 与全部历史 `commercialDispatches`，确认出库、待完成、已分配分开；任务后来进入已出库但归属已撤销且未确认的历史不能算已发。套派发按 `groupId` 和整数套数，普通行按基本量，服务端重核版本/仓库/预占；仓库仍按唯一组件 SKU 扫码、分拣、复核和单 SKU 箱作业。取消/关闭剩余共用真实 cancel 端点；已确认部分保留实发收入与原快照，已拣未归还不能称预占释放或再次派发，沿原任务交接入口处理。

商业 create/update/adjust/ship/cancel/reserve/release/delete 使用独立 API 适配器，携带商业标记、原 revision 和稳定请求键。当前挂载页冻结原动作、资源、body/key、端点、账号、登录代次与 typed operation-plan/queryHint；首次 408、超时和 5xx 保持未知并锁草稿，未知后的 4xx 不能释放原请求。显式重试使用原身份/body/key；迟到的另一端点或会话响应不能改当前缓存、关闭另一标签或覆盖输入。没有跨刷新持久化或原回执查询，刷新不自动 POST。

客户销售打印只使用当前正目标商业套主/普通行，金额取已存服务端投影；仓库打印保持物理组件。新商业行单价按 opt-in `priceText` 展示真实四位报价，金额仍两位，旧普通模板默认两位不变。关闭后辅助包装行显示当前基本量与已存基本单价（最多八位），备注保留原包装量、四位包装报价及换算依据；不把原每包价乘当前基本量，不按金额/当前量倒价。

本批只完成销售前端/API/组件与客户打印实现及本地专项检查。真实浏览器/API贯通、实际员工流程、真机/PDA与物理出纸未验；来源组件退货及跨刷新商业回执恢复属第三批，不能称完整 C2 可用于员工正式操作。

C2 第二批独立规格窄修：未知派发按原键确认后，详情重读只接受本页仍持有的同一已确认 operation-plan；原资源、读取来源、无新未知请求及读后确认身份均须匹配，不依赖重试前 render 的锁值。未绑定来源的 kit 分类读取不更新标签名，只有固定来源实际详情可更新。套销售地址维护的成功回调绑定打开/编辑代次及精确输入上下文；关后同客户重开、改后恢复原值也不能由旧响应关闭当前草稿或称当前输入已保存，原地址事实只刷新精确原来源列表。供货预览优先使用已知同 ID 仓库名称。

C2 第二批 bootstrap 后续窄修：某标签资源一旦识别 `kit-v1`，其模型 gate 在固定来源读取判型前保持；legacy 同 ID 迟到普通 DTO 或错误不能卸载 gate、写入外国单号标签或进入物理详情。普通未识别套的默认查询 key/API 和路径保持。

同 SO 的 handoff `focus/taskId` 查询参数只改变视图，不是新资源；分类保持绑定本组件实例的稳定 `saleId`。实际换另一销售单 ID 才清除分类并独立判型，不用完整 `tabPath` 判断。

套销售供货预览仅在展示层将已知技术词“ACTIVE 容器”“整个物理向量”映射为“有效容器”“整单配件需求”，保留服务端其余动态原因、预占及不可保证可拣/占库成功的事实；不增加库存计算。

套销售详情概览“当前成交明细”按 `commercialGroups` 当前正目标行计数，不用合并实物 SKU 行数；零目标历史仍留原详情。普通销售概览沿原“商品明细”与 `items` 行数，其他卡片及金额口径不变。

新选普通商品的单位下拉保留已知基本单位、当前录入单位及已读辅助单位，切辅助单位后仍可回基本单位；人工价一直表示当前录入单位成交价，换单位须主动核对，不做报价倒算。

套销售闭页重开即使 owned key 存在同端点/账号/代次缓存，也须等本次挂载后的成功 GET 完成并再次核读取来源，才固定首次基线。首次失败不从旧缓存初始化；初始化后后台成功/失败均不卸载页面或覆盖独立基线与编辑草稿。gate 按实际销售单 ID 重建，ordinary 原缓存行为保持。

### C2 第三批：原组件来源退货与查询恢复（2026-10-03，当前工作树）

套销售的来源退货仍在 `/returns/sale/new`。载入 `commercialModel=kit-v1` 的原单后只列来源，不自动添加全部配件；员工明确选择原成交行、已确认 WT 批次及组件，再录入本次基本数量。源 DTO 的 `taskNo/confirmedAt/warehouseName/lineKey/kitName` 是原出库事实；原单价和分摊预算只读，停用套定义不改变原快照。同商品的不同来源、或不同发货仓库需要分单；拒绝新选择时保留已填数量。数量仍按两位和源 `allowDecimalQty` 提示校验，最终规则由原后端判定。普通原单自动带入、无源手工与多单位路径保持。

`returnedQty` 是有效申请占用量，不标成已实际入库。选择器分别呈现原发量、已申请、可申请剩余、来源毛预算、整个来源的折后参考，以及来源历史累计实际合格量/毛额/净额；不把全来源估计按本次数量比例计算成伪退款。保存后 SR 草稿/已确认的 `totalAmount/items.amount` 是服务端预计最多冲减，状态 3 是本单实际净冲减；净额显式显示四位（例如 `0.0050`），与毛预算两位、凭证两位分开解释。当前 RT 没有可精确映射到 SR 行的 `returnItemId`，不按同商品猜每行质检量；详情保留任务拒收汇总和原返货出库流程。saved SR 行直接使用嵌套 `source` 标签，不额外读取整 SO；`source=null` 明示来源身份待核对。

商业销售八个写动作、来源 SR 创建及 PDA 拣货退回 row/box 使用窄 `useKitOperation`。POST 前同步保存原 query 身份；mounted page 才持有原 body，未知结果先查询固定 endpoint、本人原 key/action，只有员工显式重试且 mounted body 仍存在时，`not_found` 才允许同 key/body 重发。超时、408、5xx 为未知；首次明确 4xx 可解除本请求，未知后的 4xx 不解除。成功回执严格核对 resourceType/resourceId，创建回执还核对返回新 ID。实际服务的 failed DTO 不带资源字段，因此原查询端点/key/action 是其身份；若显式返回资源字段则必须自洽，外国失败回执不得清除未知记录。查询错误或 `not_found` 本身均不证明失败。

`kitRecoveryIdentity` 在 `main.tsx` 静态接线，离开套页后仍观察真实 login/logout；token 续期保持会话身份，重新登录旋转查询会话 nonce。本地开发共享 auth 存储的外标签更新保守旋转本标签 nonce。`sessionGeneration` 刷新重建为 0，恢复用同标签 sessionStorage 的稳定查询身份；mounted 迟到结果仍核原代次、endpoint、scope/draft 及实际 stored key/nonce。存储不可用、旧格式或身份不完整会显式阻断，不能因为刷新后无 boundSource 就绕普通创建分支。存储仅含版本、scope/draft/session nonce、账号 ID、endpoint、原 key/action/resource 和 PDA task/container/location/package 数字 context；不存 token、客户/收货信息、条码或业务 body。

刷新及 duplicate/opener 复制来的记录只提供“原操作查询”，没有原 body，绝不自动 POST、拼当前表单重试或把回执作为新草稿完成。只读查到原回执时提示自行打开原单/刷新任务，不自动导航、关闭或覆盖当前输入。来源读取另核读取序号、原单号和 owner，旧来源响应不能绑定新草稿。409 重读/清除来源先以精确草稿完成复制或手工备份，输入变化后须重新备份。

商业销售 Editor 与详情恢复 scope 取 `buildWorkspaceTabRegistrationFromPath(tabPath).key` 的既有工作区身份；同 SO 的 `focus/taskId` handoff 不改变该身份、DOM、输入或原未知 key/body，handoff URL 刷新仍能找到原只读查询。不同 SO、新草稿及 owner 仍由原 scope/draft 和会话守卫隔离，不冻结初始完整 URL，不为 query 参数变化重置输入。

商业销售详情的占库、释放、取消、删除确认框及发货弹窗，在请求结束且保留未知记录时自动收起，露出页面的“查询原回执”和“按原请求重试”。只关闭遮挡层，不清原 plan/key/body、持久查询身份或发货数量，也不解除写阻断；正在发送时取消、关闭及 Escape 仍不能关闭弹窗。明确业务拒绝仍保留原弹窗和错误处理。重试须由员工显式发起、先查原回执并使用 mounted 原 key/body；刷新只读查询不自动 POST、关闭页面或替换当前订单。

该详情页保留 `error || write.error || backup.error` 的原优先级，仅在有待确认记录、且选中的原错误恰为客户端通用句“操作失败，请稍后重试”时替换为“原操作结果待确认，请先查询原回执”。原查询未找到、来源或会话变化、存储清理失败、备份失败等具体原因仍完整显示；无待确认记录的明确业务拒绝也显示原错误。不改变回执判断、请求或恢复按钮。

SR confirm/cancel 的真实 API 没有 key/receipt 契约：源退货详情以独立数字身份记录阻断未知，刷新仅显式读取原 SR 当前 status、关联入库任务或返货任务。文案是“当前单据已确认/完成/取消”，明确不是原请求回执，状态也可能由其他员工改变；只有明确核对当前事实后才可结束提示，不自动重发。资金退款、权限、期间、返货会计规则保持原链路。

“已核对当前单据”保持原持久核对记录和写阻断，等待原 owner 的详情读取自然成功、同 SR 身份与原确认/取消事实匹配且替换页面旧详情后才清理。React Query refetch 的 error 即使附带旧 data 也不能结束阻断；旧草稿、外资源、账号/服务器变化或离页后的迟到结果都不能清记录。失败显示“详情更新未完成”，保留“查询当前单据”和再次显式核对的只读重试路径，不自动 POST，也不把更新后的当前事实改称原回执。

PDA 拣货退回 `quantitySource=active_pick` 时突出 `taskReturnQty`（本任务应归还），另列 `remainingQty`（条码账面），不修改 legacy `qty` 或塑料盒数量规则。row 查询用 `scan-log.cancel-return.<taskId>`，box 用 `scan-log.cancel-return-box.<taskId>`；资源是原 warehouse_task，响应 `data.id` 是新 scan_log ID，不能拿它比较容器、箱或任务。恢复只用原数字 context 和回执，不用 finally 已清掉的 current target 或清单缺失推断原动作成功。旧记录缺原服务器/登录身份时展示人工核对阻断。浏览器 PDA 刷新仍须正常登录/重新绑定，设备凭据不新增落盘或注入。

PDA 此页在详情 hook 前固定 owner；可选 owned 详情调用按原 task ID、endpoint、账号和 sessionGeneration 分隔 cache，GET 固定原配置并在读取前后核身份，返回 DTO 必须 `id === 原 taskId`。未传 owner 的既有 helper/hook 保持旧 key 与 API 默认配置。详情 loading、失败或 403 时原 row/box 持久回执查询、错误说明及 legacy 人工阻断仍显示，扫码入口不显示且写守卫继续阻断；本人原回执读取与详情 VIEW 是不同契约。查询失败或 `not_found` 保留原记录，可显式再次只读查询；恢复 query-only 不自动 POST/导航、不用详情清单或当前扫码目标推断完成。

本段实现/组件证据不替代实际 GUI、真机、物理打印、部署或生产验证；只承诺同标签刷新查询，关窗、跨设备恢复未验证。


来源销售退货列表（2026-10-03 C2补验）只对列表DTO显式commercialModel=kit-v1的行复用returnNet四位显示本单金额，避免0.0050被可见两位舍入成0.01。悬浮说明按状态3为“本单实际净冲减”、状态1/2为预计最多且合格入仓后确定、状态4为已取消原金额；不把累计来源金额或资金退款放进本单金额。普通销售/采购退货继续使用原money两位与千分位，详情现行来源识别保持。回归index.amount.test.tsx使用真实ReturnsPage/DataTable，覆盖半分钱、零、大额及普通两类边界。

### B3 PDA 连续作业入口（2026-10-03，本地实现）

已确认完成的原任务可沿既有页面交接：拣货完成展示任务号，进入全局 `/pda/sort`，仍需扫商品/取货码和分拣格码；分拣完成可去 `/pda/check/:id`；复核完成去同一任务的 `/pda/pack/:id`；当前任务打包完成可去 `/pda/ship`，仍需扫物流码或箱码并确认出库。分拣继续保持多订单扫码，不编造单任务参数、不自动选择或提交其他任务；原返回任务列表、选择任务、继续打包与返回工作台入口保留。

新入口只在完成确认后重读原任务、DTO ID 与原 ID 相同且仍处于下一目标阶段时显示。未确认记录、离线、读取失败或串任务不能借旧显示状态放行；同组件切到另一任务后，旧完成结果和迟到读取不提供新任务的入口。分拣恢复的交接定位只取同请求键冻结记录中的合法 task/item/bin，缺定位的旧记录沿用原恢复提示，但不从当前 hint 猜任务。新增只读核对不改变回执是否成功的既有判定；先执行原恢复收尾，再读取下一步资格，避免迟到读取清掉新扫商品提示。

`PdaNextStep` 复用目标路由的全部权限：分拣需 `SORTING_BIN_VIEW + WAREHOUSE_TASK_SORT`，复核需 `WAREHOUSE_TASK_VIEW + WAREHOUSE_TASK_CHECK`，打包需 `WAREHOUSE_TASK_VIEW + WAREHOUSE_TASK_PACK`，出库需 `WAREHOUSE_TASK_SHIP`。按钮仅导航，目标页继续重读任务并保留服务端阶段、仓库范围及设备限制。后端、状态机、扫码次数、打印与完成规则均保持。

分拣 `run()` 的即时错误兜底会沿用提交前闭包，该闭包未必含刚 claim 的 pendingRecord。页面另保留绑定原请求键的 mounted 提交定位与扫码代次，和原持久记录使用同一 metadata；`recovered` 回调可据此核对原任务，不从当前 hint 猜测，也不推进同一次 run 的扫码代次。下一步资格读取或原 run 收尾迟到时，若员工已经新扫另一商品，该旧结果不显示复核入口、不清新提示、不覆盖新扫码的忙碌状态；全局 hook 的成功判定、原键持久化和写请求规则保持。

最小组件回归 `workflow-continuity.test.tsx` 覆盖原任务 ID、目标权限、未确认与任务变化、恢复另一任务和旧记录兼容、读取失败/串任务/离线/阶段、继续扫码。`sort.recovery-handoff.test.tsx` 保留真实 `useCriticalPdaAction` 和 `usePendingRequests`，覆盖无 pending 起步、明确错误后原冻结定位兜底成功，以及延迟读取期间新扫描的隔离；并行自动回执读取保持在途，避免替原 run 路径救场。已完成本地专项与 diff 审阅；本批统一 lint、类型检查与构建待整体验证，实际仓库 GUI、真机连续扫码、物理打印与生产部署未验证。

### B4 财务只读来源导航（2026-10-03）

现结按单列表、汇款核销明细、对账单明细和往来明细的汇款核销行使用同一 `FinanceOrderLink`，安全正整数来源 ID、真实账款类型及目标查看权限齐全才显示可点单号。新标签复用已有工作区，销售/采购标题为“销售详情”/“采购详情”；没有来源显示“无法定位原单”，无目标权限保持单号文本。汇款详情经已有 `usePartyLedger(type)` 打开可靠单位的往来明细。

打开原单/往来前由员工点击触发关闭当前只读详情，避免原 Portal 遮住目标页；原工作区的查询条件与登记草稿保持。后台重读、错误或暂停不自动关闭编辑表单，不覆盖输入。汇款查询键含所选类型，新增导航必须匹配当前打开 ID/type，并等本次打开或重新激活的成功读取，且不在 fetching/paused/error；最近缓存不代替本次读取。汇款/对账/往来来源三个局部只读查询设置 `staleTime: 0` 和 `refetchOnMount: always`，全局 QueryClient 不变。读取异常明确显示并可重试。

`finance-navigation.test.tsx` 渲染真实页面与 Portal，覆盖收付两侧、多单部分核销、未核销、NULL/无效身份、无目标权限、旧缓存重读/错误、切换对象失败、暂停、非当前标签及关闭详情后导航。测试使用应用实际五分钟 `staleTime: 300000`，预置缓存重开/重新激活须重读；延迟成功前、读取失败及实际 `onlineManager` 离线暂停均禁新导航，来源弹窗重新挂载同样重读。修前 8 个预期失败、修后 32 例通过。既有 `PaymentsView.retention.test.tsx` 继续验证现结与月结核销筛选切换保留。组件和独立库专项只代表本地证据；统一 lint、类型检查、构建与现场 GUI 仍待总验收，不代表部署或生产结果。

B4 现场指针锁补正：当前依赖中菜单和 Dialog 分别解析两套 `DismissableLayer`（1.1.19 / 1.1.11），同一次菜单点击立即打开 Dialog 会让后者保存菜单的 `body.pointerEvents=none`；菜单清理后页面暂时恢复，Dialog 再关闭却还原 `none`。现结汇款和月结对账的菜单“明细”显式传 `afterMenuClose`，由 `TableActionsMenu` 在 Radix `onCloseAutoFocus` 清理生命周期后一次性打开详情，并阻止旧菜单抢回焦点。未启用的动作与主按钮保持原行为；切走/卸载取消尚未执行的交接。往来来源详情由普通行按钮打开，无此菜单接点。本补正不直接写全局指针样式、不用固定延时、不更换依赖、不清输入或筛选。

本地真实 Chrome 同一脚本红绿：菜单→对账详情→真实原销售单→点击原月结工作区标签，修前 Dialog 打开后 body 为 auto、关后 body 为 none，自然点击被 html 拦截而失败；修后 Dialog 打开 body 为 none 且 Dialog 为 auto，原单打开后 body 恢复 auto、Dialog 消失，自然返回原标签成功（退出码 0）。没有强制点击或改 DOM，脚本 finally 关闭自建浏览器。该证据只覆盖此真实菜单/详情/工作区点击链；不泛称全部财务 GUI 或生产已验。`TableActionsMenu.test.tsx` 对交接等待、一次消费、连续选择、普通动作与隐藏/卸载取消补 4 个机制案例，与真实 AppDialog 导航 32 例共 39 例通过。菜单全量 jsdom 渲染曾因定位/挂载超时未能形成业务断言，因此未计作红测或浏览器结果；产品红绿以真实 Chrome 为准。统一全量与其它现场路径由本批总验收继续执行。

往来页读取使用本地 API 适配：后端数字 `snapshotId`（包括空事件 0）验证后仅转字符串供 `collectAllRecords` 校验，请求及页面结果保留数字。`party-ledger.test.ts` 通过真实 Axios/payloadClient 解包覆盖两侧数字快照、空事件与跨页缺失/变化拒绝，22 例通过；它是 HTTP 客户端契约证据，导航组件的 mocked API 读取不代替它。入口的实际浏览器加载另由总验收继续核实，金额和既有分页保护不变。

### 本批产品优化的操作结果文案（2026-10-03）

本批收货结案、成套订单、来源退货、塑料盒归还与打印查询沿用既有文案守卫：查询提示使用“原操作结果/记录”，登录归属使用“登录状态/身份”，库存作业按对象使用“库存条码/塑料盒”，系统计算使用“系统”，加载态使用“正在加载”。原成交与原任务的冻结数据对员工分别称“原成交资料”和“原任务资料”；内部记录、接口字段和校验规则保持原契约。

措辞调整仍明确保留原结果待确认、来源或单据不一致、草稿保留、当前单据状态不代表原请求结果、刷新只查询且不自动提交、未核对前不得重复提交，以及打印成功反馈不等于现场出纸的含义。仅同步直接依赖原文的组件断言，不放宽 `test:copy-conventions` 的禁用词或豁免；整批验收与部署结果另记，文案门禁通过不代表它们完成。

随后整批前端单测发现 `useCommercialRecovery.test.tsx` 与 `useCommercialSale.test.tsx` 遗漏两处旧措辞断言，仅同步为原单据不符和登录状态变化的现行文案；原待确认、请求次数、缓存与来源隔离断言保持。Node 22 下原两例 `/tmp/flowcube-copy-hook-wording-original-red.log` 自然 exit1，修后同两例 `-original-green.log` 自然 exit0，受影响两文件 `-affected-green.log` 的19例自然通过。此前文案窄验未跑到这两条路径，本补缺不代表整批单测通过；整批仍由总验收重新验证，产品逻辑和文案守卫均未改。

## 2026-10-06 会话与打印安全契约

访问/续期票据共享每次登录的会话族；退出或重放撤销当前设备，升级前无 familyId 的票据需重新登录。打印凭据与 ERP 登录分开处理，`PRINT_CLIENT_CREDENTIAL_INVALID` 只显示重新注册指引，不刷新票据或登出 ERP；凭据仅驻留 renderer 内存，Electron 主进程按服务器加密保存，安全存储不可用时不明文回退。接口候选地址回退不得发送打印凭据到其他服务器。详见 `docs/security-session-import-remediation-2026-10-06.md` 与 `docs/security-print-remediation-2026-10-06.md`。


### 审批待办分页与原单定位（2026-10-04，本地实现）

- 审批完整页按本批明确要求改为显式 `listMode: paged` 与上一页/下一页，每页20条，使用服务端授权后的总数；末页任务处理后总数缩小，退回仍有效的最后页，空数据与读取失败分别呈现并可重试。旧客户端原本有自动取齐行为，因此本项是呈现方式调整，不能写成修复“只显示第一页”的截断。`listPendingApprovalsApi` 默认/false继续自动取齐，R3优先entryKey身份并兼容旧DTO真实taskId校验；true继续summary，只有完整页hook传入显式paged。首页摘要保持5条 `summary` 与原轮询口径。
- 完整页与首页审批摘要共用 `lib/approvalBusiness.ts`。采购申请入口已退役，采购单进入 `/purchase/:id`；授信、改价、处置、费用分别进入现有列表的 `detailId` 定位。未知业务或无原单查看权限禁用入口并说明，不猜测其他业务。复用已打开列表标签时只更新 `detailId`，既有查询参数与旧URL参数保持。
- 四个列表从本标签 `TabPathContext`（独立页面才回退Router）读取唯一、安全正整数 `detailId`，按原详情API精确读取，不从列表首屏找单。工作区规范化保留该字段的空值和空重复项供接收页拒绝。返回对象ID须匹配；会话、账号、权限与服务器变更使在途结果失效，缓存按读取上下文隔离。前端User没有仓库授权字段，不虚构本地范围；仓库范围由原单接口逐次检查。
- 已打开的新建、编辑、查询、处理或详情弹窗保持原对象及输入，新交接提示先关闭当前弹窗；已打开处置驳回草稿收到另一ID时保留原因与原单，禁用旧动作，用户主动关闭后再定位新单。读取中、离线暂停、失败或上下文变化不提供新的处置写动作。接收只读交接不修改各业务原审批动作、权限、自批与仓库规则。
- 同账号的已打开原单保留输入；账号、权限或服务器读取上下文变化后隔离旧对象并重新读取。费用仅在审批详情实际打开时使用交接数据，关闭后手动明细按自身ID读取，手动详情缓存也按读取上下文分隔。改价保留的旧`productId`仅在无`detailId`、本页标签活跃且没有其它弹窗时一次消费；审批定位优先，后台标签、其它详情或新交接使在途商品结果失效，不能迟到打开新建。
- 授信/改价列表的手动详情所属行被筛选或刷新移除时，`OrderActivityDialog`仅对实际打开的非受控详情补发关闭通知，释放页面的交接阻挡；未打开行卸载不清另一个详情的状态，受控审批详情卸载不触发关闭新上下文。
- KeepAlive页关闭审批详情后，同页保持关闭；离开该交接后再从首页/待办进入相同链接时恢复读取资格并重新核对原单。恢复资格不清其它弹窗或草稿，仍按现有阻挡、目标及账号/权限/服务器守卫决定是否读取。
- 组件证据：`pages/approvals/pending.test.tsx`、`pages/approvals/detail-handoff.test.tsx`、`components/dashboard/widgets/ListWidgets.approvals.test.tsx`、`api/approvals.test.ts`，均随既有 `test:unit` 进入CI。首批未纳入原单级待办；R3追加其只读来源，仍没有新增采购单、费用或处置的引擎适配，目前实际发起多级引擎仍是采购申请、授信与改价。离线/组件结果不代表真实MySQL、员工GUI、现场或生产验收。

R3的菜单、路由、待办读取和首页审批两组件采用同一四项PermissionRequirement数组，任一岗位可进入但后端仅返回其合法来源。列表/首页使用entryKey区分引擎与单级项，保留旧taskId DTO；单级显示“业务单级审核”，引擎显示真实级数。采购/处置显示真实创建时间，费用显示实际submitted_at（缺失则“未记录”）；处置金额说明为参考估值，采购/费用为原单总额，引擎金额仍沿历史原含义。

完整页与首页summary按会话代次、账号、角色权限和共享服务器订阅隔离读取；服务器合法切换立即隐藏旧对象，固定本次请求端点并拒绝晚到旧响应。KeepAlive后台停止订阅/请求，重新激活fresh读取期间不展示旧概要；前端User无仓库范围字段，仍由后端每次核验。原单定位和已打开草稿保护沿首批规则。统一待办两key的失效覆盖六类来源成功动作：采购原动作、处置原动作、费用成功回调，以及授信/改价的提交、批准、驳回、取消和请购的提交、撤回、批准、驳回、取消；保留各自旧失效key、原详情refetch、草稿与操作回调，拒绝或未知结果不当作成功刷新。改价中间节点未finished仍刷新待办，商品价格缓存继续只有finished才失效。混合来源/权限/服务器/KeepAlive/真实成功动作接线分别由pending.sources.test.tsx、useApprovals.invalidation.test.tsx补入既有test:unit。

### 三个商品搜索入口的命中说明（2026-10-04，本地实现）

Finder、商品管理与全局商品结果在有搜索词时展示数据库返回的“命中：供应商型号”等说明，提示统一六字段范围。说明只属结果展示，Finder确认时移除searchMatch，身份、条码、数量和价格仍按原对象回填；300ms debounce、isFetching/isPlaceholderData/error禁确认、当前列表派生选择及warehouse/mode重挂继续生效，查询待定时不展示旧命中说明。商品管理沿原URL/工作区、查询与权限上下文，未新增写入。

全局 `searchGlobalApi` 经真实payloadClient取齐所有数字id游标批次后，再仅按数据库四档searchRank ASC、显式数字id DESC排序商品，缺rank按包含档3；低id精确命中仍可排在前缀/包含结果前，只换商品槽位、其它类型顺序保持。续批失败或游标不推进仍拒绝残缺结果，原会话代次及abort透传保持。回归覆盖三个真实结果组件、商品页查询保留/稳定渲染、Finder旧项保护及Axios适配器边界解包；已纳入既有test:unit匹配，不增加独立脚本。本地离线/组件证据不代表真实MySQL、GUI、CI执行或生产验收，整批lint/类型检查/构建由总验收统一运行。

### 原单发起退货与来源草稿隔离（2026-10-04，本地实现）

普通销售、成套销售和采购详情的“发起退货”仅按既有 `RETURN_ORDER_CREATE` 展示，携带真实 `sourceId/sourceNo` 注册新建标签；不创建退货、退款或修改库存账款，不根据订单头状态/累计数量猜可退量。标签满且目标尚未打开时提示员工先关页面，不触发 LRU 驱逐。两种新建标签按来源身份区分，重复入口复用已有实例与输入，无源旧系统草稿独立保留。空值、重复与部分缺失参数在规范化 path/key 中保留供表单拒绝；单个匹配路径的冗余 `sourceType` 仅在存在 id/no 参数时去除，错误/重复类型及只有类型的残缺交接不被洗成无源。dirty、关闭与销售原创建回执 scope 都使用同一规范化 key，无 query scope 兼容既有记录。

新草稿仅首次预载，调用现有准确单号来源接口并同时核返回 id/no，明细与价格不读 query。延迟读取用请求序号、当前单号、账号/登录代次/原服务器、卸载和草稿快照校验；用户改写客户/供应商、商品、数量或备注后不自动覆盖，可核对后手动载入。失败保留单号与输入，携带身份未核对时不得把未绑定单号提交；显式清除后回原手工流程且不自动重绑。普通提交期间冻结输入，跨账号/服务器/卸载的晚到创建结果不关闭或导航新草稿。kit 原 pending/conflict 与备份、同键重试、刷新后仅查询的语义保持，不因预载或清除来源换回执 scope，不自动应用刷新查到的创建结果。

`returns/sourceHandoff.test.tsx` 使用真实两种表单、auth/workspace/dirty store 和 KeepAliveOutlet 验证 A→B→A、重复入口、两来源与无源输入保留、严格身份、原价/余量、零剩余/读取失败、延迟切换/清除/登录/服务器/卸载与原 kit pending 恢复；三个原单详情的真实组件补权限和准确导航断言，既有 sourceReturn/改单/工作区用例保留。均进入既有 `test:unit`，本地组件证据不代表数据库、员工 GUI、CI 执行或生产验收；整批 lint、类型与构建由总验收统一运行。

C 规格复核补正：携带的来源身份只有员工显式“清除”才解除；单号编辑（含尾空格和换成另一单）仅令旧读取失效，不能绕过未核对 id/no 的提交闸。换来源须先清除，再手动载入；旧无 query 手工单号流程保持。普通销售、采购和 kit 的确认创建先在原 A 草稿记录成功、锁住输入/清除/重复创建并解除 dirty，保留原请求键；列表异步刷新之后同时读取最新标签活跃状态与工作区 key，只有 A 仍活跃才自动进入原退货详情。用户已切 B 时保留 B 与输入，A 保留已创建状态，员工回 A 后可显式“查看已创建退货单”。原 kit canApply、原请求重试和 query-only 结果不自动应用规则不变。回归补真实 KeepAlive 的 API 回包前切 B、invalidate 等待中切 B、A 成功后清除/重复提交阻挡，以及空格/任意单号改写仍拒绝的场景；独立审查 5 个失败探针修后复跑通过。

C 已创建结果进入详情时先移除已确认的原 A 标签，再登记结果详情，直接导航到结果而不经过列表；满 30 标签时只替换 A 自己的位置，不让 `addTab` 的全局 LRU 驱逐更早的未保存 B。若工作区已超上限且移除 A 仍无位置，保留原已创建状态并提示员工先关闭页面。普通销售、采购与 kit 均补真实 KeepAlive 满容量成功后的 B 实例/输入/dirty 保留回归。

C 质量复核补正：普通销售退货创建保留原账号、登录代次、API 基址与禁自动换服务器配置，但恢复 Axios 全局错误提示；额度/输入拒绝及网络失败保留原草稿与请求键，不能静默失败。kit 提交继续由 `write.error` 显示并沿用原回执恢复规则。`returns/sale/form/ordinaryError.test.tsx` 用真实表单、来源/提交 API、payloadClient、Axios 适配器与 AppToast DOM 验证 409、400、断网提示及草稿/同键重试保留。

### 客户和供应商主档表单（2026-10-04，R1）

`lib/partyProfile.ts` 与后端规则契约核对：名称必填 100、联系人可空 50、电话可空 30、地址可空 200、备注可空 500，trim 后按 Unicode 码点计数；电话允许 ASCII 数字、空格、`+()-`，格式或长度错误保留原表单并给一次可读字段提示。客户弹窗与供应商页共享这组规则，财务、状态和邮箱等原字段沿用原逻辑。

这五个字段对 `LimitedInput` 显式使用 `lengthMode="unicode"`，计数按 trim 后码点数；不设置原生 UTF-16 maxlength，避免合法扩展汉字被提前挡住，也不截短超限输入。提交校验拒绝超限，输入仍供修改。其余调用默认保持原有限长行为，尤其收件人 30、销售收货信息与地址簿没有随主档扩大。客户导入说明标明尾列地址选填和旧六列兼容；供应商仍保留八列。真实表单与错误路径组件测试已覆盖边界，未打开真实 GUI。


### 库存数量说明与预占来源（2026-10-04，R2）

库存总览的已预占值可点击打开 `ReservationDetailsDialog`，零预占也可解释。列表原在库、预占、可用字段口径保持；弹窗同时说明 ACTIVE 实物余量、列表缓存、原列表可用、含预计可承诺及当前可拣参考，差额按两位原值显示。预计绑定用于解释采购依赖，不再重复扣可承诺量；预占来源只按单汇总，不猜销售行，精确行号来自有效绑定。销售/采购链接只用后端通过原查看权与范围后返回的真实原单ID，异常或隐藏来源只显示数量。

来源原单使用显式 `listMode:'paged'`，不触发 payloadClient 自动取齐；弹窗页控显示后端可见总数，空页与越界重新收敛。读取 key 包含商品、仓库、页码、登录代次、账号、角色、permissions 和原服务器，禁止跨维度 placeholder。关闭、隐藏 KeepAlive 或变更上下文会卸载读取；重开和重新激活强制 fresh，读取中不显示旧缓存概要/链接，迟到响应还须核当前账号/服务器与返回维度。前端 User 无 warehouseIds，仓库授权每个请求由后端核验，不编造客户端范围。

真实弹窗/库存页组件与真实 Axios 适配器回归进入既有 `test:unit`，覆盖零预占入口、第二页、准确链接、关闭重开/KeepAlive fresh、晚到旧维度和账号/权限/服务器隔离。离线与组件结果不代替真实数据库、员工GUI或现场验收；本轮不运行全量 lint/build。


R2 服务器隔离补正：`api/client.ts` 提供显式 `setApiClientBaseURL`、getter 与订阅；ERP 网络 fallback、ERP 配置应用及 PDA 配置应用三处合法运行时改址均走该 setter，先同步 Axios 默认地址再通知，不用轮询或属性代理。预占弹窗用 useSyncExternalStore 订阅实际地址，服务器变化无需父页面重绘就卸载旧读取/原单链接，再以新服务器 fresh 读取；账号、权限、登录代次、维度与 KeepAlive 守卫保持。直接修改 defaults 仅保留旧测试初始化兼容，不作为运行时改址入口。真实组件补“已显示A→合法改址B、无draw→立即移除A并读取B”，API兼容回归覆盖三条实际链、相同地址不通知、退订和原Axios请求/回退行为。

### R4–R6 入口与首页收敛（2026-10-04，本地实现）

- 销售列表主按钮「新建销售」一次点击进入 `/sale/new`；2026-10-07 已合并普通与成套明细并删除「开单方式」，详见下方统一开单说明。保留 `/sale/new-kit` 深链、模型和草稿。箱件换算与虚拟套的口径不混用。ABC 分类整页移至系统管理、审批流配置移至系统设置，原 URL、查看/修改权限及历史保持。
- 三个财务组合逐子视图使用原 `PAYMENT_VIEW`、`REPORT_VIEW`、`FINANCE_ACCOUNT_VIEW`。只有月结查看权时菜单直接进入月结；已有合法组内地址及 query 优先沿用，撤权时选择首个合法子页并保留隐藏子页偏好。原三个合并组仍用原子页标签规则，新增财务组显式用组合标签。旧 `/payments`、`/reports/reconciliation` 别名与 `/payments/ledger/:partyType/:partyId` 独立稳定 ID 标签保持。
- `WorkspaceTab.viewPaths` 只接受本组成员路径与合法原 query，运行导航和持久化恢复合并旧 child 标签时保留每个子页上下文。这里不把 `PaymentsView` 的内存查询误称为 URL 筛选，也不按名称猜单位 ID。子页首次访问才挂载，切换保留原实例、查询输入、未决请求和回执；隐藏时暂停读取及浮层，登记/结算/手工应付等内部查询沿共享可见性守卫，不触碰财务动作、金额与期间规则。
- `DailyWork` 按工作区组合只给一个合法入口。履约摘要区分「待我处理」「待认领」「需关注(超时)」，沿用原 mine/unassigned/overdue 条件及权限。岗位关注分类可重叠；不按单号或路径合并不同容器、打印任务、业务动作。木鱼和运势继续默认隐藏。
- 离线组件回归覆盖旧 child 恢复与白名单、逐子页权限落点、真实资金表单/登记弹窗的隐藏暂停和输入保留、未决保存同实例、空/旧布局与推荐预览不自动保存。真实岗位 GUI、数据库业务链、整批 lint/type/build 与现场验收仍待统一验证。

### R9 按原销售单再开（2026-10-04，本地实现）

普通/商业套销售详情的次要按钮「按这张单再开」仍走原新建模型，头部只预填当前客户；仓库、运输、收货、折扣空白，不带历史价/手工价、预占、采购绑定、发货、资金、审批或商业 revision。来源读取后显式「载入当前客户和商品」，已有输入不覆盖；当前停用/错误行保留可见提示、禁止半份导入，不静默丢商品。默认数量0，员工可勾选原基本量/套数；普通同商品旧分仓行透明合并为当前基本单位，不猜新仓。单位/套版本变化、0或非法数量及合并超限均保留身份并由员工人工输入。套从历史父定义读取当前 active/currentVersion，生成新 lineKey，沿原当前预览及正常业务 DTO。

sourceId 必须单值正安全整数，空/重复/不明参数保留 raw 并拒绝，不变成空白或另一合法来源；先识别 new pathname。工作区 key 按来源+普通/套模型隔离，带量选择只在表单内。已有同源只 focus 其原路径/query，不初始化；入口满30先拒绝，不调用 LRU 丢草稿。KeepAlive 隐藏暂停来源/预览，保留原实例及输入；迟到成功只记录原结果，不关闭隐藏草稿或导航其它页面。源读取、当前主档、单位/报价及重复保存冻结服务器/账号/会话/权限代次，合法改址订阅与 actor epoch 使 A→B→A/撤权再恢复的旧代次失效。原资料接口权限不补授权。

`useRepeatSaleCreate` 仅来源新建路径 opt-in，两种模型各自沿原 POST /sale。首次保存冻结最终 body/key/原 endpoint/account；网络、5xx、不明成功和未知后的retry 4xx保持阻断，不轮换键或重新拼表单。正常ACK须安全新id（不能是来源id）及非空orderNo；恢复查询还须 sale_order/resourceId===data.id。sessionStorage只持久原查询身份，不保存完整body，重挂只查询；不自动POST。只有新鲜not_found、同实例完整可信载荷且未满7天时员工可手动原键原body重试，超期/异常时间/残缺只查询或人工核对。本人查询不加当前创建/查看权限门；retry仍需当前创建权限。首发明确前置拒绝或后端成功rollback的未执行证据可修正输入；未知和回放冲突不得解冻。恢复成功不会自动套进不同读取代次草稿，可显式查看已创建的新单；已确认结果的ID/链接也绑定确认时读取代次，改址或actor变化立即隐藏，不能拿A的ID跳B。

原 `/sale/new`、`/sale/new-kit` 的 CREATE 路由门保留。另登记仅登录的 `/sale/create-recovery` 本人核对落点；顶栏仅在当前账号、当前服务器有原未决记录时露「开单结果核对」，不加入常驻主菜单。它沿原恢复 panel/hook，只手动查询，无来源/主档请求、选品和新建表单；重挂没有原body，retry禁用。有原完整载荷的原草稿仍按当前 CREATE 决定重试。记录及服务器/actor变化可订阅，立即隔离旧上下文；原服务器往返也不接收旧代次响应。刚核对成功的链接只留在当前读取代次，满30标签拒开而不丢草稿。

R9来源链在每段source/customer/product/quote/kit请求前后核 activeRef、原serial和owner epoch；隐藏后迟到响应不得继续下游GET，恢复仅接新代次。两个模型的表头仅在R9传交互guard，普通单明确传 frozen只读，表头Portal暂停但不销毁已打开的地址簿实例；所有仓、承运商、运费、发货产品和收货字段回调复核最新ref及原读取代次，未知保存的blocked为实时getter，不能用旧frozen=false回调修改新单。

地址簿保留原addrOpen及未保存录入，R9 guard关闭呈现和读取而不调用业务关闭/重置；地址列表键加原epoch及暂停/恢复读取代次，晚响应不能写到当前列表。读取、维护前后、选用、填入及慢删除确认都核当前guard；隐藏后地址维护完成保留原录入，确认代次变了不得再执行旧删除。CUSTOMER_VIEW/UPDATE与原维护接口权限保留，未传guard的空白/原商业地址调用保留原缓存键、配置和行为；不改共享恢复平台。

### R5 月结叶页的合法权限落点补正（2026-10-04，本地实现）

月结入口仍使用原 `REPORT_VIEW`。仅持报表查看权时，有效子页为「全部账款」，读取原 `/reports/reconciliation`；同时有 `PAYMENT_VIEW` 时仍默认「汇总对账」。保留用户请求的子页状态，不通过 effect 覆写偏好；账款查看权撤回时汇总、核销及其浮层隐藏、停止原受保护读取，重新授权恢复原实例、筛选与未应用查询输入。无权子页首次不挂载。新建对账单和登记动作仍守原 `PAYMENT_EXECUTE`；供应商确认结算入口及弹窗前置读取需 `PAYMENT_VIEW` + `PAYMENT_CONFIRM`，修正 CONFIRM-only 无法读取详情的界面入口，后端确认/核销规则不改。

`PaymentQueryDialog` 的客户/供应商选择按钮与 Finder 挂载分别守原 `CUSTOMER_VIEW` / `SUPPLIER_VIEW`，员工实际打开选择器才挂载。核销表单原有选择按钮权限不变，尾部 Finder 挂载补同一权限与打开条件。无权时不请求主数据，不自动改已应用 `partyName` 或查询草稿；不修改全局 Finder、账户、期间与核销规则。查询和导出仍各走原报表或账款查看接口权限。

`ReconciliationView.access.test.tsx` 渲染客户和供应商真实月结叶页、所有真实 panel/弹窗、QueryClient 与 Axios API client，在 HTTP adapter 边界提供离线响应并按真实查看权拒绝保护端点，覆盖仅报表权、完整权、撤权/恢复、查询草稿、CONFIRM-only 与确认弹窗、合法主数据选择。相邻保留夹具显式禁止任何未 stub 网络读取；组件证据不代表数据库或 GUI 验收。

### 塑料盒三个动作及普通拆分恢复（2026-10-04，R7/R8）

首页一个“塑料盒作业”入口进入 `/pda/plastic-box`：整件放入盒（全量与 expectedSourceQty）、盒还原整件（B→I）、整件拆出散件盒（I→B部分量）。固定动作拒绝错种码；裸 `/pda/split` 仍按 I/B 识别，旧 `/pda/fill` 与普通作业 SPLIT 路由权限不变。三个动作初访才挂载，切换保留同一实例输入和未决记录；隐藏实例显式禁扫码、自动核对及晚到读反馈，账号/服务器离开再返回仍使旧读取代次失效。原草稿保留但须重新扫码核对当前上下文才能执行，未决拆分不能换目标/载荷/新键。尚未提交的输入须在原动作完成或主动取消后离开选择页；已持久化未决请求允许返回工作台，新拆分仍有独立核对入口，不封锁其它仓库作业。

I→B 拆分按账号、完整服务器地址及原请求键独立持久化。旧版 `flowcube_pda_split_v1:<账号ID>` 中的原记录继续按其服务器读取，核对上一笔后只移除该笔。新提交冻结实际端点、账号、来源ID/码/商品/仓、原余量、完整 body（含目标/数量/打印选择）、action/key/time，退出不删除。保存失败不发送，重挂只展示、不自动查询/POST/补打。网络/5xx、查询失败、pending、身份不一致都保留；原账号/会话/角色权限/合法服务器及可见代次变化后的晚响应不清原记录或改当前输入，包括 A→B→A。首发只接受后端 rollback 的明确未执行证据，或已核前置路由/范围码 VALIDATION_ERROR、PERMISSION_DENIED、WAREHOUSE_SCOPE_DENIED、PDA_SESSION_REQUIRED，释放记录并保留输入可修正；通用409/待确认无证据继续保留，原未知请求重试的任何4xx仍保留，不凭余量推成功。

员工主动查询的 fresh not_found 仅在原账号/端点、完整可信原载荷和七天保留期内允许短时原键原 body 重试；超期、未来/异常时间、残缺快照一律只查询及人工核对。不同资源或来源/新目标身份、目标数量不完整的 success 不能清记录。`/pda/split-recovery` 是认证与设备守卫下的本人核对入口，无扫码/普通表单/新操作；首页撤写权后仅当前账号和原服务器有记录时提供链接，查询沿本人原结果契约，retry UI与handler都核当前 SPLIT。fill/repack 的原恢复平台及回执不替换，共享 hook 只增加默认 active=true 的隐藏实例 opt-in。设备扫码、实际打印、真实事务及 GUI 待验。

### ERP报废执行与建议圈选（2026-10-04，R10第一段）

滞销建议独立VIEW可达，新建按钮只建报废草稿。建议说明ACTIVE在库、原扣预占参考量、单位参考依据、全部在库与圈选量估值；零/负参考量不自动圈选。正常销售/改价/采购退货只导航，优先focus已有合法标签和query，满30拒绝打开且不LRU删草稿；关闭、正常业务导航保留圈选，已有圈选换仓须员工主动移除，不能静默清空。历史单显示自己的历史参考价快照；旧1/2待审只沿合法驳回/取消，旧已批准含旧方式明确待签认，不给假出口。

执行确认捕获原单、读取所有者和活跃代次；真正onConfirm及完成反馈再复核，hidden/close/切单/撤权/server ABA的旧回调不能POST或关闭另一单。专用hook先持久账号/原endpoint/单ID/action/key/time/空body（无token/header），同账号服务器单ID共享占位，两个详情不能各发新键。未知网络/5xx/错误成功身份冻结原请求；本域POST禁ERPfallback、401/device403自动重放，其他域默认兼容。成功但持久清理失败仍禁POST；首发明确未执行证据可退出，unknown重试4xx保留原记录。

只主动查询原结果，当前活动代次新鲜not_found才开放手动原键原body重试，点击重试还重新查询；身份/权限/server ABA/隐藏换代及30秒过期撤销查询凭据。原记录须完整且7天TTL内，未来/过期/缺body只查询或人工核对；跨资源回执不清记录。auth-only /disposals/recovery与本人当前服务器条件入口可在撤VIEW/EXECUTE、关详情或重挂后继续核对，原/disposals仍VIEW；核对页不挂业务表单或详情查询，重试仍EXECUTE。共享地址订阅与会话/权限代次隔离旧响应，KeepAlive后台暂停。前端User没有仓范围字段，由后端每次核原范围；不把客户端缓存状态当成功。

报废POST与原结果查询各自冻结操作开始时的所有者/epoch；反馈（含晚拒绝、持久清理失败）只在原资源、活动serial和原归属仍有效时显示，失效响应保留原记录。查询使用点击时当前合法本人归属，撤执行权仍可核对，不沿挂载时旧epoch封死读取。驳回草稿按原单ID+账号/服务器/会话/权限代次保存，切另一单不借用原因、同归属回原单恢复输入；确认从草稿原ID取提交对象并重新核归属。actionsDisabled交接继续显示原草稿并禁用确认，不能用清空/重挂规避跨单串稿。

R11集成窄补：仅R9普通重复开单给ProductFinder传原读取owner和实时交互guard。requested open与可见/可读分离，隐藏、账号/服务器/权限往返或未知保存时暂停portal/商品及分类读取，但保留原关键词、分类与选择；恢复可见后取新代次当前列表。读取固定原端点及会话，分类单独核CATEGORY_VIEW，查询前后与确认/双击/Enter复核原owner、活动serial及未决保存；不把旧数据回填新草稿。默认无owner入口继续关闭卸载、原查询key与行为。普通表单后续单位/定价回填也沿实时未决保存guard。本人重复开单记录损坏/不可读取仍提供核对入口，打开前重核，满30拒绝不淘汰草稿；auth-only落点仅核对、不自动来源/master读取或POST。正常业务导航标签使用原路由标题元数据，未改变业务权限。

R9选品读取的取消signal随原请求透传自动取齐层：隐藏/失效后首批晚到不得再发续批；恢复活动后用新代次重新取齐，不把列表改成只显示第一页。默认无owner调用保持原请求契约。

### 高级会计入口收拢（2026-10-04，E0）

系统菜单的「高级会计」分段收拢「固定资产」「合并报表与账套」「报税数据」，排序70/80/90接在当前系统菜单既有末尾65之后。三个原地址 `/accounting/fixed-assets`、`/accounting/consolidation`、`/accounting/tax`、页面及标签标题、组件、`ACCOUNTING_LEDGER_VIEW`、KeepAlive和标签身份均保留；导航仍逐入口按原权限过滤。完整基础账务、凭证、期间锁、结转、跨期补录、固定资产与折旧关系保持，已保存工作区与偏好不改写。本批只调整导航元数据，未改页面或后端会计规则，未作数据库或GUI验收。


### 采购退货取消结果提示（2026-10-04，E1）

详情页取消仅发送一次原 PR ID 请求。后端 pendingCancel 表示尚待按原任务归还实物，保留原状态并提示“取消处理中，请先按原任务完成实物归还，完成后再次确认取消”；不能提示已取消或自动重发。实际完成取消（含原 null 响应）继续原已取消提示。真实页面/确认弹窗、API 与严格 Axios adapter 覆盖两种员工可见结果；没有改动退货来源选择/草稿、写权限或扩建恢复平台。


### H6 处理来源员工界面与完整原请求（2026-10-05，本地实施）

滞销库存处理保留原建议、历史和独立报废入口，增加“保存处理意图”与独立分页来源列表。来源仅展示后端 Q/A/E/R、可关联量、进度、待核对原因和 ordinary/legacy、ACTIVE/TERMINATED 说明；没有后端目标元数据不拼原单链接，TERMINATED（含 R0）不可再次解除。意图选当前商品基本单位、仓库、处理方式与员工正两位基本量，不把库存参考量当承诺。

普通销售、采购退货和来源报废分别沿原真实新建表单/API。`handlingSourceId` 与空白、R9 `sourceId`、退货原采购来源隔离；空、重复、unsafe、混用及不适用模型参数保 raw 并拒绝，不降级空白单。开目标前检查30标签容量，同身份只 focus 原 path/query/实例，绝不 LRU 清旧草稿。商品初始化由员工主动触发，非空客户/明细/仓/备注/运输输入不覆盖；只一条来源 SKU、原仓、基本单位，数量默认不带。销售客户主动选择并沿当前客户价；PR 完整原采购单中同 SKU 多行必须明确选对应原行，沿准确 sourceItemId/原价/剩余基本量，不清 PO 降手工。来源报废只建新草稿、重新审批，不继承旧批准执行。

H6 独立 version1 存储在 POST 前写入并读回完整 canonical 业务体、原账号/服务器/草稿/action/path/全部领域身份/operationUUID/requestKey/time。没有 token、密码、认证头；容量30或损坏/不可读/读回不一致拒绝 POST、不淘汰 unknown。实际目标 API 从持久克隆 body/key 和捕获的原配置发送；外部 storage 钩子改变调用者变量不改变实际请求。固定 endpoint/session、关闭 fallback/自动重放；网络/5xx/不明 ACK 后冻结原 body/key/报价/来源版本，仅员工主动查原领域结果，不自动 POST、不换键、不用 TTL 猜失败。success 先持久 confirmed 再核完整原记录清理；任一步失败继续阻断新保存。

本人认证核对页 `/disposals/recovery` 保留原报废记录并显示处理来源/目标/解除/签认原记录。撤 VIEW/写权重挂只精确 GET 本人原 operation，不挂来源、客户/价格、采购单、建议或普通表单；conversion 不伪造 intentUuid。query 使用点击时合法当前 owner，pending/not_found/失败/资源或身份不符保原记录。原创建路由仍原 CREATE，查询不授写权。

读取、Portal/Finder 确认、真正 POST、晚 ACK/反馈、刷新后导航、关闭/清理均复核账号/服务器/session/权限 epoch 和活跃代次。KeepAlive 隐藏暂停读取和 Portal，保原输入；数量政策仅 H6 opt-in 固定原 owner/key、每批前后守卫，旧默认调用不改。H6 客户 Finder 的 requested open 与可见/可读分离，隐藏保关键词并取消自动取齐续批，恢复重新读当前列表；原无 guard 行为不改。

旧整单签认读取 H5 完整物理 snapshot（18头字段、11行字段、原批准、fingerprint），员工主要看原单号/仓、制单与批准姓名日期、备注/参考估值及每行历史编码名称、基本量单位、中文方式、参考单价和备注；全部 mixed 行保留，不展示数据库身份字段为主要表单。预览 status3 且含1/2才可确认；纯3/执行4等保预览并提示原流程或人工核对，后端完整资格/自批仍权威。漂移保原 fingerprint/说明不自动刷新签。解除仅提交原 opUUID/revision/说明，不取消目标或写 R。GUI、真实持久存储故障、MySQL/277执行及员工现场流程未验；独立 Spec/Quality 和统一 E7 尚待。


H6 规格补核：销售退货新建在普通表单挂载前拒绝任何 handlingSourceId，不能降为空白退货草稿。三个合法来源落点出现 handling 时，工作区保 sourceId/sourceNo/sourceType 的原空值与重复值，连同独立 tab key 交实际接收页拒绝混用；无 handling 的普通/R9/原 PO 来源约定不变。成功原请求持久 confirmed 后、清理前再次核当前 owner/epoch/active；存储写入或通知触发账号/服务器/权限 ABA 时保 confirmed，只当前合法员工主动核对再清理，不自动重发。


H6 活动代次窄修：隐藏后再显示同一 KeepAlive 实例不能恢复隐藏前的读取资格。处理来源对外读取守卫绑定活动代次，独立于首次商品/仓库载入的请求序号；来源和员工草稿保留。普通销售表单仅已有 readCurrent opt-in（H6 与 R9）捕获每次报价/商品读取的活动代次，旧成功、错误和 loading 收尾都不得回填；当前活动可主动重新报价。数量策略仅有读取上下文时将活动代次加入缓存身份，隐藏后新活动重新读；默认调用的键与行为不变。来源采购退货仅取消旧读取进度，不清原 PO 文本、选中行或输入；旧请求不能完成新请求的 loading。客户 Finder 原隐藏取消和输入保留约定继续生效，不重挂表单。

### 供应商退款 F3 有限呈现

资金流水增加类型6「供应商退款」，正收入只此域保留四位；原客户退款和其它两位显示保持。追溯仅具完整 RF/PO/PR/付款查看权才读取既有退款详情，返回还须匹配原 RF ID/单号/流水 ID/金额。读取固定原服务器和会话，不 fallback/自动重放；列表、详情 key 按会话/权限/服务器活动代次隔离，服务器/账号/权限 ABA 或隐藏恢复的晚详情不显示、不回填。输入筛选保留，未授权不挂 protected 详情请求。

原凭证勾稽卡片实际消费新增 DTO：退款四位回款、分位投影/舍入差及净已付/逐 AP差异独立呈现；采购毛额三卡原口径不变。此为离线 React/真实 Axios adapter 验证，无 GUI、银行、真实存储或数据库验收。


F3 资金流水的退款追溯按实际 `voucher_id` 与 `voucher_generate_error` 呈现保存结果：正安全凭证 ID 且无错误显示“凭证已生成”，明确零分说明及待生成/失败信息沿后端原文本。没有本域 `voucher_generated_at` 字段；“已生成”仅说明结果已保存，不代替后端实时来源/分录证明或结账门。原准确 RF/流水/金额身份、完整查看权与 owner/隐藏代次守卫保持。

### 供应商退款 F5/F6 页面与持久恢复（本地代码）

`/supplier-refunds` 为独立供应商退款列表，使用服务端分页与四态；旧 `/refunds` 客户退货退款名称与路径保持。准确采购退货草稿提供二级“发起供应商退款”，按 `purchaseReturnId` 注册来源草稿；同 key 聚焦原 path，保持已有输入、query、MAX_WORKSPACE_TABS 与合并财务偏好。原采购退货已付负余额提示仍先办理准确退款，不绕过 paid 保护。原行单价/基本量与供应商身份来自服务端已核对原单，显示元数据来自原 PRI 保存快照，缺名称明确人工核对，不按名称补关联或读取当前主档猜来源。原 PR 总额、PR 剩余额度、AP 当前净已付与各分配剩余分别展示。

页面准入要求 RF VIEW 与 PO/PR/PAYMENT 完整查看权；每项动作再核 CREATE/CONFIRM/RECEIVE，收入账户选择另需现 FINANCE_ACCOUNT_VIEW；不授任何角色默认权。确认只冻结，实际收到须人员明确银行款已实际收到，原真实日期与账户冻结不改。`confirmAllowed` 来自本次详情同事务当前权限/自批，缺失拒确认，role1自己flag0没有豁免。已收款不能取消。当前凭证结果另从合法新鲜详情读取：正安全 voucher_id 且无error才显示已生成，零分显示“零分投影已核对/无需分位凭证”；资金事实与凭证结果分开。

POST 前 `flowcube-supplier-refund-v1` 保存 versioned canonical完整体、user/server/session/epoch/activeGeneration/draft/method/path/action/来源全部身份/UUID/原key/真实date/sourceFingerprint/createdAt，并读回核对；不存auth。storage故障、损坏、容量30条或2MB、读回不一致均零POST；没有 TTL/LRU 驱逐或按本地时钟判失败。真实发送固定clone体/key/owner config，automaticReplay false且无API fallback。未知、pending、not_found、5xx或身份不符保完整原体，不自动POST、不换key、不改今天。确认回执先持久，再await必要列表/审批缓存刷新并核owner/实际活动代次，最后完整身份清理；刷新/保存/清理失败保confirmed并阻断，外来字节不覆盖。

`/supplier-refunds/recovery` 为auth-only原结果核对；同当前本人/server有记录或损坏才在原RecoveryEntry区域显示入口，不另增审批待办或常驻提醒。恢复只GET原operations/backfill-applications，不挂来源/价款/账户/表单；撤VIEW/写权仍可核本人最小回执，不获得新写权。服务器、账号、权限或真实workspaceStore活动ABA/隐藏恢复前在途的晚响应不填、关闭、导航、刷新新草稿。

实际receive闭期保持原日期；显式申请supplier_refund补录另保存原receive parentRequest和申请完整body/UUID/key，unknown先核原application再核operation，不重申请。原申请待他人审批与实际已收到、凭证pending分开。旧核销等kind文案与动作保持。离线严格Axios、真实页面/store/KeepAlive及VM服务证据不代表GUI、MySQL、银行资金、人员审批、会计或上线；lint/type/build统一E7待验证。

F5/F6 补录邻接修正：`getBackfillsApi` 显式 `listMode: paged`，准确透传页号/页大小/筛选，避免取齐层将第二页重置到首页。供应商退款补录金额四位，快照只读 `supplier_refund.frozen` 原日期、收入账户与原 RF 身份；零分逐笔证明显示“零分投影已核对/无需分位凭证”，核销旧说明保持。原回款与补录申请须全组已确认，再一次 CAS 持久清理；刷新、存储、owner 或活动变化保留完整组，不能孤立删除原回款。专项离线证据不代表 MySQL、GUI、实际收款或上线验收；统一 lint/type/build 留 E7。

F5/F6 的供应商退款补录页面沿原 `supplier_refund` 快照展示 `frozen.createPayloadJson` 本次原分配四位金额及 `sourceSnapshotJson` 原 PO/PR 单号、准确供应商/仓库身份、原基本量两位与原成交单价四位；坏/缺 JSON 明确人工核对，不查当前商品或供应商主档，不呈现 hash/key/UUID。仅新 kind 的 target 冻结 mount owner、同步 workspace 活动 epoch 和 Section 可见活动代次；所有详情与批准/驳回/撤回/执行/重核凭证在派发及每个 await 后重核，固定原 owner config，关闭 replay/fallback。隐藏页 Portal 隔离但原备注保持；旧四类补录默认 API、状态文案、核销不涉及凭证解释保持。离线专项与真实 MySQL/资金/GUI/生产验收分开。

F5/F6 独立 Spec 窄修：补录现有列表每次读取冻结页面 mount owner/config、workspace 活动 epoch 与 Section 代次，RF 行保存该次读取资格；缓存/迟到旧行在隐藏恢复后不再展示或取得新 target，只有显式刷新读取本活动，且不更换 mount owner。旧四 kind 不附 RF 查看门。RF 详情/审批/驳回/撤回/执行/重核的关闭、成功、错误回调同时核原完整 target 与当前 slot，晚到 A 回调不得清 B；失活保原备注。采购退货确认沿原权限，以固定原 owner config 关闭 replay/fallback；合法原 PO 的负余额 409 由结构化 PURCHASE_RETURN_REFUND_REQUIRED 及准确 PR/PO 身份呈现原因与显式二级退款按钮。错误文字、错 ID 或无原 PO 不接 RF；迟到回应不填新上下文、不自动导航。

F5/F6 Quality 清理门：成功回款在任何列表 invalidate 前冻结本次 cash 的完整不可变身份/准确 ACK 和入口原 application 成员。identity 包括 UUID/key/body/source/date、user/base/session/epoch/activeGeneration/draft/path/method/createdAt，只把 phase/result/periodClosed 单列为恢复转态；清理前分别核 confirmed 与本次期待 ACK canonical 等值。应用须完整原 parentRequest 对应本 receive 的 action/UUID/key/body、同 source/date/user/base/draft；合法新会话创建应用不要求 session/time 等于旧 cash。accepted→executed 仅在原 app CAS 上更新合法 ACK 后传该 snapshot，finish 不重新按 kind 扫描采纳新组。新增/更换成员或有效但不同 ACK 均保当前 bytes、阻断再次 POST、清空本次旧成功呈现，仍使用一次原组 CAS 清理。

已确认补录申请的合法 ACK 转态保持永久 applicationId/id/applicationNo/businessDate/period 不变；仅 status/reused/executed/rejected 可转态，另一合法申请 ID 或单号也不能替换原申请回执。

E7 初检窄修保留 Finder 按可见/owner epoch 的读取生命周期与 AbortController 重建，H6 来源与旧单预览的 current 回调稳定且 effect 清理绑定原状态对象。RF 路由按现有多行格式登记，用户可见提示用结果/记录、原依据/历史资料和系统；请求字段、UUID/hash 与完整身份/CAS 合同不变。

E7 B 补录写接口采用实际 BackfillOperationResult，列表/详情 BackfillApplication 保持原 DTO。批准、重试记账与重核分别消费结果顶层的凭证证明和 applicationPending；现金已记账/凭证已生成但详情待加载以独立提示展示，不能从不存在的 row flags 假判凭证 pending。RF 零分保原专有文案，旧核销显示无需生成调整凭证，查询详情失败不冒充凭证失败。原 owner/活动代次与 Portal slot 门保持。

### 2026-10-06 运行验收发现的有限呈现补正

旧已批准混合处理单详情曾仍提示“出口尚未闭合”，与列表已有“整单签认”入口不一致。本次仅改 status3 且非纯报废的提示：返回列表核对全部旧行，由另一名人员签认处理意图后，再走正常销售、采购退货或重新报废流程；不能直接扣库，未签认前保持旧单。提示不根据旧 status3 推断已签认，不新增详情弹窗动作；其他状态提示、读取及执行资格保持。

资金看板区间收入说明补入供应商退款，区间支出说明补入退货退款与余额调整出账，与既有按 direction 汇总全部流水的查询一致。只改说明文字，金额、图表、筛选和权限不变。本次保存源码及差异证据，修后真实 API/GUI 由独立总验收复验，不据文案修改宣称现场通过。


### 成套配件资料表单对齐（2026-10-07，本地实现）

新建编码显示“保存后自动生成”，已存编码只读，两种载荷均不发送 code。基本信息沿普通商品：名称、分类、供应商、单位、型号、颜色、供应商型号、进价、备注和启停；分类/供应商使用原 Finder。售价 A/B/C/D 空档提示系统加价率，独立维护；编辑未改变或数值相等的售价档位省略，保持旧版本 B/C/D 的 NULL 回退语义；明确清空传 null，非空包括 0 原值验证四位。旧缺资料可显示并补齐，保存前必填校验；不为了旧资料填未知供应商或进价。

全部新增输入、Finder 开启/迟到选择与设置率读取遵守原 writable/locked、读取来源与备份代次；后台刷新不替换草稿，未知写入保留原键和全部载荷，冲突仍先复制再显式重载。仅改资料/报价省略未改组成，六位原分摊参考不经输入框重算。列表补分类、供应商、单位、型号、颜色、进价与四档，搜索说明与服务端 code/name/spec/color/article_number 一致。销售编辑、派发、详情和客户打印沿被冻结的成交单位/身份，旧单仍回退旧口径。

### 普通与成套统一开单（2026-10-07，本地实现）

销售列表只保留「新建销售」主入口，进入 `/sale/new` 的「新建销售单」。同一成交明细可添加普通商品和成套配件，套行明确标识并只读展开真实组件；普通行保留型号、颜色、供应商型号、辅助单位换算量、低于进价提示、Enter 录入导航和折后订单金额。标准新建改变客户时，普通行重取该客户默认价；已手工确认的套价保留供员工核对。

标准新单只有普通行时，用本次完整权威预览的录入单位、录入量价、客户报价与仓库身份生成原普通创建载荷，保留普通定价记录和后续分仓预占流程；存在套行时沿现 `kit-v1` 混排链。预览失配、同商品同仓重复或价格不合法时保留草稿并拒绝保存。旧 `/sale/new-kit` 保留「新建套销售」标签、标题、原模型和恢复身份，仅作为兼容深链；历史普通编辑/改单及处置来源新建仍走原表单。

按原单再开时，来源模型、来源参数、工作区 key 和原请求恢复身份取原销售单，不能因新单加入套行而改写。所有共用新建明细的选品与地址浮层回调复核当前标签、未决保存和仓库；标准新建还绑定账号/会话/角色/权限/服务器变化代次，A→B→A 不复活旧响应；同会话正常 access token 续签不冻结当前草稿。客户与选品弹窗暂停时保留搜索和页号，恢复重读，丢弃迟到响应；客户选择器初始闭合挂载，兼容 StrictMode 的请求取消。保存或恢复时切走再回来，迟到成功只留下已保存提示并禁止重复提交，由员工明确查看；恢复后只保留查询身份的旧记录仍不可覆盖新草稿。回归见 `CommercialEditor.test.tsx`、`reorder.test.tsx`、`newSalePayload.test.ts` 和 `useKitOperation.test.tsx`。

### 2026-10-08 PDA 呈现与键盘基准

PDA Header、Stat、Section、Scanner、反馈与恢复提示消费共享 surface/foreground 和 `success/warning/info/destructive-ink` 文字角色。动作背景与业务状态不因此改变。实际数量展示走 `lib/format.qty` 保留合法两位，箱数与百分比仍按实际整数语义；任务号、客户与仓库名完整换行，不用大号统计卡挤压身份资料。

默认扫码仍无输入焦点。document 键盘监听忽略人工 INPUT/TEXTAREA/SELECT/contenteditable 与已消费的按键；无完整条码缓冲时不取消按钮/链接的 Enter。人工输入标签保持可读名称，绑定密钥使用密码输入、绑定成功仍清空。双来源去重与明确第二次实扫规则保留。

设备绑定页分别提供“输入二维码内容”和“输入设备码与密钥”。ERP 设备登记及编辑在所属仓库字段旁说明设备限制及登录账号仓库范围。设备已绑定但无有效会话时，提示确认作业仓库或重新获取设备票据。

`PdaDialog` 统一更新浮层等 PDA 弹窗的 dialog 标题、描述、焦点边界、短屏内部滚动和固定操作区（超收功能已于 2026-12-03 下线，`PdaOverReceiveDialog` 已移除）。portalled Content 在打开期间带 `data-pda-scan-paused="true"`；`usePdaScanner` 在键盘、原生回调及延迟 flush 同步检查，浮层关闭后恢复原监听。不新增自动写入或原键重放。

初始与次级读取失败显示失败和重试，不能显示为不存在、持续加载或零箱。成功空结果才使用空态；打包读取失败仍保留原待确认定位与确认入口，不能因刷新错误清 pending。收货缓存读取失败保留原输入并阻止新的登记。PDA 必要按钮和人工数量输入至少44px；较长操作名允许换行。Scanner 显式区分 busy 与暂停原因，待核对/完成不伪装为正在处理。

错误 Flash 默认保持到明确清除或下一次反馈，显式传时长仍有效；成功/一般提示使用 status，错误使用 alert。反馈不替代原结果核对控件，不增加重复全局 toast。运动只在 motion-safe 下执行。单测与浏览器合成数据证据不代替 Android 广播、相机、软键盘、实体按键、打印和生产业务验收；本批边界见 `docs/design-audit-2026-10-08/assessment-b.md` 与 PDA observations。

### 2026-10-08 ERP 一致性基准与本地验收

同类列表沿用 `PageHeader` / `DataTable` / `QueryErrorState`。首次读取与刷新失败要持续呈现错误和真实重试；旧行、空数据、零计数和资金汇总不能冒充成功事实。采购、退货、客户、两侧退款、应收应付、流水、凭证和基础资料分别守本页面读状态。退款详情确认前复核原读取代次、归属和可见活动；此读取守卫不代表所有既发 mutation 已经过完整迟到响应验收。

基础资料 `BaseCrudPage` 的新建/编辑/删除按各页实际后端权限分别传入；客户价格绑定、往来查询、分拣分配、标签打印不借用“可创建”推导权限。采购新建沿 `PURCHASE_ORDER_CREATE`。表单标签关联具体控件；选择器 Portal 明确传 locked，程序回填还要 markDirty。提交期间禁止取消/Escape/关闭、锁定原输入；失败保留草稿，隐藏页成功保留原输入和原结果供员工核对后关闭。未提交输入关闭先确认，工作区 dirtyGuard 含 pending。独立表单不因共享骨架已修就自动视为符合这份合同。

客户/供应商账款的“按单登记/核销”沿用具名导航及 `aria-current`，现有两表面 KeepAlive 保留筛选。工作区 tablist 与独立关闭按钮有合法关系；方向/Home/End移动焦点、Enter/Space激活、Delete仍先过草稿确认，不改变 store、标签容量和保留策略。查找结果用合法 grid/row/columnheader/gridcell，方向键移焦不自动选中或提交，Enter选中及Space原确认合同保持。

只有明确声明 `expandableText` 的辅助备注可折叠为两行；native details 展开完整原文，可用键盘，双击备注不打开单据。商品编码、供应商型号、型号、颜色、名称和详情不截断。查询字段网格按浮层实际可用宽度排布，跨两列内容保留整行。数量按既有两位规则，金额/单价/供应商退款四位以及会计无符号显示各自保留。

销售占库、释放占库与发起出库弹窗的数量提示同两位校验；确认前用同步交互锁防同帧连点，提交期间冻结选择/数量/仓库并阻止取消、Escape、关闭。失败保原载荷输入，沿原 hook 与幂等键重试。占库预览首次/刷新失败用真实错误和原 GET 重试，未知来源不显示空表、0量或可提交分配；同单重试保数量/仓库草稿，再按最新来源验证。仓库标签关联每一明细的实际选择器。

`success/warning/info/destructive-ink` 为可读文字角色，业务状态底色和主动作色保持；浅深 token 分开，含徽标实际嵌套背景、主按钮悬停的对比度回归。公共文字角色修正后还需逐用方看图，计算通过不能代替 GUI。供应商退款先对象/原单/四位金额，再准确原付款分配；名称取原采购退货快照，历史缺失不读取当前主档猜身份。来源关闭读取时仅以本次已捕获快照呈现待确认/原结果，不能画成0或清空分配；快照只作显示，不替代原请求、授权、sourceFingerprint和原结果重试资格。

本轮在独立 `codex/impeccable-system-audit-20261008` 工作树、专属临时 MySQL、真实回环 API 与合成资料验证，无推送、发布、生产写入。完整清单、前后截图、代表交互、测试与未验证部分分别记录于 `docs/design-audit-2026-10-08/`；浏览器 `.dark` 是模拟兼容，PDA 浏览器不代表真机扫码，模板预览不代表物理打印。

独立客户/用户/发票/审批流表单使用 `useDialogDraftGuard`，既有原生表单捕获 change 和尚未 blur 的 input，程序回填走 markDirty；同步 pending 锁覆盖关闭和已经捕获的 selector 回调。打开/刷新、提交与迟到回调绑定草稿代次及当前活动页，失败保留输入，409 原复制/刷新流程保留。继续编辑返回原字段，放弃后重开才清草稿；不能凭控件 disabled 推断已打开 Portal 的回填也被阻止。

受控 `DialogContent` 与直接使用 Radix 原语的 `AppDialog` 共用 `useDialogFocusReturn`。正常关闭回原打开操作；调用方显式 onCloseAutoFocus/preventDefault 优先；原目标已隐藏、失活、断开或禁用时不抢另一页焦点。日期输入与日历图标分开命名，Esc 先关日历并回输入、再关外层；不通过 blur 强行提交日期来结束弹层。

嵌套 Radix 弹层必须共用 dismissable-layer 和 focus-scope 单例。frontend 的 npm overrides 锁定兼容实现，`radixSingletons.ts` 同时用于 Vite/Vitest dedupe；Vitest 对 Radix 包内联，使外部依赖也经过同一解析。不能只用 stopPropagation 修复重复 Escape，或去重到不识别当前组件属性的旧模块。改动后必须复验真实内外 Dialog/日历/Select/菜单的键盘与焦点，测试同步超时不作为业务失败。

2026-10-08 发布门禁补修：jsdom 的选择器依赖 `nwsapi 2.2.27` 在 `:fullscreen` / `:modal` 匹配时反复进入宿主 `matches`，栈耗尽被吞为 false，拖慢真实 Radix 焦点用例；worker CPU profile 与调用计数均已复现。仅将这个开发依赖 override 到 2.2.28，采用[上游修复](https://github.com/dperini/nwsapi/commit/a6e79c4d32cafbb46d43a1ca27d451a130b7a3b9)，锁文件只改变该包。`lib/jsdomSelectors.test.ts` 对真实宿主调用计数，旧依赖先红、新依赖通过，并保留普通选择器及开放详情的 DOM 状态断言；与原日期 Escape、焦点返回用例一起进入既有全前端 CI。禁止通过放宽超时或替换焦点实现隐藏该依赖回归。


2026-10-08发布门禁续修：Vitest的CI限定两个worker，真实Radix内联单例与原5秒超时/全部断言保留，降低并行DOM测试的资源争用；本地CI=true全265文件/2006例通过。样式兼容仍保留不可变v3golden；fixture只显式补已退役的text-success/text-warning原记录候选，F12的深色primary前景只通过独立九槽精确设计增量登记，新增缺失/原值变化反向守卫，其余逐值比较及真实鼠标/键盘/触控模拟仍执行。style-compat实际会话在finally关闭并回读session list；不等同于PDA真机。原失败与最终同SHA证据见release-v0.13.1-result.md。


### 2026-10-09 销售开单第一样板（待用户验收）

样板只覆盖销售新建、普通/混合订单编辑及成交详情、客户/普通商品/成套配件选择；销售列表、PDA拣货与全系统推广等待样板认可。使用原品牌token与组件，配色固定为默认配色，收紧表头、行间距与数值对齐；不保留标题下的功能介绍。普通必填错误在字段和明细区就地出现，必要的报价、低进价、未知操作和恢复提示保留。按最新验收要求删除开单“当前现货不足 · 查看缺货明细”展示区；完整服务端预览与原保存、发货库存校验保持，不改变合法缺货单仍可保存的规则。

`SaleOrderHeaderFields`、`CustomerFinder`、`FinderModal`及历史普通选品/表格/汇总的紧凑呈现由销售调用方显式启用，其余调用保留默认外观。新建与混合编辑继续使用完整服务端商业预览；普通历史编辑沿原完整明细和单位换算计算。普通只读详情将商品身份合并一列，保留单位换算、分仓、已发/应发和低进价事实；200行起复用共享虚拟表格与本页局部滚动，完整汇总置于虚拟区外。汇总与屏幕上已挂载的行数无关；原200行/50组件业务上限不扩大。

选择器不显示页码或上下页，分批完整查询仍受既有5000条边界约束，达到边界明确要求缩小搜索，不能静默截断。200条起复用`VirtualTableBody`，完整名称与型号可换行；输入、当前选中、取消和迟到响应按原归属规则处理。普通商品分类由服务端覆盖所选分类及子分类；套装接口未接收分类参数，只对读齐的搜索结果按完整分类树过滤，读取未齐时禁用分类确认，不能声称部分本地行就是完整分类结果。

本轮使用独立工作树与专属临时MySQL、真实app及真实登录、纯合成资料。改前/改后同尺寸实拍与验收记录存于本工作树`output/sale-entry-design-20261009/`；专属预览的归属和停止脚本见`output/sale-entry-preview/README.md`。这些本地证据不代表用户已验收、线上部署或PDA真机验证。

销售样板验收补充：已启用`expandableText`的备注列仅在实际超过两行时显示展开箭头；短文和空文不提供多余展开入口。判定按完整列宽下的两行预览测量，展开后的高度不反向改变判定；列宽、字体、内容和隐藏页重现时复核，零宽隐藏状态保留原判定。只观察已挂载的文本节点，不额外挂载虚拟区外记录，测量节点当次移除，卸载解除观察与待执行帧。回归`DataTable.test.tsx`及`DataTable.virtual.test.tsx`。

销售详情验收补充：统一采用 SL20261009002 的默认详情结构。普通与含成套配件的订单共用 `SaleOrderDetailTabs` 详情标签和 `SaleOrderInfoCard` 基础信息，摘要统一称“商品明细”；成交行计数仍按各原模型口径。混合订单主表沿相同商品、单位、数量、单价、金额列，普通行没有额外组成介绍；成套主行与配件子行直接显示，普通与成套均不提供成交依据展开项。混合详情的作业进度与批次、拣货、装箱和记录各进入对应标签，复用 `KeepAliveSection` 按需挂载、隐藏暂停、返回保留。

这里统一的是呈现，原普通/商业读取归属、模型、revision、量价与金额投影、权限、确认/恢复、打印、编辑和发货操作链保持；不能把仓库组件行金额代替客户成交总额，也不删除或转换原单数据。混合主表复用共享虚拟列表和局部滚动，汇总取完整订单头金额。新增回归在 `CommercialSalePage.test.tsx` 验证标签、原量价/发货历史、来源交接、输入保留和空态，原恢复及请求载荷断言保留。

销售样板验收反馈：订单顶部不提供常驻“读取最新订单/刷新订单”按钮。原写操作成功后的重读、读取失败重试、409复制草稿后重读及未知原请求查询仍沿原处理，不删除恢复动作。普通与成套详情的按钮可见性都读取既有销售权限码及订单状态；未修改权限定义、授权资料或后端校验。

拣货明细和装箱进度共用SaleOrderWarehouseViews；条码、型号、操作者/时间、零扫码数量、完整装箱数量均取原单实物事实。普通查询及数据来源不改，明细表格复用虚拟化。成套操作记录复用DocumentActivityPanel的完整既有记录接口，显式readOwner只为该调用固定原服务器/账号/登录代次、读前读后复核、隐藏暂停并隔离query key；其他默认调用保留原query key、参数和加载流程。成套出库沿普通Dialog和身份表格展示，选量仍使用原groupId/availableQty、整数套与两位普通量限制，原商业版本、幂等键及未知结果处理不变。编辑沿普通标题/保存/删除行/明细标题与汇总样式；套装主行及配件子行直接显示，保留必要包装风险。

作业进度的实物取货表也共用SaleOrderPickingProgress，取货数量按完整扫码记录计算；成套发货批次使用同一DataTable，保留已确认实发、未确认原批次、已撤销和任务已删除等各自事实。装箱汇总按完整箱单与明细计算，虚拟挂载数量不影响统计。验收账号没有取消/占库/出库权限时仅验证入口不可见；有记录的受控浏览器读响应可验证布局、滚动与汇总，不代表创建仓库任务或实际出库成功。

成套显示按本次验收要求直接展开：新建/编辑与订单信息主表均显示套装主行及该版本全部配件子行，复用普通商品的编码、名称、型号、颜色、供应商型号格式。主行显示本单套数、成交单价和金额；子行数量按每套基本量乘当前套数，单价、金额显示“—”，录入时子行不可独立修改或删除。浅底色、1px左线和轻缩进标示归属；共用配件在每个套装下分别显示，不改仓库实物汇总。订单信息和录入主表不再添加“成交依据”展开项；实际出库情况在作业进度中查看。

展示子行不加入提交载荷、成交行计数或金额汇总，不读取当前主档替换已存版本；输入临时无效或预览读取失败时保留原版本组成，缺失套数显示“—”。200条展示行起复用VirtualTableBody，行输入保存在原草稿状态；Enter/Shift+Enter按完整主行次序定位屏幕外输入，错误定位也可滚动到原主行。完整服务端报价、数量汇总和原200成交行/50组件业务上限保持。相关回归在CommercialEditor.test.tsx、CommercialSalePage.test.tsx；浏览器用受控只读响应验证600展示行，不能据此宣称保存或仓库执行通过。

配件子行的商品身份与普通行一致：编码、名称、型号、颜色、供应商型号，单位放原单位列。新选套装尚未选客户时，使用版本读取返回的完整组件身份；完成商业预览后沿预览事实，已存详情仍沿订单快照。套装版本的只读批量查询补齐原缺失的型号、颜色、供应商型号，复用既有JOIN，不逐个请求商品，不增加查询次数。缺失的原商品属性不编造值，临时空套数只令数量为“—”，完整商品身份保留。

样板汇总条按最新验收要求分为两组：明细行数、基本数量在左；折扣金额与订单金额在右。普通和含套装的新建/编辑/改单使用相同紧凑分组，窄窗口允许整组换行；删除额外“商品金额”汇总展示，普通/混合详情底部同步只保留明细、折扣和订单金额。原全量数量、折扣错误定位、保存载荷和金额计算不改，虚拟挂载数量不参与统计。

销售录入明细不再提供“价格来源”列、来源说明或“用默认价”按钮，普通商品与套装共用商品、数量、单位、单价、金额、备注、操作七列。单价输入采用统一底色，报价加载、失败、低进价和必要恢复提示保留；来源字段仍供原报价与保存逻辑使用，手工单价精度、当前客户默认定价和迟到响应守卫不改。

商品行备注验收补充：普通商品与套装主行共用选填备注栏，沿既有200字符上限；订单级备注独立保留。普通行沿原明细remark字段保存，套装主行沿商业组metadata.input.remark保存；派生配件子行备注显示“—”，不新增独立成交或库存行。只读详情提供同一备注列，空值显示“—”，只在超过两行时显示展开箭头。可编辑备注进入原草稿与取消/恢复流程，提交冻结、报价归属和完整汇总保持。只改或清空备注不重新计价、不换套装版本，省略字段保留旧值，显式空串清空；Enter继续沿原数量/单价次序，Tab可进入备注。

销售样板列宽验收补充：普通历史编辑和统一普通/套装新建、编辑的七列录入表复用共享useTableColumns与TableColumnResizeHandle，沿原鼠标拖动、Escape取消、双击/Enter适配、方向键微调和像素持久化。统一列宽键sale-entry-items只存布局，不写草稿或业务载荷；列顺序固定，关闭重开恢复宽度。比例初始布局沿可读最小列宽，窄窗口横向滚动；虚拟行仍归原VirtualTableBody，拖动帧只更新colgroup/table，不逐帧重渲染全部行。共享DataTable仅提取原宽度按钮为同一组件，交互合同不变。普通录入不再显示数量下的基本数量小字及单价下的每单位小字，汇总完整基本数量保留；真实未知辅助单位换算提示移至单位列，取价中、字段错误和恢复提示沿原流程。

普通录入表头随页面滚动；套装录入在现有内部滚动区中保留固定表头。不得让表头覆盖页面标题或操作条。

销售列表草稿的“编辑订单”直接进入同一订单标签的编辑视图；“查看详情”仍只读。沿TabPathContext传递一次性edit=1意图，实际订单读取就绪且本标签活跃后消费并用replace移除，只在原草稿状态、编辑权限及原来源/恢复锁允许时打开，不因链接进入改单。普通与套装共用入口消费，套装仍先过原归属读取链；已有编辑实例和未保存草稿不重建，取消后回详情，再次从列表编辑可再次进入。不新增API、保存或库存动作，不改变查询筛选、工作区身份和权限规则。

### 2026-10-09 新建与编辑功能统一（本地样板）

历史普通订单不再使用独立EditView/AdjustView。ExistingSaleEditor先按固定端点、账号、会话和活跃代次读取当前原单，再冻结一次基线；CommercialEditor共用于标准新建、普通/含套装编辑和原合法改单。编辑模式先于详情模型分支，后台读到另一模型不卸载已有脏草稿；只有员工备份当前草稿后显式重读才能换基线。普通编辑同样可添加商品、套装，具有完整身份/配件子行、四位单价、可选录入单位、行备注、列宽拖动和全量汇总；历史普通单首次加套装的保存规则见business-semantics对应说明。处置来源新建保留原专用表单。

历史行初始化保留保存的录入量、换算率和四位成交报价；单位选择只在交互时读取当前商品单位，固定原来源、隐藏/卸载中止迟到应用，不逐行预加载200份商品资料。数量策略复用useProductQtyPolicies的有界批量读取，整数基本单位和辅助单位规则与新建一致，资料读取本身不把草稿标脏。商业保存的两位录入量恢复只消除浮点除法尾数，不能将无法表达的原量截断成合法输入。

200行历史普通单也复用VirtualTableBody，输入存于完整草稿，首尾滚动和切换标签保留，数量/金额汇总包含全部明细。新建空单的必填提示在保存时就地显示；编辑的行量价、电话、折扣错误在对应字段显示，纠正后消失，保存聚焦本视图。关闭/取消先确认未保存输入，未知保存保持原键、原载荷及原来源锁，不自动重发或覆盖。纯普通update/adjust恢复查询保留原冒号动作名，仅这两项兼容历史身份，其他商业动作仍按原资源点号身份。

真实本地浏览器覆盖普通编辑加套装、选择器空结果/取消重开、配件数量随套数变化、单一电话错误、双击只保存一次、保存后详情、200行首尾滚动及切标签输入保持、新建空单错误及返回；专属合成库覆盖草稿/占库/部分占库/执行中保存和原请求重放。截图、检查边界与剩余事项见本任务output/sale-entry-design-20261009/acceptance.md。本轮仍只完成第一样板，PDA真机及全系统推广待后续验收。

销售样板表头按销售列表基准统一：复用data-table-header-surface同一不透明底色及text-table-head字号/字重，表头上下10px、左右16px，薄底线和列分隔。SaleEntryTable、新建/编辑与旧专用明细表、商品/套装/客户选择器及销售占库/释放/出库/不足弹窗显式采用data-table-header；普通详情与发货/作业表沿既有DataTable，本身已符合基准。正文水平内边距与表头一致，窄选择列保留8px；录入的列宽拖动线充当原分隔线，不叠加双线。只统一呈现，列宽/数量/业务动作与虚拟列表不改；分类树、权限矩阵、打印等特殊页面不全局覆盖。

销售录入明细的单元格由SaleEntryTable统一垂直居中，普通商品、套装主行与配件子行采用同一规则；名称及商品资料作为一个内容块居中，数量、单位、单价、金额、备注和操作各自居中。长名称或就地错误撑高行时仍按完整单元格内容居中，不能靠固定行高或绝对定位对齐。只读明细沿DataTable既有align-middle，虚拟行测量与完整草稿不变。

普通行单位选项按原当前单位、基本单位及读取到的辅助单位去重；只有一个选项时隐藏原生下拉箭头，多个选项时保留。历史行按需读取单位的焦点/指针入口不移除，读取后若发现辅助单位，恢复箭头且保留原输入；不能因尚未读取资料而禁用单位选择或逐行预加载所有商品。

销售普通商品/套装选择器只保留八列资料，删除左侧选中勾列与右侧逐行“选择”按钮；单击仍以行底色标记当前项，双击直接选择，原键盘与底部确认入口保留，不添加操作说明小字。加载占位、空态及虚拟垫片统一为八列。既有选择锁、迟到响应/取消/归属检查、完整搜索分类范围、分批读取和上限提示不变。

销售样板客户选择器正文上下内边距由8px增至12px，单行资料行高随之增加8px；表头及其他表格密度不变。长客户名继续自然换行，不固定行高；虚拟表格按实际内容测量，完整检索、键盘/双击与取消选择沿原流程。


### 2026-10-09 销售样板复核后的局部修复

- 销售列表消费既有收集器的 `truncated`：只在达到 5000 行业务上限时显示已加载/总数并提示缩小查询范围，不增加可见分页、不扩大上限；首次加载和读取失败不呈现虚假的共0单。列表写入口按详情既有权限与状态过滤；后端规则和接口不变。回款短状态只在销售调用处禁止孤字换行。
- 销售开单/编辑及查询的 compact 客户、普通商品、成套选择器统一方向键/Home/End移动焦点、Space选中、Enter确认、双击填入；移动到未挂载行通过既有虚拟表格滚动回调，未改业务选择保留规则。关闭后回触发控件不增加说明。公共 AppDialog 的提前捕获回焦与 LimitedTextarea 自适应高度均为显式可选能力，默认不变；仅销售选择器/查询和收货地址启用，长地址为计数预留空间，短地址仍紧凑。
- `format.unitPrice` 统一单价展示：成交单价最多4位，已换算的基本单价显式允许最多8位，不把4位价格用金额两位格式截断。数量、金额计算、输入精度不变。`/sale/new-kit` 兼容路由与标准新建标题同为“新建销售单”。
- 原操作刷新后恢复仅查询身份；确认后展示单号及主动查看入口，不回填旧载荷、不自动重提。查看仍检查账号/会话/端点/页面归属和销售查看权限；新建查看保留原草稿标签，已有单显式查看由编辑器退出本地编辑态。待仓库确认的改单明确显示等待确认，不能写成已完成改单。
- 回归覆盖 `sale/index.summary.test.tsx`、`SaleRowActions.test.tsx`、`FinderDataTable.test.tsx`、`AppDialog.test.tsx`、`CommercialEditor.test.tsx`、`useKitOperation.test.tsx`；真实页面/受控大数据证据与物理设备验收分开。

### 2026-10-09 前端 Fast Refresh 导出整理（本地修复）

本次 lint 的 37 条警告均来自 `react-refresh/only-export-components`。PDA 路由的 26 个懒加载页面声明移至 `router/pdaPages.tsx`，设备缓存加载组件移至 `router/PdaBindingHydrationGate.tsx`；`pdaRoutes.tsx` 继续提供 ERP 与独立 PDA 共用的原路由工厂，路由树、权限、懒加载目标及缓存加载时机保持原实现。

共用按钮样式、账款查询数据、打印字段测量、处理来源导航与利润成本说明分别移至 `buttonVariants.ts`、`paymentQuery.ts`、`partyPrintFit.ts`、`openHandlingTab.ts`、`costBasisNote.ts`，调用方和原测试同步改为直接导入。导航常量、超收原因、徽标样式与缩放工具的仅内部使用导出收回；原 JSX、样式、默认筛选、打印事件及业务判断保持。ESLint 规则与警告级别保留，零警告以 `npm --prefix frontend run lint -- --max-warnings 0` 检查，不增加忽略或禁用规则。

本轮 Node 22 下严格 lint 为 0 error / 0 warning，`tsc -p tsconfig.app.json --noEmit` 通过；补齐工作树后端依赖后，全量前端单测 266 文件 / 2010 用例通过，前端呈现/日期/disable 理由与文档注入守卫通过。对移出的函数、按钮样式、设备加载组件、26 个懒加载声明及原路由树逐段核对，与拆分前正文一致。实际打开本任务回环预览的 ERP/PDA 登录页并看图，未登录页面正常渲染、浏览器错误为空；没有启动后端或提交登录，该检查不代表业务、真机或打印验收。浏览器会话与本任务 Vite 服务均已关闭并复核。本轮未发版，ERP/PDA 构建留发版前验证。

2026-10-09 发布整合：普通商品与套装选择器均把分类和搜索词提交服务器，查询数据及总数覆盖完整范围；保留父子分类呈现、虚拟滚动、每批100条及5,000条显式上限。选择变更中止旧请求并清除旧选中，关闭回焦及归属检查保持。套装分类测试核对第二批中的后代可由远端分类查询返回，截断结果仍禁止确认。

### 采购局部统一（2026-10-09，待用户验收）

采购列表、查询、新建、编辑、详情及其供应商/商品选择器沿已认可销售样板的浅色、紧凑表头、数字对齐、两列查询分组和克制文案。采购录入与详情使用独立列宽键，不覆盖销售偏好；保留采购三个详情标签及原收货关系。不新增主题、可见分页或流程说明，不改供应商管理、打印、PDA或仓库执行规则。

采购查询状态由采购后端原有状态文案生成（含待审批），列表与查询共用；仅集中文案，状态机与审批规则不变。列表草稿编辑意图在读取完成、标签活跃、采购创建权限及草稿状态满足后消费，取消后不再次自动进入。新增商品仅确认后创建行，取消替换保留原商品与量价。新建/编辑取消沿现有防丢稿确认，与取消采购单业务操作分开。首次读取失败可重试，403/404分别呈现；暂时刷新失败保留旧读取及编辑输入并明确标记。编辑中403/404、编辑权限撤销或单据变成非草稿时隐藏并暂停表单，原输入保持挂载，关闭选择器且禁止保存；恢复原访问/权限/草稿状态后继续，返回仍经过防丢稿确认。

完整有效明细先计算，再虚拟渲染。采购金额沿原逐行四位录入报价计算到分后合计，不与实收、上架或应付金额互换。数量按商品、录入单位、基本单位及可验证换算关系分组，同名箱但换算不同分开；未知辅助换算不猜1。历史报价从原单数量、金额及基本单价交叉核对，无法准确恢复时要求核实单价并保留原金额参考。当前单位主数据读取失败、换算变更只给必要风险提示，不代替后端原换算规则。

采购显式启用既有DataTable/VirtualTableBody（阈值200），录入键盘跳未挂载行先滚动再聚焦；汇总、输入和稳定ID不依赖挂载行。列表/选择器沿原分批读取与5,000条上限，截断时才显示准确已读取/总匹配数及缩小范围提示；远端搜索覆盖未加载匹配，失败不显示为零或完整结果。采购可确认已加载且有效的单个选择对象；请求中、失败、停用/移除或读取归属变化时禁止确认。销售原截断禁选策略保持。

SupplierFinder、ProductFinderModal的compact采购上下文及实体文案均显式传入；默认调用保持。采购选择器不使用销售商业解析器、价格档位或销售库存可售判断，保留原供应商和采购costPrice初始化。关闭、搜索/分类、来源/账号代次变化清理本次请求和选择；方向键/Home/End移动焦点、Space选中、Enter确认、关闭回焦不附带常驻键盘说明。公共OrderEntryIssues只新增可选定位回调，默认行为不变。

验证必须分开记录：组件/纯函数回归、受控响应下实际浏览器、真实数据库业务链。采购状态/权限、长列表、触顶与失败用本地隔离预览和受控GET补样本，验收服务拒绝单据写入；这些结果不证明审批、入库、上架、应付入账或未知结果恢复业务链已执行。最终检查和前后截图见本轮验收报告，不把待用户视觉验收写成已认可。

### 2026-10-09：采购字段关联与销售筛选返回

- 采购新建、编辑表单的供应商、入库仓库、预计到货日期、备注用同一实例的 `useId` 前缀生成字段标识，并同步 `id` / `htmlFor`。隐藏的工作区表单仍在 DOM 中，不能共用固定字段 ID；错误定位继续通过本表单容器内的 `data-entry-field` 查找。回归：`pages/purchase/form/labels.test.tsx`。
- 销售已应用条件继续归属唯一 `/sale` 工作区标签的完整路径。顶部菜单、关闭销售详情与表单取消返回先取得该标签现有路径，再导航；没有已打开列表才使用原 `/sale` 默认入口。不增加筛选持久化层，查询弹窗草稿仍仅在确认查询时写入路径；重置仍回最近七天，列表清空仍为 `range=all`。回归：`pages/sale/index.filters.test.tsx`、`WorkspaceTabs.keyboard.test.tsx`。本次公共导航改动仅对销售列表启用。

### 2026-10-09 收货桌面局部统一（当日实施记录）

收货列表消费自身 `TabPathContext` 的已应用路径，隐藏时解除只读查询订阅；返回按钮、关闭详情、新建取消及顶部收货菜单复用既有列表标签的完整条件。仅显式适配收货，销售既有路径逻辑保留，不增加永久筛选缓存。查询弹窗只在本次打开时建立草稿，轮询不覆盖输入；查询才应用，重置回本页最近七天，列表清空仍表示全部范围。

收货商品选择按 `purchaseItemId` 保留对象和数量，跨搜索、虚拟滚动不决定选择集合；确认前按完整身份每批至多200条核实当前启用采购来源、仓库范围与余量。失效或余量不足只提示核对、保留原数量，取消不交付临时修改。首次读取失败与成功空数据分开；403/404暂停旧敏感详情，临时刷新失败保留旧读取并明确标示、暂停写入口，均提供重试。

收货详情按完整明细的商品、真实基本单位及身份规格分组，未知单位按明细分开，不把包装规格、未知换算或不同商品的同名单位盲相加；最终列表不再展示混合数量列，后端原闭环汇总 SQL 保持。旧数量汇总仍供内部状态规则消费；未改计价、结算、收货/上架/撤回事务或DDL。页面明细标“行”，容器数单列，四位单价用 `unitPrice`、金额仍用 `money`；已上架金额继续按完整明细的已上架数量×现查采购单价计算，保留未结束收货尚未结算的提示。

收货商品身份沿用采购展示层级并复用既有文本展开，源采购与仓库保留；本页表格有独立列宽键，只浅色、紧凑，无可见分页。列表、详情、候选与新建≥200行显式复用虚拟表格，汇总/输入/选择保留在完整数据中；收货录入显式保留当前聚焦行，跨未挂载行先滚动再聚焦，共享列表默认行为保持。5,000条上限未扩大；触顶显示准确已读取/总匹配数，服务器搜索覆盖上限外记录。

回归覆盖 `pages/inbound-tasks` 的选择/查询/导航/详情错误/数量测试和共享 `DataTable.virtual.test.tsx`；后端只读SQL/建单不截断契约扩充至已接CI的 `tests/security-scope-inbound-transfer.test.js`。组件测试、真实MySQL只读和受控GET浏览器证据分开记录；没有执行真实保存、收货、上架、打印或账务操作，Electron/PDA及读屏器需独立验收。

视觉复查（同轮、尚未用户最终验收）：删除收货列表重复的“收货/上架进度”展示列，不再用“几组”按钮充当进度；完整数量和收货/上架区别保留详情。新建商品表回到采购 `SectionCard.actions` 紧凑工具栏、36px输入和同行单位、相同删除样式，页脚仅保留明细行数。收货局部 `InboundProductIdentity` 沿用采购身份层级，并复用 `TableTextPreview` 的原生键盘展开，默认名称与规格各一行，完整身份在展开后可查；采购和销售身份组件不变。两张用户原图通过本任务直接附件实际查看，Library下载HTTP403没有绕过；此前原图缺失已不再阻止视觉核对。

同轮状态列复查：主状态维持一行，只在后端打印失败/超时或上架逾期计数大于0时显示一个现有样式的警示按钮。其原生标题和可读名称给出具体类型、数量，鼠标与键盘均进入原详情；普通排队、打印中、待上架不贴异常。详情沿用原状态卡、打印及处理入口，并显示同一真实原因；未改异常阈值、后端状态判断或处理事务。


### 2026-10-10 采购、收货列宽对齐销售样板（当日实施记录）

采购与收货列表沿共享DataTable：按2026-10-23用户反馈，操作列表头与表体取消右侧吸附及额外左边框，和其他列一起横向滚动。整高12px把手、单列像素调整、总宽随之变化、邻列保持的合同不变。采购和收货录入表沿现行SaleEntryTable，删除单元格与表头一起横向滚动，不单独吸附；表头使用同一把手分隔、允许标题换行，不叠加静态分隔线或操作列特殊内边距。

两类录入默认比例按共享手动80px下限保证可读，操作列适当分配权重以避免初始小于80px而首次向左拖动反向扩大。沿原独立键purchase-entry-items、inbound-entry-items和inbound-picker-items；既有像素/比例记忆仍兼容，不重置用户偏好，不把草稿写入列宽存储。鼠标释放、Escape/失焦取消、双击/Enter适配最多800px、方向键10px/Shift40px及手动不封顶沿销售共享机制。完整数据、汇总、虚拟行稳定身份、聚焦输入和采购双草稿不由列宽控制。

新增OrderEntryColumns.test.tsx与采购真实表单行为回归；真实浏览器和本轮新运行的检查结果独立记录在列宽验收报告。仅调整布局，不改采购/收货状态、来源、数量精度、计价、库存、会计或业务写入接口。

列宽边界补充：收货录入与共用录入表头的收货选择器数量单元格采用可收缩输入及必要时换行的单位，正常宽度同一行；手动缩至80px时输入保持至少48px、单位仍可读，避免固定96px输入伸入商品列。金额、数量状态和键盘事件不变；真实浏览器先观察该边界失败，再验证输入完全位于单元格内及大数据聚焦保留。


### 2026-10-10 收货详情对齐销售样板（本地实施，待独立验收）

收货详情复用销售的 `ActionBar`、摘要区间距、`SectionCard` 基础信息/商品明细分组与卡内紧凑页脚；单号和状态同行，危险操作仍走原确认弹窗。`OrderDetailSections.compactTabs` 仅由收货启用，沿销售标签的 `py-1.5`，默认其他单据不变；收货信息/收货进度/库存条码/操作记录四标签及原键盘、可见性与挂载保留。采购来源仍受采购查看权控制；基础信息展示当前供应商、仓库、采购单、时间、经办人与备注，不复制销售业务字段。

商品表仍为原 `fluid` 比例、局部列宽键及共享虚拟渲染，表内滚动和吸顶表头沿销售详情；数量仍按商品、单位和规格分组，收货/上架分开，单价四位，已上架金额按完整明细的已上架量×来源单价计算。原开放收货金额提示、超收和打印/上架风险信息保留，不增加常驻说明。

首次检查确认收货草稿编辑原本未实现；随后经用户批准，按下节接通独立编辑权限、真实更新接口与回填流程。


### 2026-10-10 收货草稿编辑与运费记录（本地实施，待独立验收）

列表与详情的编辑入口使用独立 `inbound.order.update` 权限和服务端 `draftEditable`；只有未提交、各行已收/已上架均为零且没有任何未删除容器的草稿允许进入。独立 `/inbound-tasks/:id/edit` 路由回填完整原行，供应商与仓库固定；保留行沿原ID及商品快照，单价沿可信来源采购明细读取，不新增收货单价副本；仅改应到量、备注、来源增删和运费记录。候选读取与确认仍按200条分批；原单全量回填与写入不得被读取批量限制截断。取消、关闭与返回经过防丢确认，两个标签保留各自输入；读取失败、失权、非草稿、基线变化暂停保存并保留原输入。

保存固定本次请求键、载荷和原编辑指纹。结果未知时冻结原载荷，只能显式查询原回执；新鲜查询确认未找到后允许沿同键、同载荷重试。确定未执行的首次4xx或明确失败回执才解除该次保存冻结；撤销编辑权后，仅保留当前查看权和仓库范围的员工可以查询本人的原回执；完全失去查看权时只保留本地草稿并提示联系有权人员，不读取服务器结果。仓库范围撤销会拒绝查询。恢复记录不存凭据，不能用刷新后的新基线覆盖原未确认保存。

恢复存储按完整请求身份分键保存，不以共享数组覆盖另一窗口的正文；旧数组只读迁移，确认终态先持久化独立墓碑，迟到迁移不得复活已确认请求。同单多份未确认记录保留原键和正文并阻断保存，不自动选择或合并。刷新恢复的新增来源必须按准确来源ID重新读取可信数据并核当前身份、权限和活动代次；读取失败保留原体，不能用客户端缓存单价或额度构造可保存行，也不能修改冻结正文后沿旧键提交。数量输入逐键保留原文（含小数点），失焦和保存时统一校验，合法的1.25/0.25不被受控输入吞点；备注超过200字保留输入并拒绝保存，不截断。权限配置页提供独立“编辑收货草稿”勾选项，不向现有角色自动授予。

新建、编辑与详情显示运费方式与运费金额：方式沿销售的请选择/寄付/到付/第三方付，金额可空或明确0，非负且最多两位小数、上界999999999999.99。历史NULL显示“—”；只记录运输约定，不参与已上架金额、费用、应付、资金或库存成本。详情数量分组只有在该字段各原行均为有限数值且严格为0时显示不可点击的0；混合单位的非零分组仍可查看明细，空或未知分组不推断为0，列表默认行为保持。

独立验收两项局部订正：共享收货商品选择弹窗在新建与编辑路径均逐键保存原输入，允许 `1.`、`0.`、`.` 等中间状态，失焦及确认才按原两位数量规则校验；合法 `.25` 归一为 `0.25`，负数、超两位或超来源额度保留原文并拒绝回填。跨搜索已选项保持，确认仍复核准确采购来源。数量分组分别保留该字段是否已知及原行是否全零；`null`/`undefined`/非有限值传播未知并显示“—”，同组非零原量抵消为0仍保留商品分组。正常有限量合计保持原口径。此为合成边界的防御修复，不据此推断真实接口返回脏量；未改后端、状态、库存或账务。


### 2026-10-10 收货新建未知结果恢复（本地源码，待独立验收）

新建唯一现行页面入口使用稳定原键，POST前深拷贝完整正文并持久化读回，按当前账号与原API端点分请求保存，不存认证信息。保存期间/未知结果冻结供应商、来源、数量、备注和运费；刷新或从列表重开只恢复原正文和只用于显示的来源快照，不自动POST。来源价格快照不参与重试构造，重试始终使用准确原POST。条件恢复面板沿既有编辑样式，无常驻说明；取消仍走防丢，离开不删除原未确认记录。恢复effect按稳定快照运行，账号/服务器变化清除旧身份页面显示，迟到或隐藏响应不导航、清记录或发布原结果。

只主动GET本人原回执；success同时核资源ID、仓与全正文指纹后确认原单。pending、通用failed、未知4xx/5xx及不符回执保留原证据。只有首发明确rollback的4xx可解除该次请求；恢复重试4xx不能抹去之前的未知结果。原记录完整、当前CREATE/VIEW及活动代次一致、七天回执保留期内，主动not_found才产生30秒重试资格；点击“按原请求重试”还再次GET确认not_found，再按原键原正文发送。过期、未来时间、损坏、存储失败或同域多笔记录阻断，不自动换键/选单/合并/驱逐。confirmed先持久化再清理，清理失败重开只能核对清理。持久化依赖浏览器可用localStorage与WebCrypto，缺能力不发送。

跨窗口终态按原账号、原端点、请求键及完整原正文身份另存确认记录，待确认记录清理不删除终态。恢复过该请求的页面须核对并消费终态后才解除冻结：成功只清空绑定此原请求的表单，明确未执行则保留失败输入供主动修改；未绑定此请求的无关新草稿不被覆盖或清空。没有终态而待确认记录消失仍阻断旧表单，不能视为新建意图。迟到响应或storage事件按当前持久记录复核，不信事件中旧正文；已完成请求的待确认副本回填也不复活正文。终态保存/清理故障保留confirmed及证据；终态仅消费本页观察过且当前身份匹配的请求，不全局清空历史或其他页面草稿。


### 2026-10-10 采购两项局部优化（当日实施记录）

采购详情商品明细沿收货现有紧凑卡片，局部有限高度滚动、吸顶表头，卡底显示整单明细行数、既有完整数量分组及原采购 `totalAmount`；不从虚拟挂载行或明细金额重算整单总额。沿独立 `purchase-detail-items` 列宽记忆和既有可变行高虚拟表格，三标签局部启用现有 `compactTabs`，共享默认、权限、筛选、四位单价及销售/收货保持。采购局部商品身份仅规格层复用 `TableTextPreview` 的单行预览与溢出时原生键盘展开，完整名称/编码、型号、颜色、供应商型号和编辑商品入口保留；短规格不增加展开操作。新建/编辑沿同一身份组件，数量/价格输入及金额计算未改。不新增分页、主题、装饰或说明文案。回归由现有 `test:unit` 自动发现：`pages/purchase/form/behavior.test.tsx` 的完整800行/空明细原总额用例，以及 `PurchaseProductIdentity.test.tsx` 的长规格/短规格入口用例；实际浏览器的三宽度、800行滚动、键盘展开与列宽记忆需按本轮交付清单单独验收，组件测试不代替该验收或生产、Electron 真机验证。

## 2026-10-10：手动补打意图（独立复验续修）

打印记录页仍是唯一GUI补打入口。该页“恢复收货标签”按库存条码/商品/收货单号查询无现存打印历史的有效收货容器；只恢复已有标签，不新建库存，详情不新增补打按钮。当前来源、单头/明细归属、VOID、权限和仓范围均由服务端复核。普通打印历史查询及非收货来源的既有标签能力保留。

沿现有恢复域按当前账号、规范化原API端点和资源，把稳定原键、原规范化正文、创建时间、pending/confirmed和任务ID等元数据保存在localStorage；不保存Token、物流标签内容或认证信息，不改变authStore的生产sessionStorage边界。刷新、关页重开和同origin独立标签共享原意图；Web Locks串行化同一对象，缺少锁或存储不可写时拒绝POST，不使用不安全兜底。原端点禁止fallback；当前账号/登录代次/服务器变化或原键已变化时，迟到响应不能确认或覆盖当前意图。没有自动重发。

原结果未知时先显式查询回执，查不到且仍新鲜才沿原键/原体重试；错误或403不清原键。成功结果保留任务元数据供其它页面消费，普通点击不成为新意图。“明确另补一份”须确认原任务可能已入队/出纸，再以新键提交；确认期间账号或原意图变化拒绝继续。列表为空仍显示原未知意图和只读查询，来源恢复另按实物条码核对。七天TTL不延长，前后端预留两分钟覆盖时钟/传输边界：回执仍存在可安全读取，回执不存在且意图过期禁止重建。升级前无可核时间的sessionStorage意图仅查询，查不到须人工核对并明确另补。删除浏览器数据或换origin后丢失的旧本地意图无法重建，不能据此承诺断电/纸张层面绝不重复。


### 补打确认与轮询焦点（2026-10-10 独立定向复验）

行菜单懒初始化后由外层保存真实开关状态，临时无操作项必须关闭且不能因恢复查询结果而自动重开；保留已初始化的触发控件，避免轮询把 defaultOpen 当作再次打开意图。“明确另补一份”沿已有 afterMenuClose 交接，只在菜单浮层清理后打开确认，先回焦触发控件供弹窗记忆。确认关闭回到仍有效的触发控件；行已消失、操作不可用则回本页查询按钮，隐藏工作区不抢焦点。轮询、权限、来源和请求意图均保持原规则。回归为真实 Radix 的 TableActionsMenu.focus.test.tsx，并需浏览器跨两轮15秒刷新、Tab/Enter/Esc、取消/单次确认、失败/列表更新定向验收；不以关闭全局轮询或强制移除 aria-hidden 掩盖。

### 变更记录的紧凑展开（2026-10-10，本地实现）

条码打印查询沿原表的最近任务区域显示小“补打”标记。打开「查看打印记录」在独立弹窗看最近一次任务的请求人、时间、份数与客户端回报。目的缺失只显示未记录，旧客户端字段继续兼容。请求份数和客户端成功回报仍须结合现场核纸。原补打入口、意图恢复与连续操作焦点保持。

销售编辑/改单和商品改价原因选填，一次提交共用同一输入；失败保留输入与原意图，改正文才换请求键。沿已有操作记录/商品详情入口展示，差异默认收起，可展开真实增、改、删及两位数量、四位价格，合法商业差异全部可读。基本单价保存精度与当前辅助单位换算量、原录入依据分开说明；旧缺值显示未记录，未知版本或坏正文退原摘要。认证操作人、申请人与批准人不互相冒充，不另开菜单或审批流程。

销售行菜单的四处取消项沿 `afterMenuClose`，菜单清理完再打开原取消弹窗；关闭后能自然回焦并继续点击本页查询。销售操作记录的仓库交接与确认表默认折叠，两表都展示实际调整编号，取消缺编号保持空值。


### 2026-10-11 允许范围收尾：术语与采购换算率

收货新建、编辑及补打恢复的用户提示使用“结果”说明原请求是否完成；库存明细计数使用“库存条码”。只调整用户文案，不改回执结构、错误码、请求键、恢复资格或后端拒绝条件。采购数量摘要使用共享 `lib/format.ts` 的 `unitConversionRate` 显示换算率（最多八位小数）；库存数量仍用 `qty` 的两位精度，金额和单价规则保持。换算率无效时显示“—”，不补造合法系数。

本次恢复及摘要组件专项、类型检查和改动文件 lint 已执行，实际命令及结果保存于本轮外部收尾报告。页面验证、实际出纸、PDA 与 Electron 真机分别记录，不以专项通过认定整批验收。

打印查询定向 GUI 发现键盘菜单遇轮询关闭后焦点落到 BODY。共享 TableActionsMenu 新增可选的页面焦点返回回调，仅打印查询传入本页查询按钮；焦点在当前行或其菜单时，读取不可用/行卸载回查询，外部控件或确认弹窗持有焦点时不抢焦点。未提供回调的其它页面沿原行为，后台刷新不自动重开菜单。新增真实 Radix 回归保留修前 4/6 通过、2 项失败，修后菜单及打印页面四文件 37/37；实际浏览器复验结果另记本轮外部报告。

打印查询根节点关闭浏览器滚动锚定，避免工作区标签往返时相同列表高度下自动偏移；不新增空白占位或改变列表总量。查询弹窗的 initialQuery 按已应用 keyword/status 稳定引用，轮询不重置未应用草稿；实际查询仍只在用户应用时改变。新增连续操作回归修前 16/17、修后 17/17，最终受影响前端 15 文件 186/186。GUI 的工作区往返位置修前偏移 66px、修后一次往返保持；连接中途丢失会话及最后重复打开详情未取得可靠证据，仍须最终复验，不由单测或一次往返替代。


### 2026-10-12：预占明细连续读取与扁平虚拟列表

预占明细不再展示页码/上一页/下一页。初次只取100个展示行，滚动近末端或键盘End按需续读，同token、固定时间/总行数、精确游标与批内/跨批身份均验证；不自动无界取齐、不去重伪装完整。sales原单行与每条采购绑定拆成独立虚拟行，超过200行复用VirtualTableBody，单原单大量绑定也不嵌套全量挂载。保留库存数量解释及原单查看权，简洁显示已读/总行数与读取时间；原单关键词提交或刷新始终从新快照第0行开始。

账号/权限/服务器/商品×仓变化、关闭或隐藏时旧观察者卸载并中止读取，不展示迟到原单。固定2分钟过期、503、续批失败或协议漂移隐藏不完整结果，显式重试建新快照；没有跨服务器fallback或新旧token拼接，旧服务无快照协议时拒绝显示假完整。前端单次传输仍listMode=paged以关闭payloadClient自动取齐，它是内部传输协议，不是可见分页。

回归在ReservationDetailsDialog.test.tsx、reservationSnapshot.test.ts和api/inventory.reservations.test.ts；5000来源/单来源4999绑定为jsdom几何模拟，只验证挂载边界与尾行，不代替真实GUI/设备性能。数量和财务业务算法保持。


### 2026-10-12：成本对账显示精度与当前估值来源

成本对账单位成本沿既有unitPrice最多四位显示，null/undefined/NaN显示缺失，0仍显示0；价值差/合计保持money两位。单位成本本身为按需Popover入口，显示服务端unitCostSource给出的当前移动均价、当前进价估值或当前按0估值；旧服务缺字段显示来源未记录，不按数值猜来源。解释只在打开时显示，隐藏标签沿共享Popover可见性规则，点击不会校正库存、重算历史或写金额。

既有后端只返回前200行，金额合计保持原已返回范围；新增truncated/matchedRows兼容元数据，仅实际超200时页面用一行标出显示/匹配数及价值差合计为已显示范围，不做分页或无界加载。201边界另由实际MySQL/HTTP验收，不把本地组件模拟视作实库结果。


### 2026-10-13：列表详情返回与查询作用域

顶部菜单与详情关闭通过共享 `getWorkspaceListPath` 恢复现有列表的完整 path/viewPaths，关闭详情匹配先取 pathname；显式 query/清空、新建来源和合并页权限规则保持。采购、调拨、双退货、日志、批次、承运商账户读自身查询作用域；批次筛选随详情 URL 保留，手选承运商同步原 carrierId。页内返回复用同一路径；原有销售/收货样板与脏稿保护保留。实现与测试层级见 [工作区筛选返回约定](workspace-filter-return.md)，完整逐页矩阵及设备待测状态另见本轮外部报告。

2026-10-13发布复核：预占连续读取的过期/无效参数提示使用“读取数据/读取信息”，成本说明使用“原销售行首次记录的成本”；实现术语仅留在源码与内部文档，沿用现有文案守卫，不增加豁免。数量、成本来源、错误码与权限规则不变。

### 2026-10-13 第一批原操作恢复

PC 手动出库和 PDA 收货、盘点保存，在首次 POST 前持久化原账号、规范化 API 端点、原动作/资源、创建时间、完整正文及原键；正文指纹同时覆盖动作和taskId/checkId/itemId定位，查询核原资源，盘点成功另核原itemId。PDA另核原设备码/仓；记录不含凭据，退出仅隐藏本人原记录，回原账号/服务器/设备后才核对，换身份及迟到响应不能清理旧意图。页面卸载、重挂和新的页面进程可恢复原记录；可写localStorage、Web Locks及需要正文指纹时的WebCrypto为发送前提，缺能力拒绝写入。实际客户端是否支持这些能力须另验，组件环境的能力模拟不作真机证明。

原 success/failed 或首发明确4xx拒绝才结束未决请求；not_found、pending、查询失败、超时与5xx继续冻结输入。成功先保存准确原终态再清待确认记录，跨窗口旧副本不能复活。只有收货/盘点原体齐全、当前身份一致、七天保留期内预留两分钟且主动查询not_found后，员工才可按原键原正文重试；重试4xx仍待确认。其它关键PDA动作只核原结果。不能换键、改数量后重试、根据旧业务进度显示成功，或因记录消失清除旧草稿。恢复提示沿现有轻量条件区域，保持浅色紧凑布局，不新增分页。

### 2026-10-13 关键恢复终态的有界保存

PC手工出库与PDA关键作业的终态改为同原key保存v2标记：完整身份SHA256、原createdAt、reserved/success/failed；正文及结果不再永久堆积。旧完整终态在全局WebLock内原key原子压缩，既有pending和未认领记录不删。新POST前预留标记容量，成功/失败标记不比reserved更大；4096条/1MiB UTF16键值预算满且尚未安全到期时拒绝新POST，不LRU删除年轻成功或未知结果。

后台operationRequest按原created_at保留7天、启动即清理并每6小时执行；客户端原键not_found重试只在7天减2分钟内，终态回收只在7天加2分钟后，reserved永不回收。任何回收前先写入并读回本地最大观测时间；时钟倒退、损坏标记或存储失败均保守拒绝POST。旧页命中终态只GET原结果，不能用无结果墓碑调用成功回调；GET已过期仍人工核对。WebLocks、WebCrypto及可写本地存储都是能力前提，PDA真机兼容未验。人工256KiB quota模拟是可复跑容量证据，不表示真实设备存储已耗尽。

所有异步正文指纹、存储及查询完成后，PC/PDA紧贴实际POST再同步复核当前时间、原createdAt、完整原身份和reserved标记；跨到期、另一标签已完成或正文变化均不发送。原完整snapshot只作本次内存ticket，不重新写入持久终态。

### 2026-10-13 第三批：旧存储恰满的时钟引导

人工配额44,476字节恰满且没有全局CLOCK时，v5先新增CLOCK会quota拒绝，无法迁移；新实现仅该quota/无CLOCK情形，在全局锁内将一份合法旧success/failed原位压缩，**同一次原子写**保存原身份及最高时间clockSeal。readback确认后提升到全局CLOCK，确认全局读回后才去临时seal和进入回收；提升失败保留seal，CLOCK缺失时从seal核时钟回退。pending/reserved、年轻终态身份与原键不删，权限/读回/原记录改变失败仍阻止POST。精确人工满额前后、回拨和跨标签反例已通过；实际设备quota未验。

盘点v5真实页面before证据只有4业务GET及1POST，没有request-status GET；不能称该页面before自动GET success再注503。该叙述只由独立hook链支持；真实页面冷recover GET success/POST0仍成立，旧v5证据原样保留。单页边界日志同步保护null/undefined及非Error抛值，避免日志自身异常升级工作区；只合成组件条件复现，无生产发生证据。

## 2026-10-13 第五批：采购新建及转单恢复

请购新建和计划详情转采购使用领域useProcurementIntentRecovery。冻结完整原wire正文、key、actor、endpoint和原页面身份；localStorage只保存严格校验的查询身份及SHA256，不保存正文。未知结果阻止换量、换selection、另键以及同入口重挂提交；冷Node/重挂只能GET本人原键、原action、摘要及PR原仓。只有原提交mount仍持正文时，显式retry先exact GET not_found，再于原createdAt七日减两分钟内发送原body/key。超期、记录不完整、存储失败、一般409或不自洽ACK保留未知，不按当前单据状态猜成功。

同scope跨mount/同tick用现有WebLocks和终态容量合同，新增procurement terminal namespace仅影响该领域预算与GC。queryOnly确认不能自动触发当前草稿转换；确认原结果后员工可明确发新意图。端点捕获禁自动fallback/replay，旧账号/endpoint响应不能清当前记录。不修改既有Kit或通用PDA恢复。云Node/jsdom里WebCrypto/locks夹具验证不证明实际设备能力，云GUI/Windows/PDA/实际打印仍未验。

## 2026-10-14 FIN11：收付款尾额输入

03:07 UTC用户纠正后，RegisterPaymentDialog实际现金输入的min/step为0.01，SettleReceiptDialog自动分配、累计、总额和候选余额比较均按整数分；后台展开的每笔核销仍需独立复核分值。原全额按钮只处理可证明的分位余额；旧fractional余额显示原值与待核，不偷偷舍入再支付。原稳定key、未知结果和补录恢复保留；旧四位未知正文只核原结果，不改原正文另发。单价和原成交价参考保留各自高精度，新政策退货金额需明确后端双metadata。此前四位实际现金UI验收不再是现行政策通过证据。组件/原生form、后端函数、HTTP/MySQL分别记录，不能互相替代GUI或设备验收。
# 2026-10-14 第七批交互边界

全局默认策略编辑保留原管理权限，再取既有/auth/me的当前hasUnrestrictedWarehouseScope布尔；局部query按账号/session/可见性隔离，读中/失败/字段缺失不授全局编辑。不从角色ID、可见仓数或旧scope数组猜不限仓，不将该能力存成持久授权。限仓商品资料保留原策略值只读，保存普通资料时真实省略策略键，不能因表单默认0误删全局策略。

“结束本次收货”与“结束剩余采购”是两独立动作；前者保留余量可另批补收，后者沿已有采购关闭检查。保留浅色紧凑布局及已有组件，不增加长备注、分页或新审批弹窗。采购关闭沿既有资源操作恢复协议，purchase_order/close-remaining仅接受与resourceId精确一致的purchase.closeRemaining.<id>，不扩大其它kind/action或成套上下文；mounted保留原正文/键，冷启动只查原键，不自动POST或另键重试。

普通来源退货可选择合法部分量及移除不退行，客户/仓/源价身份仍来源只读；净额只信后端权威预算/单据字段。无净额预估API时不按前端单价倒算净额或将毛额标为退款，申请预计与实际合格净额区分；不改成套来源选择规则。所有组件/Node/jsdom验证属于云电脑，不等于真实GUI、PDA或实际出纸。

## 2026-10-14 调拨终态的原结果恢复

PDA调拨入库、出库在加载、失败、终态及成功空详情时都保留原关键操作核对入口；确认业务单已完成并不证明某次未知扫码已经完成。冷启动、503或重复点击仍按原key/action/正文/身份核结果，不能根据当前单据进度补一个成功或自动再POST。

调拨扫码固定挂载时的原服务器及本次单据/容器/库位查询意图；派发及每个await后复核，旧服务器库位响应、路由换单、取消新查或卸载后的回调不发送新写入。沿用原共享恢复hook的当前账号/设备/服务器所有权约束，未修改其协议。云端真实页面与API/storage合成transport回归不证明真实PDA扫码、WebLocks/WebCrypto或数据库调拨闭环。

### 普通采购部分退货与分批履约呈现（2026-10-14，当日开发记录）

普通绑定原采购来源可逐行修改本次基本量、将不退行填0或移除；只提交正量行，至少一行，不能超过对应原行剩余量。同SKU不同采购行继续保留准确sourceItemId、基本单位及原单价，供应商/仓库与商品不可改；处理来源模式仍按原单行明确选择和独立可关联上界，不改为多行。数量Input仍执行当前商品整数/两位策略，后端重核最新预算及冻结按分金额。

商业销售商品区并列原需求、当前目标、已确认实发、在执行及未派发，沿保存的成交单位与dispatch事实；无dispatch时显示待核，不能填零。普通辅助单位行的已发/应发明确写基本单位；履约安排的还需发沿保存组单位。PDA成功只表示本仓库任务/本批完成，不能据单任务宣称客户整单完成。金额仍沿现有服务端投影两位展示，原套/包装/报价快照、数量政策与请求恢复语义不变。回归在既有前端test:unit入口，云组件证据不等同于GUI/真机。

### 2026-10-15 盘点列表有界呈现

盘点列表沿原自动有界取齐读取，不增加可见分页。达到共享阈值时启用 `DataTable` 虚拟行；仅本用方显式开启 `preserveFocus`，复用既有 `VirtualTableBody` 聚焦行保留，其他调用方默认行为不变。已聚焦操作按钮滚出视口仍保留对应行；详情模态打开期间通过 `retainFocusedRow` 暂存原行，移焦进模态不卸载原按钮，关闭后原 Dialog 回焦，再向表外移焦时释放。筛选、未应用搜索草稿、详情关闭与工作区隐藏恢复不重新挂载列表。

读取截断时同时展示已读数与总匹配数，提示缩小范围；成功完整时保留原总数。失败复用 `QueryErrorState` 与原查询重试，不显示旧列表/成功计数；加载时不声称已完整读取。页面组件回归使用实际列表、虚拟表、错误组件及真实 Dialog 门户/回焦原语，详情业务数据为合成占位；几何模拟不证明设备流畅、完整详情业务或 GUI 已验。

### 2026-10-15 读取失败与操作日志查询草稿

收付款核销列表的 `ReceiptPanel` 在读取失败时优先显示共享 `QueryErrorState`，隐藏旧列表和行级继续核销入口，重试沿原查询条件；父工具条和已经打开的独立登记/核销弹窗沿原上下文及请求身份处理，不以失败刷新清空本地草稿。首读失败不能显示为成功空列表，缓存后的403或其他读取失败不能冒称当前查询成功。

电脑盘点详情读取失败时隐藏旧明细和确认框，使用原查询重试。已下发的盘点单只显示服务器返回的正式实盘与差异。空值表示未盘，明确提交的零实盘显示 0，历史单据同样不能填写。电脑不保存现场输入，也不提供按账面填充、刷新重盘、提审、审批、取消已下发单或落账操作。

操作日志查询弹窗仅在一次打开的开始载入已应用条件；后台列表刷新或父页重渲染不能覆盖本次未应用输入。重置、取消、应用及关闭重开沿原查询语义，不修改其它查询弹窗或分页政策。对应回归接既有前端 `test:unit` 自动发现的 `ReceiptPanel.error.test.tsx`、`CheckDetailDialog.error.test.tsx` 与 `OpLogQueryDialog.test.tsx`。这些受控组件与原生Dialog测试不等于真实登录撤权、实库资金、完整GUI、PDA或实体出纸通过。

盘点详情的 Dialog 单列使用 `minmax(0,1fr)`，使固定宽度商品表仅在自己的 `overflow-x-auto` 区域内横滚，避免表格最小宽度撑大整个弹窗及底部操作栏。此项仅限制当前弹窗的网格列，不修改共享 Dialog、表格列宽或业务提交逻辑；真实浏览器的修复前后布局与键盘回归独立保存，不能用 jsdom 几何证明视觉通过。

### 2026-10-15 会计纯日期展示与回填

会计 `DATE` 在应用连接池 `+08:00` 下解析为北京零点，再由 JSON 序列化为前一天 `16:00Z`，不代表业务日期或期间提前。凭证列表/详情、明细账日期及发票开票日期的显示和编辑回填统一使用已有 `formatDisplayDate`；表单空值沿 `''`，不能把带时区的 API 日期直接 `slice(0,10)` 当作北京业务日。原始 `YYYY-MM-DD` 仍显示同一天，月初/年初的 ISO 表示也还原至原北京日期。

此修复只处理界面展示与表单回填，保存仍发送原北京 `YYYY-MM-DD`；不调整数据库 `DATE`、连接池时区、会计期间或历史凭证/发票事实。真实组件回归经 API 形状验证列表、详情和发票编辑正文；GUI 使用严格只读合成响应单独验收，不以组件通过代替实际账务、税务或设备验证。

### 2026-10-15 报废弹窗横向滚动

新建报废单与滞销建议复用的 `CreateDisposalDialog` 在本组件内使用 `grid-cols-1`，将 Dialog 单列限定为 `minmax(0,1fr)`。固定宽度的建议表沿 `overflow-auto`、处置明细沿 `overflow-x-auto` 在各自区域内横滚，标题、说明和底部操作栏保持在弹窗可用宽度内。数量策略、来源商品与原仓约束及各模式既有草稿交互沿原实现；共享 Dialog 和其他用方保持原实现。800／1440 视口的实际布局、键盘与草稿回归单独保存 GUI 证据，组件行为测试不作为几何验收。

### 2026-10-15 退款来源原价与调拨读取

供应商退款来源的原成交单价沿服务端已核对的原固定点文本显示：新冻结八位、旧来源四位，保留原小数位与尾零，不先转浮点、不按现金两位或旧四位金额显示函数处理。价格列本身仍按现行 `DECIMAL(18,8)` 合同；非法或缺失文本显示未知。退款毛额、可退额度与当前已付、原分配、实际退款及回执身份继续走既有现金/固定点门，不由单价展示重新计算、舍入或改写历史。

调拨列表首次或任一后续批读取失败都持续呈现错误与原条件重试；刷新失败不展示旧行、旧总数或旧行写入口，已打开的取消/异常了结及保留的旧回调须同时核对当前成功列表中的原单据ID与动作允许状态（派发1、取消1/2、异常了结3）；原行缺失或失格时不重开写框、不发送旧操作，原因草稿保留，之后同ID重新读为合法状态才恢复。取齐触及现有5000上限时显示已读取/总匹配与缩小范围提示，完整结果才显示总数；200条起使用已有虚拟表能力，保留行操作/弹窗焦点。查询初值只随已应用筛选变化，GET状态变化不能重置尚未应用的输入；详情返回沿原工作区路径，不新增可见分页、不改后端调拨状态或库存。

### 2026-10-15 采购计划与采购申请读取边界

> 下文是当日验收记录。采购申请已退役，采购计划仍走有界读取。

采购计划与采购申请沿各自原有界取齐接口；首批或任一续批失败使用原条件重试，不把失败当成功空表，缓存错误也不显示旧表、旧行查看入口或旧成功数量。采购计划已有的首读错误和重试继续保留，生成弹窗的预测参数、名称草稿及稳定请求键沿原独立上下文；采购申请的新建权限与正文恢复合同保持原实现。

两页成功完整时显示总匹配数，达到既有5000读取上限且仍有匹配时，同时显示实际已读数、匹配总数与缩小范围提示；沿200批读取及共享虚拟表阈值，保留焦点与列表返回，不增加可见分页或仅隐藏页码。采购申请查询初值只随已应用字段变化，后台GET状态更新不能覆盖尚未应用的本地输入。列表改动不改变采购生成、请购审批/转换、数量、金额、仓库范围或幂等写入规则。

真实页面回归保留正确的采购计划首读/重试与生成草稿正例，并对失败/续批/缓存403、实际5000/5001取齐、末行可达、聚焦与筛选返回分别核验。受控传输与jsdom几何不能替代实库业务、真实浏览器几何、设备或规模性能验收；这些证据各自记录。

### 2026-10-16 读取资格、查询草稿与连续列表

对账单列表、处理来源与操作日志读取失败时隐藏旧结果、旧成功计数及由该结果生成的行操作，沿原条件重试。日志详情只保留所选ID，内容从当前成功列表的同ID行取得；列表错误或该ID消失时隐藏，恢复读取后展示当前内容，用户主动关闭后不自动重开。独立对账单详情按自身GET资格处理，自己的缓存读取失败隐藏旧单号、金额、明细和导出/移出入口；关闭、隐藏、换目标、终态、原行缺失或卸载后的旧回调不能移出旧账款。父列表错误不被推断为另一独立详情接口失权，也不据此宣称真实越权或泄露。

电脑盘点草稿移除商品、下发、取消都要核对同一张单仍为状态 0。状态改变、换单或关闭后，已打开的确认框及旧回调失效。处理来源的目标及解除必须来自当前已核的来源版本；未提交说明保留，正常版本推进后仅用户明确重开才按当前版本重核，旧闭包失格；已持久化的未知解除请求继续冻结原正文与键，不因重开换成新意图。

销售、采购、拣货批次、商品、库位、货架、退款、授信特批、报废、两类退货、运单、库存库龄、补货建议和库存总览的查询初值只随已应用字段变化。列表成功/失败、选择器晚到、父重渲染和隐藏返回不覆盖未应用草稿；原QueryDialog初始化合同、日期默认/重置、取消重开、URL或局部state归属分别保留，不统一迁移筛选存储。

用户、操作日志、待我审批、补录审批、成套配件、供应商退款，以及处理来源和分拣格普通待分配任务选择器取消可见分页，复用既有5000条有界收集与虚拟表。任一续批失败、重复身份或总数漂移拒绝部分结果；仅完整成功显示总匹配数，截断显示已读/匹配数并提示缩小范围。隐藏、关闭或卸载停止未完成续批，恢复从首批重读；账号、服务器、账套与原读取上下文检查沿各入口原合同。

读取批量按实际后端合同：成套配件、处理来源严格最多100条，使用原paged接口每批100；待我审批接受请求后按服务端100继续；其余本批连续入口每批200。用户管理显式all模式，审批流用户选择器的原summary及默认query key不变；首页审批摘要和既有paged API用方继续原合同。分拣格精确taskId仍单独核原任务与原仓，不扫描全部候选。内部传输分页不再表现为用户可见翻页，不扩大读取上限，也不把跨批读取称作数据库快照。

用户行菜单的重置密码/仓库范围/删除，以及采购的撤回确认/审批通过/驳回/结束剩余/取消，沿已有afterMenuClose等菜单清理后再开原弹窗。密码首输入由Radix正常聚焦，取消后回仍有效的原行按钮；虚拟列表保留持有弹窗的聚焦行。金额、数量、权限、仓库范围与幂等请求正文/键均沿原业务规则；本次不改财务或历史库存政策。自动发现的新增真实组件回归、现有相邻回归与浏览器/实库/设备证据分别记录，不互相替代。

### 2026-10-21 只读账号的业务写入口

本批明确入口按真实后端动作权限显示，统一使用 `usePermission().can(PERMISSIONS.*)`，不以岗位名称判断：采购/销售退货新建用 `RETURN_ORDER_CREATE`，行确认/取消分别用 `RETURN_ORDER_CONFIRM`、`RETURN_ORDER_CANCEL`，旧取消弹窗回调也核当前权限；库存导入用 `IMPORT_STOCK_EXECUTE`，出库用 `INVENTORY_ADJUST`；库存页盘点入口是“查看盘点”，只要求 `STOCKCHECK_VIEW`。商品编辑、申请改价及改价提交/取消用 `PRODUCT_UPDATE`，商品打印标签、删除分别沿 `PRODUCT_PRINT_LABEL`、`PRODUCT_DELETE`；分类新增一级/子级、编辑/停用、删除分别用 `CATEGORY_CREATE`、`CATEGORY_UPDATE`、`CATEGORY_DELETE`。

报销新建/提交/撤回/取消用 `FINANCE_EXPENSE_CREATE`，修改用 `FINANCE_EXPENSE_UPDATE`，审批和付款各沿本域独立动作权限。往来逐单登记及汇款核销用 `PAYMENT_EXECUTE`，手工应付创建用 `PAYMENT_CREATE`，结算确认与对账确认/解锁用 `PAYMENT_CONFIRM`；对账创建/移出明细仍用 `PAYMENT_EXECUTE`。查询、流水、明细与导出沿原读取行为。无收付款执行权时，现结标签显示“账款明细”“收款流水/付款流水”，月结的对应标签也显示流水；有执行权才显示“按单登记”“收款核销/付款核销”，tab身份和只读列表保持。打印模板新建/修改/删除及编辑器保存要求 `PRINT_TEMPLATE_MANAGE`；查看权限可读取原模板列表和已有编辑器资料，不能保存。承运商只读账号链接明确标为“查看月结账号”，绑定/管理入口沿 `CARRIER_UPDATE`，快捷新增仍独立要求 `CARRIER_CREATE`；打印机别名保存、状态切换、用途绑定和设备管理沿 `PRINT_PRINTER_MANAGE`，不借用全局设置权限。

隐藏按钮之外，提交函数、确认回调和共享 `ReceiptPanel`/`StatementPanel` 的 imperative handle 同时核当前动作权限；已打开表单、待确认付款、账号解绑或桌面设备异步读取期间撤权，不能继续发送新的写请求。保留原幂等键、未知结果查询和业务状态守卫。真实组件回归为 `pages/readonly-actions.test.tsx`、模板编辑器及相关资金/账号表单测试，覆盖只读不见写按钮、准确权限授予、原生表单/确认回调/句柄与撤权；此证据不代表真实浏览器、数据库、生产、打印走纸或设备验收。

### 2026-10-21 PDA 手输结果与未绑定工作台

分拣两步骤、出库、库存查询、拆分和放货来源/目标向共享 `PdaScanner` 返回明确业务结果。手输回车与确认按钮都等待异步校验，处理中保留只读原码，同步闸门阻止连续回车/广播重复进入；明确失败保留原内容并聚焦全选，成功收起。只有用户已经打开并提交的手输失败恢复焦点，默认模式、硬件失败、隐藏/卸载及身份失效后的忽略结果不自动弹键盘。其余旧 `void` 调用兼容原收起方式，强制硬件扫码入口仍不提供手输；广播/键盘共用原去重窗口与原有意复扫规则。

分拣与出库的未知写结果保留原请求键及原核对入口，手输保持只读且收起键盘；解除禁用、恢复网络或迟到的一般结果均不能开放重发，只有匹配原键的成功/明确失败结果才清理或恢复手输。分拣写入已确认后的任务状态读取失败单独提示“本次分拣已确认”，不伪装写失败；明确写拒绝则保留原分拣目标。拆分/放货的状态、任务锁、方向及来源/目标校验属于业务结果，HTTP 200 不代表接受条码；隐藏实例和账号/服务器代次守卫继续隔离迟到读取，不改原库存、数量、权限或幂等恢复合同。

五页扫码反馈沿 Header 下方一处 `PdaFlash`；出库错误码类型说明箱贴物流条码要求。库存查询与拆分/放货只统一 `INVENTORY_BARCODE_NOT_FOUND` 及两条库存读取接口的已知不存在/失效文案为“未找到可用的库存条码，请核对条码后重试”，范围、网络及其他真实业务中文原因继续保留。未绑定首页只展示一处解释和“去绑定设备”，不显示可用作业数量或缓存待办，待办查询与轮询受绑定门控制；已绑定设备的真实认证和网络错误继续按原流程提示。

行为回归为 `components/pda/PdaScanner.manual.test.tsx`、`PdaScanner.native.test.tsx` 和 `pages/pda/manual-scan.behavior.test.tsx`：保留真实页面、扫码组件、React Query、Axios 错误处理、反馈与关键原请求恢复，仅设备/网络边界使用合成输入；另复用现有硬件去重、隐藏实例与原键恢复专项。组件结果不代替手机尺寸实际页面、PDA 真机、实库发货或实际库存验收。

### 2026-10-21 仓库发货发现入口与财务页面

仓储菜单的 `/warehouse-shipping` 统一名为“仓库发货”，独立要求 `WAREHOUSE_TASK_SHIP`，不依赖销售/拣货查看权限。浏览器以新标签打开真实 `#/pda/ship`；同一实例的 ERP/PDA 跨端跳转门保持。Electron 仅提供已绑定 PDA 的操作说明，因现行桌面外链门不允许该内链新窗口。实际发货沿 PDA 认证、设备绑定、仓库及任务校验，不增加 ERP 写入口。

报税读状态、合法月份、删除缓存归属候选及第5条查询/导航撤回记录见 [财务权限与时间](finance-permission-time.md) 的2026-10-21段；本轮可复现修复与生产尚待复核项见 [QA修复记录](qa-remediation-2026-10-21.md)。

### 2026-10-21 QA 复验补充：拣货手输、分拣文案与模板直达

拣货任务页也向 `PdaScanner` 返回明确结果：格式错误、查无库存、任务不匹配和数量规则拒绝均保留员工已提交的原码并聚焦全选；只在业务成功后收起。未知拣货或完成拣货仍冻结原请求键，只按匹配原键的成功/明确失败回执清理或恢复手输，自动核对与手动核对沿同一语义。硬件扫码、原去重窗口及扫码日志仍沿既有链路。分拣商品查询没有匹配项时统一提示“未找到可分拣的商品或取货码，请核对条码后重试”。

`/settings/print-templates/new` 单独要求 `PRINT_TEMPLATE_MANAGE`，只有查看权限的账号直输该地址沿工作区真实路由进入403；既有模板数字ID详情及列表继续要求 `PRINT_TEMPLATE_VIEW`，编辑器保存仍独立核管理权限。`router/print-template-access.test.tsx` 渲染真实 HashRouter、KeepAliveOutlet、权限store与编辑器，覆盖只读拒绝和管理权限允许。

`manual-scan.behavior.test.tsx` 的原键恢复测试等待“确认上次结果”真实挂载且可点击；输入只读也会发生于原键持久化前，不能拿只读断言作为恢复入口已就绪的依据。可控 Web Locks 延迟回归复现该先后顺序，不因测试时序调整产品状态机。

`scripts/browser-smoke/qa-followup.cjs` 编译产品CSS与真实页面，在 Chromium 的390×844视口检查拣货/分拣手输的顶部反馈、原码、焦点、全选与连续回车防重，在1440×1000检查模板新建的只读拒绝和管理权限正例。仅 Axios 传输和本地合成账号/设备凭据为夹具，不访问共享库、生产或真实账号；输出检查结果及截图，`finally`关闭自有命名会话并核对会话列表。此证据属于本地浏览器交互，不等于PDA真机、实库库存/发货或打印出纸验收。

### 2026-10-21 QA 第三轮：手输快速重复与错误可读时间

原浏览器检查在同一个事件循环中派发两次 Enter，只覆盖未结束的处理中闸门。改为真实拣货页两次独立按键后，格式错误的立即拒绝会先结束 `await`，20ms 后的第二次回车再次发送扫错日志和反馈。共享 `PdaScanner` 现在对同一次打开的手输增加一秒同码静默窗口，覆盖回车和确认按钮；重复不再进入页面处理，也不额外提示重复、写日志或发声震动，原码和焦点全选保留。修正为不同条码可立即提交，满一秒后可主动重试；取消后重新主动打开手输视为新输入。硬件原去重及偏离库位的有意复扫仍由原 hook 处理，未知写结果仍先冻结原请求键，不能靠窗口结束重发。拣货格式错误统一使用“未找到可用的库存条码，请核对条码后重试”。

反馈时长没有新增修复：当前候选的 `usePdaFeedback.err` 已默认保留到下一条反馈或明确清除。390×844 Chromium 中，拣货、分拣和库存查询分别观察5220ms、5217ms、5218ms，原错误均保留，当前候选的“一秒消失”本地未复现。库存查询的下一条成功反馈替换原错误；hook 回归还验证错误会取消上一条成功提示的清除定时器、下一条反馈替换和卸载清理。真实设备的短时消失现象仍需对应运行版本与现场证据，不能将这些本地结果写成该现象的新修复。

## 2026-10-22 登录落地与供应商往来默认页

ERP 游客守卫和登录成功回调共用 `router/erpLoginDestination.ts`：登录前来源必须是已注册 ERP 路径，按登录响应及当前会话的实际权限核验；允许的来源保留查询条件。无来源或来源无权限、未知、外部、登录页、403、PDA 时，先尝试待办中心，再按现有路由注册顺序（仪表盘起）找首个有权页面；对外查询入口放在 ERP 业务页面之后，所以仅有 `payment.view` 时进入供应商往来 `/payments/payable`。仪表盘与其他页面一样必须通过权限判断，不再特殊放行。不按角色名猜权限，不变更角色授权。认证store更新可能先触发游客守卫，不能只修异步登录回调。PDA 按真实登录路由匹配（含合法尾斜杠 `/pda/login/`）走原设备票据流程；正常进入无权业务地址时 KeepAlive 的 403 保持。

没有任何可用业务页面时进入 `/no-access`，显示“当前账号没有可用页面，请联系管理员分配权限”，提供“退出登录”。该地址须先登录，但位于 AppLayout 外，不挂载仪表盘、全局业务工具或业务页，不触发仪表盘的 layout/low-stock 请求；退出沿原 `performSessionLogout` 清认证、工作区与查询缓存并回登录。`erpLoginDestination.test.ts` 的零权限/仅账款反例及 `login-landing.test.tsx` 的真实路由覆盖无来源、仪表盘/待办来源、异步设备同步、提示/退出，并保留管理员、财务专员、会计进待办中心，仓管、销售、采购、作业员及只读角色进仪表盘的认可权限夹具验证。

`KeepAliveOutlet` 的固定仪表盘标签也执行原路由权限门，并在渲染阶段阻止无权组件挂载；已登录账号主动输入无权仪表盘地址或点击固定首页时进入403，不先触发仪表盘请求。403页仅在有仪表盘权限时保留“回到仪表盘”，否则提供“返回可用页面”，共用上述解析器返回有权默认页或无可用页面提示，避免返回按钮循环进入无权仪表盘。

核对29b1cf09：`workspaceStore.persist` 只存标签、不恢复activeKey，正常登录和统一退出均closeAll；未发现“恢复旧激活页”作为直接原因。回归仍覆盖管理员标签持久化恢复后换业务员，并断言新登录清空旧标签。PR98更改岗位授权后，原来不核来源权限的回跳会被KeepAlive正确拒绝；源代码中的无来源默认原为仪表盘，不能误称PR98新增了财务专用跳转。

供应商往来默认子视图改称“账款概览”，其中月结欠款与现结账款分区显示、分别汇总。月结区域按原账款结算方式快照读取全部日期的未结清应付，包含未生成对账单的采购；独立显示月结未结清金额，不与现结合成一个数字。现结筛选/查询/导出/登记保持原范围，月结只读区域不提供逐笔付款，原“月结对账”流程及权限保持。页面读取失败隐藏该区域旧金额并可独立重试，不能将未知金额当零；隐藏页停止读取。列表沿既有有界取齐和5000行限制，截断时明确提示，金额使用服务端同范围汇总。

自动回归 `router/login-landing.test.tsx`、`pages/payments/supplier-monthly.test.tsx` 使用实际路由、表单/登录hook、store、合并页及受控HTTP；预设角色权限取认可夹具的after集合，不复制或改写权限表。`npm run smoke:login-supplier-browser` 使用实际AppRouter/AppLayout/页面及CSS，在合成HTTP边界检查预设岗位和低权限账号登录、同机换人、无权限提示/退出、默认月结欠款、现结反例及窄屏/失败状态，低权限账号不应发起任何仪表盘请求或出现权限错误提示，结束核实专属浏览器会话退出。组件及浏览器夹具证据不代表正式账号或生产数据库验收。


登录后的打印机绑定读取（PR #99）：`lib/pdaRuntime.ts` 自动同步与 `hooks/usePrinterBindings.ts` 查询都要求当前已登录且持有 `print.printer.view`（管理员沿原豁免）；无权账号不请求 `/printer-bindings`。hook 的手动 refetch 也在请求边界复核，避免撤权后绕过 enabled。有权账号仍加载绑定，已缓存的 PDA 标签打印机仍可复用；辅助读取偶发403保留查询错误，但不触发全局红框。后端查看/管理权限不放宽。`hooks/usePrinterBindings.test.tsx` 使用真实 API 错误拦截器验证请求数与403提示；浏览器专项在实际登录流程中逐角色验证有权请求、无权零请求。

### 官网按确认原稿还原（2026-10-23）

官网以用户提供的 `n1-apple-pc.html` 为标题、区块顺序、首屏错位排版和动效依据，使用独立 `official-site` 作用域的 `landing-reference.css`。用户随后要求新旧融合：新稿首屏、标题与分段布局保留；首屏复用旧版 ProductDemo，在流程概览后接入 BusinessStory，模块卡片复用 capabilityGroups 的详细内容和入口，不叠放两套重复演示。融合样式限于 official-site 下的 fusion-demo / fusion-story；两条官网入口使用同一组组件。保留公开版本和下载接口、现有版本更新摘要，原稿的旧号和固定大小不写死。内部滚动锚点应阻止默认 hash 导航，避免与 HashRouter 冲突。滚动动画只做渐进增强，正文默认可见；减少动态效果、缺失观察/动画 API、卸载时应安全退回静态内容并清理资源。动效回归见 `frontend/src/pages/landing/motion.test.ts`。

官网品牌 Logo 继续复用 `SystemBrand` 的既有蓝底双曲线 F 资源；不随静态参考稿替换成「序」字。公司 Logo 的原配置与业务内场品牌规则保持原样。

首屏精修延续既有 Logo、主标题文字与错位排版；缩短副文案、收紧首屏间距，产品演示使用单层中性窗口。探索产品入口继续通过现有滚动函数跳转，不写入路由 hash。演示保留五场景数据、真实入口和键盘切换；场景过渡只重建内部视觉容器，tabpanel 本身保持稳定，减少动态效果偏好下取消 CSS 动画。官网候选组件的文案与引用路径同步维护。

官网下方区块沿首屏精修后的中性窗口统一，独立样式位于 `landing-sections.css`，只作用于 `official-site` 的下方区块、收尾与页脚，不改 Logo、首屏主标题或产品演示。业务概览使用能力说明，流程用有序列表，模块用标题、说明、入口对齐的行式结构；三端插画使用固定示例，保持与真实业务界面及实际设备验收的区分。版本、下载失败状态、模块真实路由、FAQ 和供货阶段切换继续沿用原实现。滚动入场按流程、模块和日志等内容组触发，不给每一行重复排队；正文默认可见与减少动态效果回退保持原规则。

### 电脑端融合精修（2026-10-23）

视觉以用户确认的官网精修版为准，结合最初应用合集的紧凑信息布局。`desktop-page-samples.css` 统一 ERP 的中性表面、22px/600 页标题、14px/600 区块标题、细边框、轻阴影和按钮层级；共用 PageHeader、SectionCard、Button、Dialog 与 AppDialog 只增加稳定样式标记，原 props、事件、权限和状态保持。顶栏为导航、工具与标签提供局部标记，1180px 以下导航单独成行；工作区标签样式只作用于工作区栏，保留业务子视图自己的标签样式。

Radix 门户通过 `body:has(.desktop-shell-sample)` 条件限定 ERP 归属，只向弹窗和 popper 包装层提供局部 token；不在 body 上设置主题。PDA、官网和对外页面不匹配该条件。普通控件和面板默认色仍置于 components 层，让校验、禁用、危险动作与业务强调 utility 保持优先。圆角不改变弹窗滚动、定位、resize、焦点返回或内部浮层的包含块，不通过 overflow:hidden 截断它们；表格不固定行高，不改列宽和虚拟化；操作列的呈现按后续用户确认的普通列规则。


### 业务页面精修与行悬停同色（2026-10-23）

电脑端的 `ActionBar`、`OrderDetailSections`、销售详情标签、`SummaryStrip`、`FilterCard` 和 `RecordIdentity` 增加稳定样式标记，由 `desktop-workspace` 限定视觉。详情页用轻量下划线标签；采购新建/编辑沿用原录入表格、单位换算和异常提示，基础信息、金额及底部汇总统一间距。商品、客户、通用资料页沿用原搜索、导入、权限、草稿和保存行为；折叠筛选不套用普通横向工具条的外侧内边距。PDA 不匹配这些规则。

`DataTable` 原先给普通行30% muted悬停色，却给操作列完整muted背景，且末尾操作列单独sticky、左边框。最初只统一背景仍有固定/竖线差异；按用户后续要求，共用表格和库存自定义表格均移除操作列特殊定位、背景和边框，表头/表体与相邻列共用样式。电脑端保留一份行背景变量：常态card、悬停30% muted与card混色、选中7% primary与card混色；全部单元格透明继承该行，随表格一起滚动，无重叠透字问题。选中取原isSelected/条码侧栏条件，增加data-selected不改事件。减少动态效果模式关闭行过渡。浏览器检查普通/操作单元格悬停及1024宽度横滚，组件回归覆盖8/10/15列的操作/普通单元格样式一致；合成资料仅证明前端呈现。


### 库存与仓储电脑端精修（2026-10-23）

库存总览保留原单位分组、完整性判断、预占与可用口径，四项统计合为一个轻量摘要面板；1100px以下呈两列。原13列宽表、虚拟行和内部横滚不变，最后一列「查看条码」按用户后续反馈取消吸附、额外左边框与底色，随其他列一起滚动；当前条码侧栏对应的行以原选中条件增加 `data-selected` 标记，不改变选择或读取逻辑。库存总览/流水保持原URL和查询作用域，只增加可读选中状态。

收货新建/编辑/详情只增加桌面样式标记，统一状态摘要、表头、字段与底部汇总。新建表单1200px以上四列，窄窗口沿原两列/单列；采购来源、运费仅记录语义、已上架金额与未结算提示均保留。条码Sheet通过 `fc-sheet` 与 `fc-sheet-overlay` 接收当前ERP外壳的颜色，过渡200ms并提供减少动态效果回退；PDA没有ERP外壳时规则不匹配。库存条码侧栏保留全部五项商品身份、数量、批次、来源及流转记录，头部用三列缩短高度。

批次详情沿原页签和动作资格，仅收敛进度说明的底色与边框，取消嵌套面板装饰；商品表的五项身份字段、应拣和已拣保持。详情弹窗采用固定头尾与内部滚动，底部业务动作在窄窗口保持可见；不改状态推进、补打、PDA扫码或后端接口。

### 电脑端组件与键盘交互精修

沿用户确认的灰白材质、深蓝强调与紧凑密度，选择字段、仓库下拉、日期工具与菜单增加稳定的 `fc-*` 标记。查找字段右侧显示装饰性搜索图标，输入、下拉、打开/选中与焦点状态一致；菜单轻阴影和短过渡，日期工具保留原手输、日历、清除/今天、范围及回焦规则。只在ERP外壳下匹配样式，普通控件默认态处于components层，错误、禁用、危险动作的语义utility继续优先；不为弹窗父容器引入transform，不改变浮层定位与焦点域。减少动态效果时关闭新增动画及过渡。

完整和紧凑查找器均在子搜索框autoFocus前记录触发控件，取消与确认后回到原字段；沿已有hook检查当前section、目标可连接/未禁用/未隐藏的条件，不给隐藏页抢焦点。`FinderModal.focus.test.tsx`使用真实AppDialog与Radix FocusScope，隔离数据读取，覆盖完整资料/商品选择器取消及确认后的焦点。它不代替浏览器几何与真实业务验收。

当日对调拨、两类退货及已退役的采购申请只增加布局标记：字段按窗口宽度重排、备注占完整行、详情事实和底部汇总统一间距；去除空明细的嵌套虚线框，保留空态说明与所有原操作。宽表沿自身区域横滚，保留原字段、单位、金额、来源锚定、权限、提交与未知结果恢复。系统设置的键和值、本轮官网Logo/H1、PDA不变。

### 电脑端控件密度与日期浮层细节（2026-10-24）

查询中显式 `h-9` 的选择字段、下拉与文本/日期输入统一为36px；`h-8` 为32px。可编辑表格的单行字段采用32px基线，选择结果仍按内容自动增高，不截断长名称。普通表格行距不覆盖带 `colspan` 的空态或汇总，保留调用方原有留白与分组结构。文本、日期、选择及下拉字段共享清晰的键盘焦点光晕，`aria-invalid` 使用危险色，禁用与原业务校验边框保留；减少动态效果时关闭过渡。样式均限定在ERP工作区及其门户内。

日历通过稳定的 `fc-calendar-*` 节点匹配ERP样式，不再假设DayPicker被自定义 `classNames` 替换掉的默认类名仍存在。电脑端采用32px圆形日期、紧凑行距，在空间足够时直接呈现六周；矮窗口继续保留原内部滚动与固定底部工具。Calendar新增标记不改变PDA默认尺寸与样式。

`DatePicker` 可透传 `aria-label`。电脑端13类业务查询窗及共用资金查询、日期查询条按可见业务标签提供固定名称，避免外层隐式label在日历展开时把portal中的整个月份纳入输入名称。日期值、范围约束、清除/今天、Escape逐层关闭和回焦逻辑不变。专项回归覆盖展开/关闭前后固定名称、值及不触发提交；GUI证据与当前验证范围见 `docs/desktop-ui-review-2026-10-24.md`。

仪表盘12类列表卡片按内容自适应高度（168px下限、340px上限），超出部分由原 `scrollBody` 滚动，取代此前「待处理与关注」固定260px的阶段方案。图表维持380px有界高度，指标与个人工具沿原尺寸；不写入或重置个人组件顺序、宽度、显隐等已保存配置。编辑模式为工具栏单独留出36px，缩放/隐藏按钮不再覆盖标题、状态或指标；内容区尺寸和原拖拽、保存、取消协议保留。

### 电脑端图标与按需反馈（2026-10-24）

图标统一沿现有Lucide家族，ERP及其门户采用1.75线宽；搜索/前往图标替换手绘SVG，收货地址使用位置图标。普通指标与列表标题减少彩色底座，危险、警告及显式accent卡片仍保留原语义色。状态标签只调整形状、字号与间距，文案及tone仍取原统一常量；创建时间、经办人与备注使用可读的辅助文字色，保留列宽把手、列顺序和操作列同行滚动。

有界工具区使用 `IconButton`，底层为Radix Tooltip（兼容现有Radix单例栈的1.2.8版本）。按钮须提供明确名称，默认type=button，透传ref/事件/禁用条件；鼠标延迟提示、键盘焦点提示、Escape关闭、页面隐藏清理及通知角标均经回归。通知入口与仪表盘编辑工具接入；大数据行操作继续使用原惰性菜单，不给每行额外挂载Tooltip。官方依据：[Lucide React](https://lucide.dev/guide/react/)、[Radix Tooltip](https://www.radix-ui.com/primitives/docs/components/tooltip)。

字符计数在ERP中按聚焦或原有80%长度阈值显示，保持计数预留空间，避免地址自动增高时因焦点切换重新换行；最大长度、Unicode/UTF-16口径、校验、值与PDA原显示不变。共用空态以28px图标和紧凑文字呈现，不修改空态判断或错误重试。

嵌套查询窗中的资料与商品选择器在Radix `onOpenAutoFocus`阶段显式把焦点交给搜索输入，避免React提前autoFocus与父FocusScope争夺后落到关闭按钮；原触发字段仍由 `useDialogFocusReturn` 提前捕获。商品读取暂停/禁用时不强制聚焦搜索；取消、确认、隐藏页及读取来源守卫保留。回归同时覆盖非嵌套和嵌套场景；真实API筛选与业务提交不由合成GUI证明。

### 电脑端共用图表组件（2026-10-24）

仪表盘、资金看板、经营指标与业务统计沿用现有Recharts，参考[shadcn/ui图表组合方式](https://ui.shadcn.com/charts/tooltip)，统一使用 `ChartPresentation` 的提示内容、图例及图外数值图例；没有引入第二套绘图库。金额与单数仍由调用方原formatter提供，完整名称、零值、负值、单位及显式隐藏规则保留。配色、坐标与网格集中在 `dashboard/chartTheme.ts`；状态文字继续使用业务语义色。横向柱形圆角朝向数值端，时间轴两端预留标签空间，折线数据点沿序列色，提示值使用等宽数字。新增样式限定在ERP工作区，PDA不变。

所有15处图表通过 `ChartContainer` 读取现有 `SectionVisibilityContext`，隐藏工作区或报表子页卸载图形，重新激活再挂载，避免零宽度测量。筛选、查询缓存、保存布局与业务状态仍在原父组件。Recharts原有[键盘可访问导航](https://github.com/recharts/recharts/wiki/Recharts-and-accessibility)保留；不通过取消键盘焦点来隐藏轮廓。

采购/销售业务统计的月度金额条替换为 `MonthlyAmountChart`，每个月的金额与单数直接呈现，完整月份不截断，多月在图内滚动。金额采用 `money()` 保留分和千分位，取代原手写整数金额；数据、月份顺序与筛选口径不变。资金看板环图的账户名称与余额在SVG外完整换行，图例不挤压圆环；仍用原 `limitTopSeries` 的前8项加其他聚合项，合计和占比口径不变。

### 低频电脑端页面与弹窗（2026-10-24）

历史实现曾以 [ContextNotice](https://github.com/chengjianghao439/flowcube2026/blob/8929c579ee65c089e415e82e412673dfcd667e24/frontend/src/components/shared/ContextNotice.tsx)统一业务说明的图标、边框和密度。现行页面各自保留说明和既有权限判断。打印机与条码分类沿Lucide图标；分类/绑定选择按钮提供 `aria-pressed`，设备别名和搜索字段提供明确名称。桌面PDA设备管理仅调整显示与字段名称，PDA作业路由、设备绑定、密钥、会话和仓库权限契约不变。

`ReportPanel` 支持ReactNode标题和自定义action，会计合并分区复用标题/合计结构；报税分区采用同一白色材质、细分隔与金额对齐。原取数、金额、平衡标志及调整提交逻辑不动。操作日志详情采用dl/dt/dd展示完整原值，保留原文本格式与全部字段；标题固定、正文内部滚动，关闭仍按原焦点协议回到触发控件。

较长的审批、发票和固定资产弹窗使用 `fc-form-dialog`：原Dialog/focus/draft逻辑保持，header和footer固定，`fc-form-dialog-body`独立滚动。disabled fieldset保留在普通滚动div内部，避免fieldset的匿名内容盒造成溢出；不把保存、取消或关键控件移出原禁用/校验条件。审批级次改为平铺分区，顺序与选择类型沿用原值；减少动态效果时停用科目行动作的透明度过渡。

科目树展开按钮支持Tab与Enter、提供科目名称和展开状态；叶节点使用装饰占位，不显示无效按钮。行内动作在悬停及焦点进入时可见，新增/编辑/删除/启停仍受原canManage及预置科目条件限制。回归覆盖无管理权限也能浏览下级且不发生任何修改调用，实际几何与焦点另由浏览器验收。

### 电脑端列表顶部与状态层级（2026-10-24）

条码打印查询将类别、查询与恢复入口集中于列表工具栏；当前类别说明、来源范围及已应用筛选在表格上方完整呈现。类别使用原button与aria-pressed，不伪装成未实现方向键协议的tab；恢复仍沿原recovery/status处理、查询条件与幂等补打契约。打印上下文的四项统计平铺显示，计数、来源导航与权限条件保持。出纸核对提示一直可见，不折叠或弱化失败、超时和原意图处理要求。

当日验收记录了业务说明的轻量边框变化。现行会计期间、打印机与设备管理各页以实际组件为准。设备列表的搜索、原完整说明与表格共用一个工作面，设备绑定/密钥/仓库范围及PDA作业路由不动。工具栏、筛选、列表底部和内嵌表格的样式均限定在ERP工作区；空态行不响应整块悬停底色，普通数据行仍沿原同行背景规则。

DataTable可接收emptyState节点，默认emptyText及所有列宽、选择、虚拟化、滚动行为保持。条码页区分读取失败、离线暂停、恢复待输入、有效查询无结果及真实空列表；未核对时不显示“共0条”，重读成功后才显示返回总数。打印模板空态按现有管理权限提示原新建或联系管理员入口。条码查询打开时聚焦关键字，关闭时仅在本工作区仍活动时回到查询按钮，避免应用恢复条件后原空态入口消失而丢失焦点；后台读取不重置未应用草稿。

### 运营小图表、比例条与申请详情（2026-10-24）

仓库运营小时趋势及电脑端PDA异常分析的每日趋势复用CompactColumnChart，仍使用现有Recharts、ChartContainer、主题和提示内容，不增加绘图库。X轴直接使用接口返回时段/日期，不再单独写死06/14/22刻度；零次不设置最小柱高。完整时段与次数另提供屏幕阅读器表格，鼠标和键盘提示保留“次”单位；隐藏工作区的图形沿SectionVisibilityContext卸载。原数据数组、查询/轮询和统计口径不变。

流程瓶颈、异常分布、批次效率和ABC按期盘点率共用原生ReportMeter，直接传原值和原max，精确次数、效率、百分比仍在原位置显示。零值不再补造最小色块；可读名称和aria-valuetext说明数值单位，指标不伪装成可编辑进度。ABC原动态bg-${tone}改为显式主题颜色，80/50阈值和全部业务值保留；周期、上限、仓库、统计口径提供明确名称。视图切换保留原button和选中语义，草稿、切仓确认、权限及保存条件不动。

改价与超额放行的OrderActivityDialog统一固定标题、内部滚动和正文顶部页签；完整事实用平铺dl呈现，含换行或超过120字符的文字独占一行，并限制阅读行长。原字段和值、受控/非受控打开、卸载通知、回焦、深链与KeepAlive行为保持。两类创建窗沿fc-form-dialog固定头尾，字段、商品选择、审批/价格处理和提交条件不动。新增样式仅作用ERP及其门户，PDA作业端不变。

### 电脑端基础资料表单与容器详情（2026-10-24）

BaseCrudPage沿fc-form-dialog统一固定头尾，form承载唯一正文滚动；原disabled fieldset保留，草稿确认、保存锁定、隐藏页结果核对、权限与回焦协议不变。保存中/已保存提示独立于滚动正文，保持原status语义。新建动作使用原中文标签；空态沿原错误/加载分支，保留各页自定义说明，并按查询入口、创建权限提供当前列表提示。ERP查询工具栏按钮与输入统一36px基线。

仓库新增名称占满首行，编辑态保留编码与名称两列及原只读编码；部门表单使用相同头尾与正文结构，部门/用户/塑料盒搜索提供明确名称。分拣格批量创建仅统一表单结构，不改范围、默认值、分配或提交。塑料盒详情固定标题，来源贡献与流水共用一个纵向滚动正文，表格仍可横向滚动，避免内外两层纵向滚动。累计来源与当前余量的原说明、还原整件权限及未知结果恢复保持。以上样式限ERP，PDA作业路由不变。

### 电脑端小弹窗与分类浮层（2026-10-24）

AppDialog新增显式sizeToContent，仅在resizable=false时生效：按正文自然高度居中，最多占当前视口90%，头尾固定、共用正文独立滚动；默认窗口、拖拽及尺寸记忆仍沿原协议。确认框、取消销售与共用QueryDialog显式启用。标题允许完整换行，关闭按钮不收缩；确认说明使用Radix Description关联给弹窗，换行与原文保留。Electron原生messageBox分支及确认/取消/处理中规则不动。

货架、库位、分拣格、商品、日志、超额放行查询打开时聚焦关键字，并沿captureFocusOnOpen记住原入口；日期优先的窗口不自动打开日历。查询草稿、重置默认值、应用和取消规则保持。改价驳回、授信审批/驳回沿fc-form-dialog统一头尾与正文，字段标签、字数反馈完整可见；不改必填、金额、权限、节点或提交逻辑。

分类浮层沿已有按钮/手风琴规则，父节点显式aria-expanded，叶节点和全部分类显式aria-pressed与Lucide勾选；不改变叶节点选择条件或原分类ID。ERP样式取消逐行嵌套卡片，以缩进和中性细树线表示层级；长列表按Radix可用高度约束并在选项区滚动，保留8px碰撞边距。键盘焦点、完整名称和原路径说明保留。

### 同类查询的统一外壳（2026-10-24）

22个业务查询实现与共用PaymentQueryDialog统一复用QueryDialog：固定标题和底部操作、正文按内容收紧并受视口约束，重置类动作在左，取消/查询在右。各页自己保留字段、草稿初始化、resetValues/clearValue、提交时机和筛选口径；财务仍显示“清空”，条码查询的显式回焦回调保持。QueryDialog不接管业务状态，也不把查询变成业务表单提交。

首次打开优先聚焦可用文本条件，没有文本条件时聚焦可用选择入口；跳过日期容器、只读、禁用及显式隐藏控件，避免自动展开日历。嵌套选择器与取消后的回焦仍沿AppDialog/useDialogFocusReturn。普通业务查询、现结、月结、对账和收付款查询的窗口标题分别沿原业务名称表达，不混用账款范围。

QueryFormLayout单列下限调整为220px：520px弹窗扣边框及内边距后约478px，旧230px双列加20px间距需480px，会意外退为单列。起始日期用fc-query-date-start从新行开始，避免状态等奇数字段把日期起止拆到不同行；窄窗口仍自然单列。财务日期区间的外层DatePicker在flex行内平分剩余宽度，与金额区间对齐；不是只给内部input加flex。ERP标签、正文间距沿共用样式，PDA不变。财务条件补齐可读名称，单日/区间、最小/最大金额、状态选项、权限与回调值保持。

### 成熟基础组件复用（2026-10-24）

电脑端新增基于Radix的`ui/switch.tsx`、`ui/toggle-group.tsx`，沿已有设计token提供紧凑开关、浅灰分段底板和克制选中态；焦点、禁用、减少动态效果使用统一规则。它们只封装基础交互，不接管业务值、请求或保存。依赖固定为`@radix-ui/react-switch@1.4.1`、`@radix-ui/react-toggle-group@1.2.1`，保留既有Radix焦点/浮层单例约束。

打印模板属性面板5处手写开关复用Switch，并以id/htmlFor关联可点击标签；barcodeHRI/showIndex/tableRowWrap仍为缺省开启，showLabel/border仍按原布尔含义。序号与换行保留原函数式toggle入口与逐次撤销快照。文本对齐使用单选ToggleGroup，不能清空已有对齐；名称附加字段使用多选组，保留数组顺序及不在当前按钮中的旧字段。渲染、字段几何、预览取数与打印协议不变。编辑器窗口快捷键先尊重defaultPrevented；方向键、删除键在属性控件内不再移动或删除画布元素，在画布元素上仍可执行原微调。

销售、采购、收货共用OrderStatusFilter复用同一ToggleGroup。方向键/Home/End只移动焦点，Enter/空格确认后沿原回调查询；当前项再次点击仍调用原回调。“全部订单”的空字符串仅在控件内部编码，传给业务的值不变，取消选中不会产生无效状态。单选以Radix的radio/aria-checked语义表达，选中皮肤读取data-state，不伪装成内容页签。现有日期、页码重置和URL筛选协议保留。仅电脑端入口使用新组件，PDA不引用它们。

### 全局搜索、内容页签与表单字段复用（2026-10-24）

GlobalSearch使用cmdk命令菜单及既有Radix Popover：shouldFilter=false，服务端认定的条码/供应商型号等命中不再被标题二次过滤；原300ms防抖、AbortController、请求序号、自动取齐和服务端排序保留。分组顺序沿TYPE_ORDER，初始活动项与可见首项一致，方向键选项、Enter打开当前项，中文输入法组词确认不跳转。选项身份同时包含类型、ID和路径，避免跨模块同ID冲突。输入保留浏览器自动填充关闭；aria-expanded表达实际展开状态，列表及输入名称中文，活动项ID与aria-activedescendant对应。清空、错误与无结果分别呈现；计数和按键提示在列表下方，选项区按可用视口内部滚动。

搜索浮层保留输入焦点，外部点击/Tab离开收起但保留关键词；Escape只在搜索自身响应并取消未完成请求，不清除其他表单的状态或抢焦点。Cmd/Ctrl+K聚焦搜索；关闭cmdk的Ctrl+K类vim绑定，避免与原全局快捷键冲突。Popover仅作为定位/外部关闭层，不另设虚假的触发器标签关系。UI读取和导航不改变原搜索权限、路径或API合同。

ContentTabs基于Radix Tabs统一纯内容切换，当前供OrderDetailSections与分档/盘点规则页使用；不替换工作区路由标签或订单状态筛选。图标沿Lucide，ARIA关联由Radix生成，方向键/Home/End及禁用项沿库交互。面板forceMount结合原KeepAliveSection：首次访问才挂载，切走仍保留DOM/草稿/滚动，原SectionVisibilityContext继续控制隐藏读取。兼容原button.click调用，mousedown/focus/click同一轮只通知一次选择变化。原单据类型条件、首次页签、任务交接参数和按单据ID重置不变。

FormField只统一既有Radix Label、说明、控件ID及间距，不引入第二套表单状态或校验引擎。客户8处、供应商8处、承运商快捷新增3处以及结算字段2处共21处外壳复用；输入/选择/按钮的值、长度、Unicode口径、required、type、min/max/step、pattern、disabled和原回调保留。结算说明通过aria-describedby关联原字段，现结/月结天数换算、客户授信和创建/编辑状态规则不变。客户弹窗的正文使用独立div滚动并包住原禁用fieldset，避免浏览器fieldset内部内容绘制到固定footer下方；表单仍用原原生提交事件，按钮禁用和草稿关闭保护保留。客户/供应商与结算网格小窗口自然单列，PDA不引用本批组件。
### 电脑端页面版式样板收敛（2026-10-24）

当时的系统设置、快递账号绑定与采购申请表单以原应用模板和销售列表的页面边距、页头与操作层级为基准。设置使用连续分组面板，组标题、字段名称与字段值固定列对齐，编辑与查看保持同一阅读顺序；未知设置仍按原分组函数展示。快递账号页由 ERP 外壳提供唯一页面边距，左右区域复用 `desktop-split-workbench` 连续工作面；900px 以下上下排列，列表内部限制滚动高度。采购申请明细的表头与行铺满区块，去掉重复内边距，空行保持紧凑；基本信息标签使用次级字重。

此批仅调整上述页面的结构类名、样式与适应上下布局的说明文案，不替换业务表单、API、配置键、Logo 上传、权限、创建恢复、审批转单、筛选返回或未保存保护；不增加依赖，不涉及 PDA。三类版式先作为样板保留，不据此声称全部页面已经完成迁移。实施计划和本地 GUI/组件验证边界见 `docs/superpowers/plans/2026-10-24-desktop-page-layout.md` 与 `docs/desktop-ui-review-2026-10-24.md`。

### 全系统电脑端唯一小字说明（2026-10-24，当前规则）

以用户最新要求为准：每个常规 ERP 业务页头的小字只显示一处；有当前提示时显示完整提示，没有提示时才显示简短具体的用途说明。`PageHeader`、`ActionBar` 和 `BaseCrudPage` 的 `description` 保持显式提供；不新增第二排普通介绍或在正文重复同一页面提示。BaseCrudPage 的既有 notice 优先于 description；设置编辑、仪表盘编辑和用户管理员条件保留原判断，不满足时使用用途说明。登录、无权限、无可用页面、官网有各自呈现职责；PDA 作业页不迁移。

唯一的小字位置使用 `desktop-page-description`：字号 12px、行高 20px、标题后间距 4px；长提示自然换行，完整呈现，不做截断、省略或强制单行溢出。“一处”指一个说明区域，不强制长提示压成一条视觉行。标题旁编辑、未保存和单据状态仍通过 status 或 ActionBar 原 subtitle 参数呈现；按钮动作、吸顶、页面与合并组标题/导航不变。

上一轮从页头移到正文的 42 处提示现已直接作为小字内容，撤除这 42 处正文重复位置；3 个基础资料 notice 也由共用组件显示在同一位置。会计期间及电脑端设备管理原有整页提示也统一到页头，完整文字保留；设备登记/绑定、密钥、范围与 PDA 作业端代码不变。表单字段帮助、当前请求错误、操作确认和列表内的具体设备状态说明仍属于各自业务上下文，不因统一页头删除。原 42 处提示原文见 [提示清单](desktop-body-notices-2026-10-24.md)。

当前 99 个生产页头调用均有唯一的小字输入，正文无上一轮的 desktop-page-business-notice 重复节点。组件、源码及代表 GUI 验收结果见 `docs/desktop-ui-review-2026-10-24.md` 最新章节。此前“提示另放正文并同时显示用途”的方案被本规则取代；不修改业务函数、请求、权限、配置键或 PDA，不代表生产和真机验证。


#### 唯一说明的后续排查（2026-10-24）

页面级的打印环境、出纸边界、类别/恢复说明也纳入标题下唯一小字：条码查询将当前类别或恢复规则与出纸提醒合并，原收货来源筛选单独保留为筛选事实；货架与打印机页按原运行环境优先显示提示，环境可用时显示原说明。模板编辑器的通用画布指导与页头合并，预览态/标签毫米坐标/ZPL 分支沿原状态表达；不重复在画布上方写同一介绍。报表入口只保留页头用途说明，区块标题与图表、筛选不变。

字段级帮助、原错误和重试控件、当前数据来源/预览状态、纸张尺寸以及具体设备操作区的凭据与重新注册规则继续紧邻所属内容，不为了减少小字删除业务信息。正常 ERP 页面使用共用页头；登录、无权限、无可用页面及官网仍有各自职责。实际浏览器代表核对、源码覆盖、测试与未验证的桌面原生打印分支见最新界面审阅记录。


#### 单据页的来源与取数说明（2026-10-24）

采购/销售退货新建页的整页原单指引放到唯一页头说明：未绑定时显示旧系统手工与本系统载入指引，绑定后显示原单号及原只读/剩余额度/净冲减规则；成套、普通净额和旧模式沿原条件分别表达。来源处理模式的商品、原仓、基本单位与可关联数量同样放页头，原来源载入、选行、错误和结果核对控件保持。普通销售新建没有处理来源时继续显示用途说明。

采购计划详情把预测窗口、覆盖周期、默认提前期、行数和取数时间/转换重核提示合并到唯一小字；原数值、时间格式化、刷新和转换行为不变。具体转换按钮旁的包装、供应商及过期行处理规则，成套退货组件来源和金额依据，仍紧邻所属业务区域，不当作普通页面介绍删除。


#### 弹窗的唯一说明（2026-10-24）

电脑端普通表单、查询、选择器和详情弹窗同样只保留一处整窗说明。已有业务提示优先；编辑对象可直接作为说明，没有提示或对象时写清当前填写、筛选或核对的内容。原整窗提示移入标题下后不在正文或底部重写用途；字段帮助、动态错误、来源数值、操作结果和局部业务依据仍靠近所属控件。权限管理的重新登录/内置角色限制、历史处置单的原状态提示均使用原文及原条件，不能用通用用途覆盖。

DialogHeader 的可选 description 与 AppDialog 的显式 descriptionInHeader 复用 Radix Description 关联；说明容器允许原多段富文本，避免 p 内嵌 p。共用组件未启用时保留原输出，电脑端调用显式接入；字体 12px、行高 20px、标题下 4px、允许长文换行的皮肤只在 desktop-shell-sample 生效。ConfirmDialog 保留单一确认正文，不额外复述用途；抽屉的原仓库/条码说明、日历浮层和单纯菜单不强加第二个介绍。PDA 路由、原生确认桥接、业务参数、请求与配置均不借此次呈现调整改动。


#### 低频入口与特殊状态的说明优先级（2026-10-24）

统一规则覆盖仪表盘风险明细、桌面更新提醒、历史退款、旧单签认、滞销建议及来源无效状态。不要只检查新建/编辑正常态：选择器的读取暂停/权限失效/结果超限、只读设置、未保存更改、运单各平台状态均优先显示原提示。多个原提示同时成立时合并到同一个说明容器，不用优先级把另一个仍有效的重要提示丢掉；没有原提示才写用途或操作说明。

供应商退款详情不再额外挂第二个 DialogDescription；原历史尾差、读取暂停与退款/实物边界在同一处表达。核销明细原金额口径指引、原身份不匹配和读取状态合并到同一说明，数据身份及按钮闸门保持原值。运单详情直接显示原 nextStep 或原读取状态，保留打印入口旁的具体定位边界。系统设置只读/未保存提示不在页头、Logo 区与底部重复。滞销建议复用现有 fc-form-dialog / fc-form-dialog-body，使长说明保留标题、正文滚动和固定底部操作。

加载失败中的真实错误与重试入口、原请求结果核对/重试面板、字段校验、具体原单或资金流水事实仍靠近其动作/字段，不把它们当用途介绍删除。桌面更新通知仅调整原版本说明的呈现，不改变订阅、忽略、下载或版本策略。PDA、权限、配置保存、库存和金额判定均不改。

#### 低频列表、交接与执行状态续查（2026-10-24）

操作日志、用户、库存盘点和跨期补录列表的原结果超限提示进入唯一页头，保留实际已读取/总匹配计数；完整结果继续显示原列表总数。用户账号/密码边界、盘点提交影响库存和补录批准后才记账等原规则仍在同一说明区域保留。补录上下文变化的多个有效警告合并呈现，不修改身份核对、动作暂停或请求结果处理。

分拣格交接参数无效或缺少分配权限时，沿原条件使用原提示替换用途；仅有任务分配权限的入口也复用 PageHeader。补分配弹窗把读取、空候选、原任务不再符合条件及未取齐警告放在标题下，保留资格规则、原刷新/重试与分配闸门。盘点新建按原全盘/分批选择显示范围说明；分档规则按原仓库、管理能力与编辑状态显示原说明，不改规则值。塑料盒还原把盒内余量和整件码生成边界放到唯一说明，原结果恢复面板保留。批次详情使用原阶段指引和下一步动作，读取中显示原加载提示，阶段数据及执行/取消按钮保持原状态条件；错误重试仍靠近错误内容。

#### 其余列表与业务说明续查（2026-10-24）

销售、采购、调拨、采购计划、成套配件和待我审批列表的未取齐提示沿原条件放入唯一页头，不再在底部另起同一提示；完整结果的原总数仍保留。配件已成交资料与组件库存边界同时保留在同一个说明区。失败重试、未知写入核对和带动作的原单交接通知继续靠近所属动作，不作为普通用途说明删除。

超额放行列表使用原“金额为申请时的授信额度”提示；申请弹窗选单后将原单号、客户、金额和授信核对边界移入唯一说明，创建后仍需提交审批、重申保留旧审批记录的原边界完整保留。固定资产新建使用原直线法与购置当月计提说明，采购计划生成使用原供给统计及草稿抵扣规则；原默认值、公式、方法选择和字段帮助不改。报销详情有原驳回原因时使用原原因，没有时恢复用途说明；原明细、金额、状态、审批与付款行为不改。

#### 报表口径与读取、冲突状态续查（2026-10-24）

经营 KPI 的出库/到账日期、限仓回款、分仓与环比规则及原动态成本口径，利润分析的日期/折扣/估算/当前库存规则，直接使用原文作为唯一页头说明。成本对账的原差异提醒与原截断范围提示同时成立时在同一说明区完整保留，无提示时回退用途。图表、排行局部取前 N 条的范围依据及字段级估值来源仍紧邻所属数据，不当作整页用途删除。

发票并发冲突的原未保存与复制/关闭/重开指引进入唯一弹窗说明，编辑对象仍在同一处保留；不自动关闭、重试、合并新版本或覆盖草稿。库存预占来源无效/无权限时使用原提示，原读取守卫保持。仓库范围弹窗读取中、凭证与明细账加载中使用原读取提示替换额外正文，正常态恢复原规则或用途；原失败重试、选中计数、保存禁用与关闭行为保持。退款新建使用原“不能超过已收金额”边界，不修改金额、日期、账户或请求。


#### 资金与占库特殊提示续查（2026-10-24）

跨期补录把后端原原因与原审批/记账边界合并到同一标题说明，单据摘要和申请原因字段帮助仍靠近对应内容。按单登记及继续核销遇到原历史尾差条件时，以原核对提示替代用途，保留未舍入余额、候选账款局部待核依据和全部提交限制；无提示时恢复用途。对账新建沿原查询条件显示填写指引、加载或空结果提示，有候选时恢复用途；字段布局保证窄桌面窗口内两端日期完整可读，不改日期默认值或查询口径。

销售占库沿原条件将授信超额数值、原批准边界与放行申请链接置于唯一标题说明；读取中使用原加载提示，其余状态回退原用途。读取失败及重试、原请求结果恢复区域、数量/仓库字段帮助和库存依据保留，授信判断、占库闸门、幂等正文及配置均不改。PDA 不动。


#### 共用表头与分组列宽统一（2026-10-24）

普通明细使用 ReportTable → TableColumnHeader → TableColumnResizeHandle，与 DataTable、ResizableTable 共用 useTableColumns。可调整表头显式标记 data-resizable，退出静态竖线规则；叶列分隔线只由共用把手绘制。当前电脑端表头沿已复核品牌样式使用 surface-subtle 实色、muted-foreground 字色、12px/18px、600 字重及 10px/16px 内边距；显式紧凑表密度见下文。标题可自然换行，不强制固定行高。分组标题保留原跨行/跨列，只画组边界；每个数据列具有自己的鼠标、方向键与适应宽度入口。按 data-column-key 测量实际标题，合计行按 colspan 的逻辑位置定位，避免量到相邻借贷列。

ReportTable 只对可完整验证占位矩阵及单列叶子的表头建立列组；显式 colgroup 或无法可靠映射的原结构沿原路径呈现，不猜列关系。盘点详情、处置详情、报废建议及已选明细不再维护并行网格表头，商品身份复用 ProductIdentityHeaders/Cells。电脑盘点只在草稿可移除商品时显示“操作”列；有效选择列保留，报废明细的移除列也标明操作。行备注用跨完整行的单元格呈现，不能放在 tr 下形成无效结构。

转换只调整呈现及列宽管理：原商品、数量精度、扫码/手填区分、参考估值、草稿、权限、冻结条件、请求正文、提交/执行与配置均不变。PDA 没有接入这些组件，本轮不改其页面或共享扫码/原生逻辑。验收拖动产生的新列宽记忆须精确清理本轮键，不批量清空用户布局或其他本地存储。

### v0.13.8 发版前接口校对

页头与操作栏的必填说明支持 ReactNode，以保留现有强调、链接及条件业务提示；BaseCrudPage 的提示入口沿用同一类型。合并页面的测试视图补齐必填说明。仅调整类型和夹具，不改渲染位置、权限或业务行为。完整类型检查与四文件十九例组件回归通过；整批发版结果另记。

### 点名偏离页面归编（2026-10-25）

发票、跨期补录与凭证直接使用 DataTable 的表格卡，撤除外侧重复卡；列表计数使用表后 ListSummary。运费账单/汇总单单位分别为张/单；批次效率按实际返回 waves 数组计个数，不能把独立近 30 天汇总当作筛选列表总数，原查询上限保持。补货确认、账簿明细、采购计划详情与 ABC 规则已经通过 ReportTable 获得标准表头，按实际 DOM/计算值核对后不再重复覆盖。补货确认弹窗显式单列 minmax(0,1fr)，避免宽表撑大隐式 grid 后裁切说明与页脚，横向滚动保留在原表格容器。

发票类型沿共享段控；状态页签、查询草稿与 chips 复用同一已应用状态源。查询只有原接口支持的关键词和状态，没有日期；打开回填、取消不应用、重置仅清草稿。类型切换清除类型相关状态，原 page 参数与客户端自动取齐机制不变。行推进动作沿原状态/权限与回调，编辑仍仅 status=1；已抵扣/已红冲保持原单一删除入口，不因行操作归组获得编辑资格。表单必填星号与金额带只换为已有令牌，原日期、计算、草稿/409 与提交合同保持。

显式紧凑表在桌面工作区/ERP 弹窗的 table 上同时使用 fc-report-table 与 fc-table-compact，统一 th/td 为 6px/12px、12.5px；颜色、状态、列宽与合计沿共享组件，只覆盖密度，不用固定行高。本轮仅迁移塑料盒详情来源贡献与流水两表，其余弹窗不自动进入变体。逐文件差异、四表表头改前/后测量、合成响应浏览器状态与未覆盖范围见 [本轮报告](desktop-page-conformance-2026-10-25.md)。

### 电脑端收尾：页脚、计数与命名（2026-10-25）

初次收尾只统一 fc-form-dialog 的两种页脚结构；有数据走查增补已将规格推广到电脑端整个 fc-dialog-footer 家族（包括资金账户查询）：surface-subtle 背景、12px/20px 内边距、上边框，其按钮 36px/13px，与 app-dialog 同规格。只改页脚的样式值，头部/正文、app-dialog 及特殊页脚的 flex 布局保持。BaseCrudPage 的 fc-master-form 同样接收该规则。既有 ReportTable 的 12 处 thead 冲淡背景类只作死类删除，th 仍由不透明标准规则着色，sticky、列宽及其他类保持。

段控按钮统一命名 fc-segmented-option，两页与 CSS 同步更名，状态/focus/reduced-motion 声明不变。审批流/会计期间的计数单位为个，打印机为台，平均成本对账为条；计数取当前原列表长度，汇总仅在相应成功/加载条件满足时出现，不借用匹配数、差异项数或别处统计。查询、列表和错误行为保持。仓库三种 meter 色源直接使用 muted-foreground/blue-60/blue-80，控制条形 currentColor，左右文本沿原各自字色。逐处行号、完整级联/计算对照、状态图与未覆盖项见 [收尾报告](desktop-closeout-review-2026-10-25.md)。

### 桌面走查归编与动效（2026-10-25）

ERP 列表以 DataTable 自带卡片后的 ListSummary 为标准，销售、条码打印、运费对账及嵌入履约/处置来源区域统一到卡外计数；计数数据、成功/加载/失败条件与截断口径保持。成套配件沿既有 FilterCard。共享 Label 将字段末尾或后接括号提示的必填星号呈现为 text-destructive-ink 独立 span，原生标签的三个例外同步处理；保留名称、标签关联和校验，不自动解析正文模板示例。

共享 Radix 弹窗与工具浮层进入 200ms、退出 140ms，减动效关闭；进场结束不保留 transform，避免破坏日历 fixed 定位。顶栏主导航和用户菜单通过 hidden/aria-hidden/inert 与 CSS display 离散过渡退场，原开关/回调不变。可用按钮统一独立 scale .98、120ms；禁用与列宽拖动手柄排除。调用方直接卸载的业务弹窗无法仅凭 CSS 完成退出动画，至少成套配件编辑/删除入口仍属未完成范围，不得概称全系统浮层已通过。逐处 TSX 差异、实际时序、按压计算值及验收边界见 [第六轮报告](desktop-walkthrough-review-2026-10-25.md)。


### 有数据走查增补：单据详情与短列（2026-10-25）

销售与采购详情共用 OrderOverviewStrip、OrderFacts、DetailViewTabsList/Trigger；原字段、状态、动作回调、Radix 焦点与 KeepAlive 挂载语义保留。采购摘要只用已有单据状态，不额外推导收货枚举；逐商品数量只在明细卡原页脚保留一处。采购首行静态蓝底本次未复现：移开指针的前三行与销售列表同为白/现有斑马/白，蓝色仅在实际 hover 时出现，因此不新增首行覆盖。

状态标记保持单行；人员列只按核对后的 operatorName、realName、applicantName、manager、managerName、ownerName、userName 收窄，不把商品/客户等长名称一并改成单行。商品与客户的 70px 状态列、商品改价的 80px 状态列调整为 96px；四处 90px 人员列调整为 112px，销售保留比例列并设置最小宽度。手动列宽与截断提示沿原组件处理。

补货计数使用原 pagination.total 并落在表后；打印模板用返回数组长度，部门树用页面已有 rows.length 并明确“个可见部门”（包含搜索匹配所需的祖先行），设备用原分页 total。PDA 设备管理的桌面搜索只搬入 FilterCard，保留即时 keyword 请求，不改成草稿/查询按钮。审批流原生选择框的五类入口统一为共享 Select；空值 sentinel 只服务控件，提交仍沿原转换和校验，部门默认 0、隐藏角色与不可用用户的原设置保留。日志清理的页头入口使用危险色 outline，原确认动作与权限不变。价格等级四色仅登记，未定义新颜色契约。逐处行号、浏览器计算值与边界见 [有数据走查报告](desktop-data-state-review-2026-10-25.md)。

### 会计报表的失败与重试（2026-10-26）

会计报表三种视图、合并资产负债表/利润表及账套列表使用原查询状态呈现加载与失败。失败时复用 QueryErrorState，不将数据缺失或旧缓存显示为当前金额，也不以零值推导“不平”；重试只调用所属查询的 refetch，保留当前期间、账套和视图。读取中使用 role=status，错误区使用 role=alert；重试读取期间隐藏旧金额和重试入口。各合并报表独立呈现，不因一侧失败隐藏另一侧的成功结果。

成功零值及原业务空态继续显示。查询键、API、权限、自动重试配置、会计金额和建账流程均未改。`frontend/src/pages/accounting/report-read-state.test.tsx` 沿现有前端全量测试进入 CI；合成 transport 回归与真实页面故障注入分别留证，详见[本轮报告](accounting-report-read-state-2026-10-26.md)。


### 2026-10-26 发布样式边界订正

浅色电脑端精修必须同时限定主题与真实 `.pda-root`（含游客页 `#pda-username`）上下文，原 `.dark` 块不变不能替代计算样式检查。旧编译器基线保留，已批准的设计变化单列精确差异；真实桌面、暗色、PDA 根与 portal 的级联用浏览器守卫覆盖。原因、文件范围及反向验证见 [发布候选样式边界订正](desktop-release-style-boundary-2026-10-26.md)。

### 2026-11-12 收货上架与销售结果恢复

- 上架取得已确认结果后，在刷新任务和列表前清掉同任务已完成箱的扫码草稿。刷新可能使上架组件卸载，下一箱进入时从库存条码开始。结果未知时保留原箱上下文，由原回执流程核对。
- 普通销售占库、释放与派发的查询身份由列表和详情共同观察。另一个视图移除待确认记录后，只有匹配原身份的持久成功或失败终态才能解除本视图的冻结；记录消失、终态不符或仍保留预留槽时继续核原结果。

### 2026-11-13 首批界面修复

- 销售订单的作业进度按现有分拣格查看权限呈现执行中的实际格号。PDA 从拣货交接到分拣时显示任务号；商品码查询限定该任务，取货码沿原归属解析。服务端返回其他任务时留在当前步骤，分拣确认仍使用服务端解析的任务与明细。
- 收货到上架统一提示先扫库存条码，再扫本仓库位条码（例如 `R000123`）或输入库位编码。库位扫码失败保留手输内容，错误放在输入区旁。收货超量摘要按商品单位显示正数，达到现有服务端确认阈值时仍须选择原因。
- 发票删除入口同时受发票管理权限与票据状态控制，过期确认关闭后刷新原列表。通知徽标按可达事项数计算。业务待办优先展示岗位可用内容。退货和运单查询分别呈现无权限、读取失败和正常空表。商品资料沿销售单号标签的做法展示商品编码，只读岗位的字段和标签不提示编辑。

### 2026-11-13 第二批宽表与查询

- 销售默认顺序让单号、客户、状态和折后金额靠前，单号可点击或用键盘打开。采购、收货、库存、采购计划和报销按自身主要金额或数量组织列。发生横向溢出时，共用宽表显示提示并提供可聚焦滚动区。操作随表格横滚，沿原列宽与拖动记忆。工作区在标签注册与容器变宽或变窄后将活动标签滚入视口。
- 查询弹窗显示倒置区间的字段错误并禁用查询，键盘提交沿同一校验。列表展示实际应用日期，清除日期只移除日期，重置草稿按该页默认值，单边条件独立生效。详情返回复用原工作区路径与筛选。库存快照使用自己的取数口径，标题明确为库存快照。
- 批次效率分别显示汇总范围与明细日期，账户流水说明全部日期汇总及可见条数。无数据、无匹配、读取失败和无权限按页面查询状态呈现。原单无可退量时禁止创建，查看原单沿对应订单查看权限。

### 2026-11-13 第四批交互收尾

- 组合页需要辨认当前子视图时，在页头显示上级分组和当前页名，工作区标签同步当前子视图。导航仍可用浏览器返回，返回常驻列表时保留已应用筛选。共享宽表允许单号、名称等长文本换行，金额和日期在列内保持完整，表格仍可横向滚动。
- 采购预计到货日是选填业务日期。编辑时直接使用有效的 `YYYY-MM-DD`，旧接口时间戳通过 `formatDisplayDate` 转成北京时间业务日。无法解析的旧值显示原值及字段提示，修正或清空后可保存。
- 打印模板坐标等数值在完成本次输入时形成一条撤销记录。新模板的自动排版可作为初始布局，后续修改关闭工作区时与已有模板一样提示继续编辑或放弃本次修改。预览换行只影响屏幕显示。

### 2026-11-18 ERP 会话续期与多窗口

等待续期时发生的登录状态或服务器变化使用项目的用户提示口径「登录状态或服务器已变化」。

同一服务器、同一旧令牌的窗口先通过 Web Locks 串行，再在发出续期前写入仅含摘要的发送标记。已知发送前离线可在网络恢复后续期。发送后遇到代理 503、超时、断线、无明确拒绝的 401 或回执缺字段时，保留登录、工作区草稿与待确认业务请求，并阻止原令牌再次发送。同源窗口可在原窗口可用时通过 BroadcastChannel 取得用原令牌保护的内存回执，成功时两个窗口采用同一轮新令牌。收不到回执时显示续期结果待确认，待处理的业务请求仍按原操作恢复机制核对。浏览器缺少协调能力或无法保存发送标记时提示暂时无法续期。

访问会话明确被撤销、账号不可用，或续期明确返回 `AUTH_REFRESH_INVALID` / `AUTH_REFRESH_REPLAY` 时按原退出流程处理。正常轮换不改变登录代次，旧请求收到迟到的过期响应优先使用当前新访问令牌。服务端一次性轮换和重放撤销规则沿用原实现。生产访问和刷新令牌仍只用原窗口 sessionStorage，发送标记中没有令牌。续期请求只发往原服务器。业务请求继续按各入口既有的可重放策略处理候选地址，明确禁止自动重放的写请求保留原请求以便核对。

### 仓库运营看板部分指标不可用

依据接口的 `unavailableMetrics` 显示受影响的指标、数量或图表，继续展示已成功取得的数据。真实零显示 0，查询失败显示「暂不可用」。原每分钟轮询在页面激活时继续工作，恢复后撤下对应提示。手动刷新中显示状态，整次刷新失败时保留上次取得的数据。回归见 `frontend/src/pages/reports/warehouse-ops.test.tsx`。

### 2026-11-18 PDA 设备绑定与票据

保存新设备绑定或解绑立即换代并停止使用旧票据。换票和心跳只允许更新原登录、原服务器、原绑定与原票据，旧绑定作业迟到的响应也不能借新票据重发。原生安全存储写入按调用顺序完成。换绑后尚未拿到票据时，页面显示新保存的设备信息及取票状态。

设备密钥错误、设备不存在或被停用交给设备绑定提示，只有明确拒绝当前绑定时清除设备凭据和票据。PDA 票据拒绝不触发 ERP 令牌续期或退出；设备端点上明确的用户令牌过期仍按原登录续期处理。服务端设备停用、密钥重置及仓库隔离规则保持原实现。

### 2026-11-18 PDA 安装授权与升级状态

PDA 原生升级在下载前核对已安装版号与安装权限。缺授权时可进入设置，回到应用后核对系统授权结果，授权成功后由员工点击重试。下载完成、成功打开系统安装界面和已安装目标版本各有独立状态。回到应用时使用原生安装版号核对结果，未完成安装可重试。

Android 在打开安装界面前核对下载包哈希（清单提供时）、包名及实际版号；包内版号须与清单一致且高于当前已安装版号。安装启动事件带本次更新编号。弹窗组件回归使用合成原生回调，Android Java 编译验证插件接口与系统 API；实际授权页面和覆盖安装须在 PDA 真机核对。

### 退货原操作核对和客户端兼容

- PDA 销售退货按同商品的明细合计展示实收量。收货每一箱分别传数量，质检保留本次合格和不合格数量。轮询切换作业阶段后重新选商品，上一阶段录入的数量不能直接提交。
- 退货收货和质检连同请求键保存原单及正文。结果待确认时锁定录入、扫码与再次提交。作业已结束或详情读取失败时仍可查原单原键。新记录及有归属的旧记录只有原操作确认成功或明确失败才能结束。未知结果继续查询；已有累计数量和作业阶段不能证明本次提交已生效。确认成功的标签数据按原回包展示。
- 仓库作业进度判定只接受待拣货至已出库的有效整数状态，已取消和异常值均不作为阶段达成依据。
- 桌面原生确认框在同一份提示内容等待期间只请求一次。父组件刷新时以当前回调接收点击。标题、说明、按钮文字或危险等级变化时重新展示提示，忽略旧提示的点击；关闭、重新打开或卸载后也丢弃上一个窗口的迟到结果。
- 登录续期优先使用 Web Locks、摘要标记和加密的窗口间结果交接。桌面文件页面或不支持这些能力的非安全 HTTP 页面可在当前页面进程按接口地址和原刷新凭据合并并发续期。Web Locks 已调用回调后的错误不触发降级重发；无响应的本进程轮换保持待定。这种降级的协调范围限于本次页面进程，重开页面和不同 HTTP 标签之间没有跨窗口保证。
- 成套操作的查询身份兼容缺少 `crypto.randomUUID` 的客户端，优先从随机字节生成，缺少随机字节时沿用请求键生成器。同一登录续期保留原身份，重新登录、其他标签页修改登录存储或清空本地存储会更换身份。

### PDA 原生安装包下载

构建时将 HTTPS 发布源写入包内 `public/native-update-origin.txt`。原生更新只从该来源直接下载，要求清单含 64 位十六进制 SHA-256、响应有准确正长度且不超过 150 MiB。包的字节数、摘要、包名、升级版号均通过后才交给系统安装器。缓存文件位于应用私有的 `cache/updates/`，FileProvider 只暴露该目录，应用禁止系统备份。线下验收须核对实际设备的安装授权、版本迁移和扫码。


### ERP 服务器切换与标签回退

请求在首次派发时记录服务器代次。切换地址后，原服务器返回的成功、失败和设备换票均舍弃。列表后续页沿用首批的服务器代次。登录会话内续期保留销售重复开单及退款草稿的归属，同一登录、设备与服务器共享一次进行中的设备换票，包括原生安全存储尚未写完的时段。退出、登录及更换服务器时恢复默认账套并清理会计查询缓存，恢复持久化选择时只接受正安全整数编号。关闭最后一个业务标签时，缺少仪表盘权限的账号回到自己的可用入口。

### PDA 待确认作业

有服务器归属的回执按账号和完整 API 地址恢复。切服后可处理新服务器的同号单据，切回时继续核对原服务器的请求。登录续期与 PDA 换票按完整 API 地址核对。相对地址与指向同一路径的绝对地址共用原服务器身份，其他来源或 API 路径的响应不触发换票。原服务器的延迟结果只影响原操作；没有归属的历史记录继续保留人工核对入口。

扫码收货、上架、退货上架、复核、打包、出库、改单确认、拣货及塑料盒还原保留原操作的核对入口。现场可在任务读取失败、任务阶段推进或重新打开作业后查询原请求。打包和复核选单后使用带原任务编号的地址。打包页有待核对记录且尚未选任务时，保留原记录和返回工作台入口。退货上架保存原库存条码及库位供操作员核对，提交固定原服务器、登录会话和请求键，关闭自动重放。退货收货、质检、上架均按带任务编号的 action 查原回执，成功结果的 taskId 须对应原退货任务。出库完成页核对回执的任务编号，退货待出库列表在确认成功后重新读取。盘点续扫分别显示上次实盘数量和当前容器账面余量，无法取得当前余量时提示待核对。

### ERP 表单与后台页面

权限分配在读到对应角色的权限后开放编辑，暂时无法读取时保留已有草稿。保存期间继续勾选时，成功回包用刚提交的权限更新该角色的编辑基线，后续勾选继续作为未保存草稿。查询条件标签使用当前主题的强调底色和文字色。盘点提交先保存本次改动，用账号和盘点单绑定的请求键核对结果。套单行操作返回套单详情，商业改单中的折扣只读。打印模板仅在当前编辑画布处理快捷键，框选始末使用同一指针。退货详情隐藏期间暂停八秒刷新。

退货、调拨、波次、会计期间、扫码与利润报表按目标页面权限展示跳转入口。打印列表、打印机关联及运费来源读取失败时提供原位重试。十二月的年度结转入口依据当年的结转需求展示。

### 2026-11-30 渲染性能、PDA 省电与列表导出补齐（Wave 4）

- **可见性感知与共享观察器**：`DataTable` 的可滚动单元格监听由 `useSectionActive()` 控启停并经 `requestAnimationFrame` 合批、`MutationObserver` 读写分离；`TableTextPreview` 复用模块级单一 `ResizeObserver` 与全局 rAF 节流的 `resize` / `fonts.loadingdone` 监听；仪表盘趣味小组件 `OffWorkCountdown` 与 `SlackingCountdown` 仅在当前 section 可见时运行计时器，重新激活时立即校正时间。
- **PDA 息屏暂停与页面一致化**：`useNetworkStatus` 与 `usePdaTodoCounts` 监听 `visibilitychange`，后台暂停心跳与 30s 轮询、回到前台立即补探；`/pda/picking` 按当前视图（`sku` / `order`）启用单路轮询，`/pda/pack` 选任务页补齐 `PdaRefreshButton` 与 20s 轮询。
- **字体资源瘦身与列表导出**：`frontend/src/styles/fonts.css` 与 `frontend/src/assets/fonts/` 移除无用的俄语/希腊语/越南语及纯韩语切片；商品管理页接入 `/export/products`、库存盘点页接入 `/export/stockcheck`。

### 2026-12-01 PDA 全链路两轮深度加固

- **待核对结果恢复与幂等边界**：`operationRequest` 与 `kits.service` 并发冲突统一返回 `409 REQUEST_IN_PROGRESS`；`/pda/pending-requests` 修正入库上架、拣货、分拣与取消退回四条跳转路由，补齐塑料盒拆箱待核对卡片，并在核对原结果时按设备编码、原服务器配置、原正文指纹与打包任务范围校验，确认成功后主动失效关联查询；缺少箱号或任务定位的历史打包记录禁止回退基础 action 自动清成功，保留人工核对。`useCriticalPdaAction` 避免对象引用抖动误清记录，待核对态阻止覆盖写。
- **设备认证、打印机归属与运行时**：`client.ts` 在请求发出时快照当前 PDA 绑定仓库，403 自动续票时比对派发期仓库防止多请求竞态跨仓重发；换绑、解绑、换仓与登出同步清理 `flowcube:pdaLabelPrinterId` 及仓库/端点元数据 `flowcube:pdaLabelPrinterMeta`。`pdaDeviceBinding` 为凭据与设备票据记录归属服务器 origin，切换服务器不复用原服凭据；`PdaConnectionGate` 首次校验通过后不再因切页卸载子树，恢复默认服务器地址时先经 `resetSessionForServerSwitch()` 清理旧服务器登录态、查询缓存与设备绑定（保留原服务器名下的待核对记录），再更新 API 基址并回登录页。`PdaBindingHydrationGate` 增加本地凭据加载失败重试；`PdaDialog` 采用模块级 LIFO 返回栈避免一次硬件返回关闭多层弹窗；`PdaScanner` / `usePdaScanner` 增加 `canAccept` 闸门防止并发丢弃扫码污染去重；`PdaUpdateDialog` 支持卡死下载后台继续。
- **作业页与小数精度**：`/pda/check` 与 `/pda/pack` 路由参数回到空时同步重置本地任务状态；`/pda/ship` 补齐底部确认出库操作栏；`/pda/stockcheck` 拒绝已锁定库存条码并拦截负值/超账面值/非整数；`/pda/sale-return-receive` 质检阶段展示实收与待质检双进度；`/pda/receive`、`/pda/split`、`/pda/inbound`、`/pda/transfer`、`/pda/transfer-out` 统一 `roundQuantity` / `formatQty` 精度与输入校验；`/pda/task` 与 `/pda/bind` 补齐并发扫码锁与繁忙态。
- **后端 PDA 仓库范围与 APK 校验**：为 PDA 消费的只读接口与双端写接口（`warehouse-tasks`、`transfer`、`locations`、`return-tasks`、`sorting-bins`、`packages`、`inventory`、`inbound-tasks`、`stockcheck`、`scan-logs`、`print-jobs` 全读/写入口）挂载 `pdaSessionOptional()` 并按用户范围与设备绑定仓库求交集（纯桌面端保留原用户范围）；调拨 `scanOut`/`scanIn` 分别按源仓/目标仓校验用户范围；调拨与盘点草稿创建入口接入事务幂等回执（`transfer.create` / `stockcheck.create`）；复核完成在校验仓库范围后先返回已授权成功回执再执行后续退回/改单挂起闸门；库位按码查询在 SQL 内先按有效范围筛选再兜底跨仓 403；移库校验设备仓与启用状态；`pda.apk.service` 改为流式异步 SHA-256 有界缓存并按 Express `trust proxy` 解析主机。
- **Android 原生层**：`PdaScanBridgePlugin` 对广播注册、模式租约与生命周期方法加锁同步（保留真机验证过的 `RECEIVER_NOT_EXPORTED`）；`PdaAppUpdatePlugin` 增加单飞下载锁、关闭后防拒收与活动 APK 清理保护；`SecureStoragePlugin` 同步密钥生成并校验 GCM IV 与密文长度；补齐 Android 12+ `data_extraction_rules.xml` 排除敏感 `SharedPreferences`，并将 `capacitor.config.json` 对齐 `allowMixedContent: false`。自动化单测、契约守卫与构建已验证，真机扫码/安装授权/覆盖安装仍须发版前在 PDA 真机核对。

### 2026-12-02 复核前端与 PDA 补齐（F07 / F11 / F14 / F15）

- **小满多账套与续聊回退**：`frontend/src/api/assistant.ts` 在流式与 JSON 请求发起时统一冻结原账号（`userId` / `sessionGeneration`）、服务器（`baseURL`）与账套（`companyId`）；无论 401/404 回退还是 200 正常 SSE 响应（首个事件前、逐事件回调与完成返回），均实时校验上述三项上下文，一旦切换即中止并阻断旧文本、表格、确认卡与完成结果进入新界面，绝不按新上下文静默回退（`client.ts` 对显式携带 `_companyScopeId` 的请求同样执行切账套拦截；`useAssistantSession.ts` 在上下文变化时同步中断在途流、清空草稿并隔离清理本轮已显示的旧确认卡，重新打开原对话时按服务端正式状态恢复；F07/F14/R8/P1-3/P2-1/d8ee3a8，回归 `frontend/src/api/assistant.stream.test.ts`、`frontend/src/api/assistant.test.ts` 与 `frontend/src/components/agent/useAssistantSession.test.tsx`）。
- **打包待核规则单一来源**：抽取 `frontend/src/lib/pdaPackRecovery.ts` 由 `/pda/pack` 与 `/pda/pending-requests` 共用，对未验归属、缺箱号/任务号、`.none` 占位后缀以及动作后缀任务号与元数据 `taskId` 冲突的历史记录一律阻断自动清成功并保留人工核对（回归 `frontend/src/pages/pda/pending-requests.test.tsx`）。
- **Sentry 启动隔离**：`frontend/src/main.tsx` 先完成 `initializeWorkspaceHistoryGuard()` 与业务根节点挂载，再异步非阻塞初始化可选 `@sentry/react`；分包加载失败或 `Sentry.init` 抛错时降级回已认证的常规错误上报，不阻断 ERP/PDA 启动（回归 `frontend/src/main.sentry-resilience.test.tsx`）。

### 2026-12-03 全量 UI/UX、双主题暗色模式与 Windows 最大化任务栏保护（三轮全覆盖）

- **Windows 桌面端最大化防任务栏遮挡**：Electron 主进程（`desktop/main.js`、`desktop/lib/windowState.js`）监听窗口 `maximize` / `unmaximize` / `move` / `resize` 与 `display-metrics-changed`，通过 `computeWorkAreaOverflow()` 计算全屏边界相对 `screen.getDisplayMatching(bounds).workArea` 的溢出量（忽略 ≤2px DPI 舍入误差），经 `desktop/preload.js` 下发实时 CSS 变量 `--desktop-workarea-inset-{top,right,bottom,left}` 给渲染层，避免 Windows 最大化窗口被任务栏遮挡。
- **双主题（浅色/深色/跟随系统）与视觉基线守卫**：新增 `themeStore`（`light` / `dark` / `system`），由 `main.tsx` 在 React 首次渲染前同步调用 `initTheme()`（兼容严格 CSP `script-src 'self'`，不依赖 HTML 内联脚本），并同步驱动三端外壳：浏览器 `<meta name="theme-color">`、Electron 主进程 `nativeTheme.themeSource` 与持久化窗口 `backgroundColor`（防深色启动白闪，通过 `flowcube:set-theme` 通道同步）、以及 Android PDA 原生 `StatusBar` 颜色与图标风格；在「系统设置 → 外观设置」、ERP 顶栏 `UserMenu`、`GlobalSearch` 与 PDA 工作台提供一致的主题切换入口。`index.css` 与 `styles/desktop-page-samples.css` 完整适配 `.dark` 与 `:scope.dark` 遮罩/阴影/高亮对比度（保留浅色 96 个黄金槽位与 ≥4.5:1 AA 语义对比度，受 `style-design-baseline.test.js` 与 `statusTone.contrast.test.ts` 守卫）；`SystemBrand` 将「极序 Flow」字标内联为 `currentColor` + `hsl(var(--primary))` SVG，解决暗色模式下透明底黑字词标不可见问题，同时兼容官网深色导航栏的反白滤镜；全仓业务/PDA 选中态与高亮徽章统一使用 `bg-accent text-accent-foreground`，消除 `bg-primary/10 text-primary` 在暗色模式下的对比度退化。
- **三轮全覆盖组件与交互收口（435/435 前端界面文件覆盖）**：统一消除硬编码颜色/字体字号（`<12px` 统一升至 `text-xs`，保留数字 `tabular-nums` 与长文本 `break-words` 无 `truncate` 规则）；`DatePicker` 通过 `splitPickerClasses` 分离宽度/弹性布局类到外层 `.fc-date-picker-wrap`，兼顾 `DateRangeQueryBar` 与 `.fc-payment-query` 排版；全量收口 `TableActionsMenu` 弹框项 `afterMenuClose: true`、表单/审批/处置/财务弹窗提交中防误关与内联二次确认（消除嵌套模态弹窗）、`DataTable` `isFetching` 刷新态与 `<Label htmlFor>` 绑定、小满工作台响应式侧栏抽屉/回到底部锚点/习惯删除确认，以及 PDA 工作台顶部/底部安全边距（`env(safe-area-inset-*)`）与交互无障碍属性。自动化单测、设计基线守卫、文案守卫与构建已验证，真实浏览器双主题视觉效果与 Windows/PDA 真机体验待线下验收。

### 2026-12-03 Wave 1 安全止血、依赖对齐与 PDA/首屏瘦身

- **Logo 上传禁用 SVG**：前后端统一仅允许 PNG / JPEG / WebP（≤2MB，后端按位图魔术字节校验），`GET /api/settings/logo/image` 强制输出 `Content-Security-Policy: default-src 'none'; sandbox` 与 `X-Content-Type-Options: nosniff`；`docker/nginx.conf` 的 `location /api/` 放开 `client_max_body_size 25m;` 覆盖后端导入与知识库接口。
- **依赖版本对齐与 PDA 瘦身**：`frontend/package.json` 对齐 `react-is@^18.3.1` 与 `@capacitor/cli@8.4.3`（移入 `devDependencies`），移除未使用的 `core-js`、`regenerator-runtime` 与 `@vitejs/plugin-legacy`，PDA 构建目标提升至 `es2020`；`styles/fonts.css` 从全局 `index.css` 迁至 `main.tsx` 按非 Capacitor（`VITE_CAPACITOR !== '1'`）条件动态加载，PDA 产物不再打入 4.4MB 桌面字体与 ES5 legacy 分包，同时保持 `esbuild` 浏览器烟雾夹具兼容。
- **首屏与遥测瘦身**：通过 `frontend/src/lib/sentrySdk.ts` 窄导出移除未配置的 `Sentry.replayIntegration()`；`AppLayout.tsx` 按 `assistant.use` 权限懒加载 `XiaomanDesktopPet` 并以独立错误边界隔离。回归见 `tests/wave1-hardening-guards.test.js` 与 `agent/test/v2-wave1-hardening.test.js`。
- **Wave 2 PDA 弱网抗抖动与轮询门控**：`useNetworkStatus` 引入心跳首次失败 1.5s 快速复探确认（避免仓库 AP 切换单次丢包锁死扫码 10s）并导出 `recheckNetworkStatus()` 供 `PdaNetworkBar` 手动重试；全部 13 处 PDA 轮询点位（含 `usePdaAdjustment`、`usePdaCancelReturn`、`usePdaTodoCounts` 与各作业页）均接入在线态门控，离线时自动暂停后台轮询；`PdaErrorBoundary` 接入路由 `resetKey` 实现返回自动复位。


### 2026-12-06 React Query 缓存键集中工厂（Batch 3）

- 新增 `frontend/src/lib/queryKeys.ts`，集中定义核心业务域的 `queryKeys` 工厂与实时库存常量 `INVENTORY_STALE_TIME = 0`；率先在 `useInventory.ts`（容器明细实时、总览列表保持 keepAlive 切回不重发契约）、`useSale.ts`（销售列表/详情及实时占库分仓预览）与 `usePaymentActions.tsx` 落地。

### 2026-12-07 二轮全系统审查前端/PDA/小满加固

- **前端幂等键与发薪/审批/打印防重**：`api/hr.ts`、`api/credit-overrides.ts`、`api/accounting.ts` 补齐 `X-Request-Key` 透传；`hr/payroll/index.tsx` 工资发放改用 `useIdempotentSubmit`、明细保存与 `role-workbench.tsx` 认领卡点改为按业务槽位稳定复用请求键；`pdaRuntime.ts` 为 `window.printLabel` 增加在途并发锁，`pda/move.tsx` 补齐同步 `inFlightRef` 防连击锁。
- **跨页缓存失效与小满桌宠上下文隔离**：`XiaomanDesktopPet.tsx` 的 `sendMessage` 补齐 `contextEpochRef` 守卫防切账号/账套串写，与 `useAssistantSession.ts` 在提案确认成功后同步失效核心 ERP 查询键；收付款/核销/退款/报销/发薪补齐 `finance-account-transactions`、`payment-statements`、`party-ledger`、`dash-finance` 失效；PDA 收货/拣货/复核/打包补齐下游队列键失效，`useInvalidate.ts` 修正死键 `warehouse-task-adjustments` 为 `pda-adjustments-pending` / `pda-adjustment-detail`；`xiaomanPermissions.ts` 将已退役会计项替换为现役发票查看能力。

### 2026-12-09 PDA 强闭环加固与全链路功能增强（#1 / #3 / #5 / #6 / #9）

- **退货上架推荐库位（#1）**：`/pda/sale-return-putaway` 在质检完成进入上架阶段时调用 `GET /api/return-tasks/:id/putaway-suggestion` 展示同品推荐库位与空库位备选；偏离推荐库位时采用「首次提醒 + 300ms 后同码二次确认」防呆（复用 `PdaScanner` 的 `allowIntentionalRepeat`），并随上架提交记录偏离备注。
- **扫库位查货（#3）**：`/pda/inventory-query` 在「扫条码」模式下同时支持扫描库存/散件盒条码（查单件）与库位条码/编码（调用 `GET /api/inventory/query-by-location` 展示库位汇总及全部在库条码清单）。
- **散件盒低水位与空盒补盒清单（#5）**：`/pda/plastic-box` 与 ERP `/plastic-boxes` 接入 `GET /api/plastic-boxes/replenish-alerts`（默认低水位阈值 `<= 5`，空盒优先），展示同仓有可用整件但散件盒已空或余量偏低的商品清单，PDA 端可一键进入「整件放入盒」或「整件拆出散件盒」补货，ERP 端提供「待补盒提醒」弹窗与可调阈值。
- **按库位盘点与抓串位货（#6）**：ERP 新建盘点单新增「按库位抽盘（`scopeType='location'`）」多选仓库库位；PDA `/pda/stockcheck/:id` 支持「按商品 / 按库位」双模式（按库位抽盘默认进入按库位模式），扫描库位条码后逐个扫描在架条码并提交至 `POST /api/stockcheck/:id/locations/:locationId/scan`，扫入系统登记在其他库位的实物立即标黄「串位」提示并落库，ERP `CheckDetailDialog` 集中展示「串位货异常清单」；散件盒在两种模式下均保持「不预填账面数 + 强制清点手填实盘」闭环。
- **出库前强制拍照上传留证（#9）**：新增 `PdaShipPhotoCapture`（支持「现场拍照」`capture="environment"` 与「相册选图」，客户端 `compressPhotoFile` 压缩至长边 1600px JPEG 后上传，鉴权 Blob 缩略图与大图预览，单单 1–6 张），嵌入 `/pda/ship` 的普通销售出库与退货出库确认弹窗，未上传至少 1 张照片前禁用确认出库按钮；ERP 销售单装箱/发货详情嵌入 `ShipPhotosGallery` 供查看与下载出库留证原图。真机相机拉起与出纸体验仍待 Android PDA 现场验收。

### 2026-12-09 PDA 全页面审查与复验修复

- **分页列表、续页/刷新容错与全仓扫码确认**：`/pda/inbound`（携带 `submittedOnly=1`）、`/pda/picking` 订单列表、`/pda/plastic-box` 待确认新条码均改为 `useInfiniteQuery` + `listMode: 'paged'`（单页 `100`，满足轮询契约）；`tests/pda-list-refresh-contract.test.js` 同步覆盖 `useInfiniteQuery`。仅首页空数据失败时展示整页 `PdaQueryError`；已有数据时明确拆分「续页失败（底部『重试下一页』→ `fetchNextPage`）」与「刷新失败（顶部『重新刷新』→ `refetch`）」。`useNewBarcodeConfirm` 在单笔回执模式遇到丢包重扫返回 `alreadyConfirmed: true` 时仍将本批新码计入 `confirmedSet`（防卡在 `2/3`）而不增加本次新增数；全仓待确认入口启用 `restrictToLoadedItems: false`，分页补位刷新不清空 `本次 +N` 计数与绿色提示（仅重进页面时复位），对跨会话重复码提示「此前已确认，本次未新增」，存在未加载页时打印按钮明确标出「打印已加载的未打新条码」及全仓待打总数。
- **出库深链隔离与退货出库双入口一致门禁**：`/pda/ship/:id` 读取失败保留目标任务 ID 与重试/返回出口，不再串台展示退货队列；指定退货任务与确认弹窗共用资格判断（`status === SHIPPING`、未取消退回、兼容真实后端 `adjustmentPending` 与 `adjustmentRequestedAt`）及 `lockedBarcodes` 实物核对，非待出库状态只显示实际状态，出库成功后自动重读当前单据。后端实库回归 `npm run smoke:pda-audit-20261209` 已接入 `.github/workflows/test.yml`。
- **计量单位、等量分箱整数校验与独立错误态**：新增 `frontend/src/lib/unitSummary.ts` 与 `frontend/src/lib/batchSplitInput.ts`，打包/出库/退货出库/散件盒放货统一沿用商品真实单位（多单位分组汇总，不硬拼“件”）；收货与退货质检等量批量禁止 `Math.floor` 静默截断小数箱数。改单列表拆分审批与实物归还两路独立错误态，单路失败保留可用列表并提示来源；ERP 与 PDA 补盒提醒均区分加载中/失败重试/真为空三态。状态比较改用 `frontend/src/constants/pdaDocumentStatus.ts`，`pdaRuntime.ts` 补齐 `5174` 开发端口识别。

### 2026-12-09 库存作业边界前端/PDA 收口与复验修复

- **ERP 侧收口为申请/审批与只读追溯**：ERP 库存页移除直接移库/拆箱/手工出库写入口，改为「新建其他出库申请单」（携带稳定 `X-Request-Key` 防重）；报废详情移除 ERP 执行报废按钮、引导至 PDA 扫码执行；盘点只允许编制、下发和查看，已下发单在电脑上只读；收货撤回改为发起待撤回申请；调拨在途异常改走差异审批面板。
- **PDA 期初核实页（`/pda/stock-init`）**：支持修改每只已扫现有箱码的实盘数量（校验最多两位小数）、显式勾选「确认零实盘」（未扫码/未建标且未勾选时禁用保存）、保留已打印新建标（`keepScanIds` + 稳定 `X-Request-Key`）并在刷新后持续展示持久化 `printJobId` 的手动打印按钮。
- **PDA 盘点无码盘盈建标（`/pda/stockcheck/:id`）**：按商品与按库位两种视图均提供「登记盘盈建标」入口（替换旧版“若盘盈请联系 ERP 调整”死路文案），建标后立即展示手动打印按钮，并由底部扫码框直接承接新条码复扫确认；存在未复扫盘盈新条码时禁用「提交审批」。
- **PDA 其他/报废出库分页与容错（`/pda/misc-outbound`）**：两个待办页签均接入 `useInfiniteQuery`（单页 `100`，满足轮询分页契约，支持「加载更多」与首页/刷新/续页独立错误重试）。

### 2026-12-10 同仓只读与换班接续（历史沿革）

多箱云端暂存已经取消。同仓接续读取正式记录并轮询，不另建一套换班记录。

- **同仓只读查看与执行权限解耦**：`frontend/src/router/pdaRoutes.tsx` 与 `frontend/src/pages/pda/index.tsx` 允许具备 `pda.warehouse.execute` 且持有对应 `*.view` 权限的同仓仓员只读打开本仓所有任务列表与详情页（后端对应读接口 `my-sku/:productId`、`pick-suggestions`、`pick-route`、`return-out-pending`、`sorting-bin-pending`、`putaway-suggestion` 放行 `*.view`）；写操作区域由 `frontend/src/hooks/usePdaWriteAccess.ts` 按具体执行权限门控（系统管理员 `roleId=1` 拥有最大权限，其他岗位严格校验 `pda.warehouse.execute` + 写权限）。特别守卫 `/pda/pack/:id` 的自动建箱 `useEffect`：无 `warehouse.task.pack` 时严禁自动 `POST /api/packages`。
- **换班接续刷新新鲜度与待补分拣格可见**：全部 PDA 详情页查询统一声明 `refetchOnMount: 'always'`、`refetchOnWindowFocus: true`、`refetchOnReconnect: true`（关键作业页配合 10–15s 在线轮询，满足 `test:frontend-polling-contract`）；`/pda/sort` 新增「待主管补分配分拣格」只读提示卡，消除 `status=3` 无格任务的 PDA 盲区；`/pda/stock-init` 展示待 ERP 审批（`status=5`）只读状态与漂移提示。
- **多 PDA 同仓接续**。盘点、期初、其他出库、拣货与分拣依靠正式表与轮询接续。盘点与期初保存绑定打开明细时的版本，后台刷新不得把新版本套到旧输入。盘点跨库位扫码保留打开时的逐箱版本和零盘状态。期初出现冲突时保留本机输入，手动加载最新记录后重新核实。只有复扫前后版本都匹配才沿用编辑内容。若有新上架箱，不自动套用上一轮整品零实盘确认。
