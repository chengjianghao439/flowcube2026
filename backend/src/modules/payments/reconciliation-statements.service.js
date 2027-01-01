const { storedCashCents } = require('../../utils/cashMoney')
const { pool } = require('../../config/db')
const { parsePartyScope, positiveId } = require('./payment-query')
const AppError = require('../../utils/AppError')
const { moneyUnits, moneyText } = require('../../utils/decimalMoney')
const { generateDailyCode } = require('../../utils/codeGenerator')
const { SETTLEMENT_TYPE } = require('../../constants/settlementType')
const { normalizePagination } = require('../../utils/pagination')
const { withExportSnapshot, assertExportLimit, EXPORT_MAX_ROWS } = require('../../utils/exportRows')

/**
 * 汇总对账单：把某往来方一段期间内的月结账款汇总成一张单，确认锁定后发对方核对，
 * 对方汇款后在收款核销里冲抵这张单。
 *
 * 核销仍然落在 payment_records 上——账款余额是唯一事实源，对账单的 settled_amount
 * 只是下属明细核销额的汇总投影（由 refreshSettlement 重算，不独立累加，避免两处漂移）。
 */

const ST = { DRAFT: 1, CONFIRMED: 2, SETTLED: 3 }
const ST_NAME = { 1: '草稿', 2: '已确认', 3: '已核销' }

function membershipChanged() {
  return new AppError('账款所属对账单已变化，请刷新后核对原单再操作', 409, 'PAYMENT_STATEMENT_CHANGED')
}

// 调用方已按对账单 → 账款取得行锁。普通 SELECT 可能仍看到等待锁之前的旧明细。
// 只当前读本笔的成员关系。所属单据有变时回滚，不能持有账款锁再去追锁新单头。
async function assertRecordMembership(conn, recordId, lockedStatements) {
  const [current] = await conn.query(
    'SELECT statement_id FROM reconciliation_statement_items WHERE record_id = ? ORDER BY statement_id, id FOR SHARE',
    [recordId],
  )
  const ids = [...new Set(current.map(row => Number(row.statement_id)))]
  if (ids.length !== lockedStatements.length || ids.some((id, i) => id !== Number(lockedStatements[i].statement_id))) {
    throw membershipChanged()
  }
}

async function lockStatementRecord(conn, recordId) {
  const [stmtRows] = await conn.query(
    'SELECT DISTINCT statement_id FROM reconciliation_statement_items WHERE record_id = ? ORDER BY statement_id',
    [recordId],
  )
  if (stmtRows.length) {
    const [headers] = await conn.query(
      'SELECT id FROM reconciliation_statements WHERE id IN (?) AND deleted_at IS NULL ORDER BY id FOR UPDATE',
      [stmtRows.map(s => s.statement_id)],
    )
    if (headers.length !== stmtRows.length) throw membershipChanged()
  }
  const [[record]] = await conn.query('SELECT * FROM payment_records WHERE id = ? FOR UPDATE', [recordId])
  if (record) await assertRecordMembership(conn, recordId, stmtRows)
  else if (stmtRows.length) throw membershipChanged()
  return { record, stmtRows }
}

function fmt(row) {
  return {
    id: Number(row.id),
    statementNo: row.statement_no,
    type: Number(row.type),
    partyId: row.party_id == null ? null : Number(row.party_id),
    partyName: row.party_name,
    periodStart: row.period_start,
    periodEnd: row.period_end,
    totalAmount: Number(row.total_amount),
    settledAmount: Number(row.settled_amount),
    balance: Number(row.balance),
    status: Number(row.status),
    statusName: ST_NAME[Number(row.status)],
    itemCount: row.item_count != null ? Number(row.item_count) : undefined,
    hasPendingPayableConfirmation: row.pending_payable_count != null ? Number(row.pending_payable_count) > 0 : undefined,
    confirmedByName: row.confirmed_by_name,
    confirmedAt: row.confirmed_at,
    remark: row.remark,
    operatorName: row.operator_name,
    createdAt: row.created_at,
  }
}

/**
 * 对账单的**实时口径**（2026-09-18 审计 [32]）。
 *
 * reconciliation_statements 上的 total_amount/settled_amount/balance/status 只是
 * refreshSettlement 写下的**投影**，而退货冲减、分批补应收、运费应付重算这些路径会改写下属
 * payment_records、却不会回刷对账单 → 投影会过期。于是同一个对象出现两种口径：列表 / 详情明细 /
 * 导出读实时值，详情抬头读存储值，「已核销」与「未核销余额 > 0」还能同时出现在一个响应里。
 *
 * 这里把「实时金额 → 展示用行」收敛成一个函数，列表与详情共用，四处显示同源。
 * 状态推导与 refreshSettlement 同一规则，并**保留**其既定决策：草稿单不因下属账款被别处核销
 * 而自动进入终态（要改这条决策请显式改，不要在这里顺手改）。
 */
function realShaped(row, { total, paid, itemCount = null }) {
  const totalUnits = moneyUnits(total ?? 0)
  const paidValue = moneyUnits(paid ?? 0)
  const paidUnits = paidValue < totalUnits ? paidValue : totalUnits
  const realBalance = totalUnits > paidUnits ? totalUnits - paidUnits : 0n
  const count = itemCount != null ? Number(itemCount) : (row.item_count != null ? Number(row.item_count) : null)
  const zeroCleared = totalUnits === 0n && count != null && count > 0
  const status = Number(row.status) === ST.DRAFT
    ? ST.DRAFT
    : (realBalance === 0n && (totalUnits > 0n || zeroCleared) ? ST.SETTLED : ST.CONFIRMED)
  return { ...row, total_amount: moneyText(totalUnits), settled_amount: moneyText(paidUnits), balance: moneyText(realBalance), status }
}

/**
 * 按下属明细的实际核销情况重算对账单金额与状态。
 * 每次核销后调用；调用方已在事务内并锁好对账单行。
 */
async function refreshSettlement(conn, statementId, { currentRead = false, exactMoney = false, cashOnly = false } = {}) {
  if (cashOnly) { currentRead = true; exactMoney = true }
  let agg
  if (currentRead) {
    // 退货调用方已按对账单→账款锁序取得成员门；直接当前读完整事实行，避免旧RR聚合。
    const [rows] = await conn.query(
      `SELECT r.total_amount, r.paid_amount, r.balance
       FROM reconciliation_statement_items i
       JOIN payment_records r ON r.id = i.record_id
       WHERE i.statement_id = ? ORDER BY r.id FOR SHARE`,
      [statementId],
    )
    if (cashOnly) for (const row of rows) for (const field of ['total_amount', 'paid_amount', 'balance']) storedCashCents(row[field], `原对账成员${field}`)
    const sum = rows.reduce((values, row) => ({ total: values.total + moneyUnits(row.total_amount), paid: values.paid + moneyUnits(row.paid_amount) }), { total: 0n, paid: 0n })
    // Preserve the original DECIMAL4 facts, including genuine historical subcents.
    agg = exactMoney
      ? { ...sum, itemCount: rows.length }
      : { total: moneyText(sum.total), paid: moneyText(sum.paid), itemCount: rows.length }
  } else {
    const [[row]] = await conn.query(
      `SELECT COALESCE(SUM(r.total_amount),0) AS total,
              COALESCE(SUM(r.paid_amount),0)  AS paid,
              COUNT(i.record_id)              AS itemCount
         FROM reconciliation_statement_items i
         JOIN payment_records r ON r.id = i.record_id
        WHERE i.statement_id = ?`,
      [statementId],
    )
    agg = row
  }
  // F2-only four-place projection; default and existing currentRead callers keep their DTO.
  if (currentRead && exactMoney) {
    const total = agg.total, paid = agg.paid < total ? agg.paid : total
    const balance = total > paid ? total - paid : 0n
    const [[cur]] = await conn.query('SELECT status FROM reconciliation_statements WHERE id=? FOR SHARE', [statementId])
    const zeroCleared = total === 0n && Number(agg.itemCount || 0) > 0
    const status = Number(cur.status) === ST.DRAFT ? ST.DRAFT : (balance === 0n && (total > 0n || zeroCleared) ? ST.SETTLED : ST.CONFIRMED)
    const shaped = { total: moneyText(total), paid: moneyText(paid), balance: moneyText(balance), status }
    await conn.query('UPDATE reconciliation_statements SET total_amount=?,settled_amount=?,balance=?,status=? WHERE id=?',
      [shaped.total, shaped.paid, shaped.balance, status, statementId])
    return shaped
  }
  const [[cur]] = await conn.query(currentRead
    ? 'SELECT status FROM reconciliation_statements WHERE id=? FOR SHARE'
    : 'SELECT status FROM reconciliation_statements WHERE id=?', [statementId])
  // 只有已确认的单据会因核销完而进入终态；草稿单不因为下属账款被别处核销就自动完成
  const shaped = realShaped(cur, agg)
  await conn.query(
    'UPDATE reconciliation_statements SET total_amount=?,settled_amount=?,balance=?,status=? WHERE id=?',
    [shaped.total_amount, shaped.settled_amount, shaped.balance, shaped.status, statementId],
  )
  return { total: Number(shaped.total_amount), paid: Number(shaped.settled_amount), balance: Number(shaped.balance), status: shaped.status }
}

/** 某往来方在期间内、尚未进过任何对账单的月结账款 */
async function listCandidates({ type, partyName, partyId = null, startDate, endDate }, conn = pool) {
  const side = Number(type)
  if (![1, 2].includes(side) || (partyId != null && (!/^[1-9]\d*$/.test(String(partyId)) || !Number.isSafeInteger(Number(partyId))))) {
    throw new AppError('请核对往来方向与单位编号', 400)
  }
  if (partyId == null) {
    if (!partyName) throw new AppError('请先选择往来方', 400)
    const [matches] = await conn.query(
      'SELECT DISTINCT party_id FROM party_identity_names WHERE type=? AND BINARY party_name=BINARY ? AND party_id IS NOT NULL LIMIT 2',
      [side, partyName],
    )
    if (matches.length > 1) throw new AppError('同名往来单位不止一个，请选定单位编号后查询', 409, 'STATEMENT_PARTY_AMBIGUOUS')
    partyId = matches[0]?.party_id ?? null
  }
  const owner = 'COALESCE(pr.party_id, CASE WHEN pr.type=2 THEN so.customer_id ELSE po.supplier_id END)'
  const conds = [
    'pr.type = ?',
    partyId == null ? `${owner} IS NULL AND BINARY pr.party_name=BINARY ?` : `${owner}=?`,
    'pr.settlement_type = ?',
    'pr.status <> 3',
    'pr.balance > 0',
    'i.id IS NULL',
  ]
  const params = [side, partyId == null ? partyName : Number(partyId), SETTLEMENT_TYPE.MONTHLY]
  if (startDate) { conds.push('pr.created_at >= ?'); params.push(`${startDate} 00:00:00`) }
  if (endDate) { conds.push('pr.created_at < DATE_ADD(?, INTERVAL 1 DAY)'); params.push(endDate) }
  const [rows] = await conn.query(
    `SELECT pr.id, pr.party_name, ${owner} AS party_id, pr.order_no, pr.total_amount, pr.paid_amount, pr.balance, pr.status, pr.due_date, pr.created_at
       FROM payment_records pr
       LEFT JOIN sale_orders so ON pr.type=2 AND so.id=pr.order_id
       LEFT JOIN purchase_orders po ON pr.type=1 AND po.id=pr.order_id
       LEFT JOIN reconciliation_statement_items i ON i.record_id = pr.id
      WHERE ${conds.join(' AND ')}
      ORDER BY pr.created_at ASC`,
    params,
  )
  return rows.map(r => ({
    id: Number(r.id),
    partyId: r.party_id == null ? null : Number(r.party_id),
    partyName: r.party_name,
    orderNo: r.order_no,
    totalAmount: Number(r.total_amount),
    paidAmount: Number(r.paid_amount),
    balance: Number(r.balance),
    status: Number(r.status),
    dueDate: r.due_date,
    createdAt: r.created_at,
  }))
}

// 与核销共用账款归属规则。名称是快照，改名后可能被另一家单位复用。
async function resolveStatementPartyId(conn, { type, partyId, recordIds, requireAll = false }) {
  const { recordParties, statementPartyMismatch } = require('./party-identity')
  const owners = new Set(await recordParties(conn, recordIds, type, { requireAll }))
  if (owners.size !== 1 || (partyId != null && !owners.has(Number(partyId)))) {
    throw statementPartyMismatch()
  }
  // 全为未归属的旧账仍可按原名称单独对账，不能借同名或指定编号挂到已知单位。
  return owners.values().next().value
}

async function create({ type, partyId = null, partyName, periodStart, periodEnd, recordIds = [], remark }, operator) {
  if (!recordIds.length) throw new AppError('请至少选择一笔账款', 400)
  const sortedIds = [...new Set(recordIds.map(Number))].sort((a, b) => a - b)
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const resolvedPartyId = await resolveStatementPartyId(conn, { type, partyId, recordIds: sortedIds })
    const prefix = Number(type) === 1 ? 'SP' : 'SC'
    const statementNo = await generateDailyCode(conn, prefix, 'reconciliation_statements', 'statement_no')
    const [r] = await conn.query(
      `INSERT INTO reconciliation_statements
         (statement_no,type,party_id,party_name,period_start,period_end,status,remark,operator_id,operator_name)
       VALUES (?,?,?,?,?,?,1,?,?,?)`,
      [statementNo, Number(type), resolvedPartyId, partyName, periodStart || null, periodEnd || null,
       remark || null, operator.operatorId, operator.operatorName],
    )
    const statementId = r.insertId

    for (const recordId of sortedIds) {
      const [[rec]] = await conn.query('SELECT * FROM payment_records WHERE id=? FOR UPDATE', [Number(recordId)])
      if (!rec) throw new AppError(`账款 ${recordId} 不存在`, 404)
      if (Number(rec.type) !== Number(type)) throw new AppError(`${rec.order_no} 与本对账单类型不符`, 400)
      if (rec.party_name !== partyName) {
        // 跨改名前后的快照必须再次核实锁内归属与档案名称，不能因同名扩大可选范围。
        const { recordParties } = require('./party-identity')
        const [owner] = await recordParties(conn, [rec.id], type)
        const table = Number(type) === 2 ? 'sale_customers' : 'supply_suppliers'
        const [[party]] = resolvedPartyId && owner === resolvedPartyId
          ? await conn.query(`SELECT name FROM ${table} WHERE id=? AND deleted_at IS NULL FOR SHARE`, [owner])
          : [[]]
        if (!party || party.name !== partyName) throw new AppError(`${rec.order_no} 属于「${rec.party_name}」，与本单往来方不一致`, 400)
      }
      if (Number(rec.settlement_type) !== SETTLEMENT_TYPE.MONTHLY) {
        throw new AppError(`${rec.order_no} 不是月结账款，请在账款页逐笔处理`, 400)
      }
      try {
        await conn.query(
          `INSERT INTO reconciliation_statement_items (statement_id,record_id,order_no,total_amount)
           VALUES (?,?,?,?)`,
          [statementId, rec.id, rec.order_no, rec.total_amount],
        )
      } catch (e) {
        if (e?.code === 'ER_DUP_ENTRY') throw new AppError(`${rec.order_no} 已在其它对账单中，不能重复对账`, 409)
        throw e
      }
    }

    // 归属与编号读取可能已建立旧快照，汇总必须与锁内实际账款一致。
    await refreshSettlement(conn, statementId, { currentRead: true })
    await conn.commit()
    return { id: statementId, statementNo }
  } catch (error) {
    await conn.rollback()
    throw error
  } finally {
    conn.release()
  }
}

/** 确认锁定：锁定后明细不可增删，可导出发对方、可核销 */
async function confirm(id, operator) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const [[st]] = await conn.query('SELECT * FROM reconciliation_statements WHERE id=? AND deleted_at IS NULL FOR UPDATE', [id])
    if (!st) throw new AppError('对账单不存在', 404)
    if (Number(st.status) !== ST.DRAFT) throw new AppError('只有草稿状态的对账单可以确认', 409)
    // 已锁单头，确认前按现有成员复核归属，兼容抬头未记录编号的历史单。
    const [members] = await conn.query(
      'SELECT record_id FROM reconciliation_statement_items WHERE statement_id=? ORDER BY record_id FOR SHARE', [id],
    )
    if (members.length) {
      await resolveStatementPartyId(conn, {
        type: st.type, partyId: st.party_id, recordIds: members.map(row => row.record_id), requireAll: true,
      })
    }
    await conn.query(
      'UPDATE reconciliation_statements SET status=?,confirmed_by=?,confirmed_by_name=?,confirmed_at=NOW() WHERE id=?',
      [ST.CONFIRMED, operator.operatorId, operator.operatorName, id],
    )
    await refreshSettlement(conn, id, { currentRead: true })
    const [[after]] = await conn.query('SELECT status FROM reconciliation_statements WHERE id=?', [id])
    await conn.commit()
    return { id: Number(id), status: Number(after?.status ?? ST.CONFIRMED) }
  } catch (error) {
    await conn.rollback()
    throw error
  } finally {
    conn.release()
  }
}

/**
 * 解锁回草稿。业务上允许改已确认的单，但**已核销过的不能解锁**——
 * 否则改完明细后已收的钱对不上任何账款。
 */
async function unlock(id) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const [[st]] = await conn.query('SELECT * FROM reconciliation_statements WHERE id=? AND deleted_at IS NULL FOR UPDATE', [id])
    if (!st) throw new AppError('对账单不存在', 404)
    if (Number(st.status) === ST.DRAFT) throw new AppError('该对账单已是草稿状态', 400)
    const [[live]] = await conn.query(
      `SELECT COALESCE(SUM(pr.paid_amount), 0) AS live_settled
         FROM reconciliation_statement_items rsi
         JOIN payment_records pr ON pr.id = rsi.record_id
        WHERE rsi.statement_id = ?
        FOR SHARE`,
      [id],
    )
    if (Number(st.settled_amount) > 1e-6 || Number(live?.live_settled || 0) > 1e-6) {
      throw new AppError('该对账单已有核销记录，不能解锁；如需调整请先冲销已核销金额', 409)
    }
    await conn.query(
      'UPDATE reconciliation_statements SET status=?,confirmed_by=NULL,confirmed_by_name=NULL,confirmed_at=NULL WHERE id=?',
      [ST.DRAFT, id],
    )
    await conn.commit()
    return { id: Number(id), status: ST.DRAFT }
  } catch (error) {
    await conn.rollback()
    throw error
  } finally {
    conn.release()
  }
}

/** 移除明细（仅草稿态）；账款回到「未对账」池 */
async function removeItem(id, recordId) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const [[st]] = await conn.query('SELECT * FROM reconciliation_statements WHERE id=? AND deleted_at IS NULL FOR UPDATE', [id])
    if (!st) throw new AppError('对账单不存在', 404)
    if (Number(st.status) !== ST.DRAFT) throw new AppError('已确认的对账单不能改明细，请先解锁', 409)
    await conn.query('DELETE FROM reconciliation_statement_items WHERE statement_id=? AND record_id=?', [id, Number(recordId)])
    await refreshSettlement(conn, id)
    await conn.commit()
    return { id: Number(id) }
  } catch (error) {
    await conn.rollback()
    throw error
  } finally {
    conn.release()
  }
}

/** 向草稿对账单追加明细（锁序：reconciliation_statements → payment_records） */
async function addItems(id, recordIds = []) {
  const sortedIds = [...new Set(recordIds.map(Number).filter(n => Number.isSafeInteger(n) && n > 0))].sort((a, b) => a - b)
  if (!sortedIds.length) throw new AppError('请至少选择一笔账款', 400)
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const [[st]] = await conn.query('SELECT * FROM reconciliation_statements WHERE id=? AND deleted_at IS NULL FOR UPDATE', [id])
    if (!st) throw new AppError('对账单不存在', 404)
    if (Number(st.status) !== ST.DRAFT) throw new AppError('只有草稿状态的对账单可添加明细，请先解锁', 409)
    // 旧草稿可能没有抬头 ID，连同已有成员一起核对，不自动改写旧归属。
    const [existing] = await conn.query('SELECT record_id FROM reconciliation_statement_items WHERE statement_id=?', [st.id])
    await resolveStatementPartyId(conn, {
      type: st.type, partyId: st.party_id, recordIds: [...existing.map(row => row.record_id), ...sortedIds],
    })
    for (const recordId of sortedIds) {
      const [[rec]] = await conn.query('SELECT * FROM payment_records WHERE id=? FOR UPDATE', [recordId])
      if (!rec) throw new AppError(`账款 ${recordId} 不存在`, 404)
      if (Number(rec.type) !== Number(st.type)) throw new AppError(`${rec.order_no} 与本对账单类型不符`, 400)
      if (rec.party_name !== st.party_name) {
        throw new AppError(`${rec.order_no} 属于「${rec.party_name}」，与本单往来方不一致`, 400)
      }
      if (Number(rec.settlement_type) !== SETTLEMENT_TYPE.MONTHLY) {
        throw new AppError(`${rec.order_no} 不是月结账款，请在账款页逐笔处理`, 400)
      }
      try {
        await conn.query(
          `INSERT INTO reconciliation_statement_items (statement_id,record_id,order_no,total_amount)
           VALUES (?,?,?,?)`,
          [st.id, rec.id, rec.order_no, rec.total_amount],
        )
      } catch (e) {
        if (e?.code === 'ER_DUP_ENTRY') throw new AppError(`${rec.order_no} 已在对账单中，不能重复加入`, 409)
        throw e
      }
    }
    const summary = await refreshSettlement(conn, id, { currentRead: true })
    await conn.commit()
    return { id: Number(id), addedCount: sortedIds.length, ...summary }
  } catch (error) {
    await conn.rollback()
    throw error
  } finally {
    conn.release()
  }
}

/** 删除草稿对账单（仅草稿态且无已核销金额；释放其下明细回到未对账池） */
async function removeStatement(id) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const [[st]] = await conn.query('SELECT * FROM reconciliation_statements WHERE id=? AND deleted_at IS NULL FOR UPDATE', [id])
    if (!st) throw new AppError('对账单不存在', 404)
    if (Number(st.status) !== ST.DRAFT) throw new AppError('只有草稿状态的对账单可删除，请先解锁', 409)
    const [[live]] = await conn.query(
      `SELECT COALESCE(SUM(pr.paid_amount), 0) AS live_settled
         FROM reconciliation_statement_items rsi
         JOIN payment_records pr ON pr.id = rsi.record_id
        WHERE rsi.statement_id = ? FOR SHARE`,
      [id],
    )
    if (Number(st.settled_amount) > 1e-6 || Number(live?.live_settled || 0) > 1e-6) {
      throw new AppError('该对账单下属明细已有核销记录，不能删除', 409)
    }
    await conn.query('DELETE FROM reconciliation_statement_items WHERE statement_id=?', [id])
    await conn.query('UPDATE reconciliation_statements SET deleted_at=NOW() WHERE id=?', [id])
    await conn.commit()
    return { id: Number(id) }
  } catch (error) {
    await conn.rollback()
    throw error
  } finally {
    conn.release()
  }
}

async function findAll({
  page = 1, pageSize = 20, type = '', status = '', keyword = '',
  statementNo = '', partyName = '', customerId = null, partyId = null, recordId = null,
  startDate = '', endDate = '', minAmount = '', maxAmount = '',
} = {}, conn = pool) {
  const { page: p, pageSize: ps, offset } = normalizePagination({ page, pageSize })
  const conds = ['s.deleted_at IS NULL']
  const params = []
  const scope = parsePartyScope(type, partyId)
  if (scope.type) { conds.push('s.type=?'); params.push(scope.type) }
  if (recordId != null) {
    const id = positiveId(recordId, '账款编号')
    conds.push('EXISTS(SELECT 1 FROM reconciliation_statement_items i WHERE i.statement_id=s.id AND i.record_id=?)')
    params.push(id)
  }
  if (customerId != null) {
    const id = positiveId(customerId, '客户编号')
    // 优先使用落库的 party_id（涵盖手工应收/调整单），历史 party_id 为空时回退到来源销售单客户 ID。
    conds.push(`s.type=2 AND (s.party_id=? OR (s.party_id IS NULL AND EXISTS (
      SELECT 1 FROM reconciliation_statement_items ci
      JOIN payment_records cp ON cp.id=ci.record_id AND cp.type=2
      JOIN sale_orders co ON co.id=cp.order_id
      WHERE ci.statement_id=s.id AND co.customer_id=?
    ) AND NOT EXISTS (
      SELECT 1 FROM reconciliation_statement_items ci
      LEFT JOIN payment_records cp ON cp.id=ci.record_id AND cp.type=2
      LEFT JOIN sale_orders co ON co.id=cp.order_id
      WHERE ci.statement_id=s.id AND (co.customer_id IS NULL OR co.customer_id<>?)
    )))`)
    params.push(id, id, id)
  }
  if (scope.partyId != null) {
    const { partyId: id, type: side } = scope
    const table = side === 2 ? 'sale_orders' : 'purchase_orders'
    const column = side === 2 ? 'customer_id' : 'supplier_id'
    conds.push(`(s.party_id=? OR (s.party_id IS NULL AND EXISTS(SELECT 1 FROM reconciliation_statement_items ci
      JOIN payment_records cp ON cp.id=ci.record_id AND cp.type=?
      JOIN ${table} co ON co.id=cp.order_id WHERE ci.statement_id=s.id AND co.${column}=?)
      AND NOT EXISTS(SELECT 1 FROM reconciliation_statement_items ci
      LEFT JOIN payment_records cp ON cp.id=ci.record_id AND cp.type=?
      LEFT JOIN ${table} co ON co.id=cp.order_id WHERE ci.statement_id=s.id AND (co.${column} IS NULL OR co.${column}<>?))))`)
    params.push(id, side, id, side, id)
  }
  const filterLiveStatus = [ST.CONFIRMED, ST.SETTLED].includes(Number(status))
  if (filterLiveStatus) {
    // 草稿保持草稿，其余按有效明细实时核对，不能按可能滞后的单头状态分页。
    conds.push('s.status<>1')
  } else if (status) { conds.push('s.status=?'); params.push(Number(status)) }
  const kw = String(keyword || '').trim()
  if (kw) { conds.push('(s.statement_no LIKE ? OR s.party_name LIKE ?)'); params.push(`%${kw}%`, `%${kw}%`) }
  const no = String(statementNo || '').trim()
  if (no) { conds.push('s.statement_no LIKE ?'); params.push(`%${no}%`) }
  const party = String(partyName || '').trim()
  if (party) { conds.push('s.party_name LIKE ?'); params.push(`%${party}%`) }
  if (startDate) { conds.push('s.created_at>=?'); params.push(`${startDate} 00:00:00`) }
  if (endDate === '9999-12-31') {
    conds.push('s.created_at<=?')
    params.push('9999-12-31 23:59:59.999999')
  } else if (endDate) {
    conds.push('s.created_at<DATE_ADD(?, INTERVAL 1 DAY)')
    params.push(endDate)
  }
  if (minAmount !== '' && minAmount != null) { conds.push('s.total_amount>=?'); params.push(Number(minAmount)) }
  if (maxAmount !== '' && maxAmount != null) { conds.push('s.total_amount<=?'); params.push(Number(maxAmount)) }
  const where = `WHERE ${conds.join(' AND ')}`

  // 普通查询先取本页主键，只汇总这一页的明细。按实时状态查询时，先缩小单头范围，
  // 再对有效账款汇总一次，计数和分页共享结果。金额上下限沿用单头存储额。
  const limit = 'ORDER BY s.created_at DESC, s.id DESC LIMIT ? OFFSET ?'
  const having = `HAVING CASE WHEN matched_item_count > 0 AND real_total >= 0 AND real_paid >= real_total
                              THEN 3 ELSE 2 END = ?`
  const count = filterLiveStatus
    ? 'SELECT COUNT(*) AS row_count FROM matched'
    : 'SELECT COUNT(*) AS row_count FROM scoped'
  const pageSql = filterLiveStatus ? `SELECT s.* FROM matched s ${limit}` : 'SELECT * FROM matched'
  const [result] = await conn.query(
    `WITH scoped AS (
       SELECT s.id, s.created_at FROM reconciliation_statements s ${where}
     ), candidates AS (
       SELECT s.* FROM scoped s ${filterLiveStatus ? '' : limit}
     ), matched AS (
       SELECT c.id, c.created_at, COUNT(i.record_id) AS item_count, COUNT(r.id) AS matched_item_count,
              COALESCE(SUM(r.total_amount),0) AS real_total, COALESCE(SUM(r.paid_amount),0) AS real_paid,
              SUM(CASE WHEN r.type=1 AND r.balance>0 AND COALESCE(r.confirm_status,0)<>1 THEN 1 ELSE 0 END) AS pending_payable_count
         FROM candidates c
         LEFT JOIN reconciliation_statement_items i ON i.statement_id=c.id
         LEFT JOIN payment_records r ON r.id=i.record_id
        GROUP BY c.id, c.created_at
       ${filterLiveStatus ? having : ''}
     )
     SELECT s.*, totals.row_count, items.item_count, items.matched_item_count,
            items.real_total, items.real_paid, items.pending_payable_count
       FROM (${count}) totals
       LEFT JOIN (${pageSql}) items ON 1=1
       LEFT JOIN reconciliation_statements s ON s.id=items.id
      ORDER BY items.created_at DESC, items.id DESC`,
    filterLiveStatus ? [...params, Number(status), ps, offset] : [...params, ps, offset],
  )
  const total = Number(result[0].row_count)
  const rows = result[0].id == null ? [] : result
  const list = rows.map(r => fmt(realShaped(r, { total: r.real_total, paid: r.real_paid, itemCount: r.matched_item_count })))
  return { list, pagination: { page: p, pageSize: ps, total } }
}

/** 详情：含明细（实时读账款当前余额，不用入单时的快照，便于看到已收多少） */
async function readDetail(conn, id, { trace = false, forExport = false } = {}) {
  const [[row]] = await conn.query('SELECT * FROM reconciliation_statements WHERE id=? AND deleted_at IS NULL', [id])
  if (!row) throw new AppError('对账单不存在', 404)
  const traced = trace && Number(row.type) === 2
  const [items] = await conn.query(
    `SELECT i.record_id, i.order_no, r.order_id, r.type, r.total_amount, r.paid_amount, r.balance, r.status, r.due_date, r.created_at
            ${traced ? ', r.settlement_type, r.order_no AS record_order_no, so.order_no AS source_order_no, so.customer_id' : ''}
       FROM reconciliation_statement_items i
       ${traced ? 'LEFT JOIN' : 'JOIN'} payment_records r ON r.id = i.record_id
       ${traced ? 'LEFT JOIN sale_orders so ON r.type = 2 AND so.id = r.order_id' : ''}
      WHERE i.statement_id = ?
      ORDER BY r.created_at ASC, r.id ASC${forExport ? ' LIMIT ?' : ''}`,
    forExport ? [id, EXPORT_MAX_ROWS + 1] : [id],
  )
  // 多取一行只用于判定超限，不能截断后按部分金额生成正式对账单。
  if (forExport) assertExportLimit(items.length)
  let sourceTrace
  if (traced) {
    const [entries] = await conn.query(
      `SELECT e.id, e.record_id, e.amount, e.method, e.statement_id, e.receipt_id, rr.receipt_no, rr.party_id, rr.type,
              rr.amount AS receipt_amount, rr.settled_amount AS receipt_settled, rr.balance AS receipt_balance
         FROM reconciliation_statement_items i
         JOIN payment_entries e ON e.record_id = i.record_id
         LEFT JOIN payment_receipts rr ON rr.id = e.receipt_id AND rr.deleted_at IS NULL
        WHERE i.statement_id = ? ORDER BY e.id ASC`, [id],
    )
    sourceTrace = {
      projection: { totalAmount: Number(row.total_amount), settledAmount: Number(row.settled_amount), balance: Number(row.balance), status: Number(row.status) },
      entries: entries.map(e => ({
        entryId: Number(e.id), recordId: Number(e.record_id), amount: Number(e.amount), method: e.method,
        statementId: e.statement_id == null ? null : Number(e.statement_id),
        receiptId: e.receipt_id == null ? null : Number(e.receipt_id), receiptNo: e.receipt_no ?? null,
        receiptPartyId: e.party_id == null ? null : Number(e.party_id), receiptType: e.type == null ? null : Number(e.type),
        receiptAmount: e.receipt_amount == null ? null : Number(e.receipt_amount),
        receiptSettledAmount: e.receipt_settled == null ? null : Number(e.receipt_settled),
        receiptBalance: e.receipt_balance == null ? null : Number(e.receipt_balance),
      })),
    }
  }
  // 抬头金额与状态改走实时口径，和上面的明细、列表、导出四处同源（修复前抬头读存储投影，
  // 会与自身明细对不上：明细显示已收 100，抬头却还写未核销）
  const realTotal = items.reduce((a, x) => a + moneyUnits(x.total_amount ?? 0), 0n)
  const realPaid = items.reduce((a, x) => a + moneyUnits(x.paid_amount ?? 0), 0n)
  const matchedItemCount = items.filter(x => x.total_amount != null).length
  return {
    ...fmt(realShaped(row, { total: moneyText(realTotal), paid: moneyText(realPaid), itemCount: matchedItemCount })),
    items: items.map(x => ({
      recordId: Number(x.record_id),
      orderId: x.order_id == null ? null : Number(x.order_id),
      type: Number(x.type),
      orderNo: x.order_no,
      totalAmount: Number(x.total_amount),
      paidAmount: Number(x.paid_amount),
      balance: Number(x.balance),
      status: Number(x.status),
      dueDate: x.due_date,
      createdAt: x.created_at,
      ...(traced ? {
        sourceOrderNo: x.source_order_no === x.record_order_no ? x.source_order_no : null,
        customerId: x.customer_id == null ? null : Number(x.customer_id), settlementType: Number(x.settlement_type),
      } : {}),
    })),
    ...(traced ? { trace: sourceTrace } : {}),
  }
}

async function findById(id, { trace = false, forExport = false } = {}) {
  return withExportSnapshot(pool, conn => readDetail(conn, id, { trace, forExport }))
}

module.exports = { membershipChanged, assertRecordMembership, lockStatementRecord, listCandidates, create, confirm, unlock, removeItem, addItems, removeStatement, findAll, findById, refreshSettlement, ST }
