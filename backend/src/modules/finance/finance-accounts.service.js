const { moneyUnits, moneyText } = require('../../utils/decimalMoney')
const { cashCents, storedCashCents, cashNumber } = require('../../utils/cashMoney')
const { pool } = require('../../config/db')
const AppError = require('../../utils/AppError')
const { ORDINARY_FUND_SOURCE_BY_BIZ_TYPE, OPERATING_FUND_COMPANY_ID, fundAccountCode } = require('../../constants/voucherSource')
const { beijingTodayYmd } = require('../../utils/backendTime')
const { generateMasterCode } = require('../../utils/codeGenerator')
const { normalizePagination } = require('../../utils/pagination')
const { beginResourceOperationRequest, completeOperationRequest } = require('../../utils/operationRequest')

/**
 * 资金账户与账户流水。
 *
 * **流水是唯一事实源**：`finance_accounts.current_balance` 只是它的投影，由
 * `refreshBalance()` 在每次写流水后于同一事务内重算（期初 + Σ收 − Σ支），
 * 绝不做「读余额 → 加减 → 写回」的独立累加。理由见 docs/claude-md-archive-2026-09-04.md 第 9 节
 * （inventory_stock 的缓存漂移事故），钱的账目更不能出这种事。
 *
 * 收款核销、付款核销、费用报销都调 `recordTransaction()` 写流水，账户余额才完整。
 */

const ACCOUNT_TYPE = { BANK: 1, CASH: 2, ALIPAY: 3, WECHAT: 4, OTHER: 5 }
const ACCOUNT_TYPE_NAME = { 1: '银行账户', 2: '现金', 3: '支付宝', 4: '微信', 5: '其他' }

const DIRECTION = { IN: 1, OUT: 2 }
const BIZ_TYPE = {
  RECEIPT: 1,
  PAYMENT: 2,
  EXPENSE: 3,
  ADJUST: 4,
  REFUND: 5,
  SUPPLIER_REFUND: 6,
  TRANSFER: 7,
  PAYROLL: 8,
  FIXED_ASSET: 9,
  OTHER: 10,
}
const BIZ_TYPE_NAME = {
  1: '收款',
  2: '付款',
  3: '费用报销',
  4: '余额调整',
  5: '退货退款',
  6: '供应商退款',
  7: '内部互转',
  8: '工资发放',
  9: '固资收支',
  10: '其他收支',
}

function fmtAccount(row) {
  return {
    id: Number(row.id),
    companyId: Number(row.company_id || OPERATING_FUND_COMPANY_ID),
    code: row.code,
    name: row.name,
    type: Number(row.type),
    typeName: ACCOUNT_TYPE_NAME[Number(row.type)] || '其他',
    accountNo: row.account_no,
    bankName: row.bank_name,
    holder: row.holder,
    openingBalance: Number(row.opening_balance),
    currentBalance: Number(row.current_balance),
    isActive: !!row.is_active,
    requireInvoice: !!row.require_invoice,
    sortOrder: Number(row.sort_order),
    remark: row.remark,
    createdAt: row.created_at,
  }
}

function fmtTransaction(row) {
  return {
    id: Number(row.id),
    accountId: Number(row.account_id),
    accountName: row.account_name,
    direction: Number(row.direction),
    directionName: Number(row.direction) === DIRECTION.IN ? '收入' : '支出',
    amount: Number(row.amount),
    bizType: Number(row.biz_type),
    bizTypeName: BIZ_TYPE_NAME[Number(row.biz_type)] || '其他',
    bizId: row.biz_id != null ? Number(row.biz_id) : null,
    bizNo: row.biz_no,
    partyName: row.party_name,
    balanceAfter: Number(row.balance_after),
    happenedAt: row.happened_at instanceof Date ? beijingTodayYmd(row.happened_at) : row.happened_at,
    counterpartAccountCode: row.counterpart_account_code || null,
    transferPairId: row.transfer_pair_id != null ? Number(row.transfer_pair_id) : null,
    remark: row.remark,
    operatorName: row.operator_name,
    createdAt: row.created_at,
  }
}

/**
 * 按流水重算账户余额。调用方须已开启事务并锁住账户行。
 * 这是 current_balance 的**唯一**合法写入口。流水聚合必须当前读：调用方可能已由
 * 单号前缀等普通 SELECT 建立 RR 快照，仅锁账户行无法刷新那份旧快照。
 */
async function refreshBalance(conn, accountId, { asText = false } = {}) {
  const [[acc]] = await conn.query('SELECT opening_balance FROM finance_accounts WHERE id=? FOR UPDATE', [accountId])
  if (!acc) throw new AppError('账户不存在', 404)
  const [[agg]] = await conn.query(
    `SELECT COALESCE(SUM(CASE WHEN direction = 1 THEN amount ELSE -amount END), 0) AS delta,
            COALESCE(SUM(MOD(amount,0.01)<>0),0) AS fractional_count
       FROM finance_account_transactions WHERE account_id = ? FOR UPDATE`,
    [accountId],
  )
  const openingCents = storedCashCents(acc.opening_balance, '账户原期初余额')
  if (Number(agg.fractional_count) > 0) throw new AppError('账户存在历史非分资金流水，请核对原账', 409, 'CASH_LEGACY_PRECISION_REVIEW_REQUIRED')
  const balanceCents = openingCents + storedCashCents(agg.delta, '账户资金流水合计')
  const balanceNumber = cashNumber(balanceCents)
  const balance = moneyText(moneyUnits(balanceNumber))
  await conn.query('UPDATE finance_accounts SET current_balance=? WHERE id=?', [balance, accountId])
  return asText ? balance : balanceNumber
}

/**
 * 写一条账户流水并刷新余额。收付款核销、报销付款都走这里。
 * @param conn 调用方的事务连接——资金流水必须与业务动作同生共死，不能各写各的
 * @param {string|null} voucherDateOverride 跨期补录专用：凭证归属日期（凭证落补录当期）。
 *   happened_at 仍是资金真实发生日（银行对账要看它），只有凭证的日期/期间用本列覆盖。
 *   NULL = 正常业务，按 happened_at 归属。见 finance-period.guard 与 voucher-engine。
 * @param {number|null} backfillId 本次流水来自哪张补录申请单（可追溯「这条流水是补录进来的」）
 */
async function recordTransaction(conn, {
  accountId, direction, amount, bizType, bizId = null, bizNo = null,
  partyName = null, happenedAt, remark = null,
  voucherDateOverride = null, backfillId = null,
  counterpartAccountCode = null, transferPairId = null,
}, operator = {}) {
  const id = Number(accountId)
  cashCents(amount, { label: '实际资金流水金额' })
  const amountUnits = moneyUnits(amount)
  if (!Number.isFinite(id) || id <= 0) throw new AppError('请选择资金账户', 400)
  if (amountUnits <= 0n) throw new AppError('流水金额必须大于 0', 400)

  const [[acc]] = await conn.query('SELECT * FROM finance_accounts WHERE id=? AND deleted_at IS NULL FOR UPDATE', [id])
  if (!acc) throw new AppError('资金账户不存在', 404)
  // 普通资金入口已锁主账套门。持账户行锁核实归属，避免写到未检查期间的账套。
  if (ORDINARY_FUND_SOURCE_BY_BIZ_TYPE[Number(bizType)] && Number(acc.company_id) !== OPERATING_FUND_COMPANY_ID) {
    throw new AppError('请选择主账套的资金账户', 409, 'FINANCE_ACCOUNT_COMPANY_MISMATCH')
  }
  if (!acc.is_active) throw new AppError(`账户「${acc.name}」已停用，不能再用于收付款`, 400)
  storedCashCents(acc.opening_balance, '账户原期初余额')
  storedCashCents(acc.current_balance, '账户原余额')

  // 先落流水，再由 refreshBalance 从全量流水重算；若补录/倒插早于已有最新流水，则按时间顺序重算 balance_after
  const [[latestBefore]] = await conn.query(
    'SELECT MAX(happened_at) AS max_date FROM finance_account_transactions WHERE account_id = ?',
    [id],
  )
  const [r] = await conn.query(
    `INSERT INTO finance_account_transactions
       (account_id,direction,amount,biz_type,biz_id,biz_no,party_name,balance_after,happened_at,remark,operator_id,operator_name,voucher_date_override,backfill_id,counterpart_account_code,transfer_pair_id)
     VALUES (?,?,?,?,?,?,?,0,?,?,?,?,?,?,?,?)`,
    [id, Number(direction), moneyText(amountUnits), Number(bizType), bizId, bizNo, partyName,
     happenedAt, remark, operator.operatorId ?? null, operator.operatorName ?? null,
     voucherDateOverride, backfillId, counterpartAccountCode || null, transferPairId ?? null],
  )
  const balance = await refreshBalance(conn, id, { asText: true })
  const maxDateStr = latestBefore?.max_date instanceof Date ? beijingTodayYmd(latestBefore.max_date) : (latestBefore?.max_date ? String(latestBefore.max_date).slice(0, 10) : null)
  const curDateStr = happenedAt instanceof Date ? beijingTodayYmd(happenedAt) : String(happenedAt || '').slice(0, 10)
  if (maxDateStr && curDateStr && curDateStr < maxDateStr) {
    // 倒插历史日期：从期初按 (happened_at ASC, id ASC) 重算全链 balance_after，确保银行对账单逐笔余额单调一致
    const [ordered] = await conn.query(
      'SELECT id, direction, amount FROM finance_account_transactions WHERE account_id = ? ORDER BY happened_at ASC, id ASC FOR UPDATE',
      [id],
    )
    let runningCents = storedCashCents(acc.opening_balance, '账户原期初余额')
    let insertedBal = Number(balance)
    for (const tx of ordered) {
      const txCents = storedCashCents(tx.amount, '资金流水金额')
      runningCents += Number(tx.direction) === DIRECTION.IN ? txCents : -txCents
      const balText = moneyText(runningCents * 100n)
      await conn.query('UPDATE finance_account_transactions SET balance_after=? WHERE id=?', [balText, tx.id])
      if (Number(tx.id) === Number(r.insertId)) insertedBal = cashNumber(runningCents)
    }
    return { id: r.insertId, balanceAfter: insertedBal }
  }
  await conn.query('UPDATE finance_account_transactions SET balance_after=? WHERE id=?', [balance, r.insertId])
  return { id: r.insertId, balanceAfter: Number(balance) }
}

async function findAll({ keyword = '', type = '', isActive = '', companyId = '' } = {}) {
  const conds = ['deleted_at IS NULL']
  const params = []
  const kw = String(keyword || '').trim()
  if (kw) { conds.push('(code LIKE ? OR name LIKE ? OR account_no LIKE ?)'); params.push(`%${kw}%`, `%${kw}%`, `%${kw}%`) }
  if (type) { conds.push('type=?'); params.push(Number(type)) }
  if (isActive !== '' && isActive != null) { conds.push('is_active=?'); params.push(Number(isActive)) }
  if (companyId !== '' && companyId != null) { conds.push('company_id=?'); params.push(Number(companyId)) }
  const where = `WHERE ${conds.join(' AND ')}`

  const [rows] = await pool.query(
    `SELECT * FROM finance_accounts ${where} ORDER BY sort_order ASC, id ASC`, params,
  )
  const [[summary]] = await pool.query(
    `SELECT COALESCE(SUM(current_balance),0) AS totalBalance, COUNT(*) AS accountCount
       FROM finance_accounts ${where}`,
    params,
  )
  return {
    list: rows.map(fmtAccount),
    summary: { totalBalance: Number(summary.totalBalance), accountCount: Number(summary.accountCount) },
    pagination: { page: 1, pageSize: rows.length, total: rows.length },
  }
}

/** 可选账户下拉：只给启用的（可选按 companyId 过滤） */
async function findActive({ companyId = '' } = {}) {
  const conds = ['deleted_at IS NULL', 'is_active=1']
  const params = []
  if (companyId !== '' && companyId != null) { conds.push('company_id=?'); params.push(Number(companyId)) }
  const [rows] = await pool.query(
    `SELECT * FROM finance_accounts WHERE ${conds.join(' AND ')} ORDER BY sort_order ASC, id ASC`,
    params,
  )
  return rows.map(fmtAccount)
}

async function findById(id) {
  const [[row]] = await pool.query('SELECT * FROM finance_accounts WHERE id=? AND deleted_at IS NULL', [id])
  if (!row) throw new AppError('资金账户不存在', 404)
  return fmtAccount(row)
}

async function create({ name, type, companyId = OPERATING_FUND_COMPANY_ID, accountNo, bankName, holder, openingBalance = 0, requireInvoice = false, sortOrder = 0, remark }, operator) {
  cashCents(openingBalance, { label: '账户期初余额' })
  const cid = Number(companyId) || OPERATING_FUND_COMPANY_ID
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const [[comp]] = await conn.query('SELECT id FROM acct_companies WHERE id=? AND is_active=1', [cid])
    if (!comp) throw new AppError('所属会计账套不存在或已停用', 400)
    const code = await generateMasterCode(conn, 'ACC', 'finance_accounts')
    const opening = moneyText(moneyUnits(openingBalance))
    const [r] = await conn.query(
      `INSERT INTO finance_accounts
         (company_id,code,name,type,account_no,bank_name,holder,opening_balance,current_balance,require_invoice,sort_order,remark,operator_id,operator_name)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [cid, code, String(name).trim(), Number(type) || ACCOUNT_TYPE.BANK, accountNo || null, bankName || null,
       holder || null, opening, opening, requireInvoice ? 1 : 0, Number(sortOrder) || 0, remark || null,
       operator.operatorId, operator.operatorName],
    )
    await conn.commit()
    return { id: r.insertId, code, companyId: cid }
  } catch (error) {
    await conn.rollback()
    throw error
  } finally {
    conn.release()
  }
}

/**
 * 编辑账户。有流水后保护期初余额与入账科目，保留原余额快照和凭证投影。
 */
async function update(id, { name, type, accountNo, bankName, holder, openingBalance, isActive, requireInvoice, sortOrder, remark }) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const [[acc]] = await conn.query('SELECT * FROM finance_accounts WHERE id=? AND deleted_at IS NULL FOR UPDATE', [id])
    if (!acc) throw new AppError('资金账户不存在', 404)

    const nextOpening = moneyText(moneyUnits(openingBalance != null ? openingBalance : acc.opening_balance))
    const openingChanged = moneyUnits(nextOpening) !== moneyUnits(acc.opening_balance)
    if (openingChanged) {
      cashCents(openingBalance, { label: '账户期初余额' })
      storedCashCents(acc.opening_balance, '账户原期初余额')
    }
    const postingClassChanged = fundAccountCode(type) !== fundAccountCode(acc.type)
    if (openingChanged || postingClassChanged) {
      // 与首次流水写入共用账户行锁，等待后用当前读检查已提交的流水。
      const [[transaction]] = await conn.query(
        'SELECT id FROM finance_account_transactions WHERE account_id=? LIMIT 1 FOR UPDATE', [id],
      )
      if (transaction && openingChanged) {
        throw new AppError('该账户已有资金流水，期初余额不能再改；如需调整请用「余额调整」', 409)
      }
      if (transaction) {
        throw new AppError('该账户已有资金流水，不能更改入账科目；如需使用不同科目，请新建资金账户', 409,
          'FINANCE_ACCOUNT_POSTING_CLASS_LOCKED')
      }
    }

    const nextRequireInvoice = requireInvoice !== undefined ? (requireInvoice ? 1 : 0) : (acc.require_invoice ? 1 : 0)
    await conn.query(
      `UPDATE finance_accounts
          SET name=?,type=?,account_no=?,bank_name=?,holder=?,opening_balance=?,is_active=?,require_invoice=?,sort_order=?,remark=?
        WHERE id=? AND deleted_at IS NULL`,
      [String(name).trim(), Number(type), accountNo || null, bankName || null, holder || null,
       nextOpening, isActive ? 1 : 0, nextRequireInvoice, Number(sortOrder) || 0, remark || null, id],
    )
    if (openingChanged) await refreshBalance(conn, id)
    await conn.commit()
    return { id: Number(id) }
  } catch (error) {
    await conn.rollback()
    throw error
  } finally {
    conn.release()
  }
}

/**
 * 余额调整：账实不符时补一笔差额流水。
 * 不直接改余额——那样查不出「谁在什么时候把账改成了这样」。
 */
async function adjust(id, { targetBalance, expectedBalance, happenedAt, remark }, operator, requestKey) {
  cashCents(targetBalance, { label: '账户调整后余额' })
  const bizDate = happenedAt || beijingTodayYmd()
  const { assertFinancePeriodOpen } = require('../accounting/finance-period.guard')
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    // 先查账户所属账套，再按「账套→账户」固定锁序持锁并校期间闸门，杜绝向已结账期写入余额调整
    const [[acctMeta]] = await conn.query('SELECT company_id FROM finance_accounts WHERE id=? AND deleted_at IS NULL', [id])
    if (!acctMeta) throw new AppError('资金账户不存在', 404)
    await assertFinancePeriodOpen(conn, bizDate, { bizLabel: '资金账户余额调整', companyId: Number(acctMeta.company_id) || OPERATING_FUND_COMPANY_ID })
    const [[acc]] = await conn.query('SELECT * FROM finance_accounts WHERE id=? AND deleted_at IS NULL FOR UPDATE', [id])
    if (!acc) throw new AppError('资金账户不存在', 404)

    const currentCents = storedCashCents(acc.current_balance, '账户原余额')
    const expectedCents = cashCents(expectedBalance, { label: '确认时的账户余额' })
    const targetUnits = moneyUnits(targetBalance)
    const request = await beginResourceOperationRequest(conn, {
      requestKey, action: 'finance.account.adjust', userId: operator.operatorId,
      resourceType: 'finance_account', resourceId: id,
    })
    if (request.replay) {
      const previous = request.responseData
      const priorUnits = moneyUnits(previous.balance)
      if (priorUnits !== targetUnits || priorUnits - moneyUnits(previous.diff) !== expectedCents * 100n) {
        throw new AppError('该请求键已有不同的余额调整，请核对原流水', 409, 'FINANCE_ACCOUNT_ADJUST_REQUEST_MISMATCH')
      }
      await conn.commit()
      return previous
    }
    if (currentCents !== expectedCents) {
      throw new AppError('账户余额已变化，请核对新余额后再次确认', 409, 'FINANCE_ACCOUNT_BALANCE_CHANGED', {
        currentBalance: cashNumber(currentCents),
      })
    }
    const diffUnits = targetUnits - currentCents * 100n
    if (diffUnits === 0n) throw new AppError('调整后余额与当前余额相同，无需调整', 400)

    const res = await recordTransaction(conn, {
      accountId: id,
      direction: diffUnits > 0n ? DIRECTION.IN : DIRECTION.OUT,
      amount: moneyText(diffUnits > 0n ? diffUnits : -diffUnits),
      bizType: BIZ_TYPE.ADJUST,
      happenedAt: bizDate,
      remark: remark || `余额调整：${acc.current_balance} → ${moneyText(targetUnits)}`,
    }, operator)
    const data = { id: Number(id), balance: res.balanceAfter, diff: Number(moneyText(diffUnits)) }
    await completeOperationRequest(conn, request, { data, resourceType: 'finance_account', resourceId: id })
    await conn.commit()
    return data
  } catch (error) {
    await conn.rollback()
    throw error
  } finally {
    conn.release()
  }
}

/** 内部资金互转（提现/存现/银行户互转）：同账套双腿成对落账，凭证引擎按转出腿配对只生 1 张凭证 */
async function createTransfer({ fromAccountId, toAccountId, amount, happenedAt, remark }, operator, requestKey = null) {
  const fromId = Number(fromAccountId), toId = Number(toAccountId)
  if (!Number.isSafeInteger(fromId) || !Number.isSafeInteger(toId) || fromId <= 0 || toId <= 0) {
    throw new AppError('请选择有效的转出和转入账户', 400)
  }
  if (fromId === toId) throw new AppError('转出账户和转入账户不能相同', 400)
  cashCents(amount, { label: '互转金额' })
  const amtText = moneyText(moneyUnits(amount))
  if (moneyUnits(amount) <= 0n) throw new AppError('互转金额必须大于 0', 400)
  const bizDate = happenedAt || beijingTodayYmd()
  const { assertFinancePeriodOpen } = require('../accounting/finance-period.guard')
  const { beginCreationOperationRequest } = require('../../utils/operationRequest')
  const { generateDailyCode } = require('../../utils/codeGenerator')
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const [metaRows] = await conn.query('SELECT id, company_id FROM finance_accounts WHERE id IN (?,?) AND deleted_at IS NULL', [fromId, toId])
    if (metaRows.length !== 2) throw new AppError('转出或转入资金账户不存在', 404)
    const companyIds = new Set(metaRows.map(r => Number(r.company_id || OPERATING_FUND_COMPANY_ID)))
    if (companyIds.size !== 1) throw new AppError('内部资金互转仅支持同一会计账套内的账户', 409, 'FINANCE_TRANSFER_CROSS_COMPANY')
    const cid = [...companyIds][0]
    const reqState = await beginCreationOperationRequest(conn, {
      requestKey, action: 'finance.transfer.create', userId: operator?.operatorId ?? null,
      payload: { fromAccountId: fromId, toAccountId: toId, amount: amtText, happenedAt: bizDate },
    })
    if (reqState.replay) { await conn.commit(); return reqState.responseData }
    await assertFinancePeriodOpen(conn, bizDate, { bizLabel: '内部资金互转', companyId: cid })
    // 按账户 id 升序加锁，彻底杜绝互转死锁
    const [firstId, secondId] = fromId < toId ? [fromId, toId] : [toId, fromId]
    await conn.query('SELECT id FROM finance_accounts WHERE id=? FOR UPDATE', [firstId])
    await conn.query('SELECT id FROM finance_accounts WHERE id=? FOR UPDATE', [secondId])
    const transferNo = await generateDailyCode(conn, 'FT', 'finance_account_transactions', 'biz_no')
    const outTx = await recordTransaction(conn, {
      accountId: fromId, direction: DIRECTION.OUT, amount: amtText, bizType: BIZ_TYPE.TRANSFER,
      bizNo: transferNo, happenedAt: bizDate, remark: remark || `内部转出至账户#${toId}`,
    }, operator)
    const inTx = await recordTransaction(conn, {
      accountId: toId, direction: DIRECTION.IN, amount: amtText, bizType: BIZ_TYPE.TRANSFER,
      bizNo: transferNo, happenedAt: bizDate, remark: remark || `内部转入自账户#${fromId}`,
      transferPairId: outTx.id,
    }, operator)
    await conn.query('UPDATE finance_account_transactions SET transfer_pair_id=? WHERE id=?', [inTx.id, outTx.id])
    const data = { transferNo, outTransactionId: outTx.id, inTransactionId: inTx.id, amount: Number(amtText), happenedAt: bizDate }
    await completeOperationRequest(conn, reqState, { data, resourceType: 'finance_transfer', resourceId: outTx.id })
    await conn.commit()
    return data
  } catch (error) {
    await conn.rollback()
    throw error
  } finally {
    conn.release()
  }
}

/** 其他资金收支（银行手续费/利息收入/缴纳税费/社保缴纳等 biz_type=10，带对方科目，直连凭证引擎） */
async function createOtherTransaction({ accountId, direction, amount, counterpartAccountCode, happenedAt, remark }, operator, requestKey = null) {
  const aid = Number(accountId)
  const dir = Number(direction)
  if (![DIRECTION.IN, DIRECTION.OUT].includes(dir)) throw new AppError('收支方向无效（1收入 2支出）', 400)
  cashCents(amount, { label: '收支金额' })
  const amtText = moneyText(moneyUnits(amount))
  if (moneyUnits(amount) <= 0n) throw new AppError('金额必须大于 0', 400)
  const cpCode = String(counterpartAccountCode || '').trim()
  if (!cpCode) throw new AppError('请选择对方会计科目（如 6603 财务费用、222103 未交增值税等）', 400)
  const bizDate = happenedAt || beijingTodayYmd()
  const { assertFinancePeriodOpen } = require('../accounting/finance-period.guard')
  const { beginCreationOperationRequest } = require('../../utils/operationRequest')
  const { generateDailyCode } = require('../../utils/codeGenerator')
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const [[acctMeta]] = await conn.query('SELECT id, company_id FROM finance_accounts WHERE id=? AND deleted_at IS NULL', [aid])
    if (!acctMeta) throw new AppError('资金账户不存在', 404)
    const cid = Number(acctMeta.company_id || OPERATING_FUND_COMPANY_ID)
    const [[cpAcct]] = await conn.query(
      'SELECT code, name, is_leaf, is_active FROM acct_accounts WHERE company_id=? AND code=? AND deleted_at IS NULL',
      [cid, cpCode],
    )
    if (!cpAcct || !Number(cpAcct.is_active) || !Number(cpAcct.is_leaf)) {
      throw new AppError(`对方科目 ${cpCode} 不存在、已停用或非明细科目`, 400)
    }
    const reqState = await beginCreationOperationRequest(conn, {
      requestKey, action: 'finance.other.create', userId: operator?.operatorId ?? null,
      payload: { accountId: aid, direction: dir, amount: amtText, counterpartAccountCode: cpCode, happenedAt: bizDate },
    })
    if (reqState.replay) { await conn.commit(); return reqState.responseData }
    await assertFinancePeriodOpen(conn, bizDate, { bizLabel: '其他资金收支', companyId: cid })
    const bizNo = await generateDailyCode(conn, 'FO', 'finance_account_transactions', 'biz_no')
    const tx = await recordTransaction(conn, {
      accountId: aid, direction: dir, amount: amtText, bizType: BIZ_TYPE.OTHER,
      bizNo, happenedAt: bizDate, remark: remark || cpAcct.name,
      counterpartAccountCode: cpCode,
    }, operator)
    const data = { id: tx.id, bizNo, balanceAfter: tx.balanceAfter, counterpartAccountCode: cpCode }
    await completeOperationRequest(conn, reqState, { data, resourceType: 'finance_transaction', resourceId: tx.id })
    await conn.commit()
    return data
  } catch (error) {
    await conn.rollback()
    throw error
  } finally {
    conn.release()
  }
}

/** 有流水的账户不允许删除，只能停用——删了流水就成了孤儿，账对不上 */
async function softDelete(id) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    // 与 recordTransaction/update 共用账户行锁，检查与删除之间不能插入流水。
    const [[acc]] = await conn.query('SELECT id FROM finance_accounts WHERE id=? AND deleted_at IS NULL FOR UPDATE', [id])
    if (!acc) throw new AppError('资金账户不存在', 404)
    const [[transaction]] = await conn.query(
      'SELECT id FROM finance_account_transactions WHERE account_id=? LIMIT 1 FOR UPDATE', [id],
    )
    if (transaction) throw new AppError('该账户已有资金流水，不能删除；请改为停用', 409)
    await conn.query('UPDATE finance_accounts SET deleted_at=NOW() WHERE id=?', [id])
    await conn.commit()
    return { id: Number(id) }
  } catch (error) {
    await conn.rollback()
    throw error
  } finally {
    conn.release()
  }
}

/**
 * 账户流水查询。资金流水页（全部账户）与账户管理页的单账户弹窗共用本函数。
 *
 * - 不传 accountId = 查全部账户（资金流水页的默认形态）；
 * - happened_at 是 DATE 列，起止日期用闭区间即可，不要改成半开区间；
 * - 不做仓库 scope：财务是公司级可见（与账款/收付款/对账同口径），且本表无 warehouse_id。
 */
async function findTransactions({ accountId, page = 1, pageSize = 50, bizType = '', direction = '', startDate = '', endDate = '', keyword = '' } = {}) {
  const { page: p, pageSize: ps, offset } = normalizePagination({ page, pageSize })
  const conds = []
  const params = []
  if (accountId) { conds.push('t.account_id=?'); params.push(Number(accountId)) }
  if (bizType) { conds.push('t.biz_type=?'); params.push(Number(bizType)) }
  if (direction) { conds.push('t.direction=?'); params.push(Number(direction)) }
  if (startDate) { conds.push('t.happened_at>=?'); params.push(startDate) }
  if (endDate) { conds.push('t.happened_at<=?'); params.push(endDate) }
  const kw = String(keyword || '').trim()
  if (kw) { conds.push('(t.biz_no LIKE ? OR t.party_name LIKE ?)'); params.push(`%${kw}%`, `%${kw}%`) }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : ''

  const [rows] = await pool.query(
    `SELECT t.*, a.name AS account_name
       FROM finance_account_transactions t
       JOIN finance_accounts a ON a.id = t.account_id
       ${where}
      ORDER BY t.happened_at DESC, t.id DESC
      LIMIT ? OFFSET ?`,
    [...params, ps, offset],
  )
  const [[{ total }]] = await pool.query(
    `SELECT COUNT(*) AS total FROM finance_account_transactions t ${where}`, params,
  )
  const [[sum]] = await pool.query(
    `SELECT COALESCE(SUM(CASE WHEN t.direction=1 THEN t.amount ELSE 0 END),0) AS inAmount,
            COALESCE(SUM(CASE WHEN t.direction=2 THEN t.amount ELSE 0 END),0) AS outAmount
       FROM finance_account_transactions t ${where}`,
    params,
  )
  return {
    list: rows.map(fmtTransaction),
    summary: { inAmount: Number(sum.inAmount), outAmount: Number(sum.outAmount) },
    pagination: { page: p, pageSize: ps, total },
  }
}

/**
 * 一致性检查：逐个账户比对 current_balance 与流水重算值。
 * 与 inventory/check-consistency 同一个用途——缓存必须能被验证，否则不敢信。
 */
async function checkConsistency() {
  const [rows] = await pool.query(
    `SELECT a.id, a.code, a.name, a.opening_balance, a.current_balance,
            COALESCE(SUM(CASE WHEN t.direction=1 THEN t.amount ELSE -t.amount END), 0) AS delta
       FROM finance_accounts a
       LEFT JOIN finance_account_transactions t ON t.account_id = a.id
      WHERE a.deleted_at IS NULL
      GROUP BY a.id`,
  )
  const mismatches = rows
    .map(r => ({
      id: Number(r.id), code: r.code, name: r.name,
      recorded: Number(r.current_balance),
      expected: Number(r.opening_balance) + Number(r.delta),
    }))
    .filter(r => Math.abs(r.recorded - r.expected) > 1e-6)
  return { checked: rows.length, mismatchCount: mismatches.length, mismatches }
}

module.exports = {
  ACCOUNT_TYPE, ACCOUNT_TYPE_NAME, DIRECTION, BIZ_TYPE, BIZ_TYPE_NAME,
  findAll, findActive, findById, create, update, adjust, softDelete,
  createTransfer, createOtherTransaction,
  findTransactions, recordTransaction, refreshBalance, checkConsistency,
}
