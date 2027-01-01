'use strict'

const AppError = require('../../utils/AppError')
const cash = require('../../utils/cashMoney')
const { financialTarget } = require('./sale.commercial-financial')
const { hasValidNetBalance } = require('../payments/payment-balances')
const { adjustmentReview } = require('../payments/record-adjustments')

function invalid(reason) {
  throw new AppError(`套单执行记录不完整：${reason}`, 409, 'SALE_COMMERCIAL_SOURCE_INVALID')
}

// 已确认的批次只能追加。走 271 的订单和确认时间索引，不读未发任务，不回锁销售单或组件预算。
// 退货在实物维度锁之后、对账单和应收之前取当前读，避免早期快照漏掉等待期间完成的发货。
async function lockConfirmedDispatch(conn, orderId, currentTaskId = null) {
  const [dispatch] = await conn.query(
    `SELECT id,task_id,confirmed_gross,basis_origin,order_gross_basis,discount_basis
       FROM sale_dispatch_groups FORCE INDEX (idx_sale_dispatch_order_confirmed)
      WHERE order_id=? AND confirmed_at IS NOT NULL ORDER BY confirmed_at,id FOR SHARE`,
    [orderId],
  )
  const basis = dispatch.length
    ? { orderGross: dispatch[0].order_gross_basis, discount: dispatch[0].discount_basis }
    : { orderGross: 0, discount: 0 }
  const orderGross = cash.storedCashCents(basis.orderGross, '原套单总额')
  const discount = cash.storedCashCents(basis.discount, '原套单折扣')
  let gross = 0n
  let batch = 0n
  for (const row of dispatch) {
    if (!['real_confirmation', 'legacy_verified'].includes(row.basis_origin)) invalid('原出库批次的折扣依据尚未核对')
    if (row.confirmed_gross == null) invalid('原出库批次缺少成交金额')
    if (cash.storedCashCents(row.order_gross_basis, '套单原总额') !== orderGross ||
        cash.storedCashCents(row.discount_basis, '套单原折扣') !== discount) invalid('套单出库依据不一致')
    const contribution = cash.storedCashCents(row.confirmed_gross, '套单已确认毛额')
    if (contribution < 0n) invalid('已确认批次的毛额不能为负')
    gross += contribution
    if (currentTaskId != null && Number(row.task_id) === Number(currentTaskId)) batch += contribution
  }
  // 本批已写入出库明细，先剔除所有同任务的贡献再按原预算计算。退货和关余量没有新批次。
  const earned = financialTarget(basis, cash.cashText(gross))
  const previous = batch === 0n ? earned : financialTarget(basis, cash.cashText(gross - batch))
  return { basis, gross, earned, previous }
}

// 只有首次实发或此前净应收为零时允许没有原账款。不能让补发或关闭余量掩盖前次差额。
function assertReceivableRow(money, record, adjusted = 0n) {
  const prior = cash.storedCashCents(money.previousReceivable, '套单原实发净额')
  if (!record) {
    if (prior !== 0n || adjusted !== 0n) invalid('缺少原已发应收，请核对原出库和退货记录')
    return
  }
  const total = cash.storedCashCents(record.total_amount, '原套单应收总额')
  const paid = cash.storedCashCents(record.paid_amount, '原套单应收已收金额')
  const balance = cash.storedCashCents(record.balance, '原套单应收余额')
  if (total + adjusted !== prior || !hasValidNetBalance(total, paid, balance)) {
    if (adjusted > 0n) throw adjustmentReview()
    invalid('原应收或余额与已发、已退金额不符，请核对原账和实收分录')
  }
}

module.exports = { invalid, assertReceivableRow, lockConfirmedDispatch }
