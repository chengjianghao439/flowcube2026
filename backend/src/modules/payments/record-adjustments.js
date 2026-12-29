'use strict'

const AppError = require('../../utils/AppError')
const { storedCashCents } = require('../../utils/cashMoney')

function adjustmentReview() {
  return new AppError('原账款与生效调整单不符，请核对调整记录后再办理', 409, 'PAYMENT_ADJUSTMENT_REVIEW_REQUIRED')
}

// 仅在原账款锁内调用。调账也先锁同一条账款，当前读能看到等待期间已提交的调整。
// 冲销单不再减少应收付，金额或归属不清时不得用重新汇总覆盖原账款。
async function activeAdjustmentCents(conn, record, type) {
  const [rows] = await conn.query(
    `SELECT party_type, party_id, amount, status
       FROM payment_adjustments WHERE payment_record_id=? ORDER BY id FOR SHARE`,
    [record.id],
  )
  let total = 0n
  for (const row of rows) {
    if (Number(row.status) === 2) continue
    const cents = storedCashCents(row.amount, '原调整金额')
    if (Number(row.status) !== 1 || Number(row.party_type) !== type || cents <= 0n
        || (row.party_id != null && record.party_id != null && String(row.party_id) !== String(record.party_id))) {
      throw adjustmentReview()
    }
    total += cents
  }
  return total
}

function netAfterAdjustments(sourceCents, adjustmentCents) {
  if (sourceCents < adjustmentCents) throw adjustmentReview()
  return sourceCents - adjustmentCents
}

module.exports = { activeAdjustmentCents, netAfterAdjustments, adjustmentReview }
