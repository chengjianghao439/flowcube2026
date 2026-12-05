/** 会计核算类型（文档 10 · Phase 0 科目地基） */

export interface Account {
  id: number
  code: string
  name: string
  category: number      // 1资产 2负债 3权益 4成本 5损益(收入) 6损益(费用)
  balanceDir: number    // 1借 2贷
  parentId: number | null
  level: number
  isLeaf: number        // 1明细科目(可记账) 0汇总科目(有下级)
  auxType: number       // 0无 1往来单位
  isActive: number      // 1启用 0停用
  isPreset: number      // 1系统预置
  sortOrder: number
  remark: string | null
  createdAt: string
  children?: Account[]   // 仅树形接口包含
}

export interface CreateAccountParams {
  code: string
  name: string
  category: number
  balanceDir?: number
  parentId?: number | null
  auxType?: number
  sortOrder?: number
  remark?: string | null
}

export interface UpdateAccountParams {
  name?: string
  category?: number
  balanceDir?: number
  auxType?: number
  sortOrder?: number
  remark?: string | null
}

// ── 展示用静态枚举（分类标识，非业务规则） ──────────────────────────────
export const ACCOUNT_CATEGORY_LABELS: Record<number, string> = {
  1: '资产', 2: '负债', 3: '权益', 4: '成本', 5: '收入', 6: '费用',
}
export const BALANCE_DIR_LABELS: Record<number, string> = { 1: '借', 2: '贷' }

/** 资产/成本/费用 借；负债/权益/收入 贷（仅用于新建时预填方向，最终以后端为准） */
export function defaultBalanceDir(category: number): number {
  return (category === 1 || category === 4 || category === 6) ? 1 : 2
}

// ── 记账凭证（Phase 1） ──────────────────────────────────────────────
interface VoucherEntry {
  id: number
  lineNo: number
  accountId: number
  accountCode: string
  accountName: string
  direction: number      // 1借 2贷
  amount: number
  summary: string | null
  auxType: number
  auxId: number | null
  auxName: string | null
}

export interface Voucher {
  id: number
  voucherNo: string
  voucherDate: string
  period: string
  sourceType: string
  sourceTypeName: string
  sourceId: number | null
  sourceNo: string | null
  summary: string | null
  totalDebit: number
  totalCredit: number
  status: number         // 1已生成 2已审核 3已冲销
  isReversal: number
  reversedId: number | null
  approvedBy?: number | null
  approvedAt?: string | null
  createdAt: string
  entries?: VoucherEntry[]
}

export interface GenerateStats {
  created: number
  updated: number
  unchanged: number
  reversed: number
  empty: number
  total: number
}

interface ReconciliationItem {
  name: string
  voucher: number
  business: number
  diff: number
  matched: boolean
}

/**
 * 未入账应付（任务 3b）。三项勾稽只覆盖「已进凭证体系」的业务，非单据应付（运费/手工）
 * 若没有凭证来源，会同时从凭证侧和业务侧消失、显示为平——这份数据就是用来把它显式报出来的。
 * total = unclassified + pendingVoucher。
 */
interface UnpostedLedger {
  /** 未入账合计（2202 凭证净额尚未覆盖的应付金额） */
  total: number
  /** 其中因缺借方科目而无法入账的金额（历史记录，凭证引擎有意跳过不猜科目，需财务确认后补录） */
  unclassified: number
  /** unclassified 对应的笔数 */
  unclassifiedCount: number
  /** 其中有借方科目、但凭证净额没盖住的金额（少记或被红字冲销，需查凭证补记） */
  uncovered: number
  /** uncovered 对应的笔数 */
  uncoveredCount: number
}

export interface ReconciliationResult {
  items: ReconciliationItem[]
  unpostedLedger: UnpostedLedger
  inventoryReconciliation?: {
    accountCode: string
    name: string
    voucher: number
    business: number
    diff: number
    matched: boolean
    basis?: string
  }
  fundBalanceReconciliation?: {
    name: string
    accountBalance: number
    ledgerBalance: number
    openingFundTotal: number
    adjustFlowNet: number
    diff: number
    matched: boolean
  }
  supplierRefunds?: { cashAmount4: string; projectedAmount2: string; roundingDifference4: string; netPaid4: string; currentPaid4: string; paidDifference4: string; balanceDifference4?: string; mismatchedPaymentCount?: number; matched: boolean }
}

export interface ManualEntryInput {
  accountId: number
  direction: number
  amount: number
  summary?: string | null
  auxType?: number
  auxId?: number | null
  auxName?: string | null
}
export interface CreateManualVoucherParams {
  voucherDate: string
  summary?: string | null
  entries: ManualEntryInput[]
}

export const VOUCHER_STATUS_LABELS: Record<number, string> = { 1: '已生成', 2: '已审核', 3: '已冲销' }

// ── 总账 / 报表（Phase 2） ──────────────────────────────────────────────
export interface TrialBalanceRow {
  accountId: number
  code: string
  name: string
  category: number
  categoryName: string
  balanceDir: number
  level: number
  isLeaf: boolean
  openingDebit: number
  openingCredit: number
  periodDebit: number
  periodCredit: number
  closingDebit: number
  closingCredit: number
}
export interface TrialBalance {
  period: string
  start: string
  end: string
  list: TrialBalanceRow[]
  totals: {
    openingDebit: number; openingCredit: number
    periodDebit: number; periodCredit: number
    closingDebit: number; closingCredit: number
  }
  balanced: { period: boolean; closing: boolean }
}

interface LedgerEntry {
  voucherId: number
  voucherNo: string
  voucherDate: string
  summary: string | null
  auxName: string | null
  debit: number
  credit: number
  balance: number
}
export interface AccountLedger {
  account: { id: number; code: string; name: string; balanceDir: number }
  period: string
  openingBalance: number
  closingBalance: number
  list: LedgerEntry[]
}

export interface AuxLedgerRow {
  auxId: number | null
  auxName: string
  opening: number
  periodDebit: number
  periodCredit: number
  closing: number
}
export interface AuxLedger {
  period: string
  account: { id: number; code: string; name: string; balanceDir: number }
  list: AuxLedgerRow[]
  totals: { opening: number; periodDebit: number; periodCredit: number; closing: number }
}

export interface ReportRow {
  code?: string
  name: string
  amount: number
  ytdAmount?: number
  bold?: boolean
  section?: string
}
export interface IncomeStatement { period: string; rows: ReportRow[]; profit: number; ytdProfit?: number }
export interface CashFlow {
  period: string
  rows: ReportRow[]
  net: number
  operatingNet?: number
  investingNet?: number
  financingNet?: number
  cashSummary?: { opening: number; net: number; closing: number; ledgerClosing: number; matched: boolean }
}
export interface BalanceSheetItem { code: string; name: string; amount: number; yearStart?: number; section?: string }
export interface BalanceSheet {
  period: string
  asOf: string
  assets: BalanceSheetItem[]
  liabilities: BalanceSheetItem[]
  equity: BalanceSheetItem[]
  assetTotal: number
  liabTotal: number
  equityTotal: number
  liabEquityTotal: number
  yearStartAssetTotal?: number
  yearStartLiabEquityTotal?: number
  balanced: boolean
}

export interface OpeningBalanceItem {
  accountId: number
  code: string
  name: string
  category: number
  balanceDir: number
  openingDebit: number
  openingCredit: number
  remark: string | null
}
export interface OpeningBalancesResponse {
  list: OpeningBalanceItem[]
  totals: { debit: number; credit: number; diff: number; balanced: boolean }
}

export interface PeriodChecklistItem {
  key: string
  label: string
  ok: boolean
  blocking?: boolean
  detail: string
  actionHint?: string
}
export interface PeriodChecklist {
  period: string
  readyToClose: boolean
  items: PeriodChecklistItem[]
}

// ── 发票（Phase 3） ──────────────────────────────────────────────────
export interface InvoiceAllocation {
  id?: number
  sourceType?: 'purchase_order' | 'sale_order' | 'expense' | 'freight' | 'fixed_asset'
  sourceId?: number | null
  sourceNo?: string | null
  allocatedAmount: number
}
export interface Invoice {
  id: number
  invoiceType: number       // 1进项 2销项
  invoiceTypeName: string
  invoiceCode: string | null
  invoiceNo: string | null
  partyName: string
  partyTaxNo: string | null
  amountNoTax: number
  taxRate: number
  taxAmount: number
  amountWithTax: number
  invoiceDate: string
  certifiedAt?: string | null
  status: number
  statusName: string
  sourceType: string | null
  sourceId: number | null
  sourceNo: string | null
  allocations?: InvoiceAllocation[]
  remark: string | null
  operatorName: string | null
  createdAt: string
  /** 编辑乐观锁（迁移 263）：编辑时必须原样回传，过期即 409，避免并发编辑静默覆盖 */
  revision: number
}
export interface CreateInvoiceParams {
  invoiceType: number
  invoiceCode?: string | null
  invoiceNo?: string | null
  partyName: string
  partyTaxNo?: string | null
  amountNoTax: number
  taxRate: number
  taxAmount: number
  amountWithTax: number
  invoiceDate: string
  sourceType?: string | null
  sourceId?: number | null
  sourceNo?: string | null
  allocations?: InvoiceAllocation[]
  remark?: string | null
  /** 编辑时的乐观锁版本（创建不需要）；缺失会被后端 400 拒绝 */
  revision?: number | null
}

export type OrderInvoiceStatus = 'unbilled' | 'partial' | 'billed' | 'exempt'

export interface OrderInvoiceTrackingAccount {
  id: number
  code: string
  name: string
  type: number
  accountNo: string | null
}

export interface OrderInvoiceTrackingRow {
  orderId: number
  orderNo: string
  direction: 'sale' | 'purchase'
  sourceType: 'sale_order' | 'purchase_order'
  partyId: number | null
  partyName: string
  warehouseId: number | null
  warehouseName: string
  orderDate: string | null
  lastPayDate: string | null
  orderTotal: number
  paidTotal: number
  designatedPaid: number
  accountNames: string
  targetAmount: number
  invoicedAmount: number
  remainingAmount: number
  invoiceCount: number
  invoiceNos: string[]
  invoiceStatus: OrderInvoiceStatus
  invoiceExempt: boolean
  taxIncluded: boolean
  taxRate: number
}

export interface OrderInvoiceTrackingSummary {
  targetTotal: number
  invoicedTotal: number
  remainingTotal: number
  unbilledCount: number
  partialCount: number
  billedCount: number
  exemptCount: number
  totalCount: number
}

export interface OrderInvoiceTrackingResponse {
  direction: 'sale' | 'purchase'
  invoiceAccounts: OrderInvoiceTrackingAccount[]
  summary: OrderInvoiceTrackingSummary
  list: OrderInvoiceTrackingRow[]
  pagination: { page: number; pageSize: number; total: number }
}
// 状态标签按 invoiceType 分：进项 1待认证2已认证3已抵扣4已红冲；销项 1已开具2已红冲
export const INVOICE_STATUS_LABELS: Record<number, Record<number, string>> = {
  1: { 1: '待认证', 2: '已认证', 3: '已抵扣', 4: '已红冲' },
  2: { 1: '已开具', 2: '已红冲' },
}

// ── 会计期间 / 期末结转（增强②） ────────────────────────────────────────────
export interface AccountingPeriod {
  period: string
  closed: boolean
  closedByName: string | null
  closedAt: string | null
  closingStatus: 'current' | 'stale' | 'missing' | 'not_required'
  yearClosingStatus: 'current' | 'stale' | 'missing' | 'not_required' | null
}

export const CLOSING_STATUS_LABELS: Record<string, string> = {
  current: '结转已最新', stale: '结转需更新', missing: '未生成结转', not_required: '无需结转',
}

// 凭证来源类型，用于筛选及旧接口返回原始代码时的展示。
export const VOUCHER_SOURCE_OPTIONS: Array<{ value: string; label: string }> = [
  { value: 'purchase_settle', label: '采购结算' },
  { value: 'sale_revenue', label: '销售收入' },
  { value: 'sale_cogs', label: '销售成本' },
  { value: 'receipt_in', label: '收款' },
  { value: 'payment_out', label: '付款' },
  { value: 'supplier_refund_in', label: '供应商退款' },
  { value: 'expense_pay', label: '费用报销' },
  { value: 'refund_pay', label: '退款出账' },
  { value: 'purchase_return', label: '采购退货' },
  { value: 'sale_return', label: '销售退货' },
  { value: 'stock_check', label: '盘点盈亏' },
  { value: 'freight_settle', label: '运费结算' },
  { value: 'manual_payable', label: '手工应付' },
  { value: 'manual_receivable', label: '手工应收' },
  { value: 'input_vat_certify', label: '进项税认证结转' },
  { value: 'invoice_tax_adjust', label: '跨期销项税调整' },
  { value: 'fund_transfer', label: '账户内部互转' },
  { value: 'fund_other', label: '其他资金收支' },
  { value: 'payment_adjustment', label: '往来账款调整' },
  { value: 'vat_transfer', label: '月末增值税结转' },
  { value: 'pending_property_close', label: '财产损溢审批结转' },
  { value: 'asset_acquire', label: '固定资产购入' },
  { value: 'asset_depreciation', label: '固定资产折旧' },
  { value: 'asset_disposal', label: '固定资产处置' },
  { value: 'salary_accrual', label: '工资计提' },
  { value: 'social_company', label: '单位社保公积金' },
  { value: 'social_personal', label: '代扣社保公积金' },
  { value: 'salary_payment', label: '工资发放' },
  { value: 'period_close', label: '期末损益结转' },
  { value: 'period_close_year', label: '年度利润结转' },
  { value: 'manual', label: '手工凭证' },
]

// ── 跨期补录申请（任务 7 第二期） ────────────────────────────────────────
// 字段与后端 finance-backfills.service.fmt 一一对应。**按钮该不该出现由后端给**（voidable /
// voteableByApplicant / pendingExecution / voucherPending …），前端只再叠加自己的权限判断：
// 状态机的含义只写在后端一处，前端自己推一遍就会两边漂移。
export interface BackfillApplication {
  id: number
  /** 对外的申请单号（BF-YYYYMMDD-NNNN），列表与详情都显示这个而不是 id */
  applicationNo: string
  /** 业务发生期间（YYYYMM），即当初被闸门拦下的那个已结账期间 */
  period: string
  /** 真实业务日期：补录不该把它改成今天 */
  businessDate: string
  bizType: string
  bizTypeName: string
  bizId: number | null
  /** 原业务单号（如账款单号），审批人要据此核对 */
  bizNo: string | null
  amount: number | null
  reason: string
  /** 0 待审批 / 1 已批准 / 2 已驳回 / 3 历史遗留 / 4 已作废 */
  status: number
  statusName: string
  applicantId: number | null
  applicantName: string | null
  approverId: number | null
  approverName: string | null
  approvedAt: string | null
  approveRemark: string | null
  executedAt: string | null
  executedBizId: number | null
  /** 调整凭证的落期 = 补录当期（执行审批日所在期间），与业务期间不同 */
  postingPeriod: string | null
  voucherGeneratedAt: string | null
  voucherGenerateError: string | null
  voidReason: string | null
  voidedBy: number | null
  voidedByName: string | null
  voidedAt: string | null
  createdAt: string
  /** 已批准但还没执行成功：可重试执行，也可作废重报 */
  pendingExecution: boolean
  /** 待审批时申请人自己可以撤回 */
  voidableByApplicant: boolean
  /** 状态上允许作废（待审批，或已批准但执行不下去） */
  voidable: boolean
  /** 已批准但没执行成功（与 pendingExecution 同义，页面处置相同） */
  replayFailed: boolean
  /** 业务已记账、调整凭证没生成出来，需要点「重试生成凭证」 */
  voucherPending: boolean
  /** 核销类补录本就不产生凭证，页面要显示「不涉及凭证」而不是「待生成」 */
  voucherNotRequired: boolean
  /** 供应商退款逐笔证明结果；零分保留真实资金事实。 */
  voucherResult?: 'generated' | 'notRequired' | 'pending'
  /** 仅详情接口返回：批准后重放原请求用的快照 */
  requestSnapshot?: unknown
}

/** 业务提交后的结果；申请详情加载与凭证证明分别报告。 */
export interface BackfillOperationResult {
  id: number
  applicationNo: string
  bizType: string
  bizTypeName: string
  postingPeriod: string | null
  executed?: boolean
  alreadyExecuted?: boolean
  result?: unknown
  voucherStats: unknown
  vouchersVerified: number
  voucherRequired: boolean
  voucherResult?: 'generated' | 'notRequired' | 'pending'
  voucherError: string | null
  application: BackfillApplication | null
  applicationPending: boolean
  applicationError: string | null
}

export interface BackfillListQuery {
  status?: number | ''
  bizType?: string
  page?: number
  pageSize?: number
}

export interface BackfillListResult {
  list: BackfillApplication[]
  /** 顶部计数：待审批 / 已批准待执行 / 调整凭证待生成，与列表用同一套口径 */
  summary: { total: number; pending: number; pendingExecution: number; voucherPending: number }
  pagination: { page: number; pageSize: number; total: number }
}

/** 补录业务类型（筛选下拉；展示直接用后端 bizTypeName） */
export const BACKFILL_BIZ_TYPE_OPTIONS: Array<{ value: string; label: string }> = [
  { value: 'payment', label: '付款登记' },
  { value: 'receipt', label: '收付款单登记' },
  { value: 'receipt_settle', label: '收付款核销' },
  { value: 'refund', label: '退款出账' },
  { value: 'supplier_refund', label: '供应商退款' },
  { value: 'expense_pay', label: '报销付款' },
]

/** 补录状态（筛选下拉；展示直接用后端 statusName） */
export const BACKFILL_STATUS_OPTIONS: Array<{ value: number; label: string }> = [
  { value: 0, label: '待审批' },
  { value: 1, label: '已批准' },
  { value: 2, label: '已驳回' },
  { value: 3, label: '历史遗留' },
  { value: 4, label: '已作废' },
]
