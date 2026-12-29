'use strict'

const { moneyUnits, moneyNumber } = require('./decimalMoney')
const { halfUp } = require('../modules/accounting/voucher-sale-money')
const AppError = require('./AppError')

// 对外仍返回数字。无法无损传输时中止，避免相邻两档授信被当成同一金额。
function creditNumber(units) {
  const value = moneyNumber(units)
  if (!Number.isFinite(value) || moneyUnits(value) !== units) {
    throw new AppError('授信金额超出可准确传输的四位小数范围', 400, 'CREDIT_AMOUNT_OUT_OF_RANGE')
  }
  return value
}

function creditSnapshotAmount(value) {
  const units = moneyUnits(value)
  if (units < 0n || units > 9999999999999999n) {
    throw new AppError('授信金额超出放行申请可记录的范围', 400, 'CREDIT_AMOUNT_OUT_OF_RANGE')
  }
  return creditNumber(units)
}

// 授信敞口与额度的最小单位为万分之一元。实际收付和订单金额仍分别遵循原分值规则。
function creditBalance(used, thisOrder, limit) {
  const delta = moneyUnits(used) + moneyUnits(thisOrder) - moneyUnits(limit)
  return {
    willExceed: delta > 0n,
    overAmount: delta > 0n ? creditNumber(delta) : 0,
    available: delta < 0n ? creditNumber(-delta) : 0,
  }
}

// 用信占比只用于显示与排序，不能拿显示舍入值判断占用是否达到九成。
function creditRisk(used, limit) {
  const usedUnits = moneyUnits(used)
  const limitUnits = moneyUnits(limit)
  const excess = usedUnits - limitUnits
  const rate = limitUnits > 0n ? halfUp(usedUnits * 10000n, limitUnits) : null
  return {
    over: excess > 0n,
    overAmount: excess > 0n ? creditNumber(excess) : 0,
    high: excess <= 0n && limitUnits > 0n && usedUnits * 10n >= limitUnits * 9n,
    usageRate: rate == null ? null : moneyNumber(rate),
    usageRatePct: rate == null ? null : Number(halfUp(rate, 100n)),
  }
}

function normalizeCreditLimit(value) {
  if (value == null || value === '') return null
  const units = moneyUnits(value)
  if (units < 0n || units > 99999999999999n) {
    throw new AppError('授信额度应在 0 至 9,999,999,999.9999 元之间', 400, 'CREDIT_LIMIT_OUT_OF_RANGE')
  }
  return moneyNumber(units)
}

// 已批准金额是上限。历史两位快照按原值比较，不反推或扩大其授权范围。
function approvalAmountMismatch(approved, current) {
  if (current.creditLimit == null || approved.credit_limit == null
    || moneyUnits(approved.credit_limit) !== moneyUnits(current.creditLimit)) return 'CREDIT_LIMIT_CHANGED'
  if (current.thisAmount == null || approved.this_amount == null
    || moneyUnits(approved.this_amount) !== moneyUnits(current.thisAmount)) return 'AMOUNT_CHANGED'
  if (current.overAmount == null || approved.over_amount == null
    || moneyUnits(current.overAmount) > moneyUnits(approved.over_amount)) return 'EXPOSURE_EXCEEDED'
  return null
}

module.exports = { creditNumber, creditSnapshotAmount, creditBalance, creditRisk, normalizeCreditLimit, approvalAmountMismatch }
