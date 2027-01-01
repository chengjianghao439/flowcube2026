const AppError = require('../../utils/AppError')
const { successResponse } = require('../../utils/response')
const { getScopedOperationRequestStatus } = require('../../utils/operationRequest')
const { assertPackageWorkReceipt, assertCreatePackageReceipt } = require('../packages/packages.receipt-guard')
const logger = require('../../utils/logger')

// 客户端可用旧动作或前缀查回，这里只按服务端实际命中的动作选择原单校验。
async function checkDocumentReceipt(req, res, data, context) {
  const action = String(context.matchedAction ?? '')
  let domain
  if (action.startsWith('sale.urgent:') || action.startsWith('purchase.expectedDate:')) {
    domain = require('../document-activity/order-change-receipt')
  } else if (action.startsWith('sale.')) domain = require('../sale/sale.ordinary-receipt')
  else if (action.startsWith('credit.')) domain = require('../credit-overrides/credit-overrides.receipt')
  else if (action.startsWith('procurement.plan.generate')) domain = require('../procurement/procurement.generate-receipt')
  else if (action.startsWith('fulfillment.')) domain = require('../fulfillment/fulfillment.receipt')
  if (!domain?.isDocumentAction(action)) return
  const purchaseDate = action.startsWith('purchase.expectedDate:')
  if (action.startsWith('sale.delivery-info:') || action.startsWith('sale.urgent:') || purchaseDate) {
    // 按实际命中的原单，复核本人的查看或对应修改权限。仓库范围另行核对。
    const { requireAnyPermission } = require('../../middleware/auth')
    const { PERMISSIONS } = require('../../constants/permissions')
    const check = requireAnyPermission(purchaseDate
      ? [PERMISSIONS.PURCHASE_ORDER_VIEW, PERMISSIONS.PURCHASE_ORDER_CONFIRM]
      : [PERMISSIONS.SALE_ORDER_VIEW, PERMISSIONS.SALE_ORDER_UPDATE])
    await new Promise((resolve, reject) => check(req, res, err => err ? reject(err) : resolve()))
  }
  await domain.assertDocumentReceipt(require('../../config/db').pool, data, req.user?.warehouseIds ?? null, context)
}

const runtimeStats = async (req, res, next) => {
  if (req.user?.roleId !== 1) return next(new AppError('仅系统管理员可查看运行统计', 403, 'PERMISSION_DENIED'))
  try {
    const data = await require('../../utils/runtimeStats').snapshot()
    res.setHeader('Cache-Control', 'private, no-store')
    return successResponse(res, data, '查询成功')
  } catch {
    return next(new AppError('暂时无法读取运行统计', 503, 'RUNTIME_STATS_UNAVAILABLE'))
  }
}

const clientCapabilities = async (_req, res, next) => {
  try {
    const data = await require('./client-capabilities').getClientCapabilities()
    return successResponse(res, data, '查询成功')
  } catch (e) { next(e) }
}

/**
 * 查询一次关键操作的提交回执。
 *
 * PDA 的关键动作（收货/上架/拣货/复核/打包/出库/调拨/退货）在提交前会先写一条
 * operation_requests 记录，网络中断导致「提交出去了但没收到响应」时，前端靠这个接口
 * 回来问服务端「我那次到底成没成」，而不是让员工凭经验决定要不要重扫。
 *
 * 只能查自己的回执：底层按 (request_key, action, user_id) 三元组匹配，
 * user_id 取自 JWT，不接受调用方传入，因此不存在越权查他人操作结果的路径。
 *
 * 2026-09-18 审计 P2[6]：资源级幂等的 action 已落库为 `<base>.<单据ID>`，而客户端
 * （尤其老版本 PDA）保存/上报的仍是固定 action，因此这里走通用作用域解析——先精确匹配，
 * 再用 `action = <base> OR action LIKE '<base>.%'` 兜底，恰好一条才回执。调拨原先的专用
 * 分支已被该通用实现完全覆盖（同样的 exact→legacy 顺序、同样的「同键多单保持待核实」、
 * 同样的回执行归属校验），故不再单独调用，避免两套逻辑漂移。
 */
const requestStatus = async (req, res, next) => {
  try {
    if (String(req.query.action ?? '').startsWith('purchase.requisition.')) throw new AppError('采购申请功能已移除', 410)
    const receiptContext = { requestedAction: req.query.action, requestedWarehouseId: req.query.warehouseId, requestedFingerprint: req.query.requestFingerprint, requestedKey: req.params.key, requestedUserId: req.user?.userId ?? null }
    await require('../inbound-tasks/inbound-tasks.create-receipt').ensureInboundCreateReceiptView(req, res, receiptContext)
    await require('../inbound-tasks/inbound-tasks.edit-receipt').ensureInboundEditReceiptView(req, res, receiptContext)
    await require('../print-jobs/print-jobs.reprint-intent').ensureReprintReceiptPermission(req, res, receiptContext)
    const data = await getScopedOperationRequestStatus({
      requestKey: req.params.key,
      action: req.query.action,
      userId: req.user?.userId ?? null,
      receiptContext,
    })
    if ([receiptContext.requestedAction, receiptContext.matchedAction].some(action => /^invoice\.(create|status)(?:[.:]|$)/.test(String(action ?? '')))) {
      const { requirePermission } = require('../../middleware/auth')
      const { PERMISSIONS } = require('../../constants/permissions')
      const { companyIdOf } = require('../../middleware/companyScope')
      await new Promise((resolve, reject) => requirePermission(PERMISSIONS.INVOICE_VIEW)(req, res, e => e ? reject(e) : resolve()))
      if (data.status === 'success') {
        const { readInvoice } = require('../accounting/accounting.invoice-scope')
        const statusId = /^invoice\.status[.:]([1-9]\d*)$/.exec(receiptContext.matchedAction ?? '')
        if (data.resourceType !== 'fin_invoice' || !Number.isSafeInteger(data.resourceId) || data.resourceId <= 0 ||
            (statusId && Number(statusId[1]) !== data.resourceId) ||
            (data.data?.id != null && Number(data.data.id) !== data.resourceId)) {
          throw new AppError('发票处理结果与原单不符，请核对原操作', 409, 'INVOICE_REQUEST_MISMATCH')
        }
        await readInvoice(require('../../config/db').pool, data.resourceId, companyIdOf(req), req.user?.warehouseIds, { receipt: true })
      }
      // 客户端须区分能确认原键的服务与旧版无此协议的 not_found，防止重复登记。
      data.invoiceRequestVersion = 1
    }
    if (/^(?:finance|payment|expense|hr)\./.test(receiptContext.matchedAction ?? '')
      || /^expense\.pay(?:[.:]|$)/.test(String(receiptContext.requestedAction ?? '').trim())) {
      await require('../finance/finance-operation-receipt').assertFinanceOperationReceipt(req, res, data, receiptContext)
    }
    const fund = /^finance\.(account|transfer|other)\.create(?:\.[a-f0-9]{16})?$/.exec(receiptContext.matchedAction ?? receiptContext.requestedAction)
    if (fund) {
      const { requirePermission } = require('../../middleware/auth')
      const { PERMISSIONS } = require('../../constants/permissions')
      const permission = fund[1] === 'account' ? PERMISSIONS.FINANCE_ACCOUNT_CREATE : PERMISSIONS.FINANCE_ACCOUNT_ADJUST
      await new Promise((resolve, reject) => requirePermission(permission)(req, res, e => e ? reject(e) : resolve()))
      if (data.status === 'success' && receiptContext.requestedFingerprint && data.data?.requestFingerprint !== receiptContext.requestedFingerprint) {
        throw new AppError('资金操作结果与提交内容不符，请核对原记录', 409, 'FINANCE_REQUEST_MISMATCH')
      }
      // 旧服务的 not_found 可能来自不支持开户回执的版本，不能据此重新开户。
      data.fundRequestVersion = 1
    }
    const deletedDevice = /^pdaDevice\.delete\.([1-9]\d*)$/.exec(receiptContext.matchedAction ?? '')
    if (deletedDevice) {
      const { requirePermission } = require('../../middleware/auth')
      const { PERMISSIONS } = require('../../constants/permissions')
      await new Promise((resolve, reject) => requirePermission(PERMISSIONS.PDA_DEVICE_MANAGE)(req, res, e => e ? reject(e) : resolve()))
      await require('../pda-devices/pda-devices.service').assertDeleteReceiptScope(Number(deletedDevice[1]), req.user.warehouseIds)
    }
    if ([receiptContext.requestedAction, receiptContext.matchedAction].some(action => /^purchase\.closeRemaining(?:\.[1-9]\d*)?$/.test(String(action ?? '')))) {
      await require('../purchase/purchase.close-receipt').assertPurchaseCloseReceipt(require('../../config/db').pool, data, req.user?.warehouseIds, receiptContext)
    }
    if ([receiptContext.requestedAction, receiptContext.matchedAction].some(action => /^inbound\.closeReceiving(?:\.[1-9]\d*)?$/.test(String(action ?? '')))) {
      await require('../inbound-tasks/inbound-tasks.short-receipt').assertCloseReceivingReceipt(require('../../config/db').pool, data, req.user?.warehouseIds, receiptContext)
    }
    // 本人采购、调拨、盘点创建结果均须按实际命中动作核当前原单仓库范围；宽查询不能绕过。
    if (/^purchase\.create(?:\.[a-f0-9]{16})?$/.test(String(receiptContext.matchedAction ?? ''))) {
      await require('../purchase/purchase.create-receipt').assertPurchaseCreateReceipt(require('../../config/db').pool, data, req.user?.warehouseIds ?? null, receiptContext)
    }
    if (/^(purchase|sale)Return\.create(?:[.:]|$)/.test(String(receiptContext.matchedAction ?? ''))) {
      await require('../returns/returns.create-receipt').assertReturnCreateReceipt(require('../../config/db').pool, data, req.user?.warehouseIds ?? null, receiptContext)
    }
    if (/^transfer\.create(?:\.[a-f0-9]{16})?$/.test(String(receiptContext.matchedAction ?? ''))) {
      await require('../transfer/transfer.create-receipt').assertTransferCreateReceipt(require('../../config/db').pool, data, req.user?.warehouseIds ?? null, receiptContext)
    }
    if (receiptContext.requestedAction === 'stockcheck.create' || /^stockcheck\.create(?:\.(?:[a-f0-9]{16}|v2))?$/.test(String(receiptContext.matchedAction ?? ''))) {
      await require('../stockcheck/stockcheck.create-receipt').assertStockcheckCreateReceipt(require('../../config/db').pool, data, req.user?.warehouseIds ?? null, receiptContext)
      const { requireAnyPermission } = require('../../middleware/auth')
      const { PERMISSIONS } = require('../../constants/permissions')
      await new Promise((resolve, reject) => requireAnyPermission([PERMISSIONS.STOCKCHECK_CREATE, PERMISSIONS.STOCKCHECK_VIEW])(
        req, res, error => error ? reject(error) : resolve(),
      ))
    }
    if (/^procurement\.plan\.convert(?:\.[1-9]\d*)?$/.test(String(receiptContext.matchedAction ?? ''))) {
      await require('../procurement/procurement.convert-receipt').assertConvertReceipt(require('../../config/db').pool, data, req.user?.warehouseIds ?? null, receiptContext)
    }
    if (String(receiptContext.matchedAction ?? '').startsWith('purchase.requisition.')) throw new AppError('采购申请功能已移除', 410)
    const refundActions = [receiptContext.requestedAction, receiptContext.matchedAction]
    if (refundActions.some(action => String(action ?? '').trim().startsWith('refund.'))) {
      const { assertRefundReceipt, receiptKind } = require('../refunds/refund-orders.scope')
      const kinds = new Set(refundActions.map(receiptKind).filter(Boolean))
      for (const kind of kinds) {
        const { requirePermission } = require('../../middleware/auth')
        const { PERMISSIONS } = require('../../constants/permissions')
        const permission = kind === 'create' ? PERMISSIONS.REFUND_ORDER_CREATE : PERMISSIONS.REFUND_ORDER_EXECUTE
        await new Promise((resolve, reject) => requirePermission(permission)(req, res, e => e ? reject(e) : resolve()))
      }
      await assertRefundReceipt(require('../../config/db').pool, data, req.user?.warehouseIds ?? null, receiptContext)
      // 仅支持原键核对的动作可声明版本。旧服务的 not_found 不能用作重新发起退款的依据。
      if (kinds.size) data.refundRequestVersion = 1
    }
    const assertWorkReceipt = await require('./system.split-device').ensureSplitReceiptDevice(req, res, receiptContext.matchedAction)
    // 仅完整的单据动作可声明支持拒绝回查。旧服务或歧义结果的 not_found 不可用于重新提交。
    if (data.status === 'not_found' && !receiptContext.ambiguous
        && /^stock_init\.(verify|complete)\.[1-9]\d*$/.test(receiptContext.requestedAction)) {
      data.stockInitReceiptVersion = 1
    }
    // 只进入四种打印动作。宽前缀用实际命中动作，查无时仅明确动作可声明协议。
    if (/^print\.(?:sortingBins?|printerTest|jobRetry)$/.test(receiptContext.matchedAction ?? receiptContext.requestedAction)) {
      await require('../print-jobs/print-jobs.issue').checkProtocol(req, res, receiptContext, data)
    }
    if (String(receiptContext.matchedAction ?? '').startsWith('stockcheck.')
      && require('../stockcheck/stockcheck.work-receipt').isStockcheckWorkAction(receiptContext.matchedAction)) {
      const { requirePermission } = require('../../middleware/auth')
      const { PERMISSIONS } = require('../../constants/permissions')
      await new Promise((resolve, reject) => requirePermission(PERMISSIONS.STOCKCHECK_VIEW)(req, res, e => e ? reject(e) : resolve()))
      await require('../stockcheck/stockcheck.work-receipt').assertStockcheckWorkReceipt(
        require('../../config/db').pool, data, req.user?.warehouseIds ?? null,
        { matchedAction: receiptContext.matchedAction, pdaWarehouseId: req.pda?.warehouseId ?? null },
      )
    }
    if (String(receiptContext.matchedAction ?? '').startsWith('warehouse.adjustment-')) {
      await require('../warehouse-tasks/warehouse-tasks.adjust-receipt').assertAdjustmentReceipt(require('../../config/db').pool,
        data, receiptContext.matchedAction, { scopeWarehouseIds: req.user?.warehouseIds ?? null, pdaWarehouseId: req.pda?.warehouseId ?? null })
    }
    await require('../inventory/inventory.split-receipt').assertSplitReceipt(require('../../config/db').pool, data, req.user?.warehouseIds ?? null, { ...receiptContext, isPda: Boolean(req.pda), pdaWarehouseId: req.pda?.warehouseId ?? null })
    if ([receiptContext.requestedAction, receiptContext.matchedAction].some(action => /^plastic_box\.(fill|repack)(?:\.[1-9]\d*)?$/.test(String(action ?? '')))) {
      await require('../plastic-boxes/plastic-boxes.receipt').assertPlasticBoxReceipt(require('../../config/db').pool, data, req.user?.warehouseIds ?? null, { ...receiptContext, isPda: Boolean(req.pda), pdaWarehouseId: req.pda?.warehouseId ?? null })
    }
    // 宽prefix在实际命中收货域后也补当前VIEW，不能借其它领域query绕过。
    await require('../inbound-tasks/inbound-tasks.create-receipt').ensureInboundCreateReceiptView(req, res, receiptContext)
    await require('../inbound-tasks/inbound-tasks.edit-receipt').ensureInboundEditReceiptView(req, res, receiptContext)
    await require('../inbound-tasks/inbound-tasks.create-receipt').assertInboundCreateReceipt(require('../../config/db').pool, data, req.user?.warehouseIds ?? null, receiptContext)
    await require('../inbound-tasks/inbound-tasks.edit-receipt').assertInboundEditReceipt(require('../../config/db').pool, data, req.user?.warehouseIds ?? null, receiptContext)
    await require('../sale/sale.commercial-receipts').assertReceiptScope(require('../../config/db').pool,data,req.user?.warehouseIds ?? null,receiptContext)
    // 无权访问的套单先依原单范围拒绝，不能用错绑与否区分隐藏任务。
    await checkDocumentReceipt(req, res, data, receiptContext)
    if (assertWorkReceipt) {
      await assertWorkReceipt(require('../../config/db').pool, data, req.user?.warehouseIds ?? null, {
        ...receiptContext, isPda: Boolean(req.pda), pdaWarehouseId: req.pda?.warehouseId ?? null,
      })
    }
    if (/^sale\.(reserve|release|ship):/.test(String(receiptContext.matchedAction ?? ''))) {
      await require('../sale/sale.ordinary-receipt').assertOrdinarySaleReceipt(require('../../config/db').pool, data, req.user?.warehouseIds ?? null, receiptContext)
    }
    if (data.resourceId && receiptContext.matchedAction === `sale.reserve.${data.resourceId}`) {
      await require('../sale/sale.ordinary-receipt').assertReserveEvent(require('../../config/db').pool, data)
    }
    if ([receiptContext.requestedAction, receiptContext.matchedAction].some(action => String(action ?? '').startsWith('disposal.dispose'))) {
      const scope = req.pda
        ? require('../../utils/warehouseScope').effectiveWarehouseScope(req.user?.warehouseIds, req.pda.warehouseId ?? 0)
        : req.user?.warehouseIds ?? null
      await require('../disposal/disposal.receipt').assertDisposalReceipt(require('../../config/db').pool, data, scope, receiptContext)
    }
    if (receiptContext.matchedAction?.startsWith('package.')) {
      await assertPackageWorkReceipt(require('../../config/db').pool, data, receiptContext, req, res)
    }
    if (/^package\.create\.[1-9]\d*$/.test(String(receiptContext.matchedAction ?? ''))) {
      await assertCreatePackageReceipt(require('../../config/db').pool, data, receiptContext, req, res)
    }
    await require('../print-jobs/print-jobs.reprint-intent').ensureReprintReceiptPermission(req, res, receiptContext)
    const printScope = req.pda
      ? require('../../utils/warehouseScope').effectiveWarehouseScope(req.user?.warehouseIds, req.pda.warehouseId)
      : req.user?.warehouseIds ?? null
    await require('../print-jobs/print-jobs.reprint-intent').assertReprintReceiptScope(require('../../config/db').pool, data, printScope, receiptContext)
    return successResponse(res, data, '查询成功')
  } catch (e) { next(e) }
}

// 同时接受新版的页面路径和旧版桌面、PDA、浏览器的完整地址。
function reportedPage(value) {
  if (typeof value !== 'string' || !value) return ''
  let path = value.startsWith('#/') ? value.slice(1) : value
  if (!path.startsWith('/')) {
    try {
      const url = new URL(value)
      path = url.hash.startsWith('#/') ? url.hash.slice(1) : /^https?:$/.test(url.protocol) ? url.pathname : '/'
    } catch { return '/' }
  }
  const { diagnosticPath } = require('../../utils/diagnosticPath')
  const safe = diagnosticPath({ path })
  if (safe === '/403') return safe
  if (safe.startsWith('/assistant/')) return '/assistant'
  const pda = safe.match(/^\/pda(?:\/[a-z][a-z-]*)?(?:\/(?:bin|sku))?(?=\/|$)/)
  if (pda) return pda[0]
  return safe.match(/^\/[a-z][a-z-]*(?:\/[a-z][a-z-]*){0,2}(?=\/|$)/)?.[0].slice(0, 500) || '/'
}

/**
 * 前端错误上报（P2-12 错误追踪）：GlobalErrorBoundary 捕获 render 错误时调用。
 * 用 logger.error 记录 → 配置了 LOKI_URL 时自动进 Loki（与后端错误同一检索源）。
 * 地址只保留页面位置，堆栈沿用原有截断和字符清理。
 */
const reportError = async (req, res, next) => {
  try {
    const { message, stack, componentStack, url } = req.body || {}
    const safeUrl = reportedPage(url)
    const sanitize = s => String(s || '').replace(/[^\x20-\x7E一-龥]/g, '?').slice(0, 2000)
    logger.error('[frontend-error] ' + String(message || '未知前端错误').slice(0, 500),
      { url: safeUrl, stack: sanitize(stack), componentStack: sanitize(componentStack) },
      { module: 'frontend' },
    )
    return successResponse(res, null, '已记录')
  } catch (e) { next(e) }
}

module.exports = { requestStatus, reportError, clientCapabilities, runtimeStats }
