const { normalizePagination } = require('../../utils/pagination')
const { pool } = require('../../config/db')
const { cashCents, storedCashCents, cashText } = require('../../utils/cashMoney')
const { beijingTodayYmd } = require('../../utils/backendTime')
const AppError = require('../../utils/AppError')
const { generateDailyCode } = require('../../utils/codeGenerator')
const { SETTLEMENT_TYPE, buildDueDateSql } = require('../../constants/settlementType')

// 运费应付的借方科目（业务方 2026-09-26 确认：销售费用-运费）。
// 写进账款行而非留给凭证引擎按来源推断，是为了让财务在账款页直接看到这笔应付记在哪个科目，
// 也让勾稽的「未入账应付」能凭 debit_account_code 一眼分出「已分类待生成凭证」与「历史未分类需人工处理」。
const FREIGHT_DEBIT_ACCOUNT = '6601'

/**
 * 运费对账（文档 06 · Phase 4）。
 *
 * 铁律：
 *  - 只有 freight_type=1 寄付（我方付）才计入应付；到付/第三方付不产生应付（否则虚增应付）。
 *    无法核实运单的账单留在待核对，不凭账单录入推定付款方式。
 *  - 承运商月结汇总单以 payment_record_id 关联应付；账款的 order_id 留空。
 *    settlement_type 用月结、confirm_status=0 待财务确认。
 *  - 全量重算幂等：同承运商同账期反复生成，按当前所有合格账单 SUM 覆盖，不重复计账。
 */
const VERIFIED_WAYBILL_JOIN = `LEFT JOIN logistics_waybills w ON w.id = b.waybill_id
  AND w.carrier_id = b.carrier_id AND w.status <> 5
  AND (w.tracking_no = b.tracking_no OR JSON_CONTAINS(w.tracking_numbers, JSON_QUOTE(b.tracking_no)))`

function fmtBill(r) {
  return {
    id: r.id,
    carrierId: r.carrier_id,
    carrierName: r.carrier_name || null,
    waybillId: r.waybill_id,
    trackingNo: r.tracking_no || null,
    billPeriod: r.bill_period || null,
    actualFreight: Number(r.actual_freight),
    weight: r.weight != null ? Number(r.weight) : null,
    freightType: r.freight_type != null ? Number(r.freight_type) : null,
    settlementId: r.settlement_id,
    reconciled: !!r.reconciled,
    source: r.source || null,
    createdAt: r.created_at,
  }
}

function fmtSettlement(r) {
  return {
    id: r.id,
    settlementNo: r.settlement_no,
    carrierId: r.carrier_id,
    carrierName: r.carrier_name || null,
    billPeriod: r.bill_period,
    totalFreight: Number(r.total_freight),
    billCount: Number(r.bill_count),
    status: Number(r.status),
    statusLabel: Number(r.status) === 2 ? '已生成应付' : '草稿',
    statusTone: Number(r.status) === 2 ? 'success' : 'draft',
    paymentRecordId: r.payment_record_id,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

// ─── 运费账单明细（人工录入 / 平台回传）─────────────────────────────────────────
async function listFreightBills({ page = 1, pageSize = 20, carrierId = null, billPeriod = '', reconciled = null } = {}) {
  if (![page, pageSize].every(v => Number.isSafeInteger(Number(v)) && Number(v) > 0)) throw new AppError('分页参数无效', 400)
  const pagination = normalizePagination({ page, pageSize })
  if (!Number.isSafeInteger(pagination.offset)) throw new AppError('分页参数无效', 400)
  page = pagination.page
  pageSize = pagination.pageSize
  const where = ['1=1']
  const params = []
  if (carrierId) { where.push('b.carrier_id = ?'); params.push(Number(carrierId)) }
  if (billPeriod) { where.push('b.bill_period = ?'); params.push(billPeriod) }
  if (reconciled != null && reconciled !== '') { where.push('b.reconciled = ?'); params.push(reconciled ? 1 : 0) }
  const whereSql = `WHERE ${where.join(' AND ')}`
  const { offset } = pagination
  const [rows] = await pool.query(
    `SELECT b.*, c.name AS carrier_name, w.freight_type
     FROM logistics_freight_bills b
     LEFT JOIN carriers c ON c.id = b.carrier_id
     ${VERIFIED_WAYBILL_JOIN}
     ${whereSql} ORDER BY b.id DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, offset],
  )
  const [[{ total }]] = await pool.query(
    `SELECT COUNT(*) AS total FROM logistics_freight_bills b ${whereSql}`, params,
  )
  return { list: rows.map(fmtBill), pagination: { page, pageSize, total } }
}

/**
 * 录入一条运费账单。tracking_no 若能命中运单则自动关联 waybill_id（拿到 freight_type）。
 * uk_bill(carrier_id, tracking_no) 幂等：重复录同一单更新金额。
 */
async function createFreightBill({ carrierId, trackingNo, waybillId = null, billPeriod = null, actualFreight, weight = null, source = 'import' }) {
  const cid = Number(carrierId)
  if (!Number.isFinite(cid) || cid <= 0) throw new AppError('承运商不能为空', 400)
  const tn = String(trackingNo || '').trim()
  if (!tn) throw new AppError('快递单号不能为空', 400)
  const freight = cashCents(actualFreight,{label:'运费'})
  if (freight < 0n) throw new AppError('运费金额非法', 400)

  const explicitId = waybillId == null ? null : Number(waybillId)
  if (explicitId != null && (!Number.isSafeInteger(explicitId) || explicitId <= 0)) throw new AppError('运单无效', 400)
  const period = billPeriod || beijingTodayYmd().slice(0,7)
  assertBillPeriod(period)
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    // 代表号和母子单号都参与匹配。同承运商出现多条候选且未显式指定时留待核对。
    const [candidates] = await conn.query(
      `SELECT id FROM logistics_waybills
        WHERE carrier_id = ? AND status <> 5
          AND (tracking_no = ? OR JSON_CONTAINS(tracking_numbers, JSON_QUOTE(?)))
          ${explicitId == null ? '' : 'AND id = ?'}
        ORDER BY id LIMIT 2`,
      explicitId == null ? [cid, tn, tn] : [cid, tn, tn, explicitId],
    )
    const wid = candidates.length === 1 ? candidates[0].id : null
    if (explicitId != null && wid == null) {
      throw new AppError('运单与承运商或快递单号不匹配，或运单已作废', 400, 'FREIGHT_WAYBILL_MISMATCH')
    }
    const [r] = await conn.query(
      `INSERT INTO logistics_freight_bills
         (carrier_id, waybill_id, tracking_no, bill_period, actual_freight, weight, source)
       VALUES (?,?,?,?,?,?,?)
       ON DUPLICATE KEY UPDATE id=LAST_INSERT_ID(id)`,
      [cid,wid,tn,period,cashText(freight),weight,source],
    )
    const [[bill]] = await conn.query('SELECT * FROM logistics_freight_bills WHERE id=? FOR UPDATE',[r.insertId])
    if (bill.reconciled || bill.settlement_id != null) {
      if (storedCashCents(bill.actual_freight,'已核对运费') !== freight || bill.bill_period !== period
        || (wid != null && Number(bill.waybill_id) !== Number(wid))
        || ((weight == null) !== (bill.weight == null)) || Number(bill.weight) !== Number(weight)) {
        throw new AppError('该运费已核对，请复核原汇总单',409,'FREIGHT_BILL_RECONCILED')
      }
    } else {
      await conn.query(
        'UPDATE logistics_freight_bills SET actual_freight=?,weight=?,bill_period=?,waybill_id=COALESCE(?,waybill_id) WHERE id=?',
        [cashText(freight),weight,period,wid,bill.id])
    }
    await conn.commit()
    return {id:bill.id,billPeriod:period}
  } catch (e) { await conn.rollback(); throw e }
  finally { conn.release() }
}

function periodEndDate(billPeriod) {
  const [y, m] = String(billPeriod).split('-').map(Number)
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate()
  return `${y}-${String(m).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`
}

/** 批量导入运费账单（JSON 数组，逐条幂等 upsert） */
async function importFreightBills(bills = []) {
  if (!Array.isArray(bills) || !bills.length) throw new AppError('请提供至少一条运费账单', 400)
  if (bills.length > 500) throw new AppError('单次最多批量导入 500 条运费账单', 400)
  const results = { imported: 0, errors: [] }
  for (let i = 0; i < bills.length; i += 1) {
    try {
      await createFreightBill({ ...bills[i], source: bills[i].source || 'batch_import' })
      results.imported += 1
    } catch (err) {
      results.errors.push({ index: i + 1, trackingNo: bills[i]?.trackingNo || '', message: err.message })
    }
  }
  return results
}

// ─── 汇总生成对承运商的应付 ────────────────────────────────────────────────────
async function listSettlements({ page = 1, pageSize = 20, carrierId = null, billPeriod = '' } = {}) {
  if (![page, pageSize].every(v => Number.isSafeInteger(Number(v)) && Number(v) > 0)) throw new AppError('分页参数无效', 400)
  const pagination = normalizePagination({ page, pageSize })
  if (!Number.isSafeInteger(pagination.offset)) throw new AppError('分页参数无效', 400)
  page = pagination.page
  pageSize = pagination.pageSize
  const where = ['1=1']
  const params = []
  if (carrierId) { where.push('carrier_id = ?'); params.push(Number(carrierId)) }
  if (billPeriod) { where.push('bill_period = ?'); params.push(billPeriod) }
  const whereSql = `WHERE ${where.join(' AND ')}`
  const { offset } = pagination
  const [rows] = await pool.query(
    `SELECT * FROM logistics_freight_settlements ${whereSql} ORDER BY id DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, offset],
  )
  const [[{ total }]] = await pool.query(
    `SELECT COUNT(*) AS total FROM logistics_freight_settlements ${whereSql}`, params,
  )
  return { list: rows.map(fmtSettlement), pagination: { page, pageSize, total } }
}

function assertBillPeriod(period) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) throw new AppError('账期格式应为 YYYY-MM', 400)
}

// 未挂单据的运费应付在各账套按 created_at 投影。核实该日期涉及的所有已封存账套。
async function assertFreightPostingOpen(conn, date) {
  const period = (date instanceof Date ? beijingTodayYmd(date) : String(date)).slice(0,7).replace('-','')
  const [[closed]] = await conn.query('SELECT company_id FROM acct_periods WHERE period=? AND status=2 LIMIT 1 FOR SHARE',[period])
  if (closed) throw new AppError(`账套 ${closed.company_id} 的 ${period} 期间已结账，无法变更该笔运费应付`,409,'FINANCE_PERIOD_CLOSED')
}

/**
 * 生成/重算某承运商某账期的运费应付。全量重算幂等（按当前所有寄付账单 SUM 覆盖）。
 * @returns 生成的汇总单
 */
async function generateSettlement({ carrierId, billPeriod }, { createdBy = null } = {}) {
  const cid = Number(carrierId)
  const period = String(billPeriod || '').trim()
  if (!Number.isFinite(cid) || cid <= 0) throw new AppError('承运商不能为空', 400)
  assertBillPeriod(period)

  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    // 先锁住会读取共享应付来源的账套，再锁承运商、成员与应付；期间状态不可在本事务中途改变。
    await conn.query('SELECT id FROM acct_companies ORDER BY id FOR SHARE')
    const [[carrier]] = await conn.query('SELECT id, name FROM carriers WHERE id = ? AND deleted_at IS NULL FOR UPDATE', [cid])
    if (!carrier) throw new AppError('承运商不存在', 404)

    // 先核已归入本汇总单的记录。历史成员失去寄付证据时阻止重算，保留既有账款待核。
    let [[settlement]] = await conn.query(
      'SELECT * FROM logistics_freight_settlements WHERE carrier_id = ? AND bill_period = ? FOR UPDATE',
      [cid, period],
    )
    if (settlement) {
      const [[unverified]] = await conn.query(
        `SELECT b.id FROM logistics_freight_bills b
         ${VERIFIED_WAYBILL_JOIN}
         WHERE b.settlement_id = ?
           AND (b.carrier_id <> ? OR b.bill_period <> ? OR w.freight_type IS NULL OR w.freight_type <> 1)
         LIMIT 1 FOR UPDATE`,
        [settlement.id, cid, period],
      )
      if (unverified) throw new AppError('原汇总含待核对账单，请先核对寄付运单，原应付未重算', 409, 'FREIGHT_SETTLEMENT_REVIEW_REQUIRED')
    }
    const [bills] = await conn.query(
      `SELECT b.id, b.actual_freight
       FROM logistics_freight_bills b
       ${VERIFIED_WAYBILL_JOIN}
       WHERE b.carrier_id = ? AND b.bill_period = ?
         AND w.freight_type = 1 AND (b.settlement_id IS NULL OR b.settlement_id = ?)
       FOR UPDATE`,
      [cid, period, settlement?.id ?? null],
    )
    if (!bills.length) throw new AppError('该账期没有已核实的寄付运单，待核对账单暂不生成应付', 400, 'FREIGHT_NO_ELIGIBLE_BILLS')
    const totalCents = bills.reduce((sum, bill) => sum + storedCashCents(bill.actual_freight,'原运费账单'), 0n)
    const total = cashText(totalCents)
    const billIds = bills.map(b => b.id)

    // 汇总单头 upsert（uk_carrier_period）。先确保有 id 承接 payment_records.order_id。
    if (!settlement) {
      const settlementNo = await generateDailyCode(conn, 'FS', 'logistics_freight_settlements', 'settlement_no')
      const [ins] = await conn.query(
        `INSERT INTO logistics_freight_settlements
           (settlement_no, carrier_id, carrier_name, bill_period, total_freight, bill_count, status, created_by)
         VALUES (?,?,?,?,?,?,1,?)`,
        [settlementNo, cid, carrier.name, period, total, billIds.length, createdBy],
      )
      ;[[settlement]] = await conn.query('SELECT * FROM logistics_freight_settlements WHERE id = ?', [ins.insertId])
    } else {
      await conn.query(
        'UPDATE logistics_freight_settlements SET total_freight = ?, bill_count = ? WHERE id = ?',
        [total, billIds.length, settlement.id],
      )
    }

    // 应付（承运商月结，月结 30 天，confirm_status=0 待财务确认）。
    // ⚠️ order_id 必须写 NULL：payment_records 的 UNIQUE(type,order_id) 里 type=1 的 order_id
    //    语义是采购单 id（inbound-tasks.settle.js）。运费若拿 settlement.id 当 order_id，会与采购单
    //    id 撞车、ON DUPLICATE 误改真实采购应付。手工/非单据应付一律 order_id=NULL（多个 NULL 不冲突，
    //    见 payments.service.js:130 与迁移 145），幂等改由 settlement.payment_record_id 承接（按 id 定位重算）。
    const due = buildDueDateSql(SETTLEMENT_TYPE.MONTHLY, 30, null)
    const bizDate = periodEndDate(period)
    let paymentRecordId = settlement.payment_record_id || null
    let linkedStmtIds = []
    if (paymentRecordId) {
      const [stmtRows] = await conn.query(
        'SELECT DISTINCT statement_id FROM reconciliation_statement_items WHERE record_id = ? ORDER BY statement_id',
        [paymentRecordId],
      )
      linkedStmtIds = stmtRows.map(s => Number(s.statement_id))
      for (const sid of linkedStmtIds) {
        await conn.query('SELECT id FROM reconciliation_statements WHERE id = ? FOR UPDATE', [sid])
      }
      const [[old]] = await conn.query('SELECT total_amount,paid_amount,COALESCE(business_date, created_at) AS post_date FROM payment_records WHERE id = ? FOR UPDATE', [paymentRecordId])
      if (old) {
        const paid = storedCashCents(old.paid_amount,'运费应付已付额')
        if (totalCents < paid) throw new AppError('新汇总金额低于已付运费，请先核对账款',409,'FREIGHT_TOTAL_BELOW_PAID')
        if (storedCashCents(old.total_amount,'原运费应付') !== totalCents) {
          await assertFreightPostingOpen(conn, old.post_date)
          await conn.query(
            'UPDATE payment_records SET total_amount=?,balance=?,confirm_status=0,status=?,business_date=COALESCE(business_date,?) WHERE id=?',
            [total,cashText(totalCents-paid),paid===totalCents ? 3 : paid>0n ? 2 : 1,bizDate,paymentRecordId])
        }
      } else {
        paymentRecordId = null // 应付记录被删，重建
      }
    }
    if (!paymentRecordId && totalCents > 0n) {
      await assertFreightPostingOpen(conn, bizDate)
      const [ins] = await conn.query(
        `INSERT INTO payment_records
           (type, order_id, order_no, party_name, total_amount, paid_amount, balance, status, confirm_status, settlement_type, due_date, business_date, debit_account_code, created_at)
         VALUES (1, NULL, ?, ?, ?, 0, ?, 1, 0, ?, ${due.expr}, ?, ?, NOW())`,
        [settlement.settlement_no, carrier.name, total, total, SETTLEMENT_TYPE.MONTHLY, ...due.params, bizDate, FREIGHT_DEBIT_ACCOUNT],
      )
      paymentRecordId = ins.insertId
    }
    if (linkedStmtIds.length) {
      const statementSvc = require('../payments/reconciliation-statements.service')
      for (const sid of linkedStmtIds) {
        await statementSvc.refreshSettlement(conn, sid, { cashOnly: true })
      }
    }

    await conn.query(
      'UPDATE logistics_freight_settlements SET status = 2, payment_record_id = ? WHERE id = ?',
      [paymentRecordId, settlement.id],
    )
    await conn.query(
      `UPDATE logistics_freight_bills SET reconciled = 1, settlement_id = ? WHERE id IN (?)`,
      [settlement.id, billIds],
    )
    await conn.commit()

    const [[out]] = await pool.query('SELECT * FROM logistics_freight_settlements WHERE id = ?', [settlement.id])
    return fmtSettlement(out)
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

module.exports = {
  listFreightBills,
  createFreightBill,
  importFreightBills,
  listSettlements,
  generateSettlement,
}
