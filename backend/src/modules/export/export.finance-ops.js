'use strict'

const { collectExportRows } = require('../../utils/exportRows')
const { normalizeExportDateTime } = require('../../utils/excelExport')
const { beijingTodayYmd } = require('../../utils/backendTime')
const fixedAssetsService = require('../fixed-assets/fixed-assets.service')
const expenseClaimsService = require('../finance/expense-claims.service')
const financeAccountsService = require('../finance/finance-accounts.service')
const accountingPeriodService = require('../accounting/accounting.period.service')
const taxService = require('../accounting/accounting.tax.service')
const companiesService = require('../accounting/companies.service')
const { buildExportPayload } = require('./export.format')

/** 固定资产台账 */
async function getFixedAssetsExportPayload(query = {}) {
  const { list } = await collectExportRows(fixedAssetsService.listAssets, {
    keyword: query.keyword || '',
    status: query.status || '',
    companyId: query.companyId || 1,
  })
  const DEPR_LABEL = { 1: '平均年限法', 2: '双倍余额递减', 3: '工作量法' }
  const ASSET_STATUS = { 1: '使用中', 2: '已提足', 3: '已处置' }
  const rows = list.map(a => ({
    asset_no: a.assetNo,
    asset_name: a.assetName,
    category: a.category || '—',
    department_name: a.departmentName || '—',
    acquire_date: a.acquireDate instanceof Date ? beijingTodayYmd(a.acquireDate) : (a.acquireDate || ''),
    original_cost: a.originalCost != null ? a.originalCost : '',
    residual_rate: a.residualRate != null ? a.residualRate : '',
    useful_months: a.usefulMonths ?? '',
    depr_method_name: DEPR_LABEL[Number(a.deprMethod)] || '—',
    monthly_depr: a.monthlyDepr != null ? a.monthlyDepr : '',
    accum_depr: a.accumDepr != null ? a.accumDepr : '',
    net_book_value: a.netBookValue != null ? a.netBookValue : '',
    status_name: ASSET_STATUS[Number(a.status)] || '—',
    dispose_type_name: a.disposeTypeName || '',
    remark: a.remark || '',
  }))
  return buildExportPayload({
    filenamePrefix: '固定资产台账',
    sheetName: '固定资产',
    columns: [
      { header: '资产编号', key: 'asset_no', width: 16 },
      { header: '资产名称', key: 'asset_name', width: 24 },
      { header: '类别', key: 'category', width: 14 },
      { header: '部门', key: 'department_name', width: 14 },
      { header: '入账日期', key: 'acquire_date', width: 14 },
      { header: '原值', key: 'original_cost', width: 14 },
      { header: '残值率', key: 'residual_rate', width: 10 },
      { header: '使用月数', key: 'useful_months', width: 10 },
      { header: '折旧方法', key: 'depr_method_name', width: 14 },
      { header: '月折旧', key: 'monthly_depr', width: 12 },
      { header: '累计折旧', key: 'accum_depr', width: 14 },
      { header: '账面净值', key: 'net_book_value', width: 14 },
      { header: '状态', key: 'status_name', width: 10 },
      { header: '处置方式', key: 'dispose_type_name', width: 10 },
      { header: '备注', key: 'remark', width: 24 },
    ],
    rows,
  })
}

/** 费用报销单 */
async function getExpenseClaimsExportPayload(query = {}) {
  const { list } = await collectExportRows(expenseClaimsService.findAll, {
    status: query.status || '',
    keyword: query.keyword || '',
    applicantId: query.applicantId || '',
    startDate: query.startDate || '',
    endDate: query.endDate || '',
    minAmount: query.minAmount ?? '',
    maxAmount: query.maxAmount ?? '',
  })
  const rows = list.map(c => ({
    claim_no: c.claimNo,
    title: c.title,
    applicant_name: c.applicantName,
    total_amount: c.totalAmount != null ? c.totalAmount : '',
    status_name: c.statusName,
    item_count: c.itemCount ?? '',
    submitted_at: normalizeExportDateTime(c.submittedAt),
    approved_by_name: c.approvedByName || '—',
    approved_at: normalizeExportDateTime(c.approvedAt),
    reject_reason: c.rejectReason || '',
    paid_account_name: c.paidAccountName || '—',
    paid_at: normalizeExportDateTime(c.paidAt),
    paid_by_name: c.paidByName || '—',
    remark: c.remark || '',
    created_at: normalizeExportDateTime(c.createdAt),
  }))
  return buildExportPayload({
    filenamePrefix: '费用报销列表',
    sheetName: '费用报销',
    columns: [
      { header: '单号', key: 'claim_no', width: 18 },
      { header: '标题', key: 'title', width: 24 },
      { header: '申请人', key: 'applicant_name', width: 12 },
      { header: '总金额', key: 'total_amount', width: 14 },
      { header: '状态', key: 'status_name', width: 10 },
      { header: '明细数', key: 'item_count', width: 8 },
      { header: '提交时间', key: 'submitted_at', width: 18 },
      { header: '审批人', key: 'approved_by_name', width: 12 },
      { header: '审批时间', key: 'approved_at', width: 18 },
      { header: '驳回原因', key: 'reject_reason', width: 20 },
      { header: '付款账户', key: 'paid_account_name', width: 16 },
      { header: '付款时间', key: 'paid_at', width: 18 },
      { header: '付款人', key: 'paid_by_name', width: 12 },
      { header: '备注', key: 'remark', width: 24 },
      { header: '创建时间', key: 'created_at', width: 18 },
    ],
    rows,
  })
}

/** 资金账户 */
async function getFinanceAccountsExportPayload(query = {}) {
  const { list } = await financeAccountsService.findAll({
    keyword: query.keyword || '',
    type: query.type || '',
    isActive: query.isActive ?? '',
  })
  const rows = list.map(a => ({
    code: a.code,
    name: a.name,
    type_name: a.typeName || '—',
    account_no: a.accountNo || '—',
    bank_name: a.bankName || '—',
    holder: a.holder || '—',
    opening_balance: a.openingBalance != null ? a.openingBalance : '',
    current_balance: a.currentBalance != null ? a.currentBalance : '',
    is_active: a.isActive ? '启用' : '停用',
    remark: a.remark || '',
  }))
  return buildExportPayload({
    filenamePrefix: '资金账户列表',
    sheetName: '资金账户',
    columns: [
      { header: '编码', key: 'code', width: 16 },
      { header: '名称', key: 'name', width: 20 },
      { header: '类型', key: 'type_name', width: 12 },
      { header: '账号', key: 'account_no', width: 20 },
      { header: '开户行', key: 'bank_name', width: 20 },
      { header: '户名', key: 'holder', width: 16 },
      { header: '期初余额', key: 'opening_balance', width: 14 },
      { header: '当前余额', key: 'current_balance', width: 14 },
      { header: '状态', key: 'is_active', width: 8 },
      { header: '备注', key: 'remark', width: 24 },
    ],
    rows,
  })
}

/** 会计期间 */
async function getAccountingPeriodsExportPayload(query = {}) {
  const list = await accountingPeriodService.listPeriods(query.companyId || 1)
  const rows = list.map(p => ({
    period: p.period,
    status_name: p.closed ? '已结账' : '未结账',
    closing_status: p.closingStatus === 'current' ? '已最新'
      : p.closingStatus === 'stale' ? '待结转'
      : p.closingStatus === 'missing' ? '未生成' : p.closingStatus === 'not_required' ? '无需结转' : '—',
    closed_by_name: p.closedByName || '—',
    closed_at: normalizeExportDateTime(p.closedAt),
  }))
  return buildExportPayload({
    filenamePrefix: '会计期间列表',
    sheetName: '会计期间',
    columns: [
      { header: '期间', key: 'period', width: 12 },
      { header: '状态', key: 'status_name', width: 10 },
      { header: '结转状态', key: 'closing_status', width: 10 },
      { header: '结账人', key: 'closed_by_name', width: 12 },
      { header: '结账时间', key: 'closed_at', width: 18 },
    ],
    rows,
  })
}

/** 报税数据（税会差异调整项） */
async function getTaxAdjustmentsExportPayload(query = {}) {
  const list = await taxService.listAdjustments({
    companyId: query.companyId || 1,
    period: query.period || '',
    taxType: query.taxType || '',
  })
  const TAX_TYPE_NAME = { 1: '增值税', 2: '所得税' }
  const rows = list.map(t => ({
    period: t.period,
    tax_type_name: TAX_TYPE_NAME[Number(t.taxType)] || '—',
    adjust_item: t.adjustItem,
    amount: t.amount != null ? t.amount : '',
    remark: t.remark || '',
  }))
  return buildExportPayload({
    filenamePrefix: '报税调整项',
    sheetName: '报税调整',
    columns: [
      { header: '申报期间', key: 'period', width: 12 },
      { header: '税种', key: 'tax_type_name', width: 10 },
      { header: '调整项', key: 'adjust_item', width: 24 },
      { header: '金额', key: 'amount', width: 14 },
      { header: '备注', key: 'remark', width: 24 },
    ],
    rows,
  })
}

/** 合并报表 · 账套列表 */
async function getCompaniesExportPayload() {
  const { list } = await collectExportRows(companiesService.listCompanies, {})
  const rows = list.map(c => ({
    code: c.code,
    name: c.name,
    tax_no: c.taxNo || '—',
    is_group: c.isGroup ? '是' : '否',
    parent_name: c.parentName || '—',
    currency: c.currency || '—',
    start_period: c.startPeriod || '—',
    is_active: c.isActive ? '启用' : '停用',
    remark: c.remark || '',
  }))
  return buildExportPayload({
    filenamePrefix: '账套列表',
    sheetName: '账套',
    columns: [
      { header: '编码', key: 'code', width: 16 },
      { header: '名称', key: 'name', width: 24 },
      { header: '税号', key: 'tax_no', width: 20 },
      { header: '集团账套', key: 'is_group', width: 10 },
      { header: '上级账套', key: 'parent_name', width: 16 },
      { header: '币种', key: 'currency', width: 10 },
      { header: '启用期间', key: 'start_period', width: 12 },
      { header: '状态', key: 'is_active', width: 8 },
      { header: '备注', key: 'remark', width: 24 },
    ],
    rows,
  })
}

module.exports = {
  getFixedAssetsExportPayload,
  getExpenseClaimsExportPayload,
  getFinanceAccountsExportPayload,
  getAccountingPeriodsExportPayload,
  getTaxAdjustmentsExportPayload,
  getCompaniesExportPayload,
}
