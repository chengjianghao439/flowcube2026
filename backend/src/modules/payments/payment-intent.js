'use strict'

const AppError = require('../../utils/AppError')
const { moneyUnits } = require('../../utils/decimalMoney')

// 同一单据可以分次收付。仅同键、同一笔输入可重放，不能用核销后的余额反推首次请求。
function paymentIntent({ amount, accountId, paymentDate, method, remark }) {
  const body = { amount, accountId: Number(accountId), paymentDate, method: method || null, remark: remark || null }
  return {
    body,
    async matchesLegacy(conn, { resource_id: recordId, user_id: userId, responseData: data }) {
      if (!Number.isFinite(data.newPaid) || !Number.isFinite(data.newBalance) || ![2, 3].includes(data.status)) return false
      // 与原回执查询一致，极早版本仅记录单据和结果，不能从当前余额推断哪次收付。
      if (!Object.hasOwn(data, 'entryId')) return true
      const [[entry]] = await conn.query(
        `SELECT amount, account_id, DATE_FORMAT(payment_date, '%Y-%m-%d') AS paid_on, method, remark
           FROM payment_entries
          WHERE id=? AND record_id=? AND operator_id=? AND receipt_id IS NULL AND amount>0`,
        [data.entryId, recordId, userId],
      )
      return !!entry && moneyUnits(entry.amount) === moneyUnits(amount)
        && Number(entry.account_id) === body.accountId && entry.paid_on === paymentDate
        && (entry.method || null) === body.method && (entry.remark || null) === body.remark
    },
  }
}

// 旧回执只记录展开后的顺序，逐项消耗本批分配额。自动展开的月结不能拿今天的余额重新分配。
function sameAllocationLines(applied, allocations) {
  let pos = 0
  for (const target of allocations) {
    const chosen = target.statementId ? target.itemAllocations : [target]
    let remaining = moneyUnits(target.amount)
    let item = 0
    while (remaining > 0n) {
      const row = applied[pos++]
      if (!row || !Number.isSafeInteger(row.recordId) || row.recordId <= 0) return false
      if (row.statementId != null && row.statementId !== target.statementId) return false
      const units = moneyUnits(row.amount)
      if (units <= 0n || units > remaining) return false
      if (chosen?.length) {
        const line = chosen[item++]
        if (!line || line.recordId !== row.recordId || moneyUnits(line.amount) !== units) return false
      }
      remaining -= units
    }
    if (remaining !== 0n || item !== (chosen?.length ?? 0)) return false
  }
  return pos === applied.length
}

function settlementIntent({ allocations, settleDate, expectedAllocation }) {
  return {
    // 保留顺序、自选分配和原预览，含冲回补办的批次与依据。日期留空不能随重试当天变化。
    body: { allocations, settleDate: settleDate || null, expectedAllocation: expectedAllocation ?? null },
    matchesLegacy(_conn, { resource_id: receiptId, responseData: data }) {
      if (Number(receiptId) !== data.id || !Array.isArray(data.applied) || !data.applied.length) return false
      try {
        return sameAllocationLines(data.applied, allocations)
      } catch { return false }
    },
  }
}

function refundIntent({ amount, accountId, refundDate, remark }) {
  return {
    body: { amount, accountId, refundDate: refundDate || null, remark: remark || null },
    matchesLegacy(_conn, { resource_id: receiptId, responseData: data }) {
      // 旧退款回执仅保留原汇款编号、退款金额和结果余额。
      return Number(receiptId) === data.receiptId && data.refundAmount === amount
    },
  }
}

function rethrowPaymentConflict(error) {
  if (error.code !== 'REQUEST_BODY_CONFLICT') throw error
  throw new AppError('本次内容与原收付操作无法核对一致，请查询原请求结果，勿重复提交', 409, error.code)
}

module.exports = { paymentIntent, settlementIntent, refundIntent, rethrowPaymentConflict }
