/**
 * 会计核算 Controller（文档 10 · Phase 0）
 * 取参 → 调 service → successResponse，无 SQL、无业务规则。
 */
const svc = require('./accounting.service')
const voucherSvc = require('./accounting.voucher.service')
const ledgerSvc = require('./accounting.ledger.service')
const invoiceSvc = require('./accounting.invoice.service')
const periodSvc = require('./accounting.period.service')
const { exportVouchers, exportFinancialReport } = require('./accounting.export')
const { successResponse } = require('../../utils/response')

// 多账套隔离（2026-08-21 审计高危修复）：companyScope 中间件挂载后 req.companyId
// 默认 1（主账套）。所有查询/写路径必须把 req.companyId 传入 service 做账套过滤。
const companyOf = (req) => req.companyId ?? 1

// ── 科目 ──────────────────────────────────────────────────────────────
const accountTree = async (req, res, next) => {
  try { return successResponse(res, await svc.getTree(companyOf(req)), '查询成功') } catch (e) { next(e) }
}
const accountFlat = async (req, res, next) => {
  try {
    return successResponse(res, await svc.getFlat({
      onlyLeaf:   req.query.onlyLeaf === '1' || req.query.onlyLeaf === 'true',
      onlyActive: req.query.onlyActive === '1' || req.query.onlyActive === 'true',
      companyId:  companyOf(req),
    }), '查询成功')
  } catch (e) { next(e) }
}
const accountDetail = async (req, res, next) => {
  try { return successResponse(res, await svc.getById(+req.params.id, undefined, companyOf(req)), '查询成功') } catch (e) { next(e) }
}
const accountCreate = async (req, res, next) => {
  try { return successResponse(res, await svc.create({ ...req.body, companyId: companyOf(req) }, req.user?.userId), '创建成功', 201) } catch (e) { next(e) }
}
const accountUpdate = async (req, res, next) => {
  try { await svc.update(+req.params.id, { ...req.body, companyId: companyOf(req) }, req.user?.userId); return successResponse(res, null, '更新成功') } catch (e) { next(e) }
}
const accountRemove = async (req, res, next) => {
  try { await svc.remove(+req.params.id, req.user?.userId, companyOf(req)); return successResponse(res, null, '删除成功') } catch (e) { next(e) }
}
const accountToggle = async (req, res, next) => {
  try { await svc.toggleStatus(+req.params.id, !!req.body.isActive, req.user?.userId, companyOf(req)); return successResponse(res, null, '更新成功') } catch (e) { next(e) }
}

// ── 凭证 ──────────────────────────────────────────────────────────────
const voucherList = async (req, res, next) => {
  try {
    const { list, pagination } = await voucherSvc.listVouchers({
      period: req.query.period, sourceType: req.query.sourceType, status: req.query.status,
      keyword: req.query.keyword, page: req.query.page, pageSize: req.query.pageSize,
      companyId: companyOf(req),
    })
    return successResponse(res, { list, pagination }, '查询成功')
  } catch (e) { next(e) }
}
const voucherDetail = async (req, res, next) => {
  try { return successResponse(res, await voucherSvc.getVoucher(+req.params.id, companyOf(req)), '查询成功') } catch (e) { next(e) }
}
const voucherGenerate = async (req, res, next) => {
  try { return successResponse(res, await voucherSvc.generatePeriodVouchers({ period: req.body?.period || null, userId: req.user?.userId, companyId: companyOf(req) }), '生成完成') } catch (e) { next(e) }
}
const voucherCreateManual = async (req, res, next) => {
  try { return successResponse(res, await voucherSvc.createManualVoucher({ ...req.body, companyId: companyOf(req) }, req.user?.userId), '创建成功', 201) } catch (e) { next(e) }
}
const voucherRemove = async (req, res, next) => {
  try { await voucherSvc.removeVoucher(+req.params.id, req.user?.userId, companyOf(req)); return successResponse(res, null, '删除成功') } catch (e) { next(e) }
}
const voucherReverse = async (req, res, next) => {
  try { return successResponse(res, await voucherSvc.reverseVoucher(+req.params.id, req.user?.userId, companyOf(req)), '冲销成功') } catch (e) { next(e) }
}
const voucherApprove = async (req, res, next) => {
  try { return successResponse(res, await voucherSvc.approveVoucher(+req.params.id, req.user?.userId, companyOf(req)), '审核成功') } catch (e) { next(e) }
}
const voucherUnapprove = async (req, res, next) => {
  try { return successResponse(res, await voucherSvc.unapproveVoucher(+req.params.id, req.user?.userId, companyOf(req)), '反审核成功') } catch (e) { next(e) }
}
const voucherRenumber = async (req, res, next) => {
  try { return successResponse(res, await voucherSvc.renumberVouchers(req.body?.period, req.user?.userId, companyOf(req)), '整理断号完成') } catch (e) { next(e) }
}
const openingBalanceGet = async (req, res, next) => {
  try { return successResponse(res, await voucherSvc.getOpeningBalances(companyOf(req)), '查询成功') } catch (e) { next(e) }
}
const openingBalanceSave = async (req, res, next) => {
  try { return successResponse(res, await voucherSvc.saveOpeningBalances(req.body?.items || [], req.user?.userId, companyOf(req)), '期初余额已保存') } catch (e) { next(e) }
}
const voucherReconciliation = async (req, res, next) => {
  try { return successResponse(res, await voucherSvc.reconciliation(companyOf(req)), '查询成功') } catch (e) { next(e) }
}
const voucherExport = async (req, res, next) => {
  try {
    const { buffer, filename } = await exportVouchers({ period: req.query.period, format: req.query.format, companyId: companyOf(req) })
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`)
    return res.send(Buffer.from(buffer))
  } catch (e) { next(e) }
}

// ── 总账 / 报表（Phase 2） ────────────────────────────────────────────
const ledgerTrialBalance = async (req, res, next) => {
  try { return successResponse(res, await ledgerSvc.getTrialBalance({ period: req.query.period, companyId: companyOf(req) }), '查询成功') } catch (e) { next(e) }
}
const ledgerAccount = async (req, res, next) => {
  try {
    return successResponse(res, await ledgerSvc.getAccountLedger({
      accountId: +req.params.accountId,
      period: req.query.period,
      companyId: companyOf(req),
      auxId: req.query.auxId ?? null,
      auxName: req.query.auxName ?? null,
    }), '查询成功')
  } catch (e) { next(e) }
}
const ledgerAux = async (req, res, next) => {
  try {
    return successResponse(res, await ledgerSvc.getAuxLedger({
      companyId: companyOf(req),
      accountCode: req.query.accountCode || '1122',
      period: req.query.period,
    }), '查询成功')
  } catch (e) { next(e) }
}
const reportIncome = async (req, res, next) => {
  try { return successResponse(res, await ledgerSvc.getIncomeStatement({ period: req.query.period, companyId: companyOf(req) }), '查询成功') } catch (e) { next(e) }
}
const reportBalanceSheet = async (req, res, next) => {
  try { return successResponse(res, await ledgerSvc.getBalanceSheet({ period: req.query.period, companyId: companyOf(req) }), '查询成功') } catch (e) { next(e) }
}
const reportCashFlow = async (req, res, next) => {
  try { return successResponse(res, await ledgerSvc.getCashFlow({ period: req.query.period, companyId: companyOf(req) }), '查询成功') } catch (e) { next(e) }
}
const reportExport = async (req, res, next) => {
  try {
    const { buffer, filename } = await exportFinancialReport({
      type: req.query.type || 'trial-balance',
      period: req.query.period,
      companyId: companyOf(req),
      accountCode: req.query.accountCode || '1122',
    })
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`)
    return res.send(Buffer.from(buffer))
  } catch (e) { next(e) }
}

// ── 发票（Phase 3） ───────────────────────────────────────────────────
const invoiceList = async (req, res, next) => {
  try {
    const { list, pagination } = await invoiceSvc.listInvoices({
      invoiceType: req.query.invoiceType, status: req.query.status, keyword: req.query.keyword,
      page: req.query.page, pageSize: req.query.pageSize,
    }, companyOf(req))
    return successResponse(res, { list, pagination }, '查询成功')
  } catch (e) { next(e) }
}
const invoiceDetail = async (req, res, next) => {
  try { return successResponse(res, await invoiceSvc.getInvoice(+req.params.id, companyOf(req)), '查询成功') } catch (e) { next(e) }
}
const invoiceCreate = async (req, res, next) => {
  try { return successResponse(res, await invoiceSvc.createInvoice(req.body, req.user, companyOf(req)), '创建成功', 201) } catch (e) { next(e) }
}
const invoiceUpdate = async (req, res, next) => {
  try { await invoiceSvc.updateInvoice(+req.params.id, req.body, req.user, companyOf(req)); return successResponse(res, null, '更新成功') } catch (e) { next(e) }
}
const invoiceStatus = async (req, res, next) => {
  try {
    return successResponse(
      res,
      await invoiceSvc.changeStatus(+req.params.id, req.body.action, req.user, companyOf(req), { certifiedAt: req.body?.certifiedAt || null }),
      '操作成功',
    )
  } catch (e) { next(e) }
}
const invoiceRemove = async (req, res, next) => {
  try { await invoiceSvc.removeInvoice(+req.params.id, req.user, companyOf(req)); return successResponse(res, null, '删除成功') } catch (e) { next(e) }
}
const invoiceOrderTracking = async (req, res, next) => {
  try {
    const data = await invoiceSvc.getOrderInvoiceTracking({
      direction: req.query.direction,
      status: req.query.status,
      includeUnpaid: req.query.includeUnpaid,
      accountId: req.query.accountId,
      keyword: req.query.keyword,
      startDate: req.query.startDate,
      endDate: req.query.endDate,
      page: req.query.page,
      pageSize: req.query.pageSize,
      scopeWarehouseIds: req.user?.warehouseIds ?? null,
    }, companyOf(req))
    return successResponse(res, data, '查询成功')
  } catch (e) { next(e) }
}
const invoiceOrderExempt = async (req, res, next) => {
  try {
    const data = await invoiceSvc.setOrderInvoiceExempt({
      direction: req.body.direction,
      orderId: req.body.orderId,
      exempt: req.body.exempt,
      scopeWarehouseIds: req.user?.warehouseIds ?? null,
    }, req.user)
    return successResponse(res, data, data.invoiceExempt ? '已标记为无需开票' : '已恢复开票跟踪')
  } catch (e) { next(e) }
}

// ── 期末结转 / 期间锁定 ───────────────────────────────────────────────
const periodList = async (req, res, next) => {
  try { return successResponse(res, await periodSvc.listPeriods(companyOf(req)), '查询成功') } catch (e) { next(e) }
}
const periodGenerateClosing = async (req, res, next) => {
  try { return successResponse(res, await periodSvc.generateClosingVouchers(req.body?.period, req.user?.userId, companyOf(req)), '结转凭证已生成') } catch (e) { next(e) }
}
const periodClose = async (req, res, next) => {
  try { return successResponse(res, await periodSvc.closePeriod(req.body?.period, req.user, companyOf(req)), '已结账') } catch (e) { next(e) }
}
const periodReopen = async (req, res, next) => {
  try { return successResponse(res, await periodSvc.reopenPeriod(req.body?.period, req.user, companyOf(req)), '已反结账') } catch (e) { next(e) }
}
const periodChecklist = async (req, res, next) => {
  try { return successResponse(res, await periodSvc.getPreCloseChecklist(req.params.period, companyOf(req)), '查询成功') } catch (e) { next(e) }
}
const periodClosePendingProperty = async (req, res, next) => {
  try {
    return successResponse(res, await periodSvc.closePendingProperty(req.params.period, req.body || {}, req.user?.userId, companyOf(req)), '待处理财产损溢已结转')
  } catch (e) { next(e) }
}
const periodTransferVat = async (req, res, next) => {
  try {
    return successResponse(res, await periodSvc.transferVatToUnpaid(req.params.period, req.user?.userId, companyOf(req)), '月末增值税已结转')
  } catch (e) { next(e) }
}

// ── 账套管理（文档10 多账套） ──────────────────────────────────────────
const companiesSvc = require('./companies.service')
const companyList = async (req, res, next) => {
  try { return successResponse(res, await companiesSvc.listCompanies({ page: +req.query.page || 1, pageSize: +req.query.pageSize || 20, keyword: req.query.keyword || '' }), '查询成功') } catch (e) { next(e) }
}
const companyCreate = async (req, res, next) => {
  try { return successResponse(res, await companiesSvc.createCompany(req.body), '账套已创建并复制科目', 201) } catch (e) { next(e) }
}
const companyUpdate = async (req, res, next) => {
  try { return successResponse(res, await companiesSvc.updateCompany(+req.params.id, req.body), '已更新') } catch (e) { next(e) }
}

// ── 合并报表（文档10 多账套合并） ──────────────────────────────────────
const consolidationSvc = require('./consolidation.service')
const consolidationBalanceSheet = async (req, res, next) => {
  try { return successResponse(res, await consolidationSvc.getConsolidatedBalanceSheet({ groupId: +req.query.groupId || +req.query.companyId || 1, period: req.query.period }), '查询成功') } catch (e) { next(e) }
}
const consolidationIncome = async (req, res, next) => {
  try { return successResponse(res, await consolidationSvc.getConsolidatedIncomeStatement({ groupId: +req.query.groupId || +req.query.companyId || 1, period: req.query.period }), '查询成功') } catch (e) { next(e) }
}
const consolidationEliminationList = async (req, res, next) => {
  try { return successResponse(res, await consolidationSvc.listEliminations({ groupId: +req.query.groupId || +req.query.companyId || 1, period: req.query.period || '' }), '查询成功') } catch (e) { next(e) }
}
const consolidationEliminationCreate = async (req, res, next) => {
  try { return successResponse(res, await consolidationSvc.createElimination(req.body, req.user?.userId), '抵消分录已保存', 201) } catch (e) { next(e) }
}
const consolidationEliminationRemove = async (req, res, next) => {
  try { return successResponse(res, await consolidationSvc.removeElimination(+req.params.id, req.query.groupId ? +req.query.groupId : null), '已删除') } catch (e) { next(e) }
}

// ── 替代报税数据（文档10 功能5） ──────────────────────────────────────
const taxSvc = require('./accounting.tax.service')
const taxVat = async (req, res, next) => {
  try { return successResponse(res, await taxSvc.getVatReport({ companyId: companyOf(req), period: req.query.period }), '查询成功') } catch (e) { next(e) }
}
const taxIncome = async (req, res, next) => {
  try {
    const rawRate = req.query.taxRate
    const taxRate = rawRate !== undefined && rawRate !== '' ? Number(rawRate) : undefined
    return successResponse(res, await taxSvc.getIncomeTaxReport({ companyId: companyOf(req), period: req.query.period, taxRate }), '查询成功')
  } catch (e) { next(e) }
}
const taxAdjustmentList = async (req, res, next) => {
  try { return successResponse(res, await taxSvc.listAdjustments({ companyId: companyOf(req), period: req.query.period || '', taxType: req.query.taxType || '' }), '查询成功') } catch (e) { next(e) }
}
const taxAdjustmentUpsert = async (req, res, next) => {
  try { return successResponse(res, await taxSvc.upsertAdjustment({ ...req.body, companyId: companyOf(req) }, req.user?.userId), '已保存') } catch (e) { next(e) }
}
const taxAdjustmentRemove = async (req, res, next) => {
  try { return successResponse(res, await taxSvc.removeAdjustment(+req.params.id, companyOf(req)), '已删除') } catch (e) { next(e) }
}

module.exports = {
  accountTree, accountFlat, accountDetail, accountCreate, accountUpdate, accountRemove, accountToggle,
  voucherList, voucherDetail, voucherGenerate, voucherCreateManual, voucherRemove, voucherReverse,
  voucherApprove, voucherUnapprove, voucherRenumber, openingBalanceGet, openingBalanceSave,
  voucherReconciliation, voucherExport,
  ledgerTrialBalance, ledgerAccount, ledgerAux, reportIncome, reportBalanceSheet, reportCashFlow, reportExport,
  invoiceList, invoiceDetail, invoiceCreate, invoiceUpdate, invoiceStatus, invoiceRemove,
  invoiceOrderTracking, invoiceOrderExempt,
  periodList, periodGenerateClosing, periodClose, periodReopen,
  periodChecklist, periodClosePendingProperty, periodTransferVat,
  companyList, companyCreate, companyUpdate,
  consolidationBalanceSheet, consolidationIncome,
  consolidationEliminationList, consolidationEliminationCreate, consolidationEliminationRemove,
  taxVat, taxIncome, taxAdjustmentList, taxAdjustmentUpsert, taxAdjustmentRemove,
}
