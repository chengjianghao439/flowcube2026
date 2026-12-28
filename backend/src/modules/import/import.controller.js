const { successResponse } = require('../../utils/response')
const AppError = require('../../utils/AppError')
const importService = require('./import.service')
const stockInitService = require('./import.stock-init')
const { getOperatorFromRequest } = require('../../utils/operator')
const { extractRequestKey } = require('../../utils/requestKey')

const effectiveScopeOf = (req) => {
  const userScope = req.user?.warehouseIds ?? null
  const pdaWh = req.pda?.warehouseId ?? null
  if (pdaWh == null) return userScope
  const id = Number(pdaWh)
  if (!Number.isFinite(id) || id <= 0) return []
  if (Array.isArray(userScope)) return userScope.map(Number).includes(id) ? [id] : []
  return [id]
}

function sendWorkbook(res, { filename, buffer }) {
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`)
  res.send(buffer)
}

async function downloadProductTemplate(req, res, next) {
  try {
    const workbook = await importService.buildProductTemplate()
    sendWorkbook(res, workbook)
  } catch (error) {
    next(error)
  }
}

async function importProducts(req, res, next) {
  try {
    if (!req.file) throw new AppError('请上传文件', 400)
    const result = await importService.importProducts({ fileBuffer: req.file.buffer })
    return successResponse(res, result.data, result.message)
  } catch (error) {
    next(error)
  }
}

async function downloadStockTemplate(req, res, next) {
  try {
    const workbook = await importService.buildStockTemplate(req.user?.warehouseIds ?? null)
    sendWorkbook(res, workbook)
  } catch (error) {
    next(error)
  }
}

async function importStock(req, res, next) {
  try {
    if (!req.file) throw new AppError('请上传文件', 400)
    const result = await importService.importStock({
      fileBuffer: req.file.buffer,
      originalName: req.file.originalname,
      operator: getOperatorFromRequest(req),
      scopeWarehouseIds: req.user?.warehouseIds ?? null,
      requestKey: req.get('X-Request-Key'),
    })
    return successResponse(res, result.data, result.message)
  } catch (error) {
    next(error)
  }
}

async function stockImportStatus(req, res, next) {
  try {
    const data = await importService.getStockImportStatus({
      operator: getOperatorFromRequest(req),
      scopeWarehouseIds: req.user?.warehouseIds ?? null,
      requestKey: req.get('X-Request-Key'),
    })
    return successResponse(res, data)
  } catch (error) {
    next(error)
  }
}

async function downloadCustomerTemplate(req, res, next) {
  try {
    const workbook = await importService.buildCustomerTemplate()
    sendWorkbook(res, workbook)
  } catch (error) {
    next(error)
  }
}

async function importCustomers(req, res, next) {
  try {
    if (!req.file) throw new AppError('请上传文件', 400)
    const result = await importService.importCustomers({ fileBuffer: req.file.buffer })
    return successResponse(res, result.data, result.message)
  } catch (error) {
    next(error)
  }
}

async function downloadPriceListTemplate(req, res, next) {
  try {
    const workbook = await importService.buildPriceListTemplate()
    sendWorkbook(res, workbook)
  } catch (error) {
    next(error)
  }
}

async function importPriceListItems(req, res, next) {
  try {
    if (!req.file) throw new AppError('请上传文件', 400)
    const operator = getOperatorFromRequest(req)
    const result = await importService.importPriceListItems({
      fileBuffer: req.file.buffer, operator, requestKey: extractRequestKey(req),
    })
    req.documentChangeHandled = operator.changeAuditHandled === true
    return successResponse(res, result.data, result.message)
  } catch (error) {
    next(error)
  }
}

async function downloadSupplierTemplate(req, res, next) {
  try {
    const workbook = await importService.buildSupplierTemplate()
    sendWorkbook(res, workbook)
  } catch (error) {
    next(error)
  }
}

async function importSuppliers(req, res, next) {
  try {
    if (!req.file) throw new AppError('请上传文件', 400)
    const result = await importService.importSuppliers({ fileBuffer: req.file.buffer })
    return successResponse(res, result.data, result.message)
  } catch (error) {
    next(error)
  }
}

async function listErpInitBatches(req, res, next) {
  try {
    const status = req.query.status != null && req.query.status !== '' ? +req.query.status : null
    return successResponse(res, await stockInitService.listErpInitBatches(req.user?.warehouseIds ?? null, { status }), '查询成功')
  } catch (error) { next(error) }
}
async function listPendingInitBatches(req, res, next) {
  try { return successResponse(res, await stockInitService.listPendingInitBatches(effectiveScopeOf(req)), '查询成功') }
  catch (error) { next(error) }
}
async function getInitBatch(req, res, next) {
  try { return successResponse(res, await stockInitService.getInitBatchById(+req.params.id, effectiveScopeOf(req)), '查询成功') }
  catch (error) { next(error) }
}
async function cancelInitBatch(req, res, next) {
  try { await stockInitService.cancelInitBatch(+req.params.id, req.user?.warehouseIds ?? null); return successResponse(res, null, '已取消') }
  catch (error) { next(error) }
}
async function requestInitBatchApproval(req, res, next) {
  try {
    const data = await stockInitService.requestInitBatchApproval(+req.params.id, getOperatorFromRequest(req), {
      scopeWarehouseIds: req.user?.warehouseIds ?? null,
      pdaWarehouseId: req.pda?.warehouseId ?? null,
    })
    return successResponse(res, data, '已提交 ERP 确认，审批通过后再由 PDA 执行落账')
  } catch (error) { next(error) }
}
async function approveInitBatch(req, res, next) {
  try {
    const data = await stockInitService.approveInitBatch(+req.params.id, getOperatorFromRequest(req), {
      scopeWarehouseIds: req.user?.warehouseIds ?? null,
    })
    return successResponse(res, data, 'ERP 已确认通过，可由本仓 PDA 执行落账')
  } catch (error) { next(error) }
}
async function rejectInitBatch(req, res, next) {
  try {
    const data = await stockInitService.rejectInitBatch(+req.params.id, { reason: req.body?.reason }, getOperatorFromRequest(req), {
      scopeWarehouseIds: req.user?.warehouseIds ?? null,
    })
    return successResponse(res, data, '已驳回重核')
  } catch (error) { next(error) }
}
async function revokeInitBatchApproval(req, res, next) {
  try {
    const data = await stockInitService.revokeInitBatchApproval(+req.params.id, { reason: req.body?.reason }, getOperatorFromRequest(req), {
      scopeWarehouseIds: req.user?.warehouseIds ?? null,
    })
    return successResponse(res, data, '已撤回批准并退回 PDA 重核')
  } catch (error) { next(error) }
}
async function verifyInitItem(req, res, next) {
  try {
    const data = await stockInitService.verifyInitItem(+req.params.id, +req.params.itemId, req.body || {}, getOperatorFromRequest(req), {
      requestKey: extractRequestKey(req),
      scopeWarehouseIds: req.user?.warehouseIds ?? null,
      pdaWarehouseId: req.pda?.warehouseId ?? null,
      deviceId: req.pda?.deviceId ?? null,
    })
    return successResponse(res, data, '核实记录已保存')
  } catch (error) { next(error) }
}
async function confirmInitScanBarcode(req, res, next) {
  try {
    const data = await stockInitService.confirmInitScanBarcode(+req.params.id, +req.params.scanId, { barcode: req.body?.barcode }, {
      scopeWarehouseIds: req.user?.warehouseIds ?? null,
      pdaWarehouseId: req.pda?.warehouseId ?? null,
    })
    return successResponse(res, data, '新建条码已复扫确认')
  } catch (error) { next(error) }
}
async function completeInitBatch(req, res, next) {
  try {
    const data = await stockInitService.completeInitBatch(+req.params.id, getOperatorFromRequest(req), {
      requestKey: extractRequestKey(req),
      scopeWarehouseIds: req.user?.warehouseIds ?? null,
      pdaWarehouseId: req.pda?.warehouseId ?? null,
      deviceId: req.pda?.deviceId ?? null,
    })
    return successResponse(res, data, '期初核实已完成并生效')
  } catch (error) { next(error) }
}

module.exports = {
  downloadProductTemplate,
  importProducts,
  downloadStockTemplate,
  importStock,
  stockImportStatus,
  listErpInitBatches,
  listPendingInitBatches,
  getInitBatch,
  cancelInitBatch,
  requestInitBatchApproval,
  approveInitBatch,
  rejectInitBatch,
  revokeInitBatchApproval,
  verifyInitItem,
  confirmInitScanBarcode,
  completeInitBatch,
  downloadCustomerTemplate,
  importCustomers,
  downloadSupplierTemplate,
  importSuppliers,
  downloadPriceListTemplate,
  importPriceListItems,
}
