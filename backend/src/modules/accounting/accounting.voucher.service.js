/**
 * 会计凭证 Service（文档 10 · Phase 1）
 * 凭证列表/详情、生成本期凭证（调 voucher-engine）、手工凭证、冲销、导出、勾稽对账。
 * 所有生成/写操作在事务内；引擎只读业务表只写 acct_*。
 */
const { pool } = require('../../config/db')
const AppError = require('../../utils/AppError')
const logger = require('../../utils/logger')
const engine = require('./voucher-engine')
const { assertPeriodOpen } = require('./accounting.period.service')
const { SOURCE_TYPES } = require('../../constants/voucherSource')
const { lockAccountingCompany } = require('./accounting.period-lock')

const SOURCE_TYPE_LABELS = {
  [SOURCE_TYPES.PURCHASE_SETTLE]: '采购结算',
  [SOURCE_TYPES.SALE_REVENUE]:    '销售收入',
  [SOURCE_TYPES.SALE_COGS]:       '销售成本',
  [SOURCE_TYPES.RECEIPT_IN]:      '收款',
  [SOURCE_TYPES.PAYMENT_OUT]:     '付款',
  [SOURCE_TYPES.EXPENSE_PAY]:     '费用报销',
  [SOURCE_TYPES.REFUND_PAY]:      '退款',
  [SOURCE_TYPES.SUPPLIER_REFUND_IN]: '供应商退款',
  [SOURCE_TYPES.PURCHASE_RETURN]: '采购退货',
  [SOURCE_TYPES.SALE_RETURN]:     '销售退货',
  [SOURCE_TYPES.STOCK_CHECK]:     '盘点盈亏',
  [SOURCE_TYPES.INVENTORY_DISPOSAL]: '库存报废',
  [SOURCE_TYPES.FREIGHT_SETTLE]:  '运费结算',
  [SOURCE_TYPES.MANUAL_PAYABLE]:  '手工应付',
  [SOURCE_TYPES.MANUAL_RECEIVABLE]: '手工应收',
  [SOURCE_TYPES.INPUT_VAT_CERTIFY]: '进项认证抵扣',
  [SOURCE_TYPES.INVOICE_TAX_ADJUST]: '跨期发票税额调整',
  [SOURCE_TYPES.FUND_TRANSFER]:   '内部资金互转',
  [SOURCE_TYPES.FUND_OTHER]:      '其他资金收支',
  [SOURCE_TYPES.PAYMENT_ADJUSTMENT]: '往来调整核销',
  [SOURCE_TYPES.VAT_TRANSFER]:    '月末增值税结转',
  [SOURCE_TYPES.PENDING_PROPERTY_CLOSE]: '待处理损溢结转',
  [SOURCE_TYPES.PERIOD_CLOSE]:    '期末损益结转',
  [SOURCE_TYPES.PERIOD_CLOSE_Y]:  '年末利润结转',
  [SOURCE_TYPES.ASSET_ACQUIRE]:   '固定资产购入',
  [SOURCE_TYPES.ASSET_DEPRECIATION]: '固定资产折旧',
  [SOURCE_TYPES.ASSET_DISPOSAL]:  '固定资产处置',
  [SOURCE_TYPES.SALARY_ACCRUAL]:  '工资计提',
  [SOURCE_TYPES.SOCIAL_COMPANY]:  '单位社保计提',
  [SOURCE_TYPES.SOCIAL_PERSONAL]: '个人社保代扣',
  [SOURCE_TYPES.SALARY_PAYMENT]:  '工资发放',
  [SOURCE_TYPES.MANUAL]:          '手工凭证',
}
const round2 = engine.round2

function fmtVoucher(row) {
  return {
    id: row.id,
    voucherNo: row.voucher_no,
    voucherDate: row.voucher_date,
    period: row.period,
    sourceType: row.source_type,
    sourceTypeName: SOURCE_TYPE_LABELS[row.source_type] || row.source_type,
    sourceId: row.source_id ?? null,
    sourceNo: row.source_no ?? null,
    sourceRootId: row.source_root_id ?? null,
    summary: row.summary ?? null,
    totalDebit: Number(row.total_debit),
    totalCredit: Number(row.total_credit),
    status: row.status,
    approvedBy: row.approved_by ?? null,
    approvedAt: row.approved_at ?? null,
    isReversal: row.is_reversal ? 1 : 0,
    reversedId: row.reversed_id ?? null,
    createdAt: row.created_at,
  }
}
function fmtEntry(row) {
  return {
    id: row.id,
    lineNo: row.line_no,
    accountId: row.account_id,
    accountCode: row.account_code,
    accountName: row.account_name,
    direction: row.direction,
    amount: Number(row.amount),
    summary: row.summary ?? null,
    auxType: row.aux_type ?? 0,
    auxId: row.aux_id ?? null,
    auxName: row.aux_name ?? null,
  }
}

// ─── 查询 ──────────────────────────────────────────────────────────────────

async function listVouchers({ period, sourceType, status, keyword, page = 1, pageSize = 20, companyId = 1 } = {}) {
  const where = ['company_id = ?']
  const params = [companyId]
  if (period)     { where.push('period = ?'); params.push(String(period)) }
  if (sourceType) { where.push('source_type = ?'); params.push(String(sourceType)) }
  if (status)     { where.push('status = ?'); params.push(Number(status)) }
  if (keyword)    { where.push('(voucher_no LIKE ? OR source_no LIKE ? OR summary LIKE ?)'); const k = `%${keyword}%`; params.push(k, k, k) }
  const whereSql = where.join(' AND ')

  const p = Math.max(1, Number(page) || 1)
  const ps = Math.min(200, Math.max(1, Number(pageSize) || 20))
  const [[{ total }]] = await pool.query(`SELECT COUNT(*) AS total FROM acct_vouchers WHERE ${whereSql}`, params)
  const [rows] = await pool.query(
    `SELECT * FROM acct_vouchers WHERE ${whereSql} ORDER BY voucher_date DESC, id DESC LIMIT ? OFFSET ?`,
    [...params, ps, (p - 1) * ps],
  )
  return { list: rows.map(fmtVoucher), pagination: { page: p, pageSize: ps, total: Number(total) } }
}

async function getVoucher(id, companyId = 1) {
  const [[row]] = await pool.query('SELECT * FROM acct_vouchers WHERE id = ? AND company_id = ?', [Number(id), companyId])
  if (!row) throw new AppError('凭证不存在', 404)
  const [entries] = await pool.query('SELECT * FROM acct_voucher_entries WHERE voucher_id = ? ORDER BY line_no ASC', [Number(id)])
  return { ...fmtVoucher(row), entries: entries.map(fmtEntry) }
}

// ─── 生成本期凭证 ────────────────────────────────────────────────────────────

async function generatePeriodVouchers({ period = null, userId = null, companyId = 1 } = {}) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    await lockAccountingCompany(conn, companyId)
    if (period) await assertPeriodOpen(conn, period, companyId)
    // 全量重算（未指定期间）跳过已结账期间：那些期间的账面已被锁定认可，
    // 重算去动它们等于破坏已结的账（skippedClosed 计入返回，调用方可见）
    const [closedRows] = await conn.query('SELECT period FROM acct_periods WHERE status = 2 AND company_id = ?', [companyId])
    const closedPeriods = new Set(closedRows.map(r => r.period))
    const stats = await engine.generateVouchers(conn, { period: period || null, createdBy: userId, closedPeriods, companyId })
    await conn.commit()
    return stats
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

// ─── 手工凭证 ────────────────────────────────────────────────────────────────

async function nextVoucherNo(conn, period, companyId = 1) {
  const [[row]] = await conn.query(
    `SELECT COALESCE(MAX(CAST(SUBSTRING_INDEX(voucher_no,'-',-1) AS UNSIGNED)), 0) AS mx
       FROM acct_vouchers WHERE period = ? AND company_id = ?`,
    [period, companyId],
  )
  return `记-${period}-${String((Number(row.mx) || 0) + 1).padStart(4, '0')}`
}

/**
 * 手工凭证录入。source_type='manual'、source_id=NULL（多张手工凭证 source_id 均为 NULL，
 * MySQL 唯一索引对 NULL 视为互异，不冲突）。分录科目必须是启用的明细科目，借贷必平。
 */
async function createManualVoucher({ voucherDate, summary, entries, companyId = 1 }, userId) {
  if (!Array.isArray(entries) || entries.length < 2) throw new AppError('手工凭证至少需要两条分录', 400)
  const dateStr = engine.toDateStr(voucherDate)
  const period = dateStr.slice(0, 4) + dateStr.slice(5, 7)

  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    await assertPeriodOpen(conn, period, companyId)

    // 解析科目并校验（启用的明细科目）
    const legs = []
    let debit = 0, credit = 0
    for (const e of entries) {
      const amount = round2(e.amount)
      if (!(amount > 0)) throw new AppError('分录金额必须大于 0', 400)
      const dir = Number(e.direction) === 1 ? 1 : 2
      const [[acct]] = await conn.query(
        'SELECT id, code, name, is_leaf, is_active FROM acct_accounts WHERE id = ? AND company_id = ? AND deleted_at IS NULL',
        [Number(e.accountId), companyId],
      )
      if (!acct) throw new AppError(`科目不存在（id=${e.accountId}）`, 400)
      if (!acct.is_leaf) throw new AppError(`汇总科目「${acct.code} ${acct.name}」不可直接记账`, 400)
      if (!acct.is_active) throw new AppError(`科目「${acct.code} ${acct.name}」已停用`, 400)
      if (dir === 1) debit += amount; else credit += amount
      legs.push({ acct, dir, amount, summary: e.summary || null, auxType: e.auxType ? 1 : 0, auxId: e.auxId || null, auxName: e.auxName || null })
    }
    if (round2(debit) !== round2(credit)) throw new AppError(`借贷不平：借 ${round2(debit)} ≠ 贷 ${round2(credit)}`, 400, 'ACCT_VOUCHER_UNBALANCED')

    const voucherNo = await nextVoucherNo(conn, period, companyId)
    const [r] = await conn.query(
      `INSERT INTO acct_vouchers
         (company_id, voucher_no, voucher_date, period, source_type, source_id, source_no, summary, total_debit, total_credit, status, created_by)
       VALUES (?, ?, ?, ?, 'manual', NULL, NULL, ?, ?, ?, 1, ?)`,
      [companyId, voucherNo, dateStr, period, summary || null, round2(debit), round2(credit), userId || null],
    )
    let lineNo = 0
    for (const l of legs) {
      lineNo += 1
      await conn.query(
        `INSERT INTO acct_voucher_entries
           (voucher_id, line_no, account_id, account_code, account_name, direction, amount, summary, aux_type, aux_id, aux_name)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [r.insertId, lineNo, l.acct.id, l.acct.code, l.acct.name, l.dir, l.amount, l.summary, l.auxType, l.auxId, l.auxName],
      )
    }
    await conn.commit()
    logger.info(`手工凭证 ${voucherNo} 借贷各 ${round2(debit)}`, { id: r.insertId, userId }, 'accounting')
    return { id: r.insertId, voucherNo }
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

/** 删除凭证：仅未参与冲销的普通手工凭证可删，成对冲销记录必须完整保留。 */
async function removeVoucher(id, userId, companyId = 1) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    await lockAccountingCompany(conn, companyId)
    const [[v]] = await conn.query('SELECT id, source_type, voucher_no, period, status, is_reversal, reversed_id FROM acct_vouchers WHERE id = ? AND company_id = ? FOR UPDATE', [Number(id), companyId])
    if (!v) throw new AppError('凭证不存在', 404)
    if (v.source_type !== SOURCE_TYPES.MANUAL) throw new AppError('自动生成的凭证不可删除（如需修正请重新生成或冲销）', 400, 'ACCT_VOUCHER_NOT_MANUAL')
    const [[reversal]] = await conn.query('SELECT id FROM acct_vouchers WHERE reversed_id = ? LIMIT 1 FOR UPDATE', [Number(id)])
    if (v.is_reversal || v.reversed_id || Number(v.status) === 3 || reversal) {
      throw new AppError('已参与冲销的凭证不可单独删除，请保留原凭证与红字凭证的完整记录', 409, 'ACCT_VOUCHER_REVERSAL_PROTECTED')
    }
    await assertPeriodOpen(conn, v.period, companyId)
    await conn.query('DELETE FROM acct_voucher_entries WHERE voucher_id = ?', [Number(id)])
    await conn.query('DELETE FROM acct_vouchers WHERE id = ?', [Number(id)])
    await conn.commit()
    logger.info(`删除手工凭证 ${v.voucher_no}`, { userId }, 'accounting')
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

/**
 * 红字冲销：生成一张借贷方向相反、金额相等的冲销凭证，原凭证 status→3 已冲销。
 * 原凭证一经生成不物理删除、不就地改分录（审计要求）。冲销后引擎重算会跳过 status=3 的原凭证，
 * 不再覆盖（见 voucher-engine.upsertVoucher）。
 */
async function reverseVoucher(id, userId, companyId = 1) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    await lockAccountingCompany(conn, companyId)
    const [[v]] = await conn.query('SELECT * FROM acct_vouchers WHERE id = ? AND company_id = ? FOR UPDATE', [Number(id), companyId])
    if (!v) throw new AppError('凭证不存在', 404)
    if (v.status === 3) throw new AppError('该凭证已冲销', 400)
    if (v.is_reversal) throw new AppError('红字冲销凭证本身不可再冲销', 400)
    await assertPeriodOpen(conn, v.period, companyId)
    const [entries] = await conn.query('SELECT * FROM acct_voucher_entries WHERE voucher_id = ? ORDER BY line_no ASC', [Number(id)])
    if (entries.length === 0) throw new AppError('原凭证无分录', 400)

    const voucherNo = await nextVoucherNo(conn, v.period, companyId)
    const [r] = await conn.query(
      `INSERT INTO acct_vouchers
         (company_id, voucher_no, voucher_date, period, source_type, source_id, source_no, summary, total_debit, total_credit, status, is_reversal, reversed_id, created_by)
       VALUES (?, ?, ?, ?, 'manual', NULL, ?, ?, ?, ?, 1, 1, ?, ?)`,
      [companyId, voucherNo, v.voucher_date, v.period, v.source_no || null, `冲销 ${v.voucher_no}`,
       v.total_credit, v.total_debit, Number(id), userId || null],
    )
    let lineNo = 0
    for (const e of entries) {
      lineNo += 1
      await conn.query(
        `INSERT INTO acct_voucher_entries
           (voucher_id, line_no, account_id, account_code, account_name, direction, amount, summary, aux_type, aux_id, aux_name)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [r.insertId, lineNo, e.account_id, e.account_code, e.account_name,
         e.direction === 1 ? 2 : 1, e.amount, `冲销:${e.summary || ''}`.trim(), e.aux_type, e.aux_id, e.aux_name],
      )
    }
    await conn.query('UPDATE acct_vouchers SET status = 3 WHERE id = ?', [Number(id)])
    await conn.commit()
    logger.info(`冲销凭证 ${v.voucher_no} → 红字 ${voucherNo}`, { userId }, 'accounting')
    return { id: r.insertId, voucherNo }
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

/** 凭证审核：草稿/待审(status=1) → 已审核(status=2)。手工凭证遵循不相容岗位分离（禁止制单人自审）。 */
async function approveVoucher(id, userId, companyId = 1) {
  const cid = Number(companyId) || 1
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    await lockAccountingCompany(conn, cid)
    const [[v]] = await conn.query('SELECT id, voucher_no, period, source_type, status, created_by FROM acct_vouchers WHERE id = ? AND company_id = ? FOR UPDATE', [Number(id), cid])
    if (!v) throw new AppError('凭证不存在', 404)
    if (Number(v.status) === 3) throw new AppError('已冲销凭证不可审核', 400)
    if (Number(v.status) === 2) throw new AppError('该凭证已审核', 400)
    if (v.source_type === SOURCE_TYPES.MANUAL && v.created_by != null && userId != null && Number(v.created_by) === Number(userId)) {
      throw new AppError('手工凭证制单人与审核人不能为同一人', 403, 'ACCT_VOUCHER_SELF_APPROVE_FORBIDDEN')
    }
    await assertPeriodOpen(conn, v.period, cid)
    await conn.query('UPDATE acct_vouchers SET status = 2, approved_by = ?, approved_at = NOW() WHERE id = ?', [userId || null, Number(id)])
    await conn.commit()
    logger.info(`审核凭证 ${v.voucher_no}`, { userId }, 'accounting')
    return { id: Number(id), status: 2 }
  } catch (e) { await conn.rollback(); throw e }
  finally { conn.release() }
}

/** 凭证反审核：已审核(status=2) → 未审核(status=1)，须在未结账期间内操作。 */
async function unapproveVoucher(id, userId, companyId = 1) {
  const cid = Number(companyId) || 1
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    await lockAccountingCompany(conn, cid)
    const [[v]] = await conn.query('SELECT id, voucher_no, period, status FROM acct_vouchers WHERE id = ? AND company_id = ? FOR UPDATE', [Number(id), cid])
    if (!v) throw new AppError('凭证不存在', 404)
    if (Number(v.status) !== 2) throw new AppError('仅已审核凭证可反审核', 400)
    await assertPeriodOpen(conn, v.period, cid)
    await conn.query('UPDATE acct_vouchers SET status = 1, approved_by = NULL, approved_at = NULL WHERE id = ?', [Number(id)])
    await conn.commit()
    logger.info(`反审核凭证 ${v.voucher_no}`, { userId }, 'accounting')
    return { id: Number(id), status: 1 }
  } catch (e) { await conn.rollback(); throw e }
  finally { conn.release() }
}

/** 凭证断号整理：按凭证日期+ID 重新连续编号（仅未结账期间允许）。 */
async function renumberVouchers(period, userId, companyId = 1) {
  const cid = Number(companyId) || 1
  const p = String(period || '').trim()
  if (!/^\d{6}$/.test(p)) throw new AppError('会计期间格式应为 YYYYMM', 400)
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    await assertPeriodOpen(conn, p, cid)
    const [rows] = await conn.query(
      'SELECT id, voucher_no FROM acct_vouchers WHERE company_id = ? AND period = ? ORDER BY voucher_date ASC, id ASC FOR UPDATE',
      [cid, p],
    )
    if (!rows.length) {
      await conn.commit()
      return { period: p, count: 0 }
    }
    // 两阶段改号避免 UNIQUE(company_id, voucher_no) 撞号
    for (const r of rows) {
      await conn.query('UPDATE acct_vouchers SET voucher_no = ? WHERE id = ?', [`TMP-${r.id}`, r.id])
    }
    let idx = 0
    for (const r of rows) {
      idx += 1
      const no = `记-${p}-${String(idx).padStart(4, '0')}`
      await conn.query('UPDATE acct_vouchers SET voucher_no = ? WHERE id = ?', [no, r.id])
    }
    await conn.commit()
    logger.info(`凭证整理断号 period=${p} count=${rows.length}`, { userId }, 'accounting')
    return { period: p, count: rows.length }
  } catch (e) { await conn.rollback(); throw e }
  finally { conn.release() }
}

/** 查询建账期初余额列表（按末级科目） */
async function getOpeningBalances(companyId = 1) {
  const cid = Number(companyId) || 1
  const [rows] = await pool.query(`
    SELECT a.id AS accountId, a.code, a.name, a.category, a.balance_dir AS balanceDir,
           COALESCE(ob.opening_debit, 0) AS openingDebit,
           COALESCE(ob.opening_credit, 0) AS openingCredit
      FROM acct_accounts a
      LEFT JOIN acct_opening_balances ob ON ob.account_id = a.id AND ob.company_id = a.company_id AND ob.fiscal_year = 0 AND ob.aux_type = 0 AND ob.aux_id = 0
     WHERE a.company_id = ? AND a.deleted_at IS NULL AND a.is_leaf = 1 AND a.is_active = 1
     ORDER BY a.code ASC`, [cid])
  const list = rows.map(r => ({
    accountId: Number(r.accountId),
    code: r.code,
    name: r.name,
    category: Number(r.category),
    balanceDir: Number(r.balanceDir),
    openingDebit: round2(r.openingDebit),
    openingCredit: round2(r.openingCredit),
    remark: '',
  }))
  const totalDebit = round2(list.reduce((s, r) => s + r.openingDebit, 0))
  const totalCredit = round2(list.reduce((s, r) => s + r.openingCredit, 0))
  const [[closed]] = await pool.query('SELECT COUNT(*) AS cnt FROM acct_periods WHERE company_id = ? AND status = 2', [cid])
  return { list, totalDebit, totalCredit, balanced: totalDebit === totalCredit, locked: Number(closed?.cnt || 0) > 0 }
}

/** 保存建账期初余额（要求试算平衡且尚未结账） */
async function saveOpeningBalances(items = [], userId = null, companyId = 1) {
  const cid = Number(companyId) || 1
  if (!Array.isArray(items)) throw new AppError('期初余额列表格式无效', 400)
  let totalDebit = 0, totalCredit = 0
  const normalized = []
  for (const item of items) {
    const accountId = Number(item.accountId)
    if (!Number.isSafeInteger(accountId) || accountId <= 0) throw new AppError('无效科目ID', 400)
    const d = round2(item.openingDebit || 0)
    const c = round2(item.openingCredit || 0)
    if (d < 0 || c < 0) throw new AppError('期初借贷余额不能为负数', 400)
    if (d > 0 && c > 0) throw new AppError('同一科目期初借方与贷方不能同时大于 0', 400)
    totalDebit = round2(totalDebit + d)
    totalCredit = round2(totalCredit + c)
    normalized.push({ accountId, d, c, remark: item.remark || null })
  }
  if (totalDebit !== totalCredit) {
    throw new AppError(`期初余额试算不平：借方合计 ${totalDebit} ≠ 贷方合计 ${totalCredit}`, 400, 'ACCT_OPENING_UNBALANCED')
  }
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    await lockAccountingCompany(conn, cid)
    const [[closed]] = await conn.query('SELECT COUNT(*) AS cnt FROM acct_periods WHERE company_id = ? AND status = 2 FOR UPDATE', [cid])
    if (Number(closed?.cnt || 0) > 0) {
      throw new AppError('已有已结账期间，禁止修改建账期初余额', 409, 'ACCT_OPENING_LOCKED')
    }
    const [validAccts] = await conn.query(
      'SELECT id, code FROM acct_accounts WHERE company_id = ? AND deleted_at IS NULL AND is_leaf = 1',
      [cid],
    )
    const validCodeById = new Map(validAccts.map(a => [Number(a.id), a.code]))
    await conn.query('DELETE FROM acct_opening_balances WHERE company_id = ? AND fiscal_year = 0 AND aux_type = 0 AND aux_id = 0', [cid])
    const toInsert = normalized.filter(x => x.d > 0 || x.c > 0)
    if (toInsert.length) {
      for (const x of toInsert) {
        if (!validCodeById.has(x.accountId)) throw new AppError(`科目 #${x.accountId} 不属于当前账套或非明细科目`, 400)
      }
      const rows = toInsert.map(x => [cid, 0, x.accountId, validCodeById.get(x.accountId), 0, 0, x.d, x.c, userId || null])
      await conn.query(
        'INSERT INTO acct_opening_balances (company_id, fiscal_year, account_id, account_code, aux_type, aux_id, opening_debit, opening_credit, updated_by) VALUES ?',
        [rows],
      )
    }
    await conn.commit()
    logger.info(`保存建账期初余额 company=${cid} count=${toInsert.length} total=${totalDebit}`, { userId }, 'accounting')
    return { count: toInsert.length, totalDebit, totalCredit, balanced: true }
  } catch (e) { await conn.rollback(); throw e }
  finally { conn.release() }
}

// ─── 勾稽对账（凭证 vs 业务事实） ─────────────────────────────────────────────

/**
 * 资金/应付/应收三项勾稽核对，供 UI 展示与自查（对齐设计 §10）。
 * 不按 status 过滤：红字冲销(原凭证 status=3 + 红字 is_reversal)成对相抵为零，全量纳入才正确
 * （只留红字会算成负的原始额）。见 accounting.ledger.service 顶注同一口径。
 *
 * 资金流水继承资金账户的账套。凭证侧保留本账套原账面数，用于发现历史错投影。
 * 账款余额仍为公司级往来口径。
 */
// 人工红字仅沿同账套 reversed_id 直接关联业务来源；无关手工凭证及手工凭证的红字不混入业务勾稽。
async function reconciliation(companyId = 1) {
  const [[fundV]] = await pool.query(
    `SELECT COALESCE(SUM(IF(v.is_reversal=1,-e.amount,e.amount)),0) s FROM acct_voucher_entries e
       JOIN acct_vouchers v ON v.id = e.voucher_id
      WHERE v.company_id = ? AND e.account_code IN ('1001','1002')
        AND (v.source_type IN ('receipt_in','payment_out','expense_pay','refund_pay')
          OR (v.source_type='manual' AND v.is_reversal=1 AND EXISTS (
            SELECT 1 FROM acct_vouchers origin WHERE origin.id=v.reversed_id AND origin.company_id=v.company_id
              AND origin.is_reversal=0 AND origin.source_type IN ('receipt_in','payment_out','expense_pay','refund_pay'))))`,
    [companyId],
  )
  const [[fundT]] = await pool.query(
    `SELECT COALESCE(SUM(t.amount),0) s FROM finance_account_transactions t
       JOIN finance_accounts fa ON fa.id=t.account_id
      WHERE t.biz_type IN (1,2,3,5) AND fa.company_id=?`, [companyId])
  const [[payableV]] = await pool.query(
    `SELECT COALESCE(SUM(CASE WHEN direction=2 THEN amount ELSE -amount END),0) s
       FROM acct_voucher_entries e JOIN acct_vouchers v ON v.id=e.voucher_id
      WHERE v.company_id = ? AND e.account_code='2202'
        AND (v.source_type IN ('purchase_settle','purchase_return','freight_settle','manual_payable')
          OR (v.source_type='manual' AND v.is_reversal=1 AND EXISTS (
            SELECT 1 FROM acct_vouchers origin WHERE origin.id=v.reversed_id AND origin.company_id=v.company_id
              AND origin.is_reversal=0 AND origin.source_type IN ('purchase_settle','purchase_return','freight_settle','manual_payable'))))`,
    [companyId],
  )
  // 应付账款余额：公司级数据，payment_records 目前不支持账套过滤。
  // 任务 3b：去掉 order_id IS NOT NULL —— 非单据应付（承运商运费/手工录入）同样是真实负债，
  // 必须纳入。凭证侧同步加入了 freight_settle/manual_payable 来源，两侧同进；这是当年漏掉的
  // 那半步——只加一侧会让勾稽凭空出现差异，只加业务侧则让差异永远无人知晓。
  // 未分类的历史记录（debit_account_code IS NULL）在业务侧有、凭证侧无，如实显示为差异，
  // 成因由下方 unpostedLedger 说明，不在这里偷偷排除。
  const [[payableB]] = await pool.query(
    `SELECT COALESCE(SUM(total_amount),0) s FROM payment_records WHERE type=1`)
  const [[recvV]] = await pool.query(
    `SELECT COALESCE(SUM(CASE WHEN direction=1 THEN amount ELSE -amount END),0) s
       FROM acct_voucher_entries e JOIN acct_vouchers v ON v.id=e.voucher_id
      WHERE v.company_id = ? AND e.account_code='1122'
        AND (v.source_type IN ('sale_revenue','sale_return','manual_receivable')
          OR (v.source_type='manual' AND v.is_reversal=1 AND EXISTS (
            SELECT 1 FROM acct_vouchers origin WHERE origin.id=v.reversed_id AND origin.company_id=v.company_id
              AND origin.is_reversal=0 AND origin.source_type IN ('sale_revenue','sale_return','manual_receivable'))))`,
    [companyId],
  )
  // 应收账款余额：纳入单据应收及已分类手工应收（credit_account_code IS NOT NULL）
  const [[recvB]] = await pool.query(
    `SELECT COALESCE(SUM(total_amount),0) s FROM payment_records WHERE type=2 AND (order_id IS NOT NULL OR credit_account_code IS NOT NULL)`)
  // 真实资金期末余额勾稽：总账 1001+1002 净余额（含期初余额） vs 资金账户 current_balance 合计
  const [[glFundBal]] = await pool.query(`
    SELECT
      COALESCE((SELECT SUM(ob.opening_debit - ob.opening_credit)
                  FROM acct_opening_balances ob
                  JOIN acct_accounts a ON a.id = ob.account_id
                 WHERE ob.company_id = ? AND a.code IN ('1001','1002') AND a.deleted_at IS NULL), 0)
      + COALESCE((SELECT SUM(IF(e.direction=1, e.amount, -e.amount))
                    FROM acct_voucher_entries e
                    JOIN acct_vouchers v ON v.id = e.voucher_id
                   WHERE v.company_id = ? AND e.account_code IN ('1001','1002')), 0) AS s`,
    [companyId, companyId],
  )
  const [[acctFundBal]] = await pool.query(
    `SELECT COALESCE(SUM(current_balance), 0) s FROM finance_accounts WHERE company_id = ? AND deleted_at IS NULL`,
    [companyId],
  )
  const [[adjustFundNet]] = await pool.query(
    `SELECT COALESCE(SUM(IF(t.direction=1, t.amount, -t.amount)), 0) s
       FROM finance_account_transactions t JOIN finance_accounts fa ON fa.id = t.account_id
      WHERE fa.company_id = ? AND t.biz_type = 4`,
    [companyId],
  )
  const item = (name, voucher, business) => ({
    name, voucher: round2(voucher), business: round2(business),
    diff: round2(voucher - business), matched: round2(voucher - business) === 0,
  })
  const fundBalanceReconciliation = {
    ...item('资金期末余额（总账 1001+1002 vs 资金账户当前余额）', glFundBal.s, acctFundBal.s),
    adjustNet: round2(adjustFundNet.s),
  }

  // ── 未入账应付（2026-09-26 一致性审查 · 任务 3b 修订） ──────────────────────
  // 语义：type=1 且无单据的应付里，**2202 凭证净额尚未覆盖**的那部分金额。
  //
  // 判定必须比净额，不能只问「有没有 2202 分录」：
  //   · 红字冲销后原凭证仍留在表里（status=3，分录照旧非零），仅看存在性会把已冲掉的应付
  //     判成已入账——实际上是彻底没入账；
  //   · 只记了部分金额（净额 50 / 应付 100）同样是漏账，存在性判定会一并放过。
  // 故此处按来源汇总 2202 净额（贷方记正、借方记负，与上方 payableV 同一表达式：红字凭证
  // 靠方向反转相抵，不再按 is_reversal 二次取符号），再与 total_amount 逐笔比对，只报差额。
  //
  // 来源与 payableV 白名单对齐，且必须含人工红字那条支路：红字凭证自身 source_type='manual'
  // 且 source_id 为 NULL，靠 reversed_id 指回业务来源凭证，漏了它冲销就白冲。
  //
  // 拆两段，因为处置方式不同：
  //   unclassified        无借方科目 → 凭证引擎有意跳过（不猜科目），须财务确认科目后走补录通道
  //   uncovered/uncoveredCount 有科目但凭证净额没盖住 → 少记或已被冲销，需查凭证并补记
  // total = 两者之和，即这笔负债此刻真的没进账的部分。
  //
  // 相关子查询而非 JOIN：账款与凭证是 1:N（可能含红字），JOIN 复制行会让 SUM 翻倍。
  const payableCovered = `COALESCE((
      SELECT SUM(CASE WHEN e.direction = 2 THEN e.amount ELSE -e.amount END)
        FROM acct_voucher_entries e JOIN acct_vouchers v ON v.id = e.voucher_id
       WHERE v.company_id = ? AND e.account_code = '2202'
         AND ((v.source_type IN ('freight_settle','manual_payable') AND v.source_id = pr.id)
           OR (v.source_type = 'manual' AND v.is_reversal = 1 AND EXISTS (
                 SELECT 1 FROM acct_vouchers origin
                  WHERE origin.id = v.reversed_id AND origin.company_id = v.company_id
                    AND origin.is_reversal = 0
                    AND origin.source_type IN ('freight_settle','manual_payable')
                    AND origin.source_id = pr.id)))
    ), 0)`
  // 0.005 = 分位容差：金额列是 DECIMAL，逐笔相减后仍可能有浮点尾数，避免 1e-13 的差额报成漏账
  const uncoveredAmt = `GREATEST(pr.total_amount - ${payableCovered}, 0)`
  const [[unposted]] = await pool.query(
    `SELECT
       COALESCE(SUM(CASE WHEN pr.debit_account_code IS NULL THEN pr.total_amount ELSE ${uncoveredAmt} END), 0) AS total,
       COALESCE(SUM(CASE WHEN pr.debit_account_code IS NULL THEN pr.total_amount ELSE 0 END), 0) AS unclassified,
       COALESCE(SUM(CASE WHEN pr.debit_account_code IS NULL THEN 1 ELSE 0 END), 0) AS unclassified_count,
       COALESCE(SUM(CASE WHEN pr.debit_account_code IS NOT NULL THEN ${uncoveredAmt} ELSE 0 END), 0) AS uncovered,
       COALESCE(SUM(CASE WHEN pr.debit_account_code IS NOT NULL AND ${uncoveredAmt} > 0.005 THEN 1 ELSE 0 END), 0) AS uncovered_count
     FROM payment_records pr
    WHERE pr.type = 1 AND pr.order_id IS NULL`,
    // 三个 ? 全在 ${payableCovered} 里（total / uncovered / uncovered_count 各展开一次）
    [companyId, companyId, companyId],
  )

  // The new received-refund projection is separate from the historical gross white lists above.
  const read=await pool.getConnection()
  let supplierRefunds
  try{
    await read.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ')
    await read.query('START TRANSACTION READ ONLY')
    supplierRefunds=await require('./voucher-supplier-refunds').reconciliation(read,companyId)
    await read.commit()
  }catch(error){await read.rollback();throw error}finally{read.release()}

  // 1405 库存商品账实勾稽（总账 1405 净余额 vs 在库 ACTIVE 容器不含税存货价值）
  const [[invV]] = await pool.query(
    `SELECT COALESCE(SUM(CASE WHEN e.direction=1 THEN e.amount ELSE -e.amount END), 0) s
       FROM acct_voucher_entries e JOIN acct_vouchers v ON v.id = e.voucher_id
      WHERE v.company_id = ? AND e.account_code = '1405'
        AND (v.source_type IN ('purchase_settle','sale_cogs','purchase_return','sale_return','stock_check','inventory_disposal')
          OR (v.source_type='manual' AND v.is_reversal=1 AND EXISTS (
            SELECT 1 FROM acct_vouchers origin WHERE origin.id=v.reversed_id AND origin.company_id=v.company_id
              AND origin.is_reversal=0 AND origin.source_type IN ('purchase_settle','sale_cogs','purchase_return','sale_return','stock_check','inventory_disposal'))))`,
    [companyId],
  )
  const [[invB]] = await pool.query(
    `SELECT COALESCE(SUM(c.remaining_qty * COALESCE(NULLIF(p.avg_cost, 0), NULLIF(p.cost_price, 0), 0)), 0) s
       FROM inventory_containers c
       JOIN product_items p ON p.id = c.product_id
      WHERE (c.status = 1 OR (c.status = 4 AND c.transfer_order_id IS NOT NULL))
        AND c.deleted_at IS NULL AND p.deleted_at IS NULL`,
  )
  const inventoryReconciliation = item('库存商品 1405（总账余额 vs 在库不含税存货价值）', invV.s, invB.s)

  return {
    items: [
      item('资金（收付款/报销 vs 资金流水）', fundV.s, fundT.s),
      item('应付账款（凭证净额 vs 应付余额）', payableV.s, payableB.s),
      item('应收账款（凭证净额 vs 应收余额）', recvV.s, recvB.s),
    ],
    fundBalanceReconciliation,
    inventoryReconciliation,
    supplierRefunds,
    unpostedLedger: {
      total: round2(unposted.total),
      unclassified: round2(unposted.unclassified),
      unclassifiedCount: Number(unposted.unclassified_count),
      uncovered: round2(unposted.uncovered),
      uncoveredCount: Number(unposted.uncovered_count),
    },
  }
}

module.exports = {
  listVouchers,
  getVoucher,
  generatePeriodVouchers,
  createManualVoucher,
  removeVoucher,
  reverseVoucher,
  approveVoucher,
  unapproveVoucher,
  renumberVouchers,
  getOpeningBalances,
  saveOpeningBalances,
  reconciliation,
  SOURCE_TYPE_LABELS,
  fmtVoucher,
  fmtEntry,
}
