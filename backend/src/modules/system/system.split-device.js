const { pdaSessionOptional } = require('../../middleware/pdaSession')
const { isSplitAction } = require('../inventory/inventory.split-receipt')
const { isPlasticBoxAction } = require('../plastic-boxes/plastic-boxes.receipt')
const { isStockcheckWorkAction } = require('../stockcheck/stockcheck.work-receipt')
const optional = pdaSessionOptional()
const needsDevice = action => isSplitAction(action) || isPlasticBoxAction(action)
  || /^print\.barcodeReprint(?:[.:]|$)/.test(String(action ?? ''))
  || isStockcheckWorkAction(action) || String(action ?? '').startsWith('warehouse.adjustment-')
// 明确的现场动作先核设备，宽前缀由 controller 按实际命中动作补核。
function splitReceiptDevice(req, res, next) {
  if (!needsDevice(req.query.action)) return next()
  optional(req, res, error => { if (!error) req.splitDeviceChecked = true; next(error) })
}
async function ensureSplitReceiptDevice(req, res, action) {
  if (!needsDevice(action) || req.splitDeviceChecked) return
  await new Promise((resolve, reject) => optional(req, res, error => error ? reject(error) : resolve()))
  req.splitDeviceChecked = true
}
module.exports = { splitReceiptDevice, ensureSplitReceiptDevice }
