'use strict'

const { moneyUnits, moneyText } = require('../../utils/decimalMoney')
const AppError = require('../../utils/AppError')

// 单价、数量分别用 10^-4 表示，乘积保留八位。详情展示行原值，只有整单落库时舍入。
const productUnits = (quantity, unitValue) => moneyUnits(quantity) * moneyUnits(unitValue)
const lineValue = (quantity, unitValue) => Number(String(productUnits(quantity, unitValue)) + 'e-8')

function totalValue(lines) {
  const exact = lines.reduce((sum, line) => sum + productUnits(line.quantity, line.product.unit_value), 0n)
  const magnitude = ((exact < 0n ? -exact : exact) + 5000n) / 10000n
  if (magnitude >= 100000000000000n) {
    throw new AppError('整单参考价值超出可保存范围，请拆单', 400, 'DISPOSAL_VALUE_RANGE')
  }
  return moneyText(exact < 0n ? -magnitude : magnitude)
}

module.exports = { lineValue, totalValue }
