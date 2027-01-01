const AppError = require('../../utils/AppError')

// 原单进入往来账时以客户/供应商 ID 记账。手工账款可单独指定 ID，两个来源都在时必须相符。
function partyConflict() {
  return new AppError('账款与原单的往来单位编号冲突或无效，请先核对归属', 409, 'PAYMENT_PARTY_CONFLICT')
}

function checkedPartyId(explicitId, sourceId, conflict = partyConflict) {
  const explicit = explicitId == null ? null : Number(explicitId)
  const source = sourceId == null ? null : Number(sourceId)
  const id = source ?? explicit
  if ((source != null && explicit != null && source !== explicit)
      || (id != null && (!Number.isSafeInteger(id) || id < 1))) {
    throw conflict()
  }
  return id
}

// 调用方已持有账款锁。采购/销售原单的单位在草稿阶段确定，只读编号，避免倒序追锁原单。
async function lockedRecordParty(conn, record) {
  if (record.order_id == null) return checkedPartyId(record.party_id, null)
  const sql = Number(record.type) === 2
    ? 'SELECT customer_id AS source_party_id FROM sale_orders WHERE id=?'
    : 'SELECT supplier_id AS source_party_id FROM purchase_orders WHERE id=?'
  const [[source]] = await conn.query(sql, [record.order_id])
  return checkedPartyId(record.party_id, source?.source_party_id)
}

function statementPartyMismatch() {
  return new AppError('对账单抬头、明细或收付款单的往来单位不一致或归属不明确，请核对后分别对账', 409, 'STATEMENT_PARTY_MISMATCH')
}

// 单笔和批量使用同一个判定。保留输入顺序，未归属的旧账保留 null，不能按名称推断。
async function recordParties(conn, recordIds, type, { requireAll = false } = {}) {
  const ids = recordIds.map(Number)
  const valid = [...new Set(ids.filter(id => Number.isSafeInteger(id) && id > 0))]
  const byId = new Map()
  if (valid.length) {
    const [rows] = await conn.query(
      `SELECT pr.id, pr.party_id, CASE WHEN pr.type=2 THEN so.customer_id ELSE po.supplier_id END AS source_party_id
       FROM payment_records pr
       LEFT JOIN sale_orders so ON pr.type=2 AND so.id=pr.order_id
       LEFT JOIN purchase_orders po ON pr.type=1 AND po.id=pr.order_id
       WHERE pr.id IN (?) AND pr.type=?`, [valid, type],
    )
    for (const row of rows) byId.set(Number(row.id), checkedPartyId(row.party_id, row.source_party_id))
  }
  if (requireAll && ids.some(id => !byId.has(id))) throw statementPartyMismatch()
  return ids.map(id => byId.get(id) ?? null)
}
async function resolveReceiptParty(conn, { type, partyId = null, partyName, allocations = [] }) {
  const specified = partyId == null ? null : Number(partyId)
  if (specified != null) {
    if (!Number.isSafeInteger(specified) || specified < 1) throw new AppError('往来单位编号无效',400)
    const table = Number(type) === 2 ? 'sale_customers' : 'supply_suppliers'
    const [[party]] = await conn.query(`SELECT id FROM ${table} WHERE id=? AND deleted_at IS NULL FOR SHARE`, [specified])
    if (!party) throw new AppError('往来单位不存在',400)
  }
  const recordIds = new Set(allocations.filter(a => a.recordId).map(a => Number(a.recordId)))
  const statementIds = [...new Set(allocations.filter(a => a.statementId).map(a => Number(a.statementId)))]
  if (statementIds.length) {
    // 一次 IN 取回全部明细，取代逐张对账单各查一次
    const [rows] = await conn.query(
      'SELECT record_id FROM reconciliation_statement_items WHERE statement_id IN (?)',
      [statementIds],
    )
    rows.forEach(r => recordIds.add(Number(r.record_id)))
  }
  if (recordIds.size) {
    const owners = new Set(await recordParties(conn, [...recordIds], type))
    if (owners.size !== 1 || (specified != null && !owners.has(specified))) throw new AppError('核销账款往来单位不一致或归属不明确',409)
    return [...owners][0]
  }
  if (specified != null) return specified
  // 旧客户端仍可登记无主档的历史款项；不猜测其归属，保留 NULL 待财务核查。
  const [[row]] = await conn.query(
    `SELECT IF(COUNT(DISTINCT party_id)=1,MIN(party_id),NULL) party_id
     FROM party_identity_names WHERE type=? AND BINARY party_name=BINARY ?`, [type,partyName],
  )
  const resolved = row.party_id ? Number(row.party_id) : null
  if (resolved != null && !allocations.length) {
    // 旧名称也来自历史单据，不能过滤掉已删除的同名人后再猜归属。
    // 先按原规则判定唯一性，再锁定该编号的当前档案，等待在途的删除完成。
    const table = Number(type) === 2 ? 'sale_customers' : 'supply_suppliers'
    const [[party]] = await conn.query(`SELECT id, deleted_at FROM ${table} WHERE id=? FOR SHARE`, [resolved])
    if (party?.deleted_at != null) throw new AppError('该名称对应的往来单位已删除，请核对后重新选择', 400)
  }
  return resolved
}
async function assertAllocationParty(conn, recordIds, receipt, statementMembers = null) {
  const expected = receipt.party_id == null ? null : Number(receipt.party_id)
  const ids = Array.isArray(recordIds) ? recordIds : [recordIds]
  const owners = await recordParties(conn, ids, receipt.type)
  if (owners.some((actual, i) => actual !== expected && statementMembers?.has(ids[i]))) throw statementPartyMismatch()
  if (owners.some(actual => actual !== expected)) {
    throw new AppError('汇款与账款的单位归属不一致；未归属汇款须先核实，不能核销到已知单位',409)
  }
}
module.exports = { checkedPartyId, lockedRecordParty, resolveReceiptParty, assertAllocationParty, recordParties, statementPartyMismatch }
