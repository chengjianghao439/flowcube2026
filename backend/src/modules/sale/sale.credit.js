const { creditBalance } = require('../../utils/creditAmounts')
'use strict'

const AppError = require('../../utils/AppError')
const { getSaleCreditExposure } = require('../../utils/creditExposure')
const creditOverrideSvc = require('../credit-overrides/credit-overrides.service')
const { getNetOrderAmount, getOutstandingOrderAmount } = require('./sale.contracts')

/**
 * 销售授信额度校验（派发库房前强闸门）。
 * 锁定客户行 FOR UPDATE 序列化同客户并发校验，防止读到旧已用值造成双放行。
 * 其它订单已用额度 + 本单折后未收敞口 > 限额时拦截，仅有效已批准超额审批可放行。
 */
async function assertCreditWithinLimit(
  conn,
  customerId,
  thisOrderAmount,
  operator,
  excludeSaleOrderId = null,
  { hideCreditAmounts = false, actionLabel = '发送库房出库', orderRow = null } = {},
) {
  const [[cust]] = await conn.query(
    'SELECT id, credit_limit FROM sale_customers WHERE id = ? FOR UPDATE',
    [customerId],
  )
  if (!cust || cust.credit_limit == null) return null
  const { used, thisAmount: frozenNet } = await getSaleCreditExposure(conn, customerId, excludeSaleOrderId, null)
  let paidAmount = 0
  if (excludeSaleOrderId != null) {
    const [[receivable]] = await conn.query(
      'SELECT paid_amount FROM payment_records WHERE type = 2 AND order_id = ? LIMIT 1',
      [Number(excludeSaleOrderId)],
    )
    paidAmount = Number(receivable?.paid_amount) || 0
  }
  const thisOrder = getOutstandingOrderAmount(frozenNet ?? thisOrderAmount, 0, paidAmount)
  const limit = Number(cust.credit_limit)
  const { willExceed, overAmount: overBy } = creditBalance(used, thisOrder, cust.credit_limit)
  if (willExceed) {
    const order = orderRow
      || (excludeSaleOrderId == null
        ? null
        : (await conn.query('SELECT * FROM sale_orders WHERE id=? FOR SHARE', [Number(excludeSaleOrderId)]))[0]?.[0])
    const approvedOverrideId = order
      ? await creditOverrideSvc.hasApprovedOverride(excludeSaleOrderId, {
          conn,
          order,
          customerId,
          creditLimit: limit,
          thisAmount: frozenNet ?? getNetOrderAmount(order.total_amount, order.discount_amount),
          overAmount: overBy,
          explainInvalid: true,
        })
      : null
    if (approvedOverrideId == null) {
      if (hideCreditAmounts) {
        throw new AppError(
          `客户信用额度不足，无法${actionLabel}。请联系销售或财务先收款或申请超额审批后重试`,
          409,
          'CREDIT_LIMIT_EXCEEDED',
        )
      }
      throw new AppError(
        `客户信用额度不足，无法${actionLabel}（已用 ${used} + 本单 ${thisOrder} > 限额 ${limit}，超出 ${overBy}）。请先收款或申请超额审批后重试`,
        409,
        'CREDIT_LIMIT_EXCEEDED',
        { creditLimit: limit, used, thisOrder, overBy },
      )
    }
    return { approvedOverrideId, creditLimit: limit, used, thisOrder, overBy }
  }
  return null
}

module.exports = {
  assertCreditWithinLimit,
}
