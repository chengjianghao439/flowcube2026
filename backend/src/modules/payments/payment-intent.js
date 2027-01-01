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

function conversionIntent({ amount, businessDate, remark }) {
  // 未指定金额表示转出本次全部溢收，多次重试不读取后续退货增加的余额。
  return {
    body: { amount: amount ?? null, businessDate, remark: remark || null },
    async matchesLegacy(conn, { resource_id: recordId, user_id: userId, responseData: data }) {
      if (data.recordId !== Number(recordId) || !Number.isSafeInteger(data.receiptId) || !data.receiptNo) return false
      const [[row]] = await conn.query(
        `SELECT amount, DATE_FORMAT(payment_date, '%Y-%m-%d') AS paid_on, remark
           FROM payment_receipts
          WHERE id=? AND receipt_no=? AND operator_id <=> ? AND account_id IS NULL`,
        [data.receiptId, data.receiptNo, userId],
      )
      return !!row && Number.isFinite(data.amount) && moneyUnits(data.amount) === moneyUnits(row.amount)
        && (amount == null || moneyUnits(amount) === moneyUnits(row.amount))
        && (!businessDate || businessDate === row.paid_on) && (!remark || remark === row.remark)
    },
  }
}

// 调整回执的资源是新调整单，动作尾号才是原账款。按二者和操作人查已保存的原始字段。
// 同键并发可能在首笔提交前建立过读视图，拿到回执后必须当前读，不能误报分录缺失。
async function assertAdjustmentReplay(conn, data, { recordId, userId, amount, adjustType, accountCode, businessDate, reason }) {
  if (!Number.isSafeInteger(data?.id) || data.id <= 0 || (data.recordId != null && data.recordId !== Number(recordId))) {
    throw paymentConflict()
  }
  const [[row]] = await conn.query(
    `SELECT adjust_no, amount, adjust_type, account_code, DATE_FORMAT(business_date, '%Y-%m-%d') AS day_text, reason
       FROM payment_adjustments
      WHERE id=? AND payment_record_id=? AND operator_id <=> ? FOR SHARE`,
    [data.id, recordId, userId],
  )
  if (!row || row.adjust_no !== data.adjustNo || !Number.isFinite(data.amount)
      || moneyUnits(row.amount) !== moneyUnits(amount) || moneyUnits(data.amount) !== moneyUnits(amount)
      || row.adjust_type !== adjustType || row.account_code !== accountCode
      || (businessDate && row.day_text !== businessDate) || row.reason !== reason) {
    throw paymentConflict()
  }
}

function paymentConflict() {
  return new AppError('本次内容与原操作无法核对一致，请查询原请求结果，勿重复提交', 409, 'REQUEST_BODY_CONFLICT')
}

function rethrowPaymentConflict(error) {
  if (error?.code !== 'REQUEST_BODY_CONFLICT') throw error
  throw paymentConflict()
}

module.exports = { paymentIntent, settlementIntent, refundIntent, conversionIntent, assertAdjustmentReplay, rethrowPaymentConflict }
