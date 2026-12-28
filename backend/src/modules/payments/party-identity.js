const AppError = require('../../utils/AppError')

async function recordParty(conn, recordId, type) {
  const [[row]] = await conn.query(
    `SELECT COALESCE(pr.party_id, CASE WHEN pr.type=2 THEN so.customer_id ELSE po.supplier_id END) party_id
     FROM payment_records pr
     LEFT JOIN sale_orders so ON pr.type=2 AND so.id=pr.order_id
     LEFT JOIN purchase_orders po ON pr.type=1 AND po.id=pr.order_id
     WHERE pr.id=? AND pr.type=?`, [recordId,type],
  )
  return row?.party_id ? Number(row.party_id) : null
}

/**
 * 批量解析归属，取代「逐条 recordParty」：一笔汇款核销几十条账款时是 N+1。
 * 按输入顺序返回等长数组；查不到或非整数 id 一律 null——与逐条 recordParty 的返回值一致，
 * 因此「多条记录归属不一致 / 存在未归属」仍然会构成不同的取值而触发 409。
 */
async function recordParties(conn, recordIds, type) {
  const ids = [...new Set(recordIds.map(Number))]
  const valid = ids.filter((id) => Number.isSafeInteger(id))
  const byId = new Map()
  if (valid.length) {
    const [rows] = await conn.query(
      `SELECT pr.id, COALESCE(pr.party_id, CASE WHEN pr.type=2 THEN so.customer_id ELSE po.supplier_id END) party_id
       FROM payment_records pr
       LEFT JOIN sale_orders so ON pr.type=2 AND so.id=pr.order_id
       LEFT JOIN purchase_orders po ON pr.type=1 AND po.id=pr.order_id
       WHERE pr.id IN (?) AND pr.type=?`, [valid, type],
    )
    for (const row of rows) byId.set(Number(row.id), row.party_id ? Number(row.party_id) : null)
  }
  return ids.map((id) => (byId.has(id) ? byId.get(id) : null))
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
async function assertAllocationParty(conn, recordId, receipt) {
  const expected = receipt.party_id == null ? null : Number(receipt.party_id)
  if (await recordParty(conn, recordId, receipt.type) !== expected) {
    throw new AppError('汇款与账款的单位归属不一致；未归属汇款须先核实，不能核销到已知单位',409)
  }
}
module.exports = { resolveReceiptParty, assertAllocationParty, recordParties }
