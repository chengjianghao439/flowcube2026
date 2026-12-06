'use strict'

const { collectExportRows } = require('../../utils/exportRows')
const { normalizeExportDateTime } = require('../../utils/excelExport')
const expenseClaimsService = require('../finance/expense-claims.service')
const financeAccountsService = require('../finance/finance-accounts.service')
const { buildExportPayload } = require('./export.format')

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
    require_invoice: a.requireInvoice ? '开票账户' : '普通账户',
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
      { header: '开票标记', key: 'require_invoice', width: 12 },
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

module.exports = {
  getExpenseClaimsExportPayload,
  getFinanceAccountsExportPayload,
}
