const { cashCents, storedCashCents, cashText, cashNumber } = require('../../utils/cashMoney')
const { pool } = require('../../config/db')
const AppError = require('../../utils/AppError')
const { generateDailyCode, generateMasterCode } = require('../../utils/codeGenerator')
const engine = require('../accounting/voucher-engine')
const { SOURCE_TYPES, DIR } = require('../../constants/voucherSource')
const { normalizePagination } = require('../../utils/pagination')
const { beijingTodayYmd } = require('../../utils/backendTime')
const { assertPeriodOpen } = require('../accounting/accounting.period.service')

const dateOnly = value => value instanceof Date ? beijingTodayYmd(value) : value == null ? null : String(value).slice(0, 10)

/**
 * 固定资产（文档10 完整会计准则 · 固定资产折旧）。
 *
 * 卡片 → 按月计提折旧（直线法）→ 处置/报废。凭证走 voucher-engine（source_type =
 * asset_acquire/asset_depreciation/asset_disposal），只读本模块表、只写 acct_*。
 *
 * 折旧口径：月折旧额 = round2(原值×(1−残值率)/使用月数)；购置当月开始计提；
 * 已提足（累计折旧达到原值−残值）停提；处置当期计提最后一期后停提。
 */

const STATUS = { USING: 1, FULLY_DEPRECIATED: 2, DISPOSED: 3 }
const DISPOSE_TYPE_LABEL = { 1: '出售', 2: '报废' }

function fmtAsset(r) {
  return {
    id: Number(r.id),
    assetNo: r.asset_no,
    assetName: r.asset_name,
    category: r.category,
    departmentId: r.department_id != null ? Number(r.department_id) : null,
    departmentName: r.department_name,
    acquireDate: dateOnly(r.acquire_date),
    originalCost: Number(r.original_cost),
    residualRate: Number(r.residual_rate),
    usefulMonths: Number(r.useful_months),
    deprMethod: Number(r.depr_method),
    status: Number(r.status),
    disposeDate: dateOnly(r.dispose_date),
    disposeType: r.dispose_type != null ? Number(r.dispose_type) : null,
    disposeTypeName: r.dispose_type != null ? DISPOSE_TYPE_LABEL[r.dispose_type] : null,
    disposeIncome: r.dispose_income != null ? Number(r.dispose_income) : null,
    acquirePaymentMode: r.acquire_payment_mode || 'opening',
    acquireAccountId: r.acquire_account_id != null ? Number(r.acquire_account_id) : null,
    acquireVoucherId: r.acquire_voucher_id != null ? Number(r.acquire_voucher_id) : null,
    disposeAccountId: r.dispose_account_id != null ? Number(r.dispose_account_id) : null,
    isActive: !!r.is_active,
    remark: r.remark,
    // 派生：月折旧额、已计提期数、累计折旧、账面净值
    monthlyDepr: Number(r.monthly_depr || 0),
    periodsDepreciated: Number(r.periods_depreciated || 0),
    accumDepr: Number(r.accum_depr || 0),
    netBookValue: Number(r.net_book_value || 0),
    createdAt: r.created_at,
  }
}

const MONTHLY_DEPR_SQL = `(CASE WHEN fa.useful_months > 0
  THEN ROUND(fa.original_cost * (1 - fa.residual_rate) / fa.useful_months, 2) ELSE 0 END)`

async function listAssets({ page = 1, pageSize = 20, keyword = '', status = '', companyId = 1 }) {
  const { page: p, pageSize: ps, offset } = normalizePagination({ page, pageSize })
  const conds = ['fa.deleted_at IS NULL', 'fa.company_id = ?']
  const params = [Number(companyId) || 1]
  if (status) { conds.push('fa.status = ?'); params.push(Number(status)) }
  const kw = String(keyword || '').trim()
  if (kw) { conds.push('(fa.asset_no LIKE ? OR fa.asset_name LIKE ? OR fa.category LIKE ?)'); params.push(`%${kw}%`, `%${kw}%`, `%${kw}%`) }
  const where = `WHERE ${conds.join(' AND ')}`

  const [rows] = await pool.query(
    `SELECT fa.*,
            ${MONTHLY_DEPR_SQL} AS monthly_depr,
            COALESCE(d.periods_depreciated, 0) AS periods_depreciated,
            COALESCE(d.accum_depr, 0) AS accum_depr,
            ROUND(fa.original_cost - COALESCE(d.accum_depr, 0), 2) AS net_book_value
     FROM fixed_assets fa
     LEFT JOIN (
       SELECT asset_id, COUNT(*) AS periods_depreciated, SUM(monthly_amount) AS accum_depr
       FROM fixed_asset_depr GROUP BY asset_id
     ) d ON d.asset_id = fa.id
     ${where}
     ORDER BY fa.id DESC LIMIT ? OFFSET ?`,
    [...params, ps, offset],
  )
  const [[{ total }]] = await pool.query(`SELECT COUNT(*) AS total FROM fixed_assets fa ${where}`, params)
  return { list: rows.map(fmtAsset), pagination: { page: p, pageSize: ps, total } }
}

async function findAsset(id, companyId = 1) {
  const [[row]] = await pool.query(
    `SELECT fa.*,
            ${MONTHLY_DEPR_SQL} AS monthly_depr,
            COALESCE(d.periods_depreciated, 0) AS periods_depreciated,
            COALESCE(d.accum_depr, 0) AS accum_depr,
            ROUND(fa.original_cost - COALESCE(d.accum_depr, 0), 2) AS net_book_value
     FROM fixed_assets fa
     LEFT JOIN (
       SELECT asset_id, COUNT(*) AS periods_depreciated, SUM(monthly_amount) AS accum_depr
       FROM fixed_asset_depr GROUP BY asset_id
     ) d ON d.asset_id = fa.id
     WHERE fa.id = ? AND fa.company_id = ? AND fa.deleted_at IS NULL`,
    [Number(id), Number(companyId) || 1],
  )
  if (!row) throw new AppError('固定资产不存在', 404)
  const detail = fmtAsset(row)
  const [deprRows] = await pool.query(
    'SELECT * FROM fixed_asset_depr WHERE asset_id = ? ORDER BY period ASC', [Number(id)],
  )
  detail.deprHistory = deprRows.map(d => ({
    id: Number(d.id), period: d.period, deprDate: dateOnly(d.depr_date),
    monthlyAmount: Number(d.monthly_amount), accumAmount: Number(d.accum_amount),
    isDisposal: !!d.is_disposal,
  }))
  return detail
}

/** 新增固定资产卡片：支持购置付款模式（bank 银行付款写资金流水+购入凭证 / payable 挂应付 / opening 建账期初存量）。 */
async function createAsset({ assetName, category, departmentId, departmentName, acquireDate, originalCost, residualRate, usefulMonths, remark, acquirePaymentMode = 'opening', acquireAccountId = null }, operator, companyId = 1) {
  const cost = cashText(cashCents(originalCost, {label:'资产原值'}))
  if (!String(assetName || '').trim()) throw new AppError('请填写资产名称', 400)
  if (Number(cost) <= 0) throw new AppError('原值必须大于 0', 400)
  const rate = residualRate == null || residualRate === '' ? 0.05 : Number(residualRate)
  if (!Number.isFinite(rate) || rate < 0 || rate >= 1) throw new AppError('残值率须在 [0,1) 之间', 400)
  const months = Number(usefulMonths)
  if (!Number.isInteger(months) || months <= 0) throw new AppError('使用年限必须为正整数（月）', 400)
  if (!String(acquireDate || '').match(/^\d{4}-\d{2}-\d{2}$/)) throw new AppError('请填写有效的购置日期', 400)
  const mode = ['bank', 'payable', 'opening'].includes(String(acquirePaymentMode || 'opening')) ? String(acquirePaymentMode || 'opening') : 'opening'
  if (mode === 'bank' && (!acquireAccountId || Number(acquireAccountId) <= 0)) {
    throw new AppError('银行/现金购入固定资产必须选择付款资金账户', 400, 'ASSET_ACCOUNT_REQUIRED')
  }

  const cid = Number(companyId) || 1
  const acqPeriod = acquireDate.slice(0, 4) + acquireDate.slice(5, 7)
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    if (mode !== 'opening') await assertPeriodOpen(conn, acqPeriod, cid)
    const assetNo = await generateMasterCode(conn, '固', 'fixed_assets', 'asset_no')
    const [r] = await conn.query(
      `INSERT INTO fixed_assets
        (company_id, asset_no, asset_name, category, department_id, department_name, acquire_date, original_cost, residual_rate, useful_months, depr_method, remark, acquire_payment_mode, acquire_account_id, created_by, created_by_name)
       VALUES (?,?,?,?,?,?,?,?,?,?,1,?,?,?,?,?)`,
      [cid, assetNo, String(assetName).trim(), category || null,
        departmentId ? Number(departmentId) : null, departmentName || null,
        acquireDate, cost, rate, months, remark || null, mode,
        acquireAccountId ? Number(acquireAccountId) : null, operator?.userId ?? null, operator?.realName ?? null],
    )
    const assetId = r.insertId
    let acquireVoucherId = null
    if (mode !== 'opening') {
      let creditCode = '2202'
      if (mode === 'bank') {
        const { fundAccountCode } = require('../../constants/voucherSource')
        const [[acct]] = await conn.query('SELECT id, company_id, type, is_active FROM finance_accounts WHERE id=? AND deleted_at IS NULL FOR UPDATE', [Number(acquireAccountId)])
        if (!acct) throw new AppError('付款资金账户不存在', 404)
        if (Number(acct.company_id || 1) !== cid) throw new AppError('付款资金账户不属于当前会计账套', 409, 'FINANCE_ACCOUNT_COMPANY_MISMATCH')
        if (!acct.is_active) throw new AppError('付款资金账户已停用', 400)
        creditCode = fundAccountCode(acct.type)
        const accountSvc = require('../finance/finance-accounts.service')
        await accountSvc.recordTransaction(conn, {
          accountId: Number(acquireAccountId),
          direction: accountSvc.DIRECTION.OUT,
          amount: Number(cost),
          bizType: accountSvc.BIZ_TYPE.FIXED_ASSET,
          bizId: assetId,
          bizNo: assetNo,
          partyName: String(assetName).trim(),
          happenedAt: acquireDate,
          remark: `购入固定资产 ${String(assetName).trim()}`,
        }, operator)
      }
      const accountMap = await engine.loadAccountMap(conn, cid)
      const allocSeq = await engine.makeSeqAllocator(conn, cid)
      const vRes = await engine.upsertVoucher(conn, {
        sourceType: SOURCE_TYPES.ASSET_ACQUIRE,
        sourceId: assetId,
        sourceNo: assetNo,
        summary: `购入固定资产 ${String(assetName).trim()}`,
        voucherDate: acquireDate,
        legs: [
          { code: '1601', direction: DIR.DEBIT, amount: Number(cost), summary: `购入 ${String(assetName).trim()}` },
          { code: creditCode, direction: DIR.CREDIT, amount: Number(cost), summary: mode === 'bank' ? '支付购置款' : '应付购置款' },
        ],
      }, accountMap, allocSeq, operator?.userId ?? null, cid)
      acquireVoucherId = vRes.id || null
      if (acquireVoucherId) {
        await conn.query('UPDATE fixed_assets SET acquire_voucher_id=? WHERE id=?', [acquireVoucherId, assetId])
      }
    }
    await conn.commit()
    return { id: assetId, assetNo, acquirePaymentMode: mode, acquireVoucherId }
  } catch (e) { await conn.rollback(); throw e } finally { conn.release() }
}

/** 编辑未计提折旧的在用固定资产卡片 */
async function updateAsset(id, { assetName, category, departmentId, departmentName, residualRate, usefulMonths, remark }, operator, companyId = 1) {
  const cid = Number(companyId) || 1
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const [[fa]] = await conn.query('SELECT * FROM fixed_assets WHERE id=? AND company_id=? AND deleted_at IS NULL FOR UPDATE', [Number(id), cid])
    if (!fa) throw new AppError('固定资产不存在', 404)
    if (Number(fa.status) !== STATUS.USING) throw new AppError('已提足或已处置的固定资产不可修改', 409)
    const [[{ cnt }]] = await conn.query('SELECT COUNT(*) AS cnt FROM fixed_asset_depr WHERE asset_id=?', [fa.id])
    if (Number(cnt) > 0) throw new AppError('已计提过折旧的固定资产禁止修改原值/残值率/使用年限', 409)
    const nextName = assetName !== undefined ? String(assetName).trim() : fa.asset_name
    if (!nextName) throw new AppError('资产名称不能为空', 400)
    const nextRate = residualRate !== undefined ? Number(residualRate) : Number(fa.residual_rate)
    if (!Number.isFinite(nextRate) || nextRate < 0 || nextRate >= 1) throw new AppError('残值率须在 [0,1) 之间', 400)
    const nextMonths = usefulMonths !== undefined ? Number(usefulMonths) : Number(fa.useful_months)
    if (!Number.isInteger(nextMonths) || nextMonths <= 0) throw new AppError('使用年限必须为正整数（月）', 400)
    await conn.query(
      `UPDATE fixed_assets SET asset_name=?, category=?, department_id=?, department_name=?, residual_rate=?, useful_months=?, remark=? WHERE id=?`,
      [
        nextName,
        category !== undefined ? (category || null) : fa.category,
        departmentId !== undefined ? (departmentId ? Number(departmentId) : null) : fa.department_id,
        departmentName !== undefined ? (departmentName || null) : fa.department_name,
        nextRate, nextMonths,
        remark !== undefined ? (remark || null) : fa.remark,
        fa.id,
      ],
    )
    await conn.commit()
    return { id: Number(id) }
  } catch (e) { await conn.rollback(); throw e } finally { conn.release() }
}

/** 软删未计提、未处置、无购入凭证的误录固定资产卡片 */
async function deleteAsset(id, operator, companyId = 1) {
  const cid = Number(companyId) || 1
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const [[fa]] = await conn.query('SELECT * FROM fixed_assets WHERE id=? AND company_id=? AND deleted_at IS NULL FOR UPDATE', [Number(id), cid])
    if (!fa) throw new AppError('固定资产不存在', 404)
    if (Number(fa.status) === STATUS.DISPOSED) throw new AppError('已处置资产不可删除', 409)
    if (fa.acquire_voucher_id) throw new AppError('已生成购入凭证的资产请先冲销或走处置流程，不可直接删除', 409)
    const [[{ cnt }]] = await conn.query('SELECT COUNT(*) AS cnt FROM fixed_asset_depr WHERE asset_id=?', [fa.id])
    if (Number(cnt) > 0) throw new AppError('已有折旧记录的资产不可直接删除，请先撤销折旧或走处置流程', 409)
    await conn.query('UPDATE fixed_assets SET deleted_at=NOW() WHERE id=?', [fa.id])
    await conn.commit()
    return { id: Number(id) }
  } catch (e) { await conn.rollback(); throw e } finally { conn.release() }
}

/**
 * 台账与折旧凭证同事务落地。调用方先锁账套，再锁资产；历史只允许按时间追加，
 * 已有期间重试直接复用，累计与凭证都采用本次实际计提额（末期补差）。
 */
async function depreciateAsset(conn, fa, { period, date, isDisposal = false }, accountMap, allocSeq, operator, companyId) {
  const [history] = await conn.query(
    'SELECT * FROM fixed_asset_depr WHERE asset_id = ? ORDER BY period ASC FOR UPDATE', [fa.id],
  )
  const accum = engine.round2(history.reduce((sum, row) => sum + Number(row.monthly_amount), 0))
  const existing = history.find(row => row.period === period)
  const latest = history.at(-1)?.period
  if (isDisposal && latest && latest > period) {
    throw new AppError('处置期间不能早于已有折旧期间', 409, 'ASSET_DEPRECIATION_ORDER')
  }
  if (existing) return { skipped: true, accum }
  if (latest && latest > period) {
    throw new AppError('不能在已有折旧期间之前补提；请按期间顺序计提', 409, 'ASSET_DEPRECIATION_ORDER')
  }
  const totalDepr = engine.round2(Number(fa.original_cost) * (1 - Number(fa.residual_rate)))
  const remaining = engine.round2(Math.max(0, totalDepr - accum))
  const monthly = engine.round2(Number(fa.original_cost) * (1 - Number(fa.residual_rate)) / Number(fa.useful_months))
  // Existing periods count actual ledger installments, not elapsed calendar months.
  // Positive regular amounts absorb the rounding tail on the last installment;
  // zero-monthly assets retain their existing behavior pending an explicit policy.
  const actualMonthly = monthly > 0 && history.length + 1 >= Number(fa.useful_months)
    ? remaining : Math.min(monthly, remaining)
  if (remaining === 0) {
    await conn.query('UPDATE fixed_assets SET status = 2 WHERE id = ?', [fa.id])
    return { skipped: true, accum }
  }
  if (actualMonthly <= 0) return { skipped: true, accum }
  const newAccum = engine.round2(accum + actualMonthly)
  const [row] = await conn.query(
    `INSERT INTO fixed_asset_depr (company_id, asset_id, period, depr_date, monthly_amount, accum_amount, is_disposal, created_by)
     VALUES (?,?,?,?,?,?,?,?)`,
    [companyId, fa.id, period, date, actualMonthly, newAccum, isDisposal ? 1 : 0, operator?.userId ?? null],
  )
  const voucher = await engine.upsertVoucher(conn, {
    sourceType: SOURCE_TYPES.ASSET_DEPRECIATION,
    sourceId: Number(row.insertId),
    sourceNo: fa.asset_no,
    summary: `固定资产折旧 ${fa.asset_name}（${period}）`,
    voucherDate: date,
    legs: [
      { code: '660203', direction: DIR.DEBIT, amount: actualMonthly, summary: `${fa.asset_name} 折旧`, auxId: fa.department_id != null ? Number(fa.department_id) : null, auxName: fa.department_name || null },
      { code: '1602', direction: DIR.CREDIT, amount: actualMonthly, summary: `${fa.asset_name} 累计折旧` },
    ],
  }, accountMap, allocSeq, operator?.userId ?? null, companyId)
  if (newAccum >= totalDepr) await conn.query('UPDATE fixed_assets SET status = 2 WHERE id = ?', [fa.id])
  return { skipped: false, accum: newAccum, monthly: actualMonthly, voucher }
}

function periodLastDay(period) {
  const y = Number(String(period).slice(0, 4)), m = Number(String(period).slice(4, 6))
  const d = new Date(Date.UTC(y, m, 0)).getUTCDate()
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
}

/** 计提折旧：遵循中国企业会计准则（当月增加次月计提 DATE_FORMAT(acquire_date,'%Y%m') < ?，折旧日期落当月最后一日）。 */
async function runDepreciation({ period, companyId = 1 }, operator) {
  const p = String(period || '')
  const cid = Number(companyId) || 1
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    // 与期间结账共用账套锁，之后按 id 锁资产；处置沿用同一顺序。
    await assertPeriodOpen(conn, p, cid)
    const accountMap = await engine.loadAccountMap(conn, cid)
    const allocSeq = await engine.makeSeqAllocator(conn, cid)
    const [assets] = await conn.query(
      `SELECT * FROM fixed_assets
       WHERE company_id = ? AND status = 1 AND deleted_at IS NULL
         AND DATE_FORMAT(acquire_date, '%Y%m') < ?
       ORDER BY id ASC FOR UPDATE`,
      [cid, p],
    )
    const deprDate = periodLastDay(p)
    const results = { period: p, ran: 0, skipped: 0, vouchers: [] }
    for (const fa of assets) {
      const result = await depreciateAsset(conn, fa, {
        period: p, date: deprDate,
      }, accountMap, allocSeq, operator, cid)
      if (result.skipped) results.skipped += 1
      else {
        results.ran += 1
        results.vouchers.push({ assetId: Number(fa.id), assetName: fa.asset_name, monthly: result.monthly, voucher: result.voucher })
      }
    }
    await conn.commit()
    return results
  } catch (e) { await conn.rollback(); throw e } finally { conn.release() }
}

/** 撤销某未结账期间的折旧计提（仅允许撤销最新一期非处置折旧，同步删除当期自动折旧凭证并恢复状态） */
async function reverseDepreciation({ period, companyId = 1 }, operator) {
  const p = String(period || '')
  if (!/^\d{6}$/.test(p)) throw new AppError('期间格式应为 YYYYMM', 400)
  const cid = Number(companyId) || 1
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    await assertPeriodOpen(conn, p, cid)
    const [rows] = await conn.query(
      'SELECT * FROM fixed_asset_depr WHERE company_id=? AND period=? AND is_disposal=0 ORDER BY id DESC FOR UPDATE',
      [cid, p],
    )
    if (!rows.length) {
      await conn.commit()
      return { period: p, reversed: 0 }
    }
    const assetIds = [...new Set(rows.map(r => Number(r.asset_id)))]
    const [later] = await conn.query(
      'SELECT asset_id, MAX(period) AS max_period FROM fixed_asset_depr WHERE asset_id IN (?) GROUP BY asset_id',
      [assetIds],
    )
    for (const l of later) {
      if (l.max_period > p) {
        throw new AppError(`资产 #${l.asset_id} 存在更晚期间 ${l.max_period} 的折旧，请按倒序撤销`, 409, 'ASSET_DEPRECIATION_ORDER')
      }
    }
    const deprIds = rows.map(r => Number(r.id))
    const [vouchers] = await conn.query(
      'SELECT id FROM acct_vouchers WHERE company_id=? AND source_type=? AND source_id IN (?) FOR UPDATE',
      [cid, SOURCE_TYPES.ASSET_DEPRECIATION, deprIds],
    )
    if (vouchers.length) {
      const vIds = vouchers.map(v => Number(v.id))
      await conn.query('DELETE FROM acct_voucher_entries WHERE voucher_id IN (?)', [vIds])
      await conn.query('DELETE FROM acct_vouchers WHERE id IN (?)', [vIds])
    }
    await conn.query('DELETE FROM fixed_asset_depr WHERE id IN (?)', [deprIds])
    await conn.query('UPDATE fixed_assets SET status = 1 WHERE id IN (?) AND status = 2', [assetIds])
    await conn.commit()
    return { period: p, reversed: deprIds.length, operatorId: operator?.userId ?? null }
  } catch (e) { await conn.rollback(); throw e } finally { conn.release() }
}

/** 处置/报废：生成处置单 + 处置凭证（净值→清理→收入/费用→处置损益），有现金收支时同事务写资金流水(biz_type=9)。 */
async function disposeAsset(id, { disposeType, disposeDate, income = 0, expense = 0, disposeAccountId = null }, operator, companyId = 1) {
  const dDate = String(disposeDate || '')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dDate)) throw new AppError('请填写处置日期', 400)
  const cid = Number(companyId) || 1
  const dPeriod = dDate.slice(0, 4) + dDate.slice(5, 7)
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    await assertPeriodOpen(conn, dPeriod, cid)
    const [[fa]] = await conn.query(
      'SELECT * FROM fixed_assets WHERE id = ? AND company_id = ? AND deleted_at IS NULL FOR UPDATE',
      [Number(id), cid],
    )
    if (!fa) throw new AppError('固定资产不存在', 404)
    if (Number(fa.status) === 3) throw new AppError('该资产已处置，请勿重复操作', 400)
    if (![1, 2].includes(Number(disposeType))) throw new AppError('处置类型无效：1出售 2报废', 400)
    if (dDate < dateOnly(fa.acquire_date)) throw new AppError('处置日期不能早于购置日期', 400)
    const incCents = cashCents(income ?? 0, {label:'处置收入'})
    const expCents = cashCents(expense ?? 0, {label:'处置费用'})
    if (incCents < 0n || expCents < 0n) throw new AppError('处置收入和费用不可为负',400)
    const inc = cashNumber(incCents), exp = cashNumber(expCents)
    const accountMap = await engine.loadAccountMap(conn, cid)
    const allocSeq = await engine.makeSeqAllocator(conn, cid)
    const depreciation = await depreciateAsset(conn, fa, {
      period: dPeriod, date: dDate, isDisposal: true,
    }, accountMap, allocSeq, operator, cid)
    const accum = depreciation.accum

    // 生成处置凭证：借 累计折旧 / 借(贷) 固定资产清理 → 收入 → 结平
    const netBookCents = storedCashCents(fa.original_cost, '资产原值') - storedCashCents(accum, '累计折旧')
    const netBook = cashNumber(netBookCents)
    const disposeNo = await generateDailyCode(conn, '固处', 'fixed_asset_disposals', 'dispose_no')
    const [dr] = await conn.query(
      `INSERT INTO fixed_asset_disposals
        (company_id, dispose_no, asset_id, dispose_date, dispose_type, income, expense, status, created_by, created_by_name)
       VALUES (?,?,?,?,?,?,?,1,?,?)`,
      [cid, disposeNo, fa.id, dDate, Number(disposeType), inc, exp, operator?.userId ?? null, operator?.realName ?? null],
    )
    // 标准固定资产清理中转分录：
    //   ① 账面转出：借 累计折旧 / 借 固定资产清理(净值) / 贷 固定资产(原值)
    //   ② 收入：借 银行(收入) / 贷 固定资产清理
    //   ③ 费用：借 固定资产清理 / 贷 银行(费用)
    //   ④ 结平：清理科目余额 = 净值 − 收入 + 费用；余额>0 → 损失借 6115 / 贷 1606；<0 → 收益借 1606 / 贷 6115
    let fundCode = '1002'
    if (disposeAccountId != null && (inc > 0 || exp > 0)) {
      const { fundAccountCode } = require('../../constants/voucherSource')
      const [[acct]] = await conn.query('SELECT id, company_id, type, is_active FROM finance_accounts WHERE id=? AND deleted_at IS NULL FOR UPDATE', [Number(disposeAccountId)])
      if (!acct) throw new AppError('处置收付款账户不存在', 404)
      if (Number(acct.company_id || 1) !== cid) throw new AppError('处置收付款账户不属于当前会计账套', 409, 'FINANCE_ACCOUNT_COMPANY_MISMATCH')
      if (!acct.is_active) throw new AppError('处置收付款账户已停用', 400)
      fundCode = fundAccountCode(acct.type)
      const accountSvc = require('../finance/finance-accounts.service')
      if (inc > 0) {
        await accountSvc.recordTransaction(conn, {
          accountId: Number(disposeAccountId),
          direction: accountSvc.DIRECTION.IN,
          amount: inc,
          bizType: accountSvc.BIZ_TYPE.FIXED_ASSET,
          bizId: Number(dr.insertId),
          bizNo: disposeNo,
          partyName: fa.asset_name,
          happenedAt: dDate,
          remark: `处置固定资产收入 ${fa.asset_name}`,
        }, operator)
      }
      if (exp > 0) {
        await accountSvc.recordTransaction(conn, {
          accountId: Number(disposeAccountId),
          direction: accountSvc.DIRECTION.OUT,
          amount: exp,
          bizType: accountSvc.BIZ_TYPE.FIXED_ASSET,
          bizId: Number(dr.insertId),
          bizNo: disposeNo,
          partyName: fa.asset_name,
          happenedAt: dDate,
          remark: `处置固定资产清理费 ${fa.asset_name}`,
        }, operator)
      }
    }
    const legs = [
      { code: '1602', direction: DIR.DEBIT, amount: accum, summary: `${fa.asset_name} 累计折旧转出` },
      { code: '1606', direction: DIR.DEBIT, amount: netBook, summary: `${fa.asset_name} 账面净值转清理` },
      { code: '1601', direction: DIR.CREDIT, amount: Number(fa.original_cost), summary: `${fa.asset_name} 原值转出` },
    ]
    if (inc > 0) {
      legs.push({ code: fundCode, direction: DIR.DEBIT, amount: inc, summary: `${fa.asset_name} 处置收入` })
      legs.push({ code: '1606', direction: DIR.CREDIT, amount: inc, summary: `${fa.asset_name} 处置收入冲减清理` })
    }
    if (exp > 0) {
      legs.push({ code: '1606', direction: DIR.DEBIT, amount: exp, summary: `${fa.asset_name} 清理费用` })
      legs.push({ code: fundCode, direction: DIR.CREDIT, amount: exp, summary: `${fa.asset_name} 支付清理费` })
    }
    // 清理科目余额 = 净值 − 收入 + 费用；>0 = 净损失，<0 = 净收益
    const balance = cashNumber(netBookCents - incCents + expCents)
    if (balance >= 0) {
      legs.push({ code: '6115', direction: DIR.DEBIT, amount: balance, summary: `${fa.asset_name} 处置净损失` })
      legs.push({ code: '1606', direction: DIR.CREDIT, amount: balance, summary: `${fa.asset_name} 清理科目结平` })
    } else {
      legs.push({ code: '1606', direction: DIR.DEBIT, amount: Math.abs(balance), summary: `${fa.asset_name} 清理科目结平` })
      legs.push({ code: '6115', direction: DIR.CREDIT, amount: Math.abs(balance), summary: `${fa.asset_name} 处置净收益` })
    }
    const spec = {
      sourceType: SOURCE_TYPES.ASSET_DISPOSAL,
      sourceId: Number(dr.insertId),
      sourceNo: disposeNo,
      summary: `固定资产${Number(disposeType) === 1 ? '出售' : '报废'} ${fa.asset_name}`,
      voucherDate: dDate,
      legs,
    }
    const r = await engine.upsertVoucher(conn, spec, accountMap, allocSeq, operator?.userId ?? null, cid)

    await conn.query(
      'UPDATE fixed_assets SET status = 3, dispose_date = ?, dispose_type = ?, dispose_income = ?, dispose_account_id = ? WHERE id = ?',
      [dDate, Number(disposeType), inc, disposeAccountId ? Number(disposeAccountId) : null, fa.id],
    )
    await conn.commit()
    // 净损益口径：收益为正、损失为负（与「清理余额 = 净值 - 收入 + 费用」相反）
    const gain = cashNumber(incCents - netBookCents - expCents) || 0
    return { id: Number(dr.insertId), disposeNo, netBook, gain, voucher: r }
  } catch (e) { await conn.rollback(); throw e } finally { conn.release() }
}

/** 折旧汇总（按期间，供列表/看板）：计提张数、金额合计 */
async function depreciationSummary({ period, companyId = 1 }) {
  const p = String(period || '').slice(0, 6)
  const cid = Number(companyId) || 1
  const [[row]] = await pool.query(
    `SELECT COUNT(*) AS count, COALESCE(SUM(monthly_amount),0) AS total
     FROM fixed_asset_depr WHERE company_id = ? AND (? = '' OR period = ?)`,
    [cid, p, p],
  )
  return { period: p || null, count: Number(row.count), total: Number(row.total) }
}

module.exports = { STATUS, listAssets, findAsset, createAsset, updateAsset, deleteAsset, runDepreciation, reverseDepreciation, disposeAsset, depreciationSummary }
