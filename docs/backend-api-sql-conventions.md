# 后端 / API / 数据库规范

## 公司标志的显示与缓存

上传位图后在同一事务内保存图片、北京时间和图片内容版本。元数据仍只给出地址与更新时间。新图地址保留原 `v` 时间并附加 `h` 内容版本，同秒替换两张不同的图片也能刷新。设置列表不返回图片内容或版本键，批量设置不可修改专用版本键。

旧图片没有版本时继续使用时间参数。图片为空串或空值时，无论是否残留版本键，都返回空地址以显示默认标志。读取带版本的旧地址时，实际内容已经变更则响应使用 `no-store`，避免另一张图片沿用旧缓存。图片仍经原上传格式和大小校验，版本只用于缓存，不能作为权限凭据。回归见 `tests/settings-and-profile.test.js`。

## 财务操作的历史结果

查回时按实际命中的动作验证当前权限与目标，旧客户端用动作前缀也适用。账款调整的请求尾号是原账款编号，资源编号是调整单编号，二者相同也不得替代。老版本手工建账和没有分录编号的付款登记，分别核对创建事件或原账款。带有分录、调整单或转预收编号的记录还须复核其关联与经办人。

命中但信息矛盾时拒绝确认成功。保留未命中、处理中和同键多笔待核对的区分。权限边界见[工资与财务回执](finance-permission-time.md#工资与财务回执的权限)。

## 通知和做单档案的并发读取

通知按当前用户、仓库集合和有效权限分别缓存。滞销计数只在可读库存的请求中按仓库、查询条件和天数共享。做单档案在鉴权后按单据类型、往来单位和仓库集合读取，成本等个人权限相关判断留在本次请求。范围数组先取副本，避免查询使用与键不同的权限范围。

同一键的并发读取共用进行中的请求。读取失败允许重试。清空、失效或超时后旧请求不能回填，也不能清掉下一次查询。打印客户端心跳及空领取仅在相应 POST 路由成功时省略操作日志，保留失败、实际领取及原始请求路径。

## 封箱和补打回执

`package.add`、`package.remove-item`、`package.void` 的处理结果仅原操作人可查。按实际匹配的箱号和所属任务重查当前账号范围，PDA 再核对作业仓。岗位变化不阻止本人在有权仓库查这些历史结果，撤销仓库权限后不得返回商品、数量或条码。

`package.finish.<箱号ID>`、`package.print-label.<箱号ID>` 按箱绑定。即使旧终端用基础动作查询，按实际命中的动作复核当前权限、所属任务及仓库。封箱要求原作业仓的有效 PDA 会话和打包资格，补打按 `print.job.reprint` 授权，有设备会话时收窄到该仓。打印中心 `print.barcodeReprint.<来源ID>` 还核对分类、正文指纹、原仓和现仓。返回的任务若属于别的箱或是面单，保留原记录并拒绝核销。

事务内先锁仓库任务，再锁箱子，最后核对打印历史。重放只返回同一结果，新操作在当前状态下裁决。变更明细或作废时同事务标记旧版箱贴失效。迁移 349 仅增加可空时间列并处理可核实的未封箱、作废箱旧记录，保留此前迁移和唯一键。详见[箱贴状态](print-deploy-ops.md#箱贴的当前状态和历史结果)。

## 操作日志和流式响应

连接在响应完成前断开时，HTTP 诊断记录原请求号、脱敏路径、耗时和 `transport=closed`，状态留空。正常完成和断线最多记一次。断线不计入完成请求的分位数，业务是否成功仍以单据和回执为准。停机排空等待操作意图、操作结果和需留痕的打印轮询落库。空领取和成功心跳仍免记。

`safeJsonParse` 的来源标签应为受控名称。调试时只报告长度，失败时只附加能确认的位置，避免解析器原始异常或正文被上层日志重复记录。服务启动时只准备下载目录，不列出路径和安装包。回归见 `test:round2-runtime`、`test:document-activity`、`test:prelaunch-runtime`。

- 按实际挂载的模块识别操作。在入口去掉查询串，隐藏回执键、条码和编码等动态段。诊断日志另行隐藏会话和提案 UUID。原始路由参数只供业务处理，单据归属、历史关联和授权判断仍使用各自的真实资源。
- 业务异常与参数校验失败的用户提示可能包含箱码、商品信息或提交的字段名。全局异常处理器在诊断日志中记录分类、方法、脱敏路径、用户、请求号、状态与错误码，业务异常保留原有单号或数字主键，校验失败保留问题数量。详细提示和附加数据仍由原接口返回。业务审计与诊断记录分别核验，回归见 `test:round2-runtime`。
- 小满流式调用的 HTTP 握手成功只表示已开始传输。操作日志先留待确认记录，收到成功的 `done` 才记 200，收到 `error` 或失败终帧按实际错误码记账，缺少合法错误码时记 500。没有终帧便断开时保持待确认，核对业务回执后再决定后续动作。
- 调整路由挂载、终帧、日志分类或路径脱敏时，同时核查前端日志筛选、格式化和导出。不要用诊断路径反推单据 ID。
- 错误边界向 `POST /api/system/error-report` 上报页面位置时，省略查询词、会话和单据编号、服务器地址及本机安装路径。后台兼容旧客户端的完整地址。操作审计保留操作人、动作和结果，省略这一个入口的正文。错误消息、堆栈和页面标签仍可能带有业务信息，排障分享前须另行核对并脱敏。回归见 `test:oplog` 和 `frontend/src/lib/prelaunch-client.test.tsx`。

## 价格表整表编辑

`PUT /api/price-lists/:id/items` 接收完整商品集合。省略整行表示移除该商品，`items: []` 明确清空。合法重复商品取末行，`salePrice: 0` 是零价。给出商品却漏填价格、价格为空字符串或 `null` 时整批返回 400。旧调用方如用空价表示删除，须改为从集合中去掉该行。价表和商品编号只接受正的安全整数或对应十进制文本。售价接受非负数字或十进制文本，拒绝布尔、数组及按列精度舍入后越界的数值。

编号或价格有误时保留原集合，不生成成功回执或变更差异。修正后可使用原请求键重试。原请求成功时，同键同内容仍回放原结果，同键异内容仍冲突。覆盖和文件导入共用 `price-list-values.js` 的值域判定。两种入口的删除语义和失败范围不同。回归见 `tests/change-audit.test.js` 与 `tests/change-records.smoke.test.js`。

## 价格表明细导入

`POST /api/import/price-list-items` 是增量更新。导入时带稳定的 `X-Request-Key`，仍兼容 `Idempotency-Key` 和无键旧客户端。一份文件可写多张价表，动作是 `price-list.import`。在同一员工、动作和请求键下按原文件字节核对指纹。相同文件返回该次结果，不会覆盖之后的改价。重排、重新保存或改值后文件字节不同须重新确认并使用新键。无键请求无法识别旧提交。重试和新请求都需通过当前导入权限。

价格表 ID 是规范正整数。模板第二列为文本，CSV 直接读取原字符，因而商品编码 `0001`、`1` 和长数字保持区分。Excel 若已把编码转为数字或日期，不能凭显示格式猜回原编码，应查回原值后在文本列重填。三列均不接受公式，请粘贴为值。价格限非负十进制数，保留零价，拒绝空白、布尔值和超过 `DECIMAL(12,4)` 范围的值。忽略整行空白，报错仍使用原始行号。文件大小、工作表和单元格预算保持原限制。

同一价表和商品取末行。身份明确但末行价格无效时，该商品报错，不回退采用文件中较早的价格。非法行返回原因，合法行可入库。父表按主键升序加锁，与整表编辑串行。只读取文件涉及的商品及价格明细，明细与差异记录各按 100 条分批写入。整个导入批次、变更历史和成功回执在同一事务内完成，任一写入异常整批回滚。

每张实际变化的价表按数据库终值记录一次差异。受 `uk_document_operation_log` 约束，首个事件直接关联操作日志，其他事件在内部上下文保留操作日志编号。成功回执的数据区只保留成功行数、错误索引和原因类别。由获授权的原文件恢复逐行提示。回归见 `tests/change-audit.test.js` 和 `tests/backend-business-invariants.smoke.test.js`。

## 知识库编辑与经办人

知识库解析仅在 `fork` 返回子进程后占用并发名额。同步启动失败不会占位，启动后的异常与正常退出都由 `exit` 和 `close` 共用一次收尾。两次启动失败后仍能同时解析两个合法文件，第三个仍返回 `KB_PARSE_BUSY`。回归见 `tests/security-import-budget.test.js`。

按分类导入知识时，各条文档保留源文件名，扩展名沿用解析器确认的 `csv` 或 `xlsx`，统一小写。文件大小仍按每条正文的 UTF-8 字节数计算。此规则作用于新导入，历史记录不回填。

知识文档仅改正文或资料时，未传 `tags` 则在 SQL 内保留原 JSON 列，不把驱动解码的数组作为值列表绑定。显式传入空数组表示清空，传新列表时沿用现有清理和序列化规则。原 SQL NULL、数字样式和布尔样式的字符串标签都保留原类型。

新建、上传、导入、编辑、启停、删除和别名登记使用已认证请求的 `operatorId`、`operatorName`，兼容服务内原有的 `id`、`name`。修改文档仅更新最后经办人，不改创建人，也不补填历史未知归属。回归见 `tests/wave1-hardening-guards.test.js`。

## 小满会话与只读工具

自动标题只替换发起时的原始标题。内存和 MySQL 逐字核对，区分大小写。已改名则保留员工的新标题，未发起的精炼请求可以省略，已经返回的用量照常统计。自动标题失败不覆盖当前名称。能力列表每项只执行一次原有授权判断。

只读任务按能力、有效参数、结果和错误类别判断进展。相同组合连续四步、两组或三组循环三次、同一类错误连续三次或权限拒绝连续两次时，保留已完成部分并说明缺口。无效附加字段、语句变化与调用编号不能让循环续期。常规执行仍使用完整参数校验权限和缓存。写入预览与审批续跑不使用只读循环阈值，通用步数上限不变。详见[小满主调度与专业角色](xiaoman-coordinator.md)。

`math.calculate` 按输入数字的十进制表示求和、均值、比例与增长率，最后按指定位数四舍五入，零位有效。超出安全整数或无法准确输出指定位数时提示核对。金额写入、单据定价与财务计算不经过这项只读调整。

清理工具审计按原保留期和单批预算，从最早的过期记录开始读取。清理已软删会话时保留执行中及结果待核的提案。消息满批后才检查有无余量，删除父会话在同一条 SQL 内复核两类子记录。验证见 `test:agent`、`test:prelaunch-runtime` 和独立库 `smoke:audit-2026-12-02`。

## 小满业务写入

`agent/src/tools/domain-write.js` 按原顺序组装销售、采购、退货、仓库和费用工具，业务参数、预检、确认预览及写后回查留在同目录相应的 `domain-write-*.js`。共享文件负责仓库编号、错误、商品单位规则与写后核验。核验比对实际编号、双方已知单号和跳转目标。创建响应缺少有效标识时先查原请求，已保存而详情暂不可用时只重查原单。确认、权限与仓库复核、版本、并发及原键恢复仍由 `agent/src/policy.js` 统一处理。业务单据与库存写入仍须通过受控后端接口。验证见[小满接入与回归](verification-commands.md#小满接入与回归)。

## 资金操作回执

`GET /api/finance/accounts` 在列表顶层返回 `fundRequestVersion=1`，表示服务支持下述三项资金操作的回执。升级时先更新后端，再更新前端。旧服务执行过但未留回执的开户，需要人工核对账户和余额。升级后查询显示未找到记录，仍无法排除旧服务已经开户。

新版客户端对这三项写入发送 `{ fundRequestVersion: 1, payload: 原表单 }` 和非空 `X-Request-Key`。服务端先复核权限，拒绝缺少标识、未知版本或外层夹带其他字段的请求。解包后与旧版平铺表单共用字段校验和正文指纹。同一地址切换到旧服务时，外层缺少旧版表单的必填项，旧服务会在入账前拒绝。

本版 `opLogger` 对这三条 POST 和 `PUT /api/finance/accounts/:id` 仅记录操作者、动作、状态等元数据。无论是平铺、封装还是校验失败，`operation_logs.request_body` 均为空。旧服务的日志行为和历史记录不随页面升级而改变。

`POST /api/finance/accounts`、`/transfers` 和 `/other-transactions` 分别使用 `finance.account.create`、`finance.transfer.create`、`finance.other.create`。`finance-fund-request.js` 以用户、固定动作和 `X-Request-Key` 占键，成功回执带校验后正文按键排序的 SHA-256 摘要 `requestFingerprint`。同键正文不同返回 `409 FINANCE_REQUEST_MISMATCH`，原回执不变。升级前的裸动作成功记录仍回放，旧互转和收支按当时的 16 位创建指纹兼容，同键命中旧记录时不再写入。无键兼容旧客户端，无法保证重试去重。

业务写入和成功回执共用连接与事务。占键后明确拒绝时回退到保存点，仅提交失败回执后返回 `fundNotExecuted`。异常或提交结果不明时不提供此证明。`GET /api/system/request-status/:key` 对这三个动作复核原操作权限，可带 `requestFingerprint` 验证原结果。响应中 `fundRequestVersion=1` 表示本服务支持按原键核对和重试。时限沿用公共回执清理规则。

## 区域和打印用途

`GET /api/racks/areas` 返回范围内区域，`POST /api/racks/areas` 使用仓库、名称、启用状态及可选的区域 ID 新增或维护。区域名称在仓库内唯一。货架提交 `areaId`，旧端名称必须匹配已有区域。未分区仓允许空区域。原库位的 `zone` 继续用于编码，作业区域经货架解析。

`/api/print-jobs/:id` 的详情、重试和回执入口在权限中间件之后统一用 `validatePositiveIntParam` 校验任务编号。无效值返回 400 `INVALID_ID`，避免将非数字传给 SQL。

`POST /api/printers/bind-local` 从已认证的本机身份取得所属电脑。传入已有打印机 ID 时改绑同一记录。`PUT /api/printers/:id/uses` 一次替换这台设备在所属仓的用途。每个用途的 `areaIds=null` 代表动态覆盖全部区域，指定范围则使用非空、同仓、启用的 ID 数组。请求键按用户与资源绑定，正文摘要不一致拒绝重放。旧版解绑接口不允许清空多台设备的绑定。

旧版 `PUT /api/printer-bindings/:type` 仅传 `printerId` 时请求写入公司级默认。在锁定设备后按设备所属仓检查同用途配置。若该仓已配其他设备或限制了区域，返回 `409 PRINT_BINDING_MANAGED_BY_WAREHOUSE`，保留原有分配与公司级默认。未设仓内规则、或仓内只有该设备且覆盖所有区域时仍按原约定处理。限仓账号无权写公司级默认。

`printer_bindings` 使用唯一键 `uk_binding_slot(warehouse_id,print_type,binding_slot)`。生成列对仓内绑定取打印机 ID，对公司级默认取 0。`print_jobs.dispatch_batch` 只表示共同派发范围，不能代替单条任务幂等键。

迁移 348 按 346 的执行时间和旧占位记录订正仓内用途。先恢复被本仓停用机挡住的库存、商品条码、箱贴和面单公司默认，再按旧绑定补足库存机兼任的四种用途，最后迁入可确认的公司专机。核对来源及占位的打印机、绑定两者的 `updated_at`，迁入时保留绑定时间。客户端能力 `printerAreas` 要求 344、345、346、348 全部有成功回执，并通过原有结构检查。打印回执缺失不影响 PDA 能力。

编辑用途与重新绑定旧打印机时，新端携带 `expectedBinding`，包含原 `name`、`type`、`warehouseId`、`clientId` 和 `uses`。先核对现行权限并处理同键回执，再在原事务内核对加锁的打印机名称、类型、电脑、仓库及各用途区域集合。顺序不影响比较，`null` 代表全部区域。原配置变化返回 `409 PRINT_BINDING_CHANGED`，不覆盖或清空。旧请求不带该字段，保留原协议。区域覆盖、待打印任务、改绑权限校验继续执行。

## PDA 设备与能力契约

`pda-devices.schema.js` 提供创建、编辑和状态路由使用的 Zod 定义。创建的 `warehouseId` 必填，可选正整数或显式 `null`。编辑时省略表示保持不变。不限仓仍由服务层校验管理权和仓库范围。能力接口按 `system/client-capabilities.schema.js` 严格校验完整的协议 1 响应后才写缓存。

在根目录执行 `node scripts/generate-device-contracts.cjs` 生成两个请求和一个响应的 TypeScript 类型。生成器直接加载无数据库依赖的定义，仅支持这些对象使用的字段形式，遇到不支持的定义报错。字段长度、整数范围、权限和旧端兼容由运行时与契约用例保证。`--check` 只做逐字对照。

## 盘点作业回执

`POST /api/stockcheck` 有原键时按账号与固定动作 `stockcheck.create.v2` 串行。事务内对实际下发内容使用 `stableStringify` 和 SHA-256，成功结果含 `id`、`checkNo`、`status`、`warehouseId`、`requestFingerprint`。不因候选变化而改用另一个创建动作。同键异内容拒绝并提示先核对原单，仓库或原单不符时优先按范围和资源保护处理。无键内部调用保留原事务约定，不承诺重试幂等。

`GET /api/system/request-status/:key` 可用 `action=stockcheck.create` 查询当前账号的回执。新客户端同时传原 `warehouseId` 和 `requestFingerprint`。核对原单仓域和当前盘点创建或查看权限，核对回执绑定的实际资源、单号和原经办人。保留旧版正文指纹动作和裸动作的回查。不应仅凭统计数字或列表中出现一张单据判断原请求成功。

盘点的单据、明细、库位和盘盈记录路径编号在登录、权限与端别检查后使用 `validatePositiveIntParam` 校验，要求十进制安全正整数。错误编号返回 `400 INVALID_ID`，不能因数字转换而读写另一资源。已停用的 ERP 手填入口仍按旧约定返回 410。运行 `npm run dev:test-db -- smoke:inventory-pda-boundary` 检查详情、草稿、审批、落账和扫码等路径，保留 PDA 会话与 ERP 限制。

电脑用 `POST /api/stockcheck` 下发任务，草稿可移除明细、确认下发或通过 `POST /:id/cancel-draft` 取消。下发后只读。手填 `PUT /:id/items` 保留 410，不提供业务层手填函数。取消已下发的任务使用 PDA 专用的 `POST /:id/cancel`，不能复用草稿入口。草稿和已下发任务的取消请求分开记录回执。

`POST /:id/items/:itemId/refresh` 在本仓 PDA 提交 `expectedFormalVersion` 和 `X-Request-Key`，保留该商品的重盘回执。审批与驳回分别用 `approve-diff`、`reject-diff`，校验 `stockcheck.approve`、PDA 会话、当前作业仓和 `scan-items` 中的 `reviewVersion`。客户端提交 `expectedReviewVersion`，旧结果返回 409 `STOCKCHECK_REVIEW_CHANGED`。重复提交原请求仅返回原回执，不能影响下一轮审批。

`stockcheck.work-receipt.js` 按 `receiptContext.matchedAction` 识别 `stockcheck.scan`、`stockcheck.loc-scan`、`stockcheck.surplus`、`stockcheck.submit`、`stockcheck.refresh`、`stockcheck.approve`、`stockcheck.reject`、`stockcheck.cancel`、`stockcheck.cancel-draft`。成功回执必须有合法的盘点单归属，带单号动作与回执必须一致。扫码版本冲突或盘盈预检拒绝的回执只记录失败状态时，从资源动作取得原单号。查不到有效原单或动作与资源不一致返回 409 `STOCKCHECK_RECEIPT_INVALID`。原单查看权、仓库及设备的校验见[权限约定](finance-permission-time.md#盘点回执查看)。

`POST /api/stockcheck/:id/items/:itemId/surplus` 使用 `X-Request-Key` 和 `stockcheck.surplus.<盘点单ID>` 保存本人回执。正文指纹包含明细 ID、库位 ID、校验后归一化的数量和去除首尾空白的备注，空备注与省略等价。保留期内同键改内容返回 409 `STOCKCHECK_SURPLUS_REQUEST_CONFLICT`。旧端不带键仍可建标，但无法用回执防止重复登记。`GET /api/stockcheck/:id/scan-items` 的 `supportsSurplusReceipts: true` 表示当前服务端支持盘盈回执，新旧盘点单均返回该标记。

新版 PDA 的首次登记和原键重试都提交 `{ surplusRequestVersion: 1, payload: { locationId, qty, remark? } }`，请求键去除首尾空白后须为 1 至 80 个字符。旧服务找不到顶层库位和数量，会在建标前拒绝。新服务拒绝未知版本、混合格式及多余字段。旧客户端仍可使用原平铺字段。两种格式解包后共用字段校验、回执指纹和返回结构。旧服务已受理的平铺请求可能没有回执，升级后查无记录不能据此重发。

## 事务边界的选择

PDA 销退收货、质检和上架用 `withTransaction` 包裹原业务调用。借连接失败和事务错误一次交给异常处理器，回滚失败仍保留首错。提交和归还连接后才做履约通知和响应。响应写入失败不得再次回滚。已退役的管理员上架入口保留 410 拒绝，不提供执行服务。验证见 `test:tx-lock-order`、`test:inventory-pda-boundary`。

客户常用地址写入按客户串行。新增在同一事务里先锁有效客户，再检查现有 30 条上限并写入。修改、设默认和删除只用预读定位客户，先锁客户，再复核地址仍有效且属于该客户，最后修改默认标记和目标记录。地址已删除应返回 404，不能先移除另一个默认地址。用 `npm run dev:test-db -- smoke:security-scan-remediation` 复验同一客户竞争最后一个位置及并发删除。

| 调用方式 | 所有权与验证 |
|---|---|
| 普通事务 | `utils/tx.js` 的 `withTransaction` 负责一次借连接、提交或回滚及释放。试点 `pda-devices.service.js` 的 `setStatus` 保留预读，在同一连接锁行后复核仓库、写状态、按需吊销并读取返回值。重复停用也必须吊销，不用更新行数判断存在性。 |
| 会话锁覆盖整个事务 | 新增打印模板先借出专用连接并取得本库会话锁，再以 `runTransactionOnConnection` 执行一次完整事务。调用方负责在提交或回滚后解锁，再将连接归还池中。无法确认会话锁状态时销毁连接。不得对已有事务的连接调用此入口。 |
| 上层传入连接 | 下层复用 `conn`，不另开、提交、回滚或释放外层事务。传入 `withTransaction(fn, { conn })` 时只执行回调。 |
| 幂等回放 | 先检查当前权限和原资源范围，再读取本单回执。保留既有回放分支的锁释放顺序，普通事务包装不能替代回执协议。 |
| 保存特定失败回执 | 盘点 `rollbackScan` 遇版本冲突，或盘盈登记首次占键后在建箱前被业务校验明确拒绝，退回保存点，仅提交失败回执。其余失败整笔回滚。 |
| 提交后通知 | `commitFulfillment` 自己提交后才通知，保留原有补扫。不得再次提交或把通知失败当作业务失败。 |

## PDA 共用设备与单仓会话

`POST /api/pda-devices` 必须显式提供 `warehouseId`。正整数表示固定仓，`null` 表示不限仓作业。编辑时省略该字段保留原配置。历史设备的空仓配置沿用共用设备语义，旧的空仓会话须重新换票。

`POST /api/pda/sessions` 校验设备凭据后按账号范围确定作业仓。共用设备仅提供未删除且启用的仓库。未传 `warehouse_id` 时，只有一个可用仓就自动签发，多仓返回 `409 PDA_WAREHOUSE_SELECTION_REQUIRED` 和 `data.warehouse_options`，不发票。选仓和切仓传正整数 `warehouse_id`。没有可用仓或选项已失效时返回 `403 PDA_WAREHOUSE_UNAVAILABLE` 和当前可选列表。固定仓设备拒绝指定其他仓库。

成功时 `warehouse_id` 是本次会话的唯一作业仓，共用设备同时返回 `warehouse_options`。`POST /api/pda/sessions/renew` 沿用原会话仓，在轮换票据前核对登录账号的当前仓库范围。固定仓撤权返回 `403 WAREHOUSE_SCOPE_DENIED`，共用设备的失效作业仓由会话校验拒绝。作业接口只认中间件校验过的会话仓，沿用原有的权限与单据仓校验。

创建和续期在取得设备锁后，使用同一事务共享锁读取账号及仓库授权，取请求鉴权时和当前范围的交集。等待设备锁期间已生效的撤权会阻止签发，新增授权由下次请求使用。

双端共享接口使用 `pdaSessionOptional()`。登录令牌的 `clientType` 为 `pda`、`X-Client` 去除首尾空白并转小写后为 `pda`、携带非空 `X-PDA-Session`，任一条件成立均校验设备票据。PDA 登录刷新后仍受此约束，缺票返回 `403 PDA_SESSION_REQUIRED`。盘点、库位、货架的列表与详情和启用货架列表按账号范围与作业仓的交集读取，ERP 正常登录仍按账号范围读取。

## 删除已停用的 PDA

迁移 `343_pda_device_soft_delete.sql` 为 `pda_devices` 幂等增加可空的 `deleted_at`，保留原设备码、作业记录和会话外键。报废与删除各自独立。已删除设备从列表、总数和详情中排除，不能编辑、启用、重置密钥、换票或续期。

`DELETE /api/pda-devices/:id` 要求设备管理权限和长度不超过 80 的非空 `X-Request-Key`。锁定设备后先核对仓库范围，再按 `pdaDevice.delete.<设备ID>` 回放本人原回执。新请求仅允许 `disabled`，其他状态返回 `409 PDA_DEVICE_NOT_DISABLED`，设备不存在或已删除返回 404。写入删除时间、吊销会话和保存回执使用同一事务。查询回执按实际命中的设备重新校验权限与仓库范围。

## PDA 数量输入所需的商品设置

`GET /api/inventory/containers/barcode/:barcode` 的容器信息与 `GET /api/import/stock-batches` 系列返回的批次明细项提供 `allowDecimalQty`，来自 `product_items.allow_decimal_qty`。值为 `false` 时只允许整数，为 `true` 时允许两位小数。未关联到设置时返回 `null`。期初明细按已授权的批次 ID 查询并左连接商品，保留历史明细。该字段用于前端选择键盘和提示，仓库范围、执行权限、库存写入校验及正式版本计算沿用原逻辑。

## 出库扫码和岗位校验

`POST /api/scan-logs` 同时要求 `scan.log.create` 和 `warehouse.task.pick`，`POST /api/scan-logs/check` 同时要求 `scan.log.create` 和 `warehouse.task.check`。`PUT /api/warehouse-tasks/:id/ready` 只接受拣货执行权限。系统管理员沿用全权限规则。登录和 `/auth/me` 返回 `roleCode` 及过滤后的权限。岗位隔离规则见 [权限约定](finance-permission-time.md)。

## 2026-12-12 PDA 归还明细的展示字段

- `getCancelReturnDetail` 的 `containers[]` 补充 `productCode` 和 `unit`。品号来自已关联的 `product_items.code`，单位取当前归还容器的 `inventory_containers.unit`。普通容器沿用 `qty`，套内配件沿用 `quantitySource=active_pick`、`taskReturnQty` 与 `remainingQty`，三者含义不变。
- `getAdjustmentDetail` 的 `items[].containerReturns[]` 补充来源容器的 `unit`，数量仍取归还明细的 `qty`。两个接口复用已有连接与任务仓库范围校验，字段缺失返回 `null`。不换算数量，不增加查库次数、写入或迁移。回归见 `tests/change-handoff.test.js`。

## 2026-12-04 公司信息配置白名单与个人资料/头像接口

- **迁移 `313_enrich_company_settings_and_default_warehouse.sql`**：幂等 `INSERT IGNORE` 补齐 13 项企业资料（`company_name`、`company_short_name`、`company_tax_no`、`company_legal_person`、`company_contact`、`company_phone`、`company_email`、`company_website`、`company_address`、`company_bank_name`、`company_bank_account`、`company_intro`、`company_invoice_note`）、`default_warehouse`（`type='warehouse'`）及 `price_rate_a/b/c/d`；历史 `code_prefix_*` 行留在库内，保障 `codeGenerator.js` 连续取号不受影响。
- **`settings.service.js` 显式托管白名单**：`getAll()` 只返回受托管的公司资料、Logo 元数据与 `default_warehouse` / `price_rate_*`（对外屏蔽 `code_prefix_*`、`low_stock_threshold`、`inbound_*_timeout_*`、`purchase_approval_threshold`）；`updateMany()` 静默忽略已停用旧键、拒绝未知键与 `image`/`timestamp` 独立键，并校验 `company_email` 格式、`price_rate_*`（`0..1000`）与活跃 `default_warehouse`。
- **迁移 `314_enrich_user_profile_and_avatar.sql` 与个人资料/头像接口**：幂等为 `sys_users` 增加 `phone`、`email`、`job_title`、`bio`、`avatar_data MEDIUMTEXT`、`avatar_updated_at VARCHAR(20)`；在 `users.routes.js` 新增 `PUT /users/me`（strict Zod 仅允许 `realName`/`phone`/`email`/`jobTitle`/`bio`，拒绝 `roleId`/`isActive`/`allowSelfApprove`/`username`/`departmentId` 提权字段）、`GET /users/me/avatar`（私有缓存图片流）、`POST /users/me/avatar`（2MB 内仅 PNG/JPEG/WebP 且经 `utils/imageUpload.js` 魔数校验，禁止 SVG）与 `DELETE /users/me/avatar`；登录与 `/auth/me` 同步返回 `hasAvatar` 与 `avatarUpdatedAt`。回归测试见 `tests/settings-and-profile.test.js`。
- **发货清单（装箱单）与 Excel 导出**共用 `backend/src/modules/sale/sale.packing-list.js`。`GET /api/sale/:id/packing-list` 和 `GET /api/export/sale/:id/packing-list` 均要求 `sale.order.view`。整单校验全部仓库，指定 `taskId` 校验该批仓库，只返回可见范围内的数据，不含单价、成本和金额。待出库及已出库任务（`warehouse_tasks.status IN (6, 7)`）仅列已封箱的箱子（`packages.status = 2`），按出库顺序编排批次号。同箱按 `(package_id, product_id)` 合并分次装入的数量，跨箱分开列出，不生成跨箱对照表。未发货明细扣除已出库数量和选中批次内已封箱待出库的数量。回归见 `tests/sale-packing-list.test.js`。

## 2026-11-30 小满习惯契约、SSE 心跳与 PDA 心跳节流

- `loadPromptContextForActor` 保留 `memoryItems`（供 Prompt 使用的文本摘要）的同时返回 `structuredMemories`（启用且未越仓的原始对象数组），`agent/src/habits-apply.js` 优先消费 `structuredMemories`，确保默认仓与客户/商品简称自动生效。
- `graphRepeatSaleOrder` 读取客户画像 `lastOrder.items` 时使用 `Number(it.qty ?? it.quantity)` 并按当前仓库范围校验复用 `lastOrder.warehouseId`。
- `/api/assistant/chat-stream` 每 15s 发送 `: ping\n\n` SSE 心跳并监听 `res.on('close')` 清理定时器，避免弱网或中间反代空闲断流。
- `pdaSession.js` 对 `last_seen_at` 展示字段按 `(sessionId, deviceId)` 做 30s 内存节流并并行更新两张表，不改变设备停用、会话吊销或换仓即时拒绝规则。
- **Wave 2 数据库与查询防抖（2026-11-30）**：`fulfillment.worker.js` 先无锁读快照比对履约事项差异，无变化直接跳过不加主表 `FOR UPDATE` 行锁；`notifications.service.js` 并行发查并改写 `DATE_SUB` 走索引、非测试环境加 30s 响应缓存与 5m 呆滞库存缓存；`scheduler.js` 的 `stock-drift-check` 前置校验 Webhook 与当日去重；`inventory.service.getAvailabilityByProducts` 子查询补 `AND product_id IN (?)`；`purchase.service.findAll` 改两段式批量聚合；`sale.service.findById` 明细聚合下推 `WHERE order_id = ?`；`warehouse-tasks.query.js` 限定本任务包裹 ID 查打印记录；`dashboard.service.getSummary` 三次库存扫描合并为一次；`reports.query.js` 对账去冗余 COUNT 且 `type=2` 跳过 `inbound_tasks` 关联、待办低于进价收敛近 90 天；`search.service.js` 限制并发至 4 路防连接池打满；`opLogger.js` 无需写 `document_operation_events` 时省去独立事务包装；`errorHandler.js` 将 MySQL 死锁/锁超时映射为 409/503 重试提示。
- **Wave 3 小满并行化与能力扩展（2026-11-30）**：`reports.profile.js` 客户/供应商画像独立统计改为 `Promise.all` 并支持 `skipLastOrder`/`skipReturnSummary`；`order-check.service.js` 启用轻量画像 + 60s 主体缓存并在 `entity-notes` 变更时主动失效；`agent/src/planner.js` 与 `agent/src/agent.js` 并行化多工具/多仓查库/多行销售预览取价，规划器新增接入既有 7 个 L1 只读工具与 `logistics.track`、`transfer.list`、`stockcheck.list` 三个只读工具，并在规划器无任务回复中返回 `detachTask: true, keepReferences: true`。

## 小满续办、库存和 Flow 回执

模型输入估算超过配置预算的 85% 时，小满可以精简当轮 `master.list` 返回的已截断商品预览。已读完的商品行直接作为 JSON 数据传递，未读完的原文保留在 `_previewTail` 中，不计为另一行。仅在逐字还原一致且确实缩短时使用。预留空间供后续详细参数、字段编号及输出使用。授权裁剪、工具原始记录、重复读取、提案和摘要触发方式保持原样。预算按字符估算，不能据此保证服务端实际分词数。回归见 `agent/test/v2-security-and-policy.test.js`。

现行小满 2.0 使用 `runtime.js`、`loop.js` 和 `policy.js`。每轮按最新账号、权限和仓库检查可见内容。上下文压缩后保留当前可见的待核对与迟到结果。同一轮相同只读调用可共用成功结果，失败、不同参数、授权变化及新一轮均不得沿用旧结果。写操作按每张提案分别核对。断网、服务排空或旧回执矛盾时禁止根据模型的回复直接补写。下列旧任务图接口与拆分计划只用于历史追溯。

从聊天引用以前的任务时，先以当前员工和仓库范围调用 `assertTaskAccess`，再读取单号、批次、行仓及历史结果。权限变化后可由员工给出完整单号，以当前来源另查。交接卡刷新保留曾展示的来源权限、办理权限和仓库范围。规则和模型开销售草稿都用原话逐行核对商品、数量与明示单位，无法配对时请员工补充。

`GET /api/inventory/stock` 支持可选的 `productIds`，传入逗号分隔的 1 至 100 个正整数，配合 `warehouseId` 或当前用户范围。列表和总数应用相同的商品与仓库条件。小满先查到具体商品，再批量读这些商品的库存。Flow 回执只在服务明确返回 `not_found` 时当作缺失。原请求仍在处理、响应不可解析或返回冲突时，保留原请求键并提示核对。

### 旧版小满按业务图拆分计划（历史）

| 顺序 | 模块边界 | 迁移时验证 |
|---|---|---|
| 1 | 提取库存查询与销售草稿，分别封装库位读取和建单预览，保留现有工具、来源检查与任务仓库范围 | 同轮、续办、改仓、单位、分页及规则与模型对照 |
| 2 | 将销售交接与占库的试算、确认、回执恢复移至各自业务模块，通过同一授权检查读取任务 | 撤权、释放批次、原单状态变化、原键恢复和冷启动 |
| 3 | 将收款与核销、退货与月结、补货与采购、简报与工作台分别迁移，保留已保存的图名及状态标识 | 跨期、金额分、分次核销、有限范围角色的记录恢复 |
| 4 | `agent.js` 只负责消息来源、路由、授权、任务互斥及分派；各模块导出已有试算、确认或恢复入口 | 每次迁移运行 `npm run test:agent`，比较相同输入的工具调用、回执、状态及可见字段 |

## ERP 与小满写接口契约

销售草稿、收款登记和核销的公共契约以正式 Express 路由的请求校验和回执字段为准。前端 Vitest 通过 ERP API 封装和小满客户端向同一回环测试服务发请求，复用正式路由、校验、控制器和回执逻辑。离线夹具核对缺项拒绝、请求键、资源身份和响应字段。`smoke:go-live-owned` 继续用独占 MySQL 验证两种客户端请求的同键回放，以及销售单、收款流水和核销明细的唯一性。

已有收款单的 `POST /api/payments/receipts/:id/settle` 支持可选的 `expectedAllocation`。它携带原客户编号、收款单号、当前已核销和余款的整数分，以及各现结应收的稳定账款编号、销售单身份和当前金额。调用方须传稳定的请求键，目标必须与实际分配逐笔对应；事务在原行锁内复核，失效时以 `409 RECEIPT_ALLOCATION_PREVIEW_CONFLICT` 整批回滚。成功同键重放返回原回执。核销记账沿原期间、单位及权限规则。

客户月结核销可在 `expectedAllocation` 一并携带 `statement` 和按老账顺序排列的完整成员快照。提交正文指向同一张已确认对账单。事务依次核对原收款单、原对账单确认时间和抬头、全部成员的身份、状态和金额，以及当前的核销顺序。锁序沿账套、收款单、对账单、账款，账款按编号获取锁，分配按原创建时间和编号执行。即使被改变的明细在本次金额覆盖之外，也整笔返回冲突。成功回执逐条标记原对账单编号字段 `statementId`。

`GET /api/payments/statements/:id?trace=1` 沿 `payment.view` 读取客户月结详情。同一只读快照提供存储抬头、当前账款、销售单和客户来源、真实分录及关联收款头额。正式收款单详情在已关联的分录上返回 `statementId`，供两张原单交叉核对。

小满核销预览可带 `receiptBalanceBeforeCents` 和月结专用的 `statementBalanceBeforeCents`。它们来自原收款和对账快照，按整数分展示，和既有逐单应收余额一起用于确认前比较。两段登记的第二张卡从回查的收款单取得余款。原销售单链接只使用账款来源提供的稳定 `orderId`。历史任务缺少上述字段时按已有快照显示，提交仍由原版本及原事务复核。

原销售应收的 `entries?trace=1` 同时携带分录的对账单编号。对账列表及汇总导出支持精确 `recordId` 成员筛选。退款列表支持按完整 `saleOrderNo` 过滤，详情 `trace=1` 在同一只读快照核原销售整单范围、退款业务日期及同退款编号、出账方向、账户一致的资金流水。

`POST /api/refunds/:id/execute` 的可选 `expectedPreview` 绑定原退款单、退款账户和日期、原销售应收、金额以及可见月结单快照。调用须使用原请求键。正式路径先复核仓库范围，再查同键回执，然后在原退款、账户、对账单和应收锁内复核；不一致以 `409 REFUND_PREVIEW_CONFLICT` 结束事务。跨期补录沿原审批合同，原退款回执动作仍为 `refund.execute.<id>`。

## 销售列表和状态统计

`GET /api/sale` 的销售列表、分页总数和状态分布共用同一基础筛选，只查询未删除订单，同时应用商品、经办人、日期、整单仓库范围和待处理等条件。列表和分页总数再应用当前选定状态，状态分布用于同时显示可切换的各个状态。分页先取订单，再批量读取本页商品数量汇总和待处理提示。总数和状态分布只读取订单及其筛选所需的数据。

## 2026-11-13 单据操作记录标题

授权通过后，单据历史读取按已留存的 `operation_log_id` 关联操作日志。套内配件需求预览、发起出库、收货提交和分配分拣格按同类型、同单据的成功请求路径显示。关联仓库任务的请求仍按原任务集合分批查询。接口返回原留存的操作人和时间，路径与请求正文留在服务端。

滞销提醒沿用有效在库的商品与仓库组合及当前仓库范围，正文说明从未出库或距最近出库超过通知阈值两种情形。库存报表可另选仓库、关键字和滞销天数，且要求商品、仓库均未删除，通知计数与报表行数各按实际条件理解。

## 2026-11-13 分拣交接查询

`GET /api/sorting-bins/scan` 的可选 `taskId` 是普通商品码精确、模糊查询的限定条件，须为正安全整数，与仓库范围同时生效。取货码仍先按当前有效取货归属解析。实际分拣确认沿原服务端任务、格号、权限和数量校验。

## 2026-11-13 已应用条件的列表导出

通用导出和分域导出共用 `export.format.js` 的日期戳与载荷构造，沿用北京时间、行数上限和长字段换行。各业务入口仍负责列表条件、范围和快照。

采购与销售明细报表的汇总、排行、趋势和明细导出共用当前连接上的同一只读快照。先核对总数，超过 `EXPORT_MAX_ROWS` 即拒绝。明细与汇总行数不符时不生成文件。先释放数据库连接，再生成工作簿。筛选已取消订单时标题也应标明已取消。

采销明细查询和导出接受单边日期，拒绝不存在的日历日、格式错误和颠倒的区间。经营总览中的客户和供应商榜单各取前 20 项，双击客户按原客户编号联查，避免同名前缀匹配。PDA 绩效按北京日历日展示。回归见 `tests/reports-date-scope-bindings.test.js`、`tests/export-xlsx.test.js` 和 `frontend/src/pages/reports/index.query.test.tsx`。

采购导出沿既有仓库范围、经办人编号和逾期判定，旧经办人名称筛选仍可用。出入库流水导出同时使用仓库范围、类型、商品、仓库和创建日期。费用报销导出把最小、最大金额交给原费用查询，继续沿金额校验和账套权限。单边日期只加入已选的时间边界。

## 采购申请退役

该变更随 v0.14.2 发布。[版本说明](release-notes/0.14.2.md)

采购申请功能已从运行时代码移除：页面、菜单、路由、专用 API、权限定义、状态机、搜索及审批配置/待办不再提供。补货建议保留查看与供给解释；采购计划仍可转采购订单草稿，采购订单可独立创建并沿原收货与审批流程执行。

历史采购申请表、记录、审批实例、操作日志、旧迁移和原采购订单来源字段保持原样，不新增删表或回填。旧审批配置不列出且直链拒绝读改删；旧申请回执拒绝返回；退役申请余量不再算采购需求覆盖。历史审计文档中的申请流程描述仅代表当时实现，不能作为现行操作指南。小满源码及工具目录已核查，没有采购申请专用工具或提示入口；通用API访问仍受现行正式路由约束。


### 2026-10-26 小满正式入口

`/api/assistant` 与原后端同进程，复用全局 CORS、限流、并发及 drain；在全局大正文解析前挂载，先当前 `authMiddleware` 与仪表盘/报表任一查看权限，再解析最多32KiB的非压缩JSON。写路由仍显式挂入口权限；业务图另按实际工具权限和当前仓库范围执行，不能从入口查看权推导开单或资金权限。

routes/controller/service 分工及统一 `successResponse` / `AppError` 信封保持；当前 actor 只取认证中间件查得的 `req.user`，不信正文或历史权限。共享运行时不监听端口，FlowClient 固定访问当前后端监听端口的回环正式API，不使用请求 Host 或外部 Flow URL。Docker 内运行源码固定路径 `/opt/flowcube-agent`，任务目录来自后端私有持久卷；损坏历史文件须保留并显式拒绝，不能从空集合继续覆盖。模型凭据仅后端环境注入，不返回前端或持久任务，不写入源码、日志、示例和构建变量。

小满按客户名查应收台账时先核 `payment.view`、`dashboard.view` 和 `customer.view`，再调全局搜索和台账接口。搜索会按客户权限过滤结果，缺权限时直接指出该权限。回看旧台账任务重复核对相同权限；正式客户往来与台账接口继续沿各自原有路由授权。

仓库卡点按三个实际接口的查看权限筛选来源，依次为 `warehouse.task.view`、`warehouse.task.assign` 和 `inbound.order.view`。仅收货查看的账号可读取收货段。旧卡片回看复核所用权限及仓库范围。补货建议先核 `report.view` 与 `warehouse.view`，缺权限时在读取仓库清单之前给出提示。

销售草稿追问在同一任务里逐行保留客户、商品和已经明确的数量。唯一缺量的行可用「两个」补齐，没有明确商品或多行都缺量时请补商品与对应数量，范围数量等到用户给出确定值才试算。货号和门店名中的数字保留在原字段。库存查询只说仓库时可以在原任务补商品，再按当前授权校验指定仓库。

小满先识别转发来源，再处理意图和原任务。可识别的转发中，只有闭合引号外明确写为「我的要求」的指令可触发已支持的只读查询或销售草稿资料提取。引用文本不交给意图模型，纯转发不调用业务接口、不修改当前任务，也不能提交候选选择。对库存商品错字及分店简称得到的相近候选，选择时按原词重查并复核当前权限及仓库范围。

对待确认的销售草稿明确更正客户、商品或数量时复用原任务及锁，重读价格、数量规则和库存。原仓库保留，库存条件草稿换商品须重新查库。有明确单位的数量更正按商品固定单位复核。重算后的确认必须带当前版本，旧版本和省略版本返回 409。明确换话题时新消息单独处理。如未生成新任务，回复可带 `detachTask: true` 供客户端收起当前卡片。最近记录里的原任务仍可按权限继续。回归由 `npm run test:agent` 运行。

识别转发后，小满可在已知默认单号范围内规范完整日期流水的全角字符和内部横向空白。精确查询保留业务前缀、编号分隔符与原流水位。日期后确认为金额或数量的数字、换行后的数字和未能确定的尾号保留原输入。闭合引用外的本人只读查询进入同一鉴权和业务读取入口。

小满 `/chat` 可带工作区的 `previousTaskId`。歧义回复带 `detachTask` 和 `keepReferences` 时，客户端收起卡片，将暂存的当前编号作为 `referenceTaskId` 发送。该编号只供有明确指代的消息使用。读取相应记录时复核本人、当前权限、仓库范围及单据类型。有明确单号时也核对单号一致。候选顺序绑定服务端返回的 `candidateKey`、任务及候选字段，按序号选择须带当前键，再按稳定候选 ID 复查。带键的候选按钮也验证版本。口头确认无法触发业务写入。

小满的复合查询按原句顺序执行最多三个已支持的只读步骤。每次完成一个步骤就持久化进度，后续失败或需要候选时暂停。回看与续办逐项复核已经展示的子任务及当前候选所需查看权限和仓库范围，已完成结果沿原查询时点保留。

销售交接识别沿用对话入口的 4000 字符上限。动作前缀从左到右逐词消费，一次识别结果复用于原单追问和办理指引。

小满销售交接按完整销售单号读取正式销售详情及履约事项、仓库任务列表和客户往来应收列表。三路分别使用当前 `sale.order.view`、`warehouse.task.view` 和 `payment.view`，复用各接口的既有范围，另核对销售头仓、行仓及仓库任务仓。列表候选按完整单号等值匹配，独立来源对应的销售单 ID 须一致。仓库响应通过 `adjustmentPending` 布尔字段表达改单挂起。交接按白名单字段生成，原履约备注和跳转地址不参与回复。旧交接快照重复核对本人、已用权限和仓库范围。接续占库复用原 B2 预览及确认版本。

已完成交接从最近记录恢复时，`GET /tasks` 或详情提供原单标识和 `reviewRequired`。前端使用同一任务的 `/resume` 取得最新结果。原单号、稳定销售身份和关联追查目标一致时，成功复核更新同一任务。暂时读不到或发现身份冲突时返回待复核说明。本人历史和跨账号业务查询分别鉴权。系统只对同一原单和追查目标的交接记录去重。只读交接的 `/confirm` 返回 409。


销售履约详情的 `activeIssueKinds` 提供当前正式检测命中的种类，覆盖尚待后台登记的异常。异常接续按同一销售单号和已核实的销售单 ID 重读来源。当前卡点使同一账号的原待确认占库卡失效。卡点解除后，未提交的原 B2 任务可沿原请求键更新预览版本。交接占库确认需要新版本并再次核实原单、权限、履约和占库指纹。同一个任务已经提交且结果待核时按原回执恢复。业务写入口沿原事务和幂等规则。

销售关联追查复用正式销售和仓库任务的只读接口。销售退货列表可按完整 `saleOrderNo` 经稳定销售 ID 等值关联，继续应用原退货范围。历史退货缺单号快照时，从已关联销售单补读。退货详情 `trace=1` 核对对应完成任务的执行事件以展示实际冲减。应收分录 `trace=1` 提供账款和收款单标识，再与原收款详情中的分录 ID、销售 ID、单号及金额交叉核对。权限和仓库范围分别沿各业务入口执行。查询失败、来源冲突和有界取数均明确提示核对范围。


小满跨月查询的退货详情 `trace=1` 读取同一执行事件的发生日期及凭证日期依据。收款详情 `trace=1` 仅在原客户收款单、资金账户和方向唯一匹配时返回资金流水来源 ID。退款详情提供原退款业务期、当前结账状态及精确出账来源。凭证按公司、来源类型、完整单号及来源 ID 匹配，后续有效版本使用根凭证 ID 核对。

退款补录列表支持等值 `bizId`、`applicationNo`、`requestKey`，仍沿账套和申请人本人范围。审批及重试可带 `expected`，锁定原申请后核对退款、销售、日期、金额、申请人及审批阶段。申请模式带小满的 `expectedPreview` 时在退款锁内核对闭期、原账户与账款状态。原业务期间开放时停办申请。同一退款行串行校验当前申请与原键，审批持申请行锁时再锁原退款单，退款路径查询在办申请使用一致性读。

`POST /api/assistant/tasks/:id/resume` 和对话里的「继续原任务」共用原任务锁和当前鉴权。对复合查询推进第一个未完成步骤。对确认后结果未知的业务任务，按原请求键和领域 action 查询原回执并复核详情。回执或详情暂不可用时继续保留原任务。对仍待确认的预览只返回核对信息，写入仍由 `/confirm` 显式发起。

`POST /api/assistant/chat` 接受可选 `conversationId`，由客户端新开对话时提供，旧客户端可由运行时分配。已有本人任务优先使用其会话编号。日志关联键还绑定当次认证身份，会话编号没有授权语义。确认、续办和草稿操作沿现行任务鉴权与原版本校验，私有会话日志的写入结果不参与业务回执判断。

小满的同单占库先按本人、完整销售单号和稳定原单 ID 找回当前任务。提交结果不明时先查当前原单身份及范围，再按本人原请求键和实际销售动作查回执。单据当前已占库或出库是进度事实。只有对应原请求的成功回执能确认本人那次提交。写入响应的 408、传输失败或正文无法读取时继续保留原请求。锁内拒绝旧指纹后，按当前原单重新核对，只有未办且仍可办的动作才生成原任务的新预览。

新占库的成功回执在原事务保存对应占库事件 ID。请求状态查询在整单仓库授权后验证事件仍属于同一销售单。旧空回执继续识别为历史成功。占库提交和写重放沿原响应。全量和部分释放在当次销售事件记录逐行释放量；续办使用原事件和后续事件解释当前占用。确认过的原任务继续沿原请求，不对后续占库重新发原键。明确重办时，先查当前履约、权限和行仓，按原单建立独立预览及请求。

占库与释放事件保存各次实际行量及行仓。两类补办采用正式业务记录及本人成功回执的事务内关联。占库提交可带 `releaseEventId` 和逐行本次量。销售详情按当前可见行仓给出原释放批次及逐次补占证据，历史不可见仓数量不返回。收款核销的 `expectedAllocation.reversalEntryId` 可绑定同一收款单、同一现结应收的一笔冲回，收款详情给出各次核验成功的补核销及该批剩余。接口只返回可见业务证据，原请求键和跨账号任务保持本人查询。已有回执缺失、错配或可能归属多批时暂不确认该批余量。 同事务业务事件可唯一绑定原批及真实行量或分录金额时，回执缺失、待定或金额错配只影响该批。业务事件无法建立可靠归属时，待核扩展至可能受影响的原批。合规格式的同一动作回执指向其他原批时，两批均暂停。各批已核实补办量仍可展示，存疑量保留在业务记录对照中，不能充当已核验量。锁内预览核验按同一口径执行。

补占确认携带最近占库或释放事件编号及业务指纹，补核销携带原收款分录版本和金额快照。正式事务在原锁序内核对当前版本、各次成功回执和原批剩余。即使数量或余额未变，原批证据变化也会导致 409。不同同事可以按同一批次分别预览和提交，每次沿本人请求键确认。有效回执重放沿原结果。回执到期或旧记录没有批次关联时，保留已证实的分录和事件，只请核对存疑凭据。

对话里打开或核对某一批时，小满在原单身份下保留实际释放事件或冲回分录编号。列表展示的批次序号只用选定时的映射。接续「刚才那批」先按稳定身份复核，批次已办完或无法核实时保持原指向。「把剩下的补了」优先沿当前已明确的批次，未指定批时用唯一能核实且仍有余量的批次试算；同时有多个可办批时只问要选哪批。明确「先补能核实的」可在同一原单上另选已核实批次，即使该账号另一个有明确批次的请求尚待回执。缺少批次绑定的结果未知请求仍先恢复原请求。原卡失效后重新预览仍绑定同批和当前余额，并沿本人权限和确认版本。

销售批次和现结冲回批次的详情各给出 `proofVersion`，绑定本批当前原业务凭据、逐次已核验回执与待核状态。新补占提交用 `releaseProofVersion`，新补核销用 `expectedAllocation.reversalProofVersion`。原写事务沿既有锁序读取当前事件、分录和回执，即使余额或库存量未变，证据版本变化或缺少版本也会拒绝旧卡。原请求同键回放继续核对原批和原载荷。

回执补齐、更正或改归后，通过原单稳定事件或分录编号比较前后归属，当前逐批进度包括同事期间的成功办理。原请求已提交且回执现归另一批时，只有正式业务记录和本人成功回执共同证明同一原效果，才恢复为已办结。改归后的续办需要明确指向，原任务保持原预览与原请求键。小满没有回执改写入口。 同一回执再次更正时，保留同一原回执已观察到的归属和待核状态。改回曾核实的批次时说明上次归属及现归批次，逐批余量始终从当前正式证据重算。报告撤回与正式记录冲突时只要求核对该笔。

迁移 301 在操作回执、销售事件及账款事件加入单调的证据修订号。状态、归属或证据内容改出再改回时，即使时间戳、库存或余额一致，旧卡绑定的证据版本也会失效。三个 BEFORE UPDATE 触发器随原记录原子变更。严格 Schema 对账检查列定义和对应触发器，旧记录从 0 继续递增。

批次详情用 `issues` 逐笔列出所有待核事件或分录，保留 `issue` 为首条供已有调用判断是否可办。回执候选关联先核同一原单、正式事件或分录与成功回执，再计算批次量。存疑项暂停涉及批次的余量确认。与疑点无关的有效同事办理仍计入已补。补办早于所指原批次、或多笔匹配回执合计超出原批额度时，相关回执单列待核。修订号只比较同一条记录，不能互相推导多笔更正的全局先后。批次版本绑定全部当前疑点。已核实办理另有自己的证据版本，用于在对话中持续核对该笔，即使同批其他证据已变化。

交叉更正后部分核清时，小满在同一原单下分别保留已核清回执的指向和当前讨论的待核回执。续办时按实时批次详情重新核实该回执及本批余量，计入同事期间的新成功办理。已补完时逐批报告结果及仍待核的具体回执。明确按已核清批次续办时，已补完或再次待核都保持原指向；「先补能核实的」可另选独立可办批次。库存和核销仍用原事务校验当前证据版本。

回执改归后若同一释放明细或现结冲回合计超额，详情的容量疑点带实际超出量和涉事回执编号。正式事件修订号为 0、同事务从待定完成的回执修订号为 1 时，该配对可作为原始办理依据。销售还要求原释放证据未更正。能证明这些办理自身在额度内时，保留已核实的原办理，另列后续修订或无法证明原始归属的回执。多笔仍无法区分时按合计标明共同待核，不按事件编号或修订号排序分配额度。`confirmedRemaining` 和 `confirmedOpen` 仅用于说明按已核实办理计算的余量。真正可补余量仍为空，容量疑点仍拦截正式确认。

部分更正后，容量疑点分别携带本笔当前记录量和该批仍超出的量。销售保留原销售明细与仓库编号，收款金额按分。待核回执也有证据版本，纳入受影响批次的指纹。小满在同一原单同一回执下比较已看到的前后证据。单笔尚存整笔归属疑点时，不能将额度内的推算量计入已补。声称撤回的部分须有同笔已证实的数量或金额变化，声称改归的部分须有当前正式的归属证明。其他同事的成功办理只计入各自正式批次。

分次改归多批的对话按同一原单内逐笔回执编号保留续办范围。每次用当前正式批次重新计算各笔归属及已补量。已补满或待核批都不参与可办选择。若只有本组以外的批有余量，要求续办本组时保持原范围；多批均可办时按具体回执选择。能够由业务事件或落账分录圈定原批，但成功回执缺失或金额不符时，待核详情显示本笔业务记录量，该量不进入已核实办理。

同组对话先识别查进度或准备预览。部分撤回、核清等状态可分别报告，当前结果由正式记录给出。原单和回执已定位时，可以比较前后量并按本次明确指向的原批准备预览，重新读取回执、仓库范围、权限与预览证明。同组选定的回执改归后，原指代保留原批。口头报告一笔撤回且正式证据仍无法定位时，只追问该笔回执。

冷会话可用任务类型、客户全称、仓名或完整单号定位本人历史。匹配多条或有被撤权的同类旧任务时先澄清。列表的 `resumeAmbiguous` 表示当前无法唯一续办，检查范围包括最近记录栏之外的合适记录；`historyLookup` 与 `historyQuery` 只延续澄清条件，服务端仍核对任务本人、权限及仓库。

历史 `GET /tasks` 和详情给待确认记录标出 `reviewRequired`。续办复核当前办理权限、原单和预览事实。销售未提交且事实变化或过期时按原对象重算，递增版本；复核成功后提交必须带明确的当前 `revision`。复核暂不可用时保留原任务及版本，停止确认入口。已提交的销售和收款还核对正式详情中的客户及相应仓库、明细或账户，原请求回执防止重复提交。

小满岗位待办逐段沿用正式 GET 权限。销售和采购计数使用仪表盘汇总并分别核对 `sale.order.view`、`purchase.order.view`。仓库作业及队列使用 `warehouse.task.view`，收货用 `inbound.order.view`，收款核销待处理数用 `payment.view`。退货查询使用 `return.order.view` 的正式列表及详情，收款状态按同类型完整单号复核列表及详情。仅保存回复所需字段。恢复查询记录时复核原来源权限和仓库范围，原聚合涵盖的范围缩小后隐藏整条旧记录。

`POST /api/assistant/tasks/:id/sale-draft` 接收 `action`（`reselect` 或 `cancel`）和当前非负整数 `revision`。复核本人、当前查看权限和仓库范围后，在确认共用的任务锁内操作。重选还复核销售创建权限，保留客户并清空原商品选择和预览，等待同任务补充商品和数量。作废仅结束未确认任务，保留历史记录，重复作废返回原状态。两种操作均递增版本并持久化失效，重选后的确认须带新预览版本。完成或执行中任务继续使用原确认与回执流程。这两个操作只写小满任务持久层。

经营简报沿正式仪表盘读取可见仓库的正库存商品种类，采购到货按北京时间业务日划分逾期、今日和未来七天。历史简报读取会复核有数据的审批来源及当前仓库范围，撤权后可以重新生成当前可见的简报。查询失败与实际零值分别呈现。数据库回归沿 `npm run smoke:dashboard-sales-v2` 执行。

2026-10-08发布前只读核对发现销售单四列仍是已知旧VARCHAR容量：remark30、receiver_name5、receiver_phone11、receiver_address30。新增283按007/078既有声明分别订正为500/100/50/255，只匹配nullable、NULL默认、无EXTRA/生成表达式的已确认旧形状；字符集、排序规则、COMMENT保留，兼容NO_BACKSLASH_ESCAPES，未知或已正常容量不动。007/078和已执行迁移保持原字节，API现有长度校验和业务规则不改；正式写入只经本版发布入口。真实专属实例、反向守卫、重复和生产前后元数据证据见release-v0.13.1-result.md。

> **来源**：本文件由 `AGENTS.md` 的 §5 迁出（2026-09-19 文档体系重构，原文见 `docs/agents-md-archive-2026-09-19.md`），内容为无损搬运。
> **何时必须读**：改后端 routes/controller/service、写 SQL、加迁移、动批量写入或 SQL 标识符时。
> **约定**：能机器验证的规则一律以 `tests/` 守卫为准；本文件写「为什么」与「边界」，与守卫冲突时先核实代码，再同步两者。

---


- 严格 `routes → controller → service → db`。routes 注册路径、鉴权、权限、zod/PDA 校验；controller 取参并返回响应，不写 SQL；service 放 SQL 和业务规则，不接 HTTP 对象。
- 大模块新增逻辑放对应窄职责文件，例如 `inbound-tasks.putaway.js`、`warehouse-tasks.ship.js`，不要堆回 service 门面。
- 错误使用 `AppError` 交给统一 errorHandler；成功使用 `successResponse`。信封为 `{ success, message, data }`，失败可含 `code`；列表分页位于 `data.pagination`。
- **请求体解析错误必须映射为 4xx**：body-parser 的 `entity.parse.failed` → 400、`entity.too.large` → 413，不能在 errorHandler 里落到「未知错误」500（2026-09-17 验收修复，此前畸形 JSON 会返回 500 并把堆栈记成 `[Unhandled]`）。
- **客户、供应商编号由服务端决定**：`POST /api/customers`、`POST /api/suppliers` 的请求体验证排除 `code`，允许 GUI 不带编号提交；service 调用 `generateMasterCode` 后返回并持久化编号。客户端即使提交 `code` 也不能指定编号。两类编辑请求也允许省略编号；供应商编辑若传入 `code` 仍按原有长度与非空规则校验，但 service 不更新已有编号。`npm run smoke:masterdata` 使用真实 HTTP 和独立测试库覆盖该契约。
- **客户、供应商导入的结算方式单独严格解析**：CSV/XLSX 列仅接收 `现结`/`1`→CASH、`月结`/`2`→MONTHLY、空→默认 MONTHLY；其他非空值返回带行号的错误且该行不入库。CSV 这两类导入须保留原始单元格文本，避免 ExcelJS 将 `01`、`1.0`、`1e0`、`0x1`、`2.0` 转为 1/2 后绕过校验；XLSX 错误单元格也不得转成空值。先校验再取自动编号。历史数据读取继续使用 `normalizeSettlementType` 的旧值兜底，不把它当导入校验器。真实 multipart HTTP 回归为 `npm run smoke:masterdata-import`。
- **提交后自动补分**。`autoAssignAfterCommit` 先去重仓库 ID，一次查询有空闲格的仓库。预查结果只供筛选，分配仍按原仓库顺序分别开启事务，先锁任务再锁空格并复核。单仓失败记日志后继续下一个仓，预查失败留待后续重试，不影响原业务回执。
- **分拣格查看与补分**。`GET /api/warehouse-tasks/sorting-bin-pending` 接受 `WAREHOUSE_TASK_ASSIGN`、`SORTING_BIN_VIEW` 或 `WAREHOUSE_TASK_VIEW`，按账号范围和设备仓取交集。`taskId`、`warehouseId` 可选且须为唯一安全正整数，列表与总数均先过滤再分页。`GET /api/sorting-bins/scan` 查询商品码和取货码，命中或未命中均不分格。
- 主管指定任务的 `POST /api/warehouse-tasks/:id/assign-sorting-bin` 要求 `WAREHOUSE_TASK_ASSIGN` 与稳定请求键。PDA 的 `POST /api/sorting-bins/auto-assign` 要求设备会话绑仓、格位查看和分拣执行权限，按当前设备仓处理，禁止指定其他仓。按 `warehouse.autoAssignSortingBins.<仓库ID>` 与 `X-Request-Key` 保存回执，仅返回 `assignedCount`。回放前复核范围，格码与任务号从当前授权列表读取。回归见 `npm run smoke:sorting-bin-recovery`。
- **系统设置项只允许「真正生效的键」对外**：`settings.service` 维护 `DEPRECATED_SETTING_KEYS`，其中的键不出现在 `GET /api/settings` 列表、也被批量保存静默跳过。当前包含 `sale_prefix`/`purchase_prefix`/`stockcheck_prefix`（迁移 230/231 后由 `code_prefix_*` 接管）、`code_digits`（codeGenerator 未读取，固定 6 位主数据/3 位流水）与 `code_prefix_customer`/`code_prefix_supplier`/`code_prefix_product`（`generateMasterCode` 刻意不接入前缀覆盖）。恢复这些能力必须先把 codeGenerator 真正接上配置并处理新老编号格式分叉，不能只把键放回页面。
- **SQL 标识符（表名/列名/列清单/别名）必须经 `assertSqlIdentifier` / `assertSqlColumnList` 白名单校验**（`backend/src/utils/sqlIdentifier.js`）；值走 `?` 占位，但**占位符保护不了标识符**，两者必须同时做。契约测试 `npm run test:sql-identifier` 扫描全部 SQL 模板插值，要求每个标识符型插值在**所属函数内**有校验，或命中三种可机械验证的安全形式（硬编码三元白名单、for-of 字面量数组、文件内箭头函数参数）；不接受一句话豁免。2026-09-18 全仓审视据此收口 `lockStatusRow.columns`、`generateMasterCode.table/codeField`、`price-change.applyApprovedPrice`、`search.columns`、`scan-logs` 别名、`carriers.binding` 表名、`price-lists.field` 等 7 处——其中 `columns`、`generateMasterCode` 两处是「同类守卫有、新增入口漏一个参数」的又一实例。背景、审视范围与反向验证证据见 `docs/sql-identifier-guard-2026-09-18.md`。
- **批量写入用 `VALUES ?`（mysql2 展开二维数组），禁止在循环里逐行 INSERT/UPDATE**：一次生成可能有上百行的路径（采购计划、工资单等）逐行走一次往返会明显变慢。**`VALUES ?` 传空数组会 `ER_PARSE_ERROR`，必须先判 `length`**；表名与列名固定、值走批量参数。2026-09-18 已在 `procurement.service.generatePlan`（每行 3 次往返 → 2 次，快照并入 INSERT）与 `hr.service.createPayroll`（N → 1）落地，实测 MySQL 8.0.46 可用。
- 销售建单和草稿编辑复用 `sale.items.js`，每批最多 100 行使用 `VALUES ?`；`createSaleSchema` 限制单据最多 200 条明细，空数组不执行批量 SQL。
- SQL 参数化；API 小写、连字符、复数名词。页面不分页，但传输与 SQL 保留有界批次；批次查询按主排序追加唯一 ID（库存按商品/仓库组合）保持稳定，防止相同时间或名称在不同批次重复/遗漏。后台批次复用 `normalizePagination`，导出遵循既有上限与截断告警，不能用无限大 pageSize 绕过分页。
- 库存总览首批兼容追加 `stats.quantitiesByUnit`：同一只读SQL按基本单位精确二进制身份聚合当前筛选/仓范围的缓存展示投影，返回完整标记、覆盖维度数及单位量；沿原WHERE和参数，不改旧统计/列表/计数字段或库存判定。仅page1查询，取齐层保留首批统计，续批不重复；失败拒绝半成功，字段缺失/覆盖数不符不从多批明细猜全局量。无新路由/权限/DDL/写入或跨批快照协议；真实MySQL执行与性能另验，离线回归追加在已接CI的 confirmed-inventory.test.js。
- `scopeFilter()` 返回的 SQL 自带前导 `AND`，应直接追加到已有 `WHERE`；不能作为裸条件加入 `conds.join(' AND ')`，否则限仓和空范围都可能出现 `AND AND`。退款列表的不限仓、限仓、空范围及筛选读取回归纳入 `smoke:refund-orders`，列表/计数使用同一授权条件，未放宽仓库范围。
- **`role_id` 列必须与 `sys_roles.id` 同量级**：`sys_users.role_id` 与 `sys_role_permissions.role_id` 原为 TINYINT UNSIGNED（上限 255）且**无外键**，角色数超过 255 后给新角色分配权限/挂用户会 `ER_WARN_DATA_OUT_OF_RANGE`；迁移 `253_widen_role_id_columns.sql` 已对齐为 BIGINT UNSIGNED（本机测试库曾因此自毒化，表现为 round2-transfer fixture 大面积失败、看起来像代码回归）。
- `GET /api/users?hideDevelopment=1` 与 `GET /api/users/options?hideDevelopment=1` 供所有前端过滤开发账号，列表按账号编码在 SQL 分页与总数统计前过滤；`GET /api/export/users?hideDevelopment=1` 与页面列表保持一致。缺省后端请求仍返回全部用户供测试使用。部门列表对开发账号负责人隐藏姓名但保留原 ID，避免改写审批关联。`GET /api/users/assignable-roles` 返回 `id/code/name`，`code` 供前端隐藏开发角色，实际角色授予仍由服务端权限子集校验。
- 操作日志页面和导出都传 `hideDevelopment=1`，服务端在列表与总数统计前按操作人账号编码排除开发账号；匿名访问仍保留。缺省后端接口保持完整审计数据供排障使用。
- 操作日志页面和导出还传 `hidePrintPolling=1`，在列表与总数统计中排除历史成功打印机心跳和任务领取请求。失败请求继续显示，原始日志不删除；后端缺省查询仍可用于排障。`opLogger` 对新请求跳过成功心跳与空领取，实际领取、完成和失败回执仍按原规则记录。
- 新迁移按当前最大编号新增，**不得修改已执行的迁移**，不得未经明确授权删除字段、兼容代码或迁移文件。编号冲突、幂等执行、回填与消费者兼容要一起考虑。
- 迁移的历史重复例外按既有文件名核对。新增冲突在取得数据库连接或使用调用方连接前拒绝，离线编号检查入口为 `npm run test:migration-numbering`。并行任务提交前由集成人按最新基线复核编号。
- 普通迁移和首次初始化在实际数据库连接上按 schema 互斥。首次初始化从空库检查到角色基线与严格迁移结束使用同一把锁。执行器在逐条派发 SQL 前写入 `db_migration_attempts`，成功回执仍由 `db_migrations` 保存。重跑遇到无成功回执的旧尝试即报告 `MIGRATION_ATTEMPT_UNRECONCILED`，在任何后续迁移前停止；保留原库和备份，按故障恢复手册比对实际结构和数据。成功回执已落库时可清掉残留的尝试记录。第 296 项两个完整诊断均位于可回滚事务的 COMMIT 前，仅当 SQL 指纹吻合且执行器自有连接明确回滚成功时允许重新预检。记录从新执行器开始生效，既有历史状态仍需单独核实。
- `schema-reconcile.js --strict` 沿迁移记录核对操作回执唯一索引的名字、唯一性、完整列和列序，核对 `payment_records.cash_projection` 的 JSON 列形状。缺索引、错列序或错类型都会失败；回执索引仍由 `064_create_operation_requests.sql` 建立。
- 新迁移若建临时表并按字符列连接或比较既有表，须显式对齐双方的 charset/collation；不能依赖本地测试库默认值。v0.11.0 角色预置迁移在 MySQL 8 默认 `utf8mb4_0900_ai_ci` 测试库与既有 `sys_roles.code` 的 `utf8mb4_unicode_ci` 比较时失败，修复见 `257_seed_job_role_presets.sql`。发布前在独立测试库用 CI 默认排序规则完整迁移，避免生产部署阶段才发现差异。
- **迁移必须逐条执行**：`backend/src/database/migrate.js` 经 `sqlStatements.js` 切分后逐条 `query`。整文件当一条多语句发送时，非末条 `CREATE TRIGGER ... <单语句>;` 的函数体会把结尾分号一起写进 `ACTION_STATEMENT`，mysqldump 导出成 `... ); */;;`，导入必然 1064 且备份不可恢复（2026-09-14 事故，见 `docs/backup-restore-trigger-terminator-2026-09-14.md`）。新增触发器迁移后要确认函数体不残留结尾分号；`sqlStatements.js` 不支持 `DELIMITER`，需要时先扩展再写迁移。
- 后端启动不自动迁移；本地显式 migrate。生产由部署脚本执行，不能把两者混为一谈。
- 数据库列注释可能过期，状态含义以常量和执行代码为准。不能凭历史迁移文本认定生产已经存在某列。

### 期初送审轮次

迁移 `368_stock_init_approval_round.sql` 在 `stock_init_batches` 末尾增加 `approval_round INT UNSIGNED NOT NULL DEFAULT 0`。保留历史批次及其状态，已有轮次重跑不归零。先查 InnoDB 表及同名列，遇到 `__stock_init_approval_round_368__` 停下核对结构。只尝试 `ALGORITHM=INSTANT`，不支持时停止。升级前检查元数据锁、备份可恢复性和版本兼容性。

若加列后中断，先核对表结构、尝试记录与已执行记录，按迁移失败恢复流程处理，禁止盲目重试。升级后执行严格结构对账。旧客户端首次读取无需依赖新列，部署服务端后，已送审再退回的核实须刷新后重做。停写窗口内统一切换服务端，防止旧服务写入时不推进轮次。

### 有效预占与在途绑定索引

迁移 `367_reservation_active_indexes.sql` 只增加两个非唯一、可见的升序 BTREE 索引。预占按商品、仓库、状态、来源类型、来源编号排列，预计绑定按商品、仓库、释放时间、销售单排列。两组键列、表引擎、已建索引均在第一次改表前核对。遇到 `__reservation_index_shape_367__` 先检查两张表的结构、同名异形及其他名称下的等价索引，不能擅自删除已有索引或绕过预检。

两张表分别以 `ALGORITHM=INPLACE, LOCK=NONE` 补缺。在线建键仍需临时空间和元数据锁，部署前核对磁盘余量、长事务和备份恢复条件。中断后须保留现场，按迁移尝试记录核查实际状态。SQL 能识别已完成的第一张表，执行器仍会拦截未核对的失败尝试。升级后用严格结构对账核验名称、列序、可见性、完整列与非唯一性。

### 内置模板增量升级

迁移 351 至 354 以上一版完整 JSON 作更新条件，并按类型、系统创建、默认状态、二进制名称与纸张逐条匹配。353 只更新原样的默认 A4 销售单，单据校验允许可选的 `labelStyle: 'inline'` 字段。354 同时核对 353 的销售单与 352 的采购、退货和仓库任务单，仅替换对应的默认 A4 布局。保留 ID、时间和已选默认项，禁止按名称或单独的元素数覆盖自定义内容。当前种子、迁移比对和热敏点阵验证见 `docs/print-deploy-ops.md` 的“默认单据和标签版式”。公司抬头与图片在打印时读取，不能写入迁移或模板快照。

迁移 355 只移除类型 4、系统创建、仍为默认、名称和纸张逐字匹配且布局完整等于 354 的出厂任务单。其余旧记录不改，接口不读取或重新启用已停用的模板。热敏标签仍为 5 至 11，物流箱贴和取货标签保留各自的仓库权限。小满按订单模板导出，单头备注及采购预计到货来自对应开单信息，导出不发起业务写入。

### 打印模板写入与版本

`/api/print-templates` 的列表和详情按存储内容给出 `revision`。列表中校验失败的单项只有元数据及 `invalidReason`，详情仍严格校验。已有模板更新必须带原 `revision` 和原 `type`。旧手写指令模板仅更新名称，异常布局须明确提交 `repair: true` 才按原类型恢复出厂值。更新返回新的 `revision`。前端切换默认和删除也分别在请求体和查询参数携带版本。若原版本已变，返回 409 `PRINT_TEMPLATE_REVISION_CONFLICT`，即便两次操作发生在同一秒也能判断内容变化。

同类型的保存、设默认和删除在事务内按编号顺序锁定模板并检查名称及默认项。空表首建仅在 MySQL 明确因死锁回滚后最多重试两次，重试时再次读取同类记录。断连或结果未知不自动重发。没有新增表或改写历史迁移。上线时同步更新使用此接口的编辑端，旧版缺少版本的覆盖请求会被拒绝。

### 空库内置打印模板订正（297，2026-10-21）

219 盘点脚本检查单据和标签模板的 `elements`，只输出编号、类型和分类。声明 ZPL 的标签可使用正文布局，单据仍须具备数组布局。

219在 `JSON_SET` 中传入 `CAST(... AS CHAR)`，把产品标签的 `elements` 从数组改成了字符串，导致真实模板列表在校验该行时整页失败。297仅在 type=8、精确内置名称/thermal75纸型、系统创建且布局只有 `elements` 一个字段时，比对完整解包数组与079种子经“规格→型号”后的固定已知内容，再恢复数组。不是按同名、元素数量或字符串前缀判断；无效/截断、自定义内容、额外字段、其它创建者/类型/纸型保持。ID、默认选择及其它模板不改，重复执行无变化；001—296及认可岗位表保持原样。

`tests/qa-new-database.smoke.test.js` 经正式空库CLI和严格296后调用真实 `findAll`/`findById`，并从默认产品标签生成真实光栅ZPL；另用原020/079/214/219构造数据，核对297的已知值修复、未知值保留及原布局校验仍拒绝非法模板。管理员实际页面、同SHA CI及物理打印分别验收。

### PDA 显式日志接口的失败反馈（2026-10-20）

`POST /scan-logs/error` 与 `/scan-logs/undo` 的 barcode 最多64个 Unicode 字符，与 utf8mb4 VARCHAR(64) 的字符语义一致；包含中文和补充平面字符，不按 UTF-16 长度误拒绝，不截断或隐式改写输入。65/80字符在路由校验直接400「条码不能超过64个字符」，不执行INSERT。两控制器固定传入独立的 `{ strict: true }` 选项，写入异常交原统一错误处理，不返回「已记录」；原错误类型与错误信封保留。共享 `logScanError` / `logUndo` 默认仍是可选副作用，写入失败记录降级后正常返回；数量校验仍在降级try之前。

当前后端直接调用者为两个日志控制器；PDA拣货通过 `useOfflineScan` 异步记录错误，不等日志请求完成。专属API回归使用真实路由/controller/service/errorHandler与真实MySQL，仅鉴权为合成上下文；不据此声称重新验过真实登录/设备授权或业务库存事务。无迁移修改、无字段扩容、无历史数据改写或清理。验证入口与证据边界见 `docs/verification-commands.md`。

### PDA 审计日志正式迁移（293）

`293_pda_audit_logs_formal_schema.sql` 接管 `pda_error_logs` / `pda_undo_logs`。先对两表全部读取 `information_schema.TABLES/COLUMNS/STATISTICS/TABLE_CONSTRAINTS` 并完成失败守卫，之后才允许任一 CREATE/ALTER。缺表可建；已有表须是已知 InnoDB、signed INT、nullable/default/EXTRA/列序与原数量 DECIMAL(10,2)、TIMESTAMP 形状。主键、具名索引同时核名字、列序、唯一性、前缀、方向、可见性与表达式；同名异形、未知列/索引/约束即失败，不自动修复。已有表仅允许已知 utf8mb4 排序规则转换和补缺失索引，中断后只接受该迁移产生的已知中间形状。

请求入口不再建表，保留原 INSERT、`logUndo` 在可选日志 catch 之前的数量精度检查、日志/异常报表失败降级及 180 天清理策略。既有列/表注释、ID、自增位置、Unicode/NULL、小数与时间戳保留，001–292 迁移不改。schema 对账移除两表的 runtime 豁免；迁移回执不能替代真实结构核对。生产既有形状及正式执行须另按发布流程核验，本次隔离结果不代表生产迁移、PDA 真机、扫码或实际出纸已验。

三条合成旧错误记录在专属实例同时核原始字段/时间戳 epoch、数量与原异常报表各组可见性；报表若走降级即失败，不能用空结果冒充保全。用户提供的生产三条记录信息没有在本轮连接正式服确认。

离线与专属 MySQL 入口见 `docs/verification-commands.md` 的 PDA 293 专项；用本批临时实例验证双表预检、历史值与 DDL 半途失败重入，不以删除正式库迁移回执或删表作为回退方式。

### 2026-09-22 审计整改：角色与授权写入

- 用户角色从 `GET /users/assignable-roles` 读取，不再限于内置 2–5。服务端核对角色存在，普通操作人不得改自己的角色，也不得分配超出本人权限集合的角色；超管角色仍不经普通表单授予。
- 用户创建/编辑的账号与姓名在请求校验时去首尾空格，再检查长度；密码保留原始输入，不做隐式去空格。前端校验只改善提示，直接调用 API 也必须拒绝空白姓名和空白账号。
- 用户创建/修改先按用户 ID 顺序锁操作人和目标，再锁待分配角色。角色删除、权限覆盖、角色复制读取源角色也先锁角色行；删除在同事务内重查用户引用，避免“检查时无人使用，删除时刚被分配”。
- 限仓操作人创建的账号在同事务内继承其实际仓库范围；给他人改仓库范围只能授予自身范围的非空子集。空数组代表不限仓，不能作为限仓操作人的清空捷径。
- 专项入口：`npm run smoke:audit-remediation`；角色与范围的判断同时覆盖 HTTP 权限与服务层事务。

- 导入 MIME 白名单不匹配返回 400 `IMPORT_FILE_TYPE_INVALID`，不作为服务器异常上报；MIME 仅用于前置筛选，文件内容仍由既有解析和业务字段校验决定是否接收。
- **具名子路由必须注册在同 method 的 `/:id` 之前**：Express 按**注册顺序**匹配，形如 `PUT /xxx/yyy` 的具名路由若排在 `PUT /:id` 之后，会被当作 `:id='yyy'` 命中通用处理器——**静默返回 200 而业务完全不生效**，调用方看不出失败。2026-09-29 实例：`PUT /api/price-lists/bind-customer` 曾排在 `PUT /:id` 之后 ⇒ 返回 200「更新成功」、客户 `price_level` 未变（修复是把该路由移到 `/:id` 之前并加顺序注释）。回归 `npm run smoke:price-list-bind-customer`（真实 HTTP + 真实副作用，非源码字符串比对；已入 Tests CI）。

### 成套配件基础接口（C2b-1，2026-10-01）

独立 `/api/kits` 模块按 routes → controller → service 分层，C2b当时只提供主档维护与只读预览；后续正式销售保存、履约、退货与会计接点见本文件下方C2段。列表、详情、`finder` 使用 `product.view`；创建、编辑、软删分别复用 `product.create/update/delete`。`POST /api/kits/preview` 同时要求 `sale.order.create` 与 `product.view`，在数据库 READ ONLY 事务中运行。具名 finder/preview 路由在 `/:id` 前注册。列表与 finder 入口页码须为 1–100000 的有限整数、pageSize 为 1–100，offset 最大 9999900；超界返回400，不能把 Infinity 交给 MySQL。

2026-10-09销售样板：版本组件只读投影增加`spec/color/articleNumber`，与既有编码、名称、单位一起从同一次`product_items` JOIN返回，支持未选客户时直接显示全部配件商品身份。版本量、参考价、权重、可选状态、权限与200版本读取上限不改，空商品属性返回null。已存订单的组件身份仍读取原订单快照，不以此投影回填或覆盖历史资料。离线投影回归接入既有`test:kits-composition`入口。

迁移 `269_kit_definitions.sql` 增加主档、不可变组成版本、版本组件三张表；索引/外键在 CREATE IF NOT EXISTS 后单独幂等补齐，并按 information_schema 的名字与列序核对，已存在但形状不一致即失败。主档当前版本用 `(id,current_version_id) → (kit_id,id)` 复合外键防串套。未软删编码唯一；停用不释放编码。2026-10-07 资料对齐后，新建编码由服务端统一取 K + 六位累计流水，编辑不修改编码；旧编码保持，软删除记录仍计入累计取号。

写入必须有稳定 `X-Request-Key`。创建使用载荷指纹 action，编辑/删除使用资源 ID action；锁主档 → begin/replay → 核 revision → 业务/同 conn 回执 → commit。重放先于旧 revision 拒绝，以便本次成功后原键仍可取回原结果。新键携带过期 revision 返回 `409 KIT_REVISION_CONFLICT`，不写版本或主档；改组成/任一档售价创建新版本，改名/元资料/启停仅递增主档 revision，历史版本可通过 `GET /api/kits/:id?versionId=...` 读取，停用/软删仍可解释历史。

组件只引用真实 `product_items`，不支持嵌套、替代或制造；每套 1–50 个不重复商品。原始基本量先校验两位数量尺度、再校验当前整数商品策略。组件 A 价快照与每套价为四位，显式权重输入最多四位；派生权重 = 明确提交组成时 A 价 × 每套基本量，采用整数微单位计算，`DECIMAL(20,6)` 及六位字符串往返保存，以保留 `0.0001×0.01=0.000001`。全套默认 A 价权重或全套显式非负权重二选一，混用、全零权重拒绝，不自动均分。版本详情返回 `weightSource/createdAt` 与参考依据解释；未提交组成而仅修改套报价时沿用原版本参考依据，只有明确重新提交组成才采当前A价生成默认权重。原始采样时刻未单独保存，`referenceSnapshotAt=null`；`createdAt`只表示该版本创建时间。以后商品 A 价变化不改旧版本的依据。

预览请求有客户、仓库与至多 200 个独立商业组：套组 `kind=kit,kitVersionId,quantity,priceSource=kit_default|manual`；普通组 `kind=ordinary,productId,quantity,priceSource=default|manual`；手工价必须传 `unitPrice`。套数为正整数；套默认价只取所选当前版本，旧版本返回 `409 KIT_VERSION_CHANGED`。普通默认价按现客户价格表优先、等级价兜底，读取使用有界批量 SQL。客户/仓库/组件须当前启用且未删，finder/preview 必须核仓库范围。

`commercialGroups` 保留每个商业组及组件金额，套件父行金额按原四位单价×原两位数量的整数单位运算 half-up 到分（如 kit `1.005×1=1.01`）；ordinary商业组冻结原entry fold `round2`预算（原 `1.005×1=1.00`），普通销售既有规则未改；组件金额按整数分、固定 sort/id 顺序分配尾差（零权重不分尾差），组件总额等于父行。`physicalItems` 仅按真实商品+仓库聚合，至多 200 行，普通商业归属仍独立，不造虚拟商品、容器或库存；新预览商业行/物理行/总额均不超过现订单金额 DECIMAL(14,4) 可保存的两位金额 `9999999999.99`，超限400 `KIT_AMOUNT_OVERFLOW`，避免Number回构丢分；物理单价八位仅作展示，不代替保存的商业金额。库存复用 `containerEngine.getStockProjections`，依据明确为“当前现货可用”（ACTIVE 容器余量减现有预占），并按本次整个需求向量计算缺量；finder 的独立可成套数不能相加承诺。这两种只读stock preview未计预计到货、整容器独占或交期，返回 `expected/readyDate=null` 与解释；不能把它当ATP交期。实际销售履约 `fulfillment.delivery.saleDelivery` 才从既有实际/预计供应分配消费共享组件一次，并给成交组齐套ETA（未知仍null）。

### C2 正式销售 DTO 与证据迁移（2026-10-01）

- `POST /sale`、`PUT /sale/:id`、`PUT /sale/:id/adjust` 接 `commercialModel:'kit-v1'` + `commercialGroups`；更新/改单另需 expectedRevision。kit 组为 kind/lineKey/kitVersionId/warehouseId/quantity/unitPrice/priceSource；ordinary 组为 kind/lineKey/productId/warehouseId/entryUnit/quantity/unitPrice/priceSource。服务端派生 items，拒商业组与客户端 items 混输。raw marker 先判再进入 schema，未知 model 不会被 zod strip 后误落普通路径。ordinary 原 DTO 保持。
- reserve/release 沿原 items（stable物料行ID），另带 marker/revision，单独改物料仓库拒绝。`POST /sale/:id/ship` 套单只接 marker/revision + groups[{groupId,qty}]，不猜物料 payload 属哪套。cancel/delete 接 marker/revision；旧客户端对已有套单缺标记/版本明确拒绝。新 kit 写动作及来源退货创建要求非空稳定请求键≤128。资源 action 用 `sale.update.<id>` / adjust/reserve/release/ship/cancel/delete；create 与 update 指纹仍包括原成交组、单位、价格和全部持久化表头。普通原 colon action 兼容。
- 资源范围与 model 在重放前校验，状态与 expectedRevision 在重放后校验；成功旧键仍回原结果，新键旧版本409。请求状态查询也重新检查当前资源仓库范围，包括已软删历史资源。回执完成与业务事实同 conn，失败全事务回滚。
- `POST /sale/:id/commercial-preview` 是只读编辑预览，sale.order.update + product.view + 资源范围/版本；不要求创建权限。原 `/kits/preview` 创建权限契约保持，允许0参考/手动报价只读预览。read DTO 明确 items/physicalItems 为唯一物料视图，commercialGroups 提供当前目标额、original、版本/报价 metadata、ordinary entry审计快照。
- `/returns/sale` 新套来源请求带 marker/revision 与每项 sourceItemId/commercialComponentId/dispatchComponentId，原商品展示字段仅兼容 DTO，金额由来源权威预算计算。来源 DTO 提供 sourceBudgetAmount/sourceQuantity/refundBudget、financialBasis/sourceFinancialEstimate、actualRefundGross/actualRefundAmount；不能以八位 unitPrice 倒算退款。confirm/cancel 是已冻结退货资源的状态动作，不重新选择来源，不要求当前 SO revision；原 scope/status/资金闸门保持。
- 270–275 依次新增成交快照、真实派发/金额证据、退款执行证据及净金额依据。271冗余 refund→SO FK 被272按精确名字/列序订正，保留来源/SRI/RTI约束与 order_id 索引；该 FK 已真实造成退款 stock→SO 与出库 SO→stock 死锁。274核 surviving FK 名字、列序、引用 schema=DATABASE() 及金额列 shape；错误 fail-loud。
- 273旧成功退款 NULL financial仅沿原实际 gross 减账事实；它对正式接口关闭前本轮旧夹具曾按当前头回填 basis，不能称原历史依据。275要求 basis_origin：新同事务实发为 real_confirmation；旧记录须人工核对真实初次执行证据后才能 legacy_verified。未知 confirmed origin 在迁移/读取显式拒绝，不降级到今日头。本机精确ID恢复脚本/manifest在 `/tmp/flowcube-kit-basis-owned-review.js` 与 `/tmp/kits-basis-owned-reviewed-manifest.json`，随机夹具ID不固化迁移。

C2规格复审范围补充：kit update在回执begin/replay之前核当前已保存全部物料仓库，包含quantity0历史行；只核head和新成交组不充分。kit create发现成功回执后，以存储的resource_type/resource_id当前锁读SO与其全部已保存物料范围，校验通过才返回原结果，软删历史仍可依法重放。scope/model与revision原前后顺序保持；ordinary创建回执政策不变。

C2仓库执行归还接点：`POST /scan-logs/cancel-return` 的kit分支用SO X协调预占，仓库授权沿当前WT的`assertTaskScope`，不据SO头仓授权。controller显式透传`req.pda.warehouseId`；body中的同名字段不是设备事实。服务层可选`pdaWarehouseId=null`兼容内部调用，kit HTTP经设备会话中间件始终有真实值。SO→WT当前锁读后范围/设备先于begin/replay核验，业务WT再核验；普通与box分支契约不扩大。


### C2 只读 DTO 接点（2026-10-02）

`sale.commercial-dispatch-read.load` 在原整单范围核对后以单批 LEFT JOIN 读 dg→WT→commercial group，验证同订单/仓库/销售任务和确认状态；当前组 `dispatch` 四个数量及完整事实字段见 `docs/business-semantics.md`。LEFT JOIN 不吞缺关联，历史事实不以 active 或软删过滤。`warehouse-tasks.kit-return-read.load` 在原 WT 范围核对后批量读 items+active PICK，返回每容器实际份额，与写 helper 的来源/余量/已拣上界一致；只读不请求业务行锁。普通 sale/return-detail DTO 原字段保持。

系统回执通过仅内部 `receiptContext.matchedAction` 传实际数据库 action 给窄 guard；同时核请求 base/exact 与匹配 action，不能按请求宽 prefix 放行。只有 kit sale_out 的原 scan-log.cancel-return 读回执可按 WT 范围，其他动作范围不变；公开回执 DTO、匹配与写重放均保持。没有新迁移，已执行269–275未修改。


销售退货列表的窄只读标记（2026-10-03 C2）：findAllSR在原分页SELECT中使用EXISTS(sale_return_items.return_id=sale_returns.id且dispatch_component_id IS NOT NULL)，仅命中行追加commercialModel=kit-v1给列表精度展示。以已存退货明细的来源关联为依据，不按商品名称/价格猜套、不额外读取整销售单；原过滤、仓库范围、分页和count仍保持，两次查询且没有逐行补查。普通行不追加标记，详情仍沿既有明细来源判断。totalAmount原值不变，无写入、状态/账款规则或DDL调整。对应守卫追加在现有sale-commercial-return-contracts.test.js，沿test:sale-commercial进入CI，不另加未接线命令。

## 安全扫描后的分页与对账导出（2026-10-06）

授信风险列表和首页前五按原有四位小数占用率降序，同值再按客户编号升序。相同数据的数据库返回顺序变化时，分页和前五结果应保持一致。额度计算、风险分级与权限范围不变。

普通列表控制器通过 `listPagination` 读取解析器给出的原始 `page`、`pageSize`，不要先用 `parseInt` 截断、按真值回退或转成字符串。重复键、数组、对象、小数和非法数值返回 400。兼容能转换为安全整数的数字字符串、原有空值和零值回退，保留商品选择、报废建议、操作日志各自的默认页长。其余查询字段逐项处理，授权范围始终来自当前身份。

员工、工资、授信特批、客户门户对账单、采购计划、其他出库、仓库报缺和物流的运单、运费账单、结算列表也按原值校验。采购计划响应使用 SQL 实际采用的页码。物流三张列表和库龄保留服务层正整数约束。补货页先校验原分页输入，仍按授权仓读取补货候选并在排序后分页。采购退货和销售退货选择原单时，`page`、`pageSize` 只接受单个正整数，拒绝数组、重复键和非整数。省略时默认第一页、每页 100 条，页长超过 200 返回 400。PDA 设备管理保留原来的有限整数转换，其他出库的 PDA 待处理队列默认每页 100 条、上限 200 条。详见 `tests/security-scope-reconciliation-pagination.test.js` 和 `tests/finance-document-scope.test.js`。

普通列表用 `normalizePagination` 的同一份结果生成 SQL 的偏移量、行数和响应的 `pagination.page`、`pagination.pageSize`。省略和零值沿用第一页、每页 20 条的默认值，负整数归到 1，单次最多取 500 行。传入工具的非整数、非有限值、不安全整数和计算溢出的偏移量在执行分页 SQL 前返回 400。各接口原有参数解析仍有差异，不能用响应中的行数推测总数。打印列表和三类条码查询维持 `PRINT_PAGINATION_INVALID`，对账和其他专用列表保留更严的限制。

回归见 `tests/security-scope-reconciliation-pagination.test.js` 和 `tests/security-print-remediation.test.js`，包括超大页长的真实生效值、非法参数、偏移量和原错误码。

运单、运费账单/结算、费用报销与库龄服务在 SQL 前核分页参数为正安全整数，再用 `normalizePagination` 将单批行数夹到 500；不接受非整数、非有限值或不安全 offset。对账报表保持单批 200，并采用相同的整数/offset 校验。校验放在 service 边界，不能只相信 controller 的数值转换。

账款、对账报表与对账单列表导出通过 `collectSnapshotExportRows` 在同一 MySQL 只读 REPEATABLE READ 快照收齐有界批次。计数、仓库授权谓词、筛选和金额读取共用连接，报表逾期排序固定为开始时的北京时间业务日。总行数超 `EXPORT_MAX_ROWS`、页不完整或重复行直接拒绝，数据库中断回滚，不输出半份文件。公共列表分页上限和其他导出共用的 `collectExportRows` 行为保留。回归见 `tests/export-rows.test.js`、`npm run smoke:payments-default-scope`。


### 审批待办的只读授权概要（2026-10-04）

`GET /approvals/pending` controller透传已认证用户的userId/roleId/warehouseIds。service复用静态 `BIZ_DOC_META` 的六类型原单身份、查看权限和仓库列，补原单号、原事由/备注和当前状态；SQL表名与列名须显式校验，值使用占位符。引擎分支先约束当前用户待审实例/节点快照，再按主键关联原单；同一授权集合计数及分页，稳定排序追加来源、业务和真实节点身份，不先取一页后在JS过滤，也不逐单补查。计数和有界页共两次集合查询；R3另在同一只读快照批量读取角色权限与自批标志。未在本轮连接MySQL或执行EXPLAIN，不能据离线契约声称真实数据下性能已验证。

原业务查看权限不足、仓库范围外、已软删除或不在六类型注册表内的单据，不进入待办总数和页数据。费用沿原 `FINANCE_EXPENSE_VIEW_ALL`（或超管）允许全部，否则只能本人；费用、授信、价格等公司级单据不盲加仓库过滤。审批实例amount保持历史原值：采购申请是提交时估算额，授信是提交时超额额，改价是申请的新单价，不能转换成订单总额或另造金额。只读列表不授业务审批权；现有引擎、自批校验、单级审核以及历史事实不变，不包含采购单/费用/处置新增引擎适配。回归扩充到既有 `npm run test:approval-list-batches`（已接CI），以DB边界stub检查真实service生成的授权/批次查询和返回，不代替真实MySQL验收。

### 商品搜索统一口径（2026-10-04，本地实现）

Finder、商品管理与全局搜索的商品组共用静态 `productSearch`：编码、名称、条码、供应商型号、型号、颜色六字段，关键词先trim，值走占位符。LIKE统一显式ESCAPE '!'，按!→!!、%→!%、_→!_顺序转义，使搜索词按字面匹配而不依赖反斜杠SQL_MODE；WHERE的NULL字段自然不命中，命中说明用数据库同一字面LIKE比较并排除NULL/空串，不由JS大小写猜测。编码/条码精确等级0，其余四字段精确1，六字段前缀2，包含3；Finder与管理先按该等级，再沿原名称/id或创建时间/id稳定排序，无词沿原排序且不返回说明。Finder只查启用未删、保留仓库范围/分类子孙/库存projection；管理仍受原状态/分类/供应商/价格筛选，全局商品仍包含停用但排除软删。

全局SQL继续按 `id DESC`、20+1与数字beforeId游标取批，不以精确等级破坏id边界；返回可选searchMatch/searchRank，前端取齐所有类型/页后只换商品槽位，按等级ASC和显式数字id DESC，缺等级按包含3。SELECT参数固定为6标签contains+2编码/条码exact+4其余exact+6prefix（18），WHERE为6contains，值全部参数化。其它实体的字段、限仓和全历史口径、legacy数组响应不变。离线回归扩充既有 `test:product-finder` 与 `test:search-all-dates`，检查真实service的SELECT/WHERE/参数/排序与controller响应、NULL及特殊字符、续批不漏不重；没有连接MySQL或测EXPLAIN，实际排序规则与数据量性能仍待数据库验收。

### 客户与供应商资料统一规则（2026-10-04，R1）

两主档的 routes、service 和导入共用 `utils/partyProfile.js`：名称必填 100 字符、联系人可空 50、电话可空 30、地址可空 200、备注可空 500，先 trim 再计数。长度按 Unicode 码点计算（`Array.from`），与 utf8mb4 VARCHAR 字符容量一致；组合字符逐码点计数，拒绝不完整代理项。电话仅允许 ASCII 数字、空格、`+()-`，未增加分机 `x`、`转` 规则。原编码生成、活跃唯一性、软删、权限及结算、账期、授信、采购提前期规则继续沿用。

客户导入前六列、供应商前八列顺序保留；客户模板只追加第七列可选地址，旧六列仍可导入。姓名、企业名称、电话及地址均按主档规则校验，超限/格式错误返回原表格行号和字段原因，未经验证的行不进入查重、取号或 INSERT；不再静默 slice 截短身份。模板没有新增备注列。

数据行只有全部单元格经 trim 后为空才跳过；仅联系人、电话、地址、结算、额度/账期等有值的行也须进入共享校验并报告缺少名称，数字 0 属非空值。CSV 与 XLSX 的空行不压缩原行号，非法行仍不得查重、取号或写入；后续合法行可以正常导入，重复行按原表格行号报告。

原容量迁移在合并发布中编号为 `278_party_profile_capacity.sql`：仅当 information_schema 的已知形状匹配时，把 `sale_customers.phone`、`supply_suppliers.phone` 的 VARCHAR(20) 扩为 30，以及实际表 `sale_credit_overrides.customer_name` 的 VARCHAR(80) 扩为 100。重复执行已扩列形状为 no-op，未知漂移留给 schema 对账；不缩列、不重写主档值或历史财务快照。

2026-10-07 候选部署失败后的结构只读核对发现两主档 phone 实际为 nullable VARCHAR(11)，所以 278 虽已记执行，其 20 字符条件没有改变这两列。核对最大编号 280 后新增 `281_party_phone_capacity_known_legacy.sql`，保留已执行的 278：只订正这两列的 varchar/11/nullable YES/NULL 默认值/无 EXTRA 与生成表达式的普通旧形状。动态 DDL 保留原 charset、collation 与完整 COMMENT，字符集和排序规则名字经 ASCII 标识符条件及反引号引用；默认 SQL 模式使用 QUOTE，NO_BACKSLASH_ESCAPES 下使用单引号双写，原反斜杠与 Unicode 注释保持。已 30、其他长度、NOT NULL、非 NULL 默认值、CHAR 或生成列均 no-op，不猜未知漂移。

既有 `test:party-profile` 的离线契约覆盖精确范围与删除条件/元数据/SQL 模式守卫的反证；同文件真实 MySQL 分支仅由 `smoke:go-live-owned` 的活跃独占 runner 显式启用。建本批随机 scratch schema、重建夹具与精确删除均要求 `assertOwnedRepairInstance` 的容器/卷标签、实时端口、UUID 与存活 runner 正向证明，不读配置文件或使用应用单例池。真实逐语句执行 278/281，核旧 11 下 30 字符写入失败、281 后完整保存，20 沿原 278 扩容、重复执行及未知形状不改；同时核默认模式与 NO_BACKSLASH_ESCAPES 的单引号/反斜杠/Unicode 注释，以及不同列字符集、原排序规则、默认值和本批合成行保持。该独立实例证明与最终 SHA 的 CI、生产迁移和结构核对分别记录，迁移记录存在不代替列定义验收。


### 库存预占只读接口（2026-10-04，R2）

`GET /inventory/reservations` 经 INVENTORY_VIEW 路由，controller 不强转 query，委派窄模块 `inventory.reservations.js`。productId/warehouseId 必须为单个安全正整数，拒绝重复数组、指数/小数文本、空白及越界；page 默认为1、最多100000，pageSize 默认为20、最多100。null 仓库范围表示全部，空范围及范围外在取连接前拒绝。service 在显式只读 RR 快照中按 roleId 查询 sys_role_permissions，再检查库存与原单查看权，不能相信客户端自报 permissions。

来源销售原单须有 SALE_ORDER_VIEW，并满足头仓和全部明细 COALESCE 仓库范围（包含零数量行）；采购概要另须 PURCHASE_ORDER_VIEW 及原头仓范围。相同销售授权谓词进入 count 和 page，先过滤再 LIMIT，按销售ID稳定分页。没有原单查看权的占用只返回聚合数量，不返回原单ID、单号、客户、状态或采购身份；未知 ref_type 和孤儿只保留数量，禁止凭 ref_no 造链接。绑定按当前页销售ID批量查，再对可见合法采购行批量汇总上架/全部绑定，无逐单查询。每个请求内部是一份快照，各页请求之间允许业务变化，页面据新 total 收敛越界页。

`npm run test:inventory-reservations` 以真实 service/controller/routes 和真实 projection/expected helper，在数据库边界 stub 验证同连接、只读事务、权限/count/page、隐私及数量行为，已接 Tests CI static job。本轮未连接 MySQL、未执行 EXPLAIN，SQL可执行性、真实隔离及数据量性能仍待数据库验收；没有迁移或写链调整。

### 统一待办的原单级审核来源（2026-10-04，R3）

原采购待审状态5、处置待审状态2、报销待审状态2作为 `sourceKind: document` 只读纳入；不创建引擎实例、任务或流程，处理仍进原单沿原审核与历史链。引擎六类型继续 `sourceKind: engine`、真实taskId/instanceId/flowId/currentStep及本人assigned快照。单级来源的这些字段为NULL，entryKey包含来源种类、业务类型、原ID及实际审核节点；同业务同ID存在status1引擎实例时排除单级来源，避免重复纳入。

pending路由的四种入口权限为APPROVAL_TASK_VIEW或三种原单APPROVE；service在同连接显式READ ONLY/REPEATABLE READ一致快照中读取真实sys_role_permissions与sys_users.allow_self_approve，不信客户端permissions。引擎必须仍有APPROVAL_TASK_VIEW与原单VIEW；单级必须原单VIEW+APPROVE，采购/处置沿原头仓范围，报销沿本人/view_all范围，均先于count/LIMIT。自批只认flag=1，role1不能因此自动自批；creator为NULL/0沿原guard语义，不把SQL三值逻辑变成历史单据拒绝规则。`/biz`及所有动作权限不变，不排除旧处置待审或新增任何写权。

count、page和首页summary共用一个来源集合和顺序，角色/flag/计数/页查询数固定，不N+1。上述SQL与事务结构由既有test:approval-list-batches的离线服务/路由回归检查；MySQL可执行性、一致快照和真实数据量性能仍待独立验收。

### 普通容器拆分与历史回执（2026-10-04，R7）

`POST /inventory/containers/:id/split` 保留原 SPLIT 写权，增加 `pdaSessionOptional`；controller 提取原请求键、当前用户范围和设备仓，委派 `inventory.split.js`。新 PDA 缺键拒绝，资源 action 为 `inventory.container.split.<来源ID>`；旧 PC 无键和合法全量兼容。当前范围、设备仓在重放前核验，原 ACTIVE/余量/锁检查在重放后执行。库存、原打印任务结果和完整回执在同一连接一次 commit，失败 rollback/release；只有本事务新建请求的业务 4xx 且 rollback 成功才返回 `data.containerSplitNotExecuted=true`，重复/待确认/重放冲突不冒充未执行。

本人 `/system/request-status/:key` 不增执行/查看权限门；新 split 领域核资源ID、来源/新码、原操作仓和原 `container_split` 流水，宽 action 匹配到 split 仍走相同守卫。原容器后来已调拨、耗空或软删不改原回执口径，不能用当前量/状态/仓猜成功。新 split 的 PDA 查询条件核原设备票据与设备仓；旧套单、箱贴和其它回执契约保持。设备 middleware 有 last_seen 元数据更新，整个 HTTP 查询不能称纯 SQL 只读。静态 SQL 一次核两容器身份，不新增库存账或 N+1。

### 重复销售开单身份来源（2026-10-04，R9）

`GET /sale/:id/reorder-source` 保留 SALE_ORDER_VIEW 门，controller 将 raw ID 和真实 warehouseIds 委派 `sale.reorder-source.js`。来源 ID 严格正安全整数；同连接显式只读 RR，按原单 ID 三批查询头、全部物料、全部商业组及版本/组件，先核完整头仓、所有物料/历史组仓范围再返回白名单身份。不读旧价格、资金或运输；NULL 范围全仓、空范围拒绝。普通返回 productId/历史基本单位/基本量，商业 kit 通过历史 version 准确解析父 kitId；当前未 superseded 的零目标组仍有商品身份，普通商业组必须准确一个组件，其单位优先组件历史快照，缺身份或多组件 fail-loud，不猜商品或降级模型。最大200身份沿原创建上限。当前主档、单位、客户报价及套当前版本由各原接口重新授权读取。

原 POST /sale 的空白创建和载荷指纹幂等契约保持。仅 `X-Sale-Repeat-Create: 1` 请求，在新请求进入幂等事务、业务4xx且 rollback 成功、尚未开始 commitFulfillment 时，附 `data.saleCreateNotExecuted=true`；body 不能冒充 opt-in。pending、回放领域冲突、未知提交或 rollback 失败没有该证据，客户端必须保留原请求。未增加任何查看/创建/资金权限，没有新迁移。离线服务/路由/控制器见 `test:sale-reorder-source`；实际 SQL、索引性能、MySQL RR/并发及回滚仍待隔离数据库验收。

本人 request-status 的 `sale.create` 成功结果另核精确 requested/matched 动作（base 或原16位载荷指纹）、`sale_order` 资源类型与安全ID、data.id及原资源存在。普通销售核完整头仓及所有物料 COALESCE 仓，当前范围外或缺原单拒绝；不增加当前 SALE_VIEW/CREATE 查询门。pending/not_found 不编造成功或查询原单；原套单及其他动作领域范围规则保留。

### 独立报废API与窄回执领域（2026-10-04，R10第一段）

/disposals新create/update的schema与service均只接受disposeType3，历史详情类型仍1|2|3。update/submit/approve/dispose锁原头后同连接FOR UPDATE读取全部原明细，不JOIN主档或过滤旧行；空、未知或含1/2整单拒绝。旧reject/cancel、原自批allow_self_approve与范围规则保留，R3待办继续所有原可见status2，不按方式过滤。没有新增审批实例、迁移或写权限。

POST /disposals/:id/dispose由controller提取原请求键委派service；缺键拒绝。原成功回放返回{id,disposalNo,disposedValue}，以同事务当前读核operation row的实际action/resource，不二次扣库或入台账。system本人request-status只在requested/matched涉及disposal.dispose时调用新领域guard，不改变其他kit/箱贴/split规则；成功资源缺失、跨单/动作/仓范围拒绝。首发成功rollback证据仅本域，未知重试4xx不得冒充可另发。离线真实service/controller/routes回归test:disposal-transition已接Tests CI static job，SQL可执行性/EXPLAIN/真实RR与事务仍待数据库验收。


### 采购退货原单协调门（2026-10-04，E1）

采购退货创建与采购 `closeRemaining` 仅对下一次事务设置 `READ COMMITTED`，不改 SESSION/global。创建在同一连接准确解析原 PO（ID 或显式原单号），取得 PO 排他门后重核供应商、仓库、单号与范围；折算基本量后以准确 POI 校验原价和语句级当前可退预算。不能把外层锁当作相关子查询的当前读证明。

确认、取消与实际仓库出库共用 `returns.purchase-lock.js`：事务前同连接只定位身份并早核范围；事务内 PO 共享门→PR 排他锁→当前完整 PRI→WT→原库存/账款。锁后身份漂移、跨 PO/商品或来源孤儿拒绝 409。真实无来源历史（PO=NULL 且全部 PRI.purchase_item_id=NULL）仍合法，包括仅历史文本单号；不据文本自动关联 PO/AP。出库只采信锁后 WTI/PRI，不以 controller 的 pool 预检金额、数量或身份执行。原销售/套单/返货分支和权限不变。

收货 `closeReceiving` 在 IT 后、状态变更和 tryFinish/settle 前，对准确来源 PO 升序取排他门并当前重核完整来源和范围。`closeRemaining` 的结算窄传 `sourceReadMode:'current'`：保持完整来源断言、原 upsert/确认/快照，仅在已经持有 PO X 的 RC 事务中避免反向锁 IT/PRI；其余 recompute 默认原锁读。

退货账款调整按对账单升序→准确 AP 当前锁读，锁后身份或成员集合变化拒绝、不追锁新对账单；仅这条调用 opt-in 当前成员行投影，四位金额写回，其他刷新仍原聚合。取消核全部当前关联 WT/已发异常，同连接传原范围、操作者与内部 PR 归属；实物未归还保留 PR 状态并返回 pendingCancel，controller 202 与终态 null 响应兼容。没有新增 PR 修改/删除或 confirm/cancel 资源回执。离线专项已接 CI；MySQL SQL、锁等待和实际 RC 可见性仍待隔离验收。

准确 PO ID/全部 PRI 来源仍合法的历史单允许采购单号 NULL/空（原 create 可缺省该字段）；有非空文本必须精确匹配原 PO。不从文本补来源，新 create 存真实 PO 单号。

E1质量窄修（2026-10-05）：共享退货账款 helper 的初始普通 identity 读为空时，同连接按原准确 type/order 条件 `FOR SHARE` 核当前存在性。当前发现账款即409 `RETURN_PAYMENT_CONTEXT_CHANGED`，要求整笔回滚重核；不在已锁账款后追锁对账单。当前确实无账款仍返回原 null。此边界也覆盖先读普通金额/model、建立旧RR视图的销售退货；PO门不能作为销售AR存在性证明。

### 2026-10-05 H1：不可变处理来源与永久操作基础

真实 mount 为 `/api/disposals`。新增 `POST /handling-sources` 沿 `inventory.disposal.create` 保存普通处理意图；列表/数量详情沿 `inventory.disposal.view`。请求体仅 `intentUuid/operationUuid/productId/warehouseId/unit/handlingType/quantity`，不能伪造旧处置来源。原值先核正安全整数、准确36字符UUID、两位正基本量与当前商品整数策略，当前启用商品/仓库、基本单位及仓范围先于重放；不读库存作承诺。controller保留原始单值参数，数组/空值/指数ID不能变成默认合法值。分页1–100000、每页1–100，范围在count/LIMIT之前，count/page/批量关联预算共用一个只读RR连接；空范围不取连接，空页不发空IN。

`disposal.handling.operations`按领域全局operation UUID、action、actor、原key、完整canonical载荷与SHA256持久防重。意图UUID另有唯一预算，来源/原响应/成功操作同conn一次commit，失败整笔回滚。无TTL、不以单头状态猜success；原创建响应保留revision1，后续协调revision变化不能覆写原ACK。`GET /handling-operations/:operationUuid?intentUuid=…&action=disposal.handling.source.create&requestKey=…`仅认证读取本人精确原结果，校验当前原仓范围及操作/来源/载荷/资源/响应身份，不附目标单据或价款，不授写权或原单VIEW；pending/not_found仍待核对。H1目前只识别普通来源创建action，未来操作未开放。

迁移279源码增加来源/关联/持久操作/旧单转换四表及三个目标头nullable marker；字符容量沿实际主档（商品code50/name150、仓code30/name100、unit20、用户名50），ID沿BIGINT UNSIGNED；数量DECIMAL(12,2)，原金额列不动。canonical原文存LONGTEXT并核JSON有效；UUID/hash用ascii_bin。列形状、具名CHECK、索引名/列序/唯一性/前缀、FK名/列序/父表/RESTRICT均以information_schema核对，缺失补齐、未知形状失败。历史目标line ID及旧处置item ID不设删除重建明细FK；证据不级联删除、不回填历史。这里只写迁移源码与纯拆句/结构核对，未执行DDL或schema对账；MySQL元数据规范化、重复迁移、索引/EXPLAIN及真实事务并发另验。H2正常目标创建、H3真实事实、H4解除、H5签认、H6UI均未实现。

279修补：外键constraint symbol在MySQL内属于全数据库命名空间，三个头marker须分别用`fk_dh277_sale_link/fk_dh277_pr_link/fk_dh277_disposal_link`，各段KEY_COLUMN_USAGE/REFERENTIAL_CONSTRAINTS名称与真实ADD声明一致。同表重复幂等repair可沿同名，不同表不能复用FK symbol；同表索引名`idx_dh277_link`仍可各表独立使用。新增离线迁移源码守卫检查跨表symbol唯一及metadata owner/name归属；这只关闭已发现静态命名缺口，不代替MySQL DDL验收。

279 CHECK漂移核对再次收窄：禁止对CHECK_CLAUSE全局LOWER/删括号/去introducer后比较，删除分组会把弱式当作一致。现对12个具名CHECK逐项使用`BINARY @dh277_check = BINARY <有限打印原文>`，保留标识符、字面量、空格及全部逻辑/比较/算术括号；状态和target字符串在CREATE/ADD显式`_utf8mb4`。只接受本迁移可推导的一个MySQL8打印形式，未知fail-loud；不自动DROP或重建未知约束。

源码依据（2026-10-05静读，非DB结果）：[sql_check_constraint.cc](https://raw.githubusercontent.com/mysql/mysql-server/8.0/sql/sql_check_constraint.cc)的print_expr使用QT_FORCE_INTRODUCERS；[item_cmpfunc.cc](https://raw.githubusercontent.com/mysql/mysql-server/8.0/sql/item_cmpfunc.cc)的AND/OR、IN、IS NULL/IS NOT NULL各保留括号，[sql_yacc.yy](https://raw.githubusercontent.com/mysql/mysql-server/8.0/sql/sql_yacc.yy)只展平同类AND/OR；[item_func.cc](https://raw.githubusercontent.com/mysql/mysql-server/8.0/sql/item_func.cc)比较/算术有各自括号、函数保留参数打印；[item_json_func.h](https://raw.githubusercontent.com/mysql/mysql-server/8.0/sql/item_json_func.h)确认JSON_VALID为bool，打印不加<>0。官方[check_constraints.result](https://raw.githubusercontent.com/mysql/mysql-server/8.0/mysql-test/r/check_constraints.result)也表明CHECK_CLAUSE是AST打印，而非原DDL括号字面串。实际有限原文直接列在279及本域测试；单纯保留原DDL串同样不能证明重跑一致。

守卫提取迁移真实SET检查条件，用本域有限表达式模型执行12个canonical正例、未知形式拒绝和缺约束ADD分支；两个弱式反例分别允许TERMINATED A=R=E=0、NULL evidence+bad-json response，而正确分组拒绝。这里只证明源级打印推导/判断模型，MySQL首次执行、CHECK_CLAUSE精确打印、幂等重跑和元数据对账仍须在独立环境验证，未修改已执行迁移。

## 2026-10-05 H2：可选来源的原创建事务

普通 `sale.create`、`createPR`、报废 `disposal.create` 在各自原 conn 内接严格 `disposalSource {sourceId, expectedRevision, operationUuid}`；仅 POST 接收，销售 PUT/adjust 和报废 PUT 在 schema strip 前拒绝该字段（含 null），kit-v1 与 repeat-create/source 组合拒绝。commercial schema仍从不含来源的原普通头定义扩展。原 CREATE 中间件加载权限，有源 controller 再沿 `hasPermission` 条件核 `INVENTORY_DISPOSAL_VIEW`，只传内部授权结果；无源不新增权限查询、不运行关联接点或读新表、原 generic 载荷逐字段保持，不补 null/undefined 来源字段。

锁/顺序为 source X→领域永久完整身份当前核对→仅新操作 revision 与当前基础 Q/A/R 预算→原 hydrate/fold/准确 PO 校验及当前主档→真实基本量 A 对同一预算比较→原头/明细/事件→按新头 SELECT 真实单行 ID→link、nullable 头 marker、revision 和永久原响应→原 generic 完成→原一次 commit。动态目标表/归属列/单号列仅取闭合静态映射且按 SQL 标识符规范校验。link/marker/永久结果任一失败整笔回滚；无永久结果而 generic 已成功明确 409 待核对，不能事后补关联。永久回放在旧 revision 拒绝之前，不依赖 generic TTL；用冻结 link 身份/A、原 minimal DTO 和当前头 marker/完整仓范围核对，允许原头软删、以后合法部分关闭缩量/删行，不重建或改写原响应。

本人永久操作新增精确 `disposal.handling.sale.create`、`disposal.handling.purchase_return.create`、`disposal.handling.scrap.create` 三 action，继续本人 actor/key/intent/operation 身份及当前源/目标范围核对，仅认证，不附目标价格或授 VIEW/CREATE。原 SOURCE_CREATE ACK 形状不变。279 源码未改/未执行；本批离线 SQL 边界与回滚模型不能替代实际 MySQL 事务/锁等待验收。


## 2026-10-05 H3：关联目标行与实际出库接点

原目标头 X 后按 `disposal_handling_link_id` 主键当前 `FOR SHARE` 读准确 link，核 target 类型/头、冻结商品/仓/单位及 A/R/E 结构；marker NULL 不查询新表，缺列/畸形值拒绝。所有本批原写路径不读、不锁 source；预占客户 X 前新增读取仅为 link 当前读，不建立 RR 一致视图。原无来源业务和授权保留。

关联普通销售 update、占库期/执行期 requestAdjustment 及关联报废 update 拒绝重建；销售同仓 reserve/release/分批派发保留，但新操作的唯一行 ID/商品/基本单位/仓/量须与冻结 link 精确一致（quantity=A），reserved=0 或释放后也不能换仓。原取消/部分实发结案可沿原逻辑缩量、删行，历史 A/line 不改；取消、删除和原成功回放不靠当前 SOI 重建原身份。PR 没有 update/delete API，本批未新增。

WT ship 事务前固定任务归属并拒绝 supplied saleData 的错 SO；原 SO X→WT X 后再次核准确任务归属，不能在持 WT 后追锁另 SO。link/marker/范围在原成功 ACK 前核；仅新 linked 实发在 ACK 后同 conn 当前读唯一准确 SOI/WTI，重建量和单价。事件 totalAmount 保持 SO 全单总额，原实扣、应收/成本、回执和 commitFulfillment 接点保持一次。合法成功键在后续结案缩行/删行后仍返回原 ACK。

linked 软删仅 SO X 后作保守非锁 RR 事实门，不新增 WT S/X：取消/改单标记、未终止任务、仍锁容器或非实发任务未归还的 status2 箱均拒绝；WT7 正常已发箱不是待归还。包含软删历史任务，不把非锁读称作当前读。H3 未接全历史执行 E 汇总、解除或 ready 状态转换；这些留 H4 共用 provider，未执行 MySQL/迁移/应用验证。

H3规格窄修：linked 新派发在原成功 ACK 后先 `FOR SHARE` 读取完整当前 SOI，核 sole 历史行/商品/单位/仓/精确 A；然后沿原 `dispatched_qty < reserved_qty` SQL 选余量。先过滤会隐藏零预占或已全派发的额外行。NULL marker 保持原 SQL，原 ACK 不读当前行；合法固定单行已无可发仍原 400，不误报身份 409。

## 2026-10-05 H4：共享执行事实与一次解除

`disposal.handling.facts` 只使用 caller conn，不取 pool、不启事务、不锁 WT/WTI/容器/箱。来源列表/详情的原只读 RR 与新解除事务共用它：三个目标类型的头、当前行、永久创建操作批读，完整历史 WT（含软删）、WTI、流水、仍锁容器、packages、报废台账及准确 POI 分开批取，再按准确身份聚合；不 JOIN 扇出、不逐 link 调目标详情。静态表/列映射经 SQL 标识符校验，空集合跳过。来源 count/page/budget/facts 同连接快照，Q/A/R 原预算不改。

来源数量 DTO 增加 `originKind: ordinary|legacy` 与 link `state: ACTIVE|TERMINATED`，用于解释普通意图/旧签认来源以及 R0 终结；不暴露旧单 ID，也不作为授权依据。目标 id/no/path、客户/供应商仅在 controller 从真实 `hasPermission` 得到对应 VIEW 且头、全部当前行和全部历史 WT 仓范围都合法后附加，query/body 自报权限无效。缺证据仅返回通用 pending 原因，不由 ref_no 猜链接。

`POST /api/disposals/handling-sources/:id/links/:linkId/release` 严格接原 UUID、正安全版本和 1–500 字说明，路由 source/link ID 也纳入 canonical 载荷。自己的下一事务显式 RC：source X→准确 PR 原 PO S（适用时）→target 头 X→link X；不新增事实表锁。当前完整来源/关联/marker/目标范围身份先于永久原操作重放，原 ACK 先于新 revision/预算/TTL 事实拒绝。仅新操作核 revision、全来源预算和闭合事实，绝对写 R=A−E，link 与 source revision 各 CAS affectedRows=1，version1 完整冻结证明、固定响应和永久操作同 conn 一次 commit，失败全 rollback。

精确 action 为 `disposal.handling.link.release.<linkId>`，resource 为 `disposal_handling_link`；本人结果仅原认证、原 UUID/action/key/actor/intent 及当前完整范围，固定 DTO 只有 sourceId/linkId/E/R/revision。冻结证据重算校验真实创建身份、终结/任务/流水/实物及必要字段；成功重放不因后续 revision、缩行/删行或流水 TTL 重算、重释。SO 无 shipped_at 列；无 WT 的 SO 强证明要求真实 task_id 及 SOI shipped/dispatched/reserved 字段明确存在，WT 的 shipped_at/取消/调整标记仍须明确。未知形态 fail-loud。279 未改、未执行；H5 签认、H6 UI 和供应商退款尚未接入。

H4 规格窄修：SO4 必须有准确正量 WT7 实扣 E>0；仅 WT8 或缺全部实发历史仍待核对，不能由当前 SOI 推 E0。legacy 授权改用纯 `proof.conversionIdentity` 核完整固定转换 DTO、全旧行一对一来源、来源冻结主档/创建身份/原响应与成功永久 operation；canonical null 或只有 id/originalDisposalId 不能授权。`disposal.handling.legacy.convert.<旧单ID>` 与 `SHA256(stableJson({version:1,head,items,approval}))` 固定，items/DTO sources 按旧行 ID 升序。payload 严格含 originalDisposalId/operationUuid/snapshotFingerprint/reason；头/行采用已定原199全部字段加头279 marker、准确 DECIMAL 文本与 JSON 时间，原响应每源 revision 固定1，当前协调版本不改原 ACK。H4 只验证该冻结协议，不实现 H5 serializer、路由或创建。

release 已持本源 X 后，全转换来源与原永久 operation 仅同 conn 非锁批读不可变身份/原响应，不锁其他 source，避免 sourceA X→sourceB S 的交叉解除环。缺、重、多来源、错映射、错 actor/key/body/hash/resource 或旧快照 fingerprint 不符均在新解除占位前拒绝。

H4 质量 PR 窄修：共享 evaluate 对每个采购退货 WT 要求 `sale_order_id` 字段明确存在且严格 NULL，0/缺字段/任何销售 ID 均待核对；当前 `SELECT *` 和 version1 冻结快照都须保留这一身份。PR4 必须无已发证据且 E0 才可闭合、释放 A，夹带准确 WT7/正量实扣也不能释放 A−E。PR3 当前 A/全集 E=A/实物闭合的 R0 规则保持。仅事实条件变化，无新增 WT/物理锁、查询或279变更。

## 2026-10-05 H5：旧批准整单签认与永久回执

新增真实 `/api/disposals/:id/conversion-snapshot`（原 VIEW）和 `/:id/sign-conversion`（原 VIEW+APPROVE），原 ID/当前整仓范围由后端核对。预览用一个显式只读 RR 连接读取原头及 `inventory_disposal_items WHERE disposal_id=? ORDER BY id`，不 JOIN 商品、不筛软删或漏掉物理缺档行；返回完整 version1 快照/指纹及已有转换最小摘要。共享 serializer 包含原199头18字段（加279 marker）及全部11行字段，items 按 ID 排序；qty 两位、金额四位采用准确 DECIMAL 文本规范化（只消除多余零，不舍入异常量/估值），Date 沿真实 JSON toJSON，不用当前主档名称、单位或参考价覆盖历史。

签认 body 严格只收 operationUuid/snapshotFingerprint/reason（1–500字）；路径原 ID 进入 canonical payload。自己取得 conn，原头 X→全部旧行 X→actor S，自批仅当前 allow_self_approve=1，role1不默认豁免。当前写授权/范围先于永久 ACK，新签再核原 status3、至少1/2、完整全行基本量/类型/creator/批准/空 marker 及指纹；漂移409不自动重取。库存日志按准确 disposal ref、log source 或原单号取全部候选，台账按原ID或单号取候选，不先筛正确 move/SKU/仓隐藏脏痕迹。旧执行日期/任何候选拒绝；无日志单独不能证明未执行。

actor/准确 warehouse/product 父 S 在各自 FK INSERT 前取得，product IDs 排序；父仍存在的停用/软删允许保存历史意图，物理缺失整单拒绝。混合3也按每个原行创建独立 intent UUID，共享此次 operation UUID，一次非空 VALUES ? 批插；按准确 legacy IDs+operation 同 conn 回读真实 source IDs，不猜自增连续。原头/行/批准/updated_at不 UPDATE。conversion、全 sources 同 canonical 原 DTO，永久 completeConversion 后同 conn 校验 H4 conversionIdentity，唯一一次 commit；任一失败全 rollback。不逐行调用自提交 createSource，不写库存/资金/审批。

永久 action 为 disposal.handling.legacy.convert.<旧ID>，resource=inventory_disposal_conversion/真实转换ID，legacy_disposal_id准确且 intent/source/target 五字段 NULL。原 DTO 固定 id/originalDisposalId/disposalNo/operationUuid/snapshotFingerprint/sources，各 source revision 固定1并按旧行ID排序；永久 ACK 优先于新快照/主档/revision/已有转换门，不依赖 generic TTL。auth-only handling-operations 先识别合法转换 action，不伪造单一 intent，核本人原 UUID/action/key、完整转换/全来源身份和当前原仓范围；只返回原最小 DTO，无估值或当前预算。只读查询普通 SELECT、POST 重放当前 head/conversion读且不锁 peer sources；原 create/target/release 分支保持。原 dispose 的新执行在成功 ACK 分支后、库存维度/容器前检查已转换，原合法成功 replay 保留。279不改/未执行；SQL/隐式 FK/并发真实验证待隔离环境。

### 供应商退款 F1：非现金基础与原回执

`/api/supplier-refunds` 仅装配准确来源、列表、详情、创建、确认、取消及本人原操作查询；尚无 receive/会计出口。controller 使用认证中间件覆盖的 `userId`，不信 body 身份；写路由逐一挂本域权限并通过真实 `validateBody({parse})`。服务在同连接读取当前用户、存在的角色、权限及显式范围；无范围行表示不限仓，加载失败/畸形字段拒绝。列表 count/page 在同一只读 RR 快照中，PO/PR/RF 的完整仓范围在 count/LIMIT 前过滤。本人查询仅回原 `{id,refundNo,status}`，不要求 VIEW/写权限、不附付款价款。

非现金写的下一事务 RC 锁序为公司身份 S→用户/角色/授权 S→PO S→PR X→既有自身 RF X→收入账户 S→原 receipt 升序 X→statement 升序 X→AP X→原 entry 升序 S/当前 allocation 预算。新 RF 在完整父门和预算之后 INSERT；allocation 非空 `VALUES ?`，事件、永久操作与原 ACK 一次提交，任一步失败整体回滚。取消只改状态/本次操作者/时间及自身预算状态，允许原收入账户停用但仍存在，不重新绑定来源。

待执行源码迁移 280 是三张专用表，唯一 UUID/原单号/created-operation、refund-entry 对及预算索引；所有新 FK RESTRICT，历史原 OUT/原付款账户及冗余 AP/PR 等身份不新增后置硬 FK。pending operation 资源 FK 为 NULL；future own IN 与收到时账户 type 留空。列、索引、FK owner/列序/父表/规则和每个 CHECK 的有限 MySQL8 AST 打印形式均 fail-loud 核对，保留逻辑括号并使用 BINARY，不自动重建未知约束。CHECK 明确排除收到 type 和成功 resource 的 NULL/UNKNOWN 弱式。280 未执行，首次/幂等重跑、隐式父锁与并发须隔离 MySQL 验证。

原直付 entry 与原 receipt 使用独立自增计数，可合法共用数字 ID；准确 parent 决定 OUT 的 `(biz_type=2,biz_id,biz_no)` 三元组。只该准确三元组要求唯一，再校账户/公司/日期/本金，不能按金额等属性从重复三元组中挑一条。另一原单号同 ID 不误拒，也不代替另一 parent 的完整证明。


### 供应商退款 F2：实际收到与同连接固定结果

新增真实 `POST /api/supplier-refunds/:id/receive`，沿本域 RECEIVE、稳定请求键及严格 action body；controller 只取认证 `userId`。服务拆出共用 context 与有限 receive/postcommit 边界，原 F1 无 receive 的路径保持。普通入口先独立只读核本人精确永久原结果，未找到才用池读取 PO/PR/date 作为锁路由；该 locator 不能作为授权或来源事实。自有下一事务显式 RC：账套及真实期间门→当前 actor/权限/范围→PO S→PR X→本 RF X→收入账户 X→原 receipt 升序 X→当前 statement 升序 X→AP X→原 entry/本域预算当前读。RF 锁后重核 locator，首次普通来源证明读取在账套和 RF 当前门后。内部借用入口只接 caller conn 与服务器固定 locator，不取池、不 SET/BEGIN/COMMIT/ROLLBACK/release；已持公司/期间门的外层按内部标记复用。

当前对账候选由实际 `reconciliation_statement_items` 取得，不能只用旧 entry.statement_id；statement 门后、AP 门内当前重核完整成员集合，漂移拒绝，不晚追锁新 statement。真实 `refreshSettlement(conn,id,{currentRead:true,exactMoney:true})` 只在 F2 用 BigInt 全程汇总/四位字符串写回，保留 paid=min、balance=max、草稿及 total>0 结清规则；默认/E1 currentRead 数字 DTO 不变。

真实 IN、余额刷新、AP paid/balance/status、own allocation received、对账投影、准确供应商往来、专用事件、RF3/实际账户类型/资金绑定/凭证待生成与永久固定 ACK 同 conn 一次提交，任一失败全回滚。只有精确已存在成功永久操作可先于新闭期、启用/状态和额度门回原 ACK；内部借用回放及本人 GET 仍核当前本人、全仓范围、不可变来源和唯一准确 IN，不能按 RF3 猜成功。新操作继续完整写权限；HTTP receive 路由门不放宽。永久固定 DTO 不混入提交后凭证结果，F3 才接实际会计生成/核对/保存，借用调用方须外层 commit 后才调用收尾边界。280 未改、未执行。

### 供应商退款会计投影 F3（本地源码，未接数据库）

`voucher-supplier-refunds` 由 caller conn 批取已收到 RF、准确 IN、原付款/OUT、完整分配及永久收到操作。LEFT 驱动和独立 RF3 查询保留缺父证据；动态批量表/列名均经标识符校验，读取次数不随来源笔数增长。此域仅 company1、新 biz6；原引擎 1/2/3/5 与采购毛额白名单不变。历史证明不复用新退款的 PR草稿/AP余额准入，合法退货后投影、后续核销和其它已收到退款保持原来源。 收到永久操作先核 payload.id，再按原 actionBody 严格解析完整 operationUuid/可选 reason，额外字段拒绝；完整原原因与 hash 不被重建时丢弃。公司过滤只限新 biz6 的准确账户/退款父身份，缺父必须保留证据并拒绝。

F2 默认 postcommit 现在调用真实单笔 `settleReceivedVoucher`：新账套 X 事务内批取→先证明已有有效凭证→需要时沿原 accountMap/allocator/upsert→逐腿/hash/期间/来源证明→保存 RF 核对结果。完整已生成来源在后来闭期仍可核对；缺失或陈旧凭证走原期间门，人工红字不自动复活。错误/结果保存失败保持 pending，原收到 DTO 与资金/AP不变。`POST /supplier-refunds/:id/regenerate-voucher` 用原 ACCOUNTING_VOUCHER_MANAGE，实际事务及失败后重新保存错误的事务都核当前 actor、全查看权及准确仓范围。

结账的 biz6 来源门位于原 company X 之后、期间及其它普通快照之前，不反锁 PR/RF/仓库资源。新退款勾稽另用只读 RR 批取，单列四位回款、各来源分位投影/舍入差、净已付及逐 AP 差异；正负差相消也不能称一致。旧 gross 勾稽保持原口径。以上为源级/离线模型证据；真实 MySQL 可见性、锁等待、凭证与现场待隔离验证。


F3 修后凭证证明逐腿同时核科目 ID/编码、方向、分位金额、辅助类型及单位身份/名称：供应商 2202 的 aux_type 必须为 1，资金 1001/1002 必须为 0，缺失字段拒绝。原引擎 hash 保持不变，不能用 hash 相等替代辅助类型证据；实际 prove/default postcommit/closePeriod 共用此本域证明。


F3 凭证核对结果严格沿280现字段保存：generated 写完整证明所得准确正 voucher_id 与 NULL 错误；完整零分写 voucher_id=NULL 与「零分投影已核对/无需凭证」；pending 写 NULL 与最多500个字符的错误。RF没有 voucher_generated_at，不能伪写时间或新增迁移绕过。真实详情返回原 voucher_id/error，列表现8字段保持，未来UI据详情呈现；voucher_id本身不能替代完整来源/腿证明。

### 供应商退款补录 F4 的有限接点（2026-10-05）

仅 `supplier_refund` 新种类接原跨期申请/他人批准/执行。普通 RF `receive` 的稳定业务体仍只有 `operationUuid/reason?`；`backfillRequest/backfillReason` 在实际 controller 单独取出，申请键≤64、原因4–300字，不缩短普通 RF 的100字符键/500字动作原因。申请预核公司/当前用户/完整来源后释放连接锁，再独立插入原 `finance_period_backfills`，避免申请唯一键等待时持 company→application 反向门；执行仍 application X→company X→当前用户/角色/范围→PO S→PR X→RF X。批准期间关闭与原申请人撤写权均在任何 PO 前拒绝。

已锁申请以服务器 `DATE_FORMAT(approved_at,'%Y-%m-%d')` 取首次批准日期，不取今日、客户端或快照日期。内部 locator 与完整 RF 冻结身份在 RF X 后先核；借用原 F2 同连接执行，没有内层事务管理或池读取。申请写痕与真实 IN 同提交，随后才单笔 F3 核对与结果保存。永久申请核完整 actor/UUID/action/key/RF canonical body/hash/source快照，16位申请指纹只是附加校验；显式控制原因在 HTTP 同键复用中也必须一致。本人 `GET /supplier-refunds/backfill-applications/:uuid` 仅认证、精确原身份与当前完整仓范围，不加 VIEW/写权，不返回价款或自动 POST。

申请自己的所有关联资金必须准确只有一条（不先过滤 biz6 隐藏错误类型），再核 RF/方向/金额/账户/真实日/批准 override/backfillID 与 F3 完整源及凭证。`inspectBackfillVouchers` 新种类是同一只读 RR 的完整单源/prove，不调用生成或保存。结果沿实际260的时间/error300与280的 voucher_id/error500，无新时间列/迁移；零分有专有“已核对/无需分位凭证”结果，不能仅靠时间字段判生成。所有 SQL/等锁/真实期间行为仍待隔离 MySQL。

F4 共享来源窄修：`loadSources` 对本批 backfill IDs 一次批取全部 `finance_account_transactions`，不按 biz_type/金额预筛；每个申请必须恰一条且 ID 等于 RF 已绑定资金，再核原完整来源与批准身份。该门共用于单笔、批量生成与结账；已执行申请也沿 `originalFund` 全关联集合核对原 ACK/head 的准确资金 ID，不以按 ACK ID 单独读出的行代替唯一性。无申请的普通来源不加此查询，无新锁/事务/迁移。

F4 后提交窄修：`settleVouchersFor` 的种类读取也进入凭证失败隔离；读取失败不猜旧种类或调用全期间生成，返回原业务成功与 pending。申请错误按258/260的300个字符保存，保存异常仍返回 pending；RF278的500字符结果列不改。自动重试将种类读取及错误保存纳入逐笔隔离，一笔失败计 failed 后继续下一笔，旧 receipt_settle 仍无资金/无生成。无新 SQL 列、迁移、授权或业务事务。

### 2026-10-06：首次 MySQL8.0.46 CHECK 字符串边界修补

本轮专属临时实例首次执行 279，在 CREATE 后的精确 CHECK 对账中拒绝了自己创建的约束；此处记述合并前专属测试库的试跑，主线迁移号为 279 与 280。真实 `CHECK_CLAUSE` 的字符串边界包含反斜线及单引号两个字节（92、39），例如 `_utf8mb4\'sale_order\'`；追加 `NO_BACKSLASH_ESCAPES` 后只读元数据仍返回相同原文。280 原三张 CREATE 的诊断读取也确认同类边界，未记录为完整迁移成功。此前 2026-10-05 的源码打印推导遗漏该反斜线，不能作为真实数据库通过证据。

仅 277 的 `ck_dhl_target/ck_dhl_budget` 与 278 的 `ck_sro_resource/ck_sra_state` 的 BINARY 精确期望改为完整 `CONCAT(...,CHAR(92,39),...)` 字面构造；字符串片段不含反斜线转义，构造不依赖会话 SQL_MODE。CREATE/缺约束 ADD 的业务表达式、其他 CHECK、列形状、索引和 FK 保持原字节；不改已成功执行的 001–276。仍只接受各约束已知完整原文，不 LOWER/REPLACE、不删括号/空格/introducer，不自动重建未知约束。

本域离线测试提取迁移实际 SET，有限模型只接固定字面量或 CONCAT/CHAR(92,39)，分别核普通模式和 `NO_BACKSLASH_ESCAPES` 的同字节构造；不声称执行 MySQL SQL。正例固定真实打印字节，负例包括漏/多反斜线、去 introducer、括号/空格/大小写漂移，以及原预算分组、JSON 分组、收到 type 和成功 resource 的 NULL/UNKNOWN 弱式。首次红测 62/54/8 全为边界判断失败，修补后 62/62；精确 before/after 与日志保存在 `/tmp/go-live-runtime-migration-cu8oo1xn`。真实首次继续、幂等重跑、元数据和写入约束反例由独立数据库 runner 验收，结果另记，不据离线绿推定通过。

### F5/F6 退款来源与统一待审

getSource在原已授权RR快照内additive返回canonical PR items、paymentRecordId与currentPaidAmount4，原ACK、预算与锁规则不改。itemLabels只取同次已读PRI保存product_code/name/article_number/spec/color，canonical frozen原行仍不含展示主档猜值。findById additive confirmAllowed从当前已完整授权actor推导，写服务仍重核。

统一approval pending的RF metadata独立于BIZ_DOC_META六类与旧DOCUMENT_PENDING_META三类；真实RF created_by/remark/refund_no、creator.real_name与created_at作为VM，RF1动作confirm，所有engine ID NULL。当前RF actor和PO/PR关系/三仓范围在同RR只读COUNT/page集合前过滤，未知require/SQL在有限VM夹具throw；该夹具不是MySQL执行或锁并发证明。

E7 B 提交后详情隔离：execute 首次执行与已执行重放、regenerate 的最后 findOne 查询/JSON 格式化均在业务提交已确定成功之后单独隔离。锁行/种类查询明确 SELECT 原字段和 APPLICATION_NO_SQL alias，返回稳定 id/applicationNo/bizType/bizTypeName、原 result 与 postingPeriod；详情失败只置 application:null、applicationPending/applicationError，不改 voucherResult/voucherError。RF 重放读取已保存逐笔证明，不重生成或写 metadata；提交前失败正常回滚，commit 抛错仍拒绝，不猜提交是否成功。旧 payment/receipt/receipt_settle/refund 的授权、事务、原期与凭证策略保持。


### 成套配件对齐商品资料（2026-10-07，本地实现）

成套主档增加分类、供应商、基本单位、型号、颜色、供应商型号、进价及备注，沿商品字段名；引用非空时核启用未删主档，列表/详情一次 JOIN 回显名称，避免逐行查询。新增迁移 282 按列元数据、索引名字与列序、外键引用 schema/规则核对并幂等补齐；269–281 不修改。旧资料缺字段继续可读，旧 API 的 referenceUnitPrice 保持价格 A 兼容。

创建/修改接受旧 code 字段但不采信指定值。新建在同事务调用 generateMasterCode(K,kit_definitions)，明确编码唯一键撞号才回滚并取得新连接事务重试；不是在旧 RR 快照中重复 MAX。成功原键仍只返回原主档与版本。编码编辑只读，旧码不重排。

四档售价保存在不可变版本，A 沿 reference_unit_price，B/C/D 新列可空以保留未知历史；版本 DTO 保留 NULL，资料顶层显示 NULL→A 的有效价。新建空档按独立进价和 loadPriceRates/computeTierPrices 计算；编辑 undefined 表示原档，null 表示员工明确清空后按进价计算；明确 0 必须保留，五位小数与超界拒绝。referenceUnitPrice 与 salePriceA 同传必须一致。只改价格复制原组件依据，旧版本与订单不变。

2026-10-09销售样板行备注：正式商业组和新建套装预览均接受可选remark（200字符，与普通销售行一致），仍拒绝未知字段。备注存于已有metadata_json.input，不增加迁移；数量和备注不参与原报价身份比较。只改备注保留原商业组、版本、quote/entry与金额快照；旧调用省略时保留备注，显式空串清空。保留组的单次CASE UPDATE同步metadata_json，不新增逐行查询或写入，不影响物理组件/预占事实。相关离线回归接入既有test:sale-commercial与test:kits-composition入口；本地MySQL与GUI结果另记验收记录，不能据离线测试声称线上通过。

### 2026-10-09 普通销售单加入套装的编辑兼容

findById对历史普通单返回由当前头、全部物料行及执行数量生成的editFingerprint。普通编辑送expectedEditFingerprint；首次加入商业组时还带expectedRevision:0。update/adjust/原单commercial-preview仅在编辑上下文允许此组合，不放开create/预占/释放/发货等动作的revision要求。写事务先锁原单、核范围和请求键、处理原键回放，再读取同事务头/行比较指纹、原资格及商业revision；基线不一致409，不能覆盖另一份草稿。纯普通旧客户端不传指纹时兼容原合同，新统一编辑器总携带指纹。

转换原键的动作身份按冻结载荷取sale.update.<id>/sale.adjust.<id>，成功转换后的同键请求仍可回放；新键expectedRevision0则拒绝。纯普通载荷保留sale.update:<id>/sale.adjust:<id>及既有载荷指纹结构，只有提供新的编辑基线才附expectedEditFingerprint；原商业更新载荷哈希不增expectedRevision字段，避免破坏历史回放。仓库范围在回放前核对原物料及本次目标，原状态/处置来源/改单冻结与执行差额规则保留。沿现有商业组保存、stable物料行和同任务未确认派发替换，不新增迁移、库存写入口或扫码算法。

2026-10-09 发布整合：`GET /kits/finder` 的可选 `categoryId` 使用正安全整数合同，分类本身与所有后代同时约束列表和计数 SQL，且仓库范围校验先于分类查询。`test:kits-composition` 包含 `kits-finder.test.js` 的合同、参数、计数及范围回归。查询继续在只读事务中分批，不改变库存参考、价格、选择资格或业务上限。

### 2026-10-09 收货选择与单位汇总只读适配

收货列表移除重复的数量进度展示列，完整分单位进度在详情由全量明细计算；原闭环汇总保留；新增草稿编辑资格时额外一次批量全容器统计（含历史容器），总查询次数固定，不增加按商品分组响应或逐单补查。列表总数、范围、排序与金额/状态机写链保持。

`GET /inbound-tasks/purchase-items?bounded=1` 提供200条有界批次与真实总数；按采购创建时间及采购明细ID稳定排序，前端复用5,000条收集上限。确认核对用 `purchaseItemIds`（逗号分隔正整数、至多200个）精确读取完整已选来源，仍施加当前仓库范围，不能由当前搜索结果推断失效。只有显式只读浏览传 `readPage`；`createManualTask/createFromPoId` 按指定ID取齐，永不附加LIMIT；本轮编辑并发保护改为先按ID锁采购头、再锁采购明细，然后读取当前已提交分配量，详见下节。原数组读取调用保留兼容；读取限额不允许传播到写入验证。


### 2026-10-10 收货草稿更新事务

`GET /inbound-tasks/:id/edit-context`、`GET /inbound-tasks/:id/edit-purchase-items` 与 `PUT /inbound-tasks/:id` 使用独立更新权限及当前仓库范围。原单基线由头、完整原明细及可信采购来源事实生成稳定SHA256，不能以秒级更新时间判断并发。写事务先锁原收货头并核范围、资源请求 `inbound.update.<id>`，再锁原明细及全部未删除容器；回放仍先复核当前范围，并校验原载荷身份。真实草稿门、来源完整性、重复来源、供应商/仓库固定与原指纹在事务中复核。

创建与编辑只对下一事务设置READ COMMITTED，不改连接SESSION隔离级别；按排序后的采购头→采购明细加排他锁，再聚合当前已提交的收货分配量。编辑余量排除自身原单的分配，客户端不能任意指定被排除单据。原行使用批量CASE更新，移除行按原ID，新行用非空VALUES批量插入；保留行ID及原快照。公众精确查询最多200 ID、有界浏览最多200条，内部原单回填/写入取齐完整来源，不设置200行单据上限。资源回执查询额外核当前查看权、原单当前范围及请求所属员工；首次未执行的明确4xx才返回 `inboundEditNotExecuted:true`，提交结果未知不能声称未执行。

新增幂等迁移284仅补 `inbound_tasks.freight_type` 与 `freight_amount DECIMAL(14,2)` 可空列，按information_schema核同名列完整形状，未知形状失败；不回填历史值、不自动授予新编辑权限。运输记录不接会计或库存链路，只有草稿允许更新。

收货运费记录的路由与服务共用域校验：使用普通十进制文本的严格两位检查及DECIMAL(14,2)上界，不借用数量浮点容差判断金额精度；高值超过两位仍拒绝，合法最大值精确落库。该例外不更改商品单价、授信和其他金额的四位契约。


### 2026-10-10 收货新建幂等与本人结果核对（本地源码）

`POST /inbound-tasks` 的手工选行和整PO入口接认证userId与可选原请求键；新客户端固定 `inbound.create`，完整实际JSON排序后的SHA256随成功回执保存。复用既有 `beginOperationRequest/completeOperationRequest`、唯一键及重复INSERT后的FOR SHARE；本域必须同键变正文409，故不调用允许不同载荷新建的通用 `beginCreationOperationRequest`，不改变其他领域。头、准确来源行、created事件及成功回执同conn一次提交。原成功回放先核本人实际operation元数据、原正文和当前真实单据仓，再返回原ACK；不因后续来源余量或状态变化重算创建。

本人GET固定action并携原warehouseId与64位requestFingerprint，query schema显式保留这两项。当前VIEW及原仓在not_found时也校验；success再核实际action、resourceType/resourceId、taskId/taskNo/warehouseId/正文指纹与真实头。宽prefix命中新建域不能绕过查看权限。撤CREATE仍可在VIEW和原仓范围内只查本人结果，不获得写权。首发4xx仅在业务commit开始前且rollback已确认时附 `inboundCreateNotExecuted`；重放、5xx与commit不确定均不声称未执行。旧无键HTTP/内部调用保持原响应形状与业务约束，明确不受本次幂等保护；未增加迁移、库存或财务动作。

### 同事务变更记录（2026-10-10，本地实现）

286 的资源内唯一业务键按 information_schema 核完整列序、三列唯一性、无前缀、BTREE、可见性及升序。不能仅按索引名和列名接受同名的前缀唯一索引，否则不同业务键可能撞短前缀；未知形状直接拒绝，迁移不擅自覆盖现有索引。

迁移286在原 `document_operation_events` 加可空版本、JSON正文和资源内唯一业务键；旧正文保持未知。销售编辑、占库期/执行期改单和取消沿原订单锁、范围、基线/revision及请求协议，同conn在覆盖前读真实旧行，写后读最终新行，再写有效差异和原回执。行重建ID不参与语义比较，记录仍保留实际旧新行及组件关联；原业务revision/状态推进不被审计重新定义。数量两位、显示单价四位，既有八位基本单价原值另留，商业组保留lineKey、版本和物料关系。原因选填，空值为未记录；不复制客户联系方式或完整请求体。

本批入口以既有16位载荷指纹绑定新回执，同键异正文409，原action和结果查询协议保持；旧空指纹不伪造原意图。有效差异写入失败回滚业务和回执。明确受业务审计处理的成功请求（含回放、无语义差异）在原技术日志标记 `document_change_handled`，业务记录查询不将其兼容投影为第二次修改，旧NULL仍按原规则读取。

商品主档和批准改价的权威价史仍是 `product_price_history`；新记录仅关联真实历史ID，主档按UPDATE后最终DECIMAL决定改价，批量VALUES先判空。批准人取当前认证操作人，申请人单列，审批旧值取批准时商品行锁；原批准状态/revision规则保持。改价申请状态码 1 的列表与详情读取 `approval_id` 判定草稿或待审批，提交成功后才显示待审批；无匹配流程的失败仍保留草稿。价格表沿父行锁记录最终集合增改删。记录读取先核原VIEW和资源范围，销售历史差异改前/改后任一仓越界均隐藏整条事件，包括摘要、原因和人员；公开DTO白名单剥去指纹和未知字段。销售坏/未知正文不退回可能越界的摘要，其他已授权类型保留旧摘要兼容。新增product与price-list类型沿既有查看权，不扩展仓库价格权限。

销售活动的历史关联不由当前头仓、现存明细或正文里的仓库字段授权。`document-activity.service.scopeSaleHistory` 批读实际改单和未删除任务，校验准确销售归属及当前任务仓范围；缺失、错单、矛盾或不可解析关联隐藏整条事件。一次事件涉及多个任务时必须全部可读，不能部分裁剪后公开共享原因/人员。隐藏审计对应的旧销售事件摘要也不重新露出；同仓历史和当前销售的合法信息保留，管理员可见实际同单A/B任务，但坏关联仍拒绝。关联仓库操作、执行事件、扫码及箱资料使用授权任务集合；波次和采购退货的同一进度/关联操作入口也复核实际任务范围。不改变原销售详情/销售导出DTO、写事务或状态机。实库反例与详情/现有Excel边界纳入原 `smoke:change-records-owned`，离线批量授权守卫沿 `test:change-records`。

销售活动在合并关联仓库操作记录前，也对这些记录的实际任务归属、改单关联和明细仓范围应用同一整条事件校验。关联不存在、归属不一致或记录形状无效时隐藏整条记录。校验按批处理，真实同仓的保留记录仍可见。专项回归接入现有 `test:document-activity`。

`document-history-scope.js` 共用已知v1形状、实际关联与整条明细范围判定：公开叶子必须为标量（人员名/角色为字符串），只允许任务/价史ID集合数组，嵌套坏形状整条隐藏。销售/交接明细仓库ID须为正安全整数，布尔值、缺失和非规范字符串不可经Number强转获得授权，管理员也拒坏关联。销售正文自称版本而数据库版本标记缺失/不一致也不得退回摘要；真正NULL标记且正文无version的旧操作记录保留授权兼容。数字字符串形式的旧业务事件ID仅用于摘要去重，不作为正文关联授权。交接批读及直接取消/改单详情自行复核完整审计关联与改前/改后仓库，不能依赖只有销售入口传入的允许ID。波次任务数和关联订单摘要先按实际获权集合生成。改单申请及确认资料还须实际改单父销售与任务父销售一致；直接详情对矛盾关联409 `WAREHOUSE_TASK_HISTORY_INVALID`、已删除任务404，范围拒绝仍优先于资料查询。


### 2026-10-12：预占明细连续快照读取

原无readMode调用保留旧分页DTO与事务语义。新readMode=snapshot首次在同一RR只读事务捕获来源/绑定和概要，提交成功后仅进程内按100个展示行序列化分块缓存；销售来源最多10000、绑定最多20000、原解释helper的任一SELECT最多50000行，超限拒绝而不截断。新模式所有SELECT使用MAX_EXECUTION_TIME(8000)，缓存单份8MiB、总32MiB/20份/每账号2份、构建最多3个且每账号同时1个；不保留连接，不新增表或后台清理器。

快照固定2分钟，不续租；token与商品/仓、原单关键词、账号/会话族/tokenVersion/当前角色三项查看权/当前仓范围绑定。每续批在新的只读事务先重新取角色权，再复核本批销售整单范围及公开采购头范围；授权变化、过期、进程切换/重启、错游标均409重新读取，不从另一快照续拼。返回扁平sale与binding行、固定readAt/expiresAt/总来源/总行数、准确offset/nextOffset。初次按keyword只筛来源列表，概要仍解释该SKU×仓完整数量，匹配来源数单列。默认旧分页、库存事实/预占/成本/在途算法都不改变。缓存容量不足503，不挤掉其它账号的活快照；同账号第三次建新快照移出该账号最旧快照。

服务/路由与缓存守卫在既有test:inventory-reservations入口可达；真实MySQL、并发与规模结果由本轮独立归属实例另记，不据离线绿推定生产、完整CI或受阻relatedEvents通过。


### 2026-10-12：当前库存估值来源兼容标注

findStockDrift保持原COALESCE(NULLIF(avg_cost,0),NULLIF(cost_price,0),0)及单位成本、数量、两位价值公式；同一产品只读SELECT追加CASE来源avg_cost/cost_price/zero_fallback，以原非零选择分支标注。主档缺失仍原按0估值并标零兜底，旧DTO无来源由客户端显示未记录，不猜历史采购批次。report.avgCostReconciliation仍取原前200行、原200行差额合计，仅追加matchedRows与truncated告知返回范围，不改变财务金额口径。

warehouse-tasks.ship的成本快照注释精确为本任务所发物料行在cost_snapshot首次为空时固化，已有快照保持；实际UPDATE、COALESCE与IS NULL条件未改。不同任务再发同一原销售物料行仍沿首次快照，不宣称任务独立批次成本，也不自动回填历史。

### 2026-10-13 采购创建入口与本人回执范围

采购controller在正文之后传入`scopeWarehouseIds`，新单service在写回执前核范围，并在原事务`FOR SHARE`验证仓存在、未删且启用。原键成功回放通过`purchase.create-receipt`核operation真实resource类型/ID、response.id及原PO当前仓，不复查新建资格。system本人回执入口按`receiptContext.matchedAction`实际命中的purchase.create动作调用同一核验，exact/base/宽查询皆适用；pending/not_found不虚构单据。原成功结果查询只沿现有本人授权，不增VIEW权，不扩通用receipt/role引擎。PROC03/SEC04普通合成allow/deny已实库验证，不能等同于受阻外部探针。

### 2026-10-13 第三批：绑定与授权证明边界

五报表时间条件与参数由`buildTimestampDateFilter`同步生成，保留原索引友好timestamp条件；九条带日期SQL按date→scope顺序，采购价趋势先productId。空范围AND1=0、不限范围null及独立无日期的库存仓价值/波次概览保持。新增纯函数捕获测试遍历11实际语句并反向恢复多余endDate，发现全部9条错位；真实SQL严格模式不关闭。

2026-11-18 库存周转在同一 SQL 快照取出入库、当前库存投影及历史端点。三处使用同一授权仓集合，先按期内出库选 30 个商品，历史核对只回溯入榜商品。按商品与仓库核流水前后数量的接续、变动方向及末笔与当前库存的吻合，然后从同仓当前库存扣除期后有向变动。单条流水、缺口、日期不完整或早于库存流水清理窗口整日边界时，返回 `unavailableReason`，期末库存、平均库存和周转指标为空。当前库存始终保留；超保留期时出入库量只反映留存流水。今天的期末使用查询时库存。覆盖 A/B/全仓/空范围、期后变动、单条流水及超保留期的回归见 `tests/reports-date-scope-bindings.test.js` 和 `npm run smoke:reports-values`。

2026-11-18 仓库运营看板可选指标查询失败时仅将受影响的响应字段设为 `null`，并在 `unavailableMetrics` 返回指标键。错误率同时依赖对应的扫码计数和错误计数，缺任一计数时返回不可用。其余查询结果以及成功取到的零继续返回。恢复后的同一接口移除对应缺失键。详情见 `npm run smoke:warehouse-ops` 的真实 HTTP 降级回归。

委派密码重置的授权helper只接受原`withLockedTarget`锁后actor/target；当前reset权限、既有角色子集和仓范围子集均先于原UPDATE。本批只调用纯读授权helper及完整service被mock的路由，禁止实际密码/凭据测试。采购范围第二批完成的是直接`purchase.create`及本人对应创建结果查询；采购计划转单旧键在scope之前的既有残留未修，不把direct创建修复泛化到convert链。

## 创建回执的事务内重放

调拨与盘点直接重试 POST，在同一连接用 `FOR SHARE` 核对实际命中的成功回执、资源绑定列、正文 ID 和当前原单仓域。调拨按当前调入、调出任一端可见。带创建指纹的调拨允许后续合法改单，原两端都不再可见时拒绝回放。盘点的作业仓必须一致。历史裸动作缺少正文指纹，调拨还要比对两端仓库和方向。同内容重试只返回原单，回执绑定不符报 409，仓域撤销报 403，不补建。

其他出库申请与拣货异常转盘点草稿重试也复用仓库作业回执校验。原单、回执和本次作业仓必须一致。转盘草稿还要求所有已锁的异常都已转入该盘点单，条数与回执相符。其他出库的历史裸动作还要核对回执快照中的商品数量、供应商、单价、用途、备注和是否下发。回执不一致或证据不足时保留原记录，返回 409，不另建单。

## ABC 分档结果与工作簿

`GET /stockcheck/abc` 和 `GET /export/abc` 先应用登录人的仓库范围、有效商品和仓库，再按 `warehouseId`、`abcClass`、`keyword` 筛选。仓库、档位和搜索条件不接受重复参数。分档依仓库、指标降序和商品 ID 升序排列，表格与导出使用相同的次序。

传入分页参数时每批最多 500 条。后续页与基于当前结果的导出携带首批的 `snapshotId`。整仓重算会换一批主键，即便条数不变，版本不符也返回 409 `ABC_RESULTS_CHANGED`。版本用于识别分档替换，不冻结商品名称等档案。旧客户端省略分页时仍返回数组。数组与工作簿均在一个只读快照内分批读取，超过 `EXPORT_MAX_ROWS` 明确拒绝。出库消耗金额按成本计，库存占用金额与统计天数无关。

## 2026-10-13 指定范围旁路与原销售操作

HTTP controller显式使用当前req.user仓范围，覆盖body/query的同名字段。采购plan.convert成功重放核原ACK所对应已转换计划行及当前PO仓，不能用新selection或整个未转换混仓计划替代原范围；本人GET按实际matched action核相同原资源。收货containers/suggestion先核任务仓，再核容器当前仓，保留既有GET动作权且不增PDA票据门。

库存指定六叶和ABC/cycle四叶接scope，明确正仓请求在读写前核权限；集合在汇总/COUNT/LIMIT前过滤。历史库存流水按原流水仓，当前容器按当前仓，transfer保持任一端可见。scheduler原内部默认null全局调用不改。全局warehouseId=0默认的读取保持原VIEW，写权限尚待业务决定，不能按这轮正仓修复宣称全局写已关闭。

普通销售reserve/release/ship保留原冒号action `sale.<kind>:<SO>` 与后端同键合同。PC提交冻结完整body/key/SO/action/actor/endpoint；存盘仅查询身份和正文摘要，完整正文只在提交mount内存。未知阻断三动作新键；mounted显式原重试先exact GET not_found，再在原created_at七日减两分钟时限内发送原body/key；重挂或冷进程只GET。原POST首次ship的null与GET/回放的tasks结果按既有合同分别验证，GET不猜当前任务或新操作资格，不加SALE VIEW。查询确认后用户可填写合法新批量。

新增领域守卫接原security-scan-remediation；shared operationRequest匹配、既有Kit流程与金额/单位规则不改。云端实际组件+HTTP/MySQL认证边界为内存夹具，不等于真实GUI、登录撤权、PDA或纸张。逐入口和失败证据见同一云端交接包第四批；受阻relatedEvents异常历史探针未运行或改写。

## 2026-10-13 第五批：请购创建与计划转换的原意图证明

新的PC请购创建发稳定原键。仅此领域在既有planning锁内按actor/key读取base及旧16位候选，固定action `purchase.requisition.create`；保存对validated原wire正文计算的完整SHA256和原仓，不把service默认值或客户端自报hash纳入正文。重放先核原ACK实际本人单据与原/当前仓，再比较完整正文摘要；不同内容409，多候选或旧ACK缺完整proof要求核对，不按新body另开action。缺key旧调用保持兼容，但不提供同意图恢复保证。

plan.convert指纹由原planId、purchase目标及去重排序itemIds构成；同键不同selection409。旧ACK由已转换且禁止编辑的原计划明细、PO链接及原响应组证明原selection，核完整原仓后仅在内存派生指纹，不写历史response_json。新GET带原64摘要；宽查询仍先核实际matched原范围。system按可信req.user传actor/scope，PR还传原key/warehouseId/hash，不增加VIEW；pending/not_found不猜业务成功。

沿既有operation_requests七日TTL，不新增永久proof表、不改变通用匹配或Kit协议。清理后不存在永久同键正文保证；超期未知必须人工核对，客户端不能依据not_found另键提交。实际HTTP/MySQL认证、权限和scope为内存夹具，与真实登录撤权不同。领域纯守卫及system可信context反向守卫接原test:security-scan-remediation。

## 2026-10-14 第六批财务写入与闭期证明

金融金额输入沿既有四位decimalMoney固定点，不依赖数据库DECIMAL静默舍入或可选账户后的间接校验。手工账款/旧直付/报销create-update先验，SQL传四位文本；API与事件仍数字，直付本金/累计/余额按单位整数计算，无浮点容差清零。原缺key兼容、资源回执匹配、补录/期间/账户→对账单→账款锁合同保持，不扩为新幂等协议。

期末完整性只读helper在原company X内复用voucher-engine原builder；共享engine只增加原buildFundVouchers/loadTaxMaps导出，正文、生成及金额/税口径不变。批取来源、凭证与全部分录，含自动修订/直接人工红字，不按status排除原冲销腿、不用hash相同替代分录证明。账本按company_id，来源沿原公司级合同；不补造历史、改科目分类或增加资金/AP反向锁。定向回归接原test:accounting。
# 2026-10-14 第七批有界接口合同

GET /auth/me仅增加hasUnrestrictedWarehouseScope只读布尔，严格来自当前authMiddleware的warehouseIds===null；缺失字段不授予任何写资格，不写身份/会话、不改变登录/刷新合同。inventory stock-policy、stockcheck cycle-rules及商品默认策略写入不再将缺失scope隐式当不限仓；调用方body不能覆盖可信独立上下文。保留各原route管理权限。

采购结束剩余沿原POST /purchase/:id/close，原正文{}、稳定X-Request-Key，action=purchase.closeRemaining.<id>；返回{purchaseOrderId,status:3,closedReason:'short_close'}。结束本次收货仍原POST /inbound-tasks/:id/close-receiving与{taskId,status:3|4}。共享requestStatus只接两个明确领域guard，原scope/资源/DTO身份核验包含未知结果，不改变operationRequest匹配器、原键或TTL；不凭旧资源状态猜新意图成功。

290新增普通销售净额basis及receipt，291增加每张SR的nullable净额意图标记（旧NULL不自动改成新净额语义），原SOI/SKU/仓/量价身份冻结；receipt以实际RTI唯一，不把SRI设唯一，允许同来源行合法分次。无向SO的外键反锁；迁移按information_schema列序/类型/默认/主键/索引/auto_increment及无额外FK/trigger形状fail-loud核，不DROP未知表、不回填或改已执行迁移。执行仅显式原guard迁移，不借preview自动bootstrap。

结账采购builder可选准确orderIds在原来源断言前限定候选；本期业务日期和本期凭证关联根均纳入，原金额/税额/来源错误继续复用，不吞外层异常掩盖本期缺口。未传范围的原全量生成路径保持。

### 分类路径编号校验（2026-10-21）

分类详情、更新、删除与状态切换的路径 `id` 共用 `validateParams`：只接受无前导零的正十进制整数字符串，且转换后必须满足 `Number.isSafeInteger`。非法编号返回 400 `VALIDATION_ERROR`，不进入 service；合法编号不存在仍沿原 404。认证与各路由原有分类查看、更新、删除权限先于编号校验，`/tree`、`/flat`、`/leaves` 保留在 `/:id` 之前。

`node --test tests/categories-route-params.test.js` 使用真实 HTTP、Express 路由、认证/权限/参数中间件、controller 与统一错误处理，service 和认证持久层为隔离夹具；不连接数据库，不替代真实登录或数据库验收。


### 已认可角色296：严格基线与完整诊断

296冻结用户认可的13角色元数据及完整before/after，仅35撤/3增，001—295不变。当前锁读整角色和授权范围后做binary逐项比较，本次事务显式RR以保护插入gap；任一角色差异均在授权写入前整体失败。全部目标重读后，13条同版精确修订回执与授权同事务；只有完整回执+完整after可原SQL重放。后改权、缺失/额外角色、同数换权、未知回执/半应用均不静默保留。

迁移SQL每条异常独立返回 `migration_error`，附角色、预期/实际数量及完整字段/权限差异；`migrate.js` 在同一执行单元中逐条等待 SQL，检查全部诊断后才写 `db_migrations` 成功记录。错误立即停止，不派发后续 SQL、不登记失败迁移，由连接所有者 rollback/关闭；借用连接由调用者统一收尾。原始 SQL 辅助函数默认不登记迁移。SQL另有CHECK守卫，普通直接SQL客户端也在授权写入前失败，不使用忽略错误的客户端。`through` 仅是显式程序化迁移终点；默认仍执行所有文件，包括严格296，不因test环境自动跳过基线。

新库CI的合成角色准备与正式迁移分离：测试入口严格核环境、精确种子、禁用默认用户及空业务后才装载认可before；生产没有自动重置角色的通道。具体验证和保留范围见 `docs/qa-remediation-2026-10-21.md`。

正式全新安装使用独立的 `node backend/scripts/bootstrap-new-database.js`，不是测试夹具入口。操作者显式注入五项 `DB_*`，命令不读取 `.env`；运行前须停应用/worker，并用具有目标库完整对象可见性和迁移权限的账号。入口在任何写入前读取 `information_schema`，拒绝目标 schema 内任一表（包括 `db_migrations`）、视图、例程、触发器或事件。在同一连接顺序执行原001—295、新的 `bootstrap/new-install-role-defaults.sql`、普通严格296及后续迁移。新SQL先锁读并逐字段、逐权限核对历史默认12角色精确种子，同时核禁用默认管理员、空业务与迁移阶段，全部符合才安装认可13角色before；296按原完整基线执行并产生after/13回执。新SQL不进入普通编号扫描，不修改001—296，也不为现有库提供重置/漂移修复入口。

初始化中断后，MySQL DDL可能已经提交，因此不支持重跑该入口来续跑。保留原库和失败日志，核对实际阶段，另建空schema重新初始化；已有业务库继续走普通迁移及授权的人工核对流程。不得通过删表、删除/伪造迁移记录、强制覆盖角色恢复“空库”条件。确切命令及部署顺序见 `docs/DEPLOY.md` 的“全新空库初始化”。

### v0.13.8 校验器安全修复

2026-10-24 的发布门禁阻断了 Zod <4.6.6 的受限集合解析资源消耗漏洞，升级到 4.6.7，不沿用未修复的 v3 解析入口。路由失败读取 errors 改为跨版本均存在的 issues；统一错误处理兼容原 errors 形状，仍返回 400 / VALIDATION_ERROR。三个自定义枚举/字面量错误与回执查询缺少 action 的中文文案按新接口保留。超额申请使用 UTC 分钟和秒两种 datetime schema 的并集，兼容原分钟、秒、小数秒格式，不放宽本地时间、偏移或非法日期。字段、权限、中间件顺序、业务服务、SQL、状态机与数量/金额规则不改。

Express 4.22.3 / body-parser 1.20.9、multer 2.5.0 同步修复请求体与上传拒绝服务问题。新增回归接入既有 test:acceptance-fixes：真实错误对象的 400 响应、超上限数组在元素解析前拒绝、真实路由的登录/回执/打印机/设备状态中文错误，以及原到期时间格式。安全修复不以离线测试代替同发布 SHA 的完整独立数据库 CI。

独立数据库 CI 随后覆盖到打印机绑定省略仓库的路径：Zod 4 的对象解析把原 union+transform 的缺省输出视为 nonoptional，提前返回 400。绑定正文和解绑查询在原归一化后显式 default(0)，恢复省略/空值的公司级语义；限仓仍由原范围闸门返回 403，未修改权限。真实路由回归覆盖省略、空字串、null、数字零、字串零和指定仓，两种接口都核对解析输出，并先复现红例。最终完整独立数据库门禁须在后续修复 SHA 重跑。

Excel 日期单元格将 mysql2 的北京时间业务时刻转换为 UTC 分量相同的 Excel 墙钟日期，保留日期数字格式和排序能力。纯日期文本按原业务日输出；带偏移的时间戳先换算到北京时间。


采购撤回、取消按收货任务到采购单的顺序取得锁，锁后重查收货单集合，若创建交易刚提交则返回 409 请刷新。混单只允许移除未提交、尚未开始收货的明细，并推进版本。收付款核销按对账单编号、账款编号依次锁住本批涉及的成员，使用实时成员余额分配；直核账款的对账归属在锁后变化时返回 409。


### 货架编码与单据快照

迁移 302 按仓库和编码限制活跃货架的唯一性。停用与软删分别处理，只有软删行释放编码。对账逐项核对完整列与顺序，前缀和表达式均不能替代正式键列。遇到重复活跃编码、未知的同名索引或生成列形状，先核对数据库元数据和业务记录，再重跑迁移。303 保留原文件名，先检查早期版本覆盖的 25 列。304 统一检查 29 列后扩宽已知旧宽度，包括收货、波次明细与路线的商品名，以及销售成交组件的规格。已有旧 303 记录的库直接执行 304。生成列、意外类型、宽度或空值约束使迁移停止。已达标的宽度、NULL / NOT NULL、字面默认值、注释、字符集和排序规则均保留，含 `NO_BACKSLASH_ESCAPES` 模式。可在独立测试库运行 `node --test tests/schema-reconcile.smoke.test.js` 验证。


财务补录核销预检按 ID 批量读取对账单、成员与账款，再按输入顺序逐项校验。正式写入仍在原事务中复核。静态守卫按 SQL 所属函数校验缓存写入、标识符和财务加锁次序。


### PDA 改单确认回执

拆箱与容器归还分别以 `warehouse.adjustment-void.<拆箱项ID>`、`warehouse.adjustment-return.<归还项ID>` 保存回执。两条确认路由先锁原销售单与作业明细，核当前仓库范围及设备仓，再开始资源幂等操作。业务推进和回执一起提交。归还的原键回放还核对实扫库位。结果查询按员工、原键及具体明细定位，在原任务仓复核范围。前端只允许员工以完整的原请求重试，切换明细或库位需核对原操作。

### 商品档案整表导出

商品列表与导出共用筛选条件和稳定排序。列表继续分页并加载辅助单位。导出只需要主单位，在同一只读快照内先计数，再取工作簿所需列，两个查询至多读取 `EXPORT_MAX_ROWS + 1` 条结果用于判定上限。超限整单拒绝，不接受客户端指定的页码、页长或导出上限。数量不符或编号重复时不生成文件。连接归还后再格式化 17 列，保留旧档案的 A 价兼容方式。

### 2026-11-30 批量明细写入、商品导入完善与导出补齐（Wave 4）

- **批量写入收敛**：`purchase.service.js`（新建与编辑明细）、`sale.service.js`（非套单改单明细）与 `voucher-engine.js`（`insertEntries`）的循环逐行插入统一收敛为判空后的 `VALUES ?` 批量写入。
- **商品导入补齐**：`importBudget.js` 将 `products` 列上限由 10 扩至 13，`import.service.js` 的 `buildProductTemplate` / `importProducts` 向后兼容既有 10 列并新增可选列（`商品分类`、`供应商`、`条码`）；每行在独立事务内调用 `generateMasterCode` 生成编码/SKU/条码（含 `ER_DUP_ENTRY` 一次换号重试）并同步写入 `product_units` 基准单位。
- **导出路由补齐**：`export.routes.js` 新增 `GET /export/products`（`product.view`）、`GET /export/stockcheck`（`stockcheck.view` + 仓库范围）与 `GET /export/warehouse-tasks`（`warehouse.task.view` + 仓库范围），复用各自模块 `findAll` 与 `collectExportRows`。回归见 `tests/wave4-desktop-and-batch.test.js`。

### 2026-12-02 系统复核修复（F01–F16）

- **小满历史权限与业务语义一致性**：`agent/src/tools/action-permissions.js` 作为多动作工具的单一权限真源，由在线工具（`core-read.js`、`domain-read.js`）与历史回放脱敏（`access.js`）共用；`erp.search` 覆盖与 `search.service.js` 一致的全部 15 类搜索结果权限（未知类型 fail-closed），命中仓域实体时留存 `warehouseScopeSnapshot`，命中报销且查询者具备全员报销可见权（含超级管理员与 `finance.expense.view.all` 角色）且无法证明仅含本人报销时记录 `finance.expense.view.all`；对升级前缺少快照或报销归属标记的历史搜索记录，`sanitizeSessionForLiveAccessAsync` 在详情与续聊中共用同一套原单重核逻辑（能定位原单则按当前账号重查，403/404/不可定位则 fail-closed 隐藏）；`dashboard_briefing` 与 `approvals.query` 按实际待审批条目业务类型落齐底层单据查看权与审批权（如 `sale_credit_override` 同步校验 `approval.task.view`、`sale.credit.override.view` 与 `sale.credit.override.approve`）（P1-1 / d8ee3a8）；`loop.js` 在持久化后续回答时继承前文未脱敏上下文的权限、仓库与回合序号依据，`access.js` 同步做跨轮污点传播，避免撤权后无工具引用回答泄露旧明细，同时不误伤撤权后的新回合（P1-2）；会话列表（`GET /sessions`）与改名（`PATCH /sessions/:id/title`）采用轻概览返回（`summaryText: null`、不查 `summary_text` 列），消除 N+1 全量历史消息/提案读取开销，会话详情（`GET /sessions/:id`）与续聊（`runAgentLoop` / `done`）继续执行完整实时权限复核（F01/R1）；`accounting.query`（参数说明已对齐当前所选账套）与账套级 `operations.extended_query` 回标实际请求的 `companyId`（R2）；默认占库显式提交确认卡批准的精确 `items`，全部缺货或禁止部分占库在确认前拦截（F02）；成套销售单（`kit-v1`）占库携带 `commercialModel` / `expectedRevision` 且禁止改仓，套单退货按 `dispatchComponentId` / `commercialComponentId` 校验原仓与同款单批次，严格满足后端 `.strict()` 契约（R4）；销售草稿区分无客户定价与 403/超时异常，异常时标明价格待核并拒绝按标准价静默拟单（F03）；普通销售退货来源查询（`loadSaleSourceOrderByNo`）回传明细行级 `warehouseId` / `warehouseName`（回退 `inventory_warehouses`）（R5），小满拒绝同 SKU 多来源行歧义及 `sourceItemId` 与商品冲突（F04），普通折扣退货（`ordinary-net-v1`）按「提交后核定」展示并在保存后回查正式净额（F05）；跨期补录全链路透传 `X-Company-Id` 并纳入 `preflightHash`，切账套触发重新核对（F07）；人事扩展查询统一按 `accounting.ledger.view` 访问 `/api/hr/employees` 与复数 `/api/hr/payrolls`（F12）。
- **幂等回执、仓域交集与会话留存**：费用报销草稿创建接入同事务 `beginCreationOperationRequest` / `completeOperationRequest`（`finance.expense.create`，F06）；`system.controller.js` 对 `transfer.create` 与 `stockcheck.create` 回执复核真实单据仓库范围（F08）；`session-store.mysql.js` 在 `appendMessage` 中复用同一事务连接回读（F09）；受保护提案 SQL 抽取至零数据库依赖模块 `backend/src/modules/assistant/proposal-status-sql.js`（R3b），对 `JSON_EXTRACT(..., '$.code')` 与 `'$.kind'` 均以 `COALESCE(..., '')` 消除 MySQL NULL 三值陷阱（F10/R7）；`deleteSession` 与 `withProposalLock` 统一按 `ai_sessions FOR UPDATE` → `ai_action_proposals FOR UPDATE` 串行加锁并在 `approveProposal` 中阻断已删对话待确认提案（R6）；`stockcheck.findAll` 与 `warehouse-tasks.getTaskStats` 将传入 `warehouseId` 与用户可见范围求交集（F13）；`assistant.routes.js` 补齐 `POST /sessions/:id/turns` 等效授权 JSON 续聊入口（F14）；`scheduler.js` 的 `cleanupStaleDeletedAiSessions` 跳过仅余受保护提案的会话以防前 50 条队头阻塞，并分批清零非受保护子记录后才删除软删父会话（F16/R7）。离线回归 `npm run test:audit-2026-12-02` 与独立 MySQL 回归 `npm run smoke:audit-2026-12-02` 已接入 `package.json` 与 `.github/workflows/test.yml`（R3a）。


### 2026-12-06 安全与稳定性加固（Batch 1）

- **小满确认版本号强制校验与不可信文本隔离**：`agent/src/policy.js` 确认执行 `pending_confirm` 提案必须携带有效正整数 `revision`（缺失返回 `400 PREVIEW_REVISION_REQUIRED`）；`agent/src/context.js` 在 `compactToolResultForModel` 中对非内置系统工具返回的自由文本字段（备注、正文、说明、地址等）统一包裹 `<untrusted_data>` 并转义闭合标签。
- **知识库重型文档隔离解析与 ZIP 预算**：`backend/src/modules/knowledge/knowledge.parser.js` 复用 `importBudget.preflightZip`（支持自定义限额）在主线程解析前拦截高压缩比/超大 ZIP 炸弹，`.xlsx`/`.docx`/`.pdf` 解析移入独立受限子进程 `knowledgeParseWorker.js`（堆上限 160MB、15s 超时强杀）。回归见 `tests/security-import-budget.test.js`。
- **幂等表低 IO 分批清理与前端稳定请求键**：`backend/src/utils/operationRequest.js` 的 `cleanupExpiredRequests` 改为有界分批循环删除（默认每批 500、最多 40 批、批间 100ms、停机排空即止）；前端 `createRequestKey` 优先使用 `crypto.randomUUID()`，`usePaymentActions.tsx`、`finance/accounts/index.tsx`（互转/其他收支）与 `purchase/form/index.tsx`（一键建收货任务）改用跨不确定错误保持原键的幂等提交模式。


### 2026-12-06 架构降复杂度与工程提速（Batch 3）

- **公共事务与运行时锁序守卫**：新增 `backend/src/utils/tx.js`（`withTransaction` / `withIdempotentTransaction`）与 `backend/src/utils/lockOrder.js`（`LOCK_HIERARCHIES` / `recordLockAcquisition` / `lockInOrder`），将文档约定的锁层级落成可执行断言，事务结束自动释放并重置连接锁序状态。回归 `npm run test:tx-lock-order`（已接入 `test.yml` `static`）。
- **销售主服务拆分**：从 `backend/src/modules/sale/sale.service.js` 拆出 `sale.adjust-command.js`（占库期与执行期改单，接入运行时锁序登记）与 `sale.detail-query.js`（详情与时间线查询），主服务瘦身约 780 行，对外导出与既有契约测试保持 100% 一致。
- **迁移精度政策守卫与 CI MySQL 提速**：新增 `npm run test:schema-decimal-policy`（全历史零 `FLOAT`/`DOUBLE`，编号 > 320 的新增数量列强制 `DECIMAL(_,2)`）；`.github/workflows/test.yml` 全部 4 个临时 MySQL 8.0 服务容器启用 `--tmpfs /var/lib/mysql:rw,noexec,nosuid,size=1024m` 与 5s 健康探测间隔。

### 2026-12-07 二轮全系统审查后端与小满加固

- **公共事务与清理低 IO 修正**：修复 `backend/src/utils/tx.js` 中 `withIdempotentTransaction` 调用 `completeOperationRequest` 的签名错配并补齐资源级 `beginResourceOperationRequest` 支持；`scheduler.js` 将 `operationRequest` 清理间隔调整为 15 分钟（单轮默认上限 10 批 × 500 行 + 防重入锁），并将 `pda-session-cleanup` / `refresh-session-cleanup` 拆为两条索引友好 `DELETE` 消除 `OR + COALESCE` 全表扫描。
- **知识库解析 worker 并发与退出收口**：`knowledge.parser.js` 新增进程级 worker 并发槽位（上限 2）与客户端断连 `AbortSignal` 强杀，`.md`/`.txt`/`.csv` 同步校验 `maxExtractedChars`；`knowledgeParseWorker.js` 回包后显式 `process.exit(0)` 防残留句柄误触发超时。
- **锁序与认证边界**：`sale.adjust-command.js` 执行期改单在循环锁容器前一次性升序锁定全部涉及商品与在途绑定的 `stock_dimension`；`containerEngine.js` `splitContainer` 合并目标塑料盒时按 `[cid, tid]` 升序同批加锁；`pda.routes.js` / `pda.sessions.service.js` 为 `POST /api/pda/sessions` 挂登录限流、移出锁外做 `bcrypt`、补齐仓库范围与常量时间 sha256 校验；`app-update.service.js` 复用 Express `trust proxy`；`kdniao.js` 补 `redirect: 'error'` 与 1 MiB 响应体上限；`schema-reconcile.js` 补对账 `kit_definitions` 与 `fin_invoices` 活跃唯一键；`schema-decimal-policy.test.js` 扩展拦截 `INT`/`BIGINT`/`NUMERIC` 数量列并剥离 SQL 字符串字面量防误报。
- **小满安全隔离与退役接口收口**：`agent/src/context.js` 移除 `<untrusted_data` 短路绕过、扩展自由文本隔离字段并隔离 `activeContext`/`sessionSummary`；`agent/src/tools/domain-read.js`、`core-read.js`、`action-permissions.js`、`playbooks/index.js` 下线 12 个已退役会计 404 接口、`fixed_assets`、`backfills` 与退役手册，移除 R1 `save_entity_note`（后端 `entity-notes.service.js` 写操作收紧为实体编辑权或 `knowledge.manage`）；`agent/src/runtime.js` 对 `GET /audit-logs` 增加权限自检；`agent/src/llm.js` 补 `max_tokens` 输出上限。

### 2026-12-09 PDA 审查后端接口与查询口径修复

- **服务端过滤与向后兼容分页**：`GET /api/inbound-tasks` 新增可选 `submittedOnly=1`（列表与 `COUNT(*)` 共同过滤 `t.submitted_at IS NOT NULL`，ERP 默认仍含草稿）；`GET /api/warehouse-tasks/my` 与 `GET /api/inventory/containers/pending-confirm` 在传入 `page`/`pageSize` 时返回 `{ list, total, page, pageSize }`（待确认新码另带 `awaitingPrintTotal`，拣货排序补 `wt.id DESC` 唯一键防翻页重漏），无参调用仍兼容原裸数组返回。
- **补盒 SQL、单位汇总与退货出库锁定码**：`plastic-boxes.service.js` `findReplenishAlerts` 移除不存在列 `barcode_confirmed`，改为复用 `status`、`transfer_order_id IS NULL` 与非 legacy 条件；`warehouse-tasks.query.js` 的 `findAll` 与 `listReturnOutPending` 单次分组返回 `unitTotals`，`findById` 补返回 `lockedBarcodes` 供深链退货出库执行与队列同等的实物条码核对。实库专项回归入口为 `npm run smoke:pda-audit-20261209`（`tests/pda-audit-20261209.smoke.test.js`）。

### 普通销售占用调整的版本校验

`POST /api/sale/:id/reserve` 和 `POST /api/sale/:id/release` 可携带 `expectedReserveFingerprint` 和 `expectedReservationEventId`。前者使用预览的 `reserveFingerprint`，后者使用 `reservationEventId`，包括尚无事件时的 0。整单已占齐或仅能释放时，先对齐订单详情和履约明细，用详情的 `editFingerprint` 作为 `expectedReserveFingerprint`。

锁定销售单后先检查单头和全部明细的仓库范围，核对原键内容，已有成功回执仍返回原结果。新操作在事务内核对本单版本和本次提交的最近事件，失效返回 `409 SALE_RESERVATION_PREVIEW_CONFLICT`，不改变实际预占。携带依据的普通释放将依据纳入原键校验，不带依据的历史请求沿用原有内容摘要。套单释放沿原单据版本校验。

### 合箱备注列的升级前检查

迁移 359 仅将容器和库存日志的 `remark` 从 200、500 字符扩至 3300。两列都须为 InnoDB 基表上无索引、允许 NULL、默认 NULL、无附加属性的 `varchar`，排序规则为 `utf8mb4_unicode_ci`。普通升级保留已达 3300 或更长的列。容器注释须为空，日志注释只接受零字节或精确的“备注”。尾随空格等差异会被普通等号忽略，因此还要按字节核对。

已建表的旧库在停写前只读预检，执行时在迁移锁内、登记新尝试前重复检查。旧库日志注释为空时，`remarkMigration.js` 核实原文件 SHA-256 后仅在内存中调整日志注释断言和扩列语句，保留空注释。标准库继续执行原文。遇到未知结构、文件变更或 `MIGRATION_PREFLIGHT_FAILED` 时先核对列定义与备份。直接执行 SQL 文件会缺少运行器检查，禁止绕开正式入口。

已登记成功的文件照常跳过。没有成功记录的尝试默认阻断升级。仅在证实 359 未执行任何改表且取得单次授权后，按[迁移 359 续办](DEPLOY.md#迁移-359-续办)处理。

### 往来编号容量

迁移 360 将 `payment_records.party_id` 和 `stock_outbound_order_items.supplier_id` 从有符号 INT 扩为有符号 BIGINT。保留历史空值、负数、注释和索引，业务接口仍只接受有效的安全整数编号。核销、记账和出库流程不变。

- 先核对两张表、引用列、往来索引及双向外键。遇到 `__flowcube_check_party_link_columns_before_widening__` 先查明结构差异，禁止直接绕过预检。
- 整数改型需要复制表。预留临时空间和暂停写入的维护窗口，备份并验证恢复后再升级。允许一张表已扩宽后的重跑。写入大编号后直接缩回 INT 会丢失数据，恢复应使用已验证备份并核对后续写入。
- `smoke:audit-remediation-20260924` 对账列定义和合成边界行，并验证第二表不兼容时第一表保持原状。

### 操作回执的请求键容量

迁移 362 将 `operation_requests.request_key` 的已知 80 字符列扩至 128，避免套件销售等已受理的合法长键在写回执时失败。保持字符集、排序规则和 `(request_key, action, user_id)` 全列唯一索引。各接口的长度限制、动作区分、作用域、原键恢复和触发器规则不变。前 80 个字符相同、末尾不同的有效键仍为两次独立提交。

升级前核实列定义、行格式、索引、外键和索引容量。不满足条件时，`__flowcube_check_operation_request_key_before_widening__` 提醒停下核对。原列至少为 128 且其余约束一致时不缩短。仅允许指定的原地扩宽方式。即使采用 `LOCK=NONE`，也要核实元数据锁等待、备份可恢复和升级窗口。存在未确认的迁移尝试时应按恢复手册处理。

### 期初和其他出库的仓库、商品编号

迁移 363 将 `stock_init_batches.warehouse_id`、`stock_init_items.product_id`、`stock_outbound_orders.warehouse_id`、`stock_outbound_order_items.product_id` 从有符号 INT 扩为有符号 BIGINT。保留非空限制、原注释、既有值及批次商品唯一索引，避免合法的仓库或商品编号超过 2147483647 后期初无法建行、其他出库无法保存。该变更不增加可执行作业的角色和仓库范围，也不改变数量、余额或容器。

四表会先共同核对列、引擎、唯一索引和相关外键。异常时报 `__flowcube_check_stock_link_columns_before_widening__`，应停下核实。仅对仍为 INT 的列逐表执行 `ALGORITHM=COPY, LOCK=SHARED`，期间会复制表并阻塞写入。升级前按表大小核实临时空间、复制延迟、停写窗口和可恢复的备份。各表 DDL 独立提交，若中断须保存现场，按恢复手册处理未完成标记、复核四表后再继续。不得用直接缩列回退，旧版恢复须核对兼容性和升级后新增单据。

## 仓库任务事件时间索引

迁移 364 保留 031 建立的 `idx_created_at(created_at)`。仅当 212 的 `idx_wt_events_created_at` 与它都是可见、无前缀、无备注、非唯一的升序单列 BTREE 时，在线移除后者。已移除可重跑，保留项缺失或任一项定义异常即停。严格对账在迁移后检查保留项的列序、类型、可见性与旧名缺失。回归见 `test:migration-numbering` 与 `tests/schema-reconcile.smoke.test.js`。

上线前应核实两索引和应用外按名引用、备份及元数据锁等待。维护期执行，无法在线移除时停止，不自动改用复制表。若外部消费者仍需要旧名称，须经评估后单独以原定义补建并复核对账契约，不修改历史迁移或其记录。

## 物流和会话清理的时间索引

迁移 365 给物流轨迹按创建时间、刷新记录按撤销时间、会话族按撤销和创建时间补齐索引。先检查三个表和目标键，同名异形、异名等价或缺表时，在第一条 DDL 前停止。已有合规索引可重跑。只使用在线 DDL，执行前核实备份、空间、元数据锁和现有索引。部分完成时先逐表核对，再按迁移未完成处置流程恢复。严格对账按列序、唯一性、可见性和升序 BTREE 形状校验。

会话族有撤销时间时只看撤销时间，否则看创建时间。两种情况都须超过七天且无任何刷新记录才能删除。已撤销的刷新记录同样保护关联的会话族。保留每次 500 行、最多四批和原有的时间预算。批次上限不保证单次 SQL 在预算内返回。回归见 `test:migration-numbering`、`tests/schema-reconcile.smoke.test.js` 和 `smoke:security-scan-remediation`。
