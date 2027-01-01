# 核心业务语义

## 期初批次关联的仓库

待核实、核实中、待 ERP 审批、已批准待落账的未删除批次（状态 1、2、5、6）都阻止删仓。完成和取消的历史批次不单独阻止删除，原库存、库位和其他业务引用检查继续生效。

导入时逐行在原事务中锁读未删除且启用的仓库，保留原有分行成功和续传语义。停用后，已有批次仍可按原流程收尾。历史遗留的已删仓批次按原权限查看和取消，返回 `warehouseDeleted`，不允许继续核实、复扫建标、送审、审批、退回重核或落账。撤销暂存批次仍走 ERP 原取消流程，不写实物库存。原请求查询与已成功的同键回放保留。

推进前先锁定原批次并核实仓域与业务状态。批次活动期间已受删仓检查保护，只检查仓库存在性，避免与续传的先仓库后批次顺序相反。回归见 `tests/party-profile.test.js`、`tests/stock-import-retry.test.js`。

## 删除主档与并发开单

删除商品时保护既有业务单据、库存、流水、价格和预测记录。活跃预占、未释放的在途供给绑定、未解绑的货架定位、未删除套件的当前版本组件（含停用套件）和未删除价目表的行也要保留商品。未结束的其他出库、调拨、处置、期初批次和未处理的有效采购计划明细引用期间不能删除。仍在引用时返回 409 `PRODUCT_REFERENCED`，不返回他仓信息。已解除的定位与在途绑定、历史套件版本、已删除价目表、已退役请购记录本身不阻止删除。

供应商名下有应付账款或付款单时须保留供应商档案，包含已结清、已核销和已退款的记录。按供应商编号和往来类型识别，不因同名客户的往来而禁止删除。未删除的套件（含已停用）绑定供应商时同样保留档案。可停用供应商，也可按现有流程解除当前套件引用后再检查其他限制。历史套件版本及原账不变。回归见 `tests/party-profile.test.js`。

删除客户、供应商、仓库时，在同一事务先锁定未删除的主档，再从同一连接检查引用。销售单头和销售明细都可能指定发货仓，两处都要检查。既有引用的处理条件与仓库范围继续生效。

当采购或销售草稿已取得该档案的共享锁，删除须等保存完成后再查引用，不能沿用等待前的读快照。若删除先完成，后续开单拒绝引用已删除的档案。旧业务记录保持原样。回归见 `tests/party-profile.test.js`、`tests/warehouse-masterdata.smoke.test.js`。

商品新选供应商、货架和分拣格新选仓库、调拨新建或改换仓库时，写入前也须在同一事务以共享锁确认新引用的档案未删除。调拨按仓库编号升序锁定，分拣格批量新增只在首个实际写入前锁仓一次。档案已删除时返回 404，旧表单须重新选取。未改变的历史引用、停用策略、权限、版本冲突、原键重放及整批重号时的空结果均保留。

## 仪表盘库存数量与估值

首页按用户可见仓库读取展示库存，保留现有库存投影用途。实物作业和占库仍按容器事实判断。库存、待处理采购与整单可见的销售状态在同一条查询中读取，页面其他卡片各自刷新。

库存数量按商品基本单位分别汇总，跨仓同一商品只计一次 SKU。单位保留大小写差异，未知单位、数量异常或汇总不齐提示核对。多种单位或长文本可在卡片上查看数量明细。原接口 `totalQty` 仅作兼容和校验，不能把混合单位当成一种商品数量。估值按不含税均价计算，缺失或为零时使用成本价，合计后显示到分。回归见 `smoke:dashboard-sales-v2` 和 `KpiWidgets.stock.test.tsx`。

低库存以可见仓库内的商品与仓库组合计项，同一商品在两仓不足计两项。阈值按各商品的基本单位比较，不把预警等同于可承诺库存。桌面通知、预警卡和风险计数共用前 20 项与完整计数，页内列表和总数在同一条查询中读取。旧版未分页请求仍最多返回 20 行。打开明细后另按当时的可见范围读取，超过加载上限时明示已加载数。系统通知等授权期间切换账号或离开页面，不再投递旧通知。

## 采购计划的可见范围

生成计划时，在数量校验后按编号顺序批量锁读建议行所引用的供应商。若原编号已删除，整批不写入，刷新需求后可重新生成。手动指定供应商时也在同一事务内锁读，继续核实启用状态。清空供应商、无供应商建议行、已生成计划和原请求回执保留。回归见 `tests/qty-policy-settings.test.js`。

采购计划明确设为零天交期时，清空供应商或重新选择未设置专属交期的供应商都保持当天到货。供应商有正数交期时仍优先使用该值，计划交期缺失才回退到七天。回归见 `tests/procurement-planning.smoke.test.js`。

跨仓采购计划只要有一行可见即可查看计划头。列表和详情的建议行数按当前可见行统计，原生成结果和同键回执仍保留生成时行数。历史供给快照中的调拨候选按当前仓库权限过滤，权限变化不改写历史快照。已转采购的行保留原状态，采购单号和跳转须以采购单当前所在仓为准。

计划转单先在当前可见仓内挑选同供应商最近的有效采购基本单价，再按包装单位换算。没有可用历史价时仍按原成本价回退。允许查看多个仓库时保留跨仓比价。回归见 `tests/procurement-planning.smoke.test.js`。

## 采购历史报价与计划参考价

采购主动查询历史价和备货计划转采购均只取当前账号可见仓内、同供应商同商品、未删除且已下单或已完成的报价。草稿、待审批和已取消单据不参与。取价变化不改动审批、预计到货、原有草稿或价差提醒的独立规则。

`GET /api/purchase/supplier-price-history` 的新版调用显式传 `quoteEvidence=1`，可查看带原单位、价格及核实结果的完整历史。旧版只取最新一笔，且点击后可能直接填价。未声明此能力的请求先在原仓库范围内按原顺序取指定条数，仅返回在用商品中基本单位一致、原包装在用且倍率仍适用、能核实原数量和唯一四位报价的行。旧版未声明将来使用哪个单位，还要复核各单位点选与任意一次换单位的结果。只要有一种顺序会反复舍入而改价、存在多解或无法核实，就连同原单位的建议价一起隐藏。没有多单位明细的老商品只核基本单位。若最新一笔不适用，旧版显示空白，不自动回退到更早一笔。手工定价、旧单和已入账金额不变。

小满采购建议沿用基本单位开单。员工明确指定单价时保留原值，包括零价。未指定时只参考该供应商最近一笔可见的已下单或已完成记录。以商品详情明确给出的基本单位核对，展示用的默认“个”不能用来匹配。核实原换算后，按历史基本价一次舍入到四位，包装倍率变化或当前包装查不到时提示核对。历史报价缺少依据、与当前商品基本单位不符或读取失败时，回退商品默认进价并提示。没有历史记录时按原逻辑显示默认进价来源。只读查询保留原记录，无法核实的零占位不作成交价。仅包装提醒变化、单据内容相同时，沿用原确认机制。

历史记录保留原单位、基本价与换算资料。`conversionVerified` 表示正数基本价和原换算可核对，不代表当前商品单位仍相同。旧基本单位行可缺录入量并按原基本量解释。辅助单位要有大于一的整数率和能还原基本量的录入量。无法核实的记录仅供查看，不把行金额除以数量当作原始报价。

计划先按仓库范围、状态和单位条件筛选，按商品取最近适用的基本价。没有可用报价按原有顺序回退到成本价，保留零价提交保护。供应商包装可用时以原基本价乘现行换算率，按十进制四舍五入到四位录入价。例如 8 件一箱、箱价 9.5011 元的基本价为 1.18763750 元。改为 12 件一箱，报价为 14.2517 元。回归见 `tests/purchase-price-history.test.js` 和 `tests/procurement-planning.smoke.test.js`。

采购页面只在主动选择时按当前单位填价，先点历史价再换箱或先换箱再点历史价均保留同一份八位基本价依据。若当前换算、原单位、报价或接口核实标记不完整，或当前包装下多份报价可折存为相同基本价，历史信息只供核对。仅剩可核实基本价时允许按该基本价折算到可唯一报价的当前单位，并标明来源。手工改价、重选商品或切换供应商后不沿用上一份报价依据。

单位资料按每次选品分别核对。同一商品重选后，迟到的旧查询不能覆盖最新换算。换算说明随当前行更新，手工输入时清除过期金额。手工单价换单位仍按四位四舍五入，按换算的整数比直接计算，消除先取浮点倒数造成的半入误差。例为 24 件一箱、箱价 2.55 元时，换成件应得 0.1063 元。回归见 `frontend/src/pages/purchase/form/quote.test.tsx`。

## 采购金额预览与回显

采购新建、编辑、复制均按商品数量策略校验录入量。仅允许小数的商品可录入最多两位小数。有效行用当前换算折成基本数量与八位基本单价，逐行计算到分，再汇总全部明细。与服务端 `preparePurchaseItems` 使用同一顺序。例如 1 件 × 1.005 元计 1.01 元，1 箱 3 件、箱价 0.355 元按基本价 0.11833333 元计 0.35 元。两行差额可能相抵，回归要同时核行金额和合计。

重开时以原单基本价、数量、原始换算与已保存金额核验四位报价。不能从行金额反推单价，不能唯一还原时保留核对提示。编辑和复制辅助单位行重新读取当前单位，若原换算和当前换算不同，同时提示变化和本次保存依据。原单快照与已记账金额保持原样。回归见 `frontend/src/pages/purchase/form/purchaseSummary.test.ts` 和同目录 `behavior.test.tsx`。

## 商品基本单位改变后的采购处理

商品基本单位与本次采购行单位都明确、名称却不相同时，手工新增、复制和改行均返回 `409 PURCHASE_BASE_UNIT_CHANGED`。请按现行单位重选并核对数量、价格。原单转入审批、直接下单或审批通过前须在同一事务锁单验仓并读取当前商品单位。已下单、已收货记录不回写，撤回、驳回、取消和成功原键复查仍使用原有权限与校验。

整单备注仍可修改。若保留旧单位行，必须逐行对应锁内原明细，核对原商品信息、规格、行备注、单位、录入量、基本量及报价。原行不能重复使用。辅助单位按原换算与八位基本价核算四位回显值，防止两个箱价只差 0.0001 元却折成相同的基本价。保留行沿用原换算、单价和金额，继续校验当前数量精度及停用保护，不将当前包装套回历史行。

计划转单时，选中行的基本单位已变更则返回 `409 PROCUREMENT_BASE_UNIT_CHANGED`，同次确认的其他供应商和仓库分组也会回滚。重新生成计划，或取消勾选问题行后办理其余行。取价和库存供给检查保持独立，仍需满足现有供给、包装与起订量条件。

回归见 `tests/purchase-create-scope.test.js`、`tests/purchase-return-lock-budget.test.js` 与 `tests/procurement-planning.smoke.test.js`。零价守卫随提交核价查询增加了商品单位及共享锁断言，原 `400 PURCHASE_ZERO_PRICE_NOT_ALLOWED` 反例保留，见 `tests/procurement-full-loop-guards.test.js`。

## 两人编辑同一采购草稿

采购单详情仅对草稿返回 `editFingerprint`。新版客户端打开编辑器时固定这一次的单头和明细，保存时带上原值 `expectedEditFingerprint`。后台刷新仍检查当前权限及状态，但不会把新版号配给旧输入。缺少有效版本时保留表单并提示重新读取。后端在原事务内复核原仓、目标仓、单据状态和关联，锁定单头及原行后比较版本。数量、价格、税率、交期、备注或明细行身份已变化时，返回 `409 PURCHASE_EDIT_BASELINE_CONFLICT`，不写入本次修改。页面保留输入，员工可先复制需要的内容，再取消编辑、打开最新草稿并核对。不会自动合并。

旧客户端省略版本仍按原接口处理，无法识别这些调用的旧输入。显式传入空白、空值或无效版本会被拒绝。新建、改期、收货及已有回执沿用原规则。回归见 `tests/purchase-create-scope.test.js` 和 `frontend/src/pages/purchase/form/behavior.test.tsx`。

## 采购可收量与收货仓

采购单调整预计到货日和销售单设置加急时，页面用同一请求键重试上次未收到结果的操作。成功后、切换会话或账套、改变单据或修改内容后，下一次提交使用新键。预计日期允许清空，原因仅去掉首尾空格。不同请求可给同一天追加不同说明。键只保留在当前表单内，重启后应先查单据和日志。

单头修改、交期承诺或任务优先级、业务日志和成功回执同事务提交。在回执保留期内，原键同内容返回第一次的结果，不再改写之后保存的值。操作记录表示当时的处理结果，当前状态以重新查询的订单为准。旧客户端无键仍可办理，不能依靠回执防重。

收货、上架、撤回与结束收货核对每个来源采购单的仓库。混单按明细的采购单、采购行、商品和实际任务仓核对。应付重算同时从声明的采购单和真实采购行反查，避免遗漏错接或丢失来源的有效行。原始来源不一致时中止，不能把错仓数据加入应付，也不能直接删去异常行重算余额。

采购退货查源、开单、确认和仓库出库均核对有效收货和未取消退货的原单、原行、商品及仓库。退货还核对供应商及已有原采购单号。明细来源不一致时整笔拒绝，不根据当前查看人的仓库权限裁剪数量。已取消、已软删记录按原规则排除。原本可取消的草稿仍可取消，未结算的合法先退和同键成功回执不受影响。此校验不补记历史收货、不回写实物或账款。回归见 `tests/inbound-purchase-source.test.js` 和 `tests/purchase-return-lock-budget.test.js`。

全局搜索、收货导出、工作台、库存追溯和超时容器沿用收货来源的权限检查。整箱调拨保留原始来源。调入仓仍能核对当前商品、条码和数量，无权查看原仓收货单时，不展示其编号、单号及带原单号的自动备注，也不能按这条来源筛中容器。授权包含双方仓库时仍可追溯原单。核对来源时区分手工、退货和收货，不能仅凭数字编号相同就隐藏无关记录。回归见 `tests/security-scope-inbound-transfer.test.js`。

采购创建、修改的价格预警在当前可见仓库内选取每种商品最近三笔有效成交，按基本单位原价和原偏离阈值提示。建单回执在服务端保存参与预警的每笔成交仓，不向客户端返回这组内部依据。原键重试和本人查询回执时，逐种商品检查当前授权。若权限收窄或旧回执无法证明全部来源，限仓账号只看仍可核实的预警，建单结果本身仍按原单校验。不会用重试时的市场价格改写原预警。

反查采购时，收货单、收货行、撤回后已移除的历史行各自核对采购单、单号和原仓。关联采购行还需属于该采购单、对应同一商品。无法确认归属时，收货作业所需的商品、数量和混单标记保留，隐藏采购关联、单价和采购行备注。按采购号和供应商筛选时同步限制来源，列表与计数使用相同条件。收货活动进度仅返回展示用的商品与作业数量列，进价限有采购权限的 ERP 详情。回归见 `tests/security-scope-inbound-transfer.test.js` 与 `tests/document-activity.test.js`。

采购建单、计划转采购和草稿换商品时，事务内按编号顺序批量核对商品。已删除或找不到的商品不能写入，已停用商品不能新增、复制或修改计价数量。草稿原有停用商品若仅保留原行，可继续维护备注等信息，每条原行只匹配一次。匹配依据包括商品、基本单位和录入单位、基本数量和录入数量、换算率及折算后的单价。已成功的原键请求继续按原回执及当前仓库权限核验。历史查询与按原单退货沿用各自的商品规则。

候选浏览、精确选择、按采购单创建、手工建单和编辑都要核对采购行及其有效收货任务。若某行已有调用人看不到的收货任务，整行不能作为候选，已占用数量也不能重新分给其他任务。无关的可用行继续可选。已取消或已删除的任务不占量。编辑时仍按原规则扣除当前草稿自身的占量。

有权查看两个仓库的人员可核对历史实收，但收货仓与采购仓不一致时，列表和详情均不显示短收结案入口，提交时也会拒绝。核对时保留两边原始记录。

## 现场盘点和箱贴

电脑端可以编制、下发、撤销草稿和只读查看盘点。下发后的实盘、重盘、提审、审批、取消和落账由本仓 PDA 按岗位办理。未盘与正式盘零要分开。盘盈建标由有盘点作业权限的人完成。放行已有标签只受打印放行权限和任务状态控制，不授予录入权。

出库箱贴对应本次封好的箱内物品。加货或移出使原出库核验与箱贴失效。重封建立新标签，原箱贴的打印结果仍可追溯。现场要移除旧标签并核对新标签。物流面单独立于箱贴，见[打印处理表](print-deploy-ops.md#箱贴的当前状态和历史结果)。

## 同仓出库分工

分配操作员在写入时再次核对原仓库、未删除和允许分配的状态。若读取后已取消、已出库、换仓或删除，返回 `409 WAREHOUSE_TASK_ASSIGN_STATUS_CONFLICT` 并保留原操作员。原本就已取消或已出库的单据仍按原状态提示。同仓有效任务允许再次分配相同人员。

拣货员完成拣货，有分拣权限的仓员负责分拣入格。复核员接着扫码复核并装箱。后续出库仍由有出库执行权限的人员操作。系统管理员可执行各步。同仓人员按查看权限共享进度，不增加换班或交接操作。返货出库原有的跳过复核和打包规则保持不变。

拣货、分拣回写销售状态时，`warehouse-tasks.pick.js` 和 `warehouse-tasks.sort.js` 只调用 `sale/sale.picking-sync.js` 的 `syncPickingByWarehouseTaskWithinTransaction`。外层仍按原顺序锁定销售单与任务并决定提交或回滚。回写在该连接上核对销售状态，已处于状态 3 时返回原任务，其余通过原状态规则后更新关联并记录拣货完成事件。事件写入失败向外抛出。销售服务保留同名导出，共用 `sale.format.js` 的返回格式。

## 2026-12-12 商品绑定货架/库位与定向上架推荐升级（迁移 `341`）

- **分拣格按仓排队**。销售派发、单任务或波次拣齐、打包释放、直接取消、销售取消、取消后最后一箱归还或拆箱确认，以及新建或批量建格，均在业务提交并释放连接后尝试补分。待分拣先于拣货中，同阶段按加急程度、创建时间、任务 ID 排序。每批最多 100 个格，先锁任务再锁格，双向绑定和任务事件同事务写入。补分失败记录错误，保留已提交的业务结果。扫码查询不改变任务和格位。
- **商品与货架/库位绑定表（`product_rack_bindings`，迁移 `341_product_rack_bindings.sql`）**：按仓库隔离，必填关联货架（`warehouse_racks.id`），可选细化到该货架下的具体库位（`warehouse_locations.id`，`NULL` 表示整架通用）。支持同一商品在同一仓库绑定多个货架/库位，通过生成列 `active_unique_guard` 与 `primary_unique_guard` 在数据库层保证同组合活跃唯一、且同仓同商品最多 1 条 `is_primary = 1` 主位。
- **绑定维护边界与删除保护**：`backend/src/modules/racks/rack-bindings.service.js` 提供目标解析（`GET /api/racks/bindings/resolve-target`）、查询（`GET /api/racks/bindings`）以及受 `pdaOnly` + `pdaSessionRequired()` + `requireAnyPdaExecution([rack.update, location.update, inventory.container.move])` 保护的绑定/设主/解绑写接口。首次绑定自动置为主位，同组合重复扫幂等返回，解绑主位时自动递补最早仍在同仓、同架且启用的备选，手工设主也须核实目标可用性。没有可用位置时不强行递补，下次有效绑定补足主位；`racks.service.js` 与 `locations.service.js` 软删前拦截仍有活跃商品绑定的货架与库位。
- 货架、库位的资料维护、区域设置、扫码提示、标签请求和导出与详情使用同一作业仓范围。标记为 PDA 或携带设备会话的请求经 `pdaSessionOptional()` 验证后按账号与设备交集处理。区域变更在核对幂等回执之前检查目标仓，账号范围收窄后不能继续使用旧范围。普通 ERP 请求保持原账号范围。两仓同码和设备会话测试见 `tests/helpers/warehouseMasterDevices.js`。
- 按码找库位在范围内无匹配且未触发越仓拒绝时返回 404 `LOCATION_NOT_FOUND`。货架和库位均未命中时，货架接口返回 404 `RACK_OR_LOCATION_NOT_FOUND`。只有这两类业务缺失可继续识别未知编码，歧义、停用、权限拒绝及服务异常必须保留原提示。回归见 `smoke:warehouse-masterdata`。
- 货架和库位的详情、修改、删除、打印、按仓下拉先查权限，再按完整十进制安全正整数识别路径编号。列表、按码查询、绑定筛选及对应的货架、库位导出只接受单值条件。缺省仓库表示按当前可见范围，显式空值、非法编号或重复参数返回 400。启停筛选只接受 1 和 2，保存时兼容旧端传入的十进制仓库编号字符串。回归用 `npm run dev:test-db -- smoke:warehouse-masterdata`，同时验证 Excel 编码和原记录没有被错误修改。
- 货架编码按迁移 302 在同仓未删除货架内唯一。库位按货架文本关联，已挂库位时可编辑货架名称，但须先调整库位才能改货架编码。整架商品绑定按货架编号跟随。无对应主档的旧式货架文本仍可使用。办理库位期间匹配到的货架被删除、替换或改码时，须重新核对。
- 按库位抽盘用 `status=1`、单仓 `warehouseId` 和可选的 `codeOrZone` 分页选位。编码或库区按字面子串查询，忽略大小写及条件两端空白，`%`、`_` 不扩大范围。该条件在库位列表与导出共用，与原有名称或编码关键词、库区、权限等条件取交集。建单仍对每个库位加锁复核所属仓和启用状态。
- 库位列表和对应导出按需接受 `includeContainerCount=1`。还须具有 `inventory.view` 才返回在库条码数。只计本仓本库位、未删除、ACTIVE 且余量大于零的容器，每箱计一条，不指代件数或剩余容量。无权限时不返回此字段及导出列。历史引用仍保护删除和换仓。库位和货架列表的总数与数据在一次只读快照中查询，跨页 Excel 复用同一连接，生成文件前释放。回归见 `tests/helpers/warehouseMasterCounts.js`。
- 库位容量沿用迁移 022 的无符号整数字段，0 表示不设上限。资料维护只保存配置，不推导库存数量或改变上架规则。编辑省略容量、名称、备注或启停状态时保留原值。显式空文本可清名称和备注。五段先去两端空格，除库区外不足两位的段左补零，生成的编码最多 20 字符。历史手写编码可在原仓、原地址、原编码下单独改资料，改址须补齐五段。列表和详情提供 `editVersion`，客户端更新传 `expectedVersion` 时在库位行锁下比对，冲突返回 `409 LOCATION_CHANGED`。旧客户端可省略版本。回归见 `tests/helpers/locationDetails.js`。
- 库位编码按迁移 248 的 `(code, active_unique_guard)` 全库判重。冲突不返回其他仓库资料。软删后可以使用原编码重建，新库位生成新条码。有库存条码引用时不得删库位或换仓。已有商品定向绑定时允许改名，库位换仓或调整所属货架前须在 PDA 解除相应的库位绑定。
- 查货、扫码解析、绑定清单和上架推荐按绑定记录的仓库核实货架、可选库位。具体库位失效、异仓或改挂其他货架时排除该绑定，不能解释成整架绑定。同商品聚集推荐只使用与容器同仓且启用的库位。上架推荐只面向可上架任务和仍属任务仓的待上架箱码，调拨中和已调走的箱码不能继续推荐。
- **上架推荐三层优先级（`inbound-tasks.suggestion.js`）**：`getPutawaySuggestion` 升级为「① 本仓商品绑定货架/库位（主位优先，细化库位直推、整架绑定展开该货架下启用库位且优先同品聚集→空库位）→ ② 同商品已有在库库位（`same_product`）→ ③ 本仓空库位（`empty_location`）」；哪怕商品当前零库存，首次入库或断货补货上架仍能精准指路，扫码偏离仍走既有「连扫两次确认 + `deviatedFromSuggestion` 留痕」软引导。
- **PDA 找货数量与容器明细**。 `GET /api/inventory/query-by-product` 指定 `keyword` 或 `productId` 中的一种。按名称、货号、编码和条码搜索字面值，优先精确匹配。关键词最多返回 20 种，以 `hasMoreProducts` 提示缩小范围。每种商品先对可见仓内所有在库、余量为正、非历史兼容、未删除的容器按基本单位汇总。已锁定取任务锁非空的余量，可拣为未锁余量，不代表排除销售预占后的可承诺数量。无现货的商品仍能查到绑定。
  - 商品资料、汇总、按库位排序的容器与绑定共用只读快照。明细按 `containerPage: { page, pageSize, total }` 翻页。关键词仅取第一页，各组分配的条码数相同，一次响应的明细合计不超过 200 条。后续指定 `productId` 与原组的实际页长查指定页，返回该商品的最新汇总和该页，不能用某页明细代算总量。可选仓库、编号、页码与页长只接受单值正整数，页长最多 200。回归见 `tests/helpers/productLookupTotals.js`、`tests/warehouse-masterdata.smoke.test.js`。
- **按货架和库位查货**。当前仓的标识解析、货架绑定、汇总和可见来源明细须在同一只读快照内完成。库位的条码与编码同时命中不同记录时返回 `409 LOCATION_CODE_AMBIGUOUS`，不能把歧义交给自动选位。货架汇总排除历史兼容条码，按库位扫描保留历史条码。两种入口都只计余量大于零的未删除在库容器。
  - 按商品基本单位精确分组，大小写不同的单位分开。返回完整条码数、SKU 数和 `summary.unitTotals`。多单位、单位缺失时 `summary.totalQty` 为 `null`，缺单位的组只提供箱数和商品数。空位置为零。可按 `page`、`pageSize` 逐页读取，`containerPage` 返回本页范围与完整箱数，每页最多 200 条。见 `tests/helpers/placeLookupTotals.js`。
- **按商品找货与货架反查（`inventory.service.js`）**：`queryByProductKeyword` 改为以 `product_items` 为主体检索（支持 `P…`/商品条码/编码/货号/名称，零库存商品亦可查到本仓绑定货架/库位），返回 `bindings`、`totalQty`、`availableQty`、`lockedQty` 与在库容器明细；新增 `GET /api/inventory/query-by-rack` 支持扫货架码（`H…`/`RCK…`/编码）查看已绑商品与该货架全部在库容器；`queryByBarcode` 同步附带 `productBindings`。

### 商品标签识别

货架绑定与库内移库复用 `findProductForScan`。库存箱、散件盒仍先走各自的容器校验。商品标签先查未删除的商品编码和商品条码，即使两个字段都命中同一商品也只计一次。匹配多个商品时返回 `409 PRODUCT_BARCODE_AMBIGUOUS` 并提示核对，不根据启用状态或数字后缀猜测。均未匹配时才尝试旧 P/PRD 数字编号，货架绑定另保留货号兜底。货号匹配多个未删除的规格时返回 409 `PRODUCT_ARTICLE_AMBIGUOUS`，停用档案仍参与判定。若同时提供商品编号和扫码内容，两者必须一致。箱码正在作业时提示稍后重扫。停用商品仍不能新绑定。保留既有绑定和已有库存。

## 销售历史价

明细的历史价供员工主动点选。只在当前客户和可见行仓内选取未删除、非草稿、未取消的销售单，先按单位与来源筛选，再取最近记录。原普通单使用单价字段，保留四位小数，不用已收至分的金额反推。未记录辅助单位的旧单仍须有明确且相同的基本单位。录入单位不符、换算率不为一或数量口径不一致时跳过。

分仓时，旧辅助单位可能无法按两位小数分到各仓，原流程会改以基本单位记账。此时折算价仍不属于可选历史价。服务端把原行单位和换算依据保存在 `split_price_origin`，随父行、拆出行及再次分仓保留。只改备注或数量继续沿用来源，按当前单位实际改价后使用新报价。原行转入成套单时，按原行号和商品识别同价沿用的普通组，换仓或增减量仍保留这一限制。改为当前自动报价、实际改价或另加同商品的独立普通组不受影响。迁移 361 仅增加可空 JSON 列。若同名列的定义或用途与预期不符，升级停止并提示核对。迁移不回填旧数据，既有分仓已经丢失依据的行无法仅凭数量和金额追溯原单位。

成套销售只取仍有效的普通组及其现有数量，核对仓库、商品和单位快照。纯套装的配件分摊价、混合物理行的平均价均不提供填价。没有合适记录时保留现有输入。此查询不参与自动定价，不改折扣、历史单或账款。回归见 `test:wave-and-route-guards` 和 `smoke:sale-commercial-lifecycle`。

## 销售列表分页

销售列表先在同一个 SQL 语句中按整单仓库范围、查询条件和状态筛出本页订单 ID，再关联本页的成交依据、最近任务、应收与客户信息。明细只汇总本页，列表总数和状态分布仍按各自完整范围计算。普通列表按创建时间和 ID 倒序。待办保留任务申请、授信待办及其他订单的优先顺序，同档按创建时间和 ID 正序。关联后再使用相同排序，避免同一时间的订单在翻页时重复或缺失。

## 执行期单任务改单的数量、金额与申请回放

普通销售单分批或多仓派发后，通过 `POST /api/sale/:id/adjustment-requests` 指定 `targetTaskId` 申请调整单个任务。PDA 只核查现场能否截停，ERP 依据可截停回报确认，执行期直调 `PUT /api/sale/:id/adjust` 仍被拒绝。以下规则也适用于旧客户端的单任务申请。

- 原始输入先按商品精度校验，允许小数的商品也只收两位。占库期的保留与释放、执行期的增减、未拣量抵扣和拆包归还均按百分位计算差量。例如 1.01 米减到 1 米只释放 0.01 米，反向增加时只补占 0.01 米。用 `smoke:sale-adjustment` 同时核对实物、任务、流水、订单预占和成交金额。
- 已拣商品整行移除后，待归还数量仍按仓库存放的实物与原任务核对。两批任务各需归还 2 件时，处理第一批只释放 2 件，第二批仍占 2 件。同一批有两箱时，第一箱放回后仍保留该项完整预占，第二箱和本项拆箱全部办完才释放。其他任务允许按原权限调整，不能借用这部分待还预占。
- 差异数量以目标任务的实需数量为准。整单数量加上该任务的变化量后，仍须覆盖已出库数量。折扣和授信按调整后的整单金额校验，其他仓和未涉及的商品金额保留。例如原单 10 件，每件 10 元，分两批 4 件、6 件。尚未发货时，第一批调为 5 件，任务增加 1 件，整单合计 11 件、110 元。
- 首次实际出库已冻结[原成交依据](cash-cents-policy.md)时，申请和 ERP 确认都核对原行身份、商品、仓库、单价和数量上限。已发 6 件后余 4 件减为 3 件或再恢复为 4 件均可依原流程办理。超过原行数量、换价或新增行会在原出库规则下失败，因此申请时即返回 `409 SALE_ADJUSTMENT_FROZEN_SOURCE_CONFLICT`，不挂起任务。若申请后另一任务先发货，再确认遇冲突则回滚，保留原申请供 ERP 撤回。增量另开销售单。此核对不生成、重写冻结依据或重算已发应收。
- 确认前重新计算差异。旧申请的商品、数量、价格、方向或整单金额与当前执行结果不一致时返回 `SALE_ADJUSTMENT_SNAPSHOT_CHANGED`，申请和任务继续挂起。由 ERP 撤回，重新申请并交 PDA 核查。已完成的同键回执通过当前范围校验后仍可回放。
- ERP 查看改单历史、撤回或确认时核实销售单头、全体明细、申请和目标任务的仓库。原销售明细已删除时仍校验历史申请及任务仓。撤回先核实所属订单，再处理当前或历史请求键。PDA 按当前设备和账号可作业的仓库核查，保留原岗位限制。

调整后的行金额与普通新单同用 `productCents`。数量和单价分别转成定点数，再相乘并按分四舍五入，避免 `9 × 9.98` 的浮点尾差造成超精度误报。回归见 `tests/batch3-delivery-adjust-shortage.test.js`、`tests/sale-adjustment-approval.test.js`、`tests/sale-adjustment.smoke.test.js` 和 `tests/go-live-runtime.smoke.test.js`。

## 2026-12-10 ERP 与 PDA 岗位职责闭环（改单 1A、期初审批、盘点权责拆分、下架 ERP 仓库发货）

- **彻底下架 ERP「仓库发货」页面**：移除 `frontend/src/pages/warehouse-shipping/` 及路由注册，所有出库拍照、逐箱核对与确认出库统一由已确定作业仓的 PDA 在 `/pda/ship` 执行。
- **执行期销售改单 1A（迁移 `336`）**：销售在 ERP 提交改单申请后挂起对应仓库任务；仓库作业员在 PDA「改单确认」仅核查现场实物并回报「可截停（状态 `5`）」或「无法截停（状态 `6` + 原因）」，不再直接批准/拒绝改单（旧接口返回 `410`）；由 ERP 销售侧据此点击「确认改单生效（`5 → 2`）」或「终止改单并恢复原任务（`1/5/6 → 4`）」。
- **期初导入部分成功时的处理**。仓库尚未开始核实时，可修正缺失的商品资料后续传原文件。已经开始核实或关闭的批次保留原明细及审批结果，ERP 将未能追加的行列为失败。只将失败行另存为新文件导入，新批次仍须经 PDA 核实、ERP 审批和 PDA 落账。
- **按商品追溯期初条码**。旧导入的文件 ID 与期初批次 ID 可能相同。明确为旧导入时查原文件，期初建标仅在原仓可见、批次已完成且未删除、批次号与商品、建标箱和条码均能对上时显示期初批次。缺少凭据或来源矛盾时保留本仓实物和既有快照，不借用其他文件的名称或行数。
- **期初核实逐箱防漏扫与 ERP 差异确认（迁移 `337`）**：PDA「期初核实」逐箱核对系统账面在库箱，缺失箱必须显式登记缺失原因（禁止静默漏扫导致误清零）；全部明细核对完成后由 PDA 提交「提交 ERP 差异确认（`1/2 → 5`）」，ERP 在库存管理页「期初待确认」审核差异并点击「确认通过（`5 → 6`）」或「驳回重核（`5 → 2`）」，最终仅由 PDA 从状态 `6` 执行落账（`6 → 3`）。
- **ERP/PDA 权限彻底拆分（迁移 `338`）**：拆分 `stock.outbound.execute`（PDA 其他出库执行）、`stockcheck.approve`（盘点结果确认，现由授权人员在 PDA 审批）、`inbound.order.void_execute`（PDA 撤回收货执行）、`stock.init.execute`（PDA 期初核实执行）与 `pda.warehouse.execute`（库房现场作业资格），回收销售员（`sales`）误授的 `return.order.execute`。

## 2026-12-09 库存作业边界收口：ERP 仅决策审批、PDA 专属执行物理库存变更

- **采购退货出库独立队列与多箱逐箱核对（迁移 `329`）**：新增 `warehouse_task_return_verifications` 表与 `POST /api/warehouse-tasks/:id/verify-return-barcode`、`GET /api/warehouse-tasks/purchase-return-queue`；退货出库任务发运事务内经 `assertTaskReturnBoxVerificationClosure` 强校验全部锁定库存条码逐箱核实（否则 `409 RETURN_BOXES_UNVERIFIED`），PDA 新增 `/pda/purchase-return` 专用队列。
- **其他出库与报废出库两段式（迁移 `330`/`331`）**：ERP 库存页由原直扣出库改为发起「其他出库申请」（`stock_outbound_orders`，零扣库），报废单 ERP 仅保留审批/驳回（移除「执行报废」）；仓库统一在 PDA `/pda/misc-outbound`（「其他报废出库」）逐箱扫描实际来源库存条码并经 `deductFromSpecificContainers` 落账，支持稳定 `X-Request-Key` 幂等重放。
- **采购收货两段式全容器逐箱撤回（迁移 `332`）**：ERP「撤回收货」改为调用 `POST /api/inbound-tasks/:id/request-void` 标记待撤回（校验应付/锁定/调拨前置条件，不改容器与库存），支持 `cancel-void` 撤销申请；仓库在 PDA `/pda/inbound-void`（「收货撤回」）逐箱扫描该收货单下**全部未上架（status=4）与已上架（status=1）库存条码**（`POST /:id/void-verify-container`）核实无误后，再执行 `POST /:id/void-receipt` 作废容器并反冲应付（漏核任一箱返回 `409 INBOUND_VOID_BOXES_UNVERIFIED`）。
- **小满普通盘点确认后直接下发**。历史工具名 `stockcheck.create_draft` 不改变实际结果。员工明确下发并核对仓库和抽盘商品后才能确认。只要求存草稿或范围不清时先询问。旧卡须刷新后再确认，不能按旧版草稿说明直接下发。拣货异常转盘点草稿仍是独立入口。
- **盘点由电脑下发，仓库在 PDA 实盘、审批和落账**。电脑选择仓库和范围下发任务，也可核对、调整或取消尚未发出的草稿。任务下发后，电脑只查看进度和实际结果。未盘保持空值，只有现场明确确认盘零才记 0。历史手填接口返回 410。
- **盘点审批仍然必需**。任务从草稿下发或直接创建后进入盘点中（1）。现场扫码完毕提交审批（`1→4`）。无论有无差异，有 `stockcheck.approve` 的人员在本仓 PDA 核对后批准（`4→5`）或驳回重盘（`4→1`）。批准不改库存，只有具备落账权限的作业人员执行 `submit`（`5→2`）时才调整容器与库存。盘盈新建的 `PENDING_PUTAWAY` 标签必须复扫确认。
- **期初库存导入两段式核实（迁移 `333`）**：`POST /api/import/stock` 仅将 Excel 数据暂存至 `stock_init_batches` / `stock_init_items`（零容器、零库存写入）；仓库在 PDA `/pda/stock-init`（「期初核实」）按商品扫描已有条码或选库位建新标并复扫确认，全部核实后由 PDA 调用 `/complete` 正式落账。
- **调拨在途到货差异审批闭环（迁移 `334`）**：ERP `force-close` 仅保留无在途库存条码的纯未发短发结案；若存在未入库在途条码返回 `409 TRANSFER_IN_TRANSIT_DISCREPANCY_REQUIRED`，必须由调入仓 PDA 发起 `POST /api/transfer/:id/discrepancy/report` 登记差异（锁定 `scan-in`），经 ERP 审批（`approve`）或驳回（`reject`）后，由调入仓 PDA 调用 `execute` 核对在途依据一致后置 `VOID` 且同事务置 `has_transfer_history = 1` 并结案（`closed_reason = 'discrepancy_closed'`）。

## 2026-12-09 PDA 闭环加固：出库服务端逐箱核验、退货防重、调拨禁扫散件盒与单次百箱封顶

- **出库逐箱扫码核验服务端落库（迁移 `326`）**：`POST /api/packages/:id/verify-ship` 在事务内校验任务处于 `SHIPPING(6)`、无取消/改单挂起、箱态为 `status=2` 后记录 `packages.ship_verified_at` 与 `ship_verified_by`，跨刷新/换机保留已扫进度；`warehouse-tasks.ship.js` 确认出库时经 `assertTaskPackagingClosure(..., { requireShipVerified: true })` 强校验所有非作废已完成箱均已核验（`409 PACKAGES_SHIP_UNVERIFIED`），对已完成箱执行 `addItem`/`removeItem` 会自动重开箱态并清空核验记录。退货待出库列表（`listReturnOutPending`）排除 `adjustment_requested_at IS NOT NULL` 挂起单并附带 `lockedBarcodes` 供 PDA 扫码解锁。
- **拣货/分拣/退货/调拨强门禁**：`warehouse-tasks.pick.js` `readyToShipWithinTransaction` 检查本任务若存在未释放的 `status=4` 取货标打印任务，返回 `409 PICK_LABELS_AWAITING_PRINT`；`sorting-bins.service.js` 禁用商品码 `LIKE %code%` 模糊匹配并改为精确匹配 `barcode`/`article_number`，且返回准确未分拣增量 `remainingSortableQty`；`transfer.service.js` `scanOut` 禁止扫散件盒（`container_type=2` 或 `B…`，返回 `400 TRANSFER_PLASTIC_BOX_FORBIDDEN`）；`return-tasks.service.js` 的 `receive` / `check` 对标采购收货增加 30 秒同单同商品重复提交检测（`409 DUPLICATE_SCAN_CONFIRM_REQUIRED`，二次带 `confirmDuplicate: true` 放行）；采购收货与退货质检分箱单次封顶 `<= 100` 箱；`todo-counts.service.js` 新增 `pendingConfirm` 统计并将调拨角标覆盖至 `status=3` 仍有未出库明细的调出仓。

## 2026-12-09 分拣与复核同页协同（边拣边入格 + 复核员逐件再扫码确认后方可装箱）

- **「分拣 + 复核」同页协同，与「打包」保持独立**：
  - 放开 `WT_STATUS.PICKING(2)` 边拣边分拣：`sorting-bins.service.js`（`resolvePickCode` / `scanProduct`）与 `warehouse-tasks.sort.js`（`sortTaskWithinTransaction`）均支持 `PICKING(2)` 与 `SORTING(3)` 阶段扫已拣整箱 `I` 码或塑料盒取货码 `I` 码放入分拣格。
  - 拣货员放入分拣格只记分拣入格事实（`sorting_bin_items`、`sorted_qty`），**不自动跳过复核**；整单所有明细拣齐且全部放入分拣格后，任务严格推进至 **`WT_STATUS.CHECKING(4)`（「待复核」）**（包括 `readyToShipWithinTransaction` 中已全量边拣边分拣的任务直接 `PICKING(2) → CHECKING(4)`）。
  - 复核员在「分拣复核（`/pda/sort`）」内切换到「复核确认」模式（或扫描分拣格码/从分拣格明细页点击「去复核确认」），核对格内实物无误后逐件再次扫描整箱码 / 取货码（`POST /api/scan-logs/check`）；全部商品扫描确认（`checked_qty === picked_qty` 且通过容器复核闭合校验）后，才推进至 **`WT_STATUS.PACKING(5)`（「待打包」）** 允许进行装箱打包。打包与出库保持独立环节。
- **销售单加急与仓库任务优先级联动**：迁移 `323_sale_orders_is_urgent.sql` 为 `sale_orders` 增加 `is_urgent` 字段；销售新建/编辑草稿可直接勾选「加急订单」，派发仓库任务（`createForSaleOrder`）自动写入 `warehouse_tasks.priority = 1`；未终态销售单（状态 `1/2/3/6`）亦可通过 `PUT /api/sale/:id/urgent` 一键切换加急并同事务同步更新该单全部进行中仓库任务的 `priority`（同步记录销售单时间线事件），PDA 出库全链路实时置顶并展示红色「加急」标识。
- **PDA 打包双页签（装箱 / 已装箱）与待打包期内已封箱调整**：`/pda/pack/:id` 拆分为「装箱」与「已装箱」两页。进入「装箱」页时若存在未装商品且无进行中箱，自动新建一个箱；上半部分显示当前箱「已装明细」，下半部分显示订单「未装明细」，点击「装完此箱」后归入「已装箱」页。任务尚处于 `WT_STATUS.PACKING(5)` 期间，允许在「已装箱」页点进任意已封箱（`status = 2`）查看明细、扫码补装（`addItem`）、删除明细（`removeItem`，退回「装箱」页未装明细）或整箱作废（`voidPackage`，同事务取消未完成的 `print_jobs` 与未提交的 `logistics_waybills`）；`packDone`（`5→6`）校验仍禁止未封箱的非空箱与被清空的已完成空箱进入待出库，并自动清理未装任何商品的空草稿箱。
- **PDA 拣货异常纯记录 + 专用审查页一键转盘点草稿**：迁移 `324_shortage_review_and_stockcheck_draft.sql` 为 `warehouse_task_shortages` 增加 `stockcheck_id`/`stockcheck_no`、为 `inventory_checks` 增加 `source_type` 并清理历史 `shortage_reported_at` 挂起位。PDA 上报「实物短缺 / 商品破损 / 库位无货」无需手填缺口数量，且**仅做登记、不挂起任务、不影响销售单流转**（取消原「按实拣短发」与销售单报缺横幅；如实物不够发由拣货员线下联系客服走正常改单/部分发货）。所有异常汇总至 ERP 专用页面「库存 → 库存作业 → 拣货异常记录（`/stockcheck/shortages`）」，负责人查看本仓当前在库容器快照后，可单条或同仓批量一键转为**盘点任务草稿（`inventory_checks.status = 0`）**，草稿不下发 PDA，核对/移除明细并点「确认下发（`0 → 1`）」后才进入 PDA 扫码盘点池。回归接入 `tests/batch3-delivery-adjust-shortage.test.js` 与 `frontend/src/pages/stockcheck/shortages.test.tsx`。
- **销售退货改为「收货点收（不打标）→ 质检按合格品分箱打标 → 扫码上架」**：`POST /api/return-tasks/:id/receive` 改为支持 `{ productId, qty }`（向后兼容旧 `packages`），仅登记实收并维护内部 `PENDING_QA` 待检池、**不再提前入队打印标签**；`POST /api/return-tasks/:id/check` 新增 `passedPackages: [{ qty }]` 参数（向后兼容旧 `passedQty`），在 `allocateQaContainers` 内按 FIFO 扣减/作废已耗尽的 `PENDING_QA` 池，严格按用户录入的每箱数量生成独立 `PENDING_PUTAWAY` 容器并**仅对合格上架箱入队打印 ZPL 标签**（不合格量单独生成 `REJECTED` 容器但不打上架标）；PDA `sale-return-receive.tsx` 在质检阶段提供与采购收货同款的「逐箱录入 / 一箱装完 / 等量批量」编辑器，确认并打印后进入 `sale-return-putaway.tsx` 扫码上架。

## 2026-12-08 推荐库位整零搭配、彻底移除大箱散拣与一大箱拆多小箱（`codex/fix-pda-webview-color-mix-fallback`）

- **彻底移除拣货环节大箱散拣**：`pick-strategies.js` 与 `scan-logs.service.js` 在全部非返货拣货场景（销售出库 `sale_out` 与采购退货 `purchase_return`）下均严格禁止普通大箱（`container_type = 1`）部分拣货（`qty < remaining_qty` 一律 `400 WHOLE_CASE_PARTIAL_PICK_FORBIDDEN`），仅允许整箱拿走（`qty === remaining_qty`）或塑料盒（`container_type = 2`）拆零取货；PDA 拣货页（`pda/task.tsx`、`pda/picking-sku.tsx`）扫码前同步拦截超大普通箱，不再提交非法散拣请求。
- **任务出库的箱号与单价**。销售、套件、关联处置、采购退货和返货出库用任务明细编号匹配 PICK。扫码记录指向实际拿走的库存条码或从散件盒取出的独立取货码。出库前逐行核满数量，锁定实物后再核每个条码和数量。多行同品的价格跟随扫码对应的原行，禁止按入库顺序重新分配单价。例如两箱分别退 2 件 × 11 元和 1 件 × 7 元，扫码顺序与入库顺序相反也须保留各自的箱号和价格。返货仍另查预锁整批、逐箱核验及留证照片。
- **推荐库位整箱优先凑整 + 零头配塑料盒**：新增 `backend/src/modules/warehouse-tasks/pick-suggestions.js`，在 `getPickSuggestions`、`getPickRoute` 与 `getMySkuPickDetail` 中统一按「普通箱余量 ≤ 待拣量由大到小凑整（同余量按库位与 FIFO）→ 零头优先匹配塑料盒（单盒够取优先）」规划组合并返回 `recommended` / `suggestedPickQty` 与 `pickPlanSummary`；余量大于待拣量的超大普通箱不再混入可扫推荐，存在未凑齐零头缺口时直接展示拆箱/补塑料盒快捷引导。
- **拆箱支持一大箱拆多个小/中箱（I → 多 I，不依赖塑料盒）**：`containerEngine.js` 新增 `splitContainerToCases`、`inventory.split.js` 新增 `splitContainerToCasesOp` 与接口 `POST /api/inventory/containers/:id/split-cases`，支持等量（如 100 拆 4×25）或逐箱清单拆分生成多个普通整件 `I` 码（支持全量拆完清空原箱或保留余量，同事务锁序 `lockStockDimension → 容器 FOR UPDATE`、幂等回执与批量打标）；PDA `/pda/plastic-box` 新增「整件拆成多小箱」入口，`/pda/split` 支持在「拆出散件盒」与「拆成多个小箱」间切换。回归接入 `npm run test:inventory-lock-order`（`tests/pick-suggestions-and-no-whole-case-partial.test.js`）。

## 2026-12-08 普通整箱一码到底分拣装箱与销售详情取货口径修正（`codex/fulfillment-batch1-credit-waybill`）

- **普通整箱「一码到底」分拣与打包**：`sorting-bins.service.js`、`warehouse-tasks.sort.js` 与 `packages.service.js` 放开本任务已拣的普通整箱容器（`scan_purpose=1`、`source_container_id IS NULL`）按容器条码 `I…` 直接执行分拣入格与复核后整份装箱，并继续向后兼容旧商品码路径。普通整箱与旧商品码共享「非塑料盒取货标签」配额池（分拣上限 `picked - 标签总额 - 已扫整箱`，打包上限 `checked - 标签复核量`），任一路径占满后另一路径立即 `409` 拒绝，绝不超量、绝不侵占塑料盒取货标签份额；标签补打（`print-jobs.label-command.js`）继续只认 `source_container_id IS NOT NULL` 的塑料盒取货标签。回归接入 `npm run smoke:pick-code-downstream`（`B3a-S15`）、`npm run smoke:pack-quota`（`B3b-S8`）与 `npm run smoke:pick-label-reprint-lifecycle`。
- **销售单详情取货数量只统计拣货扫码**：`sale.detail-query.js` 查询 `scan_logs` 增加 `AND COALESCE(scan_purpose, 1) = 1`，避免复核扫码（`scan_purpose=2`）混入销售单「作业进度 → 取货数量」与「拣货明细」导致数量翻倍。

## 2026-12-08 执行期修改订单商品须先申请并经 PDA 仓库同意（`codex/fulfillment-batch1-credit-waybill`）

- **执行期防绕过审批闭环**：迁移 `322_sale_order_adjustment_requests.sql` 新增 `sale_order_adjustment_requests` 表；草稿（`1`）与未发库房的占库期（`2/6`）订单仍允许销售直接修改，已发送到库房（状态 `3` 或存在活跃仓库任务）的订单禁止直调 `PUT /api/sale/:id/adjust`（外部请求一律 `409 SALE_ADJUSTMENT_APPROVAL_REQUIRED`）。
- **申请挂起 + PDA 同意/拒绝/撤回**：销售通过 `POST /api/sale/:id/adjustment-requests` 提交带改前/改后商品明细差异快照的改单申请，立即给目标 `warehouse_tasks` 置 `adjustment_requested_at = NOW()` 暂停仓库作业并点亮 PDA「改单确认」待办角标；PDA 在 `/pda/adjustments` 查看明细差异并点击「同意修改」（`POST /api/warehouse-tasks/adjustment-requests/:requestId/approve`，同事务执行改单生效，若减量命中已拣/已打包实物无缝转入拆箱/扫码归还库位）或「拒绝」（`POST /api/warehouse-tasks/adjustment-requests/:requestId/reject`，填原因并立刻清挂起恢复作业）；销售亦可在审批前主动撤回（`POST /api/sale/:id/adjustment-requests/:requestId/cancel`）。回归接入 `npm run test:sale-order-contract`、`npm run smoke:sale-adjustment` 与 `frontend/src/pages/pda/adjustment.test.tsx`。

## 2026-12-07 批次 4：出库与拣货执行策略化重构（`codex/fulfillment-batch1-credit-waybill`）

- **策略适配器收敛**：新增 `backend/src/modules/warehouse-tasks/strategies/ship-strategies.js` 与 `pick-strategies.js`，分别将 `warehouse-tasks.ship.js` 的 4 类出库模式（`ordinary_sale_out` / `kit_sale_out` / `purchase_return` / `sale_return_out`）和 `scan-logs.service.js` 的 4 类拣货模式（`extract_plastic_box` / `forbid_whole_case_partial` / `lock_whole_container` / `sale_return_reverse`）从交织的多重条件分支收敛为统一策略分发与身份核验，外部契约、锁序、事件与错误码清晰一致。
- **废弃状态收口**：`warehouse-tasks.pick.js` `startPicking` 明确仅兼容历史残存的 `WT_STATUS.PENDING(1)` 记录，现行新建任务直接以 `PICKING(2)` 启动。回归接入 `npm run test:sale-order-contract`、`test:disposal-handling`、`test:purchase-return-lock-budget`、`test:accounting`、`test:qty-precision-coverage` 与 `test:loop-closure-guards`。

## 2026-12-07 批次 3：未出库收货物流变更、单任务改单与 PDA 拣货报缺（`codex/fulfillment-batch1-credit-waybill`）

- **未出库独立修改收货与物流信息（`PUT /api/sale/:id/delivery-info`）**：`sale.delivery-info.js` 允许状态 `1/2/3/6` 销售单在不改动客户、仓库、商品明细、单价与库存预占的前提下独立更新收货人/电话/地址、承运商、运费方式与快递产品；锁关联非作废 `logistics_waybills` 同步核对——已提交直连平台或取号中的运单返回 `409 DELIVERY_INFO_WAYBILL_SUBMITTED`。取号中只能等待结果，结果不明须先核实，已提交的直连运单须确认快递平台已取消后按物流页原规则作废。菜单显示锁定，弹窗区分运单与箱贴、面单打印原因。未提交运单同事务刷新快照（切为非直连时自动作废原未提交直连运单）。ERP 销售详情页新增「改收货/物流」弹窗，原明细改单继续保持 `headerReadOnly`。
- **多仓/分批订单单任务级执行期改单**。通过 `POST /api/sale/:id/adjustment-requests` 传 `targetTaskId`，按本页「执行期单任务改单的数量、金额与申请回放」核对。严禁削减已出库量（`SALE_ADJUSTMENT_BELOW_SHIPPED`），沿用三层吸收（未拣→拆箱→归还库位）与增额授信校验，仅挂起目标任务。
- **PDA 拣货现场报缺/破损异常上报与处置闭环**：迁移 `321_warehouse_task_shortage_reports.sql` 新增 `warehouse_task_shortages` 表与 `warehouse_tasks.shortage_reported_at`；PDA 拣货页（`pda/task.tsx`）可上报实物短缺/破损/库位无货并挂起任务（阻断 `ready` / `ship` 推进，返回 `409 WAREHOUSE_TASK_SHORTAGE_PENDING`）及推送站内通知；销售/主管在 ERP 销售详情处置条一键「已补货恢复拣货（`resume`）」或「同意按实拣短发（`short_ship`，同步减量并精准释放缺口预占）」。回归接入 `npm run test:sale-order-contract` 与 `frontend/src/pages/pda/task.test.tsx`。

## 2026-12-07 批次 2：严禁普通大箱直接散拣，散货统一经拆箱/塑料盒拣取（`codex/fulfillment-batch1-credit-waybill`）

- **普通大箱只允许整箱拿走，严禁直接开大箱散拣**：普通销售出库（`sale_out`）扫普通库存大箱（`container_type = 1`）时，仅允许整箱全量取货（`qty === remaining_qty`）直接锁定带走；若扫码数量小于箱内余量（`qty < remaining_qty`），`scan-logs.service.js` 通过 `pick-strategies.js` 直接返回 `400 WHOLE_CASE_PARTIAL_PICK_FORBIDDEN`（不锁原大箱、不扣库存、不产生半箱与整箱独占堵车），明确引导先通过「容器拆分（`/pda/split`）」或「补货入塑料盒（`/pda/fill`）」转为散件后再从塑料盒扫码取货。
- **塑料盒拆零与 PDA 现场引导**：塑料盒（`container_type = 2`）继续走 `containerEngine.extractFromPlasticBoxToTask` 即时扣盒拆出独立取货码（`source_ref_type = 'plastic_box_pick'`）并打印 `pick_label`；PDA 拣货页（`pda/task.tsx`）在触发 `WHOLE_CASE_PARTIAL_PICK_FORBIDDEN` 时展示醒目提醒并提供「去拆箱」「去补塑料盒」一键跳转按钮。采购退货与销售退货返货保持原路径。回归接入 `npm run test:inventory-lock-order`、`tests/concurrency-guards.smoke.test.js` 与 `frontend/src/pages/pda/task.test.tsx`。

## 2026-12-07 订单派发授信前移与直连快递出库强闭合（`codex/fulfillment-batch1-credit-waybill`）

- **授信硬闸门前移至发送库房前（出库确认不再拦授信）**：`sale.credit.js` 抽出共用 `assertCreditWithinLimit`；`sale.service.js` `ship()` 在 `sale_orders` 锁、物料仓 `FORCE INDEX (idx_order_id) FOR SHARE` 当前读与挂起态核对之后、现货硬闸门与建仓库任务之前强制校验客户授信额度与有效超额审批，未通过直接 `409 CREDIT_LIMIT_EXCEEDED` 阻止下发库房（避免超额单白走拣货/打包/直连打单流程）。单据通过授信进入库房后，PDA 出库确认（`warehouse-tasks.ship.js` `shipWithinTransaction`）不再拦截授信、不再锁 `sale_customers`，避免打包贴单后卡死出库月台。
- 占库、补占和发送库房使用超额批准时，先锁定批准和原始明细。有截止时间的批准取得锁后重新按数据库当前时间核对。预占、仓库任务及回执写在同一事务内，提交前按同一销售单及批准主键再查一次。等待库存锁跨过有效期时拒绝本次操作，已提交的预占和派发保持原样，同键查询仍按原权限返回成功回执。
- **直连快递电子面单出库强闭合与 PDA 展示**：`logistics.direct-closure.js` 新增 `queryTaskDirectWaybillSummary` 与 `assertTaskDirectWaybillClosure`。对启用直连电子面单（`platform_code IN ('sf','deppon')` 且 `waybill_enabled = 1`）的 `sale_out` 任务，PDA 扫箱码（`packages.service.getByBarcode`）与任务详情（`warehouse-tasks.query.findById`）透出 `directWaybillSummary`，出库确认前强校验全部非作废直连运单已取号成功（`status = 3` 且 `tracking_no` 非空），否则返回 `409 DIRECT_WAYBILL_PENDING` / `DIRECT_WAYBILL_FAILED` / `DIRECT_WAYBILL_MISSING`；PDA 出库页（`pda/ship.tsx`）直观展示运单状态、单号并提供刷新入口。非直连或已暂停直连承运商、以及退货出库任务不受拦截。回归接入 `npm run test:direct-express`、`npm run test:approval-list-batches` 与 `frontend/src/pages/pda/ship.test.tsx`。

## 2026-12-05 财务全链路退货解耦与入库运费去向语义（`codex/finance-full-loop`）

- **退货与退款解耦（先退货、后转信用余额，自由退款或抵扣）**：销售退货与采购退货执行时允许 `paid_amount > new_total` 不再 409 硬阻断仓库收货/出库；退货按实际合格量冲减账款总额后，超出净额的已收/已付自动留痕为 `excessPaidAmount`（`balance` 夹断至 0），财务可在账款页一键「转客户预收 / 供应商预付余额（`POST /api/payments/:id/convert-excess-to-advance`，零现金流，可抵扣后续订单）」，或发起现金退款（客户退款单强制制单与确认分离，供应商退款放开 `PR status IN (1, 2, 3)` 并修复 `findById` 状态误判）。
- **采购入库运费去向与严格不含税成本红线**：延续「`avg_cost` 与 `1405 库存商品` 严格按不含税计算、入库运费永不计入商品成本」原则；`inbound_tasks` 新增 `freight_settlement_mode`（`none`/`supplier_ap`/`carrier_pool`/`expense_claim`）与 `freight_payable_id`，选择 `supplier_ap`/`carrier_pool` 且 `freight_amount > 0` 时，上架审核结算同事务自动挂入 `6601` 费用应付，避免运费沦为备注孤岛。
- 分批出库已有应收时，销售回写先按编号锁有效对账单，再锁该笔应收并当前读成员。若财务在此期间已建单、移单或删单，返回 `409 PAYMENT_STATEMENT_CHANGED`。由仓库出库事务同时回滚任务状态、实发数量、容器、预占、应收和回执。刷新核对后可用原键重试。退货与出库交错完成后，月结单按最终实际应收重算。分批取消后重新核算应收也复用相同校验。见 `smoke:sale-commercial-lifecycle`、`test:disposal-handling`。
- **授信敞口与对账投影自洽**：`creditExposure.js` 对已冻结且变更原行数量的普通分批订单，按冻结成交净额与累计已发净额的差计算在途敞口。未改量等其他订单仍按未发商品的金额占比分摊。合计后扣减客户未核销预收余额 `payment_receipts.balance`；`sale.shipment-command.js` 与 `logistics.freight.js` 写 `payment_records` 时遵循「对账单→账款」锁序并同事务调用 `refreshSettlement`，消除核销/退款预览 409 死锁。

销售列表与详情保留原 `totalAmount` 和 `discountAmount`。可按第二版普通冻结依据核验时，另返回 `frozenNetAmount`（当前数量的成交净额）、`shippedNetAmount`（累计已发成交净额）、`unshippedNetAmount`（前两者之差）。这些数均在退货和回款之前，不能当作待收余额。冻结明细不得出现在响应中，无法核实的历史单据不补零。额度判断不得以损坏的冻结记录推断新授信。见[授信与金额规则](finance-permission-time.md)。

## 2026-12-05 销售全链路闭环优化（`codex/sale-loop-optimization`）

- **销售订单授信/改单/主数据闭环**：`sale.service.js` 占库期（2/6）与执行期（3）改单增额统一通过 `assertCreditForAdjustedOrder`（锁定客户行校验信用额度与有效超额审批，防改单增额绕过信控）；先按商品和仓库锁定本次增减及保留的采购绑定维度，重建明细后调用 `sale.adjustment-bindings.js` 的 `syncExpectedBindingsAfterRebuild` 保持 `sale_order_expected_bindings.sale_order_item_id` 有效关联；占库期改单若删除全部已占明细自动退回草稿(1)并保持批次写入 `VALUES ?`；`requestAdjustment` 对普通单与套单统一拒绝修改头字段（`SALE_ADJUSTMENT_HEADER_READ_ONLY`）；`releaseStock` 按 `(product_id, warehouse_id)` 升序释放防 AB-BA 死锁；`cancel` 部分发货结案同步更新 `entry_qty` 并自动取消未完结超额授信申请（`cancelPendingCreditOverrides`）；`deleteOrder` 对存在待退回/待改单确认任务的普通单与套单统一拒绝删除；`price-lists.service.js` 打通 `bindCustomer` 绑定专属价格表 `price_list_id`、更新同步客户名与防删在用价格表（`409 PRICE_LIST_IN_USE`）；`customers.service.js` 补查资金/收款/授信表引用，授信变更审计入事务，并新增 `GET /api/customers/:id/performance` 与 ERP「客户绩效」弹窗。
- **波次/直连运单/装箱单与仓配执行修复**：`picking-waves.service.js` `cancel()` 改为解散波次（`status → 5`）释放成员任务，不再对 `sale_out` 任务调用必然 409 的 `cancelWarehouseTask`；`logistics.service.js` `voidWaybill` 对已提交顺丰/德邦直连单保留默认 409 防护，并新增受控 `confirmExternalCancel`（须填写原因，释放 `direct_batch_key` 唯一键），`logistics.direct-create.js` 跳过 `status = 5` 已作废批次解除改箱重打死锁；`logistics.worker.js` 排除已作废箱子及取消/改单挂起任务，`packages.service.js` 与 `warehouse-tasks.command.js` 作废/取消同步作废未提交运单；`sale.packing-list.js` 开放 `SHIPPING(6)`/`SHIPPED(7)` 生成装箱单、映射直连整批母子单号，且指定单批 `taskId` 时按该批任务仓校验范围；`packages.service.js` `printPackageLabel` 要求 `status = 2`，`warehouse-tasks.query.js` / `packages.service.js` / `picking-waves.service.js` 统一排除 `status = 3` 作废箱统计；`warehouse-tasks.pick.js` `startPicking` 孤立容器锁清理限定本仓并检查挂起态；`sorting-bins.service.js` `resolvePickCode` 对齐 `WT_STATUS.SORTING`，`warehouse-tasks.sort.js` 空体路径校验分拣格归属。
- **PDA 与 ERP 销售闭环体验**：`pda/todo-counts` 与 PDA 首页新增「待分拣(`sorting`)」角标；PDA 打包页支持商品码 `+1 / 装入剩余 / 自定义小数(最多两位)` 解除小数商品打包死锁，仅对已完成箱展示「打印箱贴」；PDA 出库页按任务持久化已扫核对箱码至 `sessionStorage`，并在退货出库确认框展示逐行商品明细；ERP 销售详情新增「财务与售后闭环」卡片（应收/退货/发票/退款直达），销售退货支持多仓普通单按原发货仓选择退货、直链原销售单与退款单并在 409 时提供一键跳转客户退款单；复购面板在保留主按钮阻断契约下提供显式「仅载入有效商品（跳过异常行）」选项。

## 2026-12-04 采购全链路闭环优化（`codex/procurement-loop-optimization`）

- **收货撤回期间付款**时以锁定的采购应付为准。财务确认后仍可申请撤回，付款成功后不能撤回。若执行中才发现已付，保留付款和原收货结果。退供应商的货通过采购退货办理，财务处理见[应付结算确认](finance-permission-time.md#应付结算确认)。
- **撤回收货的结存**按整仓同一商品的在库实物逐箱结转。例如另有 5 件，本单已上架 4、2、3 件，撤回流水依次为 14→10→8→5。其他收货单的库存和应付保持不变。待上架箱同样必须逐箱核实，撤回时只作废条码，不扣在库数量。
- **撤回收货防退货撕裂**：`inbound-tasks.void.js` 在撤回收货前校验关联采购单活跃/已执行采购退货（`status IN (1,2,3)`），若扣除本任务实收后剩余已收小于累计退货量，拒绝撤回并返回 `409 INBOUND_TASK_HAS_PURCHASE_RETURNS`。
- **待审批(5)采购单退出销售可绑定 ATP**：`expectedStock.js` 默认仅将已批准下单（`status = 2`）纳入销售 ATP 可承诺与绑定集合，避免未审批采购单被销售占库反向锁死审批驳回；采购需求预测（`inventory.procurement.js`）显式传 `includePendingApproval: true` 保留待审批采购单的在途覆盖。
- **计划转采购单防 0 元与反向释放**：`procurement.service.js` 换供应商同步重算交期，转单自动预填参考单价（同供应商最近有效采购价优先，次选 `cost_price`）、保留供应商包装 `entryUnit` 并记录 `purchase_orders.source_plan_id`（迁移 315）；草稿取消自动释放原计划明细（`2→1`）并重算计划头状态；`purchase.service.confirm` 拦截含 0 元单价明细（`400 PURCHASE_ZERO_PRICE_NOT_ALLOWED`），防止 0 元草稿绕过采购金额审批。
- **采购单支持 `allow_decimal_qty` 与已提交调整交期**：采购单数量校验移除硬编码 `.int()`，由 `foldEntryItems` + `assertQtyPrecision` 按商品 `allow_decimal_qty` 统一校验，打通小数商品从计划转单后的编辑补价；新增 `PATCH /api/purchase/:id/expected-date` 允许已提交(2)采购单调整预计到货日并刷新履约看板。
- **采购历史价防错填 & 删除供应商补查**：`purchase.price-history.js` 补充返回 `baseUnitPrice`/`baseUnit`/`conversionRate`，前端展示 `¥价/单位`、点击回填自动按当前单位折算并提示，切换 `entryUnit` 同步联动单价；`priceReference.js` 按最近 3 次基本单位成交价对比并向前端透出偏差提示；`assertSupplierDeletable` 补查 `product_items`、`procurement_plan_items`、`supplier_product_purchase_policies`、`supplier_refund_orders`。
- **补货建议一键建单 & 收货执行提效**：`inventory.procurement.js` 补货建议补充返回 `costPrice`，前端补货建议页支持多选按「供应商 × 仓库」批量生成采购单草稿（幂等请求键、自动保留可整除包装单位，并支持对无默认供应商商品就地临时指定供应商）；采购单详情新增「复制采购单」快捷复购；收货选品弹窗支持按仓筛选与同仓「一键填满未收」，新建收货页对具备提交权限的账号提供「创建并提交到 PDA」一步操作，收货详情对有运费单据提供「登记运费应付」联动；采购退货详情补充返回关联 `supplierRefunds`；新增 `GET /api/suppliers/:id/performance`（按用户仓库范围过滤）及供应商列表「履约绩效」弹窗统计准时交付率、短装结案率与退货率。

## 采购申请退役

该变更随 v0.14.2 发布。[版本说明](release-notes/0.14.2.md)

采购申请功能已从运行时代码移除：页面、菜单、路由、专用 API、权限定义、状态机、搜索及审批配置/待办不再提供。补货建议保留查看与供给解释；采购计划仍可转采购订单草稿，采购订单可独立创建并沿原收货与审批流程执行。

历史采购申请表、记录、审批实例、操作日志、旧迁移和原采购订单来源字段保持原样，不新增删表或回填。旧审批配置不列出且直链拒绝读改删；旧申请回执拒绝返回；退役申请余量不再算采购需求覆盖。历史审计文档中的申请流程描述仅代表当时实现，不能作为现行操作指南。小满源码及工具目录已核查，没有采购申请专用工具或提示入口；通用API访问仍受现行正式路由约束。


> **现行金额规则（2026-10-14 03:07 UTC）**：订单总额及实际退货、退款、收付款、核销按分；此前日期记录中的四位实际资金与尾差待选建议已被用户纠正取代。单价、成本和中间计算仍保留原精度，历史账不自动改写。见 `docs/cash-cents-policy.md`。

> **来源**：本文件由 `AGENTS.md` 的 §7 迁出（2026-09-19 文档体系重构，原文见 `docs/agents-md-archive-2026-09-19.md`），内容为无损搬运。
> **何时必须读**：改动采购收货/上架、销售占库与 ATP、拣货到出库执行链、退货、调拨、盘点、履约刷新时。

小满退货卡点展示采购/销售退货的草稿及已确认待执行数，每类最多展示两张关联仓库任务。指定完整退货单号时使用正式详情的退货及返货任务状态。阶段用于定位待核实环节，原因以单据及现场记录为准。岗位待办的仓库阶段按可见仓库统计，指定阶段队列按原列表排序。

小满「先查库，够指定数量再开单」只创建销售草稿预览。条件使用同一商品、同一明确仓库、当前固定销售单位与库存列表可用量。生成和确认预览时分别核对约定的最低可用量与实际开单数量。指定门槛和开单数量不同的场景保留两个原值。查库接口短时失败时保留商品、仓和条件，续办按原仓重查。范围变化、库存不足、单位变化或需更换商品时重新查库试算。实际建单仍由本人确认，预占和出库沿原流程办理。

小满按员工在引用外的明确请求，可从客户转发中提取客户和商品资料用于销售试算。只缺一行数量时支持明确口语数值，数量区间、冲突或无法分配的总数需要本人补齐。存在无法辨认的商品行时先核对完整商品清单，避免只生成其余行的草稿。转发中的同意、改单和发货要求都不改变业务状态。正式建单沿当前预览与本人确认流程执行。

小满在原任务已指定客户后收到明确的新开单指令时，为新指令建立独立草稿，只用该条给出的商品和数量。已经进入结果待核的任务保留原请求键。引用旧库存结果时用原商品和选定的仓库编号重新取数，引用客户查账用已核实的客户编号。占库的销售单号取自员工明确输入的唯一完整单号。既有单据和草稿均按各自的权限、版本和确认流程办理。

小满续办未提交的销售草稿时保留客户、商品、数量、单仓和原库存条件。价格或可用量改变以及过期后可以在原任务重算，条件不满足时暂停办理。已提交的草稿复查原回执与原销售单，不重新开单；原单后续状态以正式详情为准。

小满销售交接以原单实际单据、履约事项、可见仓库任务和关联应收解释「已办、卡点、下一步」。已派发只表示仓库按各任务继续执行。取消归还和改单挂起优先于原仓库阶段，审批和供应短缺以当前履约事项为准。实时检测有尚未展示的事项时，先到原单核对。分仓任务逐条列出责任岗位。重新查询同一张原单会读取当前状态。

同一释放批次可由不同有权限的同事按原销售行仓分次补占。批次余额按当次释放量扣除同一批次里有成功回执的补占量，并受原销售行当前待占量约束。没有可核实批次归属的后续占库先请销售或客服核对，仓库按正式派发任务执行。 同一销售行上已被正式事件圈定的回执疑点不改变另一批的可证余量。续办仍受整单状态、发货仓、待占量及原批证明约束。 回执补齐或更正后，从原销售事件和每次正式成功回执重新计算逐批余量。归属变化时锁内拒绝旧版本，即使整单和本批数量相同。

同一销售单多笔补占回执交叉改归时，销售或客服按具体占库事件与成功回执追查。回执缺失、相互冲突或晚于补占才发生的原释放，均由对应批次待核。若同一原销售行的回执合计超出当次释放量，该批不出预览。原始占库事件与成功回执能证明本批此前已补的量时，保留该量并列出造成超量的待核回执和超出量。其他完整的同事办理仍展示在相应原批次。

一批核清而另一批仍待核时，已核清批的余量计入同事期间的有效补占。已经补完则说明实际结果及尚待处理的批次。明确续办这一批时，其他仍有余量的释放批次不替代原批。

超量回执部分更正后，按原单明细、仓库和正式回执重算各批已补量，分别显示本笔和仍超出的明细量。部分撤回没有数量证据、部分改归没有归属证据时，由销售或客服核对该笔。仍待核的批次不自动补占，其他可证批次沿原单及当前权限办理。

分次改归时按各笔成功占库回执核对实际发货仓和原明细。同事补满的批次显示已补完，其他待核批继续按具体事件核对。按同组续办只取这组回执所属的可证批次。

同事补满后部分撤回时，按原销售单、发货仓及当前回执重算各行余量。对话曾核实同批已满且当前回执证明量减少时，显示该笔前后量。另一批待核解除后，销售或客服可分别核对两批，并按有权办理的指定原批生成新占库预览。

交接异常按可见事实显示处理顺序。仓库先核对已发生的实物归还或改单挂起，授信审批岗核对待审批申请，销售或客服跟进缺量和供货，采购可并行核实到货。关联应收差异由财务在原账款并行处理。对话中说卡点已解除时重新查原单，按当前阶段和权限进入可办理的步骤。异常仍在时保留原业务位置，后续查询同一张单。

沿原单追查时按同一商品和基本单位说明订购、派发、实发及未发数量。仓库任务显示本批计划和拣货阶段，已确认出库才展示本批实出。具备整个批次范围时，可以核对销售实发与已出库批次总量。退货单分别展示申请、实收、实际入仓和拒收数量，实际冲减以对应执行事件为准。草稿与执行中退货的金额用于预计。仓库和退货进展以相应任务的正式状态为准。

退货后沿原销售单解释财务差异时，合格入仓造成的应收冲减、退款造成的净实收减少、原收款单余款分别用各自原记录核对。退货仍在仓库任务中时，由仓库按当前阶段处理，销售或客服跟进。款项和月结金额不对平时，由财务核对原账款、已核销分录、退款状态及出账凭据。
> **约定**：能机器验证的规则一律以 `tests/` 守卫为准；本文件写「为什么」与「边界」，与守卫冲突时先核实代码，再同步两者。

---


- **采购收货（2026-10-01 边收边上架）**：采购提交仍按当前审批阈值判断；收货订单 → PDA 实收建待上架容器 → 原扫码上架。任务状态 2/3 均允许已实收容器上架（`putaway.from=[2,3]`），状态 1/4/5 拒绝；未收到的货不能上架。状态 2 即使当前实收已全部上架仍开放收货、`audit_status=0`，本批不生成应付。全部明细收满自动 2→3，或主管在 ERP 对有实收的任务短装结束 2→3；同事务复用 `tryFinishTask`，只有收货结束且全部实收已上架才 3→4、自动结算。已提前全部上架的短装单立即完成，无需等待不存在的下一箱。原混单来源/数量精度/超收和重复确认、采购剩余/销售绑定、已付与首次账期、退货扣减策略保留；不逐箱结算。PDA 保持原硬件扫码，手动输入与任务归属校验不变；ERP 不新增直接放行库存入口。撤回仍走 void-receipt 并反冲，已使用、拣货、拆分、调拨或付款等保护不放宽。2026-09-16 的“收满才上架”政策为历史规则。

- **采购收货**：采购提交可能按审批阈值进入待审批，按当前 purchase 常量及 service 判断；收货订单 → PDA 收货建待上架容器 → 扫库位上架 → 全部完成时自动结算应付。没有旧版的人工收货审核环节。**已实收库存条码在「收货中(2)」与「待上架(3)」均可上架，由服务端强制**（`putaway.from=[2,3]`）；上架使该条码成为 ACTIVE 现货，保存订单、实收建待上架条码与打印均不增加现货。全部明细收满或 ERP「结束收货」后进入 3，只有收货结束且实收全部上架才完成整单并自动结算应付；收货仍开放时，已上架现货已生效，应付尚未结算。PDA 收货上架默认硬件扫码，只有点扫码条内的「手动输入」按钮才打开手输框，点扫码提示区域不弹键盘；两种输入均走同一条码解析、任务归属及服务端校验，不允许从列表选 ID 代替条码。短装结案走专用 close，撤回收货走 void-receipt 并反冲，容器已被后续动作使用时拒绝。撤回独立拦截至今在途、已离开任务仓及曾参与调拨三种情况。曾调拨检查本任务全部未删容器，覆盖已异常了结的 VOID。永久标记和兼容流水任一命中即拒绝，详见[保留期与曾调拨事实](inventory-transaction-invariants.md#2026-10-10保留期与曾调拨事实)。
- **收货保护**：**严格禁止超收**（2026-12-03 下线超收确认功能，任意超出剩余应收的收货请求由后端直接返回 400 `OVER_RECEIVE_NOT_ALLOWED`，且不向仓库/PDA 端暴露采购单价或金额）；疑似重复扫码确认沿用 `confirmDuplicate`。容器保留 `inbound_task_item_id` 用于原归属，并以服务端记录的 `inbound_source_quantities` 各行实际贡献回写上架量、计算成本和兑现预计绑定，不能串单结算。同一商品不同采购价合箱，例如3×10＋7×20，10件本箱成本170、流水单价17；应付仍沿原实收采购行价格计算。原移动加权政策保持，旧NULL来源仅在唯一可证或同价时继续，歧义混价箱拒绝并要求核对，不猜来源或回填历史。详见库存/事务不变量的云端第一批约定。
- **采购来源完整性保护（v0.9.10）**：收货/上架/撤回复用 `inbound-purchase-source.js`，每行必须有合法采购及明细 ID，且明细所属订单、商品一致，空来源不再跳过取消校验。应付重算前拒绝缺关联的有效收货或未归入收货明细的旧直接入库，不能用空 JOIN 的零金额冲掉历史应付。线上启用状态须以同 SHA 部署及迁移结果核实；生产历史记录另走有备份和审计的定向修复，见 `docs/purchase-repair-2026-09-08.md`。
- **销售分仓/按量占库**：行级 warehouse_id 必须参与关联；同商品多仓不能 JOIN 放大。订单头仓库和每条明细的目标仓库都必须通过当前用户仓库范围校验。`reserved_qty` 是已占量，`dispatched_qty` 是已派发量；销售正数量按当前商品“允许小数数量”校验，发起出库可按明细指定本批数量但不得超过已占未发差额，部分占、补占、释放、分批发货和改单保持数量账一致。改单、取消、删除等写操作必须携带稳定请求键以防重试重复执行。
- **显式释放与销售取消指引（2026-10-12）**：`sale.release` 仍只允许已占库(2)/部分占库(6)；执行中的销售单(3)拒绝直接释放，提示从销售订单发起取消，已拣实物在原任务扫码归还。销售关联仓库任务独立取消仍由 `SALE_ORDER_CANCEL_REQUIRED` 拒绝，不把任务取消当作自动释占入口。此处只修正原来“请先取消仓库任务”的不可执行指引，销售取消、部分释放、预占数量及普通/kit实物归还的既有处理不变。
- **销售 ATP**：总可占量 = ACTIVE 实物 + 采购未上架总量 − 全部有效预占；预计量不能先减绑定后再减 reserved。绑定只表示尚依赖采购的数量，上架按采购明细 FIFO 兑现，不减少销售预占；出库只能使用本单已有实物份额及未分配实物，不能截断其他订单合法的预计预占。采购撤回、驳回、取消、减量/删行和短装关闭均保护有效绑定；撤回上架不能移除支撑现有销售承诺的供应。多商品释放先按统一顺序锁全部库存维度，再锁预占/预计绑定；旧快照漏维度返回 409 重试。规则与回归见 `expectedStock.js`、`sale-atp.smoke.test.js` 和 `audit-inventory.smoke.test.js`。
- **采购交期**：占库预览的可占采购最早日期与已绑定采购最早日期都按北京时间读取，和采购单原日期及履约明细一致。驱动已返回日期字符串时保留日期部分，未填日期仍为空。进程时区不影响交期、绑定数量或可占量。
- **可承诺与当前可拣分开**：销售占库预览的 ATP 可承诺量仍按上式计算；界面“当前可拣现货”只汇总同仓未被其他任务整容器独占的 ACTIVE 容器，作为作业可执行性参考，不增加或减少合法预占。拣货推荐无候选时按同仓范围返回至多 3 个占用任务摘要，PDA 提示等待任务完成或逆向归还后刷新，不指引盲扫已锁容器。扫描与出库仍由事务内的容器锁和预占检查最终裁决。独立库回归见 `smoke:concurrency-guards` 的 5 件容器 A 拣 3、B 占 2 场景。
- 普通销售占库打开时以原仓可承诺量和待占量中较小的值建议本次数量，整数商品向下取整。经办人可修改后确认，换仓时只更新尚未手工修改的建议值。刷新预览仍保留已填数量，提交前依据当前预览校验。已有预占的明细继续锁定发货仓，后端事务独立判断本次实际可占数量。
- **销售执行**：拣货 → 分拣 → 复核 → 打包 → 出库，各阶段校验闭合；执行期减量、取消涉及已搬动物料时走 PDA 物理确认/逆向归还。销售关联仓库任务禁止从仓库任务入口单独取消，必须从销售订单统一取消同单任务和剩余预占。已有部分出库时取消剩余需保留已发事实，按实发原值比例保留整单折扣并重算应收，不能整单当未发取消。**执行期取消且没有任何已出库任务时必须把明细 `reserved_qty`/`dispatched_qty` 一并归零**（2026-09-17 验收修复：此前只释放预占账与任务，明细仍显示已占/已派发，开发库累积 56 张此类单据）；有实发时按实发精简明细的分支不变。执行期改单仅支持单个仓库任务且所有明细已完整占库、完整派发的订单；同仓多任务或部分派发返回 409，列表和详情同步禁用入口。重建执行期明细必须写回 reserved_qty/dispatched_qty，不能只写旧 dispatched 标记。待实物归还期间 reserved_qty 按实际有效预占账保留，可暂大于改单目标量；PDA 确认释放后同事务同步已占量，dispatched_qty 表示调整后的派发目标。占库期或执行期改单重算货款后必须再次校验原折扣不超过新合计。同商品分仓的扫描记录必须同时按任务仓库与商品归属，不能只按 product_id 混在多条明细上。
- **改单只修改商品明细（2026-09-29 修复）**：占库期（2/6）与执行期（3）改单由服务端只更新商品明细与订单金额（状态机 `adjust.from=[2,3,6]` 的文案即「修改明细」）；订单客户、出库仓库、承运商、运费方式与收货信息**一律不被更新**。前端 `SaleOrderHeaderFields` 在改单视图传 `headerReadOnly`（客户/仓库/承运商/运费/收货信息只读、隐藏「从地址簿选择」），并在提示条写明「改单仅修改商品明细」。此前这些字段在界面上可编辑、`PUT /sale/:id/adjust` 返回 200 却**静默丢弃**，其中**改客户**还会按新客户价格表重算单价并把金额写回订单（订单客户仍是原客户），属静默不一致（2026-09-29 隔离库 GUI 实测：载荷带 `customerId=2`、`unitPrice` 100→10、订单 `customer_id` 仍为 1、`total_amount` 500→50）。
- **分拣格耗尽后的恢复**。无空格时销售出库任务可继续拣货，尚未绑格不能完成分拣。同仓人员可查看排队进度。PDA 标题按当前可见范围的排队总数显示，明细仅列前 100 单，超过时标明范围。只有拣货中或待分拣、无绑定、没有取消或改单挂起的销售出库任务可补分，退货任务不参与。主管可在 ERP 指定任务手工补分，手工补分无空格返回 409。主管释放后，符合条件的格位保留为空闲，供手工处理或下一次队列补分。补分不改变库存、销售数量、容器锁或任务阶段。PDA 刷新后重新扫商品和格码。
- **分拣格编号与可分配数量**。空号、首尾有空白的旧编号保留原值和历史占用，标记待核对。管理页、PDA、主管补分、队列补分和提交后的空格预查同步排除，先按编号筛选再按原顺序取格。编号中间的空格保留。已占格的旧任务可查原明细和原回执，禁止自行去掉空白改扫相似格号。
- **主管人工释放**。确认时一并显示原任务和格号。`POST /sorting-bins/:id/release` 携带正整数 `expectedTaskId` 与稳定的 `X-Request-Key`，旧页面缺少任务依据须刷新。按任务、格位顺序加锁并核对双向绑定。活动任务只要有一笔已分数量或本任务的分拣明细，即使该明细属于此前占用的格位，也拒绝人工释放。正常取消、扫码归还和打包的事务照旧。未开始分拣时，成功释放与回执同事务保存。
- **释放后核对**。同一员工按格位和原键核对，换任务不能套用旧键。回放仍要核对当前管理权限、原任务仓库和设备仓。原格解除后即使已物理删除，仍从原任务核仓，不根据重用的编号释放新格。网络中断时先查原结果，不能把当前空闲或已换人当作原请求成功。本页再确认同一格和任务时沿用待核实的键。
- **销售主数据快照**：建单和草稿编辑时，客户、默认仓库、明细仓库、商品与承运商名称及商品编码、单位、供应商型号、型号、颜色、成本均从当前启用的服务端主数据生成；不能信任客户端传入的显示名称。停用或删除的客户、仓库、商品、承运商必须拒绝保存。普通销售新建和草稿编辑在保存事务内依次共享锁定客户、按编号排序的单头仓和行仓、按编号排序的商品及所选承运商，取当前启用状态和名称。成套销售保留套装解析时的锁定，再按相同规则核对草稿主档。先提交停用时，后续保存拒绝。保存先锁定时，停用等待保存结束。查询原成功结果不重新开单。执行期改单与审批仍沿用原授信锁顺序。
- **退货**：采购退货走标准仓库出库并冲减应付；销售退货走收货、质检、上架并冲减应收。部分质检必须保留合格、拒收、未检三份数量并守恒，未检容器可继续质检；收货/分箱标签与数量变化同事务入队，回传容器条码、打印任务及无打印机提示。上架扫码经当前任务范围解析真实容器/库位 ID，提交再次校验归属、状态、设备仓与权限；不能将完整条码直接转 Number，也不能通过列表选 ID 代替扫码。return_tasks 有内联状态机，不能仅查 documentStatusRules。

- **销售退货返货出库（2026-09-26，任务 1 第二期）**：退货单取消时，已入库的货**退回给客户**，走**独立的返货出库任务**（`warehouse_tasks.task_type='sale_return_out'`、`return_id = sale_returns.id`），**出库完成才真正取消**（退货单停在状态 2，页面显示"待返货出库"）。三个与销售出库不同的点：① **跳过复核与打包**——`warehouse-tasks.pick.js` `readyToShipWithinTransaction` 把 `purchase_return | sale_return_out` 统一当 `isReturnOut`，拣货完成目标状态直接是 `WT_STATUS.SHIPPING`，只有 `sale_out` 才进 `SORTING`；② **没有包裹与物流箱码**，PDA 扫箱码出库那条路扫不到它，改由独立待出库列表 `GET /warehouse-tasks/return-out-pending`（`task_type IN ('purchase_return','sale_return_out') AND status=待出库`，叠加用户仓库范围与**绑定设备仓**过滤，权限 `WAREHOUSE_TASK_SHIP`）由仓库点着出库；③ **重复取消是幂等**——`returns-sale.service.js` `enterSaleReturnReverse` 先按 `task_type='sale_return_out' AND return_id=? AND status NOT IN (已出库,已取消)` 查既有单，命中即原样返回 `{pendingReverse:true, taskId, taskNo, alreadyRequested:true}`，**不返回 409**（一张退货单只允许一张进行中的返货单，重复点击属幂等重放）。**会计全程一分不动**：可取消的退货单只有状态 1/2，此时应收**从未冲减**、退货凭证**从未生成**（引擎取数条件 `sr.status = 3`），所以**既不加回、也不冲减**——加回（+）会**多收**客户、收入虚增，再冲减（−）会**少收**客户、收入虚减；应收保持未冲减的全额才与"货退回客户"的事实自洽。`ship.js` 的应收重算由 `sale_order_id` 驱动，返货该字段必须为 NULL（非空直接 500，不静默），天然不进入重算。返货出库明细按行关联 `sale_return_items` 取退货单价（迁移 `262_warehouse_task_item_sale_return_link.sql`）；PDA 拣货推荐按 `taskType` 只展示本任务预锁的原批次容器（`onlyLockedByTask`）。自动化证据：`tests/sale-return-cancel-guard.smoke.test.js`、`frontend/src/api/warehouse-tasks.return-out-paging.test.ts`；**PDA 真机尚未验证；浏览器返货卡片已于 2026-09-27 实测通过**（`ReverseTaskCard` 挂进退货详情页渲染树，`tsc -b`/eslint 过，并在独立可弃验收库里对真实单据走了一遍「部分上架 → 取消 → 看卡片 → 重复取消幂等提示」，验收后该库已重建为干净迁移态）。设计见 `docs/sale-return-reverse-flow-2026-09-26.md`。
- **调拨**：列表批量返回本页已授权单据的逐行计划、已出、已收数量，不做逐单N+1；在途且任一行尚未出完时，PDA列表保留源仓出库入口，全部出完才隐藏。源仓扫码出 → 在途 → 目标仓扫码入；在途不可普通取消，异常走有独立权限的 force-close。正常完成须每行计划量=已出量=已收量且无在途容器，部分发收不能提前结束。重复商品行合法，整箱按商品合计余量校验，再按行 ID 用百分之一整数单位分配；不拆实物容器。创建、读写沿用至少一端在用户仓库范围的跨仓规则。扫码 action 为 `transfer.scanOut.<id>` / `transfer.scanIn.<id>`，执行及重放先验单据、仓库范围和设备仓；旧固定 action 只兼容资源归属一致的回执。自有回执查询保留权限调整后的读取契约，不等同于再次执行权限。扫码出/入库的事件描述与回执里的**商品名取商品主档 `product_items.name`**（普通读，不并入锁定读，以免把主档行拉进既有「只锁维度行 + 容器行」的锁序），不用 `transfer_order_items.product_name`——后者是建单请求体直接写入、服务端未归一化的显示名。`inventory_containers` 没有商品名列，此前从 `SELECT *` 容器行上取，回执恒为 `undefined`、描述渲染成「容器#X  ×N」；回归 `tests/inbound-void-transferred-container.smoke.test.js`（§G 改名后显示新名）。
- **盘点范围**。全盘和按商品抽盘核对该商品在本仓的 ACTIVE 容器。指定库位抽盘只累计所选库位内的在库数量，建单、下发、刷新、扫码、盘盈建标及最终调整沿用同一范围。串位实扫只记录现场与账面位置，库位抽盘要求两个位置都在所选范围内。差异按本次范围计算，库存流水的变动前后数量、库存缓存和现货预占仍按商品与整仓计算。逐箱调整时前一箱的结余是下一箱的起点。例如整仓 10 件，先盘亏 3 件，另登记两箱各 1.5 件，结余依次为 7、8.5、10。汇总净额为零仍需保留三笔独立流水。
- **盘点完成条件**。按商品提交是整组核对，空清单代表整组盘零。按库位提交只确认本位，现场已扫齐的串位箱可以计入实盘。某商品还有箱子既未扫到、所在库位也未经确认时，保留已扫记录，实盘和差异留空。无登记库位的箱子可在现场实扫，或切到按商品核对。盘盈建标不能代替清点原箱。盘点范围内有拣货占用时不得把锁箱记亏，解除占用后须刷新核对。
- **盘点期间的变化**。首次保存、重新保存、送审、批准和执行均核对逐箱事实。即使总量相同，换箱或移位后也不能用旧清单把新箱或移入箱计亏。已记录串位的箱子移到对应现场库位后，整仓或按商品建单可逐箱核齐并更正数量，保留原串位记录。进行中的过期记录由 PDA 按商品刷新账面后重盘。待审批先在 PDA 驳回。已批准待执行则在 PDA 取消后由电脑重新下发。
- **商品快照**：已有业务快照读快照，无快照的过程表按既定 JOIN 读取主档。`article_number` / `articleNumber` 语义为供应商型号，不恢复随机生成；`spec` 为系统型号，不能因改展示名擅改历史列名。

- 履约及时性（2026-09-12）：关键业务提交成功后以 `commitFulfillment` 合并通知，在事务外按有界批次刷新本单及相关销售供应依赖；回滚不通知。删行或改仓前在事务内捕获旧商品/仓库维度，提交后同时通知旧供应依赖；每单最多保留 500 个维度（读取第 501 项检测截断），截断计入 `snapshotOverflow`，不能为获取快照提前到授信所需客户锁之前。单据和库存维度提示共享 1,000 项有界队列，相关单据分批推进游标；普通依赖刷新不得重置已有展开游标。原 30 秒周期游标扫描保留为重启/丢通知兜底。队列的积压和处理时间决定实际延迟，不承诺全量单据每秒完成。业务交期与事项人工处理期限分开，不因刷新擅自覆盖人工期限。查询和事件职责从 service 拆出并保留兼容导出。待办显示业务单号、往来方及仓库，支持单据类型和关键词筛选；状态/类型按用户保存在本机，关键词和业务数据不持久化，返回原工作区保留筛选和滚动位置。详见 `docs/fulfillment-refresh-2026-09-12.md`。
- **数量精度（迁移 254/255）**：数量存储和执行的最小单位是 0.01，所有数量列统一 `DECIMAL(_,2)`。用户原始数量超过两位有效小数必须以 400 `QTY_DECIMALS_EXCEEDED` 拒绝，不能先四舍五入后保存；`1.230` 等尾零可接受，机器浮点运算噪声不当作第三位输入。录入单位数量和未经取整的基本单位换算结果都先校验；确认合法后才用 `unitConversion.roundQty` 归一化执行中的累加、差额与状态判定。`allow_decimal_qty=0` 按当前商品规则同时对录入量和基本量拒绝非整数（`QTY_INTEGER_REQUIRED`）；收货、退货质检、扫码盘点逐箱/逐项检查，禁止以合计整数代替。采购/退货等换算录入模块共用 `foldEntryItems()`，新销售固定商品唯一单位；占库、释放、发货、拆分、装箱、退货和拣货执行入口也独立校验。安全库存、补货点、目标库存、采购包装/MOQ与计划调整量遵循同样约束。采购单及 PDA 拆分原有更严格的整数录入规则保留。金额、单价、授信和单位换算率保持原精度，不套用数量校验。迁移 255 曾按用户要求将存量数量四舍五入到两位，已执行迁移不改写。2026-10-13 当前分支新商品默认关闭“允许小数数量”，覆盖所有数量写入，历史策略快照不豁免未来执行；关闭开关需先通过未完成业务、逐箱库存与剩余可退量检查，详见 `docs/sale-shipping-quantity-policy.md`。守卫：`npm run test:qty-precision`、`npm run test:qty-precision-coverage`；实际 MySQL 拆分守恒及迁移重放：`npm run smoke:qty-precision`。修改精度仍须逐项核对全仓 `10000` 的乘除含义，避免误改金额、百分比、超时与分页上限。

### 采购预测预览的跨页一致性（2026-09-23）

`GET /inventory/procurement-plan` 首批仍完整读取授权来源仓，计算跨仓净需求、保护来源仓自身需求的调拨候选，并按既有规则排序；续批必须携带首次返回的 `snapshotId`。预览结果绑定当前用户 ID、当前仓库范围、筛选参数和批次大小，只有完全匹配才可复用。分页不再次执行预测计算，内部采购计划生成、转单及实时校验仍调用事务内 `getProcurementPlan`，不得复用预览。

预览有效期固定 120 秒，访问不续期；每进程最多保留 8 份、累计 20,000 行、16 MiB 序列化 Buffer，超预算先淘汰最早结果；每 30 秒清理过期结果，读写时也清理。单次预览最多读取 20,000 个来源商品×仓库维度，超限或序列化结果超预算明确返回 413，要求缩小筛选。过期、淘汰、缺少续批 ID、进程重启/跨实例丢失或身份/范围/条件变化均返回 409 `PROCUREMENT_SNAPSHOT_RESTART`，要求刷新重读，不能悄悄重算后拼接。内存预算限定常驻预览数据；首次实时计算及单页解码仍有临时内存开销。

### 2026-09-23 销售与盘点审计修复

- 销售部分发货结案按已发量乘基本单价并逐行 `round2`，再汇总，与建单/改单行金额口径一致；不改变折扣比例或已收款记录。
- 草稿保存通过稳定请求键及单据 ID、载荷指纹防重；相同保存重试不重建明细、不重复写事件。后续内容不同的编辑仍可保存。
- 盘亏提交不得侵占现货预占；扫码账面中的拣货锁定容器不会作为实际盘亏扣减。实盘记录可保留，阻断只发生在落账提交。

### 历史记录：请购转采购（2026-09-29）

> 采购申请转单自 2026-10-29 退役。本节保留当时的端点、规则和验收证据。现行采购计划转单按 [后端请求约定](backend-api-sql-conventions.md) 执行。

- **转单只生成采购单草稿**：`POST /purchase-requisitions/:id/convert`（`convert.from=[3]`，需 `purchase.requisition.convert`）按 `supplierId` **分组各建一张 PO 草稿**（`source_requisition_id` 回指请购单），写 `purchase_requisition_conversions` 并累加 `purchase_requisition_items.converted_qty`；**全部明细转完**才 `3→6` 结案。**只建草稿、不入会计**（不生成凭证、不记账）。
- **可转余量是硬闸门**：每行 `转采购数量 ≤ (quantity − converted_qty)`；重复执行同一意图**不会**突破该闸门，但会在余量足够时**多建一张采购单**（这是重复执行的后果，**不是**超量）。
- **幂等靠请求键，不靠载荷比对**：`beginOperationRequest` 以 `action = purchase.requisition.convert.<id>` + `X-Request-Key` 判定重放；**同键重放返回原回执**（不再次建单、不再次累加），**换键即视为新请求**。因此前端必须在**同一次转单意图内保持同一个键**，只有拿到**确定结果**（成功 / 明确 4xx）才轮换；超时、断网、**服务器 5xx** 一律保留（见 `docs/frontend-pda-conventions.md`）。用户**改了转单内容**再提交属新意图，但若上一次**结果未确认**，必须先查回执（`/api/system/request-status/:key`）再改，否则后端会沿用上次内容、用户误以为新内容已生效。
- **真实证据（2026-09-29，隔离库）**：受控代理实现「后端 200 后丢弃响应」⇒ 前端出现「未确认」提示条、原样重试后**只有 1 张 PO、`converted_qty=5`**；随后**主动**再转剩余 5 ⇒ 正常建第 2 张 PO、`converted_qty=10`、请购单结案（**未因幂等挡掉合法后续转单**）。修复前同场景实测**重复建 2 张 PO**。

### 塑料盒作业流（批 A，2026-09-29 本地实施、未发布）

- 一个塑料盒固定一种商品；**库存批次与有效期管理已于 2026-12-08 彻底退役**，同商品多来源整件可直接并入同一塑料盒，无混批或效期拦截；对外提供**来源贡献（累计口径）**与可追溯来源码。
- 数据库历史列（`product_items.batch_managed`、`shelf_life_days` 与 `inventory_containers.batch_no`、`mfg_date`、`exp_date`、`is_mixed_batch`）按「不删列、不改已执行迁移」红线保留，运行时不再读写；扣减与拣货推荐统一按 **FIFO**（`created_at ASC, id ASC`），不再提供效期预警接口（`GET /api/inventory/aging/expiry` 已移除）、临期通知或打印标签批次/效期字段。
- 两条作业入口：**放货**（扫整件来源 → 扫目标盒，按来源**全部实存**放入，不按订单量只放一部分）与**还原整件**（扫盒 → 人工逐箱数量或等量快捷 → 生成独立整件码，余量留盒）。
- 事实源不变：`inventory_containers.remaining_qty` 是唯一量；两条作业只改变「货在哪只容器」，库存汇总恒不变。两条入口都按**目标容器**做资源级幂等，同键重放返回原回执（不重复建码/建任务）。
- 打印：每箱各入队一条标签；无打印机 / 渲染失败**只降级为可补打失败记录，不回滚库存**——但**两类原因的分开计数目前只有「还原整件」实现了**，其它调用点仍合并计数，见 `docs/print-deploy-ops.md`。
- **恢复范围**：PDA 侧 pending 记录持久化，可**关页重挂**恢复原快照；PC 侧快照仅在内存，**只支持同页恢复，整页重挂未实现**（详见 `docs/frontend-pda-conventions.md`）。
- 实施范围、逐项证据与**未验边界**：`docs/plastic-box-batch-a-handover-2026-09-29.md`；设计规则：`docs/plastic-box-workflow-design-2026-09-29.md`；库存/事务口径：`docs/inventory-transaction-invariants.md`（批 A 小节）。
- **批 B**：
  - **B1（扫盒取货 → 本任务锁定的新 `I`）与 B2（该码的独立取货标签 `pick_label` / 模板 type 11）已本地实施、测试 17 项全绿，已经独立审查接受**。
  - **B3a（取货码分拣接入真实 `sort-done` + 复核真实 CHECK 闭合）已本地实施、套件 19 项全绿，已经独立审查接受**；分拣进度仍以 `warehouse_tasks.status` 与 `sorted_qty` 为唯一事实源，`sorting_bin_items`（迁移 `267`）只是作业记录与防重；旧商品码上限按 `picked − A`（A = 全部有效盒取货量，含未分拣），总进度 `= 旧码份额 + C`（C = 已确认标签份额）；单请求**最多一张取货码**，多于一张服务端显式拒绝。
  - **B3b（装箱配额按来源取货标签分行 + remove/void 回收）已本地实施、套件 8 项 + 组件用例 3 项全绿，已经独立审查接受**；`package_items.label_container_id` 为 NULL 表示按商品码的旧 SKU 份额，非空表示来自某张取货标签；**标签只消费自己的未装余量**（扫标签默认整份），**旧 SKU 上限 = `checked − Σ标签真实复核量`**（尚未装的标签货也不被吞），合计仍 `<= min(required, checked)`；入参用**条码**（`I` 码条码是独立序号，不等于容器 id）。
  - **C2（完成箱子 `finish` 的回执事务）已本地实施、后端套件 9 项全绿**：修前 controller 用 **pool** 做幂等 begin（**先于** service 的范围 / 设备仓校验）、业务在 service 自己的事务里 commit、controller 之后才写回执，且回执构建发生在 **commit 之后** —— 「重放绕过越权校验拿原回执」「业务已提交、回执未落」「回执构建失败时业务已提交却拿不到结果」三处并存。现统一为**同 conn 同事务**：锁任务 → `assertTaskScope` 先于 begin → 锁箱复查归属 → begin/replay → 业务 → **同事务内**构建回执 → 落回执 → commit；**失败即整体回滚**（不另开事务补失败回执：越权请求不该留回执行，且瞬时故障后原键重试必须能成功）。语义边界保留：无键旧路径、已完成箱的重复完成捷径、新键合法行为。
  - **C3（后台成功丢响应与重挂恢复）前端窄修已本地实施、组件用例 11 项全绿**：① 恢复判定**不许用列表 `status===2` 猜「本次完成」**（那可能来自上一次），改为**只认原键回执**（scoped `package.finish.<箱id>` + `resourceId` 校验原箱）；② finish 的 action **不再绑 `taskId`**（否则换任务重挂后匹配不到原 pending、冻结定位与「确认」入口一起消失），并**兼容旧版本已落盘的 scoped 记录**（页面层识别并沿用原 action / key / metadata；**残缺记录不据以恢复**；**不静默清除**）。**未验**：真实 GUI 丢响应 / 重挂闭环；`printAction` 与 `finalizeAction` 的同类 `taskId` 问题未修。
  - **装箱异常恢复 C1（`remove-item` / `void` 的稳定键与原目标回执）已本地实施；后端套件 7 项、组件用例 6 项全绿**：这两个接口此前**不接请求键**——同一次移出重放会**真的再扣一次**（实测同箱同明细同键 `qty=10` 连发两次：60→50→40），整行移出后用原键重放还会被「该商品明细不存在」404 挡回，作废重放被「该箱已作废」400 挡回。现与 `add-item` 完全同构：范围 / 设备仓校验**先于**幂等 `begin`（越权重放拿不到原回执），动作取 `package.remove-item` / `package.void`（**资源级**绑箱），**重放分支排在明细 / 状态检查之前**（整行已删、箱已作废都还能按原键取回原回执），回执与原操作**同一事务**落库。语义边界：**新键仍是合法的新操作**——第二次移出照常生效、新键对已作废箱仍按现有 400 拒绝；**幂等只救「同一个操作」**。前端 `remove-item` / `void` 改走 `useCriticalPdaAction`，未确认期间冻结并展示原目标（任务 / 箱 / 明细）。
  - **B4（取货码的取消 / 减量归还闭环）已本地实施、套件 5 项全绿，已经独立审查接受**：取消整份时货留在新 `I` 上、**不回盒**；减量后**历史作业记录 `sorting_bin_items` 保留不变**，但「已确认标签份额」改按 `min(该容器历史作业量, 该容器当前有效取货量)` 读（按容器聚合，避免多条 PICK 重复累计），否则减量后补拣会被历史份额挤掉；**补打按确定的任务归属定位**——容器锁定于某任务时只认该任务的有效盒取货行；未锁定时必须「容器已被扣空（`EMPTY` 且余量 0）」且只认「唯一一条、属于已出库终态任务」的盒取货行（数量取自**真实 PICK 行**，故出库后余量归 0 也能打出原取货量），已归还/已取消/未扣空/多条候选的码明确拒绝，不按容器历史 `source_ref_type` 认领、也不从其它后续任务猜；该补充项连同 3 项专项断言（`npm run smoke:pick-label-reprint-lifecycle`）已本地实施。
  - 详见 `docs/plastic-box-batch-b-handover-2026-09-29.md`、`docs/plastic-box-batch-b3a-handover-2026-09-29.md`。

### 成套配件基础切片（C2b-1，2026-10-01）

套件是独立商业组成版本，不是虚拟库存商品。C2b当时只维护主档、版本快照及 `POST /api/kits/preview` 的只读组成/分摊/当前现货解释；后续销售保存与履约见本文件下方C2段。套数量为正整数；版本默认分摊依据锁定**明确提交组成时**的商品 A 价×每套基本量，亦可整套明确指定非负权重；商品日后改价不会重算历史版本，单独修改套报价沿用原参考依据，需明确重新提交组成才能更新默认依据。createdAt是版本创建时间，未保存原始采样时刻，referenceSnapshotAt为空。金额以独立商业组保存归属，物理需求按真实商品和仓库汇总；同商品作为普通行另卖时仍有独立商业组。

A套100、B套200共享铰链1/螺钉4且权重80:20 ⇒ A组件80/20、B组件160/40，物理铰链2金额240/螺钉8金额60，总300；加普通铰链1金额30 ⇒ 商业组三组，物理铰链3金额270/螺钉8金额60，总330。套组父金额按原四位单价×原两位数量定点 half-up 到分（kit `1.005×1=1.01`）；ordinary商业组沿原entry fold round2预算（`1.005×1=1.00`），既有普通销售规则未改；组件金额按整数分分配尾差，合计守恒。库存判断只说明本次整个向量的**当前现货可用**，不能把每种套的独立可成套数相加；例如只有铰链1/螺钉8，每种套单独各可参考1套，同时选择两套仍缺铰链1。该结果不是 ATP 承诺、可拣保证或交期。缺件只发完整套与按原订单组件分摊价退款的政策已确认，其订单/出库/退款在C2b当时未启用，后续接点见下方C2段。

finder 的单套现货参考先将投影的 ACTIVE 实物量与预占量分别转成两位数量的百分整数单位，相减后除以每套组件的百分整数单位；不对浮点可用量直接除法取整。实际现货0.30、每套0.10时参考3套，销售预占0.20后参考1套，与同一状态下预览一套零缺量一致。公共库存引擎与普通销售数量规则未改。

### 商业行分批金额与来源组件退款纯规则（C2c-1，2026-10-01）

`sale.commercial-money.math.js` 只提供无数据库、无状态的金额投影；C2c-1当时未接入正式套单保存、占库、派发、出库、退货或会计，后续接点见下方C2段。现有普通销售路径不调用它，折扣、税、付款、成本与期间规则保持原有实现。

三个接口：`projectCommercialCumulative(snapshot, quantity)` 投影累计金额；`projectCommercialBatch(snapshot, {beforeQty,afterQty})` 返回累计差额；`projectCommercialRefund({sourceAmount,sourceQty,beforeQualifiedQty,afterQualifiedQty})` 返回本次及累计退款。快照固定为 `{kind,originalQty,unitPrice,grossAmount,components:[{id,sortNo,allocatedAmount}]}`，组件按冻结 `sortNo/id` 顺序解释，不修改输入。组件 ID 是可安全表示的正整数、顺序是可安全表示的非负整数，数值相同的字符串 ID 视为重复。组件 1–50 个，ordinary 恰好一个真实商品组件；本纯函数只验证结构与金额，不查商品主档。

套行原量 Q 与累计 q 为整数套，原四位套价 P 冻结，父累计分额 `T(q)=halfUp(P*q,100)`（P 为四位整数单位）。ordinary 新商业行使用原基本百分量 Q/q 与录入单位数量×录入价折算后冻结的毛额 G：`T(q)=halfUp(G*q,Q)`；可携带展示单价，但不读取它。例：1箱3件成交1元，近似基本单价 `0.33333333` 不决定收入，累计1/2/3件为0.33/0.67/1元。套价0.0049、原2套共0.01元，累计1套仍为0，不能把原毛额比例舍入成0.01元。

组件预算 Ci 的和必须等于 G，套行还必须满足 `T(Q)=G`。分配采用单调循环槽：`b=G div Q,m=G mod Q,E(q)=T(q)-b*q`；先按父累计是否产生额外分，依次访问高槽 `[0,m)` 或低槽 `[m,Q)`。每组件每槽先分 `Ci div Q` 分，再按冻结组件顺序把 `Ci mod Q` 个尾分布置在循环槽范围。闭式前缀计数 `F(t,q)` 为 `t<=m ? min(t,E) : E+min(t-m,q-E)`，跨 Q 的范围拆为两段；全程 O(组件数)，不枚举 Q。累计各组件非负单调、累计和为 T(q)、最终等于各 Ci；本批为累计后减累计前，因此本批分额也非负且和等于父本批。零预算不取得尾分。旧累计组件前缀比例相减不满足单调：Q=3、Ci各1分，第二组件累计0/1/0/1，第二批负1分，已作为反例守住。

退款只接受该来源组件原已确认金额 B 与实际已发基本百分量 D>0，以及调用方提供的累计合格退量 x：`R(x)=halfUp(B*x,D)`。本次退款为累计差额，最终合格退完等于 B；1分/3件分3次退的本次退款为0/1/0分。A套来源铰链金额80、实发1件，退1件退80，不能用A/B合并实物均价120。零预算组件可以合法退实物并退0元。草稿、取消、拒收数量不由计算函数推断或维护。

内部复用现有无数据库 `decimalUnits/halfUp`，不先把 DB decimal 字符串转 Number。输入支持符合精度及范围的有限 JSON Number 与 DB 普通 DECIMAL 字符串；字符串长度≤128，科学表示字符串指数明确限±100，沿用原纯解析器边界，不额外归一化放宽。即使数值为零，字符串 `0e101` 仍409拒绝；JSON解析后的有限 Number `Number('0e101')=0` 正常接受。内部快照不需要超长科学表示，避免扩大数字格式维护范围。金额两位、套价四位、基本量两位；有效位超精度、负数、非数值类型、NaN/Infinity、格式或数值超界、快照预算不符或区间逆序统一409 `SALE_COMMERCIAL_MONEY_INVALID`，尾零可接受。套价≤99999999.9999、基本量≤9999999999.99、毛额与分额≤9999999999.99；输出是安全 Number 的 `grossCents/grossAmount` 与 `{componentId,amountCents,amount}`，退款为 `refundCents/refundAmount/cumulativeCents/cumulativeAmount`，不把 BigInt 放入 JSON。业务接入必须在同 conn 锁来源、当前读真实已发及合格退量并冻结执行回执，不重新排序或改历史退款；这些业务锁与持久化已由下方C2接点实现，纯计算模块不维护它们。

### 2026-10-01 C2 成套销售后端履约与原批次退货

正式销售沿现 `/sale` 接口支持 `commercialModel: 'kit-v1'`。套定义首版是固定组成、每套基本单位数量、单仓整数完整套数；不替代、不嵌套、不制造、不跨仓拼套。2026-10-13 当前分支新 ordinary 销售固定使用商品唯一单位，移除辅助单位选择和折算；默认/客户价仍为基本单位价，手动价沿原金额规则。旧 ordinary 行的原 `entryQty × entryUnitPrice` round2 预算、基本量、展示价及换算事实只读保留，不倒算预算；套父成交额用定点 half-up。未配置零参考报价可只读预览，正式父成交价必须正数，组件分摊零金额合法。当前规则与历史编辑边界见 `docs/sale-shipping-quantity-policy.md`。

成交组保存原版本、原数量、原报价依据、原毛额与组件预算；合法减量只改 target，并按累计投影取得当前额。增加、改价或改组成保存新快照。未变旧组保留原停用/旧版本与手动成交依据；草稿换客户时，ordinary 非手动价按新客户重新解析。真实商品同仓仅一条 stable sale_item_id 物料行，组件直接引用它；预占、预计绑定、采购与 WMS 只使用这一份基本量。历史物料行保 ID、实发与成本/退货引用，移出当前需求时 quantity/amount 为0，不删除证据。

派发按成交组与数量汇总共享组件，缺任何组件不发不完整套。派发归属不是收入；正常拣货、分拣、复核、单商品装箱、打包/打印确认后，实发事务重读本批 WTI 与成交映射，完整数量闭合后扣真实容器，WT转7并固化原成本、冻结本批成交金额，再同步实发与应收。任务创建先后不决定金额尾差。授信仍按原整单未收敞口；成本沿真实唯一物料行原 cost_snapshot，每个真实 WTI 只计一次。

零实发取消保留原成交目标与金额历史，取消状态退出需求。已拣实物尚未归还的 kit 保留对应预占，未拣部分释放；正常 PDA 退回后才释放剩余。这是套单的明确例外，普通单原取消 reserved/dispatched 清零规则不改。部分实发关闭剩余把当前目标与头额投影到真实已发成交组，保留 original 快照、IDs 和退货来源。执行改单仍受原单仓、零实发、单执行任务限制；挂起物理归还时不能再次派发/实发，真实 PDA 归还后才清理预占与 WTI 数量。

套单退货必须明确原真实 WT7 配件来源，按 source 和 stable 物料行双重申请余量约束。同一退货单同SKU同仓首版只允许一个 distinct(组件,原出库批次)，跨来源分单；PDA 原 FIFO 与容器仅绑定退货任务的能力保持。草稿/确认/未完成取消及返货出库不冲应收。实际质检合格且入仓完成时冻结累计退款毛额；全拒收也正常完成并记录0。

退款来源毛额预算与实际账款减少分列。首次真实实发冻结原整单 gross/discount，后续沿同一依据，关闭剩余不改该依据。新套单反向复用原 calculateDiscountApplied 的整单比例差分，按累计已退毛额取得四位实际 financial_amount；100/10全退保存 gross100、实际减应收90。预计退款用保守上界，确认资金预判封顶同次读取的真实账款 total_amount；实际完成不截断，仍由原行锁资金闸门检查已付金额。净退款凭证按同单实际执行 receipt ID 顺序累计 financial4，再用原 half-up 作两位累计差分，避免两次 .005 各冲 .01；0收入冲回仍保留真实成本冲回腿。普通单退货/折扣/资金/期间规则不改。

履约日期沿既有批量供应分配，成交组消费同一份共享组件分配；齐套日取所有组件已知日期的最晚值，缺日期返回 null 及解释。现货参考不承诺可拣。报表/导出沿当前头额与唯一物料行分摊金额，不把成交父行与组件重复加总，不新增利润算法。

C2规格复审收口保持业务规则：退货完成看全部真实明细的当前收货/质检/合格入仓事实，不能因等待前快照让实物已齐而任务卡住。两组件合格入仓与两组件全拒收均收口，普通销售使用相同可靠性门控；没有增加可写数量事实或修改QA合格规则。套单历史quantity0物料仓库仍属于资源范围，不能用移到允许仓的新payload绕过原保留仓的授权。

C2品质复审补齐散件取消归还口径：I码散拣锁整容器，但取消需保留的量是本任务有效PICK记录的实际量，不是容器全部余量。预占5、容器余10而只拣1，取消先释放4，正常归还该容器只释放1；两个容器各拣1时，第一份归还后仍保留第二份的1。归还记录也保存该实际拣货量，原库存实物不扣减，另一销售单的预占不受影响。缺少有效PICK、来源不符或本单预占不足均整笔拒绝回滚，不能以容器余量猜测或截断释放额。普通单取消立即清零预占和原归还记录余量规则保持。

C2归还权限复审：销售员按整单范围发起取消，PDA员工只执行自己仓库任务的实物归还。套单头仓与本任务仓不同时，只要当前用户可操作本任务仓且真实设备绑定仓相同，合法归还可执行；销售单详情仍可能因整单范围403。归还中的销售单锁只协调预占，不授予查看或修改销售单权限，原数量/库存/账款规则不变。


### C2 只读派发与归还事实接点（2026-10-02）

`GET /sale/:id` 对 kit-v1 的 `commercialGroups[]` 新增 `dispatch`：`confirmedShippedQty` 只累计有 `confirmed_at` 且真实销售出库 WT.status=7 的派发数量；`outstandingQty` 只累计 active=1、WT非取消且未软删的未确认派发；`activeAllocatedQty` 完全沿原 dispatch.select 的 used 口径（active=1、WT.status<>8、未软删，**包含已确认**）；`availableQty=targetQty-activeAllocatedQty`。这些数是既有派发事实的只读投影，不是新的数量/收入账，也不代表已取消或待归还的订单可以再次派发，仍须满足原状态/版本/挂起闸门。

组内 `dispatch.facts[]` 及单头 `commercialDispatches[]` 返回同一事实：`dispatchGroupId/groupId/taskId/taskNo/warehouseId/taskStatus/quantity/active/confirmedAt/confirmedShipped/outstanding/allocated/taskDeletedAt`。单头集合另保留已经 superseded 的 inactive 未确认历史行；当前组投影不把旧版本撤回事实计为本组额度。执行期改单的 `replaceUnconfirmed` 把旧组 active 置0并在同WT插入新组；WT后来实发7时，旧inactive且未确认行仍只作撤回历史，不能计为已发、待执行或额度。真实已确认历史不因 active=0、任务软删或关闭剩余而消失，确认事实却没有 WT7、active未确认却WT7、跨订单/仓库或缺关联均 409 `SALE_COMMERCIAL_DISPATCH_SOURCE_INVALID`，不截断数量、不按共享物料已发量猜套归属。新增事实查询只有一个批次；原头仓和全部 stored physical 行（含 quantity=0）的范围核对在商业 DTO 暴露前执行。普通销售详情不新增商业字段。

`GET /warehouse-tasks/:id/cancel-return-detail` 对来源 kit-v1 的容器新增 `taskReturnQty/remainingQty/quantitySource:'active_pick'`。`taskReturnQty` 来自当前任务仍锁定容器的 `COALESCE(scan_purpose,1)=1` 实际 PICK 汇总，并核 own WT/item/container/product/warehouse、ACTIVE未删实物、正数量、容器余量和任务 picked_qty；不从 I 条码余量推归还份额。原 `qty` 仍为整容器 `remaining_qty`，普通单 DTO 不新增这些字段，盒/普通原写规则不改。只读份额只解释任务归还，不扣 I 库存、不加台账、不改变取消/释放数量；缺源/串 item/超量继续 409 `SALE_COMMERCIAL_PICK_SOURCE_INVALID`。批量读 items+PICK，不加 FOR UPDATE/FOR SHARE；仓库范围仍按当前 WT，不额外要求 SO 头仓。


### C2 原出库批次与已保存退货的只读标签（2026-10-02）

套单的 `GET /returns/sale/source-order` 保留原来源字段、数量与预算，增加 `taskId/taskNo/confirmedAt/warehouseName/allowDecimalQty` 及 `kitCode/kitName/lineKey` 驼峰标签。`taskNo` 取该来源原 WT 的单号，`confirmedAt` 取原派发组真实 `confirmed_at`，仓名取 WT 的 `warehouse_name` 快照；没有仓名/单号返回 null，不追现在仓库名。数量提示取当前商品策略，已有商品 flag=0 为 false、1 为 true、NULL 沿既有口径为 true；商品记录不存在时为 null。LEFT JOIN 不按商品启停或软删筛掉历史来源；提交仍由原后端精度规则重新核验，不把当前策略写回冻结组成或价格。

`GET /returns/sale/:id` 只给含 `dispatchComponentId` 的明细追加 `source`，形状为 `{kind,kitCode,kitName,groupId,lineKey,taskId,taskNo,confirmedAt,warehouseId,warehouseName,allowDecimalQty}`；ordinary 商业组可解释为 `kind:'ordinary'`，原普通退货明细不追加该字段。单批查询同时核退货原 SO、明细 sourceItem/product/commercialComponent/dispatchComponent、m→d→c→g 的派发组/成交组、WT 与唯一物料行的订单/仓库身份及 WT7/真实确认；关联不完整返回 `source:null`，不猜另一批次。历史 WT 不因软删丢掉已保存标签。该详情沿退货单自己的权限和仓库范围，不要求员工同时能查看完整销售单；没有额外逐行查询或业务锁。

申请 `returnedQty` 仍是全部非取消申请占用额度；`actualQualifiedQty/actualRefundAmount` 与 `sourceFinancialEstimate` 仍按整个来源累计/估算。保存明细 `amount` 和单头 `totalAmount` 原样返回现有值，完成后仍是实际执行净额；本次只补标签，不重算预算、分摊、QA、账款或退款，不改变写锁序和普通 DTO。

### 新建退货及导入商品时的档案引用

- 没有来源单的手工退货在原请求回放之后、创建前，用共享锁确认往来单位与仓库仍存在。销售沿用客户、仓库、商品顺序，采购沿用商品、仓库、供应商顺序。已删除或不存在的编号不能保存，只停用的沿用原规则。带来源的退货仍由原单约束。
- 商品导入从表格解析供应商后，各行在自身事务内按最初匹配的编号核对。已删除的供应商仅使关联行失败，即使同名档案已新建也不自动换号。其它有效行继续处理。
- 回归见 `test:purchase-return-lock-budget`、`test:party-profile`、`test:accounting` 和 `smoke:masterdata-import`。

### 原单退货入口的业务边界（2026-10-04，本地实现）

普通销售、成套销售与采购详情可按现有退货创建权限进入对应来源草稿，入口只做导航与只读预载。返回源 id/no 必须同时匹配交接身份；原价、单位、历史停用商品资料和剩余可退量沿现有 source-order API，采购详情累计收货量包含的未闭/取消任务不能代替来源 API 的状态 3/4 口径。来源已无余量由表单权威提示，不通过订单头状态或新数量查询隐藏入口。普通销售/采购继续预载 remainingQty>0 的原明细；kit 只展示原成交与实际已确认 WT 的来源，员工明确选原批次组件，不自动加满套组成，原预算/版本、同 SKU 不同来源分单和后端提交复核不变。

无本系统原单的旧系统/手工退货入口保留并有可读提示，明确清除来源后不重绑、不伪造原单 ID。读取不符或失败保留输入，未核对的携带单号不能从手工明细分支提交。没有新增库存、退款、处置、核销或财务状态变化，也未修改后端写链、原来源快照或迁移；完成创建仍沿原后端规则，组件测试不能代替数据库和现场验收。

C 规格复核进一步固定：未核对的携带来源不能靠编辑单号改成无源提交，只有明确清除才进入原手工流程。已确认创建结果归属原草稿；后台成功不得抢当前其它来源标签。原成功草稿保持已创建、禁重复状态并可显式查看，不轮换原请求键成另一笔创建；这只处理工作区与回执呈现，不改后端来源额度、库存或财务规则。

## 客户与供应商资料的传递边界（2026-10-04，R1）

本轮统一的是客户/供应商主档，不增加 CRM 职责。主档名称 100、联系人 50、电话 30、地址 200、备注 500，详情见后端与前端主题文档。订单和履约继续按原规则保存或读取名称快照，不把当前主档覆盖历史单据。

迁移源码检查中，销售/采购、入库、仓库任务、拣货波次、采购/销售退货、收付款、对账、发票、退款、往来台账的名称列已为 100；返货任务往来名称 150、采购计划供应商名称 128，均无需缩列。已发现的名称瓶颈仅授信表 `sale_credit_overrides.customer_name` 80，由 278 条件式迁移扩为 100；两主档电话 20 扩为 30。这里是源码调用链与迁移定义核对，实际库漂移尚未验收。

`sale.contracts.js`、客户地址簿和物流承运商用途继续独立校验：销售/地址簿收件人仍为 30、收货电话 30、地址 200；承运商直接下单电话仍按其原契约。`SaleOrderHeaderFields` 的地址簿选择取地址簿字段，未把主档 50 字联系人截短后自动带入 30 字收件人。主档 Unicode 长度口径不全局替换这些物流规则。`orderPrintData.ts` 对销售、采购、入库和退货的名称/销售收货地址直接传递完整值，离线适配器测试验证了 100/200 码点边界；打印适配与待验范围见打印主题文档。

### 塑料盒动作入口与普通拆分（2026-10-04，R7/R8）

三动作分别是整件全量放入盒、盒按各箱数量还原整件、整件部分量拆出散件盒；不合并为通用拆装，也不等同箱件单位换算或成套配件。原 PC 合法全量拆分保持，PDA I→B 保留小于来源余量限制。原个体/任务锁及库存事实不改变（批次与效期拦截已于 2026-12-08 退役），来源与目标同容器明确拒绝。普通拆分仅补原来源资源幂等及完整历史回执，不新增库存账、不迁移历史；核对按原操作仓流水和原快照，之后调拨/耗空不能用来猜原请求成败。

### 最小重复销售开单（2026-10-04，R9）

「按这张单再开」是独立新草稿，只利用已授权原单的客户、商品或套父定义身份；数量默认不带，可显式选择原基本量/套数并核当前单位、精度与版本。普通同SKU旧分仓行以当前基本单位透明合并，新出库仓由员工选择；商业当前未superseded的零计划组仍保留身份，普通组必须一个准确组件，套不得由历史组件猜父定义或转成普通行。历史状态/原价/手工成交价/收货/运输/折扣、预占和预计绑定、发货、资金、审批和商业revision全部不复制。当前客户/商品/报价/单位/套定义重新读，缺身份或停用行明确拒绝半份导入。箱件换算仍是商品单位，商业套仍是当前定义的组合成交，模型不互转、不改旧单。

重复创建沿原保存后端和创建幂等，不新增自动下单、到货/采购跟进、资金或库存事实源。未知创建保留原请求，员工只核原回执；TTL过期或重挂缺完整载荷不得据当前表单重造同键body。

创建权撤回或关闭原草稿后，本人当前服务器的待确认请求可从临时「开单结果核对」入口继续查询。该页无来源读取、选品或新建表单；原新建路由仍要求 CREATE。普通创建成功回执也核当前完整原单仓库范围，查询不等于恢复创建权限。

### 独立报废与历史处理单边界（2026-10-04，R10第一段）

新独立处理单仅报废3；促销与退供应商须从建议页进入原正常销售、改价或采购退货，入口不带成本成交价、不猜供应商/采购行、不提交也不建立来源关联。旧方式1/2及状态1–6、历史金额、流水和报废台账保留。旧含1/2的草稿/待审仍可原取消，待审仍可原驳回；编辑、提交、批准和执行均不能把旧行变成新报废。旧已批准3含旧方式或混合明细明确待人工签认，当前没有合法自动转换/终止出口；旧已执行4只读追溯，不补单、不重算。06c–f完整关联、旧3转换签认、供应商退款及会计处理未实施。

建议单位参考值改为商品基本单位的平均成本→成本参考价→销售参考价→0，显示依据，不能称纯成本或成交价。onHandQty是ACTIVE余量；totalQty继续原ACTIVE余量扣缓存reserved的参考量，负差额不截零。totalValue是全部ACTIVE在库参考估值，圈选量另算参考估值；参考量≤0不能自动加入。新报废保存自己的参考价快照，明细按原始数量和四位参考价精确相乘，汇总后四舍五入一次至四位。执行回执读取已审整单参考价值，销售参考价不得代填实际报废成本。历史unit_value/total_value不批量重算；真实执行仍按锁内容器可用量、预占及精度规则，不把旧建议量当库存上限。


### 采购退货预算与取消处理中（2026-10-04，E1）

准确来源退货按原采购行基本量和原单价计量，同 SKU 不同采购行不得混用价格；等待原 PO 排他门后，创建预算在本次 RC 事务按已提交的收货与状态1/2/3退货重新读取。取消处理中仍是原 PR 状态、仍占原可退预算，全部关联 WT 真正取消后才取消 PR 并释放；任何已发/脏关联任务拒绝取消。前端 202/pendingCancel 明确提示先按原任务完成实物归还、再确认取消，不自动发第二次请求或伪造已取消。

PO=NULL 且所有 PRI.purchase_item_id=NULL 的历史无源记录（即使有文本采购单号）不自动升级来源、不新增 AP 冲减；含准确来源行但缺 PO 或身份不一致则 409 人工核对。收货关闭与采购余量关闭仍沿原状态/来源断言/结算金额与待确认快照。该技术批不新增 PR 修改、删除、退款或来源解除功能，confirm/cancel 原无资源回执的边界保持。

准确 PO ID/全部 PRI 来源仍合法的历史单允许采购单号 NULL/空（原 create 可缺省该字段）；有非空文本必须精确匹配原 PO。不从文本补来源，新 create 存真实 PO 单号。

## 2026-10-05 H1：有限处理来源基础

新增普通处理意图1促销/2退供应商/3报废，仅保存当前合法商品/仓库/基本单位与不可变Q，未生成销售、采购退货或报废单，也未继承旧批准、价格、退款或执行。intent UUID不可另版本重开预算；operation UUID绑定action/本人/原键/完整载荷，长期核对返回原成功结果。基础数量视图只解释Q/A/R，真实执行E仍未知，不由当前状态推算。客户端不得传旧单origin；旧批准单整单转换的结构虽在277准备，本批不开放签认或转换行为。原无来源销售/采购退货/独立报废链保持原逻辑，H2–H6及供应商退款继续分批。

## 2026-10-05 H2：正常单据承接处理意图

员工确认的来源 Q 可分配给正常普通销售、准确采购退货或报废，单目标限定一个商品、一个仓和一条基本量明细。各目标仍走原草稿/审批/履约链；关联不是库存占用或已执行。销售仍用当前客户/商品/单位与原业务金额规则；采购退货必须准确 PO/POI，取原采购基本单位单价并核剩余可退，不从文本猜来源；来源报废草稿显示当前商品的供应商型号、型号、颜色与参考单价；参考价沿保存的平均成本、成本参考价、销售参考价顺序取得，缺值明确标记。来源剩余关联量与实际库存可用量独立，数量由操作人填写，保存按当时主档重新读取参考价。来源、目标 marker/link 与 original id/no 成功响应在原事务一次保存，失败全回滚，不通过先建目标后 HTTP 关联。

只有 POST 新建允许绑定来源；编辑/改单不接受来源字段（含 null），商业套单和 R9 repeat-create/source 首版拒绝。从关联单再开仍沿 R9 identity-only 白名单，不带来源/预算。没有把旧批准单自动转新来源、没有执行解除或供应商退款；后续 H3–H6 尚未实施。


## 2026-10-05 H3：关联普通目标固定行与仓库

关联来源创建后的普通销售明细固定，不允许草稿编辑、占库改单或执行期改单重建，即使只想改金额也不开放数量/客户/仓/行身份变化；关联报废草稿同样拒绝编辑重建。原同仓预占、释放、分批派发和实际出库仍按原权限与事实执行，新操作当前基本量精确等于冻结 A，不能借 reserved=0 或释放预占换仓。

原取消和部分实发结案保留，可缩量/删当前销售行；冻结关联 A/line 不因此被改写。旧成功键仍返原回执。关联单软删前须先完成原任务实物归还，保守事实不闭合则拒绝。实际 linked 销售出库以头/任务锁后的准确当前 SOI/WTI 重建商品、仓、基本量和原单价，不使用 controller/pool 旧 items 扣库；原事件整单 totalAmount、库存/应收/成本链不变。H3 不把保存/预占/审批当已执行 E，不实现解除、旧批准单转换、退款或会计新动作；H4–H6 继续分批。

H3派发须先核关联单的全部当前明细，不能只看有待派发余量的行；额外同仓零预占/已全派发行仍是固定单行身份异常，409且不新建任务、不累加派发。合法唯一行已全派发继续提示原“已无可发货明细”400；原成功键不因当前明细变化被挡。

## 2026-10-05 H4：实际执行与终结解除的数量解释

来源 Q 是处理意图，A 是原目标基本量，E 只认准确原业务实扣，终结并完成实物归还后 R=A−E。来源可再分配量继续 `Q−Σ(A−R)`，E 不恢复预算；例如 Q10/A6/已执行2/终结释放4，留下8。保存、审批、预占、picked 或目标状态都不单独代表 E。WT8 保留 picked 不算实发，returnScanQty 是整容器归还量，不能用 picked−return 推算。缺流水、身份异常或实物未闭合仍待核对，不猜零、不夹零。

销售/采购退货读取全部历史任务（含软删），准确 WT7+shipped_at、唯一 WTI picked 和完整实扣流水相等才计 E；多容器分段按日志 ID 去重求和。取消/调整标记、任何状态/软删容器仍锁任务、取消箱未到3均阻断终结；WT7 已发箱2正常。普通 SO4 可全部实发或部分取消结案，当前 SOI 缩量/删除不改历史 A/line，闭案 reserved=E 不是活跃预占。SO5 仅 E0 且完全归还；PR4 才能释放未执行量，PR3 必须当前准确 PRI=A、全集 E=A 且实物闭合才能完成并冻结 R0。报废仅准确 status4/disposed_at/台账/实扣流水齐全计 A；驳回5/取消6须无执行证据才计0。

正常未派发 SO1/2/6 在永久创建身份、当前唯一准确 A 行、零 shipped/dispatched 和无 task 指针均完整时可显示 E0，已有 reserved 可保留，但它未终结、不能解除；PR 草稿1同理，已确认2却无任务仍待核对。取消 SO5 的无任务 E0 另须 reserved0 及同样强证明，缺当前行不能证明 E0。

进度口径为待关联、已关联待执行、部分执行、完成、目标终止待解除、待核对：正常未终结不误称异常，来源 Q 全部实执才完成。来源 `originKind` 和关联 `state` 只解释来源类别和终结状态；R0 也可已冻结，不能据数量0判断未解除。解除不取消目标、不归还实物、不退款、不入账，也不建立另一套库存事实源。旧批准单签认与 H6 呈现留后续批次，未自动转换旧单。

H4 规格窄修：原销售取消仅有实发任务才结为 SO4，无实发应走 SO5。因此 SO4 全历史必须有正量准确 WT7 实扣（E>0）；全部 WT8 或移除原实发任务/流水后，即使当前 SOI 仍写 shipped_qty，也不能解释为 E0 并释放全 A。SO5 强 E0、PR3 全量完成/R0、正常无 WT 未执行读取与原永久 ACK 保持。

旧来源管理还须核完整固定整单转换响应：每个旧行唯一对应一个冻结来源，整头/全行/批准 fingerprint、原 signer/key/payload/operation/响应一致；原 DTO 每源 revision1 与以后协调版本分开。此处是 H4 授权验证，未提供旧单签认或自动转换行为。

H4 质量 PR 窄修沿原取消/出库事实：采购退货任务不得同时挂销售单，NULL 必须明确而不是把0/缺字段当空。原 cancelPR 拒绝已发任务，故 PR4 与 WT7/实扣 E>0 是异常组合，不能按部分退货释放 A−E；PR4 只允许已证明 E0 且实物归还闭合。取消 WT8 保留 picked 仍非 E，PR3 全量执行/R0、销售 SO4 正 E、SO5 强 E0 与正常未执行读取保持。

## 2026-10-05 H5：旧批准处理单整单签认

只有原批准状态3且至少含降价促销1/退货供应商2的旧单可签认；全部旧行（含混合报废3、重复SKU）逐原行成为不可变来源意图。纯3、已执行4、空行、未知方式、非法/超过两位基本量、缺原制单/批准证据、已执行时间或任一准确来源/原单号命中的实物痕迹拒绝。原行基本量、历史编码名称单位和参考估值不重算；完整头/行/批准/updated_at不改。共享完整预览指纹漂移即409保留原预览。当前商品/仓库父档停用或软删但仍存在可保存历史意图，物理缺失整单拒绝；后续新普通目标仍按当前有效主档/单位/原价与原表单核对，签认不授新目标权。

签认仅保存 Q 意图，不扣库存/预占/发货/退款/入账，不算实际 E。混合3来源以后另建普通报废草稿重新审批；已转换旧整单不能再走原独立 dispose 新执行，原已成功 ACK 仍可核对。签认请求永久保留全身份原 DTO，后续 source revision/关联或主档停用不改变原 revision1响应、不新增预算。本人原结果仅认证+当前准确仓范围，无原估值/预算，不授查看/写/审批权。H5本批不含H6员工界面与供应商退款；真实事务/设备/现场未验。


## 2026-10-05 H6：处理意图的员工入口（本地实施）

来源列表直接解释服务端 Q/A/E/R/进度和待核对原因，不以保存、审批、预占或当前目标状态推算已执行/完成。普通意图和旧单签认使用各自原 CREATE/APPROVE+VIEW；真实写权、原制单人自批及当前仓范围仍后端权威。终结关联含 R0 都不能重复解除；不可见目标不提供猜测链接。

关联只进入原普通销售、准确原采购行退货或新报废草稿，原仓/商品/基本单位固定，数量员工选，客户/当前价或原采购价沿各自原机制；来源不是库存承诺，不新增预占、实物执行、退款或账务。旧整单 mixed1/2/3预览全行和批准，签认仍仅意图；混合3以后新建报废草稿重新审批。记录不确定请求的完整原业务体并只主动核本人原结果，不自动另发、换键或根据 TTL/状态清单推成功。当前实现不含供应商退款，真实 GUI、存储、事务与现场仍待验。


H6 隐藏再显示的读取防护也适用于 R9 普通重复开单的同族报价接点：隐藏前的客户报价、原采购单或数量策略响应不回填恢复后的草稿，也不能以旧错误或收尾影响当前读取。员工原数量、价格、PO 文本、来源身份和请求键保留，当前活动可重新读取；这只限定前端读响应归属，不变更客户价、单位换算、可退量、库存、来源预算或原普通开单规则。

### 供应商退款 F1 的有限意图与预算

供应商退款四态为草稿、待收退款、已收退款、已取消；F1 只实现前三种非资金动作中的创建/确认/取消，收到留 F2。草稿不占额度，确认 reserve，取消 release；已收消费不能恢复，已收退款不能取消。本批不写现金、AP 已付、原 entry/receipt、往来、凭证或库存。原退货草稿可在 RF 草稿存在时合法取消；RF1 随后仍可取消，不恢复 PR 或账款。

只接受准确 PR→PO→逐 PRI 原 POI/商品/基本单位/原价及完整头金额。数量两位×单价四位用六位整数整单求和后统一 round4，不按逐行显示额重算。退款分配正金额合计精确等于头额，受 PR 原金额、AP 已付与原正 entry 扣已收/其他 reserved 限制；.0001 不夹零。NULL 来源、未分配预付款、手工 AP、无准确原 OUT 或真实身份漂移须人工核对。历史付款账户停用/仍存在的软删可作原证据，receipt 后来的 settled/balance 不是永久 ACK 等值条件。

永久 UUID 保存完整原 actor/action/key/body/hash/resource/最小原 ACK，不受 generic TTL、后续 PR 合法状态、AP 可变投影或当前新建预算影响。正常确认/取消仍核当前权限和全仓范围；核本人结果不授新写权。退款号用全 128 位 UUID 的固定 25 位大写 base36 编码加 RF，共 27 字符，兼容原资金流水 biz_no30；不截 UUID、不随机换号。

原付款数字 ID 的碰撞按独立 entry/receipt 身份解释：同 AP 下直付 entry21/PONO 与 receipt21/receiptNo 可同时各有准确 OUT；来源逐 parent 验完整三元组及本金。相同三元组多条 OUT、错来源或缺父仍人工核对，不能只凭数字 ID 或金额日期猜配对。


### 供应商退款 F2：回款与采购退货分开

已确认退款单才可登记实际收到，使用员工原 refund_date 和冻结原分配；真实收入为正 IN，原 AP 已付准确减少，原 total/confirm、付款 entry/receipt/OUT 原本金不改。PR 原金额、原 entry 本金和当前 AP 已付按四位整数复核，超额 .0001 拒绝，不夹零。实际收到把本单 reserved 改 received，已收额度不会恢复；不替代采购退货实发或取消，也不改库存和处理来源 E/R。

原付款 receipt 型 entry.account_id=NULL 仍沿准确 receipt/account/完整 OUT 三元组核对；合法 entry/receipt 同数字 ID 不串来源。已收到后，原合法未发 PR 仍可按原链取消，提示财务核对，不能撤回回款、还原 AP 或重写原付款。首次收到、长期原重放与本人核对返回同一最小 RFid/no/status3/fundID/四位金额及“回款已登记，凭证结果见详情”；这是回款登记结果，不表示会计已完成。

### 供应商退款收到后的会计可见性（F3）

收到后资金及 AP 事实沿 F2，F3 只投影原真实 IN 到凭证并保存核对结果。零分投影仍有真实回款；员工能在资金流水看到「供应商退款」正收入四位金额，并按准确退款 ID、单号、流水 ID 和金额只读追溯。原客户退款呈现和业务未改。合法后续采购退货/取消与其它退款不令已经收到的原来源失效，不撤销资金/AP，不把新开退款资格用于历史会计证明。

会计凭证勾稽另列退款四位金额、各笔分位投影/舍入差和净已付；采购原总额口径不把退款 2202 贷方再加入毛额。结果保存失败仍待核对，原收到回执长期固定，不能再次收钱。此批无补录/UI退款工作台、无自动改账或新库存事实；实际数据库、银行及现场仍未验。

### 供应商退款补录 F4 的业务边界

已确认退款的真实收回日进入已结期间时，保存完整原动作/原键与冻结来源的补录申请；申请不动现金、AP或原付款，其他人员批准后按原申请人当前授权执行。原RF创建经办与回款申请人可以不同，不能用审批人替回款经办。仅新 supplier_refund 凭证归属首次服务器批准日，批准期再关闭保持待执行；不改真实收回日、不自动迁月/再申请。

资金、AP、执行痕迹一次提交，随后准确一笔本申请资金与F3原来源证明，申请与RF结果各自如实保存。本人最小申请查询与收到回执是两种身份，不以申请已批准/已执行状态代替回款证明。零分回款是四位真实金额，完整核对后无需分位凭证；列表/详情/重核提示区分该结果与生成、待核对。保存失败不再发收到或改变原请求。旧客户退款/付款/核销日期、库存和处理来源 E/R 均未改。

F4 已执行申请的原结果核对与后提交会计共用“本申请全部资金准确一笔”的口径；额外其它退款或错误类型流水不能被忽略而显示回款或零分核对成功。拒绝只保留待核对，不再收钱或改变原 AP、资金及固定收到回执。

F4 后提交种类读取失败仍是已收回款成功、凭证待核对；状态保存失败也不再次收到、不改现金/AP、原真实收回日、首次批准日或完整永久 ACK。自动重试只处理凭证结果，单笔读取/保存失败不能截断后续申请；旧核销无资金凭证策略保持。

### F5/F6 员工退款办理边界

供应商退款与实物采购退货分开：RF草稿准确绑定PR/PO/AP/原正付款分配，确认冻结不收款，明确实际已收到才保存资金事实；取消只RF1/2，RF3不可撤销。UI显示四位现金金额和原PR行量/价，PR总额、PR剩余额度、AP净已付及分配额度分别保真，不夹零或用PR预算替代最终回款能力。无本系统原单、手工AP、预付无准确分配、NULL身份仍人工核对，不猜供应商或用负付款。

原采购退货详情草稿提供二级退款入口，原paid负余额门与实物派发流程保持。RF1进入同现有待我审批的document确认条目，identity为document:supplier_refund:id:confirm；engine instance/task/flow/step均NULL，既有六引擎不扩。confirmAllowed只说明本次新鲜详情的当前授权/自批，写事务仍权威。未知原结果永久保完整体/原key/日期，成功回执不等于凭证已核对；F5/F6没有执行真实实物、现金或会计验收。

采购退货负余额保护保持原 paid/预计退货计算与 409 文案，仅锁后准确原 PO/PR 的本系统采购退货确认附加 PURCHASE_RETURN_REFUND_REQUIRED 和 purchaseReturnId/purchaseOrderId；销售、手工、无准确原 PO 或未 opt-in 的 helper 调用保留原无结构来源错误。详情按准确 code/data 和原 owner/活动代次提供员工显式点开的供应商退款入口，不自动跳转，不替员工确认回款或授权。补录 RF 行沿读取时的原上下文取得展示/操作资格，刷新不把旧行或旧弹窗回调赋予新资格。

退款恢复清理以本次原请求完整身份和准确回执为准，不能把同 user/base/draft 的另一个新 UUID/key/body 记录当作原动作。原回款和相关申请成员从原查询入口携带，等待刷新期间新建或替换的完整组不由旧回调清理；有效但不同现金 ACK 也不能代替本次原 ACK。应用自身恢复状态可以合法转态，但父请求与原 receive 完整体/来源/日期关系不得换，异常保留当前记录并明确待核对。

已确认补录申请的合法 ACK 转态保持永久 applicationId/id/applicationNo/businessDate/period 不变；仅 status/reused/executed/rejected 可转态，另一合法申请 ID 或单号也不能替换原申请回执。


### 2026-10-07 合并发布：旧处理单状态显示

处置标准状态前后端由 `documentStatusRules` 生成；仅完整详情中含旧促销/退供应商类型的已批准单显示「待签认」，原数值与审批快照保持。列表与筛选使用标准状态，不从缺失明细猜测类型。

PDA 拆分、塑料盒放货与还原必须明确设备身份并有有效非空绑定仓；同键重放也先复查当前范围，等待后复核锁定行当前仓库。不扩大修改全局 PDA middleware。


### 成套配件商品资料与等级价（2026-10-07，本地实现）

用户确认成套配件资料与普通商品一致：进价和 A/B/C/D 售价独立维护，空售价沿系统加价比例计算，组成另由多个真实商品及每套基本量定义。套主档的进价是资料报价依据，库存/出库成本仍以真实组件为事实源；不在套主档增加实物库存、批次或补货策略。成套数量仍为整数，基本单位名称默认“套”，可维护为“组”等成交名称，不改变组件基本单位或换算公式。

新选择默认报价按客户等级取所选当前版本 A/B/C/D，客户端附带的默认 unitPrice 不成为权威。B/C/D 为历史 NULL 时只回退该版本原 A，明确 0 不回退；只读预览可解释 0，正式成交仍须大于零。手工成交价保留原约束。客户价目表现有 product_id 条目仍只作用真实普通商品，不伪造套的 product_id。

新成交组冻结 metadata.quote 的等级与参考价、kitUnit 和 kitIdentity 的型号/颜色/供应商型号；历史缺这些字段时单位回退“套”、身份显示未知，不读取当前资料猜历史。保存后的组成、成交价、分摊与单位身份按原组保留；客户变化时新的等级报价重新核对，旧单一价组沿兼容规则。只改资料不追改库存、已成交价、收入或退货依据。

### 普通与成套同单创建（2026-10-07，本地实现）

新增销售统一从 `/sale/new` 进入，同单可混排普通商品与成套配件。标准新单的全部成交行都是 ordinary 时，继续创建普通销售，不给既有单据补商业模型；含任何 kit 时，沿已有 `kit-v1` 商业成交组和物理需求汇总。旧成套深链与冻结成交依据保持；已保存普通单加入套装的规则见下方2026-10-09统一编辑说明。处置来源新单保留原专用链，不与商业组混排。

纯普通载荷以准确匹配本次客户、仓库、lineKey、商品与输入量价的权威预览为依据，送回原 `entryQty/entryUnit/entryUnitPrice`，后端仍按原 fold 计算基本量、金额和 pricing events。不得用物理汇总量、展示基本单位单价或金额倒算原录入价。默认来源按实际报价区分客户价目表与等级价；手工价保留原录入单位成交价和基本单位参考报价。参考价为零表示没有正数参考，普通载荷传 `resolvedPrice:null`，不把零作为合法成交价。重复同商品同仓须先合并；不同仓身份不折叠。

普通来源再开加入套行后，新单可成为 kit-v1；重开来源仍为 ordinary，原来源 scope、请求键与恢复身份不改。单据后续预占、派发、取消、退货和打印仍由最终保存模型走既有调用链，成套成本和库存仍由真实组件承担。

### 销售订单统一编辑（2026-10-09，本地样板，待用户验收）

用户确认订单只有一种录入方式，普通商品和套装可在同单添加。普通历史单、含套装单、新建与原合法改单共用同一编辑器及两种选择器；不要求员工选择订单类型。仅普通行保存沿原普通载荷，首次加入套装时在同一销售单事务中建立kit-v1组，订单ID、单号及已有物料行身份保留；已保存商业组的订单继续沿原商业快照兼容路径，不来回转换历史存储。原普通行恢复保存的录入量、单位、换算率与四位报价，不能从两位行金额除数量倒算报价，既有行备注保留。

添加套装适用于原可编辑草稿及可改单的占库/部分占库/执行中订单，原单仓、零实发、单一有效任务、无退货/挂起改单等资格继续检查，处置来源冻结明细不开放。占库期沿原预占差额调整，执行期沿原任务及物料需求差额调整；商业组派发接入该原任务，不额外创建拣货任务。改单仍只改明细，客户、仓库、运输、收货和订单备注/折扣等原只读字段不解锁；组件才是库存与成本事实，套装主行不产生实物库存。

执行中普通单首次加入套装时，按变更前的普通单核对累计已占、已发和有效预占。申请读取原商品行的三个数量依据，确认仍需在销售单头锁内复核。预占异常时不创建申请，核对后原键可重试。`smoke:sale-commercial-lifecycle` 复验原普通单的差额拒绝、恢复申请及确认回放。

首次普通单编辑预览及升级发送原单editFingerprint与expectedRevision:0，写入在行锁、范围检查及原键重放之后比较基线；过期草稿409且保留输入，不自动合并。完成转换后的同键原载荷仍返回原回执，新键旧基线拒绝。已存商业单继续使用正整数revision，预占/释放/发货等非编辑操作不接受revision0。纯普通保存兼容原update/adjust回执身份，并附基线避免覆盖另一份新内容。

专属临时合成MySQL中的完整商业生命周期及新增四状态编辑回归通过，覆盖原物料ID、原价/备注、预占、原任务、组派发和重放；真实本地页面验证普通单加入套装保存、重复点击、关闭取消及200行滚动。证据位于本任务output/sale-entry-design-20261009/acceptance.md，不能作为生产、实物出库、PDA真机或物理打印通过证明。


### 2026-10-10 收货草稿有界编辑

收货草稿编辑固定原供应商和仓库，只允许修改备注、采购来源行/应到量及运输记录。资格为状态1、从未提交、每一行received/putaway严格为0且没有任何未删除容器（包括历史容器）；不能按汇总抵消或仅检查ACTIVE容器放行。确认采购仍启用且来源订单/商品归属一致、重复来源与数量政策/两位精度/剩余分配限制；自身份配排除只由服务端原单确定。保留来源行ID和原快照，来源失效不静默丢掉原行；基线变化拒绝覆盖并保留员工输入。编辑与提交、同来源两份草稿编辑/建单通过真实行锁序列化，草稿保存不产生收货、上架、打印或结算事实。

收货运费方式1寄付（发送方付）、2到付（接收方付）、3第三方付与销售选项一致，不据此推断本公司已付款。金额可空/明确0，非负两位小数；仅作记录，已上架金额仍按已上架数量乘来源单价，库存成本、应付、费用、资金流水与凭证均不受影响。

## 2026-10-10：收货撤收与历史补打修复

曾调拨事实采用迁移285的永久容器标记，撤收读取整单全部未删容器（含在途异常了结后的VOID）。180天库存日志清理不能让往返本仓的容器重新具备撤收资格；旧数据由已知调拨执行事件/流水/在途事实补齐。付款、在途、移仓、锁定、原数量和现货预占守卫保留。

收货详情已有 `/:id/reprint` 的整单/明细/条码服务，从真实容器取商品ID并批量读取 `product_items.name`，不新增容器品名冗余列。入队、print_requeued事件和请求回执同事务；VOID条码不重建标签。该服务可在DONE/FAILED历史清理后重建标签；打印记录页普通补打仍要求现存历史；本轮授权续修在该页加入有效收货来源的显式历史恢复，单头及明细归属、VOID和范围守卫保留，不将任意无历史库存码视为可恢复。GUI继续遵循打印记录页唯一补打入口，详情不新增按钮。本批不修改未知成本、售价估值和开票逆向政策。

### 销售修改的实际差异（2026-10-10，本地实现）

既有编辑/改单/取消路径在原事务中记录真实前后值，原因选填。数量两位、单价显示四位，辅助单位折算后的基本单价原存精度保留；商业主行与物料行分别留存，lineKey、套件版本、快照和组件关系不由请求摘要猜测。原行删除重建本身不算数量或价格变化，无语义差异不追加有效差异，原revision与业务事件保留。失败回滚、同键回放不重复，原编辑基线、范围、预占、财务与状态约束不变。

商业ordinary减量沿用既有冻结录入快照；记录另分当前可精确表达的换算量和原录入量。targetQty/rate不能精确表达两位时，当前换算量显示未记录，不能把旧录入量冒充这次改后输入。审计只说明事实，不重算库存、会计成本或应收；预计采购绑定展示按已有保留。
### 2026-10-10 销售与仓库交接说明

销售取消入口与改单入口的原因均为选填，一次提交共用一个原因，仓库无需再填。原因由已保存的同事务变更记录提供给原销售操作记录和 PDA 调整/退回详情；申请、拆箱、归还、完成阶段按实际业务事实分别展示。旧原因不反推，未记录的确认人不冒用当前登录人。

销售取消由销售服务开启整单事务，锁销售单后逐个从仓储专用入口处理活跃任务。仓储在任务行锁下核对销售单归属，沿用同一连接处理任务状态、容器锁、分拣格、包裹和待归还标记。销售服务负责销售状态、留痕、幂等回执和提交。普通单由销售提供预占释放动作，在任务内的原时点执行，并在整单收口时覆盖没有活跃任务的情况。套单只释放未拣预占，已拣份额由 PDA 归还时释放。ERP 仓储取消入口拒绝直接取消销售关联任务，进行中任务返回 `SALE_ORDER_CANCEL_REQUIRED`，已挂起归还和终态沿用原拒绝规则。非销售任务仍可走仓储入口，采购退货沿用原单连接。

同一仓库任务上的多次改单按实际调整 ID/编号关联；销售操作记录中交接与确认两张表都显示该编号，不能用仓库任务 ID 合并不同原因或确认人。取消没有调整编号时保持空值。两张表沿原操作记录入口默认收起。

普通销售取消继续使用原 `sale.cancel:<id>` action 和原请求状态查询；未知结果保留同一正文与请求键，仅查询或重试原操作。商业销售沿原写入恢复协议传递同一原因。已有审批、财务约束、预计采购绑定及物理确认步骤保持原业务契约。

### 销售占库预览与提交时的仓库状态

- 占库预览在一个一致的只读事务内核对原单、行仓范围、执行挂起、累计占用、预占账本、实物库存、采购在途与绑定、信用和最近占用事件。先验证单头与各行的仓库权限，再计算可用量。用户刷新后才能看到并发提交的新结果。保存仍按原请求键、预览指纹和事件复核，不能按预览直接写入。
- 商品数量规则随明细读取，实际写入继续用锁定的当前规则。原需求 0.30 米、已占 0.10 米时，预览及整单补占的余量都为 0.20 米。分批派发按订单量与累计已占中的较小值减去已派量。用户原始输入超出两位小数仍拒绝。
- 只向可见的启用仓提供新占库选择。实物与可拣量使用同一次容器汇总，已锁容器仍算实物，只有未锁且为正的剩余量可拣。原仓不再可选时要明确换仓，不自动替换。已有占用或成交依据冻结时继续禁止换仓，仍按原权限和已派量办理释放。
- 当整单金额超出客户额度，需要超额放行时，审批依据绑定了每一行的编号、数量与发货仓。预览返回 `credit.originalWarehouseOnly`，占库页面保留原行原仓的部分占库、补占和释放，隐藏换仓和分仓。服务端仍按锁内实际用信独立核对。即使调仓后总金额相同也不能消费原批准，明确拒绝时不自动把分仓数量转入原仓。先释放再补占期间如需改按原仓处理，经办人要核对最新预览。
- 新占库以及分仓都要对所选仓库按主键顺序共享锁定，再核实是否仍启用。目标仓在校验前停用或删除时整笔回滚，不留拆行、预占或采购绑定。已有成功回执按原权限复核后回放。回归用 `test:sale-order-contract`、`smoke:atp`、`smoke:dashboard-sales-v2` 和 `ReserveAllocationDialog.read.test.tsx`。
- 在同一张销售单的页签间切换时，未保存的数量、换仓及分仓保留在页面内存。再次进入会刷新预览，原单变化须先核对。存在草稿或正在保存时，页头提供返回占库入口，并暂停会改变原单的操作。取消编辑或关闭工作区前按统一规则提示。明确拒绝的冻结换仓及分仓不再保留。
- 先释放、再补占或分仓的操作可能部分成功。已成功释放的行不再重复释放，即使读取失败也继续保护待处理的分仓。恢复读取并核对后才能继续。页面重新载入不保证恢复内存草稿，结果不明的请求仍沿原有回执机制处理。回归见 `SaleReservePanel.split-expected.test.tsx` 和 `index.reservation-continuation.test.tsx`。

### 2026-10-13 云端第二批：执行中销售续余量与采购范围

编辑或取消销售草稿、软删除已取消销售单前，检查是否仍有本单预占、未解除的采购绑定或未完成仓库任务。草稿的累计已占、已派或已发数量也应为空或零。异常时返回 `409 SALE_RESERVATION_STATE_CONFLICT`，保留现场，不因编辑或删除自动解除占用。原操作已成功办理时按既有权限和请求内容回放。

普通销售的占库预览、确认占库、发送仓库、按行释放、取消占库、取消未发库房的已占或部分占库订单、占库期直接改单、执行期改单申请与确认，共用按销售单、商品、仓库的核对。累计已占减实发必须等于该维度的有效预占。实发为零也要核对。发现差额返回 `409 SALE_RESERVATION_LEDGER_MISMATCH`，不修改仓储任务、占用、订单或办理记录。合法的原请求回放仍先核账号、范围和请求内容，不因之后占用变化重复执行。

执行中销售可在同一原单补占未占需求；`reserved_qty` 是含已实发部分的累计已占量，补占上限为原需求减累计已占，不能按当前活动预占重算。普通单原10件首批实发4后补占6并实发，原需求10不改、同一应收记录累计200。正常活动仓库任务不阻止补占；原任务取消或改单待确认时拒绝。执行中补占保持状态3，不回退2/6，不释放邻单预占或拣货锁。当前商品数量政策、固定成交单位、原键重放及授信仍生效。已有部分发货后取消剩余会按实发结案，属于员工明确取消；本次未改变该规则。无折扣退货沿原链，折扣退款分配政策未决定，商业kit续量仅有组件/纯回归证据。

采购新单先验证当前原采购仓范围及仓库有效状态，再进入请求回执和业务事务；请求正文不能覆盖HTTP用户范围。原键重放与本人成功结果查询按真实原采购单的当前仓核验，包括原单合法移仓及宽action实际命中的回执；原仓失权不能用旧正文或本人键绕过。本人最小结果核对不新增VIEW/APPROVE权，旧成功单的仓后来停用仍允许合法原结果核对，不能据此新建停用仓采购。空范围数组拒绝已以service模型验证；HTTP无范围行表示现有无限制语义，不冒充空范围用户。

### 2026-10-13 第三批的历史范围

> 以下为当批交接快照。短装和普通退货已由下节规则确定。采购计划转单采用现行的原仓权限和原提交内容复核，详见[后端请求约定](backend-api-sql-conventions.md)。

五经营报表仅修日期与仓绑定、严格分组字段，原开单日口径、金额、简单采购价均值、库存周转/成本与总账封期保持。委派密码按既有角色与仓库集合包含校验，不改岗位权限分配。采购计划转单旧键在scope前的残留尚未修复；第二批直接采购创建不能解释为全部采购入口安全完成。短装关闭、普通折扣退货净额分配仍需业务决定，普通销售S2未决意图恢复及原审计其它待办未借本批一并宣称完成。
## 2026-10-14 用户已批准的普通退货与短装规则

本节更新此前尚待决策的普通折扣退货及短装口径，不改变此前成套销售来源合同。

- 普通退货以冻结原实际净成交额的分预算按累计原值分配，实际退货冲回为两位金额；执行时退完正分预算行当前实际已发量取该资金终点净额减此前实际冲回；零分行实物额度仍逐行校验且现金恒零，后续补发不改旧回执。申请金额是预计，只有实际合格入仓量才冲AR/产生净额receipt。原售价与成本快照保持，不能用当前资料覆盖历史。缺可靠历史依据或既有AR与新投影不一致时明确待核，不能擅改历史金额。既有已付/退款、核销、返货出库约束保持；成套沿原组件预算核实际累计净冲回。见 `docs/cash-cents-policy.md`。
- 结束本次收货任务保留未收需求，按有效分配另建后续任务；原订100、收到20（即使部分仍待上架）仅余80可分配后续任务，不改原ordered。明确“结束剩余采购”才复用原PO关闭动作取消剩余，原上架/占用前提保持。两个动作在UI中使用各自明确名称，不能把短装写为“余量作罢”。
- 仓0默认策略写入仅原管理权限且当前不限仓账号；读取保持。仓库范围是权限事实，前端能力显示只作交互，后端当前写门权威。

此前四位实际金额尾差问题已由03:07 UTC用户两位金额纠正取代，不再等待该选择；历史金额仍不自动改写。月额为零固定资产仍待政策决定，不改历史周转公式、账户分类或next-code删除。

### 普通采购来源部分退货界面（2026-10-14，云端未提交）

普通来源界面允许选择原采购行及本次数量，不再强制整张剩余量退货。零量或移除行表示本次不退，至少一个正量行；基本量不得超过该准确源行剩余量，当前商品整数/两位数量政策不变。原供应商、仓库、sourceItemId、单位和成交价不改；同SKU不同价格源行不合并。后端仍使用原来源锁预算、cash_execution_basis分预算、确认/撤销/实物出库/AP规则，本批不修改执行逻辑或历史账。界面金额是原有估算展示，最终金额以服务端冻结分预算及保存结果为准。

### 循环盘规则、手工候选与按期盘点率

手工重算覆盖本仓商品分档。它沿用已有的统一统计口径，确认前可改为按出库消耗金额或库存占用金额。出库天数只对出库消耗金额生效。自动排程开始处理本仓未完成的计划档位时按既有默认近 90 天出库消耗金额重算，不把临时手工选择定为后续排程设置。

仓库覆盖优先于全局默认。手工按档抽盘和按期盘点率均保留停用决定。停用档位返回空候选和 `enabled=false`，看板仍保留商品数，不能把停用显示成全部完成。仅统计有效仓内未删除且有正余量 ACTIVE 容器的有效商品。按库区或货架选取时也要求库位在同仓、未删除且启用。

规则一次可更新一至三个不同档位。读取返回的 `version` 包含仓库、三个档位的生效值和是否本仓覆盖。新客户端保存时携带原始 `expectedVersion`。锁后如发现版本冲突，返回 409 `CYCLE_RULES_CHANGED` 并保留已保存规则。兼容旧客户端未传版本的保存。保存仅更新明确提交的档位，使用同一连接在提交前读取回执。全局默认写入仍要求明确不限仓和原管理权限。

### 2026-10-15 循环盘覆盖率读取

覆盖率读取与既有 `getCycleRules` 一样，按仓库和 ABC 类只取一个生效规则：本仓覆盖全局，缺少两者才使用 A/B/C 的既有默认周期。本仓停用不会回退为全局启用；停用的有效规则不产生当前到期义务，商品总数仍保留。分别按 `(warehouse_id, abc_class)` 唯一键连接本仓与全局，禁止把二者直接用 `IN (0, w.id)` 连接后累加到期数。仓库范围、商品身份与返回 DTO 不变；不涉及盘点创建、库存调整或排程幂等。

既有 `tests/inventory-abc-scope.test.js` 增补内存关系 SQL 回归，覆盖双规则、不同周期、停用覆盖和范围。仅将 MySQL 日期函数换为固定时间函数，关系连接和聚合直接执行；这不等于 MySQL 原生查询或实库业务验收。

## 2026-10-19 授信批准的占库与出库

超额一律申请审批，管理员和旧直放码不能跳过。按 2026-12-07 的现行时点，销售占库与发送库房共用有效批准校验，绑定客户/额度/金额、商业内容版本和可选截止时间；正常预占与部分发运进度不使批准失效。取消、过期或商业内容变化后不能继续消费旧批准；普通仓管仅凭作业权限和仓范围执行已批准订单。内容证明、旧批准无证明的处理与验证边界见 [授信审批一致性](credit-approval-consistency-2026-10-19.md)。

### 履约提示的周期补扫

内存通知队列是业务提交后的提示。队列溢出、重试耗尽或进程重启后，后台仍按单据类型循环扫描可履约单据和未解决事项。每类每轮最多读取 25 张，失败项在下一轮完整扫描重试。管理员的履约同步诊断提供补扫时间、成功批次、按类型的已处理数和游标，以及失败次数。状态从当前进程开始计算，重启从头补扫，原业务事务和回执不变。

### 销售减量、派发与提前上架

同一占库请求中每条明细只能出现一次。选择发货仓后，整单按商品和最终发货仓校验唯一性，未指定行仓时取订单头仓。分批派发的剩余量取订单量与已占量中的较小值，再扣已派发量，最低为零。同单任一仓库任务有待确认的改单或取消时，新派发须等待确认。已成功派发的原请求键仍按原回执重放。

部分释占时，同一销售明细在一次请求中只可出现一次。成功后，释放事件保存每行实际释放数量、发货仓和单位。原请求键重放不增加批次，后续从该批次补占时按原行、原仓和剩余可补数量核对。

跨层减量立即释放未拣部分的预占及相应预计绑定。已拣部分按本任务、本行、原容器的有效 PICK 数量归还。归还某箱的全部实拣份额时，原箱按其实存整体归位；只退部分实拣份额时才拆箱。原箱上的未拣实存不计入本次退回量。

采购收货提前上架后，容器可以进入调拨。在途或已移出收货仓的容器退出原单的待上架队列。岗位工作台的待上架数量与明细、履约的上架超时与打印异常使用同一收货仓条件。原单保留收货、上架和打印历史，末箱按已记账的收货与上架量结算。

出库确认在锁定销售单与任务后重读当前任务实拣行和原单价格，再扣容器、记录出库与核算应收。PDA 出库确认（`/pda/ship`）必须**逐箱扫码核对**本任务全部有效箱码并展示每一箱内所装商品与数量，禁止扫一箱即自动整单出库；核对全部有效箱后由操作员显式点击「确认本任务出库」提交。套单按当前锁定的金额政策解释，新单使用整数分预算，旧单按已发任务的业务日和任务 ID 累计核对，整张任务只有一个累计金额截点。部分发货后关闭套单余量，单头折扣等于已发毛额减冻结依据下的已发净额。


循环抽盘必须指定非空商品集合。PDA 可盘容器数和扫码录入排除拣货占用的容器；已扫容器在提交前移出可盘范围时需要重盘。调拨已发数量全部收齐且有未发余量时，授权人员可填写原因并短发结案，保留原计划、实发和实收事实。

销售询价和套单中的普通商品仅使用启用且未删除的绑定价格表。商品导入的进价必须为正，选填售价须为非负数。销售统计、待出库及低于进价卡片使用销售整单仓库范围；波次明细数量和路线步数分别求和。履约延期事项按销售行和采购单汇总绑定数量，授信待审批事项只认未过期的最新有效申请。

## 2026-12-05 采销联动闭环（现货闸门、采退预占、改绑与供需统一）

- **普通单和套单派发前的现货校验**：`sale.service.ship()` 在创建仓库任务前，按 `(productId, warehouseId)` 排序调用 `assertOutboundPhysicalAvailable`，校验 `未实发已派发量 + 本批发货量 <= 本仓实物可用量`，套装按物理配件和同仓普通行合并计算。已实发的数量已从实物中扣除，不再计入本次需求。现货不足返回 `409 SALE_OUTBOUND_PHYSICAL_STOCK_INSUFFICIENT`。
- 履约中的本单可用现货与派单、出库采用相同的扣减顺序。仓内实物不足以覆盖全部现货预占时，先保留其他单据的份额。本单预占不等于本单当前可出库数量。已绑定采购的份额仍按预计供给显示。
- 现货不足与预占事实冲突分开处理。后者返回 `409 STOCK_RESERVATION_MISMATCH`，操作人先核对本仓预占明细和采购绑定，不能靠上架或重复提交消除差额。错误响应不包含其他订单的标识或客户信息。
- 销售新增预占前核对同仓同商品有效预占、在途归属及单条采购行剩余供给。其他采购行有余量也不能掩盖某行超占。采购退货不争用已分配的现货，能区分实物不足和预占账不一致，两种拒绝均回滚本次确认且不生成拣货任务。
- 部分实发时按有效预占的编号顺序核销，先用本单现货份额。未出库部分的在途采购依赖最多保留到当前有效预占量。采购上架按对应采购明细兑现，逐笔保留销售单与绑定归属，不能将一条绑定的数量重复记在多张销售单上。
- 释放预占只减本单对应商品仓的有效份额，保留其他单据的预占和采购依赖。整单取消可关闭本单已无有效预占的历史残留绑定，这种清理不再扣仓库预占。
- **普通单部分发货后释放未派发预计绑定与改绑在途采购**：`status = 3`（拣货中）的普通销售单可通过 `releaseStock` 按行释放尚未派发的预计绑定量而不改变单头状态；已绑定在途采购的行可通过 `POST /api/sale/:id/rebind-expected` 原子改绑至同仓同商品的其他在途采购单，并保留 `sale_order_events` 轨迹与刷新履约预测。
- **采购退货确认预占实物库存**：`returns-purchase.service.confirmPR` 按商品升序调用预占引擎写入 `ref_type = 'purchase_return'`、`includeExpected = false` 的实物预占，现货不足抛 `409 PURCHASE_RETURN_STOCK_INSUFFICIENT`；取消退货（非 `pendingCancel`）释放该预占，出库时核销对应预占；禁止直接取消采购退货出库任务（`409 PURCHASE_RETURN_CANCEL_REQUIRED`），必须从采购退货单发起取消。
- **统一供需投影与需求溯源**：共享投影 `utils/supplyDemandProjection.js` 合并采购在途、调拨在途（`status = 3`）、销退待上架、已确认采购退货需求（`status = 2`）与调拨待发出需求（`status = 2`），服务补货建议、低库存预警、库存总览在途列与商品 360° 供需总览（`GET /api/products/:id/supply-overview`）；选品弹窗展示已批准采购单在途量与最早预计到货日。补货计划生成与转采购单通过迁移 `318` 的 `procurement_demand_links` 留存需求来源销售单追溯（读取时强制校验 `SALE_ORDER_VIEW` 与完整销售单仓库范围）。
- **交期承诺与到货联动**：采购改预计到货日支持记录 `reason` 并同步 `order_delivery_commitments` 与履约事件；销售无显式承诺行时回落 `sys_settings.default_delivery_processing_days`（默认 1 天）；收货上架完成后自动记录销售单 `expected_fulfilled` 事件并在入库详情展示 `inboundWaitingSales` 等待销售列表。回归见 `tests/procurement-sale-synergy-guards.test.js`。

## 2026-12-09 PDA 出库拍照留证、库位盘点串位追溯与补盒提醒

- **全类型出库强制拍照留证**：所有出库任务（`sale_out`、`purchase_return`、`sale_return_out`）在 `warehouse-tasks.ship.js` 执行出库事务前统一经过 `assertTaskShipPhotoClosure` 校验，至少存在 1 张有效留证照片（最多 6 张），否则拒绝出库并返回 `409 SHIP_PHOTO_REQUIRED`；任务进入已出库（`status >= 7`）后照片永久锁定，禁止继续上传（`409 SHIP_PHOTO_TASK_CLOSED`）或删除（`409 SHIP_PHOTO_LOCKED_AFTER_SHIP`）。
- **按库位抽盘与串位识别**：`POST /api/stockcheck` 支持 `checkType=2, scopeType='location'` 与 `locationIds`（1–200 个同仓启用库位），自动拉取所选库位当前在库商品作为盘点明细并保留目标库位快照（`scope_location_ids_json`）；`POST /api/stockcheck/:id/locations/:locationId/scan` 按库位替换该库位扫码记录、比对条码系统库位与实扫库位（写 `scanned_location_id` / `expected_location_id` / `location_mismatch`）并按同一盘点单下全部已扫条码重算各商品行 `actual_qty` / `diff_qty`，发现非本盘点单商品串放时一并在响应 `outOfScopeContainers` 中提醒。
- **散件盒低水位/空盒主动补盒**：`GET /api/plastic-boxes/replenish-alerts` 仅统计同仓内存在可用未锁定整件库存（`container_type=1, status=1, remaining_qty>0, locked_by_task_id IS NULL`）且散件盒已空或余量 `<= lowThreshold` 的商品，用于提前补盒而不改动任何库存事实。
- **退货上架库位推荐**：`GET /api/return-tasks/:id/putaway-suggestion` 按「同仓同商品已有在库库位 Top 5 → 同仓启用空库位 Top 5」推荐上架位，偏离推荐库位上架时在库位作业备注留痕。

## 经营看板的统计范围

看板按单汇总普通商品已发毛额、组合确认额和销项税，单次查询内各取一次，再按原单计算折扣、退货和税额。冻结成交的目标额和已履约额仍优先。部分出库的比例运算保留在订单表达式，避免中间结果截短小数后改变分税或汇总尾差。测试包括两笔含四位小数的部分出库、零成本、未开票和分仓汇总。

经营看板按销售业务日和实际到账日分别汇总，同一只读快照包含成交调整依据、趋势、本期及对比期、当期分仓。趋势窗口含本期，对比月在窗口内时复用月小计，窗口外只补查指定月。没有销售的月份仍显示当月回款。利润分析沿用创建时间筛选。

利润分析的订单榜和商品榜在同一快照内共用订单金额、退货和税额分摊结果。先按整单仓库范围和创建时间筛选，对全部符合条件的明细按原精度分摊，再分别按订单和商品排名、各取前 20 名。全量汇总独立计算，不从榜单反推。成本来源、缺失成本标记和舍入时点保持不变。

销售沿用整单仓库范围及已履约口径。月小计直接汇总未舍入的销售额和成本，不能加总界面已舍入的分仓毛利。分仓按订单头仓号合并，优先显示当前名称，缺失时使用单据名称。月小计与无归属分组用 `GROUPING` 区分。估算成本和缺失成本行数仍只展示在两期汇总。回归见 `tests/reports-date-scope-bindings.test.js` 和 `tests/reports-values.smoke.test.js`。

## 2026-12-09 ERP 仅决策与 PDA 唯一物理执行边界

- **其他出库与报废两段式执行**：ERP 创建并提交其他出库申请单（`stock_outbound_orders`）或审批报废单（`inventory_disposal_orders`）均不扣减库存；由绑定本仓的 PDA 在 `/pda/misc-outbound` 逐箱扫描实际来源条码扣减并按余量生成新标签打印任务。
- **收货撤回两段式逐箱核实**：ERP 发起待撤回申请（`POST /api/inbound-tasks/:id/request-void`，前置校验已付应付 `INBOUND_TASK_PAYABLE_PAID`、调拨/锁定/改动守卫，不动容器与账款）→ PDA 逐箱扫描本单全部未作废容器（含未上架与已上架）核验通过后，由 PDA 执行最终撤回落账（`POST /api/inbound-tasks/:id/void-receipt`）。
- **盘点全量经 PDA 审批与无码盘盈建标**：无论是否存在差异，PDA 完成盘点扫码后必须先提交并通过 PDA 审批（`1 → 4 → 5`），再由 PDA 执行落账（`5 → 2`）；发现无码实物或超账面盘盈时，PDA 在按商品/按库位盘点页均可通过「登记盘盈建标」新建待激活条码、打印贴标并复扫确认（按库位提交实盘同时汇总 `inventory_check_surplus_entries`），待盘点落账时统一激活。
- **期初库存导入两段式核实**：ERP 上传库存初始化模板仅生成待核批次（`stock_init_batches`），不直接建容器或写库存缓存；PDA 在 `/pda/stock-init` 逐商品扫描已有箱码（可修改每箱实盘数）或扫库位新建标并复扫确认，零实盘必须显式勾选确认；落账阶段严格按核实时的本仓未锁定在库依据对账，绝不误清核实后新上架的在库箱。
- **调拨在途到货差异闭环**：存在在途容器时禁止 ERP 直接 `force-close`（`409 TRANSFER_IN_TRANSIT_DISCREPANCY_REQUIRED`），须经调入仓 PDA 登记到货差异 → ERP 审批 → 调入仓 PDA 执行损耗核销（置 `VOID` 且同事务置 `has_transfer_history = 1`）。
  - 调入仓登记成功后，同单暂停新的扫码出库和入库，审批通过待核销期间仍暂停（`409 TRANSFER_DISCREPANCY_LOCKED`）。登记和扫码共用调拨单行锁，先出库的箱纳入登记时的在途清单。原操作成功的回执仍可在原有权限和设备范围内重放，不重复扣库。ERP 驳回后恢复扫码，核销结案后不再续发。源仓 PDA 可查看进度并核对上次结果。回归见 `tests/round2-transfer.smoke.test.js` 及 PDA 调拨测试。
  - 调拨出入库重试须匹配原单、箱码和入库时的目标库位。新入库回执带 `locationId`，PDA 同时核对本地请求与返回的库位。旧入库回执不改写，服务端按同单、同人、同箱的唯一入库事件核对商品、数量和当次库位，不能用后来移库后的库位替代。内容冲突或旧事件不足以确认时返回 `409 TRANSFER_SCAN_REQUEST_MISMATCH`，仍可查询本人原结果核对实物。

### 首批发货后的原仓补占

普通销售单已存在冻结成交依据时，保留原行在原发货仓补占，禁止新增拆行或将尚未预占的行改到其他仓。未冻结时仍可按可用量分仓。原行已有预占时，直接换仓仍按 `RESERVE_WAREHOUSE_CHANGE_NOT_ALLOWED` 拒绝。成套配件、原释放批次和待仓库确认的限制保持原样。

占库预览用 `warehouseChangesLocked` 提示仓库是否锁定，页面隐藏换仓和分仓入口。销售单锁内再次核对最新依据，拒绝时返回 `409 SALE_ADJUSTMENT_FROZEN_SOURCE_CONFLICT`。首次明确拒绝后重新加载预览，旧分仓草稿不能带入下一次提交。上次响应不明的重试即使遇到冲突也保留原键待查。禁止为了补占重写成交依据、历史账款或授信算法。

自动回归见 `sale-reservation-continuation.test.js`、`SaleReservePanel.split-expected.test.tsx` 和 `useOrdinarySaleOperation.test.tsx`。

### 普通占库原键核对

普通销售首次成功占库时，服务在同一事务内将本次请求内容摘要绑定到原操作记录。原行依据明细编号、仓库与数量核对，拆出行还要保留来源、目标仓和提交顺序，避免改变分摊顺序。仓库名称由服务端读取。更换预览依据也不视为原请求。重放先核对当前单头、明细和指定仓权限。原键绑定过不同内容时返回 `409 CHANGE_REQUEST_CONFLICT`，保留原成功记录。

原先无摘要的回执不改写。成套销售仍兼容原键空内容确认，原释放批次补占继续单独核对原批次及逐行数量。两者都不接受拆行。普通占库首次成功响应继续为空。原键查询只在动作、单据和资源均匹配时兼容旧空结果或只含有效正整数 `reservationEventId` 的成功结果。释放、首次提交或额外字段不得借此确认。异常后先查原操作，不能用新请求自动补做。

回归见 `sale-reservation-continuation.test.js`、`sale-atp.smoke.test.js`、`useOrdinarySaleOperation.test.tsx`。

### 同时调减和分仓

一次保存包含调减和新增占用时，页面先释放再占用。两步各用独立请求键，共用当前订单的待确认记录。第一步失败时保留输入并停止。第一步已成功而第二步缺货时，页面说明已释放的结果，重新读取当前占用量，保留尚可办理的分仓输入。调减行以重读值为准，包括期间其他人追加的占用。修正缺货数量后只提交未完成的调整。

预览刷新失败时禁止提交，结果不明时先核对原操作。首批出库导致原分仓计划失效时撤下分仓输入，继续允许原仓按原行补占。两步分别落账，页面不会自动撤销已成功的释放。回归见 `SaleReservePanel.split-expected.test.tsx` 和 `AllocationDialogs.pending.test.tsx`。

### 释放和发送库房的原键重试

普通销售按原单和动作核实本人请求。释放与发送库房先检查当前单头、明细仓和处置范围。整单、按明细指定数量、旧版按行编号派单分别核对。明细换序不改变原请求，旧版派单的行编号按集合比较。空数组沿用整单含义，明细数量与旧行编号仍不能同时指定。

新操作在业务事务中绑定原内容。原键改行、改量或改范围都返回 `409 CHANGE_REQUEST_CONFLICT`，不会再执行，也不会覆盖原回执。回执保存失败连同摘要和业务一起回滚。保留无键入口、无摘要历史回执和成套配件原有确认流程。回归见 `disposal-handling-target-guards.test.js`。

### 销退收货、质检选货与货架库存提示

销售退货的 PDA 收货和质检通过 `GET /return-tasks/:id/scan-product` 核对任务、设备仓库、账号范围和作业阶段。查看与执行退货的权限缺一不可。查询只用于选货，不写数量、箱、标签或账款。成功结果只含任务编号、阶段和本单商品编号。

先精确匹配未删除商品的编码或条码，停用档案仍参与判断。匹配到本单以外的商品就停止。匹配到不同商品，或当前档案与本单留存的商品编码指向不同商品时，提示人工核实。同一商品多行按商品编号判断。未命中当前档案时仍可认本单留存编码。没有编码或条码依据才尝试本单唯一货号及旧编号。其他任务的商品不能由数字后缀带入。

货架提示保留当前仓的容器识别顺序。商品先按完整编码和条码查找，二者均无匹配才尝试旧编号。提示只核对在库情况，不改库存或主货架。回归见 `audit-return-putaway.test.js` 和 `product-rack-bindings.test.js`。

### 销售退货选单的仓库与可退项

原销售单选择表显示订单仓库和全单可退项。分仓出库后，订单仓库可能已无可退数量。可选的仓库筛选按订单仓库或明细涉及仓库匹配，可退项仍统计全单。选定订单后，按实际出库仓库核对可退明细和数量。

### 两个窗口调整同一张销售单的库存占用

占用状态以实际已占量为准，分仓输入在办理前标明待保存或待核对。未改动的行随后台刷新更新。已填写目标的行若实际占用、明细或仓库变化，保留输入并暂停保存。“核对最新占用”仅重置已冲突的行及对应分仓，员工核对后重新输入并保存。整单已占齐时只允许在可释放范围内调减。履约中缺少实际占用或与当前订单明细不符时先重新读取。

先释放再补占的两步各有原请求键。带预览依据的第一步成功后，先重读版本并核实各行只发生本次释放，再提交第二步。若核对失败、缺货或他人又调整占用，已释放数量不重复扣减，尚未办理的分仓可在核对后继续。首次明确拒绝旧预览才结束本次请求。断网或重试时冲突，仍须按原键查证之前的结果。

### 按商品拣货的推荐与占用提示

`getMySkuPickDetail` 先按既有账号和设备范围取得同商品任务，仍以明细展示需求及进度。只为待拣行按仓读取候选。普通任务共用同仓未锁箱。销售退货返出仅取本次待拣返出任务的预锁箱，再按任务分配。沿用库位路径、同库位先进先出、整箱与散件规则，已拣齐行无推荐。整单数量仍汇总该任务的所有商品。

同商品同仓的多个任务都没有建议时，按任务主键升序先取四个占用任务摘要，每行排除自己后最多显示三个。多商品单据仍按原上限分别处理。推荐不锁定实物，多个任务可能同时看到一个未锁箱。扫码仍在原事务中复核箱、任务和权限。复验见 `tests/pick-suggestions-and-no-whole-case-partial.test.js` 和 `npm run test:inventory-lock-order`。
