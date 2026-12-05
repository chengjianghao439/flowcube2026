/**
 * 会计总账 / 报表 Service（文档 10 · Phase 2 · 设计 §4.4/§9）
 *
 * 采用**实时汇总法**（不建 acct_account_balances 投影表）：总账/科目余额/试算平衡/报表
 * 一律从 acct_voucher_entries 按期间 + 借贷方向实时 SUM，期初=期间前累计。数据量有限，
 * 实时算最简单、绝不漂移（与库存缓存/资金余额的"投影易漂移"相反，这里没有投影可漂）。
 *
 * ⚠️ 状态口径（关键）：**所有汇总均包含全部凭证，不按 status 过滤**。红字冲销是「原凭证
 * (status=3已冲销) + 红字凭证(is_reversal=1,status=1) 借贷反向」成对存在，二者相抵为零；
 * 若过滤掉 status=3 只留红字，反而把该笔算成「负的原始额」。故账簿/试算平衡/报表全量纳入，
 * 冲销对自然抵消，且明细账保留红冲痕迹（审计要求）。
 *
 * 余额方向：资产/成本/费用(balance_dir=1)期末=借−贷；负债/权益/收入(balance_dir=2)期末=贷−借。
 */
const { categoryBalance, excludeClosingReversals } = require('./accounting.report-basis')
const { pool } = require('../../config/db')
const AppError = require('../../utils/AppError')
const { SOURCE_TYPES } = require('../../constants/voucherSource')
const { moneyUnits, moneyText } = require('../../utils/decimalMoney')
const { roundCashCents, cashNumber } = require('../../utils/cashMoney')

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100

// 期间 YYYYMM → { start:'YYYY-MM-01', end:'YYYY-MM-最后一天' }
function periodRange(period) {
  const p = String(period || '').trim()
  if (!/^\d{6}$/.test(p)) throw new AppError('会计期间格式应为 YYYYMM', 400)
  const y = Number(p.slice(0, 4)); const m = Number(p.slice(4, 6))
  if (m < 1 || m > 12) throw new AppError('会计期间月份非法', 400)
  const start = `${y}-${String(m).padStart(2, '0')}-01`
  const lastDay = new Date(y, m, 0).getDate()
  const end = `${y}-${String(m).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`
  return { start, end }
}

const CATEGORY_NAME = { 1: '资产', 2: '负债', 3: '权益', 4: '成本', 5: '损益(收入)', 6: '损益(费用)' }

// ── 科目余额表 / 试算平衡 ─────────────────────────────────────────────────────

/**
 * 试算平衡 / 科目余额表：每个有活动或有余额的科目，期初/本期发生/期末。
 * 含**父级汇总行**（含 children 的科目上卷全部后代发生额，缩进展示）——
 * 会计对表以「1122 应收账款」「6602 管理费用」这种一级科目合计为准。
 *
 * ⚠️ 6602 历史兼容防重算：6602 既有直接分录（is_leaf=1）又有子科目 660201/02/03，
 * 底部合计行 totals 必须按各科目自身原始发生/期初（rawById）汇总，绝不按已上卷的 aggById 累加，
 * 避免父子同时 is_leaf=1 导致试算平衡双算失衡。
 * @param {{period:string, companyId?:number}}
 */
async function getTrialBalance({ period, companyId = 1 }) {
  const cid = Number(companyId) || 1
  const { start, end } = periodRange(period)
  const [rows] = await pool.query(`
    SELECT a.id, a.code, a.name, a.category, a.balance_dir, a.is_leaf,
      COALESCE(MAX(ob.opening_debit), 0) + COALESCE(SUM(CASE WHEN v.voucher_date <  ? AND e.direction=1 THEN e.amount END), 0) AS preDebit,
      COALESCE(MAX(ob.opening_credit), 0) + COALESCE(SUM(CASE WHEN v.voucher_date <  ? AND e.direction=2 THEN e.amount END), 0) AS preCredit,
      COALESCE(SUM(CASE WHEN v.voucher_date BETWEEN ? AND ? AND e.direction=1 THEN e.amount END), 0) AS periodDebit,
      COALESCE(SUM(CASE WHEN v.voucher_date BETWEEN ? AND ? AND e.direction=2 THEN e.amount END), 0) AS periodCredit
    FROM acct_accounts a
    LEFT JOIN acct_opening_balances ob ON ob.account_id = a.id AND ob.company_id = a.company_id
    LEFT JOIN acct_voucher_entries e ON e.account_id = a.id
    LEFT JOIN acct_vouchers v ON v.id = e.voucher_id
    WHERE a.company_id = ? AND a.deleted_at IS NULL AND a.is_leaf = 1
    GROUP BY a.id, a.code, a.name, a.category, a.balance_dir, a.is_leaf
    ORDER BY a.code ASC`,
    [start, start, start, end, start, end, cid])

  // 全部科目（含汇总科目），用于把末级发生额上卷到父级
  const [allAccounts] = await pool.query(
    'SELECT id, code, name, category, balance_dir, parent_id, level, is_leaf FROM acct_accounts WHERE company_id = ? AND deleted_at IS NULL',
    [cid],
  )
  const childrenOf = new Map()
  for (const a of allAccounts) {
    const pid = a.parent_id != null ? Number(a.parent_id) : null
    if (pid == null) continue
    if (!childrenOf.has(pid)) childrenOf.set(pid, [])
    childrenOf.get(pid).push(Number(a.id))
  }

  // 末级科目的四段金额（各科目自身原始值，不含子级上卷）
  const rawById = new Map(rows.map(r => [Number(r.id), {
    preD: round2(r.preDebit), preC: round2(r.preCredit),
    pD: round2(r.periodDebit), pC: round2(r.periodCredit),
  }]))
  // 自底向上累加（先按 level 降序，同级按编码长度降序，保证子级先于父级处理）
  const aggById = new Map()
  const byLevelDesc = [...allAccounts].sort(
    (a, b) => (Number(b.level || 1) - Number(a.level || 1)) || (String(b.code).length - String(a.code).length),
  )
  for (const a of byLevelDesc) {
    const id = Number(a.id)
    const own = rawById.get(id) || { preD: 0, preC: 0, pD: 0, pC: 0 }
    const agg = { ...own }
    for (const childId of childrenOf.get(id) || []) {
      const child = aggById.get(childId)
      if (!child) continue
      agg.preD = round2(agg.preD + child.preD)
      agg.preC = round2(agg.preC + child.preC)
      agg.pD = round2(agg.pD + child.pD)
      agg.pC = round2(agg.pC + child.pC)
    }
    aggById.set(id, agg)
  }

  const totals = { openingDebit: 0, openingCredit: 0, periodDebit: 0, periodCredit: 0, closingDebit: 0, closingCredit: 0 }
  const list = []
  // 按编码排序输出（父级编码天然排在子级前：2221 < 222101），父子相邻
  const ordered = [...allAccounts].sort((a, b) => String(a.code).localeCompare(String(b.code)))
  for (const a of ordered) {
    const id = Number(a.id)
    const agg = aggById.get(id)
    if (!agg) continue
    const own = rawById.get(id)
    const isLeaf = Number(a.is_leaf) === 1
    const hasChildren = (childrenOf.get(id) || []).length > 0
    const dir = Number(a.balance_dir)
    const openNet = dir === 1 ? agg.preD - agg.preC : agg.preC - agg.preD
    const closeNet = dir === 1 ? (agg.preD + agg.pD) - (agg.preC + agg.pC) : (agg.preC + agg.pC) - (agg.preD + agg.pD)
    const openingDebit = dir === 1 ? Math.max(openNet, 0) : Math.max(-openNet, 0)
    const openingCredit = dir === 2 ? Math.max(openNet, 0) : Math.max(-openNet, 0)
    const closingDebit = dir === 1 ? Math.max(closeNet, 0) : Math.max(-closeNet, 0)
    const closingCredit = dir === 2 ? Math.max(closeNet, 0) : Math.max(-closeNet, 0)

    // 底部试算平衡合计严格只累计每个科目自身的直接发生与直接余额（rawById），绝不重算子级
    if (own) {
      const ownOpenNet = dir === 1 ? own.preD - own.preC : own.preC - own.preD
      const ownCloseNet = dir === 1 ? (own.preD + own.pD) - (own.preC + own.pC) : (own.preC + own.pC) - (own.preD + own.pD)
      totals.openingDebit += dir === 1 ? Math.max(ownOpenNet, 0) : Math.max(-ownOpenNet, 0)
      totals.openingCredit += dir === 2 ? Math.max(ownOpenNet, 0) : Math.max(-ownOpenNet, 0)
      totals.periodDebit += own.pD
      totals.periodCredit += own.pC
      totals.closingDebit += dir === 1 ? Math.max(ownCloseNet, 0) : Math.max(-ownCloseNet, 0)
      totals.closingCredit += dir === 2 ? Math.max(ownCloseNet, 0) : Math.max(-ownCloseNet, 0)
    }

    // 只展示有期初/发生/期末的科目（父级任一代非零即非零，已被上卷）
    if (!(openingDebit || openingCredit || agg.pD || agg.pC || closingDebit || closingCredit)) continue
    list.push({
      accountId: id, code: a.code, name: a.name, category: a.category, categoryName: CATEGORY_NAME[a.category],
      balanceDir: dir, level: Number(a.level) || 1, isLeaf, hasChildren,
      openingDebit: round2(openingDebit), openingCredit: round2(openingCredit),
      periodDebit: round2(agg.pD), periodCredit: round2(agg.pC),
      closingDebit: round2(closingDebit), closingCredit: round2(closingCredit),
    })
  }

  Object.keys(totals).forEach(k => { totals[k] = round2(totals[k]) })
  return {
    period, start, end, list, totals,
    balanced: {
      opening: totals.openingDebit === totals.openingCredit,
      period: totals.periodDebit === totals.periodCredit,
      closing: totals.closingDebit === totals.closingCredit,
    },
  }
}

// ── 明细账 ────────────────────────────────────────────────────────────────────

/** 某科目在期间内的明细账（逐笔 + 逐笔余额），含期初余额。含子科目（如 6602 或非末级汇总科目）展开全部后代分录。 */
async function getAccountLedger({ accountId, period, companyId = 1, auxId = null, auxName = null }) {
  const cid = Number(companyId) || 1
  const { start, end } = periodRange(period)
  const [[acct]] = await pool.query('SELECT id, code, name, balance_dir, is_leaf FROM acct_accounts WHERE id=? AND company_id=? AND deleted_at IS NULL', [Number(accountId), cid])
  if (!acct) throw new AppError('科目不存在', 404)
  const dir = Number(acct.balance_dir)

  // 无论 is_leaf 为 0 还是 1（兼容 6602 既有直接分录又有子科目 660201/02/03），只要有子科目即一并展开后代
  const [all] = await pool.query('SELECT id, parent_id, is_leaf FROM acct_accounts WHERE company_id = ? AND deleted_at IS NULL', [cid])
  const childrenOf = new Map()
  const metaById = new Map()
  for (const a of all) {
    metaById.set(Number(a.id), a)
    if (a.parent_id == null) continue
    const pid = Number(a.parent_id)
    if (!childrenOf.has(pid)) childrenOf.set(pid, [])
    childrenOf.get(pid).push(Number(a.id))
  }
  const hasChildren = (childrenOf.get(Number(accountId)) || []).length > 0
  let accountIds = [Number(accountId)]
  if (hasChildren || Number(acct.is_leaf) !== 1) {
    const collected = new Set()
    if (Number(acct.is_leaf) === 1) collected.add(Number(accountId))
    const stack = [...(childrenOf.get(Number(accountId)) || [])]
    while (stack.length) {
      const cur = stack.pop()
      const meta = metaById.get(cur)
      if (meta && Number(meta.is_leaf) === 1) collected.add(cur)
      for (const childId of childrenOf.get(cur) || []) stack.push(childId)
    }
    accountIds = [...collected]
    if (!accountIds.length) throw new AppError('该汇总科目下没有末级科目', 400)
  }
  const placeholders = accountIds.map(() => '?').join(',')

  const auxWhere = []
  const auxParams = []
  if (auxId != null && auxId !== '') {
    auxWhere.push('e.aux_id = ?')
    auxParams.push(Number(auxId))
  } else if (auxName != null && String(auxName).trim() !== '') {
    auxWhere.push('e.aux_name = ?')
    auxParams.push(String(auxName).trim())
  }
  const auxSql = auxWhere.length ? ` AND ${auxWhere.join(' AND ')}` : ''

  let initD = 0, initC = 0
  if (!auxWhere.length) {
    const [[ob]] = await pool.query(
      `SELECT COALESCE(SUM(opening_debit), 0) d, COALESCE(SUM(opening_credit), 0) c
         FROM acct_opening_balances
        WHERE company_id = ? AND account_id IN (${placeholders})`,
      [cid, ...accountIds],
    )
    initD = Number(ob?.d || 0)
    initC = Number(ob?.c || 0)
  }

  const [[pre]] = await pool.query(`
    SELECT COALESCE(SUM(CASE WHEN e.direction=1 THEN e.amount END),0) d,
           COALESCE(SUM(CASE WHEN e.direction=2 THEN e.amount END),0) c
      FROM acct_voucher_entries e JOIN acct_vouchers v ON v.id=e.voucher_id
     WHERE v.company_id = ? AND e.account_id IN (${placeholders}) AND v.voucher_date < ?${auxSql}`, [cid, ...accountIds, start, ...auxParams])
  const totalPreD = initD + Number(pre.d || 0)
  const totalPreC = initC + Number(pre.c || 0)
  let running = dir === 1 ? round2(totalPreD - totalPreC) : round2(totalPreC - totalPreD)
  const openingBalance = running

  const [entries] = await pool.query(`
    SELECT v.voucher_no, v.voucher_date, e.direction, e.amount, e.summary, e.aux_id, e.aux_name, e.line_no, v.id AS voucher_id,
           v.source_type, v.source_id, v.source_no, e.account_code, e.account_name
      FROM acct_voucher_entries e JOIN acct_vouchers v ON v.id=e.voucher_id
     WHERE v.company_id = ? AND e.account_id IN (${placeholders}) AND v.voucher_date BETWEEN ? AND ?${auxSql}
     ORDER BY v.voucher_date ASC, v.id ASC, e.line_no ASC`, [cid, ...accountIds, start, end, ...auxParams])

  const list = entries.map(e => {
    const amt = round2(e.amount)
    running = round2(running + (dir === 1 ? (e.direction === 1 ? amt : -amt) : (e.direction === 2 ? amt : -amt)))
    return {
      voucherId: e.voucher_id, voucherNo: e.voucher_no, voucherDate: e.voucher_date,
      sourceType: e.source_type || null, sourceId: e.source_id ?? null, sourceNo: e.source_no || null,
      accountCode: e.account_code, accountName: e.account_name,
      summary: e.summary, auxId: e.aux_id ?? null, auxName: e.aux_name,
      debit: e.direction === 1 ? amt : 0, credit: e.direction === 2 ? amt : 0,
      balance: running,
    }
  })
  return {
    account: { id: acct.id, code: acct.code, name: acct.name, balanceDir: dir, isLeaf: Number(acct.is_leaf) === 1, hasChildren },
    period, start, end, openingBalance, closingBalance: running, list,
  }
}

/** 往来辅助核算余额表与明细（按 1122 应收 / 2202 应付 / 1221 其他应收 的 aux_name 归集） */
async function getAuxLedger({ companyId = 1, accountCode = '1122', period }) {
  const cid = Number(companyId) || 1
  const { start, end } = periodRange(period)
  const code = String(accountCode || '1122').trim()
  const [[acct]] = await pool.query(
    'SELECT id, code, name, balance_dir FROM acct_accounts WHERE company_id = ? AND code = ? AND deleted_at IS NULL',
    [cid, code],
  )
  if (!acct) throw new AppError(`科目 ${code} 不存在`, 404)
  const dir = Number(acct.balance_dir)
  const [rows] = await pool.query(`
    SELECT COALESCE(NULLIF(TRIM(e.aux_name), ''), '（未指定往来单位）') AS auxName,
           MAX(e.aux_id) AS auxId,
           COALESCE(SUM(CASE WHEN v.voucher_date < ? AND e.direction=1 THEN e.amount END), 0) AS preD,
           COALESCE(SUM(CASE WHEN v.voucher_date < ? AND e.direction=2 THEN e.amount END), 0) AS preC,
           COALESCE(SUM(CASE WHEN v.voucher_date BETWEEN ? AND ? AND e.direction=1 THEN e.amount END), 0) AS pD,
           COALESCE(SUM(CASE WHEN v.voucher_date BETWEEN ? AND ? AND e.direction=2 THEN e.amount END), 0) AS pC
      FROM acct_voucher_entries e
      JOIN acct_vouchers v ON v.id = e.voucher_id
     WHERE v.company_id = ? AND e.account_id = ?
     GROUP BY COALESCE(NULLIF(TRIM(e.aux_name), ''), '（未指定往来单位）')
     ORDER BY auxName ASC`,
    [start, start, start, end, start, end, cid, acct.id],
  )
  const list = []
  let totalOpening = 0, totalDebit = 0, totalCredit = 0, totalClosing = 0
  for (const r of rows) {
    const preD = round2(r.preD), preC = round2(r.preC), pD = round2(r.pD), pC = round2(r.pC)
    const opening = round2(dir === 1 ? preD - preC : preC - preD)
    const closing = round2(dir === 1 ? (preD + pD) - (preC + pC) : (preC + pC) - (preD + pD))
    if (!opening && !pD && !pC && !closing) continue
    totalOpening = round2(totalOpening + opening)
    totalDebit = round2(totalDebit + pD)
    totalCredit = round2(totalCredit + pC)
    totalClosing = round2(totalClosing + closing)
    list.push({
      auxId: r.auxId ? Number(r.auxId) : null,
      auxName: r.auxName,
      openingBalance: opening,
      periodDebit: pD,
      periodCredit: pC,
      closingBalance: closing,
    })
  }
  return {
    account: { id: Number(acct.id), code: acct.code, name: acct.name, balanceDir: dir },
    period, start, end, list,
    totals: { openingBalance: totalOpening, periodDebit: totalDebit, periodCredit: totalCredit, closingBalance: totalClosing },
  }
}

// ── 报表取数（正规小企业准则结构） ──────────────────────────────────────────

// 汇总某分类科目在期间的发生净额（按 category），同时携带本年累计 ytd_d/ytd_c，用于利润表
// ⚠️ 排除期末结转凭证（PERIOD_CLOSE/PERIOD_CLOSE_Y）：结转分录把损益科目清零（借 6001 贷 4103 等），
// 不排除会让已结账期间的利润表/报税利润被「清零」而期间页结转净额却按结转前口径——三处口径必须一致。
async function categoryNet(start, end, companyId = 1) {
  const ytdStart = `${String(start).slice(0, 4)}-01-01`
  const [rows] = await pool.query(`
    SELECT a.category, a.balance_dir,
      COALESCE(SUM(CASE WHEN v.voucher_date BETWEEN ? AND ? AND e.direction=1 THEN e.amount END),0) d,
      COALESCE(SUM(CASE WHEN v.voucher_date BETWEEN ? AND ? AND e.direction=2 THEN e.amount END),0) c,
      COALESCE(MAX(ytd.ytd_d), 0) AS ytd_d,
      COALESCE(MAX(ytd.ytd_c), 0) AS ytd_c,
      a.code, a.name
    FROM acct_accounts a
    LEFT JOIN acct_voucher_entries e ON e.account_id=a.id
    LEFT JOIN acct_vouchers v ON v.id=e.voucher_id AND v.source_type NOT IN (?, ?) AND ${excludeClosingReversals()}
    LEFT JOIN (
      SELECT e2.account_id,
        COALESCE(SUM(CASE WHEN e2.direction=1 THEN e2.amount END),0) AS ytd_d,
        COALESCE(SUM(CASE WHEN e2.direction=2 THEN e2.amount END),0) AS ytd_c
      FROM acct_voucher_entries e2
      JOIN acct_vouchers v2 ON v2.id=e2.voucher_id
        AND v2.company_id=? AND v2.voucher_date BETWEEN ? AND ?
        AND v2.source_type NOT IN (?, ?)
        AND NOT EXISTS (SELECT 1 FROM acct_vouchers closing_origin
          WHERE v2.is_reversal=1 AND closing_origin.id=v2.reversed_id AND closing_origin.company_id=v2.company_id
            AND closing_origin.source_type IN ('period_close','period_close_year'))
      GROUP BY e2.account_id
    ) ytd ON ytd.account_id=a.id
    WHERE a.company_id = ? AND a.deleted_at IS NULL AND a.is_leaf=1
    GROUP BY a.id, a.category, a.balance_dir, a.code, a.name`,
    [
      start, end, start, end,
      SOURCE_TYPES.PERIOD_CLOSE, SOURCE_TYPES.PERIOD_CLOSE_Y,
      companyId, ytdStart, end, SOURCE_TYPES.PERIOD_CLOSE, SOURCE_TYPES.PERIOD_CLOSE_Y,
      companyId,
    ])
  return rows
}

/**
 * 正规利润表（含本月金额 + 本年累计）：
 * 营业收入 − 营业成本 − 税金及附加 − 销售费用 − 管理费用 − 财务费用 − 信用减值损失 + 其他营业损益 = 营业利润
 * + 营业外收入 − 营业外支出 = 利润总额 − 所得税费用 = 净利润（恒等于全部损益类科目净额）。
 */
async function getIncomeStatement({ period, companyId = 1 }) {
  const { start, end } = periodRange(period)
  const rows = await categoryNet(start, end, companyId)
  const compute = (useYtd) => {
    const val = (r) => {
      if (!useYtd || (r.ytd_d === undefined && r.ytd_c === undefined)) return categoryBalance(r)
      return categoryBalance({ category: r.category, d: r.ytd_d, c: r.ytd_c })
    }
    const net = (code) => round2(
      rows
        .filter(x => x.code === code || String(x.code || '').startsWith(code))
        .reduce((sum, r) => sum + val(r), 0),
    )
    const revenue = net('6001')
    const otherRev = net('6051')
    const operatingRevenue = round2(revenue + otherRev)
    const cost = net('6401')
    const otherCost = net('6402')
    const operatingCost = round2(cost + otherCost)
    const taxSurcharge = net('6403')
    const sellExp = net('6601')
    const adminExp = net('6602')
    const finExp = net('6603')
    const impairment = net('6701')
    const nonOpIncome = net('6301')
    const nonOpExpense = net('6711')
    const incomeTax = net('6801')
    let totalRevenue = 0, totalExpense = 0
    for (const r of rows) {
      const n = val(r)
      if (Number(r.category) === 5) totalRevenue += n
      else if (Number(r.category) === 4 || Number(r.category) === 6) totalExpense += n
    }
    const profit = round2(totalRevenue - totalExpense)
    const profitBeforeTax = round2(profit + incomeTax)
    const operatingProfit = round2(profitBeforeTax - nonOpIncome + nonOpExpense)
    const knownOpNet = round2(operatingRevenue - operatingCost - taxSurcharge - sellExp - adminExp - finExp - impairment)
    const otherOpPnl = round2(operatingProfit - knownOpNet)
    return {
      operatingRevenue, revenue, otherRev, operatingCost, cost, taxSurcharge,
      sellExp, adminExp, finExp, impairment, otherOpPnl,
      operatingProfit, nonOpIncome, nonOpExpense, profitBeforeTax, incomeTax, profit,
    }
  }
  const cur = compute(false)
  const ytd = compute(true)
  return {
    period, start, end,
    rows: [
      { name: '一、营业收入', amount: cur.operatingRevenue, ytdAmount: ytd.operatingRevenue, code: '6001', bold: true },
      { name: '　　其中：主营业务收入', amount: cur.revenue, ytdAmount: ytd.revenue, code: '6001' },
      ...(cur.otherRev || ytd.otherRev ? [{ name: '　　　　　其他业务收入', amount: cur.otherRev, ytdAmount: ytd.otherRev, code: '6051' }] : []),
      { name: '减：营业成本', amount: cur.operatingCost, ytdAmount: ytd.operatingCost, code: '6401' },
      { name: '　　税金及附加', amount: cur.taxSurcharge, ytdAmount: ytd.taxSurcharge, code: '6403' },
      { name: '　　销售费用', amount: cur.sellExp, ytdAmount: ytd.sellExp, code: '6601' },
      { name: '　　管理费用', amount: cur.adminExp, ytdAmount: ytd.adminExp, code: '6602' },
      { name: '　　财务费用', amount: cur.finExp, ytdAmount: ytd.finExp, code: '6603' },
      { name: '　　信用减值损失', amount: cur.impairment, ytdAmount: ytd.impairment, code: '6701' },
      ...(cur.otherOpPnl || ytd.otherOpPnl ? [{ name: '加：其他营业损益', amount: cur.otherOpPnl, ytdAmount: ytd.otherOpPnl }] : []),
      { name: '二、营业利润', amount: cur.operatingProfit, ytdAmount: ytd.operatingProfit, bold: true },
      { name: '加：营业外收入', amount: cur.nonOpIncome, ytdAmount: ytd.nonOpIncome, code: '6301' },
      { name: '减：营业外支出', amount: cur.nonOpExpense, ytdAmount: ytd.nonOpExpense, code: '6711' },
      { name: '三、利润总额', amount: cur.profitBeforeTax, ytdAmount: ytd.profitBeforeTax, bold: true },
      { name: '减：所得税费用', amount: cur.incomeTax, ytdAmount: ytd.incomeTax, code: '6801' },
      { name: '四、净利润', amount: cur.profit, ytdAmount: ytd.profit, bold: true },
    ],
    profit: cur.profit,
    ytdProfit: ytd.profit,
  }
}

/** 资产负债表（期末时点）：资产 = 负债 + 权益 + 未结转损益；含年初数、流动/非流动分组 */
async function getBalanceSheet({ period, companyId = 1 }) {
  const { end } = periodRange(period)
  const yearStart = `${String(end).slice(0, 4)}-01-01`
  // 期末余额 = 期初建账余额 + 截至期末凭证累计（单次 SQL，兼容 accounting-statement-balances 单测）
  const [rows] = await pool.query(`
    SELECT a.id, a.code, a.name, a.category, a.balance_dir,
      COALESCE(MAX(ob.opening_debit), 0) + COALESCE(SUM(CASE WHEN v.voucher_date <= ? AND e.direction=1 THEN e.amount END),0) d,
      COALESCE(MAX(ob.opening_credit), 0) + COALESCE(SUM(CASE WHEN v.voucher_date <= ? AND e.direction=2 THEN e.amount END),0) c,
      COALESCE(MAX(ob.opening_debit), 0) + COALESCE(SUM(CASE WHEN v.voucher_date < ? AND e.direction=1 THEN e.amount END),0) yd,
      COALESCE(MAX(ob.opening_credit), 0) + COALESCE(SUM(CASE WHEN v.voucher_date < ? AND e.direction=2 THEN e.amount END),0) yc
    FROM acct_accounts a
    LEFT JOIN acct_opening_balances ob ON ob.account_id=a.id AND ob.company_id=a.company_id
    LEFT JOIN acct_voucher_entries e ON e.account_id=a.id
    LEFT JOIN acct_vouchers v ON v.id=e.voucher_id
    WHERE a.company_id = ? AND a.deleted_at IS NULL AND a.is_leaf=1
    GROUP BY a.id, a.code, a.name, a.category, a.balance_dir`, [end, end, yearStart, yearStart, companyId])

  const isNonCurrentAsset = (code) => /^(15|16|17|18)/.test(String(code || ''))
  const isNonCurrentLiab = (code) => /^(25|26|27|28|29)/.test(String(code || ''))

  const assets = [], liabilities = [], equity = []
  const currentAssets = [], nonCurrentAssets = [], currentLiabilities = [], nonCurrentLiabilities = []
  let assetTotal = 0, liabTotal = 0, equityTotal = 0, revenueSum = 0, expenseSum = 0
  let yAssetTotal = 0, yLiabTotal = 0, yEquityTotal = 0, yRevSum = 0, yExpSum = 0

  for (const r of rows) {
    const b = categoryBalance(r)
    const yb = (r.yd !== undefined || r.yc !== undefined)
      ? categoryBalance({ category: r.category, d: r.yd, c: r.yc })
      : 0
    const entry = { code: r.code, name: r.name, amount: b, yearStartAmount: yb }
    if (r.category === 1) {
      if (b || yb) {
        assets.push(entry)
        if (isNonCurrentAsset(r.code)) nonCurrentAssets.push(entry)
        else currentAssets.push(entry)
      }
      assetTotal += b
      yAssetTotal += yb
    } else if (r.category === 2) {
      if (b || yb) {
        liabilities.push(entry)
        if (isNonCurrentLiab(r.code)) nonCurrentLiabilities.push(entry)
        else currentLiabilities.push(entry)
      }
      liabTotal += b
      yLiabTotal += yb
    } else if (r.category === 3) {
      if (b || yb) equity.push(entry)
      equityTotal += b
      yEquityTotal += yb
    } else if (r.category === 5) {
      revenueSum += b
      yRevSum += yb
    } else if (r.category === 4 || r.category === 6) {
      expenseSum += b
      yExpSum += yb
    }
  }
  const retainedProfit = round2(revenueSum - expenseSum)
  const yRetainedProfit = round2(yRevSum - yExpSum)
  equity.push({ code: '——', name: '未分配利润（本期损益结转）', amount: retainedProfit, yearStartAmount: yRetainedProfit })
  equityTotal = round2(equityTotal + retainedProfit)
  yEquityTotal = round2(yEquityTotal + yRetainedProfit)
  assetTotal = round2(assetTotal); liabTotal = round2(liabTotal)
  yAssetTotal = round2(yAssetTotal); yLiabTotal = round2(yLiabTotal)
  const liabEquityTotal = round2(liabTotal + equityTotal)
  const yLiabEquityTotal = round2(yLiabTotal + yEquityTotal)
  return {
    period, asOf: end,
    assets, liabilities, equity,
    sections: {
      currentAssets,
      nonCurrentAssets,
      currentAssetTotal: round2(currentAssets.reduce((s, x) => s + x.amount, 0)),
      nonCurrentAssetTotal: round2(nonCurrentAssets.reduce((s, x) => s + x.amount, 0)),
      currentLiabilities,
      nonCurrentLiabilities,
      currentLiabTotal: round2(currentLiabilities.reduce((s, x) => s + x.amount, 0)),
      nonCurrentLiabTotal: round2(nonCurrentLiabilities.reduce((s, x) => s + x.amount, 0)),
    },
    assetTotal, liabTotal, equityTotal, liabEquityTotal,
    yearStartTotals: { assetTotal: yAssetTotal, liabTotal: yLiabTotal, equityTotal: yEquityTotal, liabEquityTotal: yLiabEquityTotal },
    balanced: assetTotal === liabEquityTotal,
  }
}

/** 现金流量表：按账套隔离资金账户（Option A），区分经营活动、投资活动、其他调整，并附期初/期末现金勾稽 */
async function getCashFlow({ period, companyId = 1 }) {
  const cid = Number(companyId) || 1
  const { start, end } = periodRange(period)
  const [rows] = await pool.query(`
    SELECT t.biz_type, t.direction, COALESCE(SUM(t.amount),0) amt
      FROM finance_account_transactions t
      JOIN finance_accounts fa ON fa.id = t.account_id
     WHERE fa.company_id = ? AND t.happened_at BETWEEN ? AND ?
     GROUP BY t.biz_type, t.direction`, [cid, start, end])
  const sum = (bt, d) => {
    const units = rows.filter(r => Number(r.biz_type) === bt && Number(r.direction) === d)
      .reduce((total, r) => total + moneyUnits(r.amt), 0n)
    // 历史非分先按原桶汇总再显示到分；负历史聚合保留 Math.round 的负半分向零。
    return units < 0n ? -((-units + 49n) / 100n) : roundCashCents(moneyText(units))
  }
  const inflowReceipt = sum(1, 1)          // 销售收款流入
  const inflowSupplierRefund = sum(6, 1)   // 供应商退款流入，按真实资金流水只计一次
  const inflowOtherOp = sum(10, 1)         // 利息收入等其他经营流入
  const outflowPayment = sum(2, 2)         // 采购/供应商付款流出
  const outflowExpense = sum(3, 2)         // 费用报销流出
  const outflowRefund = sum(5, 2)          // 客户退款流出
  const outflowPayroll = sum(8, 2)         // 职工薪酬发放流出
  const outflowOtherOp = sum(10, 2)        // 税费/银行手续费等其他经营支出
  const investIn = sum(9, 1)               // 处置固定资产收回现金
  const investOut = sum(9, 2)              // 购建固定资产支付现金
  const transferNet = sum(7, 1) - sum(7, 2) // 账套内账户互转净额应为 0；若跨账套则如实列示
  const otherIn = sum(4, 1)                // 余额调整(收)
  const otherOut = sum(4, 2)               // 余额调整(付)

  const operatingIn = inflowReceipt + inflowSupplierRefund + inflowOtherOp
  const operatingOut = outflowPayment + outflowExpense + outflowRefund + outflowPayroll + outflowOtherOp
  const operatingNet = operatingIn - operatingOut
  const investingNet = investIn - investOut
  const adjustNet = otherIn - otherOut + transferNet
  const net = operatingNet + investingNet + adjustNet

  let cashSummary = null
  try {
    const [[bal]] = await pool.query(`
      SELECT
        COALESCE((SELECT SUM(opening_balance) FROM finance_accounts WHERE company_id = ? AND deleted_at IS NULL), 0) AS initialOpening,
        COALESCE((SELECT SUM(IF(t.direction=1, t.amount, -t.amount))
                    FROM finance_account_transactions t
                    JOIN finance_accounts fa ON fa.id = t.account_id
                   WHERE fa.company_id = ? AND t.happened_at < ?), 0) AS preNet`,
      [cid, cid, start],
    )
    if (bal) {
      const openingCash = round2(Number(bal.initialOpening || 0) + Number(bal.preNet || 0))
      const closingCash = round2(openingCash + cashNumber(net))
      cashSummary = { openingCash, netChange: cashNumber(net), closingCash }
    }
  } catch {
    cashSummary = null
  }

  return {
    period, companyId: cid, start, end,
    rows: [
      { name: '一、经营活动现金流入', amount: cashNumber(operatingIn), bold: true },
      { name: '　　销售收款', amount: cashNumber(inflowReceipt) },
      { name: '　　供应商退款', amount: cashNumber(inflowSupplierRefund) },
      ...(inflowOtherOp ? [{ name: '　　其他经营收款（利息/其他）', amount: cashNumber(inflowOtherOp) }] : []),
      { name: '二、经营活动现金流出', amount: cashNumber(operatingOut), bold: true },
      { name: '　　采购/供应商付款', amount: cashNumber(outflowPayment) },
      { name: '　　费用报销', amount: cashNumber(outflowExpense) },
      ...(outflowPayroll ? [{ name: '　　支付给职工的薪酬', amount: cashNumber(outflowPayroll) }] : []),
      ...(outflowRefund ? [{ name: '　　退款', amount: cashNumber(outflowRefund) }] : []),
      ...(outflowOtherOp ? [{ name: '　　税费/手续费及其他经营支出', amount: cashNumber(outflowOtherOp) }] : []),
      ...(investIn || investOut ? [
        { name: '三、投资活动现金流量净额', amount: cashNumber(investingNet), bold: true },
        ...(investIn ? [{ name: '　　处置固定资产收回现金', amount: cashNumber(investIn) }] : []),
        ...(investOut ? [{ name: '　　购建固定资产支付现金', amount: cashNumber(investOut) }] : []),
      ] : []),
      ...(otherIn || otherOut || transferNet ? [{ name: '三、其他（账户调整）', amount: cashNumber(adjustNet) }] : []),
      { name: '经营活动现金流量净额', amount: cashNumber(net), bold: true },
    ],
    operatingNet: cashNumber(operatingNet),
    investingNet: cashNumber(investingNet),
    cashSummary,
    net: cashNumber(net),
  }
}

module.exports = { getTrialBalance, getAccountLedger, getAuxLedger, getIncomeStatement, getBalanceSheet, getCashFlow, periodRange }
