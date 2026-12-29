'use strict'

const AppError = require('../../utils/AppError')
const { storedCashCents } = require('../../utils/cashMoney')

// 三项使用相同精度的 BigInt。退货可产生溢付，未结余额仍须为零，不能把溢付重复核销。
function hasValidNetBalance(total, paid, balance) {
  return total >= 0n && paid >= 0n && balance === (total > paid ? total - paid : 0n)
}

function assertNetBalance(total, paid, balance) {
  if (!hasValidNetBalance(total, paid, balance)) {
    throw new AppError('账款本金、已收付金额与余额不一致，请先核对原账和分录', 409, 'PAYMENT_BALANCE_REVIEW_REQUIRED')
  }
}

function assertRecordBalance(record) {
  assertNetBalance(
    storedCashCents(record.total_amount, '原账款本金'),
    storedCashCents(record.paid_amount, '原账款已收付金额'),
    storedCashCents(record.balance, '原账款余额'),
  )
}

module.exports = { hasValidNetBalance, assertRecordBalance, assertNetBalance }
