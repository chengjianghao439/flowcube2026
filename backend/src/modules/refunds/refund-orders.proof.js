'use strict'

const { createHash } = require('node:crypto')
const { storedCashCents } = require('../../utils/cashMoney')

// 公开的单据版本只用于核对确认时看到的内容。仓库权限、状态、账款、资金和回执仍由执行事务独立复核。
function confirmationVersion(row, amountCents, effectiveDate, accountName) {
  const fields = [
    'refund.execute.v1', String(row.id), row.refund_no, String(row.sale_order_id), row.sale_order_no,
    row.customer_name, String(row.payment_record_id), String(row.account_id), accountName,
    String(amountCents), effectiveDate,
  ]
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex')
}

function positiveCents(amount) {
  try {
    const cents = storedCashCents(amount)
    return cents > 0n ? cents : null
  } catch (error) {
    // 原始历史值仍可查看，但不能生成确认版本。
    if (error.code === 'CASH_LEGACY_PRECISION_REVIEW_REQUIRED') return null
    throw error
  }
}

function refundCheck(row, funds, matching, effectiveDate, paidDate) {
  const cents = positiveCents(row.amount)
  const completed = Number(row.status) === 3
  const verified = completed && cents != null && funds.length === 1 && matching.length === 1
    && positiveCents(matching[0].amount) === cents && (!row.refund_date || effectiveDate === paidDate)
  if (verified) return { fundState: 'issued' }
  if (funds.length || completed) return { fundState: 'fund_conflict' }
  if (!cents) return { fundState: 'invalid_amount' }
  if (!row.payment_record_id) return { fundState: 'source_missing' }
  if (!row.account_id || !row.account_name || Number(row.account_active) !== 1) return { fundState: 'account_unavailable' }
  if (Number(row.status) !== 2) return { fundState: 'idle' }
  return { fundState: 'ready', confirmationVersion: confirmationVersion(row, cents, effectiveDate, row.account_name) }
}

module.exports = { confirmationVersion, refundCheck }
