const { storedCashCents, cashNumber, cashText } = require('../../utils/cashMoney')
const AppError = require('../../utils/AppError')
const { generateDailyCode } = require('../../utils/codeGenerator')
const { PAYMENT_EVENT, record: recordPaymentEvent } = require('../payments/payment-events.service')
const statementSvc = require('../payments/reconciliation-statements.service')
const { assertNetBalance, hasValidNetBalance } = require('../payments/payment-balances')
const { getRequestId } = require('../../utils/requestContext')
const { activeAdjustmentSummary, adjustmentReview } = require('../payments/record-adjustments')
const { checkedPartyId } = require('../payments/party-identity')

// 只承认本服务在调用方事务内锁定的原对象。套单分配净额与实际冲账共用一份依据。
const returnPaymentLocks = new WeakMap()

const genNo = (conn, prefix, table, col) => generateDailyCode(conn, prefix, table, col)

function returnAmountCents(amount, label) {
  const cents = storedCashCents(amount, label)
  if (cents < 0n) throw new AppError('退货冲减金额不能为负，请核对原单', 409, 'RETURN_AMOUNT_REVIEW_REQUIRED')
  return cents
}

async function lockReturnPaymentRecord(conn, { recordType, orderId, orderNo, sourcePartyId = null }) {
  const params = [recordType]
  let where = 'type=?'
  if (orderId) {
    where += ' AND order_id=?'
    params.push(orderId)
  } else if (orderNo) {
    where += ' AND order_no=?'
    params.push(orderNo)
  } else {
    return null
  }

  const [[identity]] = await conn.query(
    `SELECT id, type, order_id, order_no FROM payment_records WHERE ${where} ORDER BY id DESC LIMIT 1`,
    params,
  )
  if (!identity) {
    // 普通销售退货可能已建立RR旧视图；空快照不能证明当前确实没有账款。
    // 这里只核当前存在性；发现新账款即回滚重核，不能在已锁账款后追锁对账单。
    const [[current]] = await conn.query(
      `SELECT id FROM payment_records WHERE ${where} ORDER BY id DESC LIMIT 1 FOR SHARE`,
      params,
    )
    if (current) throw new AppError('账款已变化，请刷新后核对退货账款', 409, 'RETURN_PAYMENT_CONTEXT_CHANGED')
    return null
  }
  const [stmtRows] = await conn.query(
    'SELECT DISTINCT statement_id FROM reconciliation_statement_items WHERE record_id = ? ORDER BY statement_id',
    [identity.id],
  )
  for (const s of stmtRows) {
    const [[statement]] = await conn.query('SELECT id FROM reconciliation_statements WHERE id=? FOR UPDATE', [s.statement_id])
    if (!statement) throw new AppError('对账关系已变化，请刷新后核对退货账款', 409, 'RETURN_PAYMENT_CONTEXT_CHANGED')
  }
  const [[record]] = await conn.query(
    `SELECT * FROM payment_records WHERE ${where} ORDER BY id DESC LIMIT 1 FOR UPDATE`,
    params,
  )
  const [memberRows] = await conn.query(
    'SELECT statement_id FROM reconciliation_statement_items WHERE record_id = ? ORDER BY statement_id, id FOR SHARE',
    [identity.id],
  )
  const currentMembers = [...new Set(memberRows.map(row => Number(row.statement_id)))]
  if (!record || Number(record.id) !== Number(identity.id)
    || Number(record.type) !== Number(identity.type)
    || Number(record.order_id || 0) !== Number(identity.order_id || 0)
    || record.order_no !== identity.order_no
    || currentMembers.length !== stmtRows.length
    || currentMembers.some((id, index) => id !== Number(stmtRows[index].statement_id))) {
    throw new AppError('账款或对账关系已变化，请刷新后核对退货账款', 409, 'RETURN_PAYMENT_CONTEXT_CHANGED')
  }

  const { cents, partyId } = await activeAdjustmentSummary(conn, record, Number(recordType), sourcePartyId)
  const context = Object.freeze({
    record: Object.freeze(record),
    stmtRows: Object.freeze(stmtRows.map(row => Object.freeze(row))),
    adjusted: cents,
  })
  returnPaymentLocks.set(context, { conn, partyId })
  return context
}

async function adjustPaymentRecordForReturn(conn, {
  recordType,
  orderId = null,
  orderNo = null,
  returnNo,
  returnType,
  sourcePartyId = null,
  amount,
  operator,
  expectedTotal = null,
  purchaseCashProjection = null,
  paymentContext = null,
}) {
  const returnCents = returnAmountCents(amount, '退货实际冲减金额')
  const locked = paymentContext ?? await lockReturnPaymentRecord(conn, { recordType, orderId, orderNo, sourcePartyId })
  if (!locked) return null
  const proof = returnPaymentLocks.get(locked)
  const { record, stmtRows, adjusted } = locked
  if (proof?.conn !== conn || Number(record.type) !== Number(recordType)
      || (orderId != null && Number(record.order_id) !== Number(orderId))
      || (orderNo && record.order_no !== orderNo)) {
    throw new AppError('退货原单与已锁账款不一致，请核对退货来源', 409, 'RETURN_PAYMENT_CONTEXT_CHANGED')
  }

  const totalCents = storedCashCents(record.total_amount, '原账款总额')
  const paidCents = storedCashCents(record.paid_amount, '原账款已收付')
  const balanceCents = storedCashCents(record.balance, '原账款余额')
  // 预锁时可能还未传入原单单位。即使原账未保存单位，也须与全部生效调整一致。
  checkedPartyId(proof.partyId, sourcePartyId, adjustmentReview)
  returnPaymentLocks.delete(locked)
  // 核销可能在退货确认后变化。在行锁内复核，保留普通销售原有的来源异常提示。
  if (expectedTotal != null) {
    if (totalCents + adjusted !== storedCashCents(expectedTotal, '已发已退预计应收')
        || !hasValidNetBalance(totalCents, paidCents, balanceCents)) {
      throw new AppError('原账款与冻结执行分预算不一致，请核对', 409, 'SALE_RETURN_NET_BASIS_REQUIRED')
    }
  } else {
    assertNetBalance(totalCents, paidCents, balanceCents)
  }
  let nextCashProjection = null
  if (purchaseCashProjection) {
    const purchaseCash = require('../purchase/purchase.cash-money')
    const { snapshot, fact } = purchaseCashProjection
    if (storedCashCents(fact.credit) !== returnCents || totalCents < returnCents) {
      purchaseCash.review('本次冲减与采购退货凭据不符或超过现有净应付')
    }
    // 沿用原始收退货凭据验证，实际扣款仍以已折让的净应付为上限。
    nextCashProjection = purchaseCash.appendReturn(snapshot, record.cash_projection, cashText(totalCents + adjusted), fact)
  }
  const currentTotal = cashNumber(totalCents), currentPaid = cashNumber(paidCents)
  const nextCents = totalCents - returnCents
  if (nextCents < 0n) {
    throw new AppError(`退货金额超出原账款总额，无法回冲`, 409)
  }
  // 退货可产生溢收或溢付。只保留非负未结余额，差额仍可追溯到实收付和原账款。
  const newTotal = cashNumber(nextCents)
  const delta = nextCents - paidCents
  const clampedBalance = delta > 0n ? cashNumber(delta) : 0
  const excessCredit = delta < 0n ? cashNumber(-delta) : 0
  const status = delta <= 0n ? 3 : paidCents > 0n ? 2 : 1
  // 退货冲减后把 confirm_status 打回待确认(0)：金额已变，须由财务重新复核后才能再付款/核销
  await conn.query(
    'UPDATE payment_records SET total_amount=?, balance=?, status=?, confirm_status=0 WHERE id=?',
    [newTotal, clampedBalance, status, record.id],
  )

  if (nextCashProjection) await conn.query('UPDATE payment_records SET cash_projection=? WHERE id=?',[JSON.stringify(nextCashProjection),record.id])

  // 对账单投影刷新：退货冲减 total_amount 后，若该账款属于某对账单，同事务刷新 settled_amount/状态。
  for (const s of stmtRows) {
    await statementSvc.refreshSettlement(conn, s.statement_id, { currentRead: true, cashOnly: true })
  }
  const excessNote = excessCredit > 0
    ? `；形成${returnType === 'purchase' ? '多付供应商' : '多收客户'}信用余额 ¥${excessCredit.toFixed(2)}，可一键转预收/预付抵扣后续订单或发起现金退款`
    : ''
  await recordPaymentEvent(conn, {
    paymentRecordId: Number(record.id),
    orderNo: record.order_no,
    eventType: PAYMENT_EVENT.ADJUSTED_BY_RETURN,
    title: '退货冲减账款',
    description: `${returnType === 'purchase' ? '采购退货' : '销售退货'} ${returnNo} 已冲减账款${excessNote}`,
    operatorId: operator.userId,
    operatorName: operator.realName,
    requestId: getRequestId(),
    payload: {
      returnType,
      returnNo,
      adjustAmount: Number(amount || 0),
      oldTotalAmount: currentTotal,
      newTotalAmount: newTotal,
      paidAmount: currentPaid,
      newBalance: clampedBalance,
      excessPaidAmount: excessCredit,
      status,
    },
  })
  return { id: Number(record.id), newTotal, newBalance: clampedBalance, excessPaidAmount: excessCredit, status }
}

/**
 * 退货确认前只读核对原账及计划金额。未结算的采购可能尚无应付，沿用原处理。
 * 销售和采购退货允许冲减后形成可追溯信用余额，其他调用方仍须明确选择。
 * 计划额不能替代实际质检合格量或出库金额，冲账时在原账款锁内再次核验。
 */
async function assertReturnPaymentHeadroom(conn, { recordType, orderId = null, orderNo = null, amount, purchaseReturnId = null, saleReturnId = null, allowExcessCredit = false }) {
  const returnCents = returnAmountCents(amount, '退货预计冲减金额')
  const params = [recordType]
  let where = 'type=?'
  if (orderId) {
    where += ' AND order_id=?'
    params.push(orderId)
  } else if (orderNo) {
    where += ' AND order_no=?'
    params.push(orderNo)
  } else {
    return
  }
  const [[record]] = await conn.query(
    `SELECT total_amount, paid_amount, balance FROM payment_records WHERE ${where} ORDER BY id DESC LIMIT 1`,
    params,
  )
  if (!record) return
  const totalCents = storedCashCents(record.total_amount, '原账款总额')
  const paidCents = storedCashCents(record.paid_amount, '原账款已收付')
  const balanceCents = storedCashCents(record.balance, '原账款余额')
  assertNetBalance(totalCents, paidCents, balanceCents)
  const currentTotal = cashNumber(totalCents)
  const currentPaid = cashNumber(paidCents)
  const nextCents = totalCents - returnCents
  if (nextCents < 0n) {
    if (recordType === 2) {
      throw new AppError(
        `预计退货金额 ¥${Number(amount || 0).toFixed(2)} 超出当前已出库应收账款总额 ¥${currentTotal.toFixed(2)}，请核对原销售单发货与历史退货金额`,
        409,
        'SALE_RETURN_EXCEEDS_SETTLED_RECEIVABLE',
      )
    }
    throw new AppError(
      `预计退货金额 ¥${Number(amount || 0).toFixed(2)} 超出当前已上架结算账款总额 ¥${currentTotal.toFixed(2)}（可能尚有收货批次未完成上架结算），请等待收货上架结算完成后再确认退货`,
      409,
      'PURCHASE_RETURN_EXCEEDS_SETTLED_PAYABLE',
    )
  }
  if (paidCents > nextCents) {
    // 业务政策：先退货后转信用余额（由调用方显式传 allowExcessCredit=true 放行，返回预计超额信用供界面提示）
    if (allowExcessCredit) {
      return { excessCredit: cashNumber(paidCents - nextCents) }
    }
    if (recordType === 1 && Number.isSafeInteger(purchaseReturnId) && purchaseReturnId > 0 && Number.isSafeInteger(orderId) && orderId > 0) {
      const refundSource = { purchaseReturnId, purchaseOrderId: orderId }
      throw new AppError(
        `该账款已登记金额 ¥${currentPaid.toFixed(2)}，预计退货 ¥${Number(amount || 0).toFixed(2)} 后将形成负余额；请先处理退款/退款凭证后再确认退货`,
        409,
        'PURCHASE_RETURN_REFUND_REQUIRED',
        refundSource,
      )
    }
    if (recordType === 2 && Number.isSafeInteger(saleReturnId) && saleReturnId > 0 && Number.isSafeInteger(orderId) && orderId > 0) {
      const suggestedRefundAmount = cashNumber(paidCents - nextCents)
      const saleRefundMeta = {
        saleOrderId: orderId,
        saleOrderNo: orderNo || null,
        saleReturnId,
        suggestedRefundAmount,
      }
      throw new AppError(
        `该销售单已收款 ¥${currentPaid.toFixed(2)}，预计退货 ¥${Number(amount || 0).toFixed(2)} 后应收将小于已收（需先退还客户 ¥${suggestedRefundAmount.toFixed(2)}）；请先在「客户退款单」完成退款后再确认退货`,
        409,
        'SALE_RETURN_REFUND_REQUIRED',
        saleRefundMeta,
      )
    }
    throw new AppError(
      `该账款已登记金额 ¥${currentPaid.toFixed(2)}，预计退货 ¥${Number(amount || 0).toFixed(2)} 后将形成负余额；请先处理退款/退款凭证后再确认退货`,
      409,
    )
  }
}

module.exports = {
  lockReturnPaymentRecord, genNo, adjustPaymentRecordForReturn, assertReturnPaymentHeadroom }
