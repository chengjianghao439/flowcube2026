/**
 * 会计期末结转与期间锁定（用户 2026-08-09 确认：本系统是正式账）。
 *
 * 规则：
 *  - 期间结账（acct_periods.status=2）后，该期间的凭证禁止新建/红冲/删除/重算生成——要改先反结账。
 *  - 结账前置：当期损益（category 4/5/6）必须已结转到 4103 本年利润，且结转凭证内容与当前业务
 *    重算结果一致（source_hash 比对）——不允许"结转了但之后又来了新业务凭证"的半新不旧状态结账；
 *    12 月 additionally 要求「4103 → 4104 利润分配」的年结凭证同样是最新的。
 *  - 结转凭证走 voucher-engine 的 upsertVoucher（UNIQUE(source_type,source_id) 幂等 + source_hash
 *    跳过未变），与业务凭证同一套语义；损益全零的期间不产生结转凭证（not_required）。
 */
const { excludeClosingReversals } = require('./accounting.report-basis')
const { pool } = require('../../config/db')
const AppError = require('../../utils/AppError')
const logger = require('../../utils/logger')
const { beijingTodayYmd } = require('../../utils/backendTime')
const engine = require('./voucher-engine')
const { SOURCE_TYPES } = require('../../constants/voucherSource')
const { lockAccountingCompany } = require('./accounting.period-lock')

const PERIOD_RE = /^\d{6}$/

function assertPeriodFormat(period) {
  const p = String(period || '')
  if (!PERIOD_RE.test(p)) throw new AppError('会计期间格式应为 YYYYMM', 400)
  const m = Number(p.slice(4, 6))
  if (m < 1 || m > 12) throw new AppError('会计期间月份非法', 400)
  return p
}

function periodRange(period) {
  const p = assertPeriodFormat(period)
  const y = Number(p.slice(0, 4)), m = Number(p.slice(4, 6))
  const start = `${p.slice(0, 4)}-${p.slice(4, 6)}-01`
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate()
  const end = `${p.slice(0, 4)}-${p.slice(4, 6)}-${String(lastDay).padStart(2, '0')}`
  return { start, end, lastDay }
}

/** 期间已结账则抛 409。所有落凭证的写路径都必须先过这道闸。 */
async function assertPeriodOpen(conn, period, companyId = 1) {
  const p = assertPeriodFormat(period)
  await lockAccountingCompany(conn, companyId)
  const [[row]] = await conn.query('SELECT status FROM acct_periods WHERE period = ? AND company_id = ? FOR UPDATE', [p, companyId])
  if (row && Number(row.status) === 2) {
    throw new AppError(`会计期间 ${p} 已结账，凭证不可变动；如需调整请先反结账`, 409, 'ACCT_PERIOD_CLOSED')
  }
}

/** 当期损益类末级科目的本期净额（收入=贷−借；费用=借−贷），用于构造结转分录 */
async function loadPlNets(conn, period, companyId = 1) {
  const { start, end } = periodRange(period)
  const [rows] = await conn.query(
    `SELECT a.code, a.name, a.category, a.balance_dir,
            COALESCE(SUM(CASE WHEN e.direction=1 THEN e.amount END),0) AS d,
            COALESCE(SUM(CASE WHEN e.direction=2 THEN e.amount END),0) AS c
       FROM acct_accounts a
       JOIN acct_voucher_entries e ON e.account_id = a.id
       JOIN acct_vouchers v ON v.id = e.voucher_id
        AND v.voucher_date BETWEEN ? AND ?
        AND v.source_type NOT IN (?, ?) AND ${excludeClosingReversals()}
      WHERE a.company_id = ? AND a.deleted_at IS NULL AND a.is_leaf = 1 AND a.category IN (4, 5, 6)
      GROUP BY a.id, a.code, a.name, a.category, a.balance_dir
      ORDER BY a.code ASC`,
    // INNER JOIN + ON 条件：范围/来源过滤交给 JOIN，行不命中直接不参与——
    // 之前用 LEFT JOIN 时范围外的凭证留成 NULL 行，SUM 照常加进去，等于全期汇总
    [start, end, SOURCE_TYPES.PERIOD_CLOSE, SOURCE_TYPES.PERIOD_CLOSE_Y, companyId],
  )
  return rows.map(r => ({
    code: r.code, name: r.name, category: Number(r.category),
    // 净额统一表达：>0 表示在该科目正常方向上的净发生（收入>0=赚、费用>0=花了）
    net: engine.round2(Number(r.category) === 5 ? Number(r.c) - Number(r.d) : Number(r.d) - Number(r.c)),
  })).filter(r => r.net !== 0)
}

/**
 * 构造某期间的损益结转 spec（收入/费用清零，差额落 4103 本年利润）。
 * 损益全零返回 null（该期间无需结转）。
 */
async function buildPlClosingSpec(conn, period, companyId = 1) {
  const { end } = periodRange(period)
  const nets = await loadPlNets(conn, period, companyId)
  if (!nets.length) return null
  const legs = []
  let profit = 0
  for (const n of nets) {
    // 清零方向：正常方向的净额 → 反方向结平
    legs.push({ code: n.code, direction: n.net > 0 ? (n.category === 5 ? 1 : 2) : (n.category === 5 ? 2 : 1), amount: Math.abs(n.net), summary: `期末结转 ${n.name}` })
    profit += n.category === 5 ? n.net : -n.net
  }
  profit = engine.round2(profit)
  if (profit > 0) legs.push({ code: '4103', direction: 2, amount: profit, summary: '结转本期利润' })
  else if (profit < 0) legs.push({ code: '4103', direction: 1, amount: -profit, summary: '结转本期亏损' })
  // 净利润为零仍须结平非零损益科目；仅省略没有金额的 4103 差额腿。
  return {
    sourceType: SOURCE_TYPES.PERIOD_CLOSE, sourceId: Number(period), sourceNo: `结转-${period}`,
    voucherDate: end, summary: `${period} 期末损益结转`, legs,
  }
}

/**
 * 构造年结 spec（仅 12 月）：4103 本年利润全年净额转 4104 利润分配。
 * 全年净利润 = 4103 贷方−借方（含各月损益结转）；净额为 0 返回 null。
 *
 * 必须排除**年结凭证自身**（2026-09-18 审计 P1）：本函数产出的凭证正是「借 4103 / 贷 4104」，
 * 若把它也算进来，生成后 4103 被自身借方冲平 → profit 变 0 → 返回 null → closingStatus 判为
 * 'stale' → closePeriod 永远拒绝结账（12 月无出路）；人工冲销后原凭证 status=3 又被
 * upsertVoucher 永久跳过，状态反转成 'missing' 继续拒绝。排除后 yspec 在任何状态下都等于
 * 当前应记金额，source_hash 可稳定比对为 current。
 */
async function buildYearClosingSpec(conn, period, companyId = 1) {
  const y = period.slice(0, 4)
  const [[row]] = await conn.query(
    `SELECT COALESCE(SUM(CASE WHEN e.direction=2 THEN e.amount END),0) AS c,
            COALESCE(SUM(CASE WHEN e.direction=1 THEN e.amount END),0) AS d
       FROM acct_voucher_entries e
       JOIN acct_vouchers v ON v.id = e.voucher_id
       JOIN acct_accounts a ON a.id = e.account_id
      WHERE a.code = '4103' AND a.company_id = ? AND a.deleted_at IS NULL
        AND v.source_type <> ? AND ${excludeClosingReversals(true)}
        AND v.voucher_date BETWEEN ? AND ?`,
    [companyId, SOURCE_TYPES.PERIOD_CLOSE_Y, `${y}-01-01`, `${y}-12-31`],
  )
  const profit = engine.round2(Number(row.c) - Number(row.d))
  if (profit === 0) return null
  const legs = profit > 0
    ? [{ code: '4103', direction: 1, amount: profit, summary: '年结转出净利润' },
       { code: '4104', direction: 2, amount: profit, summary: '净利润转入利润分配' }]
    : [{ code: '4104', direction: 1, amount: -profit, summary: '净亏损转入利润分配' },
       { code: '4103', direction: 2, amount: -profit, summary: '年结转出净亏损' }]
  return {
    sourceType: SOURCE_TYPES.PERIOD_CLOSE_Y, sourceId: Number(y), sourceNo: `年结-${y}`,
    voucherDate: `${y}-12-31`, summary: `${y} 年度利润结转`, legs,
  }
}

async function currentClosingVoucher(conn, companyId, sourceType, sourceId) {
  const [[voucher]] = await conn.query(
    `SELECT v.id, v.source_hash, v.status FROM acct_vouchers root
       JOIN acct_vouchers v ON (v.id=root.id OR v.source_root_id=root.id)
        AND v.company_id=root.company_id AND v.is_reversal=0
      WHERE root.company_id=? AND root.source_type=? AND root.source_id=?
      ORDER BY v.id DESC LIMIT 1`, [companyId,sourceType,sourceId])
  return voucher
}

function closingFreshness(spec, voucher) {
  const active = voucher && Number(voucher.status) !== 3
  if (!spec) return active ? 'stale' : 'not_required'
  if (!active) return 'missing'
  return voucher.source_hash === engine.hashSpec(spec.voucherDate,spec.legs) ? 'current' : 'stale'
}

async function closingStatus(conn, period, companyId = 1) {
  const spec = await buildPlClosingSpec(conn,period,companyId)
  const voucher = await currentClosingVoucher(conn,companyId,SOURCE_TYPES.PERIOD_CLOSE,Number(period))
  let year = null
  if (period.endsWith('12')) {
    const yearSpec = await buildYearClosingSpec(conn,period,companyId)
    const yearVoucher = await currentClosingVoucher(conn,companyId,SOURCE_TYPES.PERIOD_CLOSE_Y,Number(period.slice(0,4)))
    year = closingFreshness(yearSpec,yearVoucher)
  }
  return { pl:closingFreshness(spec,voucher), year }
}

/** 结转快照写入（文档10 功能3）：把结转凭证各分录落 acct_closing_details，供追溯。 */
async function writeClosingDetails(conn, companyId, period, closingType, voucherId, legs) {
  for (const l of legs) {
    const amount = engine.round2(l.amount)
    if (amount <= 0) continue
    await conn.query(
      `INSERT INTO acct_closing_details (company_id, period, closing_type, closing_voucher_id, source_account_code, source_account_name, amount, direction)
       VALUES (?,?,?,?,?,?,?,?)`,
      [Number(companyId) || 1, period, closingType, voucherId, l.code, l.summary || l.code, amount, l.direction],
    )
  }
}

/** 生成/重生成某期间的结转凭证（12 月连带年结凭证）。期间已结账则拒。 */
async function generateClosingVouchers(period, userId, companyId = 1) {
  const p = assertPeriodFormat(period)
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    await assertPeriodOpen(conn, p, companyId)
    const accountMap = await engine.loadAccountMap(conn, companyId)
    const allocSeq = await engine.makeSeqAllocator(conn, companyId)
    const results = []
    // 年结必须在本月损益结转完成后重读 4103。
    for (const annual of p.endsWith('12') ? [false,true] : [false]) {
      const sourceType = annual ? SOURCE_TYPES.PERIOD_CLOSE_Y : SOURCE_TYPES.PERIOD_CLOSE
      const sourceId = Number(annual ? p.slice(0,4) : p)
      let spec = await (annual ? buildYearClosingSpec : buildPlClosingSpec)(conn,p,companyId)
      if (!spec) {
        const previous = await currentClosingVoucher(conn,companyId,sourceType,sourceId)
        if (!previous || Number(previous.status) === 3) continue
        // 归零仍须冲回最后一版实际分录；保留原凭证、明细及来源锚点供以后追溯。
        spec = {sourceType,sourceId,voucherDate:periodRange(p).end,legs:[]}
      }
      const r = await engine.upsertVoucher(conn,spec,accountMap,allocSeq,userId,companyId)
      if (r.skipped && r.reason === 'reversed') {
        const kind = annual ? '年终结转' : '损益结转'
        throw new AppError(`${p} 的${kind}凭证已人工冲销，请核对冲销记录后处理`,409,
          annual ? 'ACCT_YEAR_CLOSING_VOUCHER_REVERSED' : 'ACCT_CLOSING_VOUCHER_REVERSED',
          {voucherId:r.id, period:p})
      }
      results.push({kind:annual ? '年终结转' : '损益结转',...r})
      if ((r.created || r.updated) && spec.legs.length) {
        await writeClosingDetails(conn,companyId,p,annual ? 'year' : 'pl_month',r.id,spec.legs)
      }
    }
    const status = await closingStatus(conn, p, companyId)
    await conn.commit()
    logger.info(`生成结转凭证 period=${p}`, { userId, results }, 'accounting')
    return { period: p, generated: results.length, results, status }
  } catch (e) { await conn.rollback(); throw e }
  finally { conn.release() }
}

/** 结账：完整业务凭证校验 + 盘点/报废/固资折旧/跨期补录 + 损益结转最新性校验 */
async function closePeriod(period, operator, companyId = 1) {
  const p = assertPeriodFormat(period)
  const cid = Number(companyId) || 1
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    await lockAccountingCompany(conn, cid)
    await require('./accounting.period-completeness').assertPeriodComplete(conn, p, cid, engine)
    // First ordinary business snapshot follows the company X gate; no reverse RF/PR locks.
    await require('./voucher-supplier-refunds').assertPeriodCurrent(conn, p, cid)
    const [[existing]] = await conn.query('SELECT status FROM acct_periods WHERE period = ? AND company_id = ? FOR UPDATE', [p, cid])
    if (existing && Number(existing.status) === 2) throw new AppError(`会计期间 ${p} 已是结账状态`, 409)
    // 禁止跳期结账：若有更早的已开放/已反结账期间(status=1)尚未结账，必须按期间顺序结账
    const [earlierOpen] = await conn.query(
      'SELECT period FROM acct_periods WHERE company_id = ? AND period < ? AND status = 1 ORDER BY period ASC LIMIT 1 FOR UPDATE',
      [cid, p],
    )
    if (earlierOpen && earlierOpen.length) {
      throw new AppError(`存在更早的未结账期间 ${earlierOpen[0].period}，请按会计期间顺序逐月结账`, 409, 'ACCT_EARLIER_PERIOD_OPEN', { earlierPeriod: earlierOpen[0].period })
    }
    await engine.assertSalePeriodCurrent(conn, p, companyId)
    await engine.assertPurchaseReturnPeriodCurrent(conn, p, companyId)
    await engine.assertSaleReturnPeriodCurrent(conn, p, companyId)
    if (engine.assertInventoryDisposalPeriodCurrent) {
      await engine.assertInventoryDisposalPeriodCurrent(conn, p, companyId)
    }
    if (engine.assertStockCheckPeriodCurrent) {
      await engine.assertStockCheckPeriodCurrent(conn, p, companyId)
    }
    // 校验本期是否存在未完结的跨期补录审批单（待审批，或已批准但尚未执行/凭证生成报错）
    const [pendingBackfills] = await conn.query(
      `SELECT COUNT(*) AS cnt FROM finance_period_backfills
        WHERE company_id = ?
          AND (period = ? OR posting_period = ?)
          AND (status = 0 OR (status = 1 AND (executed_at IS NULL OR voucher_generate_error IS NOT NULL)))`,
      [cid, p, p],
    )
    if (Number(pendingBackfills?.[0]?.cnt || 0) > 0) {
      throw new AppError(`期间 ${p} 仍有 ${pendingBackfills[0].cnt} 笔待处理跨期补录申请，请先审批或驳回后再结账`, 409, 'ACCT_PENDING_BACKFILL_EXISTS')
    }
    // 校验本账套是否有应提未提折旧的在用固定资产（中国准则：购入次月开始计提，即 acquire_date < 本期首日）
    const [undepAssets] = await conn.query(
      `SELECT COUNT(*) AS cnt FROM fixed_assets fa
        WHERE fa.company_id = ? AND fa.status = 1 AND fa.deleted_at IS NULL
          AND DATE_FORMAT(fa.acquire_date, '%Y%m') < ?
          AND NOT EXISTS (
            SELECT 1 FROM fixed_asset_depr d WHERE d.asset_id = fa.id AND d.period = ?
          )`,
      [cid, p, p],
    )
    if (Number(undepAssets?.[0]?.cnt || 0) > 0) {
      throw new AppError(`期间 ${p} 仍有 ${undepAssets[0].cnt} 项在用固定资产尚未计提本月折旧，请先在固定资产页执行本月计提折旧`, 409, 'ACCT_ASSET_DEPRECIATION_REQUIRED')
    }
    const st = await closingStatus(conn, p, cid)
    const bad = []
    if (st.pl === 'missing') bad.push('损益结转凭证未生成')
    if (st.pl === 'stale') bad.push('损益结转凭证已过期（结转后又有新业务发生）')
    if (st.year === 'missing') bad.push('年终结转凭证未生成')
    if (st.year === 'stale') bad.push('年终结转凭证已过期')
    if (bad.length) {
      throw new AppError(`期间 ${p} 尚不能结账：${bad.join('；')}。请先生成/重新生成结转凭证`, 409, 'ACCT_CLOSING_VOUCHER_REQUIRED')
    }
    await conn.query(
      `INSERT INTO acct_periods (company_id, period, status, closed_by, closed_by_name, closed_at)
       VALUES (?, ?, 2, ?, ?, NOW())
       ON DUPLICATE KEY UPDATE status = 2, closed_by = VALUES(closed_by), closed_by_name = VALUES(closed_by_name), closed_at = NOW()`,
      [cid, p, operator?.userId ?? null, operator?.realName ?? null],
    )
    await conn.commit()
    logger.info(`结账 period=${p}`, { userId: operator?.userId }, 'accounting')
    return { period: p, status: 2 }
  } catch (e) { await conn.rollback(); throw e }
  finally { conn.release() }
}

/** 反结账：严禁跨期反结账（存在更晚已结账期间时必须从最新期倒序反结账） */
async function reopenPeriod(period, operator, companyId = 1) {
  const p = assertPeriodFormat(period)
  const cid = Number(companyId) || 1
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    await lockAccountingCompany(conn, cid)
    const [[existing]] = await conn.query('SELECT status FROM acct_periods WHERE period = ? AND company_id = ? FOR UPDATE', [p, cid])
    if (!existing || Number(existing.status) !== 2) throw new AppError(`会计期间 ${p} 未处于结账状态`, 409)
    const [laterClosed] = await conn.query(
      'SELECT period FROM acct_periods WHERE company_id = ? AND period > ? AND status = 2 ORDER BY period DESC LIMIT 1 FOR UPDATE',
      [cid, p],
    )
    if (laterClosed && laterClosed.length) {
      throw new AppError(`更晚期间 ${laterClosed[0].period} 已结账，请先按倒序反结账 ${laterClosed[0].period} 再操作 ${p}`, 409, 'ACCT_LATER_PERIOD_CLOSED', { laterPeriod: laterClosed[0].period })
    }
    await conn.query('UPDATE acct_periods SET status = 1 WHERE period = ? AND company_id = ?', [p, cid])
    await conn.commit()
    logger.info(`反结账 period=${p}`, { userId: operator?.userId }, 'accounting')
    return { period: p, status: 1 }
  } catch (e) { await conn.rollback(); throw e }
  finally { conn.release() }
}

/** 结账前 8 项自检清单：供「期末结账」向导页逐项展示绿/红灯与一键跳转 */
async function getPreCloseChecklist(period, companyId = 1) {
  const p = assertPeriodFormat(period)
  const cid = Number(companyId) || 1
  const { start, end } = periodRange(p)
  const conn = await pool.getConnection()
  try {
    const items = []
    // 1. 前置期间顺序检查
    const [earlierOpen] = await conn.query(
      'SELECT period FROM acct_periods WHERE company_id = ? AND period < ? AND status = 1 ORDER BY period ASC LIMIT 1',
      [cid, p],
    )
    items.push({
      key: 'earlier_period',
      label: '前期已按顺序结账',
      passed: !earlierOpen.length,
      blocking: true,
      detail: earlierOpen.length ? `期间 ${earlierOpen[0].period} 尚未结账` : '前期状态正常',
    })

    // 2. 业务凭证完整性（试跑只读校验）
    let bizOk = true, bizDetail = '本期业务单据与资金流水均已生成最新凭证'
    try {
      await require('./accounting.period-completeness').assertPeriodComplete(conn, p, cid, engine)
      await require('./voucher-supplier-refunds').assertPeriodCurrent(conn, p, cid)
      await engine.assertSalePeriodCurrent(conn, p, cid)
      await engine.assertPurchaseReturnPeriodCurrent(conn, p, cid)
      await engine.assertSaleReturnPeriodCurrent(conn, p, cid)
      if (engine.assertInventoryDisposalPeriodCurrent) await engine.assertInventoryDisposalPeriodCurrent(conn, p, cid)
      if (engine.assertStockCheckPeriodCurrent) await engine.assertStockCheckPeriodCurrent(conn, p, cid)
    } catch (e) {
      bizOk = false
      bizDetail = e.message || '存在未生成或已陈旧的业务凭证'
    }
    items.push({ key: 'business_vouchers', label: '本期业务凭证已全量生成', passed: bizOk, blocking: true, detail: bizDetail, link: '/accounting/vouchers' })

    // 3. 固定资产月度折旧
    const [[undep]] = await conn.query(
      `SELECT COUNT(*) AS cnt FROM fixed_assets fa
        WHERE fa.company_id = ? AND fa.status = 1 AND fa.deleted_at IS NULL
          AND DATE_FORMAT(fa.acquire_date, '%Y%m') < ?
          AND NOT EXISTS (SELECT 1 FROM fixed_asset_depr d WHERE d.asset_id = fa.id AND d.period = ?)`,
      [cid, p, p],
    )
    items.push({
      key: 'asset_depreciation',
      label: '固定资产本月折旧已计提',
      passed: Number(undep.cnt) === 0,
      blocking: true,
      detail: Number(undep.cnt) === 0 ? '无未计提资产' : `尚有 ${undep.cnt} 项在用资产未计提折旧`,
      link: '/accounting/fixed-assets',
    })

    // 4. 待审跨期补录
    const [[bf]] = await conn.query(
      `SELECT COUNT(*) AS cnt FROM finance_period_backfills
        WHERE company_id = ?
          AND (period = ? OR posting_period = ?)
          AND (status = 0 OR (status = 1 AND (executed_at IS NULL OR voucher_generate_error IS NOT NULL)))`,
      [cid, p, p],
    )
    items.push({
      key: 'pending_backfills',
      label: '无待审批跨期补录申请',
      passed: Number(bf.cnt) === 0,
      blocking: true,
      detail: Number(bf.cnt) === 0 ? '无待审批补录' : `尚有 ${bf.cnt} 笔待处理跨期补录`,
      link: '/accounting/backfills',
    })

    // 5. 待处理财产损溢 1901 余额提醒（建议清零，非强阻断）
    const [[prop1901]] = await conn.query(
      `SELECT COALESCE(SUM(IF(e.direction=1, e.amount, -e.amount)), 0) AS bal
         FROM acct_voucher_entries e
         JOIN acct_vouchers v ON v.id = e.voucher_id
         JOIN acct_accounts a ON a.id = e.account_id
        WHERE v.company_id = ? AND a.code = '1901' AND v.voucher_date <= ?`,
      [cid, end],
    )
    const bal1901 = engine.round2(prop1901?.bal || 0)
    items.push({
      key: 'pending_property_1901',
      label: '1901 待处理财产损溢已结转',
      passed: bal1901 === 0,
      blocking: false,
      detail: bal1901 === 0 ? '余额为 0' : `当前余额 ¥${bal1901}，建议在期末向导一键结转损益`,
    })

    // 6. 工资表发放检查（提示项）
    const [[unpaidPay]] = await conn.query(
      `SELECT COUNT(*) AS cnt FROM hr_payrolls WHERE company_id = ? AND period = ? AND status = 1`,
      [cid, p],
    )
    items.push({
      key: 'hr_payroll',
      label: '本月工资已确认/计提',
      passed: Number(unpaidPay?.cnt || 0) === 0,
      blocking: false,
      detail: Number(unpaidPay?.cnt || 0) === 0 ? '无未处理工资表' : `有 ${unpaidPay.cnt} 份工资表处于草稿/待发状态`,
      link: '/hr/payroll',
    })

    // 7. 试算平衡（按本期借贷发生额）
    const [[tb]] = await conn.query(
      `SELECT COALESCE(SUM(IF(e.direction=1, e.amount, 0)), 0) AS d,
              COALESCE(SUM(IF(e.direction=2, e.amount, 0)), 0) AS c
         FROM acct_voucher_entries e JOIN acct_vouchers v ON v.id = e.voucher_id
        WHERE v.company_id = ? AND v.voucher_date BETWEEN ? AND ?`,
      [cid, start, end],
    )
    const td = engine.round2(tb?.d || 0), tc = engine.round2(tb?.c || 0)
    items.push({
      key: 'trial_balance',
      label: '本期凭证借贷试算平衡',
      passed: td === tc,
      blocking: false,
      detail: td === tc ? `本期借贷各 ¥${td}` : `借方 ¥${td} ≠ 贷方 ¥${tc}`,
      link: '/accounting/ledger',
    })

    // 8. 损益结转与年终结转最新性
    const st = await closingStatus(conn, p, cid)
    const closingOk = (st.pl === 'current' || st.pl === 'not_required')
      && (st.year === null || st.year === 'current' || st.year === 'not_required')
    items.push({
      key: 'closing_vouchers',
      label: p.endsWith('12') ? '损益结转与年终结转凭证为最新' : '损益结转凭证为最新',
      passed: closingOk,
      blocking: true,
      detail: closingOk ? '结转凭证已就绪' : `损益结转=${st.pl}${st.year ? ` / 年结=${st.year}` : ''}`,
    })

    return {
      period: p,
      companyId: cid,
      canClose: items.filter(i => i.blocking).every(i => i.passed),
      items,
      closingStatus: st,
    }
  } finally { conn.release() }
}

/** 期末结转 1901 待处理财产损溢至营业外收支/管理费用（Phase 3 期末向导） */
async function closePendingProperty(period, { lossAccountCode = '6711', gainAccountCode = '6301' } = {}, userId = null, companyId = 1) {
  const p = assertPeriodFormat(period)
  const cid = Number(companyId) || 1
  const { end } = periodRange(p)
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    await assertPeriodOpen(conn, p, cid)
    const [[row]] = await conn.query(
      `SELECT COALESCE(SUM(IF(e.direction=1, e.amount, -e.amount)), 0) AS bal
         FROM acct_voucher_entries e
         JOIN acct_vouchers v ON v.id = e.voucher_id
         JOIN acct_accounts a ON a.id = e.account_id
        WHERE v.company_id = ? AND a.code = '1901' AND v.voucher_date <= ?
          AND NOT (v.source_type = ? AND v.source_id = ?)`,
      [cid, end, SOURCE_TYPES.PENDING_PROPERTY_CLOSE, Number(p)],
    )
    const bal = engine.round2(row?.bal || 0)
    if (bal === 0) {
      await conn.commit()
      return { period: p, skipped: true, reason: 'zero_balance', amount: 0 }
    }
    const accountMap = await engine.loadAccountMap(conn, cid)
    const allocSeq = await engine.makeSeqAllocator(conn, cid)
    const legs = bal > 0
      ? [
        { code: String(lossAccountCode || '6711'), direction: 1, amount: bal, summary: '盘亏/报废净损失结转' },
        { code: '1901', direction: 2, amount: bal, summary: '结平待处理财产损溢' },
      ]
      : [
        { code: '1901', direction: 1, amount: -bal, summary: '结平待处理财产损溢' },
        { code: String(gainAccountCode || '6301'), direction: 2, amount: -bal, summary: '盘盈净收益结转' },
      ]
    const r = await engine.upsertVoucher(conn, {
      sourceType: SOURCE_TYPES.PENDING_PROPERTY_CLOSE,
      sourceId: Number(p),
      sourceNo: `损溢结转-${p}`,
      voucherDate: end,
      summary: `${p} 待处理财产损溢结转`,
      legs,
    }, accountMap, allocSeq, userId, cid)
    await conn.commit()
    return { period: p, amount: bal, ...r }
  } catch (e) { await conn.rollback(); throw e }
  finally { conn.release() }
}

/** 月末增值税转出未交增值税（Phase 3 期末向导：当 222102 销项 > 222101 进项时，差额转入 222103 未交增值税） */
async function transferVatToUnpaid(period, userId = null, companyId = 1) {
  const p = assertPeriodFormat(period)
  const cid = Number(companyId) || 1
  const { start, end } = periodRange(p)
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    await assertPeriodOpen(conn, p, cid)
    const [[vat]] = await conn.query(
      `SELECT
         COALESCE(SUM(CASE WHEN a.code='222102' THEN IF(e.direction=2, e.amount, -e.amount) END), 0) AS outputVat,
         COALESCE(SUM(CASE WHEN a.code='222101' THEN IF(e.direction=1, e.amount, -e.amount) END), 0) AS inputVat
       FROM acct_voucher_entries e
       JOIN acct_vouchers v ON v.id = e.voucher_id
       JOIN acct_accounts a ON a.id = e.account_id
      WHERE v.company_id = ? AND a.code IN ('222101', '222102') AND v.voucher_date <= ?
        AND NOT (v.source_type = ? AND v.source_id = ?)`,
      [cid, end, SOURCE_TYPES.VAT_TRANSFER, Number(p)],
    )
    const netPayable = engine.round2(Number(vat?.outputVat || 0) - Number(vat?.inputVat || 0))
    if (netPayable <= 0) {
      await conn.commit()
      return { period: p, skipped: true, reason: 'no_vat_payable', amount: 0, carryoverInputVat: engine.round2(-netPayable) }
    }
    const accountMap = await engine.loadAccountMap(conn, cid)
    const allocSeq = await engine.makeSeqAllocator(conn, cid)
    // 借 222102 销项税额（按净应交转出） / 贷 222103 未交增值税（简化清晰，结转后 222102-222101=0，222103 挂应交余额）
    const legs = [
      { code: '222102', direction: 1, amount: netPayable, summary: `${p} 转出未交增值税` },
      { code: '222103', direction: 2, amount: netPayable, summary: `${p} 应交未交增值税` },
    ]
    const r = await engine.upsertVoucher(conn, {
      sourceType: SOURCE_TYPES.VAT_TRANSFER,
      sourceId: Number(p),
      sourceNo: `增值税结转-${p}`,
      voucherDate: end,
      summary: `${p} 月末转出未交增值税`,
      legs,
    }, accountMap, allocSeq, userId, cid)
    await conn.commit()
    return { period: p, start, end, amount: netPayable, ...r }
  } catch (e) { await conn.rollback(); throw e }
  finally { conn.release() }
}

/** 期间列表：出现过凭证的期间 + 当前期间，带出结账状态与结转凭证新鲜度 */
async function listPeriods(companyId = 1) {
  const [rows] = await pool.query('SELECT DISTINCT period FROM acct_vouchers WHERE company_id = ? ORDER BY period DESC LIMIT 36', [companyId])
  // 当前期间 = 北京时间的 YYYYMM（显式 backendTime，不依赖进程 TZ；历史依赖 TZ=Asia/Shanghai 容器配置）
  const current = beijingTodayYmd().replace(/-/g, '').slice(0, 6)
  const [closedRows] = await pool.query('SELECT period, status, closed_by_name, closed_at FROM acct_periods WHERE company_id = ?', [companyId])
  const periods = [...new Set([current, ...rows.map(r => r.period), ...closedRows.map(r => r.period)])].sort().reverse()
  const stateMap = new Map(closedRows.map(r => [r.period, r]))
  const conn = await pool.getConnection()
  try {
    const list = []
    for (const p of periods) {
      const st = await closingStatus(conn, p, companyId)
      const meta = stateMap.get(p)
      list.push({
        period: p,
        closed: meta ? Number(meta.status) === 2 : false,
        closedByName: meta?.closed_by_name || null,
        closedAt: meta?.closed_at || null,
        closingStatus: st.pl,       // current/stale/missing/not_required
        yearClosingStatus: st.year, // 仅 12 月非 null
      })
    }
    return list
  } finally { conn.release() }
}

module.exports = {
  assertPeriodOpen,
  listPeriods,
  generateClosingVouchers,
  closePeriod,
  reopenPeriod,
  closingStatus,
  getPreCloseChecklist,
  closePendingProperty,
  transferVatToUnpaid,
}
