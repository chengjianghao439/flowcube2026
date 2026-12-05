const { excludeClosingReversals } = require('./accounting.report-basis')
const { pool } = require('../../config/db')
const AppError = require('../../utils/AppError')
const { SOURCE_TYPES } = require('../../constants/voucherSource')
const { periodRange } = require('./accounting.ledger.service')

/**
 * 替代报税数据支持（文档10 完整会计准则 · 功能5）。
 *
 * 从会计数据（科目发生额/余额）实时投影报税口径，产出一张"申报表要素"：
 *   - 增值税：销项税额（222102 贷方）/ 进项税额（222101 借方）/ 应纳税额
 *   - 所得税：利润总额（损益科目净额）/ 纳税调整后所得 / 应纳所得税额（25% 可配）
 * 税会差异用手工调整项（tax_filing_adjustments）。不改凭证，纯只读投影 + 可导出。
 */

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100

async function loadAdjustments(companyId, period, taxType) {
  const [rows] = await pool.query(
    'SELECT adjust_item, amount FROM tax_filing_adjustments WHERE company_id=? AND period=? AND tax_type=?',
    [Number(companyId) || 1, period, taxType],
  )
  return rows.map(r => ({ item: r.adjust_item, amount: Number(r.amount) }))
}

/** 科目某期间借/贷发生额（按 company_id + 期间过滤） */
async function accountTurnover(companyId, period, code) {
  const { start, end } = periodRange(period)
  const [[row]] = await pool.query(
    `SELECT
       COALESCE(SUM(CASE WHEN e.direction=1 THEN e.amount END),0) AS d,
       COALESCE(SUM(CASE WHEN e.direction=2 THEN e.amount END),0) AS c
     FROM acct_voucher_entries e
     JOIN acct_vouchers v ON v.id=e.voucher_id
     JOIN acct_accounts a ON a.id=e.account_id
     WHERE a.company_id=? AND a.code=? AND a.deleted_at IS NULL
       AND v.company_id=? AND v.voucher_date BETWEEN ? AND ?`,
    [Number(companyId) || 1, code, Number(companyId) || 1, start, end],
  )
  return { debit: Number(row.d), credit: Number(row.c) }
}

/** 科目截止某日前的借/贷累计（用于计算上期留抵税额） */
async function accountPreTurnover(companyId, start, code) {
  const [[row]] = await pool.query(
    `SELECT
       COALESCE(SUM(CASE WHEN e.direction=1 THEN e.amount END),0) AS d,
       COALESCE(SUM(CASE WHEN e.direction=2 THEN e.amount END),0) AS c
     FROM acct_voucher_entries e
     JOIN acct_vouchers v ON v.id=e.voucher_id
     JOIN acct_accounts a ON a.id=e.account_id
     WHERE a.company_id=? AND a.code=? AND a.deleted_at IS NULL
       AND v.company_id=? AND v.voucher_date < ?`,
    [Number(companyId) || 1, code, Number(companyId) || 1, start],
  )
  return { debit: Number(row.d), credit: Number(row.c) }
}

/** 科目截止某日（含当日）的借/贷累计（用于待认证进项税 222104 期末余额） */
async function accountCumulativeTurnover(companyId, end, code) {
  const [[row]] = await pool.query(
    `SELECT
       COALESCE(SUM(CASE WHEN e.direction=1 THEN e.amount END),0) AS d,
       COALESCE(SUM(CASE WHEN e.direction=2 THEN e.amount END),0) AS c
     FROM acct_voucher_entries e
     JOIN acct_vouchers v ON v.id=e.voucher_id
     JOIN acct_accounts a ON a.id=e.account_id
     WHERE a.company_id=? AND a.code=? AND a.deleted_at IS NULL
       AND v.company_id=? AND v.voucher_date <= ?`,
    [Number(companyId) || 1, code, Number(companyId) || 1, end],
  )
  return { debit: Number(row.d), credit: Number(row.c) }
}

/** 损益净额（收入贷−借、费用借−贷），= 利润表净利润同口径；ytd=true 时按本年累计（YYYY01..period） */
async function profitAndLoss(companyId, period, { ytd = false } = {}) {
  const { start, end } = periodRange(period)
  const rangeStart = ytd ? `${String(period).slice(0, 4)}-01-01` : start
  const [rows] = await pool.query(
    `SELECT a.category,
       COALESCE(SUM(CASE WHEN e.direction=1 THEN e.amount END),0) AS d,
       COALESCE(SUM(CASE WHEN e.direction=2 THEN e.amount END),0) AS c
     FROM acct_voucher_entries e
     JOIN acct_vouchers v ON v.id=e.voucher_id
        AND v.source_type NOT IN (?, ?) AND ${excludeClosingReversals()}
     JOIN acct_accounts a ON a.id=e.account_id
     WHERE a.company_id=? AND a.is_leaf=1 AND a.category IN (4,5,6) AND a.deleted_at IS NULL
       AND v.company_id=? AND v.voucher_date BETWEEN ? AND ?
     GROUP BY a.category`,
    [SOURCE_TYPES.PERIOD_CLOSE, SOURCE_TYPES.PERIOD_CLOSE_Y, Number(companyId) || 1, Number(companyId) || 1, rangeStart, end],
  )
  let revenue = 0, expense = 0
  for (const r of rows) {
    if (Number(r.category) === 5) revenue += Number(r.c) - Number(r.d)
    else if (Number(r.category) === 4 || Number(r.category) === 6) expense += Number(r.d) - Number(r.c)
  }
  return { revenue: round2(revenue), expense: round2(expense), profit: round2(revenue - expense) }
}

/**
 * 增值税申报要素（含上期留抵与期末留抵结转）：
 *   - 销项 222102（本期贷−借）
 *   - 进项 222101（本期借−贷，含认证转入的进项税）
 *   - 上期留抵 priorCarryover = max(截止期初 222101 净借 − 222102 净贷, 0)
 *     （扣除已通过 VAT_TRANSFER 结转入 222103 的金额；未做月结转时仍可准确反映留抵）
 *   - 应纳税额 = max(销项 − 进项 − 上期留抵 + 调整, 0)
 *   - 期末留抵 = max(-(销项 − 进项 − 上期留抵 + 调整), 0)
 */
async function getVatReport({ companyId = 1, period }) {
  if (!/^\d{6}$/.test(String(period || ''))) throw new AppError('请提供申报期间 YYYYMM', 400)
  const cid = Number(companyId) || 1
  const p = String(period)
  const { start, end } = periodRange(p)
  const [salesTax, inputTax, preSales, preInput, pendingInput, adjustments] = await Promise.all([
    accountTurnover(cid, p, '222102'),
    accountTurnover(cid, p, '222101'),
    accountPreTurnover(cid, start, '222102'),
    accountPreTurnover(cid, start, '222101'),
    accountCumulativeTurnover(cid, end, '222104'),
    loadAdjustments(cid, p, 1),
  ])
  const adjustTotal = round2(adjustments.reduce((s, a) => s + a.amount, 0))
  const sales = round2(salesTax.credit - salesTax.debit)
  const input = round2(inputTax.debit - inputTax.credit)
  const preNetInput = round2((preInput.debit - preInput.credit) - (preSales.credit - preSales.debit))
  const priorCarryover = Math.max(0, preNetInput)
  const netBeforeClamp = round2(sales - input - priorCarryover + adjustTotal)
  const taxDue = Math.max(0, netBeforeClamp)
  const endingCarryover = Math.max(0, round2(-netBeforeClamp))
  const pendingInputBalance = round2(pendingInput.debit - pendingInput.credit)
  return {
    period: p, companyId: cid,
    salesTaxAmount: sales,
    inputTaxAmount: input,
    priorCarryover,
    endingCarryover,
    pendingInputVat: pendingInputBalance,
    netPayable: round2(sales - input - priorCarryover),
    adjustments: adjustments.map(a => ({ ...a })),
    taxDue,
  }
}

/** 所得税申报要素：按本年累计利润总额（YYYY01..period，支持年内盈亏互抵）+ 调整 = 应纳税所得额 → 可配税率（默认 25%，支持小微 5% / 高新 15% / 免税 0%） */
async function getIncomeTaxReport({ companyId = 1, period, taxRate = 0.25 }) {
  if (!/^\d{6}$/.test(String(period || ''))) throw new AppError('请提供申报期间 YYYYMM', 400)
  const cid = Number(companyId) || 1
  const p = String(period)
  periodRange(p)
  const rate = taxRate === undefined || taxRate === null || taxRate === '' ? 0.25 : Number(taxRate)
  if (!Number.isFinite(rate) || rate < 0 || rate > 1) {
    throw new AppError('所得税税率须在 0 到 1 之间', 400)
  }
  const [plPeriod, plYtd, adjustments] = await Promise.all([
    profitAndLoss(cid, p, { ytd: false }),
    profitAndLoss(cid, p, { ytd: true }),
    loadAdjustments(cid, p, 2),
  ])
  const adjustTotal = round2(adjustments.reduce((s, a) => s + a.amount, 0))
  const taxableIncome = round2(Math.max(0, plYtd.profit + adjustTotal))
  const taxDue = round2(taxableIncome * rate)
  return {
    period: p, companyId: cid,
    revenue: plPeriod.revenue,
    expense: plPeriod.expense,
    profitTotal: plPeriod.profit,
    ytdRevenue: plYtd.revenue,
    ytdExpense: plYtd.expense,
    ytdProfit: plYtd.profit,
    adjustments: adjustments.map(a => ({ ...a })),
    taxableIncome,
    taxRate: rate,
    taxDue,
  }
}

// ── 调整项 CRUD ────────────────────────────────────────────────────────

async function listAdjustments({ companyId = 1, period, taxType }) {
  const cid = Number(companyId) || 1
  const conds = ['company_id = ?']
  const params = [cid]
  if (period) { conds.push('period = ?'); params.push(String(period)) }
  if (taxType) { conds.push('tax_type = ?'); params.push(Number(taxType)) }
  const [rows] = await pool.query(
    `SELECT * FROM tax_filing_adjustments WHERE ${conds.join(' AND ')} ORDER BY period DESC, tax_type ASC, id ASC`,
    params,
  )
  return rows.map(r => ({
    id: Number(r.id), period: r.period, taxType: Number(r.tax_type),
    adjustItem: r.adjust_item, amount: Number(r.amount), remark: r.remark,
  }))
}

async function upsertAdjustment({ companyId = 1, period, taxType, adjustItem, amount, remark }, operatorId) {
  const cid = Number(companyId) || 1
  if (!/^\d{6}$/.test(String(period || ''))) throw new AppError('请提供期间 YYYYMM', 400)
  periodRange(period)
  if (![1, 2].includes(Number(taxType))) throw new AppError('税种无效：1增值税 2所得税', 400)
  if (!String(adjustItem || '').trim()) throw new AppError('请填写调整项名称', 400)
  await pool.query(
    `INSERT INTO tax_filing_adjustments (company_id, period, tax_type, adjust_item, amount, remark, created_by)
     VALUES (?,?,?,?,?,?,?)
     ON DUPLICATE KEY UPDATE amount=VALUES(amount), remark=VALUES(remark)`,
    [cid, String(period), Number(taxType), String(adjustItem).trim(), Number(amount) || 0, remark || null, operatorId ?? null],
  )
  return { period: String(period), taxType: Number(taxType), adjustItem: String(adjustItem).trim() }
}

async function removeAdjustment(id, companyId = 1) {
  const [r] = await pool.query(
    'DELETE FROM tax_filing_adjustments WHERE id = ? AND company_id = ?',
    [Number(id), Number(companyId) || 1],
  )
  if (!r.affectedRows) throw new AppError('调整项不存在', 404)
  return { id: Number(id) }
}

module.exports = { getVatReport, getIncomeTaxReport, listAdjustments, upsertAdjustment, removeAdjustment }
