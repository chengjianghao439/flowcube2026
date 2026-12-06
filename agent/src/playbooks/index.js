// 模块化领域业务 Playbook（SOP）：将复杂财务/仓储/单据交接口径从硬编码 JS 迁出，
// 供大模型按需通过 playbooks.read 读取并结合正交原语自主推理执行。

export const PLAYBOOKS = {
  'sale-handoff-and-ar': {
    id: 'sale-handoff-and-ar',
    title: '销售单全链路交接与应收核对口径',
    domain: 'sale',
    summary: '核查销售单从草稿→占库→拣货出库→退货→收款核销的完整状态与异常卡点',
    content: `# 销售单全链路交接与应收核对口径

1. **核对顺序（4 步收敛，避免无关发散）**（按当前账号权限只查有权访问的来源，缺权直接说明缺哪项权限、不猜测）：
   - ① 用 \`erp.get_document(docType="sale", docNo/id)\` 读取销售单头、明细、状态（1草稿/2已占库/3拣货中/4已出库/5已取消/6部分占库）与客户/仓库。
   - ② 用 \`warehouse.ops_query(action="sale_fulfillment", saleOrderId)\` 查看履约与占库/释放/出库进度；如需细看作业单再用 \`warehouse.ops_query(action="warehouse_tasks", keyword=orderNo)\`。
   - ③ 用 \`orders.query(domain="sale_return", keyword=orderNo)\` 核对是否存在关联销售退货单。
   - ④ 用 \`finance.query(action="payment_records", partyType="customer", partyId, keyword=orderNo)\` 与 \`finance.query(action="party_ledger", partyType="customer", partyId)\` 核对应收金额、已收与未结余额。
   - **停止收敛原则**：上述 4 步返回完整或部分子列表为空即已足够定性汇报，**切勿**因为列表为空继续发散查询全仓统计（\`task_stats\`）、分拣格（\`sorting_bin_pending\`）、历史库存流水（\`inventory.logs\`）或反复 \`tools.discover\`；注意 \`payment_records.id\` 是应收账款记录 ID，**不是**收款单（\`receipt\`）ID，不要拿它去查 \`erp.get_document(docType="receipt")\`。
2. **关键业务红线**：
   - 已占库/执行期销售单改单仅改明细行与金额，绝不修改客户、出库仓、承运商或收货信息；行已有预占时禁止更换发货仓。**小满不直接执行在途销售单改单**，核清差异后请引导员工前往销售订单详情页（\`/sale/:id\`）操作。
   - 若多批次释放/重占或存在冲销/重分配痕迹，务必逐条比对单据时间线与收款明细，用 \`math.calculate\` 精确核算差额，避免口算。
   - 严禁把预占等同于已出库，也严禁把客户预收未核销余额当作某张订单已结清。`,
  },

  'receipt-and-settlement': {
    id: 'receipt-and-settlement',
    title: '客户收款登记与核销两阶段规则',
    domain: 'finance',
    summary: '客户回款入账挂账、核销分配至未结应收账款以及多资金账户处理规范',
    content: `# 客户收款登记与核销两阶段规则

1. **严格两阶段操作（须在财务页面亲自办理）**：
   - **第一阶段（登记收款入账）**：先帮员工核实客户 ID、准确到账金额（严格按分，两位小数，不四舍五入）、入账资金账户（\`master.list(resource="finance_accounts")\`）与收款日期。小满不直接写入收款入账，核清后请引导员工前往「往来收付款（\`/payments/receivable\`）」页登记。
   - **第二阶段（核销分配）**：结合 \`finance.query(action="unsettled_payments", partyId)\` 帮员工核对未结应收明细与月结对账单后，引导员工在「往来收付款（\`/payments/receivable\`）」页完成核销分配。
2. **多资金账户原则**：若系统存在多个启用资金账户且用户未明确指定，必须列出可选账户名称让员工确认，绝不替员工盲选入账账户。
3. **账款隔离红线**：客户应收（type=2）与供应商应付（type=1）严禁混查、混抵；月结对账单候选不等同于散单核销候选，核销落到具体未结 \`payment_records\`。
4. **若遇已结账期间**：后端返回 \`FINANCE_PERIOD_CLOSED\`，应告知员工原因，并按跨期补录规则处理。`,
  },

  'returns-and-refunds': {
    id: 'returns-and-refunds',
    title: '退货、返货出库与退款财务口径',
    domain: 'returns',
    summary: '销售退货/采购退货可退量核对、返货出库不动会计红线与退款执行规范',
    content: `# 退货、返货出库与退款财务口径

1. **销售退货**：
   - 建单前需核对原销售单及各行可退数量（按行实际发货仓关联）。
   - **核心红线**：\`sale_return_out\` 返货出库全程不动会计凭证与应收账款（状态 1/2 的退货应收从未冲减，既不冲减也不加回）。
2. **退款执行**：
   - 客户退款单（\`/api/refunds\`）须先审批/待执行状态方可打款；**小满不直接执行退款打款出账**，请核对单据状态与金额后引导员工前往「客户退款（\`/refunds\`）」页亲自确认出账。`,
  },

  'accounting-period-and-backfill': {
    id: 'accounting-period-and-backfill',
    title: '会计期间锁定、跨期补录与多账套规范',
    domain: 'accounting',
    summary: '已结账期间资金写入拦截、双人分离跨期补录审批及多账套 X-Company-Id 切换规则',
    content: `# 会计期间锁定、跨期补录与多账套规范

1. **已结账期间闸门**：业务日期落在已结账期间（\`acct_periods.status = 2\`）的收付款登记、核销、退款出账、报销付款会被后端拦截并返回 \`409 FINANCE_PERIOD_CLOSED\`。
2. **跨期补录双人分离**：
   - 发起申请需 \`finance.period.backfill\`，审批并执行需**另一名**持有 \`finance.period.backfill.approve\` 的员工；不可自审。
   - 补录落库后资金流水保持真实业务日期，调整凭证落审批当天所属开放期间。
   - 会计结账/反结账属于高危 R3 操作，小满永不代执行，请引导员工到会计核算页面办理。
3. **多账套查询**：调用 \`accounting.query\` 时，若公司启用了多个账套，先查 \`action="companies"\` 确认目标 \`companyId\` 再透传，防止账套串数。`,
  },

  'inventory-atp-and-containers': {
    id: 'inventory-atp-and-containers',
    title: '库存现存、预占、可用量与容器唯一事实源口径',
    domain: 'inventory',
    summary: '区分 ACTIVE 容器实存、预占、列表可用量与 ATP 预计可承诺量',
    content: `# 库存现存、预占、可用量与容器唯一事实源口径

1. **唯一事实源**：现存数量以 ACTIVE 状态容器（\`inventory_containers.remaining_qty\`）实际余量合计为准。
2. **四大核心概念必须区分汇报**：
   - **现存（onHand）**：当前在库 ACTIVE 容器实际余量合计。
   - **预占（reserved）**：已锁定给销售单的可承诺量；预占不扣减实存在库，也不代表已发货。
   - **列表可用（available）**：\`max(0, 现存 - 预占)\`，仅作现货参考。
   - **预计可承诺（ATP）**：销售占库时可能计入预计到货的可承诺量，能否实际拣货出库仍以现货容器与仓库作业检查为准。
3. **仓库范围纪律**：当员工明确指定仓库（如"二仓"）时，必须传对应 \`warehouseId\` 查询并在结论中注明仓库名与查询时点，不可擅自扩为全仓合计。`,
  },

  'monthly-reconciliation': {
    id: 'monthly-reconciliation',
    title: '月结对账单与散单未结账款口径',
    domain: 'finance',
    summary: '查询客户/供应商月结对账单、候选账款及已确认/未结状态核对规范',
    content: `# 月结对账单与散单未结账款口径

1. **区分两个来源**：
   - 月结对账单列表与详情用 \`finance.query(action="statements")\`，其候选单据用 \`action="statement_candidates"\`。
   - 客户实时未结应收总览与核销明细用 \`finance.query(action="unsettled_payments")\` 与 \`action="party_ledger"\`。
2. **对账单导出与核对**：回答对账汇总时需写明客户/供应商全称、对账期间、单据笔数、对账总额、已核销额与未结余额，所有合计数用 \`math.calculate\` 复核。`,
  },
};

export function listPlaybooks() {
  return Object.values(PLAYBOOKS).map(({ id, title, domain, summary }) => ({ id, title, domain, summary }));
}

export function getPlaybook(id) {
  return PLAYBOOKS[id] || null;
}
