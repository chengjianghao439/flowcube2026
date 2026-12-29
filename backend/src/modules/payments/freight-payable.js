'use strict'

const AppError = require('../../utils/AppError')
const { storedCashCents, cashText } = require('../../utils/cashMoney')
const { activeAdjustmentCents, netAfterAdjustments, adjustmentReview } = require('./record-adjustments')
const statements = require('./reconciliation-statements.service')

// 入库运费、承运商运费分别由收货单或月结汇总单持有账款编号。历史外键不能单独证明归属。
// 调用方已锁定来源单。找不到原记录时沿用各自建账逻辑，不复用其他业务的应付。
async function refreshFreightPayable(conn, { recordId, orderNo, settlementType, grossCents, previousGross, businessDate = null }) {
  const { record, stmtRows } = await statements.lockStatementRecord(conn, recordId)
  if (!record) return false
  if (Number(record.type) !== 1 || record.order_id != null || record.order_no !== orderNo
      || Number(record.settlement_type) !== settlementType || record.debit_account_code !== '6601') {
    throw new AppError('运费应付与原单不匹配，请核对关联账款', 409, 'FREIGHT_PAYABLE_SOURCE_MISMATCH')
  }
  const total = storedCashCents(record.total_amount, '原运费应付')
  const paid = storedCashCents(record.paid_amount, '运费应付已付额')
  const balance = storedCashCents(record.balance, '原运费应付余额')
  if (paid < 0n || balance !== (total > paid ? total - paid : 0n)) {
    throw new AppError('原运费总额、付款与余额不符，请核对原单', 409, 'FREIGHT_SETTLEMENT_REVIEW_REQUIRED')
  }
  const adjustments = await activeAdjustmentCents(conn, record, 1)
  if (previousGross != null && adjustments > 0n && storedCashCents(previousGross, '原汇总运费') !== total + adjustments) {
    throw adjustmentReview()
  }
  const next = netAfterAdjustments(grossCents, adjustments)
  if (next < paid) throw new AppError('新汇总金额低于已付运费，请先核对账款', 409, 'FREIGHT_TOTAL_BELOW_PAID')
  if (next !== total) {
    await conn.query(
      `UPDATE payment_records SET total_amount=?, balance=?, confirm_status=0, status=?,
          business_date=COALESCE(business_date, ?) WHERE id=?`,
      [cashText(next), cashText(next - paid), paid === next ? 3 : paid > 0n ? 2 : 1, businessDate, record.id],
    )
  }
  for (const { statement_id: id } of stmtRows) await statements.refreshSettlement(conn, id, { cashOnly: true })
  return true
}

module.exports = { refreshFreightPayable }
