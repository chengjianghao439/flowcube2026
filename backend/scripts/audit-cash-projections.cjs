'use strict'

const AppError = require('../src/utils/AppError')
const { cashText, storedCashCents } = require('../src/utils/cashMoney')
const { checkedPartyId } = require('../src/modules/payments/party-identity')
const { summarizeAdjustments, netAfterAdjustments } = require('../src/modules/payments/record-adjustments')

const PAGE_SIZE = 200
const SAMPLE_LIMIT = 100

function groupBy(rows, key = 'order_id') {
  const grouped = new Map()
  for (const row of rows) {
    const id = Number(row[key])
    if (!grouped.has(id)) grouped.set(id, [])
    grouped.get(id).push(row)
  }
  return id => grouped.get(Number(id)) || []
}

class EvidenceIssue extends Error {}

function review(reason) { throw new EvidenceIssue(reason) }

// 只在纯计算中转换已知的金额、来源与 JSON 证据错误。程序或数据库失败必须由审计入口报告。
function verify(reason, compute) {
  try { return compute() } catch (error) {
    if (error instanceof AppError || error instanceof SyntaxError) review(reason)
    throw error
  }
}

function compare(row, type, project, adjustments) {
  const { id, order_no, payment_id, recorded_amount } = row
  const base = { id, order_no, payment_id, recorded_amount }
  try {
    if (row.deleted_at != null || (payment_id != null && row.payment_no !== order_no)) review('source_identity')
    const owner = verify('source_identity', () => checkedPartyId(row.party_id, row.source_party_id))
    const earned = project(row)
    const net = verify('adjustment_source', () => {
      const { cents } = summarizeAdjustments(adjustments(payment_id), type, owner)
      return netAfterAdjustments(earned, cents)
    })
    const recorded = payment_id == null ? 0n : verify('legacy_precision', () => storedCashCents(recorded_amount))
    if (net === recorded) return null
    return { ...base, expected_amount: cashText(net), projection_mismatch: 1, review_reason: null }
  } catch (error) {
    if (!(error instanceof EvidenceIssue)) throw error
    return { ...base, expected_amount: null, projection_mismatch: null, review_reason: error.message }
  }
}

// 在调用方同一只读快照内按原单主键翻页。每页批取整批凭据，只保留本页及至多 100 个样本。
async function scanProjections(conn, { type, headers, load }) {
  let cursor = 0
  const result = { examined: 0, count: 0, samples: [] }
  for (;;) {
    const [rows] = await conn.query(headers, [cursor, PAGE_SIZE])
    if (!rows.length) break
    const ids = rows.map(row => Number(row.id))
    if (ids.some((id, i) => !Number.isSafeInteger(id) || id <= (i ? ids[i - 1] : cursor))) {
      throw new Error('原单编号无效或重复，无法完整核对')
    }
    result.examined += ids.length
    const project = await load(conn, ids)
    const payments = rows.map(row => row.payment_id).filter(id => id != null)
    const [adjustmentRows] = payments.length ? await conn.query(
      `SELECT payment_record_id,party_type,party_id,amount,status FROM payment_adjustments
        WHERE payment_record_id IN (?) ORDER BY payment_record_id,id`, [payments],
    ) : [[]]
    const adjustments = groupBy(adjustmentRows, 'payment_record_id')
    for (const row of rows) {
      const finding = compare(row, type, project, adjustments)
      if (finding == null) continue
      result.count++
      if (result.samples.length < SAMPLE_LIMIT) result.samples.push(finding)
    }
    cursor = ids.at(-1)
    if (rows.length < PAGE_SIZE) break
  }
  return result
}

module.exports = { scanProjections, groupBy, verify, review }
