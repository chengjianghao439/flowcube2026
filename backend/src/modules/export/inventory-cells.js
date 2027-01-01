'use strict'

const AppError = require('../../utils/AppError')

const SOURCE_NAMES = {
  avg_cost: '当前移动均价',
  cost_price: '当前进价估值',
  zero_fallback: '当前按0估值',
}

// 数量两位、成本四位、估值六位。Excel 常规数值仅可靠保留 15 位有效数字。
// 用数据库 DECIMAL 文本检查精度，转换前不经浮点乘法或四舍五入。
function decimalCell(raw) {
  const text = String(raw)
  if (!/^-?\d+(?:\.\d{1,6})?$/.test(text)) {
    throw new AppError('库存数值异常，请核对后再导出', 500, 'INVALID_STOCK_DECIMAL')
  }
  const [whole, fraction = ''] = text.split('.')
  const digits = (whole + fraction.replace(/0+$/, '')).replace(/^-?0*/, '')
  const value = Number(text)
  return digits.length <= 15 && value.toFixed(fraction.length) === text ? value : text
}

function stockCells(row) {
  const value = decimalCell(row.value)
  return {
    ...row,
    quantity: decimalCell(row.quantity),
    cost_price: decimalCell(row.cost_price),
    value,
    cost_source_text: SOURCE_NAMES[row.unit_cost_source],
    valuation_note: typeof value === 'string' ? '库存价值以文本保留，请单独核对' : '',
  }
}

function movementCells(row) {
  return {
    ...row,
    quantity: decimalCell(row.quantity),
    before_qty: decimalCell(row.before_qty),
    after_qty: decimalCell(row.after_qty),
    unit_price: row.unit_price == null ? null : decimalCell(row.unit_price),
  }
}

module.exports = { stockCells, movementCells }
