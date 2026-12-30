'use strict'

const AppError = require('../../utils/AppError')

function invalidTotals() {
  return new AppError('商品汇总与库存明细不符，请刷新后核对', 409, 'INVENTORY_LOOKUP_MISMATCH')
}

// MySQL 先按 DECIMAL 汇总。仅在 API 边界转成两位数量，不能把异常值当作无库存。
function quantity(raw) {
  const value = Number(raw)
  const scale = Math.round(value * 100)
  if (raw == null || !Number.isSafeInteger(scale) || value < 0 || scale / 100 !== value) throw invalidTotals()
  return value
}

module.exports = { quantity, invalidTotals }
