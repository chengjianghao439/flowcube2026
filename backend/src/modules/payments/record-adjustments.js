'use strict'

const AppError = require('../../utils/AppError')
const { storedCashCents } = require('../../utils/cashMoney')
const { checkedPartyId } = require('./party-identity')

function adjustmentReview() {
  return new AppError('原单、账款与生效调整单不符，请核对单位及调整记录后再办理', 409, 'PAYMENT_ADJUSTMENT_REVIEW_REQUIRED')
}

// 仅在原账款锁内调用。调账也先锁同一条账款，当前读能看到等待期间已提交的调整。
// 冲销单不再减少应收付，金额或归属不清时不得用重新汇总覆盖原账款。
async function activeAdjustmentSummary(conn, record, type, sourcePartyId = null) {
  const partyId = checkedPartyId(record.party_id, sourcePartyId, adjustmentReview)
  const [rows] = await conn.query(
    `SELECT party_type, party_id, amount, status
       FROM payment_adjustments WHERE payment_record_id=? ORDER BY id FOR SHARE`,
    [record.id],
  )
  return summarizeAdjustments(rows, type, partyId)
}

// 写入在原账款锁内取数，只读审计在一致快照中批量取数。两者共用归属与分值判断。
function summarizeAdjustments(rows, type, partyId) {
  let total = 0n
  for (const row of rows) {
    if (Number(row.status) === 2) continue
    const cents = storedCashCents(row.amount, '原调整金额')
    if (Number(row.status) !== 1 || Number(row.party_type) !== type || cents <= 0n) throw adjustmentReview()
    // 即使历史原账缺少编号，已知的几笔折让也不能相互矛盾。不回填或猜测未归属单位。
    partyId = checkedPartyId(row.party_id, partyId, adjustmentReview)
    total += cents
  }
  return { cents: total, partyId }
}

async function activeAdjustmentCents(conn, record, type, sourcePartyId = null) {
  const { cents } = await activeAdjustmentSummary(conn, record, type, sourcePartyId)
  return cents
}

function netAfterAdjustments(sourceCents, adjustmentCents) {
  if (sourceCents < adjustmentCents) throw adjustmentReview()
  return sourceCents - adjustmentCents
}

module.exports = { summarizeAdjustments, activeAdjustmentSummary, activeAdjustmentCents, netAfterAdjustments, adjustmentReview }
