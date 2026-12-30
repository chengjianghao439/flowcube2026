# 库存 / 事务 / 幂等不变量

## 库存引擎的作业入口

`moveStock()` 只处理销售出库和仓库任务出库。采购入库在入库任务中收货与上架，调拨分别在源仓扫出、目标仓扫入。两端使用对应仓库的 PDA。手动入库已经关闭，其他出库由 ERP 发起申请，本仓 PDA 扫描来源箱码执行。盘点、采购退货和销售退货仍按各自作业流程执行。内部错误提示中的方法名供定位代码，不能替代权限、设备、任务状态和事务检查。

## 拆箱与合箱备注

合箱仍按原顺序在默认备注中保留全部来源条码。50 个各 64 字符的条码、49 个分隔符和说明共 3254 字符，库存流水还要记录数量。迁移 `359_container_merge_remark_capacity.sql` 将容器和流水的备注容量一并扩到 3300 字符，接口对人工备注的原有长度限制不变。失败仍整笔回滚，重试须核原回执。实库反例见 `tests/helpers/case-receipt-checks.js`。

升级前先核验备份可恢复。两列的原长度分别为 200、500，须可空、默认空值、字符序为 `utf8mb4_unicode_ci` 且注释与已知版本一致。迁移先核两张 InnoDB 基表及两列，任一备注列有额外索引时先停止，避免第二列因索引超长失败时第一列已被改动。只扩已知旧长度，已达到目标的列不缩短。未知结构、原地扩列或并发写入条件不满足时停止，检查迁移记录和实际列定义。两次 DDL 各自提交，若中断，按升级恢复流程处理迁移标记后可从已扩一列的状态重跑。回退用隔离环境验证过的升级前备份并核对新增业务，不直接缩列或截断历史备注。

## 销售退货仓内重试

退货收货绑定商品和有序分箱，单箱可沿用总量输入。质检分别核合格分箱、合格合计和不合格数量。上架核退货箱、目标库位与实际登记的偏离推荐信息。重复扫码确认只决定是否允许登记另一批实物，不能让同一个键改写上一批。新批次使用新键。原权限、设备仓、状态流转及标签入队时点保持不变。

旧回执缺少内容摘要时，按原任务的容器来源、商品和条码核对记录里的箱序、当时数量与处置状态。上架只核原结果和能唯一对应的库存流水，不用现库位或余额推断。无法确认时写请求返回 `409 REQUEST_BODY_CONFLICT`，保留原键查询。回归见 `tests/audit-inventory.smoke.test.js`。

## 仓内扫码重试的原操作核对

两台 PDA 同时拣货时，断网报缺的原数量可能已超过剩余量。只有本次新占请求键，仓库及任务状态已通过检查，且已锁定本任务明细后明确拒绝数量（`SHORTAGE_QTY_INVALID`），才在保存点回退后保留失败回执。回执与原任务、仓、明细、商品、填写数量、原因及备注对应，不登记短缺，不扣库存，不释放预占。回执不能落库时整笔回滚。原失败键不得重新办理。

按单、按商品和待确认列表都须回查本人的原键，复核当前仓库、设备、原任务与报缺内容。确认失败后刷新最新进度，仍有余量时须按新余量重新填报。仅收到拒绝响应、查无记录、旧回复缺依据、权限不符或内容不符均不足以解除待确认。成功回执保持原有语义。回归见 `tests/pick-code-downstream.smoke.test.js`、`tests/warehouse-work-receipt.test.js` 及 `frontend/src/pages/pda/shortage.recovery.test.tsx`。

异常关闭意见按当时实际写入的文本核对，默认意见和修剪后为空的意见分别处理。旧结果里没有完整意见时，只有原关闭行、状态和处理人能共同证明的空串才允许按空串重放。建箱备注保留空值、空串和空格的区别。旧建箱只按带任务号的动作、原任务、箱标识和条码锁读原备注，不用当前箱状态或箱内明细倒推。内容不符不改原记录，不再建箱。原结果查询继续校验操作人和仓库权限。

拣货异常重试核对原明细、上报数量、原因和备注。未填数量代表当时应拣与已拣之差，用原回执计算。后续拣货、处理异常或再次上报都不改变旧结果。调拨差异重试按原差异编号、调拨单和上报人锁读当时的责任仓与说明。驳回再报后，旧键仍对应原登记。原内容不符时返回 `409 REQUEST_BODY_CONFLICT`，原回执仍按人员、仓库和设备范围查询。回归见 `tests/pick-code-downstream.smoke.test.js`、`tests/round2-transfer.smoke.test.js`。

取消拣货后，归还绑定任务、容器、原条码和目标库位，拆箱绑定任务、包裹和原条码。任务取消后按原键重试仍核对内容与当前仓库权限。旧拆箱按原包裹及条码核对。旧归还扫码只记录库位编码，须由原任务、本人的归还扫码行和同仓原库位共同佐证。库位最后修改时间须早于扫码，时间相同、后续改码或无法核实时只供查询原结果，避免将复用的库位编码当成原库位。实库回归见 `tests/concurrency-guards.smoke.test.js`。

收货、上架、拣货、复核、装箱增加与移出在原任务或包裹、操作人、设备和仓库范围校验之后处理原键。第一次写入将业务内容摘要放入既有 `operation_requests.request_fingerprint`，与业务结果一起提交。收货以商品及有序分箱量为准，单箱简写与一箱等价。上架包含原箱、目标位及记录的推荐位偏离信息。拣货按原明细、商品、箱、条码、模式、数量和位置核对。复核核对扫描的条码。装箱区分商品与取货标签、行号、指定数量和自动分配或整行移出。原动作不变才返回原成功，同一动作换内容时返回 `409 REQUEST_BODY_CONFLICT`，不改变库存、进度、款项或打印任务。新的独立请求键仍走原流程。

旧固定动作与旧带单号回执沿用原归属判断。旧收货按回执里的箱序及每箱数量核原任务、商品和条码。旧上架按当次唯一上架事件核对，不从现库位倒推。旧拣货及复核须有原扫码记录，取货标签同时核对来源盒和新标签。改单归还可能改量或清除原记录，不能把剩余量当成最初扫描量。旧装箱只在能核对本次添加的条码及明确增量时回放。旧移出只存剩余量，不能确认原移出量。依据不足时保留记录，仍可在原权限与保留期内通过 `GET /api/system/request-status/:key` 核对原结果。不会用重试内容回填旧记录。

回归见 `tests/warehouse-work-receipt.test.js`、`tests/concurrency-guards.smoke.test.js` 和专用库的 `tests/pack-quota.smoke.test.js`、`tests/pack-remove-void-replay.smoke.test.js`。

## 调拨和原单历史的读取

调拨创建成功后重试，先按回执行编号、请求键、动作、用户和成功状态锁读绑定，再按绑定的调拨单编号锁读当前调出与调入仓。回执资源与响应正文编号须一致。原单当前至少一端在授权范围内才可回放。无正文指纹的旧请求还须逐端核对原单仓库。核对过程不重新绑定仓库档案或写入调拨单。`npm run test:party-profile` 验证读序、权限及零写入。独立库 `smoke:round2-transfer` 验证并发创建回放。

调出扫码后，箱子已归调入仓并在途。原仓的收货和销退历史保留箱号、初始数量和办理信息。越出当前范围或已删除的箱子不得补出现在的数量、状态和库位。在途箱可由有权账号看到在途状态和余量，不能把原库位当成当前库位。调回后按当前实物归属重新判断。打印记录始终按任务发生仓过滤，设备改仓后另核当前设备归属。

差异核销按调出减调入列示运输损耗。现行短发结案要求已发货物全部收齐，未发计划不计损耗。旧版强制结案确有调出未调入的，保留其损耗。此处只解释单据进度，不另写库存或会计流水。

## 现行作业边界

现场作业以本仓 PDA 和正式记录为准。电脑端盘点只编制、下发和查看，允许撤销未下发的草稿。下发后不在电脑端录入、审批或落账。换班时读取同仓最新正式记录，提交携带原版本，冲突保留本机输入。期初批准仍由电脑端办理。

先看[盘点读写边界](#盘点读写边界)、[打印处理表](print-deploy-ops.md#箱贴的当前状态和历史结果)和[验收入口](verification-commands.md#当前验收入口)。发现越仓、覆盖他人实盘、旧标可放行、容器与缓存不符时先停止交付并保存原记录。

## 期初逐项核实的原结果

先检查当前人员与设备仓，再核对原键。首次操作在事务中校验正式版本。相同内容的重试可直接查回当时的结果，即使版本已更新或旧客户端未传版本。新回执绑定批次、明细、逐箱实盘与复核声明、缺失原因、新建标库位与数量、保留的扫描和清零原因。逐箱顺序保留，显式保留编号按集合比较，空数组与省略意义不同。

已完成的旧回执可能只记有汇总和建标信息。重新核实会替换明细，不能用当前扫描倒推当初的原因或分箱。无法确认原内容时，重复提交返回 409，仍能按原键查询，不补写旧账、覆盖核实或重新出标。

## 期初核实总量与逐箱记录

PDA 送审、ERP 批准、PDA 落账在批次锁内按相同规则核对明细和逐箱记录。每只原箱必须对应唯一的实扫或带原因的缺失记录。新箱数量须为正且已复扫，缺失数量为零。整项显式零实盘仅可有缺失记录，空快照且无扫描也必须有零实盘确认。原箱允许实扫为零。按百分之一累加的逐箱实盘总量必须等于 `verified_qty`，导入的 `target_qty` 允许与其有差异。

出现孤立、重复、记录类型错误、核实总量不符等情况返回 409 `STOCK_INIT_EVIDENCE_MISMATCH`。批次、库存、流水和落账回执不推进，待审批或批准后的批次可由 ERP 驳回或撤回，再回 PDA 重核。验证见 `tests/stock-import-retry.test.js` 和 `tests/inventory-pda-boundary.smoke.test.js` 第 7 节。

期初新标复扫、送审和批准前锁读待上架箱。落账先取得库存维度锁，再排他锁定待上架箱并共享锁定库位。按批次核对期初来源、商品、仓库、条码、原始量和余量，要求库位编号与编码均匹配且在本仓启用。调拨中、任务锁定、已软删或来源不符的箱子不得确认或入库，返回 409 `STOCK_INIT_PENDING_CHANGED`。复扫只核对本次扫码对象，其余三处核对整批新标。

ERP 取消期初批次与 PDA 换标只允许作废来源、本仓、批次、商品、待上架状态、条码、库位编号和数量均匹配的原期初标签。旧库位已停用或改码时允许撤掉尚未入库的旧标，禁止继续保留并激活。按箱号排序，每批最多作废 500 只，任何一批影响行数不符都回滚。显式保留编号必须全在本项新标清单内，错号返回 409 `STOCK_INIT_LABEL_SET_CHANGED`，不删除或重建条码。未传保留编号时沿用原先的同库位同量匹配。

换标或取消时，必须在同一事务用 `voidPendingPrintJobsForContainers` 终止实际作废箱的排队中、待手动打印任务，避免后续仍能领取失效标签。保留的原箱不动，不撤回已领取任务，不重置完成、失败或已取消的结果。已出纸的失效标签需现场移除。验证见 `tests/helpers/stockInitEvidence.js`。

## 期初批量落账

持有本事务对应库存维度锁并核实原箱和待上架新标后，调用 `applyCountedContainers`。原箱按原余量和条码更新，新箱按确认的期初来源、库位、余量和条码激活。逐箱数量先校验商品精度，不允许同一只箱重复出现。更新仍限制到本商品本仓、未软删且未被任务和调拨锁定的相应状态。原箱和新箱各按编号升序分批，每批不超过 500 只并要求影响行数吻合。全部通过才按商品和仓库同步一次缓存。验证见 `tests/helpers/stockInitBatchPosting.js`，覆盖 501 只原箱和 200 只新标，分别模拟原箱最后一批、激活新箱少更新一行，并使用原键完成和回放。

## 上架和期初的库存维度锁

采购上架、期初落账和待上架条码激活先锁数量策略、库存维度，再锁容器。已存在的维度可按商品、仓库直接锁读。普通查询只用于定位，不读取前量或做可用量判断。未见行先做零量占位再锁读，避免对空区间先加锁再插入。已定位但锁读时消失的行按冲突处理。原有的多维度释放仍按商品和仓库排序，先取全组策略锁。

同一事务、连接、商品与仓库内可把维度锁标识传给 `syncStockFromContainers`。它仍锁定并汇总全部有效 ACTIVE 容器，以绝对量更新原行，仅在驱动报告零行时锁读并确认同值。不得在缓存行消失后重新插入，不改预占。未持有该标识的同步入口保留首次建行能力。期初的标识仅在本次落账局部保存，逐箱仍复核商品和维度锁，不跨连接、事务或批次复用。见 `tests/audit-inventory.smoke.test.js`。

## 事务收尾

设备启停的普通事务使用 `withTransaction`，状态和会话吊销共用同一连接。先改仓后停用时，在设备行锁内按新仓复核原调用人范围。普通事务、借用连接、回放、保留失败回执与提交后通知的选择见[后端规范](backend-api-sql-conventions.md#事务边界的选择)。

盘点扫码的 `rollbackScan` 与履约的 `commitFulfillment` 均有专门的提交语义。前者仅在有新请求记录的正式版本拒绝场景退回保存点、保存失败回执，保存失败则全部回滚。后者提交成功后再通知，通知丢失由周期扫描补偿。两者都不能机械换成普通事务包装。

## 现场作业回执的读取

`GET /system/request-status/:key` 先按登录人、操作键和动作查原记录。短动作或宽前缀只能帮助定位，取到唯一记录后依照原动作复核设备会话与当前账号范围。操作者只能确认本人原结果，这个接口不能继续执行业务。

- 对期初、收货上架、退货、拣货复核、分拣、装箱、发运和其他出库，从原资源查实际仓。期初行经原批次定位，回报缺货校验原任务和异常，转盘点按盘点单。扫码响应内的扫描号或包裹号不能当作拣货任务号。
- 调拨出库按源仓，入库、差异登记及核销按目标仓。PDA 还须与当前会话作业仓相同。设备已验证也不能省略原资源复核。
- 资源不存在、类型错误、编号或所存仓库互相矛盾时停止回放，返回 `WAREHOUSE_WORK_RECEIPT_INVALID`。未命中、等待中和失败不得附带越权明细。以上校验只读取原记录，不触发补做、补打或库存同步。

## 采购、销退来源与改单回执

- 采购撤回、驳回与取消先锁关联的有效收货任务和采购单，复查关联集合、任务授权和仓库一致性，再执行状态变更。结案也须核对收货仓。遇到错仓关联保留原任务及明细，禁止连带撤销或按该数量结案。所有在用的预计到货绑定都参与阻断，展示范围不会改变依赖检查。
- 退货任务的隔离、待上架容器限本任务仓内未删除且未调出的实物，待打印编号还须来自同仓打印任务。提交后返回详情继续使用调用方的仓库范围。

- 采购建单在原事务读取落库基本单位价和历史参考价，随结果保存价格预警。参考均价仍取同商品最近三条已确认或已完成订单的正价明细。提交先锁单并核验仓库和明细价格，再通过原连接按 `sys_settings.key_name` 共享锁读取审批阈值。阈值大于零且总额严格超过阈值才送审，读取异常整笔回滚。
- 销退按编号或单号核对并锁定同一原单，复用已验仓的明细。两个标识同时传入时必须一致。没有原单时不能单独绑定来源行，仍允许完全手工的无源销退。
- 采退和销退创建重放须核对原回执的资源类型、编号、退单号和退单仓。关联采购单再核原单仓，关联销售单核单头和所有明细仓，行仓为空时沿用单头仓。仅存历史文本且没有准确来源编号时只核退单本仓。写请求在原连接使用 `FOR SHARE NOWAIT`，持有回执行时不反向等待业务锁，锁忙返回 `409 REQUEST_IN_PROGRESS` 并保留原键重试。查询本人回执按实际命中动作复核，不加业务行锁或用正文猜测缺失资源。
- ERP 改单创建回执绑定原销售单，确认和撤回绑定原申请。查询时同时验证申请、原任务、销售单头和明细的当前仓库。旧撤回回执可通过原申请与任务核对原销售单。PDA 回报能否截停只核原申请和任务的作业仓，兼顾当前账号与设备范围。已完成的操作不会因回执拒绝而重新执行。

## 销售退货与调拨交叉作业

在途调拨不能直接取消。已发全部收齐且仍有未发计划时，ERP 可以短发结案。在途箱有损耗时，由调入仓 PDA 登记到货差异，经 ERP 审批后在调入仓 PDA 核销。调拨事件摘要最多 255 个 Unicode 码点，超长时保留前 254 个和省略号，原始原因和逐箱数据保留在事件载荷中。验证用 `smoke:round2-transfer`，覆盖 24 箱核销、长原因、审批快照与同键重试。

质检可能整批不合格而直接完成，最后一箱上架也会完成退货单。两者校验作业范围后，先按既有规则锁财务来源，再锁退货单、退货任务。无源或未冻结净额的兼容旧单按退货单主键补锁，保持与取消退货相同的锁序，不锁相邻单据。

退货收货和质检在同一事务写入本次生成的容器、退货事件及请求回执。原请求键重放不会再生成箱、事件或打印任务。另一请求键提交时，锁住退货任务后用当前读核对 30 秒内同任务、同商品的批次。收货比对整批箱数和总量，质检分别比对合格与不合格箱数和数量。相同批次须再次确认。升级前没有批次事件的旧箱沿用时间戳聚合，不和新批次拼在一起。

调拨保留容器原始来源。状态 4 同时用于退货待上架和调拨在途。退货待上架清单、查箱、推荐库位、上架和取消时作废的未入库箱都限本仓、`transfer_order_id IS NULL`。上架先锁商品与库存维度，再锁箱复核商品、仓库及作业归属。

取消销售退货时，只要明细已有 `putaway_qty` 或留有已入库、在途的原箱，就要核查返货。按实际上架明细锁定原仓全部相关商品的库存维度，再按箱号顺序锁住原仓可返的 ACTIVE 原箱，逐商品以百分位比较。原箱已调出、耗尽或数量不符时返回 `SALE_RETURN_REVERSE_STOCK_CHANGED`，整单回滚。原箱回仓且齐全时仍走既有 PDA 返货出库，不改变应收。

调拨同品多行按整数百分位汇总可用量、申请量和扫码分配。调入锁箱后复核商品及目标仓。PDA 核销差异时，逐箱比对审批清单中的编号、条码、商品和数量，并核对目标仓。实物变化时先驳回重登，不能凭相同容器编号核销不同的实物。

独立库回归使用 `npm run dev:test-db -- smoke:audit-inventory`、`npm run dev:test-db -- smoke:audit-20260926` 和 `npm run dev:test-db -- smoke:round2-transfer`。离线回归使用 `npm run test:audit-client`、`npm run test:inventory-lock-order`、`npm run test:security-scan-remediation`。

## 销售派单与现货

`sale.service.ship` 先以当前读核对单头和全部明细仓库，重放不创建任务。通过授信后，普通单、套单与关联处置单共用一次完整明细当前读，供原单身份、可发量和现货检查使用。`dispatchPhysicalNeeds` 按本批所选商品仓聚合物理需求，逐行累加同单已派未实发量。全数派发的旧行仍可能有未出库任务，不能在计算前过滤。不同仓库、商品分开核算，按商品、仓库升序锁定。任一维度现货不足，整批回滚，采购上架后可用原请求键重试。

派单、仓库实际出库和交期预估共用 `physicalStockForOrder`，以基本单位的百分位计算。先用其他单据的在册预占减去其他销售绑定的在途量，最低为零，再从本仓 ACTIVE 容器余量扣减该份额。本单现货上限最低为零。库存短少时不能先把全仓可用数归零再加回本单预占。没有本单预占时，只能取走未被预占的现货。

迁移 `367` 在原库存维度索引之外增加 `idx_sr_wh_active_ref` 和 `idx_seb_wh_live_sale`。按商品仓锁读有效预占和未释放绑定时，状态条件必须进入索引范围。已履行、已释放的历史明细不参与求和，不能因缩小读取范围而漏锁有效记录。库存维度锁仍须先取得，不能用索引代替。

发起派单和确认实物出库时，先取得商品策略与库存维度锁，按有效状态当前读采购绑定和预占。每条有效量必须为正，按来源汇总的有效预占须等于本商品仓的 `inventory_stock.reserved`。未释放绑定须由同销售单、同商品仓的预占覆盖，不能用别单或采购退货的份额兜底。失配返回 `409 STOCK_RESERVATION_MISMATCH`，扣箱前停止，不自动重建预占或抹去绑定。单头状态、采购来源及明细行归属另由原业务入口与一致性核查验证，锁住库存后不得反向加锁采购或销售单头。

新增预占也要核对该商品仓有效预占及同单采购绑定。销售锁定候选采购后，用一次锁内查询结果同时计算可用量和分配采购明细。每条在途绑定须与采购单、采购行、商品和仓库相符，合计不能超过该行未上架数量，全部候选行的绑定合计须等于该仓该品有效绑定。按预计到货日与采购行号分配，最多 500 条一批。预占缓存按原值递增，明细及绑定逐批核对写入数，均不得修改实物数量。采购退货不锁定额外的采购单，只使用核对后的未分配现货。

销售改单在首次增减预占之前合并本次变化和仍需保留的在途绑定维度。先锁全部商品策略，再按商品、仓库顺序锁库存，最后按绑定编号锁读本单未释放绑定。整单、单任务和占库期沿用这套锁序。重建普通销售行只重挂确实变更的行号，按商品仓唯一定位，不能任选重复目标。保留行的绑定合计超过该维度本单有效预占即回滚。整行移除后仍按原顺序保留待还预占能覆盖的部分。每次最多写 500 行，复核命中数，零命中和批次缺行均失败。已释放和其他销售单的采购绑定保持不动。

重建销售草稿明细、取消草稿和软删除已取消单时，销售单头锁内按来源查询仍生效的仓储事实。有效预占、未解除绑定、未完结任务任一存在均不得继续，不能只信订单行缓存。已释放的记录和已取消任务不构成活动占用。软删除未命中原单时不提交成功回执。

普通销售在预览快照或单头锁内以 `sale.reservation-ledger` 核对本单各商品仓的累计已占、已发和有效预占，先按行检查实发不可超过累计，再按商品仓核对总量。不能在锁库存前为此反向锁定预占行。写入销售明细时按原值和订单归属匹配，整单释放仅清零确有占用的行并核对实际写入数。仓内全量预占仍在库存维度锁内独立核对。

销售改单在单头锁内完成客户、商品、仓域和重复明细校验。相同商品和发货仓重复时先返回 400。输入有效后仍须在任何明细重建或预占增减前核对原账本，不符返回 409 `SALE_RESERVATION_LEDGER_MISMATCH`。两种拒绝都不能更改原明细和预占。

履约核销数必须等于本单原有效量与实发量的较小值。缓存扣减须匹配锁下原值和足额条件，且恰好更新一行。异常由调用方回滚整个库存和财务事务。实际出库仍可使用未分配现货，不得借用他单现货。只在源记录可信时按已有授权执行预占重算。

## 盘点读写边界

盘盈首次复扫、送审、批准、落账、取消均按锁定的单头和明细核对盘盈箱。`countLabelEvidence` 与期初共用，按各自来源校验仓库、单据、商品、条码、库位、初始量、余量和待上架状态。箱子不得已锁或关联调拨，任一箱不符整单拒绝，盘点返回 `STOCKCHECK_SCOPE_CHANGED`。复扫至落账要求原仓库位仍启用且编码一致。取消允许原库位停用或改码，但仍须验证原箱、库位编号和货量，再在同一事务作废箱子并终止待打印任务。已确认标签的只读回放不重复写入。

盘盈条码首次复扫须在锁住原盘点单、核对账号范围、设备仓、库位和条码后确认盘点仍在进行。已取消的盘点不能为作废条码写确认时间。同一已确认条码重试仍核对归属和范围，只读原结果。

`stockcheck.service.js` 负责创建、审批、撤销、盘盈复核和最终落账，不提供手填实盘入口。`stockcheck.query.js` 负责列表与总数、详情、PDA 待盘任务和扫码明细。空仓库范围返回空列表，单据详情和扫码明细在读取单头后先校验访问范围。扫码明细的锁箱标记、箱数、正式行和库位预期在同一连接的只读一致快照中读取，避免查询之间的并发锁箱导致漏列条码。`REPEATABLE READ` 只对这次事务生效。账面数量以有效容器为准，账面箱数与库位预期只计正余量且未被任务锁定的容器。已锁容器不回显账面余量。

电脑盘点列表行与总数、单据详情中的单头、范围、实盘和串位记录分别在一次请求的只读快照中返回，与扫码明细共用 `withReadSnapshot`。现场取消或追加入账前的实盘证据时，已开始的读取仍显示同一个时点，刷新后看到新状态。中途出错回滚后再释放连接。PDA 待盘任务保留单条查询。`stockcheck.detail.js` 在调用方连接组装详情。独立查询走只读快照，提审则复用本次写事务，在状态更新后读取同一份待审批数据，再提交并返回。回传明细或串位记录读取失败时一起回滚，保留已保存的实盘。回归见 `stockcheck-transaction-lifecycle.test.js` 和 `smoke:inventory-pda-boundary`。

同一商品有多箱盘亏或盘盈时，按扣减原箱、增量、激活盘盈箱的顺序逐笔记录整仓库存。每条变动量为正，方向由入库或出库类型决定。共用 `writeStockMovementLogs` 以百分之一基本单位递推，首笔采用维度锁下的整仓量，末笔必须等于 `syncStockFromContainers` 重新汇总的在库数量。核对完成后每批最多 500 条写入，空批不发 SQL。起止不符、出现负结余或写入行数不符返回 `INVENTORY_MOVEMENT_MISMATCH` 并随业务事务回滚。整仓数量不变的拆分合并继续保留原调整口径。原有历史记录不改写。回归见 `stockcheck-transaction-lifecycle.test.js`、`smoke:inventory-pda-boundary` 和 `smoke:reports-values`。

`stockcheck.versions.js` 在读写两侧使用相同的盘零识别和正式版本计算。商品版本始终纳入已核对位置。即使扫码行和总量不变，确认另一处为空也会改变版本。核空后再登记盘盈，商品版本还会随实盘总数变化，旧商品页须重新核对。`stockcheck.scan.js` 负责商品、库位两种保存。写入和重放都校验当前授权和作业仓，原键已完成时按回执返回，首次写入时才用 `expectedFormalVersion` 比较正式明细。版本冲突不覆盖他人结果，失败回执按本节上方的收尾规则保存。回执查询通过 `stockcheck.work-receipt.js` 复核真实动作、盘点单、当前权限和设备仓。盘点保存只修改正式明细，PDA 审批后仍须单独执行落账才改变库存。

刷新账面会删除一个商品的正式扫码记录。先锁单头、校验账号范围和作业仓，再校验原键、商品与打开时的 `expectedFormalVersion`。同键成功重放不再清空已重盘的结果。审批与驳回核对 `expectedReviewVersion`，由送审时间、按明细 ID 排序的账面量、实盘量和商品正式版本产生，防止审批到重盘后再次送审的新结果。

电脑取消草稿在单头锁内要求状态 0，不触碰盘盈容器与打印任务。已派发的单据须在 PDA 取消，拒绝从取消草稿入口处理已下发单。批准与驳回只推进审批状态，不写容器和库存缓存。

逐箱盘点执行先按商品顺序锁全单库存维度，通过全单预检才写容器。同一商品的原箱调整与已复扫盘盈箱由 `applyCountedContainers` 分别按箱号每批最多 500 行更新，按原余量、条码和有效状态核对，盘盈另核对来源及库位。任一批影响行数不符，整单回滚，不留下成功回执。全部更新后用原事务的维度锁调用一次 `syncStockFromContainers`。净额为零的盘盈盘亏仍逐箱记录连续的全仓结余。旧单无逐箱依据时保留原调整路径。旧手工盘点也按库存维度锁下的在库合计记期初，不使用库存缓存。盘亏按实际先进先出顺序逐箱写入，不能把多箱损失挂到第一个条码。盘盈激活新箱时同步一次，流水末笔与实际结余相符后才完成单据。

盘盈建标先锁盘点单，核对当前仓库范围和 PDA 作业仓，再检查原键及正文。并发重试和落账后的重放均返回登记当时的结果。首次建标把待激活容器、打印记录、盘盈明细、实盘更新和回执写进同一事务。打印模块处理渲染失败并保留失败记录，写库异常则整笔回滚。原箱未盘完时，返回值和明细表的实盘数量均为空。

通过本单授权并首次占键后，若建箱前的业务校验明确拒绝登记，例如整数商品填了小数或单箱数量超过 `DECIMAL(12,2)` 上限 9999999999.99，回退至占键后的保存点，仅提交失败回执。越权、设备仓不符、原键冲突或写库异常不会写入或覆盖失败回执。盘盈明细和请求指纹使用去除首尾空格后的完整备注，容器备注只取前 200 个 Unicode 码点。

`347_stockcheck_count_scope.sql` 给 `inventory_check_items` 增加可空的 `count_scope_json`。建单、草稿下发和刷新账面时，以同一次读取的正余量 ACTIVE 容器计算数量与摘要，摘要包含仓库、商品、所选库位及逐箱编号、条码、库位与余量。初始已核对库位为空。刷新清空原实盘，并递增本行刷新次数。按商品的正式版本包含本行刷新次数，按库位的版本包含全单刷新次数，避免空位上的串位扫码沿用刷新前的版本。

两种保存和盘盈建标都比对原摘要。正式保存记录已核对的库位，按商品整组确认时也记录未扫箱所在位置。整仓或按商品建单时，若原串位箱移至已记录的现场位置，须按商品重扫齐全且能还原原摘要，才允许保留原串位事实更正数量。旧单不回填推测值，保留常规手工实盘和逐箱齐全的非库位旧单。缺少摘要的旧单若仍有未扫箱，需先刷新账面后重盘。缺少依据的旧库位单和可能误扣未扫箱的旧记录拒绝执行。

`stockcheck.scope.js` 在 PDA 提审、批准和执行时统一检查锁箱、正式扫描、盘盈条码及范围摘要。库位清单损坏或失效时拒绝作业，电脑仍可查看，已下发的任务可由有权人员在本仓 PDA 取消。锁箱只影响本次盘点范围内的商品，不能通过解锁后沿用受阻页面绕过核对。执行在取齐商品策略和库存维度锁后锁容器，先核对整单及净盘亏的现货预占，再仅变更范围内的容器。已明确整组盘零也按这些容器逐箱结算，不走全仓 FIFO。回归入口为 `npm run smoke:inventory-pda-boundary`。

按商品保存时，对本次填写和从原行继承的现场库位去重后批量加共享锁，拒绝无效编号、异仓库位和新填的已删除库位。旧行关联到异仓时隐藏库位号与编码，正式版本仍用原行计算，允许按原版本在本仓重新核实。按库位保存复用已按明细 ID 加锁的范围，通过一次 `JSON_TABLE` 更新本单受影响商品，包括空扫盘零的商品。商品回执和写库共用同一个两位差量。数量容器实盘超过账面时，额外实物通过「登记盘盈建标」处理，旧版确认字段不放宽数量限制。

## 分区打印的并发边界

区域启停和用途覆盖变更按仓库行锁串行校验。正在排队或打印的设备不能改绑、停用或删除。未领取批次改派重查整批状态，保留原任务 ID、过期时间与幂等键。库存变动和打印结果分开处理，渲染失败继续保留失败记录。

手动释放和重试先定位来源、核对授权，再按 ID 锁容器和箱子，最后锁打印记录并复核来源、用途和仓库。分片锚点也遵循这个顺序。按仓库、来源类型、来源 ID 和用途核对现存记录，优先复用排队或已领取的任务，其余只允许处理最新记录。无来源任务各自独立。已领取的失败记录不能经普通释放重入，旧失败记录被后续任务替代时明确重试返回 `409 PRINT_JOB_STATE_CONFLICT`。收货标签重试提交后通知履约刷新。

盘盈初次登记和后续补打都因缺机失败时，PDA 可以用明细保存的原号请求最新任务。持有容器及打印记录锁后，以 `FOR SHARE OF e,h SKIP LOCKED` 核对盘盈明细和单头，遇到取消或贴标正在持锁时不放行。要求盘点仍在进行、同仓同一待激活容器、未贴标，且每条库存标签均可证明仅缺机、没有派发或回执证据。成功入队时保留盘盈明细和原补打回执，同事务终止被替代记录。取消盘点按单头、盘盈容器、打印记录的顺序加锁，容器作废时一并终止未领取任务。

明确重试在上述校验后用 `FOR SHARE NOWAIT` 复核原打印机归属。配置事务已锁定打印机时返回 `409 PRINT_JOB_STATE_CONFLICT`，保留原失败状态，避免持任务锁反向等待打印机锁。

期初例外仅检查同仓 `stock_init_batches.mode='opening'`、未删除且状态为 1、2、5 或 6 的批次。已完成、已取消和盘差核实批次均不豁免。

### 2026-12-10 库房岗位职责硬隔离（1A + 2B + 期初箱级防漏扫与 ERP 审批）

- **2B 库房现场作业资格硬闸门（系统管理员拥有最大权限，其余非库房岗位严格隔离）**：新增独立权限点 `pda.warehouse.execute`（`PERMISSIONS.PDA_WAREHOUSE_EXECUTE`，迁移 `338_split_inventory_execution_permissions.sql`），并在 `backend/src/middleware/auth.js` 新增 `requirePdaExecution` / `requireAnyPdaExecution`；所有 PDA 实物写路由均挂载该中间件。**系统管理员（`role_id = 1`）在满足 `pdaOnly` 与单仓设备会话后拥有 ERP 与 PDA 最大权限**；其他非库房岗位每次请求实时查库验证当前角色同时持有 `pda.warehouse.execute` 与对应作业权限码，缺失时统一返回 `403 WAREHOUSE_OPERATOR_REQUIRED`，撤权后下一请求立即生效。
- **PDA 会话必须指定唯一作业仓**。固定仓设备的会话仓必须与设备一致。共用设备允许 `pda_devices.warehouse_id IS NULL`，签发的会话必须指定账号范围内的单一启用仓库。历史空仓票据不能作业。业务层的设备仓统一取自已验证的 `req.pda.warehouseId`。切仓时锁定设备，在同一事务中吊销本机当前账号的旧票并签发新票。ERP 改绑或停用仍吊销整台设备的会话。
- **1A 销售改单职责边界（迁移 `336`）**：废止 PDA 直接批准/拒绝改单入口（`POST /api/warehouse-tasks/adjustment-requests/:requestId/{approve,reject}` 统一返回 `410 ADJUSTMENT_PDA_DECISION_MOVED`）；PDA 改为调用 `POST /api/warehouse-tasks/adjustment-requests/:requestId/report-intercept` 仅回报现场可否截停（`1 → 5 可截停` / `1 → 6 无法截停`），**严禁读写 `sale_orders` 或调用改单执行引擎**；ERP 端通过 `POST /api/sale/:id/adjustment-requests/:requestId/confirm`（仅允许状态 `5` 拍板生效 `5 → 2`）或 `/cancel`（状态 `1/5/6 → 4` 终止并恢复原任务）掌握完整商业决策权。
- **期初核实箱级防漏扫与 ERP 差异审批（迁移 `337`）**：`import.stock-init.js` 详情展开商品当前在库逐箱清单 `bookContainers`；`verifyInitItem` 强制每箱必须要么扫码登记实盘数、要么显式写入 `missingScans`（附原因）或整品 `confirmZero`（附原因），漏扫任一在库箱即拒 `400 STOCK_INIT_UNSCANNED_BOXES_REMAINING`；批次状态机升级为 `1/2 → 5（PDA 提交 ERP 确认）→ 6（ERP 审批通过，零库存写入）→ 3（PDA 执行落账）`，跳过 ERP 审批直接 `/complete` 返回 `409 STOCK_INIT_APPROVAL_REQUIRED`。回归见 `npm run test:inventory-pda-boundary` 与 `npm run smoke:role-segregation-pda`。
- **期初续传不可修改已开始核实的批次**。同一文件同键只处理未成功行。暂存时通过 `SELECT ... FOR UPDATE` 读取原批次状态，与 PDA 核实和 ERP 审批互斥。仅状态 1 可以新增明细或更新目标量，其他状态抛出 `STOCK_INIT_BATCH_NOT_OPEN`，该行事务回滚并在导入结果中保留行号及原因。成功行不会重新取库存快照。
- **期初核实版本**。列表、详情和保存共用逐项摘要，包含批次审批轮次、核实快照、可用在库箱、缺失原因、新标和复扫状态。旧页面不得覆盖已核实数量或作废其他人已贴的新标。复扫返回前后版本，期初回放还要核对批次归属。
- **盘点正式明细并发守卫与现场库位保留（2026-12-12 简化）**：已剥离中间换班暂存层与跨入口裁决接口，保留正式表直接写入与并发版本锁；`stockcheck.scan.js` 的 `resolveBoxScanAttribution` 将现场库位继承与实盘数量一致解耦——按商品仅更正数量未重扫库位时继续继承原正式行的 `scanned_location_id`、`expected_location_id` 与 `location_mismatch`（仅更新更正数量后的扫码人），同时保留 `expectedFormalVersion`（`409 FORMAL_SCANS_CHANGED`）防止双 PDA 静默覆盖。

### 2026-12-09 库存作业边界铁律：ERP 禁止直接改动实物库存，全部物理变动收口至绑定 PDA

- **全局硬边界（`test:inventory-pda-boundary` + `smoke:inventory-pda-boundary`）**：ERP 仅负责建单、审批、预占、查询与对账；所有改变实体容器位置、数量、在途归属或生灭的写路由均强制同时挂载 `pdaOnly` + `pdaSessionRequired()` 并校验设备绑定仓等于单据仓（`PDA_WAREHOUSE_MISMATCH`）。
  - **已废止直改入口（统一返回 `410`）**：`POST /api/admin/putaway`（`ADMIN_PUTAWAY_DEPRECATED`）、`POST /api/inventory/outbound`（`MANUAL_OUTBOUND_MOVED`）、`PUT /api/stockcheck/:id/items`（`STOCKCHECK_MANUAL_QTY_DISABLED`）。
  - **路由收口至 PDA 专属**：`PUT /inventory/containers/:containerId/location`、`POST /inventory/containers/batch-move`、`POST /inventory/containers/:id/split`、`POST /inventory/containers/:id/split-cases`、`POST /inventory/containers/merge-cases`、`POST /inventory/containers/confirm-barcode`、`POST /plastic-boxes/:id/fill`、`POST /plastic-boxes/:id/repack`、`POST /disposals/:id/dispose`、`POST /stock-outbound-orders/:id/execute`、`POST /inbound-tasks/:id/void-verify-container`、`POST /inbound-tasks/:id/void-receipt`、`POST /stockcheck/:id/{request-approval,items/:itemId/surplus,surplus/:surplusId/confirm-barcode,submit}`、`POST /import/stock-batches/:id/{items/:itemId/verify,scans/:scanId/confirm-barcode,complete}`、`POST /transfer/:id/discrepancy/{report,execute}`、`POST /warehouse-tasks/:id/verify-return-barcode`。
  - **定向扣容器原语**：`containerEngine.deductFromSpecificContainers(conn, ...)` 供其他出库与报废执行按 PDA 实际扫描的 `{ containerId, qty }` 扣减，严格遵循 `lockStockDimension` → 按 `id ASC` 锁容器 → `syncStockFromContainers` 锁序与缓存守恒。
  - **两段式零预写不变量**：ERP 侧动作（发起其他出库申请、审批报废单、发起收货待撤回 `request-void`、下发盘点任务、上传期初库存导入 Excel、审批调拨到货差异 `discrepancy/approve`）在数据库事务内**零容器/零库存缓存写入**；调拨在途异常了结（`forceCloseInTransit`）若存在任何 `PENDING_PUTAWAY` 在途容器则 `409 TRANSFER_IN_TRANSIT_DISCREPANCY_REQUIRED` 拒绝直接作废，仅允许调入仓 PDA 在审批通过后执行 `executeDiscrepancy` 置 `VOID` 并同事务置 `has_transfer_history = 1`。

### 2026-12-09 PDA 强闭环加固：调拨在途拆分拦截、空盒可复用、打包重开清核验与移库幂等

- 移前和移后商品复核以服务端查到的唯一商品编号为准。先扫箱时也要查码，歧义、商品不符、网络中断或离页不能触发移库。旧页面暂存的本地核验标记不能代替重新查码，保留暂存箱清单与目标位。回归见 `move.test.tsx` 和 `test:product-rack-bindings`。
- 批量移库先核仓库权限、设备仓和原来源箱集合。同键带商品编号时还要与锁定的箱内商品相符，否则返回 `409 REQUEST_BODY_CONFLICT`。旧客户端省略商品编号、同组箱换序以及后续已移到其它库位均保留原结果查询。回归见 `warehouse-work-receipt.test.js`。

- **调拨在途严禁拆合确认**：`inventory.split.js` 的 `listPendingConfirmContainersOp` 增加 `AND c.transfer_order_id IS NULL` 排除调拨在途箱；`containerEngine.js` 的 `confirmSplitContainer` 明确拒绝 `c.transfer_order_id != null`（`409 CONTAINER_IN_TRANSFER`），确认转 `ACTIVE` 时同步清零 `overdue_notified_at` / `overdue_escalated_at`，并在已确认幂等分支校验 `source_type === 'container_split'`，杜绝跨源误认。
- **可复用空散件盒与跨权限扫码查询**：`inventory.service.js` 的 `getContainerByBarcode` 放行 `status = 2` 的可复用空散件盒（返回 `containerStatus: 'empty'`）并补返 `transferOrderId` / `sourceType` / `sourceRefId`；`GET /inventory/containers/barcode/:bc` 与 `GET /locations/code/:code` 改为 `requireAnyPermission` 覆盖各 PDA 单岗位权限，同时 `locations` 支持 `?warehouseId=` 与用户范围求交。
- **批量移库原子幂等与范围前置复核**：`inventory.service.js` `assignContainersLocationBatch` 在按 `id ASC` 锁齐全部容器后，**先执行仓库范围（`assertInScope`）与设备仓核验，再调用 `beginResourceOperationRequest(..., { action: 'inventory.batch-move', resourceId: locationId })`** 与 `completeOperationRequest`；`system.controller.js` 回执查询同步校验 `warehouseId` 范围，确保范围被撤销后重放仍返回 `403 WAREHOUSE_SCOPE_DENIED`。
- **不同任务同时封箱**。`finishPackage`、`printPackageLabel` 与补打中心统一在当前事务使用 `READ COMMITTED`。先锁任务和箱，再锁打印历史行，避免不同任务第一次封箱时空的历史范围相互阻塞插入。不能依靠隔离级别代替同箱串行校验。`tests/helpers/packageLabelLifecycle.js` 将两个独立任务停在真实入队前再同步放行，同时核对迟到的放行不会新建第二张。
- **装箱重开清除出库核验与旧标作废**：迁移 `326_packages_ship_verified_at.sql` 为 `packages` 幂等新增 `ship_verified_at` / `ship_verified_by`；`packages.service.js` 的 `addItem` / `removeItem` 在 `status = 2`（已完成箱）变更明细时自动将箱态重开回 `status = 1`、清空 `ship_verified_at` / `ship_verified_by` 。迁移 349 后，旧版箱贴同事务标记失效。未领取的 0 和 4 取消为 5，已领取的保留回报，成功与失败历史均保留。重新封箱沿用原键前缀并关联上次记录 ID，重复封箱复用当前任务。`assertTaskPackagingClosure(..., { requireShipVerified: true })` 在打包出库事务内强制校验全部已完成箱均已服务端扫码核验（否则 `409 PACKAGES_SHIP_UNVERIFIED`）。
- **分拣格锁后强校验与盘点账面分母**：`warehouse-tasks.sort.js` 核验商品码分拣传入的 `binCode` 与已分配分拣格一致且拦截 `nextSortedQty < sorted_qty`（`409 SORT_QTY_REGRESSION`）；`stockcheck.query.js` 统计 `book_container_count` / `book_loose_box_count` 补齐 `AND c.remaining_qty > 0`（保持 `locked_by_task_id IS NULL`）。

### 2026-12-08 执行期改单申请与 PDA 审批锁序及原子性

- `sale.adjustment-requests.js` `submitAdjustmentRequest` 严格按 `sale_orders X → warehouse_tasks X → sale_order_adjustment_requests X → sale_customers X（增额预检）` 锁序写入申请单并置 `warehouse_tasks.adjustment_requested_at = NOW()`；`approveAdjustmentRequest` 在同一事务内按 `sale_orders X → warehouse_tasks X → sale_order_adjustment_requests X` 加锁后临时清挂起并调用 `executeAdjustmentWithConn(..., { approvedByPdaRequest: true })` 复用既有改单引擎与锁序，任一步失败（含库存/授信/状态变化）整笔回滚，保持申请待审批与任务挂起；若需物理拆箱/归还则在同事务内重新置回 `adjustment_requested_at`。

### 2026-12-07 批次 3：单任务改单与报缺短发的锁序及批量写约定

- `sale.adjust-command.js` `adjustSingleTaskWithinTransaction` 保持 `sale_orders X → warehouse_tasks X → warehouse_task_items X → sale_order_items X → sale_customers X（增额时）→ stock_dimension（升序）` 锁序，销售明细回写使用单条批量 `CASE id` UPDATE，不引入循环内单行写。
- `warehouse-tasks.shortage.js` `resolveShortage(action='short_ship')` 保持 `sale_orders X → warehouse_tasks X → warehouse_task_shortages X → warehouse_task_items X → sale_order_items X → stock_dimension X` 锁序，经 `partialReleaseByProduct` 精准释放缺口预占并同步 `reserved_qty`。
- `sale.delivery-info.js` `updateDeliveryInfo` 保持 `sale_orders X → logistics_waybills X` 锁序，写单据变更审计与幂等回执。

### 2026-12-07 批次 2：严禁普通大箱直接散拣与塑料盒拆零锁序守恒

- 普通销售出库扫普通库存大箱（`container_type = 1`）且 `qty < remaining_qty` 时，在 `scan-logs.service.js` 经 `pick-strategies.js` 直接抛出 `400 WHOLE_CASE_PARTIAL_PICK_FORBIDDEN`（不加容器锁、不修改库存，从源头杜绝普通大箱半箱独占锁阻塞并发拣货），要求先拆分大箱或补货入塑料盒再拣散货。
- 塑料盒（`container_type = 2`）拆零取货继续由 `containerEngine.extractFromPlasticBoxToTask` 独占承接，锁序严格为 **任务 X → `lockStockDimension(productId, warehouseId)` → 塑料盒 X**（已纳入 `tests/inventory-lock-order-contract.test.js` 机械守卫），拆取前后经 `syncStockFromContainers` 保持 `inventory_stock.quantity` 守恒。

### 2026-12-07 批次 1：派发授信锁序与出库直连运单当前读

- `sale.service.js` `ship()` 校验物料仓范围改为 `SELECT warehouse_id FROM sale_order_items FORCE INDEX (idx_order_id) WHERE order_id=? FOR SHARE`，与 `reserveStock` 保持完全一致的锁序与索引策略（`sale_orders X → disposal_handling_links S → sale_order_items(idx_order_id) S → operation_requests → warehouse_tasks S → sale_customers X → inventory_stock`），避免在客户行锁之前建立旧 RR 快照导致并发双放行或覆盖索引 gap 锁死锁。
- `warehouse-tasks.ship.js` `shipWithinTransaction()` 移除 `sale_customers FOR UPDATE` 与出库授信拦截，消除同客户多单并发出库的客户行锁争用；在 `!isReturnOut` 分支的 `assertTaskPackagePrintClosure` 之后增加 `assertTaskDirectWaybillClosure(conn, id)`（已持任务 X 锁后对 `logistics_waybills` 执行 `FOR SHARE` 当前读，遵循既有 `warehouse_tasks → logistics_waybills` 锁序）。

授信待审过期不产生占库授权，也不自动取消原申请或释放既有预占。重申与审批沿销售单锁串行，证明锁及商业明细锁取得后再按数据库当前时间判断截止；等待锁跨过截止时间不能沿用SQL开始时的NOW。旧申请实例、节点和审计保持，较新申请成为永久替代事实，后续取消不复活旧节点。占库弹窗只使用本单预览已经按整单仓范围核过的逐商品仓库选项，不额外读取需要warehouse.view的全局目录；实际占库仍由原服务端权限与库存事务独立判定。

> **来源**：本文件由 `AGENTS.md` 的 §6 迁出（2026-09-19 文档体系重构，原文见 `docs/agents-md-archive-2026-09-19.md`），内容为无损搬运。
> **何时必须读**：改动 inventory/容器/预占/引擎/状态机/幂等回执，或任何会影响库存与账款一致性的代码时。
> **约定**：能机器验证的规则一律以 `tests/` 守卫为准；本文件写「为什么」与「边界」，与守卫冲突时先核实代码，再同步两者。

---


1. **库存唯一事实源是 ACTIVE 容器的 `inventory_containers.remaining_qty`；`inventory_stock.quantity` 只是缓存。** 唯一合法缓存写入口是 `containerEngine.syncStockFromContainers()`，禁止业务代码直接 UPDATE quantity。`npm run test:stock-cache-write` 机械守住两件事：`quantity` 只允许 `containerEngine` 写、`reserved` 只允许 `reservationEngine`/`inventoryEngine` 写（只认 `UPDATE ... SET` 与 `INSERT ... ON DUPLICATE KEY UPDATE` 两种真实语句形态，且**先剥注释**——第一版没剥，把引擎里的文档注释算成了写入）；以及**每个改 `remaining_qty` 的函数必须同函数内刷缓存，或命中豁免表并写明「为什么这次改动不改变该维度的 ACTIVE 合计」**（现有豁免：`deductFromContainers`/`deductFromTaskLockedContainers` 由调用方刷新、`splitTaskLockedContainerForReturn` 拆分守恒、`allocateQaContainers` 只动不计入 ACTIVE 的质检状态）。
2. `reserved` 只能经 `reservationEngine` 或 `inventoryEngine` 的合法入口变更；`stock_reservations` 与库存预占账必须一致。授信批准过期或失效不自动释放已经成功预占的库存，只拒绝后续超额授权；显式释放/取消仍走原入口，重新申请不改库存或预占账（2026-10-20验收反馈）。
3. 实物可用量通过 `containerEngine.getAvailableStockForDecision()` 等现有投影入口判定，不自写 SUM。销售 ATP 可显式纳入预计量，见第 7 节，不能把预计量当实物出库。
4. 待上架/待质检容器不计 ACTIVE 实物；建容器只经 `createContainer`。只有既定 transfer/container_split 来源可直接 ACTIVE，其他来源先待上架再 promote。
5. 销售出库只扣本任务锁定容器 `deductFromTaskLockedContainers`，禁止退回全局 FIFO；不允许负实物库存。
6. 库存与账款多表动作必须在调用方开启的同一事务连接 `conn` 中完成，引擎不自行嵌套事务。`npm run test:engine-transaction` 机械守住：`backend/src/engine/**` 内不得出现 `beginTransaction`/`getConnection`/`.commit(`/`.rollback(`/`.release(`；**含写语句的引擎函数首参必须是 `conn`**（只读查询允许用 `pool`——不参与写事务，无需调用方连接；现有两处：`approvalEngine` 的 `countPendingTasks`/`listPendingTasks`）。引擎自己取连接会让多表动作脱离调用方事务，异常路径下出现半更新，且**只在并发或异常路径显形**。
7. 上架先锁 `lockStockDimension(productId, warehouseId)` 再锁容器；多商品操作按 product_id、warehouse_id 的统一顺序加锁，防死锁和缓存丢失更新。
8. 状态变更先 `lockStatusRow()`，经 `assertStatusAction` / `assertWarehouseTaskAction` 校验并使用 `compareAndSetStatus()`；CAS 冲突返回 409。既有财务内联状态机保留等效的事务行锁校验，不退化成裸 UPDATE。
9. 数量为两位 DECIMAL，用户原值与未取整的单位折算结果都最多两位有效小数；超过精度直接拒绝，不能依赖数据库分别舍入造成库存增减不等。整数商品须逐箱/逐项校验。原值校验后，比较、分配、累加和扣空状态判定统一按百分位执行（`roundQty` 或 `toQtyUnits/fromQtyUnits`），不因 `0.1+0.2` 尾差误拒或留下数量零但仍 ACTIVE 的条码。金额和换算率不改变精度。
10. 手动入库和手动库存调整保持关闭。通过原鉴权与参数校验后，`changeStock` 在申请数据库连接前即返回 403，入库走收货，调整走盘点。ERP 手动出库路由保持 410，内部出库仍须经过事务和仓库范围校验。初始化导入等专用流程遵守其既有校验。
11. 写操作考虑连点与断网重试：前端稳定 `X-Request-Key`，后端 `beginOperationRequest/completeOperationRequest`，结合唯一键和 CAS。资源级写操作的 action 必须绑定单据 ID，避免同一请求键跨单据误重放；重放返回原回执，不能重复加库存、推进状态或入账。公共操作幂等在重复 INSERT 后以 `FOR SHARE` 当前读检查既有回执，避免两个重放事务将唯一键共享锁升级为排他锁而死锁；不能改成可能漏掉新提交回执的快照读。确定性并发专项已接入 `smoke:concurrency-guards`，验证与全模块覆盖见 `docs/all-module-regression-2026-09-12.md`。
   小满确认调拨或盘点创建时使用提案的原请求键。相同员工、相同正文、相同键的请求在回执保留期内返回同一单号，回执与单据同事务提交。恢复只查询原键。写入返回处理中、回执查询出错或未命中均保留待核对，只有明确的失败回执才将待核对提案结为失败。并发查询以已确认的终态为准。旧版把处理中或查无回执误记为失败的提案也可沿原键核对。
   小满批次确认同时复核回执及相关事件的单调证据修订号。归属来回改动或撤回后恢复也会使旧预览失效，包括业务量和时间戳相同的情况。证据变化沿既有锁序和原事务处理。
   同单多笔补占的回执更正只更新证据判定。确认仍在原单锁内复核当前批次及其证据版本。单笔回执存疑不占用另一笔已核实办理的原批证明。若合计超过原行当次释放量，原事件和成功回执足以圈定改归记录时保留可证的原批办理。其余有关回执按超量待核。证据无法区分时并列待核。超量批不接受补占确认，实际容器与库存事实仍以原库存事务为准。
   部分超额更正时，单笔记录量和超出量分别核对。正式事件与回执须能证明当次实际数量及原批归属，推算出来的份额不计入已补。相关回执证据的变更仍影响锁内预览检查。
   分次改归涉及多个释放批次时，逐笔回执、原明细和当前行仓决定可证余量。补满后不能通过续办隐式改用同单其他释放批次。
12. 事务内禁止外部 HTTP 或物理打印。打印只在数据库入队，实际动作异步；补打不建容器、不加库存、不改账款。

### 2026-10-13 云端第一批：来源成本与盘点重放

收货箱在迁移289的可空 JSON 列 `inbound_source_quantities` 保存服务端分配的 `{itemId,qty}` 原来源量。上架成本、明细 `putaway_qty` 和预计绑定兑现使用同一贡献向量；数量两位与价格四位相乘保留六位贡献，最终均价/流水单价才舍入到四位。既有 ACTIVE 全仓实物的移动加权、`avg_cost ?? cost_price` 回退、全零采购价和原应付计算政策保持。旧箱 NULL 不回填：剩余来源能唯一证明或价格相同才继续；部分混价箱无法确定来源时409 `INBOUND_COST_SOURCE_REVIEW_REQUIRED`，整个事务回滚。撤回不反算历史均价，VOID 原箱来源保留，再收创建新的箱及贡献。

盘点扫码同键重放须在返回前 `rollback` 释放本次盘点头、明细及回执锁，不能将仍在事务的连接归池。提交按盘点头行锁→当前仓范围→原键重放→业务阶段检查：已结束单原键仍返回原结果，撤销当前范围则403。首次、重放、业务异常及完成回执前异常均须结束事务。云端合成实库另用观察连接证明锁释放；服务层范围用例不等同于真实用户撤仓的HTTP验收。
13. 缓存漂移先只读检查；需要修复时走既有 resync/引擎入口，不能手改数据库。不要为了“验证”擅自跑会修复数据的命令。
14. 改引擎或状态机前读完整调用链与历史事故注释；副作用变化同步 `WT_ON_ENTER_ACTIONS` / `WT_ON_EXIT_ACTIONS` 及相关测试。

### 采购持续收货的任务锁与完结（C4，2026-10-01）

`receive` / `putaway` / `closeReceiving` 先锁本任务行、核当前用户仓库范围，再处理原键回执；其中 PDA 收货/上架还核设备仓，`closeReceiving` 仍是 ERP 主管操作，不新增 PDA 执行入口。重放在业务阶段闸门之前，已完成单的原键仍返回原结果；撤权/换仓不能绕过执行校验。任务→原上架库存维度→容器锁序不变，实物只来自 ACTIVE 的 remaining_qty，成本/库存流水/缓存仍走原函数。

`tryFinishTask` 的调用方持有任务行锁，并在同 conn 读取当前任务阶段（FOR UPDATE），仅阶段 3 评估全部实收/全部上架。原因：资源幂等 legacy 查询的普通读可能先建立 RR 快照；若在此后等待任务锁，另一个结案事务刚提交的 2→3 会被普通快照读误读为旧2，末箱已上架却不结算。锁任务放在幂等读取前，完结阶段当前读，真实 receive/putaway/close 并发测试同时断言最终4/audit1/实收应付，而非只核 SQL 文本。

收满和短装结束都在同事务调用单一完结函数；关闭回执 action=`inbound.closeReceiving.<taskId>`，保存最终 `{taskId,status}`，同键重放不新增事件、库存流水、成本或应付。已有采购全量应付重算、已付余额、首次账期/到期日与已执行采购退货扣减保持；开放收货不audit，不逐箱AP。预计供应仍为开放采购总量减所有非取消任务的 putaway_qty，20实物+80预计=100，上架兑现绑定不扣销售预占。无迁移、历史状态/成本回填或生产操作。

### 分拣格补分配与释放（2026-09-24）

创建销售仓库任务时没有空闲分拣格，任务可继续创建；后续主管补分配先锁 `warehouse_tasks` 行，再锁同仓 `sorting_bins` 空闲格，双向绑定、`SORTING_BIN_ASSIGNED` 事件与幂等回执同事务。与任务取消、打包释放保持任务→分拣格锁序。强制释放先读取占用任务 ID，事务内先锁任务再锁格，并复查当前绑定；期间换绑则回滚重试，不按事务外陈旧任务 ID 清空新绑定。格位释放不代表容器、实物或扫码进度已经安全归位；PDA 仍按原商品码→格码扫码闭环作业。

### 2026-09-23 审计确认修复

- 盘点盘亏、期初核减和撤回在库收货共用出库的 `lockedPhysicalCoverage`。持有商品和仓库的库存维度锁后，先按本仓本商品当前读有效预计绑定与预占明细。每条数量必须为正，有效预占合计须等于预占缓存，每个销售单的有效预计绑定不得超过这张单自己的预占。任一项不符返回 `STOCK_RESERVATION_MISMATCH`，不能用其他订单的在途抵消本单现货预占。三种核减都没有可自行核销的销售份额。核对采购明细与销售状态的完整来源链仍由业务入口和独立核查负责。
- 盘点提交先按库存维度锁定全单，扫码路径预计算未锁容器的实际损失，普通路径读取负差异；全部行通过现货预占校验后才写库存。`reserved` 扣除有效预计绑定后才是须由实物支撑的预占。不足时 `STOCKCHECK_RESERVED_SHORTAGE`，保留已保存的实盘数，先通过销售调整/释放处理，不能静默挑订单取消。
- 容器扣减只接受正数，零或负数不再转绝对值。
- 手动出库以 `inventory.manual-out.v2` 加完整载荷指纹保存回执（商品、仓库、数量及日志字段）。相同载荷重试重放；旧回执缺少仓库，返回 `LEGACY_STOCK_REQUEST_REVIEW_REQUIRED` 要求核对流水，避免误报成功或重复扣减。回放前仍校验当前仓库权限。

## 出库核销、销售释放与库存校准

- 出库、预占和任务锁定容器扣减只接受正数量。在库空壳盒保留 ACTIVE 状态，出库流水指向实际扣货的容器。
- 通用先进先出和任务专用扣箱只共用按百分之一基本单位排定数量的计算。前者只读未锁箱，后者只读本任务锁箱，均拒绝扣减已关联调拨单的箱。通用扣减保持创建时间与编号顺序，每批最多扣空 500 个箱，尾箱非空时单独更新。按仓、商品、状态、任务锁、调拨、原余量和条码检查写入条件，任一批少更新一行即报 `INVENTORY_MOVEMENT_MISMATCH`。原事务负责回滚或统一同步库存，不能在每批之间提交。
- 任务锁定容器按创建时间、编号锁定。按百分之一基本单位排定实扣，扣空的条码每批最多 500 个，末箱有余量时单独核对原量和状态。实际更新行数必须与计划一致。其他任务、本仓其他商品及无货的空盒不参与。
- 拣货、复核和取消归还依赖 `scan_logs`。后台保留期清理只处理能关联到已出库或已取消任务的过期记录。任务仍在作业、归属不明或状态未知时保留。原保留期按扫码时间计算，默认 180 天。先无锁查询最多 1,500 个终态候选编号，删除时再核主键、时间和终态。每次最多删 500 行，每轮最多 4 条语句（含筛选）且超过 500 毫秒不再发下一批。原调度互斥不变。
- 正式任务出库传入 `pickedContainers`，在维度锁和容器锁内逐箱比对条码编号、原码、正余量和扫码总量。一个商品有多条同品明细时，只汇总扣一次实物，按箱和原明细分价写流水。整箱不符返回 409 `SHIP_PICK_EVIDENCE_MISMATCH`。通用引擎的末箱留量逻辑不能作为正式任务出库的兜底。
- `moveStock` 以锁下在库实物为起点，扣后重算全部 ACTIVE 容器。前后差必须等于出库量。任务出库按实际扣减顺序调用 `writeStockMovementLogs`，每箱单列数量、仓库前后量、价格及单据来源，非任务出库保留原汇总规则。尾差、漏扣或漏记使本次事务失败，容器、缓存、预占及流水一起回滚。
- 已出库的历史任务可用 `shipped_container_evidence` 回查逐箱凭据。在扫码与库存流水的共同保留期内，按明细核拣货，再按任务、商品、容器、单价核对数量。仅核对原出库事实，不从容器当前库位、状态或余量反推当时情况。详见 [核对方式](verification-commands.md)。
- 出库按本单、商品和仓库的实际预占核销量扣减 `inventory_stock.reserved`。例如现货 15、本单占 2、另一单占 10 时，本单可以出库 5。出库后现货和另一单的预占均为 10。
- 预占履约与采购绑定兑现共用 `planReservationConsumption`，按锁定的原记录编号从小到大消耗。完整记录最多每批 500 条，部分消耗只更新最后一条余量。预占部分履行另写一条已履行记录。实际更新或新增行数不符必须回滚。销售出库先履行现货，只解除超出剩余有效预占的采购依赖。采购上架只按本次实际分配量兑现，仍逐笔返回原绑定与销售明细编号。
- 整单和部分释放先核对有效预占与缓存，按本单商品仓实际释放的总量扣一次缓存，必须匹配原值且足额。不能用截零方式掩盖差异。完整明细与绑定每批不超过 500 行，部分释放按先后顺序保留尾行余量。漏写、余量无法覆盖本单剩余绑定或锁下数量变化时必须回滚。与出库履约共用 `deductReserved`，只在调用者锁定本维度并核对明细后使用。
- 整单释放先合并有效预占与未解除预计绑定的商品、仓库维度，一次取得全部商品策略共享锁，再按商品、仓库升序取库存行锁。锁定明细后若发现未覆盖维度，退回 409 并回滚。无有效预占的历史绑定也按相同锁序解除。
- 同仓拆分可并入同商品的 ACTIVE 塑料盒或零余量 EMPTY 塑料盒。任务归还拆分只使用本任务锁定的 ACTIVE 容器。取得库存维度锁和容器锁后复核来源维度，然后分配或拆分。
- 命令行库存数量校准按商品、仓库逐维度提交，在同一连接先锁库存维度、读取缓存，再汇总 ACTIVE 容器并写回数量。某维度失败则回滚该维度，已提交的维度可安全重算。


## 2026-09-29 批 A：塑料盒作业流（放货 / 同商品混批 / 还原整件）

- **守恒**：放货（整件 → 盒）与还原整件（盒 → 若干整件码）都只改变「货在哪只容器里」，`inventory_stock` 的 ACTIVE 合计恒不变；`smoke:plastic-box-batch-a` 逐笔断言汇总守恒。
- **批次/效期已退役（2026-12-08）**：系统已彻底移除库存批次管理、保质期/有效期采集、混批标识传递与效期并盒拦截；`deductFromContainers` / `deductFromTaskLockedContainers` 与拣货推荐改为纯 **FIFO**（`created_at ASC, id ASC`），同商品同仓整件可自由并入同一塑料盒。历史数据库列（`batch_no`、`mfg_date`、`exp_date`、`is_mixed_batch`、`batch_managed`、`shelf_life_days`）保留不删列，运行时不再读写。
- **幂等按目标容器绑定**：`fill` / `repack` 的资源级幂等 action 形如 `plastic_box.<动作>.<盒 id>`，同键重放返回原回执（不重复建码、不重复建打印任务）。**范围（仓库）校验必须先于重放判断**——否则同键重放可绕过权限拿到结果。
- **设备仓只在 PDA 分支生效**。共享接口的 `pdaSessionOptional` 识别已认证的 PDA 登录、`X-Client: pda` 或非空 `X-PDA-Session`，任一成立即校验票据、当前账号、设备状态与会话仓。缺票不得放行。纯 ERP 请求仍走权限和仓库数据范围。业务层还须比对作业仓与目标盒所属仓。
  > 注：该闸只保证「票有效」，**不自动核对目标任务仓**——跨仓比对必须在业务服务层显式做。
- **打印失败降级不回滚库存**：标签入队失败（无可用打印机 / 渲染失败）只产生 `status=3` 的失败记录供补打，业务事务照常提交；两种原因**分开计数**（`noPrinterCount` / `renderFailedCount`），界面不得说错原因。

## 2026-10-04 R7：普通拆分原回执

普通拆分的新回执核对正数量、指定目标盒及实际写入的备注。只有新建散件盒时，才核对该盒是否需要登记标签。整件拆分另有余量箱时核对它的备注。首次按锁定的来源箱计算，重试按原回执中的产物计算，不能根据当前余量推断。散件盒放货核对原仓、来源箱及提交的预期来源数量，还原按展开后的每箱数量和原次序核对。数量精度与商品规则保持不变。

逐箱拆分按展开的原顺序核对数量。合箱核对来源集合，指定库位时核对指定值，省略库位时核对决定去向的首箱。两种操作都核对实际入库的备注，包括默认生成的条码顺序和手填空格。原规则固定登记的整件标签不受散件盒开关影响。回归见 `tests/helpers/case-receipt-checks.js` 和 `tests/warehouse-work-receipt.test.js`。

旧拆分摘要只含数量和目标盒时，必须精确匹配旧摘要，再从原记录补核实际生效的字段。未知摘要拒绝重试。旧回执按商品、条码、父箱和来源批量查原箱备注。新盒初打失败还要核对该盒专属初打记录，余量箱的标签和后续补打都不能代替。初打记录缺失且原回执中还有无法解释的标签或失败次数时，不能视为关闭打印。已持有回执时对产物使用 `FOR SHARE NOWAIT`，锁忙返回 `REQUEST_IN_PROGRESS`。内容不符返回 `REQUEST_BODY_CONFLICT`，保留查询原结果的入口，不自动重新执行。

没有请求内容摘要的旧回执，优先核对新建盒的待确认清单，或还原时创建的整箱清单。指定已有盒时，合并后总数不能当成本次转入量，须从原仓、商品、来源、目标及拆分关联唯一定位原转入流水。多次相同来源拆入同一目标，无法唯一认定时须查询原结果并核实实物。独立查询、仓库范围、设备仓、当前容器核验和库存锁顺序保留。回归见 `tests/plastic-box-batch-a.smoke.test.js`。

`inventory.container.split.<来源ID>` 使用原资源幂等工具，库存、标签任务及来源余量/新码/目标别名/打印结果快照同事务提交。范围和设备仓先于重放；锁顺序仍维度→容器，锁后核当前维度未变化。PDA 仅部分量、旧 PC 合法全量的差异保持；目标等于来源在引擎第一处写入之前拒绝，不能先扣再往同一行加。数量、个体、任务锁及缓存同步规则不变（批次/效期拦截已于 2026-12-08 退役）。历史查询核原流水仓，不以调拨后的当前仓否定历史；本轮只有离线边界证据，真实 MySQL 锁等待/回滚/重放并发和打印仍待验收。

写事务重放在已持维度和来源容器锁之后，以 `currentRead: true` 调用领域核验，原流水与容器身份使用 `FOR SHARE` 当前读。初始非锁维度读可能已建立 RR 快照，不能再用该旧快照核等锁期间另一请求提交的新流水和新容器；不为解决可见性提前锁来源容器，也不修改隔离级别。本人独立结果查询不传该选项，仍核原操作仓/身份且不加库存锁。离线夹具只模拟快照/等锁边界，实际 MySQL 并发仍待验。

## 2026-09-29 批 B3a：取货码下游链（分拣接入真实 sort-done / 复核真实 CHECK）

- **分拣进度只有两个事实源**：`warehouse_tasks.status` 与 `warehouse_task_items.sorted_qty`。新增的 `sorting_bin_items`（迁移 `267`）**只是作业记录与防重**（`UNIQUE(task_id, container_id)`、`qty DECIMAL(12,2)`），不改 `remaining_qty`、不参与 `syncStockFromContainers()`，也**不能**用来判定「分拣完成」。
- **取货码归属必须绑定当前任务的有效取货记录**：判定依据是「当前任务 + 该容器 + `scan_purpose=1` 且 **`source_container_id` 非空**的 PICK 行」。**不得**用容器上的 `source_ref_type='plastic_box_pick'` 反推——容器被取消/归还后可合法作为普通整件再给**下一个任务**拣，那时它仍是历史取货来源，却已不是新任务的取货标签。精确解析同样不得选到旧 task 的 PICK 行。
- **两个聚合严格区分、各自命名、不得混用**（`warehouse-tasks.sort.js`）：
  - **A = `pickLabelTotalQty()`**：该明细**全部有效盒取货量**，**含尚未分拣**的标签。
  - **C = `confirmedPickLabelQty()`**：**已确认分拣**的标签份额（`sorting_bin_items` 有效记录）。
  - 旧商品码**上限 = `picked − A`**（不是 `picked − C`）：标签份额在**拣货那一刻**就已归属，未扫任何标签时旧码也只能报 `picked − A`；**超限直接拒绝**，不得 `Math.min` 静默夹成满量。
  - 总进度 **`sorted_qty = 旧码份额 + C`**；`items=null`（整任务完成）同样写 `(picked − A) + C`——**不是恒等式**，标签没扫完就不推进。取货码分拣超量同样**拒绝**而非截断。
- **分拣幂等顺序**：`begin/replay` 判定**必须先于状态规则**（范围/设备仓、取消闸、改单闸仍在它之前）。分拣完成会把状态 CAS 成「待复核」，若状态规则挡在 replay 前面，原键重放永远查不回原回执。
- **分拣重试**：原键区分整任务完成与逐条入格，按提交顺序核对取货码容器或任务行、旧码分拣数量和格口。数量按原值比对，格口去首尾空格并转大写。换内容必须拒绝。历史汇总回执缺少明细和请求键关联时仍可查询原结果，不能用当前任务进度推断旧请求。回归见 `npm run smoke:pick-code-downstream`。
- **完成拣货**：`PUT /warehouse-tasks/:id/ready` 在同一任务锁内先核当前仓库和设备仓、取消及改单挂起，再按资源级操作键查原结果。普通销售任务推进后，同键仍返回原「待分拣」结果，新请求继续受当前阶段限制。并发原键、分拣后的原键和新键负例由 `npm run smoke:sale-adjustment` 验证。
- **完成拣货锁顺序**：单任务先定位并检查所属仓库，事务内按销售单 → 仓库任务加锁，在任务锁内复核当前仓库和关联销售单。波次先锁波次行，再按销售单主键递增锁关联销售单，最后锁成员任务并复核归属。拣货闭合与波次进度在相关锁到手后读取。创建波次由目标任务锁串行化，取得任务锁后以首次一致性读核对有效绑定。销售侧持单锁、波次侧持波次锁的反向等待由 `npm run smoke:sale-adjustment` 使用真实 MySQL 行锁覆盖。
- **锁序与归属**：任务 → **分拣格**（`FOR UPDATE`，复查 `current_task_id` / `status=2` / `warehouse_id` / `code`）→ **容器**。容器加锁前**先无锁 peek** 归属，明显不属于本任务的取货码立即拒绝，**不先锁住他任务的容器资源**；正式锁后再复查一次。
- **支持边界（第一期）**：单个 `sort-done` 请求**最多一张取货码**，多于一张由服务端**显式拒绝**（`PICK_CODE_MULTIPLE_NOT_SUPPORTED`），不依赖「PDA 一次只扫一张」的隐含假设；明细数上限 50。批量取货码需要事务内先聚合、再一次 `VALUES` 批量写 + 按最终明细集合批量 `UPDATE`，本期不做。
- **进度写回一次批量完成**：`sorted_qty` 在循环内**只算不写**，循环结束后按最终数量拼 **`CASE id WHEN ? THEN ? ... END`** 一次 `UPDATE ... WHERE task_id = ? AND id IN (?)` 写回（`items=null` 的整任务分支同样如此，空集直接跳过）。**不得**在循环里逐行 `UPDATE`——原整任务分支的一次 UPDATE 也一并收敛到这条路径。
- **旧商品码报量先校验精度再运算**：`assertQtyPrecision` 作用于**原始输入**（两位小数 + 整数商品整数约束），不得先 `roundQty` 再校验——静默舍入会让账面与实际分叉。
- **复核前置与锁后双校验**：`POST /scan-logs/check` 的**范围 / PDA 设备仓校验必须先于幂等 `begin`**（覆盖首次与重放），并在**行锁到手后再复查一次**；复核仍走「先真实扫码落 `scan_logs`(CHECK)、再 `checkDone`」的闭合链，**禁止**用作业记录伪造已复核。

## 2026-09-29 批 B3b：装箱配额按来源取货标签分行（含回收）

- **装箱行按来源粒度分**：`package_items.label_container_id`，`NULL` = 按**商品码**装的旧 SKU 份额，非空 = 来自某张**取货标签**。同一商品在同一个箱里**可以多行**（旧 SKU 一行 + 各取货标签各一行）——因此：
  - 任何按 `(package_id, product_id)` 取**单行**的消费方都必须改成 `SUM`。已核对的受影响点：`warehouse-tasks.adjust.js` 的 `candidatePackages` 标量子查询（已改 `COALESCE(SUM(qty),0)`）；`packages.service.js` 的"已有行累加"已按 `label_container_id` 分行匹配。其余 consumer（`EXISTS` / `LIMIT 1` / 按 `id` 取行 / 列其它商品）经 rg 核对无单行假设。
  - **界面不得把行数当"种数"**：种数按 `product_id` 去重；列表必须逐行显示**来源**（取货码 / 按商品码），否则移出时会挑错份额。
- **标签只消费自己的未装余量**：默认「扫一张标签 ⇒ 整份装入」（`qty` 省略即余量），显式给量不得超；余量 = 该容器在本任务的 **CHECK 合计 − 已按该标签装箱的量**（作废箱不计）。
- **旧 SKU 上限 = `checked − Σ标签的真实复核量`**：依据是标签**占住的份额**（尚未装的标签货也已占住），**不是**「已装的标签量」；超限拒绝（`PACKAGE_LEGACY_OVER_LIMIT`），**不用 `Math.min` 静默夹满**。合计仍守 `<= min(required, checked)`。
- **标签准入链**：`container_type=1`（塑料盒条码明确拒绝）→ **当前任务锁定** → 仓库一致 → **真实盒取货 PICK**（`scan_purpose=1` 且 `source_container_id` 非空，**不认容器历史 `source_ref_type`**）→ 唯一明细 → 商品一致 → **真实 CHECK 量**。装箱**不改变**箱子/任务状态，因此「上次到底成没成」只能靠**原键回执**定位（服务端 `getScopedOperationRequestStatus` 支持 base action 匹配唯一 scoped 行；传 scoped 时按 `resource_id` 过滤 ⇒ **只接受原箱**），**不得**凭「列表里已有该标签行」推断本次成功。
- **锁序统一（全路径）**：`add-item` / `remove-item` / `void` / `finish` 与 `voidCompletedPackage` 一律 **无锁 peek 所属任务 → 锁 task → 锁 pkg → 复查归属**（`voidCompletedPackage` 已于 2026-12-03 Wave 1 同步补齐），且 `createPackage` 改用每请求唯一随机占位条码替代字面量 `'TMP'` 消除唯一键全局争锁（回归 `tests/wave1-hardening-guards.test.js`）。
- **范围与改单闸**：`remove` / `void` / `finish` 原先**未传 `pdaWarehouseId`**、也**没有 `adjustment_requested_at` 闸**，本批补齐（与 `addItem` 口径一致）。`finish` 的 **scope-先于-replay** 与「历史回执在 controller 层、与 pkg 事务不同事务」两点**已由批 C2 覆盖**（同 conn 同事务 + 归属复查先于 begin/replay），见 `docs/plastic-box-batch-c2-handover-2026-09-29.md`。
- **幂等**：`add-item` 的 `beginResourceOperationRequest` 必须传 **base action `package.add`**——helper 会**无条件**再拼 `.resourceId`，写成 `package.add.<id>` 会变成 `package.add.<id>.<id>`；范围/设备仓校验**先于 `begin`**。

## 2026-09-29 批 B4：取货码的取消 / 减量归还闭环

- **取消不回盒**：取消整份时货**留在新 `I` 上**（解锁、仍 ACTIVE），**不自动加回 `B`**；`inventory_stock` 守恒，`inventory_logs` 留痕。要回盒必须另行指定盒并人工确认。
- **减量不改写作业记录**：`sorting_bin_items` 是**历史**记录，减量**不收缩**它，**问题也不在它**——根因是「有效聚合」**没有受当前任务的当前有效 PICK 约束**。改的是**「已确认标签份额」的读法**：
  `confirmedPickLabelQty = Σ min(该容器历史作业量, 该容器在本任务的当前有效取货量)`，其中有效取货量必须**先按容器聚合再 JOIN**（同一容器多条 PICK 会让 `sbi` 被重复累计）。正常场景两者相等 ⇒ 与旧口径一致；减量后 `min(150, 100) = 100` ⇒ **不会拿历史份额挤掉后续补拣**。
  > 实测缺陷（修复前）：分拣 150 → 减量到 100（PICK 降、`sbi` 留 150）→ 增量回 150 → 补拣 50 ⇒ 真实 `sort-done` 报 `409 PICK_CODE_EXCEEDS_PICKED`（「已确认取货标签 150，本次 50」超过已拣 150）。
- **归属一律按「当前任务 + 当前有效 PICK」**：
  - 取消归还后的码被**下一任务**当**普通整件**拣时，其 PICK 行 `source_container_id` 为**空** ⇒ 它**不是**任何任务的盒取货标签，**取货码形态分拣会被拒**；**不得**按容器历史 `source_ref_type` 认领。
  - **补打**同理：先看容器**当前** `locked_by_task_id`，为空 ⇒ 明确拒绝（`PICK_LABEL_NOT_IN_TASK`）；再在**该任务**下找 `source_container_id` 非空的 PICK 行。**实测缺陷（修复前）**：取消归还后仍按容器历史来源打出「取货标签」。
- **同箱同 SKU 可多行**：两张标签装同一个箱是**两行**（`UNIQUE` 只在作业记录上，装箱行按 `label_container_id` 分行）；减量按 **FIFO** 从**最早**的拣货行扣减，所以「某张标签的剩余量」不一定是原值，任何断言都要取**当前实际值**。已完成箱在减量时进 `packageVoids` **受控拆箱**，归还进 `containerReturns`，两者都经 PDA 逐条确认后才生效。

## 2026-09-29 批 C1 / C2：装箱异常恢复与完成箱的回执事务

- **关键操作的「回执与业务」必须同一 conn、同一事务**。`package.finish` 修前是「**pool** 上 `beginResourceOperationRequest` + 业务在自己的事务提交 + 事后写回执」，且回执构建还在 **commit 之后**：于是 ① pool 上的 begin 让**重放先于**范围 / 设备仓校验命中；② 存在「业务已提交、回执未落」的窗口；③ 回执构建自身失败时业务已提交却拿不到结果。现统一为**同事务**：锁任务 → `assertTaskScope` **先于** begin → 锁箱复查归属 → begin/replay → 业务 → **同事务内**构建回执 → 落回执 → commit。
- **失败即整体回滚，不另开事务补失败回执**：未通过范围 / 设备校验的请求不该留下任何回执行；瞬时故障（读 / 回执写入）之后**用原键重试必须能成功** —— 补一条 failed 行会把这次重试**永久挡成 409**。与 `add / remove / void` 一致：**回滚即无行**。
- **幂等 `begin` 之前必须完成归属复查**：`peek` 是**无锁**读，锁箱后必须复查 `warehouse_task_id` 与本任务一致，否则会把**过时 / 越仓**的原回执回放出去。
- **事务内读「本事务刚写的行」必须用同一个 conn**：`print-jobs.query.findById` / `dispatch.getDispatchHintForJob` 增加**可选** `exec`（旧调用默认 pool，行为不变）。`findByIdWithExecutor` **缺行是抛 404**，不是返回 null —— 事务内误用 pool 读未提交行的后果是**整笔回滚**。
- **`remove-item` / `void` 的幂等边界**：范围 / 设备仓校验**先于** `begin`；**重放分支排在明细 / 状态检查之前**（整行已删、箱已作废都还能按原键取回原回执）；**新键仍是合法新操作**（第二次移出照常、新键对已作废箱仍 400）——**幂等只救「同一个操作」**。
- 触发点：`tests/pack-remove-void-replay.smoke.test.js`（7 项）、`tests/pack-finish-receipt-tx.smoke.test.js`（9 项，含 commit / 回执写入 / 回执构建读三种故障注入各自全量回滚并原键可重试）。

### 打包末尾两入口（2026-09-29 批 C4）

- **箱贴补打 `print-label` 同样必须同事务**：controller 原用 **pool** 做 begin（自动提交）、业务在另一条连接、`complete` 又在 pool —— 既有「队列已提交、回执未落」的半成功窗口，又有「失败留 `PENDING` 把原 key 永久挡住」。现下沉到 `packages.service.printPackageLabel`：**范围 / 设备仓校验先于 begin/replay** → 锁 task → 锁 package 复查归属 → begin/replay → 入队（`conn`）→ `dispatchHint`（**同一 conn**）→ `complete`（`conn`）→ commit；任一环失败**整体回滚**。
- **缺箱在 `begin` 之前明确 404**：不留回执行、不留队列行，**原 key 可直接重试**（不要为了「总是留痕」补一条 FAILED —— 那正是把重试永久挡死的写法）。
- **资源级幂等键必须绑资源**：箱贴的打印幂等键由 `package_label:<requestKey>` 改为 **`package_label:<packageId>:<requestKey>`** —— 只带 requestKey 时，同一 key 用到另一只箱上会命中前一箱的**活跃 job**（`createRecord` 见同 key + 同仓 + 同 jobType 即原样返回），后一只箱**根本没进队**而调用方拿到「已入队」和**别人的** job。**不做截断**（截断引入隐式碰撞），超长由 `createRecord` 明确 400 并整体回滚。
- **已确认回执在「写重放」与「查询回执」两个入口都要校验自洽**：`GET /api/system/request-status/:key` 是前端恢复的实际入口，公共 hook 一看到 `status==='success'` 就清 pending 并当成功，之后再无校验点。`packages/packages.receipt-guard.js` 的 `assertPrintLabelReceiptConsistent` 对 `package.print-label` 的 `SUCCESS` 校验 `data.job` 的 `refType/refId` 与 `receipt.resourceId` 一致，不一致 **409 要求人工核对原打印**（**不自动补打**、**不改写历史行**）；`operationRequest` 的查询匹配语义不动。
- **`pack-done` 的状态规则必须排在幂等 `begin/replay` 之后**：原顺序下任务推进到 6 后**原 key 重放会被状态规则挡成 400**（与新 key 对旧状态**同一条文案**，合法重放拿不回原回执）。顺序固定为
  `锁任务 → 范围/设备仓 → 取消/改单闸 → begin/replay → 状态规则 → 打印闭环 → CAS`；**新 key 对已推进状态照旧 400**，两者必须**分别**断言。
- 触发点：`tests/pack-done-replay.smoke.test.js`（8 项）。

## 2026-10-01 A3：PC 塑料盒还原的跨刷新身份

本批只改变 PC 还原调用与恢复入口，不改容器、来源、成本、打印、库存汇总或后端回执事务。首发在 POST 前同步持久化账号/原盒/scoped action/原键/实际服务器端点/原数字参数；同盒未知结果不能被新输入覆盖。刷新仅恢复原身份，显式查询或同键同参数重试，`not_found` 不证明失败。

恢复成功必须核对原回执归属，更新或重读原盒；不能用当前正在查看的盒代替。业务已确认而本地清理失败时保留阻断，禁止换键再还原。查询/重试固定原端点并禁用本次候选服务器回退，另一服务器上的同账号 ID/盒 ID 不属于原操作。打印降级与业务成功分别说明，均不宣称物理打印完成。实现与权限/会话细则见 `docs/frontend-pda-conventions.md` 的 PC A3 段；原 `smoke:plastic-box-batch-a` 守恒专项及断言保持，本轮不跑数据库套件。

### C2 实发/退款锁序与唯一事实（2026-10-01）

kit 实发仍 SO→WT→成交当前行→库存维度→容器，金额以真实本批 WT7 同 commit 冻结。退款创建用 SO X 序列化原物料与来源申请上限，只锁选定 immutable source budget IDs，不以金额 JOIN 锁 WT/成交组。退款执行在质检全拒收与上架两入口均先锁来源预算（稳定ID顺序）→本 SR→RT→库存维度/容器→payment→退款证据 current-read/INSERT。执行不再取得 SO/组/WT 锁；不可变来源金额可普通 MVCC 读，永不更新的预算行仅作退款互斥。

QA数量从完整 RTI FOR UPDATE 当前读直接取得，不能先锁ID再用普通 JOIN 读旧RR快照。此前已完成退款 receipts 和其完成 RTI proof 当前读，核 checked−rejected=qualified=putaway；不去锁另一未完成 SR。不同来源退款与后批实发先锁 payment 再读/新增退款证据，防止等待前 RR 快照覆盖应收、证据范围锁与 payment 反锁。order current-money 查询只锁冗余 order_id 的证据主表，不锁 JOIN 的 g/wt，也不等 source budget mutex。

退款证据只保存本次真实 QA 执行量与 immutable 金额，不维护另一可写库存数量台账。源预算与派发数量不会因退货改写；库存唯一源仍 ACTIVE 容器，缓存仍仅 syncStockFromContainers。kit 取消时，已拣待归还预占留到正常 PDA 实物返库，销售服务根据锁定的订单模型决定预占处理。

C2规格复审补充：销售退货receive、QA完成与putaway完成三处门控必须按task锁之后，对完整RTI `ORDER BY id FOR UPDATE`当前读，再分别计算expected−received、received−checked、checked−rejected−putaway。不能用普通MVCC SUM，也不能只给聚合字面追加锁而假定所有事实已当前读。两位数量转百分整数差值，无浮点残量且不clamp真实剩量；source→SR→RT→库存维度→容器→payment既有执行锁序不改。普通销售RT采用同一当前读可靠性修正，采购退货不经过此销售RT链。

### 销售取消与 PDA 首次拣货

销售取消仅对本次事务使用 `READ COMMITTED`。销售取消锁销售单后可能先读销售明细，PDA 首拣则持仓库任务锁提交拣货流水和容器锁。取消取得同一任务锁后，读取当时已提交的容器锁来决定是否待归还。已拣容器继续锁在原任务下，直到 PDA 扫码归还。取消继续用原库存维度与容器写锁顺序，连接池默认隔离级别不变。

### C2 散件取消的预占归还事实（2026-10-01品质复审）

套单取消/逐容器归还读取本任务、本容器的当前有效PICK明细，`COALESCE(scan_purpose,1)=1`沿用历史NULL拣货口径，CHECK与CANCEL_RETURN不计入；合法改单会调整或删除原PICK记录，后续读其当前值。数量按百分整数累加，不新增数量台账。任务、明细、商品、仓库、容器锁归属及ACTIVE状态必须闭合；缺PICK或待归还量大于本单预占显式409，不用min/cap借用其他单份额。

同一conn持SO→WT，先stock dimension再container锁，当前PICK与自身预占行用`FOR UPDATE`直接读取，不用等待前RR快照的SUM。取消批量读取任务/WTI/容器/PICK/预占；归还在已持own WT与container锁后当前读取own WTI，WT排他锁已经阻止同任务拣货/改单/取消，因此不反向等待另一任务的WTI。归还必须先精确释放本容器PICK份额，再解锁容器、记录实际归还量和同事务回执；来源/预占故障回滚不解锁，原key可重试，成功重放不再释放。

此修正不改原扫码条码/箱拆解流程。2026-10-02归还权限复审进一步明确：kit PDA散件归还的SO X只协调同单预占，授权沿`assertTaskScope`按当前WT仓库与真实设备绑定仓库；不要求仓库员工同时具有销售单头仓范围。SO→WT锁序不变，任务`FOR UPDATE`当前读之后、begin/replay之前先核范围与设备，业务当前WT再次核验。成功key重放也须通过当前范围/设备检查。真实设备事实来自`req.pda.warehouseId`，不能来自body；内部service可选参数默认null保持原调用兼容，实际kit HTTP始终由设备会话中间件透传。

一个成交组仍只用单仓，订单可由不同仓的成交组组成；销售建改、占释、派发、取消、删除与来源退货继续按原整单头仓/保存物料范围授权。PDA不决定销售单取消，直接取消销售WT仍`SALE_ORDER_CANCEL_REQUIRED`。ordinary与box路径原政策不改。旧失败夹具曾留下的错误预占须另按精确来源核对恢复，更新helper不会自动修旧锁。


### C2 窄只读回执范围（2026-10-02）

系统本人回执查询沿原 auth + `(user_id,request_key,action)` 匹配，不新增业务写权限或 PDA 设备闸门。`getScopedOperationRequestStatus` 的可选内部 `receiptContext` 记录实际命中 operation row 的 `matchedAction`，不添加公开 DTO 字段，不改变 exact→legacy/唯一候选规则。仅当实际匹配 action 和请求 action 都严格为 `scan-log.cancel-return` 或 `.当前resourceId`，且真实资源为 `warehouse_task`、来源 SO 为 kit-v1、实际 WT 为 sale_out，`assertReceiptScope` 按当前 WT 仓授权本人原归还回执；每次重读仍核当前用户范围，撤销任务仓授权返回403。

请求宽 prefix、action 尾部与资源ID不符、cancel-return-box、其他 WT/SO/SR/RT 动作保持原完整套单范围。合法第二仓的归还成功后可查询本人原结果，但整单详情仍可能403。派发、归还详情的只读 DTO 契约见 `docs/business-semantics.md`：均从原 persisted facts 批量投影，不增加第二份数量账或业务写锁，归还/派发/退款写链未改。

### 销售占库范围当前读与并发授信（2026-10-03）

`reserveStock` 的完整已保存物料范围查询使用 `FOR SHARE` 当前读，并固定走迁移086已有的 `idx_order_id(order_id)`，包含数量为零的历史行，普通单与套单均须在 `begin/replay` 之前校验头仓和全部物料仓。不能为了读范围在客户锁之前建立 RR 一致性快照：同客户第二单即使等待 `sale_customers FOR UPDATE`，旧快照仍会漏掉第一单刚提交的在途授信占用。顺序仍为销售单锁 → 物料范围当前读 → 回执 → revision/状态 → 客户锁 → 授信读取 → 旧履约维度 → 库存锁；不把客户锁移到销售单锁之前。

占库预览返回订单与全部物料行的摘要 `reserveFingerprint`。小满确认时提交原值 `expectedReserveFingerprint`，套单同时提交商业版本。正式占库在订单锁及原授信检查内、计算预占之前比对摘要，变化时返回 `409 SALE_RESERVATION_PREVIEW_CONFLICT`，该请求没有库存写入。当前授权通过的同键成功重放仍返回原回执。原预览缺少摘要的小满任务需重新试算；已有 ERP 客户端可沿原请求契约。回归走 `smoke:atp`。

既有 `smoke:fulfillment-credit` 以两个真实 RR 连接控制交错，同客户两单各 10、额度 15，第一单持客户锁时第二单发起同客户锁查询，第一单提交后第二单必须 `409 CREDIT_LIMIT_EXCEEDED` 且保持草稿。此修正不改授信计算、超额放行政策、全局隔离级别、商品/仓库范围或回执/revision先后语义。真实测试库的本地红绿、窄兼容与锁序结果仅证明本地事务行为，生产状态及整批最终回归须独立核实。

只加当前读仍不足：优化器会为双仓物料范围选择迁移195的覆盖索引 `(order_id,product_id,warehouse_id)`。第二单持范围 gap S 等客户 X 时，前单的合法占库改仓需在这个可变仓索引上插入，形成真实死锁。`FORCE INDEX (idx_order_id)` 保留当前读与原锁序，同时避免范围锁落在改仓的索引插入路径；代价是该范围查询按稳定 order_id 索引回表读取仓库列。未把客户锁提前到范围/重放之前，也不捕获、重试或吞掉死锁。依赖已有086索引，本轮不新增迁移，不据本地 schema 核验声称生产索引已核。

`smoke:fulfillment-credit` 仍经现有 Tests CI 回归入口，顺序执行原字节 `fulfillment-credit-concurrency.smoke.test.js` 和新增 `fulfillment-credit-warehouse-concurrency.smoke.test.js`。新增真实 reserveStock 双连接用相邻普通单各10、额度15，首单一行合法改到第二仓，次单同商品两仓各5；用查询信号控制交错，无偶发 sleep，核第二单准确授信拒绝、当前真实查询 EXPLAIN 为 order-only 索引、首单实际行仓/预占写回、原键重放不重复执行、撤销目标仓范围后同键403。finally正常取消精确自有订单、核有效预占0、停用本轮主档并关闭pool，保留交易事实。新回归在原覆盖索引当前读自然红（ER_LOCK_DEADLOCK）后修绿；专属进程内去掉hint与退回普通SELECT两种来源变异分别真实暴露死锁和旧快照超授信，不把变异结果称产品新故障。

## PDA 退货、盘点与包裹授权顺序（2026-10-06）

退货收货、质检、上架，以及盘点扫码，先按既有业务锁顺序读取当前任务/盘点单，核当前用户仓库范围与非空设备仓，再 begin/replay 原操作回执；合法同键重放仍返回原结果，状态检查保持在回放之后。会话缺少作业仓时必须拒绝作业。退货 PDA 队列也核设备仓属于当前用户范围，并只查询该设备仓。

PDA 新建包裹必须同时满足用户范围和设备仓与任务仓相同。包裹任务列表和条码详情在查询商品与打印详情前核任务仓库范围；无明确归属仓的包裹任务不对限仓用户放行。没有改动数量、状态迁移、预占、资金与凭证政策。回归及设备/实物验证边界见 `docs/security-scope-remediation-2026-10-06.md`。


### 销售改单中的跨层减量与归还确认

部分归还要把原箱中待退数量拆到同一任务锁定的新箱，总库存不变。拆出与拆入两笔流水均使用已锁定商品和仓库的当前结余作为前后量。确认改单事务早先读到的快照可能遗漏刚提交的其他上架，不能用于拆分留痕。双连接回归在 `tests/audit-inventory.smoke.test.js`。

申请减量时，在同一事务内释放未拣部分的原单预占。实拣部分按本任务和明细的有效 PICK 流水分配到原容器。容器当前实存可以大于实拣份额。拆分或确认时，先取得商品仓库维度锁，再锁容器。

确认归还或拆箱时，先锁原销售单，再核对仓库任务及原单预占。如果旧版待确认记录仍包含未释放的未拣量，只有单任务、未实发、目标数量、扫码数量和原单同商品同仓的预占流水能证明差额时，才在确认事务内释放。证据不一致时回滚，保留待处理记录。已完结历史单据不通过新请求自动重算。

### 商品仓库预占的只读解释（2026-10-04，R2）

`inventory.reservations.listReservations` 只解释指定商品与仓库，不写库存、缓存、预占或绑定。先核仓库范围，再在同一连接显式开启 REPEATABLE READ 的只读一致性快照；真实角色权限、摘要、可见来源 count/page、精确绑定及采购汇总都在该快照内读取，失败回滚，完成释放连接。复用 `getStockProjection(lock:false)` 与 `getExpectedStock(lock:false)`，不请求业务行锁。

实物在库是未删 ACTIVE 容器的 remaining_qty 合计；查询不按库位过滤，因此页面说明不把 ACTIVE 等同于“全部已上架”。列表在库仍是 inventory_stock.quantity 缓存，已预占仍是该维度 reserved；列表可用仍为 max(0,缓存在库−reserved)。含预计可承诺为 max(0,ACTIVE余量＋totalExpected−reserved)，预计绑定不再重复扣除。预计采购沿状态2/5，扣除未删、未取消收货任务的已上架量。当前可拣参考沿同仓 ACTIVE、正余量且未被任务锁定的容器，不能解释为某张单可直接发货。

有效预占仅 status=1，有效预计绑定仅 released_at IS NULL；缓存/事实、reserved/有效预占、全部绑定/当前预计池绑定三个差额保留两位原值，不截零掩盖异常。expectedStock.items 只含可继续绑定的供给，不能当完整追溯来源；本接口另批量读原始有效绑定，覆盖已占满及异常采购来源。无行身份的预占只能按销售来源单汇总，精确销售行与采购行只取绑定的实际关联。

### R9 重复销售创建的原请求保护（2026-10-04）

来源读取是同连接只读 RR，不复制预占、预计绑定、库存或发货事实。重复开单仍用原 sale.create 载荷指纹动作和既有创建事务；本批未改库存/预占/资金写链，也没有迁移。来源草稿首次保存固定原body/key/account/endpoint，未知/network/5xx不轮换键或允许另一份payload；手动重试只认新鲜not_found、原完整载荷、7天TTL内及当前创建权。重挂仅持查询身份、超期或残缺只核结果/人工处理。正常ACK核安全新单ID，恢复核 sale_order/resourceId===data.id，不能把来源旧单或当前量当创建成功。窄opt-in未执行证据只在首发新事务业务4xx、成功rollback且提交未开始后附加；pending/回放冲突/提交阶段未知不得声明未执行。真实数据库并发、事务回滚与库存后续链仍待总验收。

本人普通 sale.create 成功回执按当前原单完整头/物料仓范围核对，动作/资源不匹配及缺原资源 failclosed；not_found/pending 不据当前库存推断成功。撤创建权后的独立本人核对页只查询原记录，不自动重试或读取来源，新建与库存写权限不扩大。

### 独立报废执行的资源回执（2026-10-04，R10第一段）

报废执行必须原稳定键，action为disposal.dispose.<原单ID>、resourceType为inventory_disposal；读取并锁原头、核当前仓范围后才beginResourceOperationRequest。成功原键在终态拒绝前重放原DTO，回放按同conn当前共享读核真实operation_requests资源metadata与原头，避免早期RR快照漏首笔提交；不据status4或当前金额造成功。初发核完整原明细当前读且全部3，先原头→按商品ID排序的stock维度→原引擎容器扣减。原库存日志、报废台账VALUES?非空批量、CAS、disposed_at和回执同conn一次commit，失败整笔rollback。仅本事务新建请求的业务4xx、尚未开始提交且rollback成功才附disposalNotExecuted；待处理中、回放冲突或提交/回滚未知均不声明未执行。

本人原回执查询只读核实际matchedAction、类型/原ID、完整DTO、原头存在与当前仓范围，不增加查看/执行权。宽请求前缀命中本域仍核领域；not_found/pending不读头或编造成功。写重试仍受当前执行权与范围，查询成功不授权写操作。此处仅离线代码/SQL边界模拟；MySQL真实锁、并发、回滚和查询性能待隔离验收。


### 采购退货/收货的原 PO 协调（2026-10-04，E1）

准确原 PO 是本批协调门：退货创建/关闭采购余量取 PO X；退货确认、取消、WT 实际出库按 PO S→PR X→WT→原维度/容器/账款；收货关闭沿 IT→准确 PO 升序 X→原库存，不改维度→容器规则。出库事务前只定位，事务内 WT 前仅当前头/明细锁读，锁后真实 WTI/PRI 才决定数量和原价。当前所有 WT 的已发/错归属异常会阻断取消；原物理归还未闭合只进入取消处理中，不能释放 PR 预算或宣称任务已终止。完成归还后员工再次确认取消，不自动重发。

真实无准确来源历史保持原入口，含 POI 却无准确 PO、跨 PO/商品来源待人工核对。原 ACTIVE remaining_qty、缓存同步、数量两位、原回执及一次同连接提交保持；没有新增库存账或供应商退款。离线 SQL stub 证明函数调用顺序/错误出口，不能证明数据库锁、死锁消除、实际实物或事务结果。

### 采购首次应付与后续重算

收货、上架或退货重算应付时仍按原采购单协调，先复核来源、实收、退货及金额。只有预查未见应付且金额大于零，才直接按 `UNIQUE(type, order_id)` 插入，避免并发操作不同采购单时先锁住同一空区间。若旧快照漏掉已存在的应付，唯一键冲突必须退回核对并回滚本次操作，不能覆盖原账。

已有应付时先按序锁对账主表，再锁应付并核实身份、金额精度、原投影和当前成员，按原单绝对金额更新同一行。保留首次账期、到期日及已付金额，金额变化重置确认，已关联对账单在同一事务刷新。零金额仍须当前读，原本无账时不建空账。原有应付归零时按原口径保留多付事实。

## 2026-10-05 H1：处理意图不是库存事实

不可变来源Q只表示员工确认的两位基本量处理意图，保存不读取onhand作可履约保证、不扣ACTIVE容器、不写缓存/预占/预计绑定，不产生目标或资金事实。基础预算严格 `Q−Σ(A−R)`；Q10/A6/E2且终结R4留下8，已执行2仍消耗来源。负量、缺量、串商品/仓/单位、E>A、R>A−E或总消耗>Q拒绝，不截0。ACTIVE link的最终E必须为空且R0；TERMINATED须有最终E及R=A−E。H1未接原业务实扣/归还证据，`actualExecutedQuantity=null`，有link仅“待核对”，不能按保存/审批/预占或目标状态说完成。

普通来源UUID与领域全局operation UUID永久保存完整身份/原响应；新建同事务一次提交，重放先核当前范围/启用主档/基本单位，仍返回原响应，不依赖operation_requests七天TTL。H1仅来源基础，不改变原库存引擎或无来源目标路径。277关联/转换/头marker只是未来结构，真实目标创建、解除与签认尚未接；离线SQL stub不证明MySQL并发/回滚/锁等待。

## 2026-10-05 H2：分配基本量与正常目标创建

来源关联只支持同商品、同仓的一条普通目标：意图1→普通销售、2→准确原 PO/POI 采购退货、3→报废。A 取原权威 hydrate/fold 后的基本量，两位数量和当前整数策略保持；客户录入箱数不直接记 A。新关联再核 active 商品/仓、当前基本单位，PR 原采购明细单位须与来源相同，原价及真实剩余可退量仍由原同 conn PO X/POI 校验决定。原无源 PR/报废不新增这些主档规则。来源 X 串行化本域分配，当前 link 预算严格 Q−Σ(A−R)，超额拒绝，不截零。

目标/link/头 marker/永久结果共原一次提交，销售沿原 commitFulfillment 与提交后通知；没有新增预占、容器扣量、预计绑定、发货、退款或会计事实。当前 E 仍未接 H3 原业务事实，保存/审批不能称实物完成。H3 行保护、H4 终结解除及 H5 签认尚待后续批次；本批不做这些行为。离线真实函数模拟和反向守卫不证明数据库并发或设备现场结果。


## 2026-10-05 H3：目标保护不引入来源锁

关联目标原写沿原头 X 后 link 主键 S，禁读/锁 source。特别是 reserve 客户 X 前不增加普通来源 SELECT，避免建立旧 RR 视图；锁序仍由原客户/库存维度/容器链负责。新 reserve/release/dispatch/ship 当前 sole 行必须准确历史 line/SKU/仓/基本单位且 quantity=A，同仓正常操作保留。partial cancel 结案合法缩行/删行保留，原 ACK 先于新实发当前行核对；不能将现行缺行当 E0。

linked ship 固定事务前任务身份，SO→WT 锁后重核同一 SO/task/link；新实发才当前读 SOI/WTI 并重建原库存动作上下文，源 Q 非库存承诺，原 moveStock/应收/回执/提交不增次数。删除门只作非锁保守归还事实检查，不新增 WT 反向锁，也不声称 RR 普通读是当前快照。实际 E 全历史任务/流水核对与终结解除留 H4，未由本批另算或按单头猜成功。

H3新 linked dispatch 在成功回放后、原余量选择前作完整 SOI 当前 S 读与固定身份/精确 A 校验，不能由 eligible 行集代替全明细。没有新增 source 读/锁或库存动作，非法额外行在新 WT/派发累加/commit 前拒绝；NULL marker 原路径不增加查询。

## 2026-10-05 H4：全历史执行证明与永久释放

执行 provider 在 caller conn 独立批读全历史 WT/WTI、库存日志、locked_by_task_id 容器（不限 ACTIVE/未删）与 packages，不新增 WT/WTI/容器/箱锁，也不调用原 pool 详情。日志候选是 typed warehouse_task/refId、typed sale_task/refId 或准确任务单号；不得裸数字跨域或先按正确 SKU/仓/move 过滤脏候选。候选再完整核 move8/type2/warehouse_task id/no/sale_task id/SKU/仓/正合法量，按 logID 去重且 sum=WT7 实发 picked；PR 同样沿 sale_task，准确 PRI→POI→PO。报废核 move13 与准确 disposal 台账。180天 TTL 缺证据待核对，本批未扩 retention。

解除自有下一 RC 事务沿 source X→适用的准确 PO S→目标头 X→link X，普通目标原写仍不反锁 source。原永久 ACK 先于新 revision/预算/现场事实；仅新操作共享 provider 证明终结与全归还，再 absolute R=A−E 与 revision CAS，同连接冻结 version1 完整身份/执行/归还证据和响应后一次提交。link/source/永久结果任一步失败全回滚。TERMINATED 从冻结字段重算，不因当前日志过期释放第二次，不把当前主档停用/删除/单位改变当历史 E0；当前范围和目标身份仍需合法。

原 return-out ready 在成功键回放之后，仅新 purchase_return/sale_return_out 允许2→6，6/7/8 等新键不能复活；终态原键仍返回最初 taskId/status。原普通 ready、实发、库存缓存同步与 picked 保留语义不变。此处只证明离线函数和事务模型，真实 MySQL RC/锁等待/并发、归还扫码和设备现场仍待隔离验收；279 未执行。

H4 规格窄修的 SO4 终结还必须 E>0，不能用当前销售行或取消 WT8 的 picked 代替缺失实扣。legacy 管理验证在本源 X 后只批读整个转换的不可变来源身份/原响应及成功原操作，不对其他来源加 S/X，也不读其预算/当前 revision 作原1比较；未新增 WT/物理锁、库存扣减或 H5 写入。缺完整转换身份在永久解除占位前拒绝，失败保原额度。

H4 质量 PR 窄修把准确采购退货任务的显式 NULL 销售指针、取消头4的 E0 门同时用于 live facts 和冻结 evidence 的 evaluate；冻结 PR3 实发证明不能改成 PR4 后继续当合法 ACK。不会按当前 PRI 推 E、改 picked 或增事实锁，也不改变原 PR3 全量执行/R0 和正常无 WT 强证明。缺字段/串域/已发取消组合保原额度并待核对，真实 MySQL 与现场仍另验。

## 2026-10-05 H5：整单签认的原子意图边界

旧头 X 和全部原行 X 固定快照，当前范围及原 creator 自批门先于永久 UUID 回放；只有显式 allow_self_approve=1可自签，role1不自动豁免。来源批插、准确ID回读、转换及全来源原响应、永久 operation completeConversion 同一个签认自有 conn 一次 commit；任一步失败全 rollback，原头/行/批准/updated_at一字不写。UUID 全域 action/actor/key/full canonical payload/resource严格匹配，不依赖7天通用回执TTL、不据当前头状态猜success。原转换 DTO 每源revision固定1，后续预算/关联变化不改原ACK。

保存前有限父 S 仅准确 actor/warehouse/排序product，满足277真实 FK；不锁 WT/容器/箱、不新建库存账，不用当前 active/master unit 重解释历史基本量。只读 RR 本人核对使用普通同快照 SELECT；POST持旧头X的回放只核当前 head/conversion与不可变来源身份，不锁其他来源。原 dispose 成功 ACK 仍先行，新执行再检查已转换，拒绝进入 dimension/容器/流水。277未执行/未改；本域严格VM证明代码和事务边界，真实MySQL锁等待、隐式FK与并发仍待验收。

### 原采购退货与待收供应商退款门（F1）

原 PR confirm/cancel 在准确 PO S→PR X→PRI/POI 当前锁读后，以首个普通查询核本 PR 的 allocation；所有本域写同样持 PR X 到提交，所以该有限 RR 首读可读共同门内已提交状态。reserved 要求先收到或取消退款，不能先推进 PR/创建 WT/改账款；不加 allocation/peer RF 锁，不与 F1 的 AP→allocation 顺序反向。准确 PO 为 NULL 的原历史链跳过新域查询。

RF 草稿不阻断原 PR；已收历史允许原合法未发 PR 后续动作，原事件提示财务核对，不回退资金/AP、不替代原库存取消/实物归还门。F1 零库存、容器、预占、入账写。永久原结果与当前授权/来源证据同连接核对，不能凭当前 PR/RF 显示状态合成成功。离线锁/事务夹具只是代码证据，未验证真实 MySQL 等锁、隐式 FK 或资金/库存并发。


### 供应商退款 F2：回款原子边界与原 PR 后续

真实 IN、原 AP paid 减少、received allocation、对账/往来/专用事件和永久固定回执在同一个收到 conn 一次 commit；任何资金、余额、AP、allocation、statement、ledger、事件、RF 或 operation 写失败整笔 rollback。自有入口下一事务 RC；借用入口不管理事务，由外层提交后才尝试凭证边界。原 receipt/entry/OUT、stock/container/reservation、处理来源 E/R 不写；不得负付款、旧 REFUND 事件或据最近 ledger 猜金额。

F1 原 PR 门仍拒 reserved；received 后原合法未发 PR 可取消，原退款资金/AP 不撤销，保留财务核对提示。新回款准确 PO S→PR X→本 RF X 序列化原 PR/退款，不锁 peer RF，不 AP 后追锁另一付款账户。本人/内部原成功回放核真正唯一 IN 和固定原身份，不能用当前 RF3 或 UI 状态代替执行证明。离线 rollback/锁模型未证明真实 MySQL 事务、隐式 FK、等锁或实际回款。

### 供应商退款 F3 的事实边界

F3 来源证明与会计收尾不写库存、容器、预占、处理来源 E/R、原付款/receipt/OUT 或原 PR数量。收到后 accounting 批量只读证明用准确旧行价量、全分配、原 OUT/新 IN 和永久收到身份，不通过当前 PR草稿状态或 AP剩余额度重新解释已经发生的钱。新会计事务仅账套 X、原会计表与 RF核对 metadata；结账不增加 PR/RF/WT/物理锁，禁止反锁原执行链。

测试为严格同连接 SQL/事务模型，未执行 MySQL、DDL、仓库业务或真实回款；不能把模型 rollback/锁顺序断言写成真实数据库并发验收。

### F4 供应商退款补录的事务与幂等

仅新 supplier_refund：申请 INSERT/重复键核对在预核公司/用户锁释放后，业务执行锁序 application X→company X→当前 actor/role/scope→PO S→PR X→RF X，批准期关闭/撤写权拒绝在 PO 前。内部准确 locator/完整 RF snapshot 前置核对后借用 F2 同conn，无内层 SET/BEGIN/COMMIT/ROLLBACK/release；收到、AP、资金/往来/专用事件、永久操作和申请 executed 一次提交，任何失败整体回滚。后提交 F3 单笔证明/保存与申请 metadata 不持同一公司/申请反向锁。

完整 UUID/key/action/actor/body64hash/source proof 是永久身份，申请16位指纹为附加项。显式补录原因同原申请一致，普通同原键省略 controls 只能回查原申请，不能绕过 pending 去收到；unknown 本人 GET 只查不 POST。所有本申请 FAT 必须唯一，错误类型/其他 RF 不能由先滤 biz6 隐藏；有效 override与backfillID成对绑定原批准申请。已执行原ACK保持最初 DTO，后续闭期/零分/保存失败不重收资金。库存/容器/预占/处理 E/R 无任何新写，真实数据库锁与事务仍待隔离验证。

F4 共享来源与已执行回放均以全部申请资金集合核唯一，批读不逐申请查，不新增资金/物理锁或 source 写；错误类型或另一 RF 的额外资金保持待核对，禁止靠零分投影或已执行状态放过。专项只读/回放反例继续断言原资金、AP、凭证及期间不被误改。

F4 后提交凭证的种类读取与状态保存失败隔离在业务 commit/release 之后，只呈现 pending；不重收、重写现金/AP、永久 ACK 或执行痕迹，不改变库存或业务事务锁序。自动重试单笔失败不停止整轮，后续旧核销不生成新资金事实。此边界仅源码/有限离线事务模型证明，实际 MySQL 锁/FK/期间仍未验证。

### F5/F6 退款UI不改变库存事实

RF确认仅冻结退款本体/精确付款分配，不出入库；实际receive现金/AP与实物采购退货分别沿原后端事务。前端POST必须先持久完整canonical请求并读回，用原UUID/key/method/path/action/date和准确来源，unknown不得重新发送、换key、改日期或从当前UI猜原body。收到成功最小ACK与当前凭证proof分开，前者先持久confirmed，刷新失败/owner活动变化/清理失败保原confirmed阻断；auth-only本人GET不加载库存、来源或价款。恢复仅说明原结果，不证明真实MySQL事务/资金/会计/实物验收。

### 2026-09-26 容器拆分纳入资源级幂等（任务 4 续）

容器拆分（`POST /api/inventory/containers/:id/split`）是真实库存写——扣减源容器余量、新建塑料盒、写库存流水——但一直是同域里唯一**没有稳定请求键、也没有幂等回执**的写入口（同域的移库/出库早已带上）。PDA 在弱网下连点或自动重试，同一个拆分请求会真的执行两次：源容器被扣两次、凭空多出一个盒子，而现场只看到「拆分成功」。

现按第 11 条的既有形态接入：前端复用 `frontend/src/lib/requestKey.ts` 的稳定键，后端 action 为 **`inventory.container.split.<源容器 id>`**、回执 `resource_type='inventory_container'` / `resource_id=源容器 id`，同键重放原样返回**同一份回执**（同一新盒条码与 ID），不再扣源容器、不再建盒、不再写流水；换新键照常执行（幂等是「同键去重」，不是「拆过一次就锁死」）；**电脑旧客户端不带键时 `enabled:false` 放行；PDA 必须稳定键并有有效绑定仓库**。回归 `tests/container-split-idempotency.smoke.test.js`（§A 首拆 / §B 同键重放 / §C 换键 / §D 无键 / §E 落库形态 / §F 范围撤销后的重放）。

注意该回归里「拆分前后库存总量不变」只守**守恒不变量**，不能当幂等证据：旧行为下它也照样通过（重复拆分只是把同一批货多切了一刀，总量仍守恒）；真正证伪旧行为的是源容器余量、子盒个数、流水条数与回执一致性那四条。

回放**先复核当前仓库范围**（2026-10-07 整合后的完整顺序）：`inventory.split.js` 先普通读探维度并核用户范围 → 锁商品/仓库维度 → `FOR UPDATE` 当前读源容器 → 核维度仍一致、当前用户范围与设备仓 → `beginResourceOperationRequest`。PDA 缺稳定键或非空正整数设备仓在事务前拒绝。先维度、后容器的锁序保持；等锁期间容器换仓不能继续沿用旧 RR 快照。命中成功回放后，`assertSplitReceipt` 用 `inventory_logs FOR SHARE` 当前读核原来源/目标、回执仓与当前用户范围/设备仓，再提交并返回原回执；不再次拆分或打印。本人独立回执 GET 使用普通读核原流水与回执仓，不继承写事务锁，也不依赖后来调拨的容器余量/状态。回执带新盒条码、容器 ID 与仓库，原键只能免去重复副作用，不能免去当前授权。回归 §F：范围内用户首拆 → 范围改为其它仓 → 同键回放 403 `WAREHOUSE_SCOPE_DENIED`，不含原新盒条码且库存/流水不变；离线 `tests/container-split-recovery.test.js` 另核 NULL 设备仓、锁后当前读与原回执恢复。

塑料盒放货/还原同样保留 PDA 身份：controller 透传 `isPda`，PDA 空/非法设备仓先拒绝，不能作为 PC 无设备上下文放行。`plastic-boxes.service.js` 在回放前先核目标盒范围；幂等锁等待后仅回放分支增加 `FOR SHARE` 当前读再核范围/设备仓。还原新请求复用维度锁之后已有的盒 `FOR UPDATE`，在任何库存写之前重新核范围/设备仓与已锁维度一致；变化即拒绝重扫，不追锁另一个维度。PC 原无设备上下文、正确 PDA、已完成原键回放均保留。离线反例与真实 HTTP/MySQL 验收边界见 `docs/security-scope-remediation-2026-10-06.md`。

塑料盒本人独立回执 GET 同样覆盖当前用户范围与 PDA 有效仓。精确/base action 在查询前核 PDA 票据，宽前缀实际命中 `plastic_box.fill/repack` 后补核；查询仍是本人 auth-only，不要求库存执行权限。`plastic-boxes.receipt.js` 只读核实际 action/resource、完整来源/目标 ID 与条码、商品及原双边 `container_split` 流水，还原目标另核新建来源、初始量与回执量；原操作仓由完整原流水确定，不能仅相信 response warehouse。当前用户范围与设备仓按原操作仓授权；之后容器调拨、清空或软删不否定原结果。不加库存锁、不写业务、不补打印；缺原身份或流水返回 409，保留原请求待人工核对。RF/disposal 等其它本人回执契约保持。

来源容器条码的回执身份按**来源 ID + 库中完整条码 + 原拆分流水**核对：PC 可合法拆分既有非数字条码，不能在首次成功后只因来源不匹配新造码格式而拒绝原键回放/本人查询。来源码必须非空且不超过 schema 64 字符；新目标 B 码格式、塑料盒 kind、资源 action、来源/目标分离、商品/原仓及两侧流水仍校验。此兼容只纠正显示码格式的过严假设，不免除身份、用户范围、设备仓或锁后当前读。

### 收货撤回的逐箱流水

撤回时先锁商品、库存维度和候选容器，在同一事务内按商品和箱号顺序计算。库存流水期初取锁定的 ACTIVE 容器合计。通过预占明细与逐单绑定核对后，仅扣除有效的预计绑定，以百分之一单位核对撤收后能否支撑现货预占。每批最多作废 500 个已核实的本仓条码，影响行数必须与候选数相等。未上架的箱子没有入库流水，也不产生反向扣库。

每个有在库实物变化的维度只同步一次库存缓存。类型 3 仅在 `RECEIPT_VOID` 和 `inbound_task` 同时成立时可进批量扣减流水。末笔结存必须等于作废后的 ACTIVE 合计。缺少已锁维度、作废行数不符、流水不闭合或写入失败均抛错并回滚，包括同事务内的打印、成本和应付处理。回归见 `smoke:inventory-pda-boundary` 的 §5 及 `test:security-scan-remediation`。

### 2026-09-27 在途异常了结后的撤回收货（任务 1 第三条路径）

`forceCloseInTransit`（`transfer.service.js`）把在途容器置 VOID 并清空 `transfer_order_id`，**不加库存、也不写 `inventory_logs`**——scanOut 时已从源仓扣减，货物按实际运输损耗核销。而撤回收货的候选集只查 ACTIVE/待上架/EMPTY 的容器，于是该容器同时脱离候选状态、摘掉在途标记，原有的在途 / 已不在任务仓 / 数量不等 / 任务锁四道守卫全部落空：撤回会把已核销的货当成「从未收货」作废并反冲采购应付，而源仓已扣、调拨单不会回退，账面既没有库存、也没有应付。

2026-09-27 的初版守卫改为按**该收货单名下全部未删除容器**（不只是撤回候选集）是否存在 `ref_type='transfer'` 流水判定，即上面的 ③ 号守卫（`inbound-tasks.void.js`）。判据取「流水」而不是「状态是不是 VOID」：普通作废（出库耗尽、人工核销）没有调拨流水，不会被误伤。该查询用 `FOR SHARE` 当前读，避免漏掉本事务快照建立后提交的新流水；候选集之外的容器本事务只共享锁其流水行、不再请求其容器行锁，与写方只构成单向等待，不成环。回归 `tests/inbound-void-transferred-container.smoke.test.js` §E（异常了结后撤回 409、应付/任务/流水均无副作用）/ §F（VOID 但无调拨流水 → 照常放行）。

现行实现包含永久标记及全部未删容器的共享读，见 [保留期与曾调拨事实](#2026-10-10保留期与曾调拨事实)。

同路径另修一处**阻塞缺陷**：`forceCloseInTransit` 的容器查询在 `SELECT` 列表里带了 `inventory_containers` 上并不存在的 `product_name` 列，任何调用都 500 `DB_COLUMN_MISMATCH`（scanOut/scanIn 用 `SELECT *`，取到 `undefined` 后靠 `|| ''` 兜成空串，所以一直没暴露）。该列在本函数内并未使用，已从 SELECT 移除。


### 收货创建的原键正文绑定（2026-10-10，本地源码）

新建尚无单据ID，`inbound.create` 以既有本人/requestKey/action唯一键串行，完整正文SHA256写入成功回执；同键同正文回原单，同键异正文409。创建头、来源行和事件与回执一起commit；回执写失败整体rollback，不得因响应丢失另建一张。重复键FOR SHARE及真实单据原仓核对保持，不追锁或重新占用采购来源。来源锁、两位数量/整数商品规则、只记录运费以及库存/应付/凭证/成本/打印不变。

沿既有operation_requests七天TTL；未知请求超过保留期不能把not_found当未创建，前端禁止重试并保留原体供人工核对。旧无键调用仍兼容，不能将其描述为幂等创建。完整创建域守卫沿 `npm run test:inbound-edit` 与 `npm run smoke:inbound-edit-owned`；真实五连接等锁、提交后代理丢响应、同键改正文与回执故障整回滚均在本批专属合成实例验，不向共享/生产写入。

## 2026-10-10：保留期与曾调拨事实

迁移 `285_container_transfer_history.sql` 增加 `inventory_containers.has_transfer_history`。真实调出、调入和在途异常了结在修改容器的同一事务中只置 1，日志清理不清除。旧数据依据当前在途标记、`inventory_logs.ref_type='transfer'`、`transfer_order_events` 中 SCAN_OUT/SCAN_IN 的 `containerId` 补齐；重复运行不清零，列形状不匹配明确失败。若流水、事件和在途证据都已丢失，不能重建未知历史，部署前须核对旧数据证据覆盖。

撤收要区分预占数据不一致和确有现货被占用。前者保留 `STOCK_RESERVATION_MISMATCH` 并提示核对明细及采购绑定，不建议直接释放。后者提示已上架库存仍支撑有效预占。两种情况均返回 409，收货、库存、预占明细和应付保持原状。

撤收保持付款、锁定、在途、移出本仓、数量及预占检查；库存维度仍先于容器锁。永久事实使用同任务全部未删容器的当前共享读，包含 VOID，旧调拨流水兼作兼容守卫；不只看撤回候选集。普通无调拨事实的合法撤收保持可用。

补打意图使用 `print.barcodeReprint.<recordId>` / `inbound.reprint.<taskId>`。请求键、操作人、完整规范化正文指纹绑定；新意图入队、事件和原回执同事务。当前权限及来源仓范围在重放前复核；原回执仓范围也复核。同键异正文返回 `PRINT_REPRINT_REQUEST_CONFLICT`，同键并发/重试回原任务，主动再补使用新键。按项目资源绑定约定，不同资源的 action 独立。回执查询同样校验当前权限、当前来源与原回执仓。沿用 operation_requests 的 7 天保留期，超期回执不能保证恢复；原键携带意图创建时间，回执清理后拒绝未知/过期原键重建，预留两分钟时间余量。当前容器/收货头/明细归属和VOID在回执重放及GET读取同样复核；收货来源补打按任务→容器锁序，不取库存维度。全局保留政策不变。

释放与重试先按任务定位来源，按 ID 顺序锁容器、箱子，再锁打印记录复核来源、用途和仓库。容器当前仓须落在授权范围内，与任务仓及已指定的 PDA 作业仓一致。打印记录按同仓、同来源和同用途串行处理。成功入队时，比本次任务更早且已被覆盖的待打印或失败记录置为 `status=3`、`dispatch_reason='superseded'`，保留原失败原因和领取证据。后继清理后也禁止释放、重试这些记录。无机或渲染失败不触发替代，保留期与清理范围不变。已丢失后继证据的历史记录不做推测性回填。

### 2026-10-10 销售调整与取消的只读交接资料

`warehouse-tasks.handoff.js` 只投影原因、实际申请人/时间、真实阶段与确认人/时间；改单按销售单 ID 和调整 ID 关联同事务变更，取消按销售单和具体任务关联。旧记录没有原因或确认事实时保持空值，前端显示“未记录”。仓库 DTO 不包含销售单价、金额、请求指纹或完整变更正文。任务详情先执行既有范围校验；销售批读还在 helper 内复核真实未删除任务的当前仓库范围，后续仅读可见任务，空范围返回空。部分发货取消后未发物料可能已删，不能由订单头、现存物料或传入任务摘要反推历史任务已授权；不逐行查询。

资料展示不执行库存写入。原执行期改单挂起守卫、拆箱确认、容器归还、库存维度锁先于容器锁，以及原收尾程序均保留；取消仍须完成实际拆箱/归还后才解除锁定并进入终态。申请已经保存不表示实物已归还。归还原键回放也不重复确认。

销售活动批读先核整条历史变更的实际任务/改单范围，再把可公开审计ID交给交接投影；交接helper也独立校验完整关联，覆盖波次与直接任务详情。A/B共享原因、跨仓改前值不可只凭A任务公开，也不能从交接表或旧事件摘要回流。A任务自身的申请/扫码/确认事实仍按实际可见任务展示；没有可公开原因时保持未记录。改单资料和确认事实须实际父销售与任务父销售一致，矛盾关联不投影，直接改单详情先409拒绝；已删任务不提供详情。实际任务删除、错单或范围撤销不由当前销售头可读兜底，空范围仍不读取资料。这个授权收紧只影响历史/交接读取，不新增审批、解锁或库存/财务操作。

## 2026-10-13 全数量规则：盘点建单与商品开关

带请求键的盘点创建先按本人和固定动作 `stockcheck.create.v2` 占用唯一键，原单、明细和成功回执一起提交。正常重试先核对同一仓库、同一单号和原经办人，再核对创建时的规范化内容，不按当前候选重建。内容包括仓库编号、盘点类型、范围、商品或库位清单、初始状态、来源与备注。仓库显示名不参与判断。规则变化后用新候选重复提交旧键应返回 `409 REQUEST_BODY_CONFLICT`，不能创建第二张盘点单。

先检查历史动作。旧版带摘要的动作只按相同摘要回放，绑定不明时不建新单。更早的裸动作没有摘要，按原单的类型、范围、备注与来源核对。按库位抽盘核对保存的库位清单，按商品抽盘核对实际明细。无法确认一致时保留原记录并查询原单。查询虽不要求原单仍在进行中，但始终要求本人仍在原仓授权内且有查看或创建权限。

桌面恢复通过 `stockcheck.create` 查询原键，同时传入仓库编号和 64 位请求摘要。请求参数完整、仓库可见且有查询权限时，支持此协议的服务返回 `stockcheckCreateVersion=2`。若旧分支命中多条，返回冲突。成功须核对单据、经办人及原内容。客户端不能凭旧接口的「未找到」重发。重试仍由创建事务的唯一键保证串行，且不得超过首次创建起七天的回执保留期，客户端预留两分钟时钟余量。

新建盘点单首次 ACTIVE 汇总仅用于发现候选 ID，不将其数量直接落库。建单事务使用 READ COMMITTED，候选商品升序 `FOR SHARE` 后再重读这些已锁 ID 的 ACTIVE 账面量，按当前商品规则逐项校验，策略锁保持到明细提交；候选读后出现的新 SKU 留待后续盘点。未锁商品不能混入第二次账面读；空集回滚单头。此路径不取得库存维度/容器锁，避免反向锁序，正常库存变化仍由盘点提交的账面漂移机制处理。商品关闭持排他锁并在 READ COMMITTED 只读检查依赖：若建单先持策略锁，关闭等建单提交后检查到小数明细并拒绝；若关闭已提交，建单锁后重读当前库存/策略，不写过时小数账面。既有盘点扫码重放事务问题不在本次修复范围。

### 2026-10-13 执行中补占的累计量与原结果边界

销售头锁、全部明细当前仓范围和原键回放沿原事务；状态1/6可推进2/6，状态3补占仍保持3。只对原行未占差额调用既有预占引擎，累计reserved_qty含已履行量，原需求与已派/已发不重置。取消/改单待确认任务才阻止补占，普通活动任务允许。锁等待后按锁定当前量复核，两个经办并发不能各补同一6件；回执写失败库存、累计量、状态一并回滚。实际合成MySQL已覆盖并发等待、两批实际软件流程、同一AR累计及邻单锁不变；软件打印确认不是实际出纸。共享引擎无第二批修改。

普通销售单在占库期直接改单、执行期发起申请和截停后确认时，分别核对整单各商品仓的累计已占减实发与有效预占。确认读取销售单头锁内的当前状态，不沿用申请时的结论。即使仓库汇总正确，单据有差额也拒绝改写。失败不新增成功回执，不改变已有挂起状态。完成过的同键请求先按当前权限校验并回放。用 `smoke:sale-adjustment` 验证整单和指定任务，以及核对后原键重试。

普通销售单分批发货后修改单个任务，改单落地和 PDA 实物归还完成时都按本行已发量加同单、同商品、同仓的活动预占重算累计量。未完成归还前仍按原规则保留待释放预占。补占预览和提交按相同维度核对，提交在销售头锁内复核。旧单累计量与预占账不一致时返回 `SALE_RESERVATION_LEDGER_MISMATCH`，保留原账待核。完结后仍占用库存的历史记录可按一致性检查 `active_reservation_state` 核对，不自动重建或释放。

普通销售整行移除时，未完成的实拣归还仍占用本单预占。`sale.pending-return-ledger.js` 供逐单审计、其他任务改单和 PDA 归还共用。只有销售行确已不存在、任务仍在本单本仓挂起、目标为零、原需求覆盖实拣、待还数量等于任务实拣和逐箱合计，且没有其他任务继续需要该商品时，才按整项待还量核对。部分箱已放回也要等同项处理完才释放。销售行还在时按累计已占减实发计算，不重复加待还量。两批均移除同一商品时，先核对全部待归还与有效预占，再仅释放办完的一批。任务、明细、容器归还记录或账本不符时保留现场状态和原有冲突响应，不能把归还量当作自动修账依据。

同仓同品分批作业时，PDA 归还前在原销售头锁和库存维度锁内核对销售行、已发实拣、各活动任务的新目标、各自未完成的待归还量、未派预占和库存预占缓存。未派预占不超过未派需求。共享预占只释放本项待归还量。两批都在归还时，先办完的一批不得提前释放另一批的份额。证据矛盾则整笔回滚，保留待归还与条码锁。旧版单任务跨层减量补释仍须证明原数量、单一任务、未发货、采购绑定及总账相符，不能套用共享分支推断超额。回归见 `tests/sale-adjustment.smoke.test.js`。

## 2026-10-13 第五批：重同步事务与调拨确认锁序

库存同步在汇总前一次共享锁读当前商品策略。单次锁定汇总同时取 ACTIVE 容器余量合计和最小值。仅整数商品多取一个非整数样本。数据库两位 DECIMAL 约束负责数量尺度。任何负余量返回 `INVALID_CONTAINER_BALANCE`，不允许仅整数商品的小数余量凑整，空维度仍按零同步。散件盒可以补货，初始量不作为现存上限。只改校验和读取方式，保留既有锁序、事务连接与库存缓存写入口。

预占缓存校正同时从当前范围内的库存缓存和有效预占明细找差异。只有在途预占、没有实物或缓存的维度也要核对。缺行时按零展示旧值，在商品与库存维度锁内按当前事实补齐。已释放、已履行明细不参与。空账本可归零，有效明细必须逐条为正且符合商品精度。总量合法但有负数、零或仅整数商品的非整数明细时，该维度的数量与预占缓存一起回滚。预占可以包含在途供应，不按现货封顶。此操作不修复账本或反推单据。仅在授权后执行。

`resyncStock` 的只读漂移结果仅选出候选维度；按商品/仓去重排序后，每维度借一个连接并显式事务，当前商品策略共享锁→既有库存维度排他锁→同连接重算 ACTIVE 容器数量及有效预占账→两缓存写前数量校验→共同提交。异常整体回滚并释放；rollback通信失败销毁此借用连接，不把未结束事务归池。空事实归零，不依据旧缓存或扫描时总量写回，不改成本。真实合成双连接已复现修前旧值覆盖并验证修后等待、回滚及多仓范围；断线销毁分支只有离线守卫，不能泛称所有故障场景实库通过。

调拨confirm锁本单头后，将合并SKU源仓维度排序；先批量取得全部当前商品策略锁，再按商品/仓调用原lockStockDimension，之后保留原可用量及错误次序。不升级成本锁、不改变confirm仅推进1→2/事件/履约、不宣称实物已扣。反向SKU两真实确认修后成功，修前本实例被inventory_stock PRIMARY supremum提前串行，未建立ABBA、未观测1213；排序合同修复不能当作既有生产死锁证据。守卫分别接原test:confirmed-audit、test:qty-precision与test:inventory-lock-order。

## 2026-10-14 INV09：改单归还目标

confirmContainerReturn仍按既有维度→容器锁序，锁后复核当前容器ACTIVE、未删、同任务/同商品/同仓及实际量与待归还记录一致。原库位非NULL仍必须扫回原位，保留历史原位停用时归还的旧规则；原库位NULL则必须提供安全正整数target，当前锁读核目标实际同仓、启用、未删，所有拒绝先于解锁/释放预占。真实部分归还仅释放应归还的量，其余任务占用保持；重复已确认结果沿原合同。已验失败注入点在return-record UPDATE之后、finalizer之前，只证明当时容器解锁/库位/归还状态回滚，未证明finalizer后全部预占/PICK/任务写回滚。engine/route及数量精度、容器唯一事实不改。新守卫在test:confirmed-audit；实际函数MySQL修前两反例/修后9场景，不宣称HTTP或设备验收。
# 2026-10-14 云端第七批：短装余量与全局默认写

结束本次收货任务只终止该任务继续收货，不取消采购剩余。保留原POI.quantity/IT ordered_qty历史；closed_reason=short_close的有效任务分配只计received_qty，其他非取消任务仍计ordered_qty。可新建量按原采购量减所有有效分配，同一原PO/POI门及RC当前读串行创建，避免两个后续任务各吃同一余量；已实收、待上架、已上架、预计绑定不因短装释放。进度以原采购量为分母，不能把100原任务加80续批算180原需。

明确“结束剩余采购”复用原PO.closeRemaining及原状态机/在途、上架、已实收和预计销售占用检查；资源action=purchase.closeRemaining.<id>，成功写入、原回执同事务，scope先于重放。已有inbound.closeReceiving.<id>恢复保持；本人查询对两个领域success/pending/not_found及可证明旧bare动作均核原资源当前scope，不新增VIEW或通用TTL/匹配规则。

短结任务撤回若恢复原ordered会与后续有效分配超过原POI，则409 INBOUND_SHORT_RECEIPT_FOLLOWUP_EXISTS；不能静默改原计划/截量或取消后续实际实物。显式结束剩余的PO不能经撤回自动重开。该门在原IT→PO门后、库存写之前以RC普通当前读核其它分配，不反向锁其它任务。其余实收来源、上架缓存/成本/AP、原位/调拨永久事实守卫保持。

仓0默认策略是全局业务配置：保留原动作权限，再核本次真实不限仓；正仓仍原scope，读取与默认继承保持。只改代码和合成授权测试，不能把调用方body/旧JWT自报范围当当前授权，也不改真实账号权限。

### 2026-11-12 单容器追溯的数量方向

单容器流水读取按原日志仓授权。批次追溯与容器抽屉共用前端容器流水适配，在展示前将 type=2 的正数量转为负，已带负号的出库和容器调整有符号数量按原值展示。后端响应、库存流水和实物余额保持原值。

### 库龄、滞销、盘点分档和成本对账

存放报表按本仓 ACTIVE 未删且余量为正的条码统计。分组键仍是 `0-30`、`30-60`、`60-90`、`90+`，依次表示 0 至 29、30 至 59、60 至 89、90 天及以上。同一商品在多个仓库同档只计一个 SKU，跨档可以分别计入。数量按商品基本单位分别返回，大小写不合并。空组数量为零，同档多单位或缺单位时没有可相加的总量。金额按该档全部商品汇总，单列按零估值的商品种数。总行数是匹配的商品仓数，不能直接累加各档种数。

同一请求的分组、明细、商品仓总数和最后出库共用只读快照，明细沿用首条 SQL 的北京时间日期。先按估值和商品仓编号分页，再用现有 `idx_inv_logs_dim` 逐个读取本页商品仓最新一笔出库时间。保留索引完整倒序，避免把同一商品仓的历史流水全部排序。滞销天数须为正整数，访问范围和仓库条件同时生效。回归见 `test:confirmed-audit`、`test:security-scan-remediation` 和 `smoke:warehouse-masterdata`。

普通分页单次最多 500 行。桌面连续读取可指定 `readMode=snapshot`，在一次只读事务里固定完整分组、商品仓总数和排在前 5,000 的明细。每次仍只返回请求的页，续页携带 `snapshotId`。重新校验当前账号、PDA 设备和会话、有效仓库、筛选和批大小，失效、越界或不匹配返回 409，须重新查询。结果超过展示上限时保留完整总数。快照不占数据库连接，按 500 行分块，120 秒后失效。库龄和采购预览共用容量管理代码，分开存储与计量。库龄每进程最多同时构建 3 份、每账号 2 份，缓存上限为 8 份、每账号 2 份、共 20,000 行和 16 MiB。回归见 `test:confirmed-audit` 与 `smoke:warehouse-masterdata`。

存放时长自容器入当前仓起算，调拨及拆分重置。滞销报表与处置建议按商品与仓库判断，纳入有库存但从未出库的商品；有出库记录时，最近一次本仓出库距今超过阈值才纳入。两处按 MySQL 会话的北京时间日历天计算。分档按选定金额排序后的累计占比计算，A ≤ 80%，80% < B ≤ 95%，C > 95%；仅一条有金额的商品累计为 100%，归 C。盘点频率与单次上限读取当前生效规则。

成本对账按商品和仓库分别展示，只读返回该行仓库名称，库存容器与账面缓存的比较仍基于同一商品和仓库。名称缺失时以仓库 ID 识别该行。

成本对账仍需报表查看权限。另有库存查看权限时才在同一只读快照内对比 `inventory_stock.reserved` 与有效预占账本，覆盖有账无缓存、无账有缓存、无现货的在途预占，按预占缓存减有效账计算，不返回来源单。两类差异各按绝对数量差降序，同名同差按商品、仓库编号排序。分别最多预览 200 行。原 `ok`、`allDriftedCount`、`allDiffValue` 仍只表示全部实物，展示行的 `driftedCount` 和 `totalDiffValue` 保持原范围，估值先按行到分再合计，预占不参与估值。新增 `reservedDriftedCount` 为全部预占差异数，`affectedDimensions` 按两类全部差异的商品与仓库组合去重，`allConsistent` 为两类均相符。只有报表权限时不返回这些扩展字段。

预览查询将容器视角和无容器的非零缓存用 `UNION ALL` 合并，先计完整匹配数，再按数量差绝对值、与前端相同的 UTF-16 商品名顺序和商品、仓库编号取前 200 行。超出预览的所有实物差异仍交给服务端计算完整估值与去重数。库存一致性检查及定时核对继续读取全量，校正另按差异筛选。空范围、同名、多仓、孤立负缓存与 205 项差异由 `smoke:dashboard-sales-v2` 对照全量逐行验证。

通过报表发起的校正使用 `reviewVersion` 确认账号、角色、设备、完整有效仓库范围与已核对的数量。实物取全部有差异的商品、仓库、账面量和容器总量，含预览外的行。有库存查看权限时另取全部预占差异，无权限时版本不含预占信息。版本不代表操作权限。带版本的请求重验报表权限，格式错误返回 400 `INVENTORY_REVIEW_VERSION_INVALID`，差异、仓库范围或查看口径变更返回 409 `INVENTORY_REVIEW_CHANGED`，均在第一笔校正事务前拒绝。旧调用未携带该字段时保留原校正方式。比较通过后仍按每组锁下的实时事实重算，不能拿报告里的旧数覆盖当前账面。

校正仍需库存调整权限。先在同一只读快照内查两类候选，只读取实物有差的行，省去商品资料与估值，释放只读连接后再按前述规则逐组加锁、重算和提交。回执的 `fixed` 和 `reservedFixed` 分别计数，两项都为零才提示无需校正。成功计数描述本轮复核的候选，不能替代校正后的再次核对。专项覆盖 `test:confirmed-audit`、`smoke:warehouse-masterdata` 和 `smoke:dashboard-sales-v2`。

### 库存初始化导入的批次回执

期初落账按商品升序锁定库存维度后，以当前锁读取得本仓该商品全部未删 ACTIVE 容器余量，作为本次流水前量。前量读取与缓存重算共用同一套锁定汇总、非负及精度校验。读取前量本身不写缓存，历史缓存偏差不计作本批出入。同步后的结余减去实物前量必须等于本批新标总量加上核实依据内逐箱净变化，否则返回 409 `STOCK_INIT_BALANCE_MISMATCH` 并回滚本次落账。首次查询回执时的事务快照可能早于并发采购上架。已经提交的采购入库只进入前量，期初变动量仅为本批对账后的净变化。回放原键不重记。实库回归见 `tests/inventory-pda-boundary.smoke.test.js` 第 7 节，覆盖无并发和同仓同商品在期初领取原键后完成另一笔上架。

操作者和请求标识共同确定原批次，文件 SHA-256 绑定原正文，状态只返回操作者自己的批次。旧客户端没带请求标识时用该操作者下的文件摘要建立稳定身份，同一文件视为继续原批次。批次冻结当时覆盖的文件仓库，查询和重试先复核当前授权。范围扩大后原批次仍按原仓库执行。

逐行库存、流水、成功标记和批次成功数同事务，未改动库存的合法行也有成功回执。重试跳过这些行，只补未成功的行。系统保留失败摘要和已完成数供状态查询，单行失败后的错误记录不会覆盖另一个连接已提交的成功回执。第 298 项数据库迁移新增持久回执，300 记录完成行的实际商品和仓库。在库存维度锁内，如果同批次有更晚的同维度成功行，较早的失败行重试时只登记已处理，库存保持当前值。错误摘要按 Unicode 字符数限制。旧批次和旧库存流水保持原貌。

期初导入的工作表行号和续传标识各自独立。只有整行空白才跳过。有仓库或数量却缺商品编码时，混合文件按原表行号报错并计入总行数，其他合法行继续暂存。全部缺编码时明确指出首个错误行，不开批次。CSV 的编码与数量使用经过预算检查的原始文本，`0001` 与 `1` 分别核对，空白数量不能代替明确填写的零。下载的库存模板把商品编码列设为文本。已在其他工具中转为数值的编码，需先核对原始文件，系统无法猜回丢失的前导零。

收到同一份文件时，旧版已经分配的行标识继续使用。仅为旧版漏掉的非空行在原编号之后分配标识。只有原文件摘要相同、原仓库范围仍获授权、记录行数对应新旧解析结果之一时才允许续传。续传在处理首行之前同步总行数，旧版把纯空白行登记为失败时，仅解除该行的失败提示。进度包含补报的错误，按文件原行号列出。数字编码 0 与文本编码 `0` 同样处理。同商品同仓多行按文件次序判断哪一行更晚，补充分配的标识大小不决定顺序。既有成功回执和已经暂存、核实或落账的数量不会被自动重写。旧文件曾混用数字编码、空白数量时，应核对原待核清单。

定向回归收录在现有安全审查测试，验证第二行断连后的进度、同键异内容、范围撤销和中途正常出库后原文件续传。真实数据库验证须使用本批独立实例。 `tests/stock-import-retry.test.js` 与 `tests/security-import-budget.test.js` 另覆盖原始编码、缺编码、空行、零数量和旧版行标识。

## ABC 分档重算

手工重算和排程共用同一事务。先核本次仓库范围，再锁定有效仓库档案，同仓的下一次重算等待前一次提交后再取数。库存占用只读本仓有效 ACTIVE 容器的剩余量。出库消耗只读统计起点（北京时间当天零点向前推指定天数）到当前的有效已出库销售任务，按已拣数量乘当前平均成本，平均成本为零或缺失时回退成本价。两种口径均不改库存、预占或账款。

手工重算前用 `GET /stockcheck/abc/basis` 查询有权查看的有效仓库。版本由仓库编号、整仓记录数和自增行号的十进制总和组成。该表正式发布路径整仓删除后插入，相同条数的重算也会更新行号。提交 `expectedVersion` 时先锁仓，再从当前结果读取版本。冲突在删除旧分档前返回 `409 ABC_RESULTS_CHANGED`，参数格式无效直接拒绝。自动排程和未带版本的旧请求沿用既有接口。

只给正指标商品分档。用 MySQL DECIMAL 原始乘积汇总，同值按商品 ID 升序累计。累计占比 ≤80% 属 A，超出 80% 且 ≤95% 属 B，余下属 C。先比较再按表字段精度保存。整仓替换按 500 行分批核对实写条数并共用同一计算时刻。有效空结果清除旧分档，无效参数、停用仓、写入不足或其他失败均不能留下部分结果。

## 按档位或库区建单

HTTP 创建只接收全盘和抽盘两种类型。携带抽盘范围时不可隐式全盘，商品与库位两种选择不能混用。调度和手工按档抽盘在建单事务内对有效仓库、对应规则取共享锁，使用当前分档、到期情况和单批上限验证目标商品。按库区抽盘复核该库区或货架实际涉及的商品，账面仍按这些商品在本仓的口径计算。指定库位抽盘仍以所选库位为准。

已成功的幂等重试先核原单。新创建时，只要选中的一项已失效或在商品策略复核时失去在库余额，就返回 409 `STOCKCHECK_CANDIDATES_CHANGED`，不悄悄缩减范围。调度发现刚停用的档位时回滚本轮待处理记录，重新启用后当日可以再跑。启用但确实无到期商品的档位仍按当天完成处理。

## 2026-11-18 循环盘排程完成记录

迁移 `299_inventory_cycle_runs.sql` 按北京时间计划日、仓库和 ABC 类保存完成结果。调度先取得唯一键，再用同一 READ COMMITTED 连接选取候选、写抽盘主单和明细、记录完成。确认无候选也记录当天结果。失败整笔回滚，日志包含计划日、仓库、类别和阶段，后续同日调度只重试欠缺项。双进程竞争同一键时，一个进程提交后另一个读取其完成结果。手工创建盘点单仍独立管理事务。专项由 `tests/stockcheck-cycle-scheduling.smoke.test.js` 在独立 MySQL 用两连接验证。

## 2026-11-18 销售派发与出库回写

销售派发入口管理订单事务，借同一连接调用仓库派发命令创建任务、明细和分拣格分配。销售负责派发量、销售状态、订单事件和派发回执。仓库确认出库入口单独管理出库事务，沿既有销售单→客户→仓库任务或采购单→采购退货→仓库任务顺序取锁，再按商品升序扣减库存。

仓库负责库存流水、任务状态及出库回执。销售出库后由销售命令在同一连接回写实发、应收、订单状态和首次成本快照。退货命令回写各自单据，采购退货按原来源扣减应付，销售退货返货只收口退货与返货状态。回执存妥后才提交，失败由出库入口统一回滚。同键重放沿当前仓库权限及原回执返回。静态回归检查三条领域命令的模块依赖，`tests/sale-return-cancel-guard.smoke.test.js` 在普通销售与销售退货返货中，于最终回执写入前注入故障并核对回滚及重放。

套单退货在实物操作前按原组件预算和已知出库主键锁定来源。最后一箱结算时，先沿迁移 271 的 `idx_sale_dispatch_order_confirmed` 当前读该销售单已经确认的出库明细，包含等库存锁期间刚完成的实发，不反查销售单头、其它任务或退货单。随后先锁关联对账单再锁应收，同事务核对成员和生效折让，最后才读累计冲回，串行分配同单不同组件的退款净额。未发任务不计入实发。见 `smoke:sale-commercial-lifecycle` 的两种库存锁等待顺序、错账回滚和原键重试。

分配和实际冲减复用同一个锁定的账款对象及已核实的折让归属。只有原连接可以使用这份依据，冲减时消费一次。传入其他原单、复制对象、跨连接或重复使用均返回 `409 RETURN_PAYMENT_CONTEXT_CHANGED`。只有编号缺失时才能沿原兼容规则继续核对，原单、原账款和调整单中已有的客户或供应商编号必须一致。回归见 `tests/return-payment-lock-order.test.js`。


商品删除在同一事务独占未删除的商品行，获得锁后才做首次一致性读，一条固定查询核实引用，再按商品编号软删。不得先读商品详情或反向锁业务单据。新增绑定及会产生商品引用的业务写入必须在事务中锁定并核对商品主档，持有到提交。删除失败不能部分解除已有关系。

货架定位和上架建议分别在同连接的只读一致快照内读取。复用 `assertPutawayOwnership` 核实容器归属，再判断任务和容器能否上架。推荐结果不作为写入许可，正式上架仍要在锁中复核当前实物。绑定定位仅取真实同仓的货架、库位，关联异常时不改原记录和库存。

设主和解绑先定位商品，在事务内锁商品后按编号锁定同仓同商品的未解绑记录。锁后重新核对目标。设主只选指定的可用位置，自动递补按绑定编号取第一条可用记录。此时反向核验货架和库位使用 `FOR SHARE ... NOWAIT`。目标正在变更时返回 409 `RACK_PRIMARY_BUSY`，整笔回滚，不能跳过暂时被锁的备选，也不能先解除主位后报告失败。

PDA 新增或重复绑定先共享锁定本仓货架和可选的库位，扫箱码时按唯一条码共享锁定容器，遇正在写入的箱码返回 409 `BINDING_CONTAINER_BUSY`。随后独占商品行，确认未删除且启用，锁定同仓同商品的绑定后维护唯一主位。按商品编码、条码或货号查找的事务单独使用 READ COMMITTED，等锁后重新识别原码，避免首次识别的旧快照盖住已提交的新主位。回执和目标清单在同一连接、同一查询中核实后才提交，查询失败连同主位变动回滚。

货架软删或改码先对货架主键取排他锁，取得锁后才读库位和商品绑定等引用。编辑区域时按仓库、区域、货架顺序上锁。库位创建与编辑在事务外定位目标货架，再按仓库、目标货架、库位顺序核实。仓库和货架共享锁持有到提交，锁前后同仓同编码对应的货架编号发生变化时返回 409 `LOCATION_RACK_CHANGED`。不提前建立引用快照。建货架、条码回填、回读任一步失败整体回滚。

库存容器列表及按商品编号、关键词找货在借用连接前先校验显式仓库权限。作业扫码和只读条码查询共用容器状态条件。容器、来源单据、可见备注和商品绑定均在同一次查询的只读快照中核实。任务锁只有与容器同仓时才显示任务编号和单号。无对应同仓任务的锁仍有效，只读查货返回 `locked: true` 并隐藏任务资料。作业详情在核对容器权限后返回 `409 CONTAINER_LOCKED`，避免旧 PDA 将未返回编号的锁看作未锁定。回归见 `tests/helpers/inventoryBarcodeSnapshot.js`。

扫码确认拆合新码时，先按条码唯一键定位，再按库存维度、容器顺序加锁。锁前、锁后都核对实际条码，允许英文字母大小写差异。原位为空可继续无库位，原位非空须按同仓未删除的库位做当前锁读。错仓或已删除的原位返回 409 `SPLIT_LOCATION_CHANGED`，不激活、不加库存。已核实实物时可显式指定本仓启用的替代库位。转为在库须恰好更新一行，然后在原维度锁下重算缓存。再次扫码不改位、不重复加库存，历史错仓或已删库位的编号和编码均不返回，原位停用仍可识别。回归见 `smoke:backend-business-invariants` 和 `smoke:pda-audit-20261209`。

确认时可随条码传入 `expectedContainer`。容器编号必填，已知商品编号和数量也要带上。后端先核账号及设备仓，再对锁定的容器核实身份。首次生效还要核对清单数量，变化返回 `409 SPLIT_CONTAINER_CHANGED`。即使未传清单，也拒绝零余量和不符合商品数量精度的新码。已生效的回放不要求余量未变。需要指定替代库位时同时传 `locationId` 与 `expectedLocation` 的编码和实际扫描值。后端锁读本仓启用库位后逐项核实，编码或条码已变返回 `409 SPLIT_TARGET_CHANGED`。原客户端仅传条码或同时传库位编号仍兼容。回归覆盖 `smoke:backend-business-invariants` 与 `smoke:security-scan-remediation`。

待确认新条码分页可加 `includeRevision=1`，返回 `revision`。版本按当前可见的全部待确认容器、商品、仓、码、数量、库位及各自最新打印任务和状态生成，翻页前后应相同。只改变页码、外仓数据或更早的打印记录不影响版本。总数相同但换码、换打印任务也要从首页刷新。该值仅用于识别清单变化，不能证明当前用户有权作业，也不能替代扫码和打印时的服务端复核。旧请求保持原响应。

待确认新条码的原箱必须仍在同仓、同商品且未删除。查询当前条码只取本仓与该条码对应的最新打印任务，其他仓库和无仓任务不提供编号、状态，也不计入待手动打印数。列表、总数及待打印数按一次查询的同一时点返回。即使超出末页也保留总数。未传分页的旧端仍返回最多 200 条的数组，分页时缺省每页 100 条，上限 200。只读取任务，不触发打印、改派或状态变更。对应回归在 `smoke:backend-business-invariants`、`smoke:pda-audit-20261209`、`smoke:warehouse-masterdata`。

库存容器查询、找货和待确认新条码按容器现仓匹配未删除的库位。历史错仓引用不能返回对方的库位编号、编码，不能据此判断货架占用或计入同码货架的汇总。即便账号可查两仓，也只按实物所属仓匹配。库位停用不抹去已在库货物的存放位置。查不到位置仍保留本仓容器和余量，不更改容器或账面数量。见 `tests/helpers/containerLocationScope.js`。

库位改仓和软删在事务中按编号独占未删除库位，锁定后核对当前仓。上架、移库和 PDA 定位绑定须持有目标库位的共享锁或排他锁到提交。删除的首次一致性读在取得库位锁之后，引用检查不反向锁已由现场作业持有的容器。任何历史状态的库存条码都保留引用保护，不能只查 ACTIVE。活跃的细化库位绑定同时阻止软删、换仓与换架。库位写入、初次生成条码和提交前读取写入结果使用相同连接，最后一步失败也回滚。

扫码按任务锁定当前仓及设备仓，再读取回执。箱操作在事务开始前定位任务，依序锁任务和箱并复核归属，波次完成先锁本波成员任务再汇总实拣。库位换仓与移入该库位共用库位行锁，仍有关联容器的库位不能换仓。收货来源补打在收货单、容器及来源明细锁内核对当前事实。


盘点续扫从 ACTIVE、同仓、未锁定容器读取当前账面余量，与扫码记录中保存的实盘数量分别返回。改单拆箱与归还按具体明细保存幂等回执，归还放回库位与首次确认一致，两条回执与各自作业的事务一起提交。

## 2026-12-05 四向移动加权均价闭环、采销锁序与处置日志保留期豁免

- **四向 `avg_cost` 闭环与锁序**：采购收货上架（`inbound-tasks.putaway.js`）、销售退货上架（`return-tasks.service.js`）、采购退货出库（`warehouse-tasks.ship.js` 提前取 `product_items FOR UPDATE` 锁、`returns.shipment-command.js` 执行不含税均价重算，依赖 `returns.purchase-lock.js` 读出 `tax_included`/`tax_rate`）与收货任务撤回（`inbound-tasks.void.js`）统一维护 `product_items.avg_cost`（按不含税口径通过 `utils/costBasis.js` 重算，全量移出后保留原均价不归零）。所有写 `avg_cost` 的事务必须严格遵循 **`product_items FOR UPDATE`（按 `id ASC`）先于任何 `product_items FOR SHARE`（如 `assertQtyPrecision`）及 `lockStockDimension`（`inventory_stock` → `inventory_containers`）** 的全局锁序，并在锁内使用当前读读取 `avg_cost` 与全局在库余量。
- **预计绑定改绑与采退预占锁序**：
  - `rebindExpectedBindingWithinTx`：`sale_orders` → `purchase_orders`（`ORDER BY id ASC`）+ 目标 `purchase_order_items` → `assertQtyPrecision` / `lockStockDimension` → `sale_order_expected_bindings`（`ORDER BY id ASC`），不扫描/锁定其他无关采购单，避免与并发上架/占库形成 ABBA 死锁。
  - `confirmPR`：`purchase_orders (FOR SHARE)` → `purchase_returns (FOR UPDATE)` → `assertQtyPrecision`（批量商品策略）→ `inventory_stock` → `stock_reservations`（`ref_type = 'purchase_return'`）。
- **出库与盘点/报废成本快照**：迁移 `318` 新增 `warehouse_task_items.unit_cost_snapshot`、`inventory_check_items.unit_cost_snapshot` 与 `disposal_scrapped.unit_cost_snapshot`。分批发货时 `sale_order_items.cost_snapshot` 按所有已确认出库任务（`wt.status = 7`）的实发量加权平均重算；盘点提交与报废执行各自冻结不含税纯成本快照（不以售价充当成本）。
- **处置关联流水保留期豁免**：`scheduler.js` 清理 180 天前 `inventory_logs` 时排除被 `ACTIVE` 状态 `disposal_handling_links` 引用的流水记录，防止未终结处置单的实扣证据被提前清理。回归见 `tests/procurement-sale-synergy-guards.test.js`。

## 2026-12-09 出库留证照片与按库位盘点数据边界（迁移 327 / 328）

- **迁移 `327_warehouse_task_ship_photos.sql`**：新增独立表 `warehouse_task_ship_photos`（`MEDIUMBLOB` 存压缩位图，唯一键 `(task_id, sha256)` 保证同图幂等上传），普通任务列表/详情查询不读 `photo_data`；上传仅接受经魔术字节校验的 JPEG/PNG/WebP（≤5MB，拒绝 SVG），二进制输出强制 `X-Content-Type-Options: nosniff` 与 `Content-Security-Policy: sandbox`；全部读写删均经 `assertTaskScope` 校验用户仓库范围与 PDA 设备绑定仓库，出库事务内在锁任务后执行 `assertTaskShipPhotoClosure` 强校验（回归 `tests/ship-photo-closure.test.js`）。
- **迁移 `328_stockcheck_location_scope.sql`**：`inventory_checks` 新增 `scope_location_ids_json`，`inventory_check_item_containers` 新增 `scanned_location_id` / `expected_location_id` / `location_mismatch` 与索引 `idx_icic_mismatch`；按库位盘点提交沿用资源级幂等 `stockcheck.loc-scan.<盘点单ID>`，严格在 `inventory_checks FOR UPDATE` 校验用户范围与非空设备仓后才进入回放与写入，并保持 `locked_by_task_id IS NULL` 口径，不直接改写 `inventory_containers.location_id`（串位归正仍走正规移库流程）。

## 2026-12-09 库存作业边界与复验加固（迁移 329–335）

- **物理库存变动路由唯一入口铁律**：全部物理容器/库存/在途变动路由必须同时挂载 `pdaOnly` 与 `pdaSessionRequired()`；旧 ERP 直改入口（`/api/admin/putaway`、`/api/inventory/outbound`、`/api/stockcheck/:id/items`）固定返回 `410`。契约守卫 `npm run test:inventory-pda-boundary` 与实库冒烟 `npm run smoke:inventory-pda-boundary` 已接入 CI。
- **数量原始输入尺度前置校验**：其他出库（`stock-outbound.service.js`）、报废执行（`disposal.service.js`）、盘点盘盈建标（`stockcheck.service.js`）与期初核实（`import.stock-init.js`）一律先对原始输入执行 `assertQtyScale` 与 `assertQtyPrecision`，再执行 `roundQty`，禁止先截断取整后校验。
- **出库与处置筛选**：其他出库、报废列表和建议的仓库编号、状态、滞销天数只接受单个有效正整数，状态要属于对应单据。使用合法日期区间，重复关键词、数组和括号形式的筛选不退化成全量查询。PDA 待办按原分页规则默认 100、上限 200，错误参数在业务查询前返回 400。处理来源保留自己的分页上限和原值校验。普通处置单详情、编辑及流转入口在权限核对后验证十进制正整数单号，不将小数、指数或超出安全范围的编号转换成现有单据。
- **处置建议和总数**：先按仓库范围、商品条件和有效容器汇总，扣预占后可用量须大于零。估值仍按全部在库量计算，估值依据与实际出库成本分开。按迁移 195 的 `idx_inv_logs_dim` 倒序取本商品本仓最后一笔出库，从未出库或日历天差严格大于阈值才入选。条数和排序分页共用一条语句，MySQL 8 通过 `NO_MERGE` 提示复用筛选结果，忽略提示也不改变结果。总估值降序后按商品、仓库 ID 升序，越界页保留总数且不返回占位明细。回归见 `tests/helpers/disposalSuggestions.js`。
- **处置单据读一致性**：ERP 处置建议、处置列表、详情和 PDA 待办各自用同一连接的只读一致快照。条数、单头、原明细和估值按该次请求的视图返回，下一次刷新读取已提交变化。明细以原单商品编码、名称、单位、数量和价格快照为准，现行商品信息仅作补充，档案缺失不能吞掉历史行。先核对单头仓库再读明细。审批和执行仍需重新锁单核对，不能依赖查询快照。
- **独立报废的草稿与执行**：按扫码提交上限，每张新建或替换的草稿最多 200 行。历史超行单不能提交或批准，可按原权限改草稿、取消或驳回。一个商品可以分多箱，明细数量受 `DECIMAL(14,2)` 约束。商品参考价、数量策略按锁内商品资料读取。先校验全部行和四位整单参考价值，再替换旧行，明细增删数须完整。执行结果使用已锁定单头的 `total_value`，保留原回执。实际扣库、库存流水和报废成本按执行检查与纯成本快照处理。
- **库存处置的作业仓**：处置建议、列表及条数、详情、审批流、处理来源、解除、旧单签认和本人操作结果都受当前仓库范围约束。PDA 身份、标记或设备会话触发设备校验，取账号授权与本次作业仓交集。本人恢复操作不新增建单或查看原单的权限。实际报废出库保留专用岗位、设备和锁单校验。
- **其他出库的作业仓**：ERP 申请、下发、取消按当前账号授权。若以 PDA 身份、标记或设备会话调用，先核验会话，再按账号与作业仓交集查列表、看详情、创建或回放、下发和取消。换仓后的原请求键不得返回原仓申请。实际扣减仍限 PDA，锁单后分别核对账号与设备仓。
- **其他出库申请预检**：新建和草稿下发共用仓库、商品及数量策略核对，单价按 `DECIMAL(14,4)`、每行基本量按 `DECIMAL(12,2)` 拒绝不能原样保存的值。每条明细至少占一个扫码分配名额，新单和下发均不得超过整单 200 条上限。历史成功重试仍先核原回执。草稿允许暂缺库存，实际下发前按商品合计两位数量，在同一事务批量读取 ACTIVE 现货减全部预占，不含预计到货。这里只读预检，不扣库或新增预占。最终扣减按执行时的库存和扫描箱重验。
- **其他出库的读取与回执**：列表、待办和详情每次查询在同一个只读快照内取单头、条数、明细和扫码记录。新建与下发在原事务中读回单据，不在提交后另借连接。创建回执含落库明细号、实际单价、时间和扫码数组，重试返回第一次结果，执行或取消后的现状另查详情。旧回执保持原样，不从当前单据推造原记录。
- **其他出库创建与执行双层幂等**：`stock_outbound.create` 使用 `beginCreationOperationRequest` 载荷指纹防重复建单；`stock_outbound.execute` 沿用资源级幂等 `stock_outbound.execute.<id>`。
- **同仓多商品实扣**：两种出库按商品升序取得数量策略、占位并锁定各库存行，之后才能锁读本组商品的在库余量、有效绑定和预占。按商品及销售单核对，不能用另一种商品的预占覆盖本商品的绑定。来源箱按编号锁定，整单通过才按原商品、原条码及原数量批量改箱。`syncStockFromContainers` 内核对当前事务和商品组，锁读在库容器分组重算，空组按零写回，逐商品核对变动量。即使已建立旧快照，也只能用锁内当前余量作流水起止。单商品继续使用原维度锁。回归 `tests/helpers/outboundProductGroup.js` 含双事务反向行序、分组少写、末商品异常、同仓不同商品偏差相抵与跨仓夹具。
- **报废分行和凭据**：报废与其他出库共用 `warehouse-tasks/outbound-deduction.js` 校验原始扫码精度、按商品锁维度、扣箱、记录各行箱余量和生成一次最终标签。新报废草稿仍要求商品唯一，历史已批重复商品行按原单据顺序还原。报废纯成本来自执行时锁定的商品记录，有商品但无成本记零，缺商品记录不能按零成本继续。库存流水、报废台账、实扣留痕的实际写入数逐批核对，任何缺行均回滚，含本次打印任务和成功回执。`smoke:confirmed-audit` 模拟缺成本行与三类写入数不足，再以同一键重试并检查数量、成本、标签与台账。
- **其他出库分行与守恒**：先按原明细验证扫码总量。锁齐各商品库存维度后，同商品的来源箱合并实扣、核对一次预占、同步一次缓存。按原明细和箱号顺序逐步重现每个箱余量和整仓结余，任一箱的最后余量或任一商品的整仓差额与实扣不一致均回滚。单价、供应商、首箱编号和流水顺序按明细保留。申请行实扣、流水和扫码留痕少写任一行都返回 409，不提交成功回执。
- **其他出库同箱跨明细**：同一实物箱分摊到多行时，按单据明细顺序分别记录扣减与该步余量。整单扣完后每个非散件盒仅登记一次最终正余量，已扣空不建新标签。同键乱序、同一行的分次扫描合并重放不新增扣减、流水或打印任务。`smoke:inventory-pda-boundary` 核验逐行实扣、库存缓存与容器合计、待打任务和原回执。
- **其他出库、报废扣减后的历史标签**：已锁定并实际扣减的非散件盒，按本仓、容器编号与 `container_label` 用途在原事务处理上一数量的任务。扣空也执行。无领取和回执痕迹的待手动打印或待派发任务转为已取消，原失败任务保留失败原因，均标记为已被替代，不能再释放或重试。不得改派或重写已领取、已打印、结果不明的任务。固定盒码、取货标签、他仓历史和明确按当前资料人工补打仍按原规则。入库条码筛选与逐条展示识别任务取消，作废容器优先。覆盖 `smoke:inventory-pda-boundary`、`test:print-barcode-void`。
- **指定箱扣减守恒**：按箱合并实扫的两位数量。每个商品仓先完整核对所有来源箱，再复用盘点与期初的条件更新，每批最多 500 个箱，原条码、余量、归属、状态及受锁情况必须同时吻合。跨仓报错不得带出其他仓的条码。受影响行数必须等于目标箱数，刷新后整仓 ACTIVE 减少量必须等于实扣量，否则抛出 `INVENTORY_MOVEMENT_MISMATCH`，由原事务回滚。
- **其他出库、报废的预占保护**：申请及审批不会取得预占份额。实扣时先锁商品仓维度，在容器变更前用 `lockedReservationCoverage` 核对全部有效占用、各销售单的采购绑定和预占汇总。汇总少计也必须拒绝，不能用其他销售单或预计到货抵销。核对通过后仍按 ACTIVE 现货减全部预占判断。回归 `smoke:confirmed-audit` 分别核对实物、预占、单据、扫码、流水和报废台账。
- **其他出库、报废整单扫码**在锁单并检查当前仓库和设备后，按明细与来源箱分别合计两位数量，绑定原键。分次扫描同一明细同一箱、扫码次序变化可重放。换行、换箱、改量、无效精度不可借用原成功结果。无指纹的旧键须与该单本人全部实扣留痕相符，证据不足或内容不同返回 `409 REQUEST_BODY_CONFLICT`，保留本人查询和原回执。不得根据当前库存推测执行结果。回归见 `smoke:inventory-pda-boundary`。
- **期初导入核实依据保护、显式零实盘与标签保留（迁移 `335_stock_init_snapshot.sql`）**：`stock_init_items` 新增 `verified_snapshot_json`（记录 PDA 核实当下本仓未锁定在库条码清单）与 `zero_confirmed`。`verifyInitItem` 支持 `X-Request-Key` 资源级幂等（`stock_init.verify.<itemId>`）及 `keepScanIds`/同位同量复用，重保存不作废已打印物理标签，并持久化 `stock_init_scans.print_job_id`；存在在库库存时禁止空提交隐式清零（`400 STOCK_INIT_EMPTY_VERIFY_FORBIDDEN`），零实盘必须显式提交 `confirmZero: true`。`completeInitBatch` 仅对核实依据内的条码核对与对账，核实后新上架的在库条码绝不触碰；若核实依据内的条码在核实后发生变动或被锁定则拒绝落账（`409 STOCK_INIT_SNAPSHOT_CHANGED`），净减库存时复用 `assertStockcheckLossSupported` 保护现货预占。
- **标签打印任务回执统一字段**：`enqueueQtyChangedContainerLabels` 返回 `{ printJobIds, printJobByContainerId, noPrinterCount, renderFailedCount }`。盘盈登记单独保留无机且可恢复的 `printJobByContainerId`，写入明细和登记回执，方便补绑后手动打印。此类记录计入 `noPrinterCount`，不计入可立即打印的 `printJobIds`。渲染失败不返回可恢复编号。其他出库、报废执行与期初建标仍按原口径返回任务号。

## 2026-12-10 岗位隔离、期初撤回批准与同仓接续（历史沿革，迁移 336–339）

旧标题中的换班暂存机制已经取消。盘点审批在本仓 PDA，现行入口见[盘点读写边界](#盘点读写边界)。

- **库房岗位资格铁律（2B，迁移 336–338）**：全部物理容器/库存/在途变动路由统一挂载 `requirePdaExecution` / `requireAnyPdaExecution`（**系统管理员 `role_id=1` 在绑仓 PDA 上拥有最大权限**，其他非库房岗位须显式持有 `pda.warehouse.execute`）+ `pdaOnly` + `pdaSessionRequired()`（强制会话指定单一作业仓）。销售执行期改单按 1A 拆分：PDA 仅通过 `report-intercept` 回报能否截停（不动销售单与库存），ERP 确认生效或终止；旧 `approve/reject` 返回 `410 ADJUSTMENT_PDA_DECISION_MOVED`。
- **ERP 审批端闸门（`middleware/erpOnly.js` + JWT `clientType`）与期初权限拆分（迁移 `339_stock_init_approve_permission.sql`）**：取消盘点草稿 `cancel-draft`、期初 `approve`/`reject`/`revoke-approval`/`cancel`、调拨差异 `discrepancy/approve`/`discrepancy/reject` 与销售改单 `adjustment-requests/:requestId/confirm` 统一挂载 `erpOnly`——除拦截请求头 `X-Client: pda` / `X-PDA-Session` 外，同时校验登录时服务端签发并在 refresh 延续的 JWT 声明 `clientType === 'pda'`（即使剥离请求头仍返回 `403 ERP_ONLY_ACTION`）。期初审批拆出独立权限 `stock.init.approve`（不授 `preset_warehouse_operator`）；按业务要求不做双人同账号互斥，持有审批权者可审批自建单据。
- 批次每次从核实中送审，在批次锁内将 `approval_round` 与状态一并推进。驳回或撤回批准保留这一轮次，即使同一秒内返回相同状态，上一轮的商品核实版本也不能继续使用。迁移 368 将历史批次起点设为 0，送审前兼容原商品摘要。
- 审批版本 `reviewVersion` 覆盖本批状态、审批轮次、目标、原箱快照、各项核实结果和扫描记录。三种读取入口按相同的批次、明细及扫描原行计算。独立上架的新箱不改变先前核实的审批依据。逐项重新核实仍读取当前应核清单。
- 送审、批准、驳回、撤回、取消和落账新请求都须带打开批次时取得的 `expectedReviewVersion`。先验仓库和作业资格。持有批次锁后，按主键升序锁定明细和扫描行，再按原始记录比较版本。缺少有效版本返回 `409 STOCK_INIT_REVIEW_REQUIRED`，内容有变返回 `409 STOCK_INIT_REVIEW_CHANGED`。旧客户端须更新并重新读批次。审批版本不能替代实物漂移、逐箱核对、标签归属和预占保护。
- 期初落账的请求摘要绑定本轮版本。原账号和原批次的相同请求可以取得成功回执，无须用完成后的批次版本重试。同键换轮或删掉版本字段不能重放新回执。旧无摘要成功记录只允许无版本的原请求回查，仍要核对资源归属、返回批次编号和完成状态。
- ERP 期初清单、PDA 待核清单和单批详情各自在同一只读一致快照内读取批次、仓库、明细、扫描行和原箱。只取未结束批次实际出现的商品与仓库组合，同一组箱供各批次复用。批次左连接本仓未删除仓库，保留快照仓名，不排除停用仓和已删仓的历史批次。授权范围为空的清单不取连接，有效在途批次的清单和详情用四次查询完成。当前箱位只关联本仓未删除的库位。同仓同商品的应核箱与按箱号查找的索引可供多个批次共用。核实已有箱或缺失时复用正式版本已锁定的应核清单，超出范围的编号不得再次全仓查询或在错误里带出异仓条码。
- 期初原箱依据和逐箱明细在列表、详情及退回时共用证据校验。新标正常待复扫与首次录入不标为证据损坏。历史记录有缺失、畸形、漏箱、重复或合计不符时返回 `evidenceInvalid`，不把当前库存反填为上次依据。已完成、已取消批次只按原始记录展示差异，不和当前在库箱比较。送审、批准、执行仍严格拒绝无效证据。驳回或撤回将异常行标回待核实，保留原扫码记录。重新核实时，当前应核原箱均须现场重扫或重新登记缺失，也可显式确认整行零实盘并填写原因。
- 期初原箱清单同时以容器编号、原条码和余量核对，条码大小写也须相同。即使余量未变，换码同样标为待重核。明细、待办、ERP 审批、PDA 保存与执行共用这项核对。没有明确重新核实标记不能沿用旧结果。驳回或撤回批准时保留原扫描行并将受影响商品标为待重核。期初核实后新增的其他在库箱不参与原箱调整。
- **期初逐箱差异暴露、漂移全链路拦截与 `6→2` 撤回批准恢复**：`hydrateBatches` 暴露 `changedBoxes`（原箱实盘 ≠ 账面，即使 `+2/-2` 净抵消仍逐箱展示）与 `driftedBoxes`（核实依据内原箱发生变动、拆箱、耗尽或锁定；核实后另行新上架箱体按迁移 335 约定不触碰）；`requestInitBatchApproval`（`2→5`）与 `approveInitBatch`（`5→6`）均前置调用 `findDriftedItemsInTx`，存在漂移即拒绝返回 `409 STOCK_INIT_REVERIFY_REQUIRED`；当 `completeInitBatch` 返回 `409 STOCK_INIT_SNAPSHOT_CHANGED` 后，ERP 调用 `POST /api/import/stock-batches/:id/revoke-approval`（或驳回 `reject` `5→2`）将批次退回 `2` 并将漂移明细状态复位为 `1`（保留未漂移明细状态 `2`）；`verifyInitItem` 对命中漂移的原箱强制校验本轮显式重核标记 `reverified: true`（未重核直接沿用旧实盘数提交返回 `400 STOCK_INIT_DRIFTED_BOX_REVERIFY_REQUIRED`）。
- **盘点版本与接续**。`getScanItems` 返回商品、库位和已扫箱的 `formalVersion`，覆盖实盘数、现场库位与串位依据。未盘与已确认零盘分开处理。原来没有账面箱的实扫库位也返回版本。按库位替换时，异位已扫箱须以原正式箱行的版本核对 `expectedScanVersion`。没有箱行时，整品已盘零，或 `count_scope_json.locations` 已核对该箱的账面位置，均须传 `zero`。即使另有盘盈或其他位置尚未盘完也保留此依据。未核对的其他位置仍可接续。未改数的箱继承原扫码人，按商品仅改数时保留现场与账面库位证据。
- **期初逐箱核实与落账的原键**。两种动作均必须携带稳定的 `X-Request-Key`，去除首尾空白后上限 128 字符（迁移 362）。空键返回 400 `REQUEST_KEY_REQUIRED`，过长返回 400 `REQUEST_KEY_INVALID`。无效请求不能建立容器、扫描记录或打印任务。核实先检查批次仓及设备归属。保留原键回查和原内容重放，换单、换内容或无法证实的旧核实内容均不作新的保存。旧客户端如果省略核实请求键需更新。
- **期初操作被明确拒绝后的查询**。逐项核实和最终落账传 `receiptVersion: 1` 时，校验账号及仓库后，先登记原请求再设保存点。业务处理中的 400 或 409 拒绝先回滚到保存点。明细仍归属原批时，只提交带原单据、动作、内容摘要和通用提示的失败记录。不得保存箱码和现场说明到失败提示。数据库错误、权限拒绝、跨批次及成功回执写入阶段出错均整笔回滚。没有声明版本的旧请求仍按原行为处理。
- 查询失败回执也按本人原键和完整动作定位，复核当前账号仓与设备仓。返回 `stockInitFailureFingerprint` 供设备逐项核对。已拒绝的键不可改内容或换版本执行。只有完整单据动作查无记录且不存在歧义时，才返回 `stockInitReceiptVersion: 1` 表示服务支持按原键恢复。查询无结果本身不能证明操作没有发生。
- **版本冲突和回执**。盘点按商品、按库位提交及期初逐项核实都先验范围与设备仓，再查原键回执。新写入在事务锁内校验 `expectedFormalVersion`。缺版本或空白返回 409 `FORMAL_VERSION_REQUIRED`，过期返回 409 `FORMAL_SCANS_CHANGED`。盘点命中这两类拒绝时回退到写入前的保存点，仅提交失败回执，离线重试者可查询确认。成功回放不重复修改明细。回归见 `npm run smoke:role-segregation-pda` 与 `npm run smoke:inventory-pda-boundary`。

### 散件盒的在库余量核对

只读检查 `container_quantities` 保留负余量和超过初始量的全部候选数 `reviewed`，另列双向流水可解释的盒数 `explained`、待核数 `count` 和最多一百条待核样本。其余条码不因散件盒能补货而免检。

只解释当前仓未跨仓流转、流水保留期内新建的在库盒。手动空盒从零起算，整件拆出的新盒须先找到等于其初始量的创建流水。按来源依次核对拆出与拆入两侧的容器、仓库、商品、数量、操作人、时间次序和调整前后余额。整件已耗空且转出量须与初始量一致，从盒取货须有相应新整件。按目标盒流水逐步复算，任一步不得为负，最终须与当前余量完全一致。历史过期、只有单侧、错配、来源未耗空、重复或其他无法证明的流水仍待核对。只读扫描不改容器、预占或库存缓存，不以备注认定来源。

## 库存总览、查现货与对账的读取边界

双端共用的库存查询、追溯、对账、缓存重算和补货策略接口先查对应业务权限。带 PDA 登录身份、端标或设备会话时，`pdaSessionOptional()` 校验设备，按账号与设备仓交集查询和写入。库存流水、单箱流水、预占来源、库龄、补货建议和采购计划同样执行。读取采购计划和预占快照时核对有效仓库范围。设备可只读通用策略，不能修改通用默认值。缓存重算沿用 `INVENTORY_ADJUST` 与逐商品仓库加锁，不能越过当前范围，也不改变实物。普通 ERP 保留账号仓库范围。回归见 `smoke:warehouse-masterdata` 的双仓和撤权场景、`test:inventory-reservations`。

按仓导出的采购、销售、装箱、购销分析、对账、收货、调拨、退货、物流、处置、ABC、信用放行、拣货波次、塑料盒、分拣格、利润、进价趋势、盘点与仓库任务沿用各自的查看权限。设备请求必须验证会话，传给导出服务的仓库范围取账号与作业仓的交集，不能由筛选参数指定。账号范围缺失按空范围处理。对账页和 Excel 都按来源单判断，限仓时应付要求采购仓可见，应收还要求全部销售明细仓可见，无来源单的账款不展示。独立资金结算与往来主数据继续按各自的业务权限访问。

报表和购销交易分析沿用各入口的业务权限。成本对账、库存分析、经营指标、往来、角色工作台、购销明细和客户供应商画像都在设备请求上复核作业仓。使用 `requestWarehouseScope` 在授权范围内读取，账号不限仓也不能跳过设备仓过滤。撤销本仓后不得回退到其他可见仓。画像还需客户或供应商查看权限。没有设备标识的 ERP 查询保持账号范围。

当前库存表、库龄及经营报表按当前不含税成本估值。成本取非零移动均价，缺失时取非零商品进价，两者均缺时显示“当前按0估值”。售价不能代替成本。库龄在库量取 ACTIVE 容器，当前库存表取总览缓存，二者分别返回成本依据。库存表的两位数量与四位成本用 DECIMAL 相乘，保留六位计算精度，普通数量、单价和估值以数字写入工作簿。库存价值超过表格可保留精度时按原文写入并在该行提示单独核对。既有列顺序不变，成本来源和必要的估值说明追加在表尾。本规则不修改处置参考价、历史出库快照或资金结算。回归见 `test:export-filters` 与 `smoke:warehouse-masterdata`。

现货、容器、追溯、库存核对及策略读取仅在缺省时省略对应筛选。显式编号须为单个正整数，拒绝重复值、数组写法、小数、指数和超过安全整数的值。现货 `productIds` 保留逗号分隔的 1 至 100 个编号，按编号去重。追溯及容器列表的 `includeLegacy` 仅接受 `1/0` 或 `true/false`。移动、拆分和拆为整件的条码编号在岗位、客户端和设备校验后检查，先于请求体与业务处理。回归见 `smoke:warehouse-masterdata` 和 `test:container-split-recovery`。

当前库存导出和总览共用展示投影、商品编号、名称或编码关键词、仓库和分类条件。选父分类包含各级下属分类，分类路径和商品在同一只读快照中读取。无分类条件时导出只需一条查询，保留导出行数上限。库存流水和流水导出共用类型、商品、仓库和有效日期校验，按北京时间包含开始日和结束日。非法编号、重复参数、数组式筛选、无效日期或逆序日期返回 400。两项导出执行与列表相同的设备会话和仓库范围检查。实际工作簿、跨日流水和并发分类变更由 `smoke:warehouse-masterdata` 回归。

流水在一次请求中按同一只读快照读取明细和总条数。流水及其工作簿按原仓过滤，缺商品档案时保留原流水和商品编号。调整也包含撤回、移位等，不统一标成盘点。报表时间显示到秒，同秒按流水编号倒序排列。工作簿追加基本单位，变动数量保留原始记载，变动前后数量和单价按数字写入，空价与零价分开。实际差额要结合前后数量和业务类型判断，不能直接将所有变动数量相加。回归见 `smoke:warehouse-masterdata` 的库存流水并发与缺档用例。

总览的一次请求共用只读一致性快照。分类、商品仓数、SKU 数、首批按单位统计、明细、采购未上架和调入在途读同一时点。商品仓总数并入原汇总，保留相同筛选和仓库范围。分单位仍用一条按二进制单位分组的 SQL，续批不重复汇总。不同 HTTP 批次可能跨越写入，禁止把多批明细相加当作首批汇总。界面按基本单位分别用在库合计扣预占合计，最低显示零。单行可用量只解释本商品在本仓的净额，最近更新时间取库存记录的更新时点。

总览在途保留待审批及已下单采购、已调出未调入的调拨。销售占库预计供给只计可承诺采购，已绑定数量不能重复扣减。销售分仓的实时在库和预计量共用读取时点。查现货按原仓库范围和商品筛选分别读取 ACTIVE 未删容器及预占来源，数量只汇总容器余量。窗口总数与列表同查，续页越界时在同一快照内补查总数。对账检查没有 ACTIVE 容器的正负非零缓存，差额估值按绝对值精确相乘、半分进位再恢复方向。以上读取均不改变实物、预占、成本或账款。

切换筛选、读取失败和断网时隐藏旧仓库的行与 SKU 计数。同条件刷新标明明细为上次结果。异常统计值显示待核。回归见 `test:confirmed-audit`、`test:security-scan-remediation`、`smoke:dashboard-sales-v2`、`smoke:warehouse-scope`、`smoke:atp` 及前端库存总览用例。原分页、仓权、单位身份与汇总覆盖断言保留，额外断言首批四次和续批三次分类及库存查询（分别减少一次），供给查询另验。
