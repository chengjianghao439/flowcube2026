const { pdaSessionOptional } = require('../../middleware/pdaSession')
const { isSplitAction } = require('../inventory/inventory.split-receipt')
const { isPlasticBoxAction } = require('../plastic-boxes/plastic-boxes.receipt')
const { isStockcheckWorkAction } = require('../stockcheck/stockcheck.work-receipt')
const workReceipts = [
  require('../warehouse-tasks/warehouse-work-receipt'),
  require('../warehouse-tasks/warehouse-shortage-receipt'),
  require('../transfer/transfer.work-receipt'),
  require('../inventory/inventory.case-receipt'),
  require('../print-jobs/print-jobs.raw-receipt'),
  require('../print-jobs/print-jobs.issue'),
  require('../printer-bindings/config-receipt'),
]
const workGuard = action => workReceipts.find(domain => domain.isWorkAction(action))?.assertWorkReceipt
const optional = pdaSessionOptional()
const needsDevice = action => isSplitAction(action) || isPlasticBoxAction(action)
  || /^print\.barcodeReprint(?:[.:]|$)/.test(String(action ?? ''))
  || isStockcheckWorkAction(action) || String(action ?? '').startsWith('warehouse.adjustment-') || Boolean(workGuard(action))
// 明确的现场动作先核设备，宽前缀由 controller 按实际命中动作补核。
function splitReceiptDevice(req, res, next) {
  if (!needsDevice(req.query.action)) return next()
  optional(req, res, error => { if (!error) req.splitDeviceChecked = true; next(error) })
}
async function ensureSplitReceiptDevice(req, res, action) {
  // 报废只在请求键命中本人处置记录后核设备，避免按输入前缀改变未命中和其他业务的查询流程。
  if (!needsDevice(action) && !/^disposal\.dispose(?:\.[1-9]\d*)?$/.test(String(action ?? ''))) return
  if (!req.splitDeviceChecked) {
    await new Promise((resolve, reject) => optional(req, res, error => error ? reject(error) : resolve()))
    req.splitDeviceChecked = true
  }
  // 完整动作和宽前缀回查均按实际匹配的释放动作复核当前管理权限。
  if (/^warehouse\.releaseSortingBin(?:[.:]|$)/.test(String(action))) {
    const { requirePermission } = require('../../middleware/auth')
    const { PERMISSIONS } = require('../../constants/permissions')
    const check = requirePermission(PERMISSIONS.SORTING_BIN_MANAGE)
    await new Promise((resolve, reject) => check(req, res, err => err ? reject(err) : resolve()))
  }
  // 前置设备校验已完成也要返回命中的资源校验器，不能让完整动作跳过复核。
  return workGuard(action)
}
module.exports = { splitReceiptDevice, ensureSplitReceiptDevice }
