const svc = require('./scan-logs.service')
const { successResponse } = require('../../utils/response')
const { extractRequestKey } = require('../../utils/requestKey')
const { getOperatorFromRequest } = require('../../utils/operator')

const create = async (req, res, next) => {
  try {
    const operator = getOperatorFromRequest(req)
    const data = await svc.createScanLog({
      ...req.body,
      operatorId:   operator.operatorId,
      operatorName: operator.operatorName,
      requestKey: extractRequestKey(req),
      scopeWarehouseIds: req.user?.warehouseIds ?? null,
      // 设备仓：票据校验只证明「这台机器身份有效」，**不等于**目标仓匹配——
      // 服务层据此比对「PDA 设备仓 == 任务所属仓」（首次与重放都要过）。
      pdaWarehouseId: req.pda?.warehouseId ?? null,
    })
    return successResponse(res, data, '扫描记录已保存', 201)
  } catch (e) { next(e) }
}

const createCheckScan = async (req, res, next) => {
  try {
    const operator = getOperatorFromRequest(req)
    const data = await svc.createCheckScanLog({
      taskId: req.body.taskId,
      barcode: req.body.barcode.trim(),
      operatorId:   operator.operatorId,
      operatorName: operator.operatorName,
      requestKey: extractRequestKey(req),
      scopeWarehouseIds: req.user?.warehouseIds ?? null,
      // 设备仓：票据有效 ≠ 目标仓匹配，服务层据此比对（首次与重放都要过）
      pdaWarehouseId: req.pda?.warehouseId ?? null,
    })
    return successResponse(res, data, data.allChecked ? '复核完成，已进入待打包' : '复核扫码已记录', 201)
  } catch (e) { next(e) }
}

const createCancelReturnScan = async (req, res, next) => {
  try {
    const operator = getOperatorFromRequest(req)
    const data = await svc.createCancelReturnScanLog({
      taskId: req.body.taskId,
      containerId: req.body.containerId,
      barcode: req.body.barcode.trim(),
      locationId: req.body.locationId,
      operatorId:   operator.operatorId,
      operatorName: operator.operatorName,
      requestKey: extractRequestKey(req),
      scopeWarehouseIds: req.user?.warehouseIds ?? null,
      pdaWarehouseId: req.pda?.warehouseId ?? null,
    })
    return successResponse(res, data, data.finalized ? '归还完成，任务已取消' : '归还已记录', 201)
  } catch (e) { next(e) }
}

const createCancelReturnBoxScan = async (req, res, next) => {
  try {
    const operator = getOperatorFromRequest(req)
    const data = await svc.createCancelReturnBoxScanLog({
      taskId: req.body.taskId,
      packageId: req.body.packageId,
      barcode: req.body.barcode.trim(),
      operatorId:   operator.operatorId,
      operatorName: operator.operatorName,
      requestKey: extractRequestKey(req),
      scopeWarehouseIds: req.user?.warehouseIds ?? null,
      pdaWarehouseId: req.pda?.warehouseId ?? null,
    })
    return successResponse(res, data, data.finalized ? '拆箱确认完成，任务已取消' : '拆箱确认已记录', 201)
  } catch (e) { next(e) }
}

const effectiveScopeOf = (req) => {
  const userScope = req.user?.warehouseIds ?? null
  const pdaWh = req.pda?.warehouseId ?? null
  if (pdaWh == null) return userScope
  const id = Number(pdaWh)
  if (!Number.isFinite(id) || id <= 0) return []
  if (Array.isArray(userScope)) return userScope.map(Number).includes(id) ? [id] : []
  return [id]
}

const listByTask = async (req, res, next) => {
  try {
    const data = await svc.findByTask(+req.params.taskId, effectiveScopeOf(req))
    return successResponse(res, data)
  } catch (e) { next(e) }
}

const logError = async (req, res, next) => {
  try {
    const operator = getOperatorFromRequest(req)
    await svc.logScanError({
      ...req.body,
      operatorId:   operator.operatorId,
      operatorName: operator.operatorName,
      scopeWarehouseIds: req.user?.warehouseIds ?? null,
      pdaWarehouseId: req.pda?.warehouseId ?? null,
    }, { strict: true })
    return successResponse(res, null, '错误日志已记录', 201)
  } catch (e) { next(e) }
}

const logUndo = async (req, res, next) => {
  try {
    const operator = getOperatorFromRequest(req)
    await svc.logUndo({
      ...req.body,
      operatorId:   operator.operatorId,
      operatorName: operator.operatorName,
      scopeWarehouseIds: req.user?.warehouseIds ?? null,
      pdaWarehouseId: req.pda?.warehouseId ?? null,
    }, { strict: true })
    return successResponse(res, null, '撤销日志已记录', 201)
  } catch (e) { next(e) }
}

const getStats = async (req, res, next) => {
  try {
    const { startDate, endDate } = req.query
    const data = await svc.getStats({ startDate, endDate, scopeWarehouseIds: req.user?.warehouseIds ?? null })
    return successResponse(res, data)
  } catch (e) { next(e) }
}

const getAnomalyReport = async (req, res, next) => {
  try {
    const { startDate, endDate } = req.query
    const data = await svc.getAnomalyReport({ startDate, endDate, scopeWarehouseIds: req.user?.warehouseIds ?? null })
    return successResponse(res, data)
  } catch (e) { next(e) }
}

module.exports = { create, createCheckScan, createCancelReturnScan, createCancelReturnBoxScan, listByTask, logError, logUndo, getStats, getAnomalyReport }
