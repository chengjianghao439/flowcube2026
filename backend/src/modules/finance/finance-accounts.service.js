const { moneyUnits, moneyText } = require('../../utils/decimalMoney')
const { cashCents, storedCashCents, cashNumber } = require('../../utils/cashMoney')
const { pool } = require('../../config/db')
const AppError = require('../../utils/AppError')
const { beijingTodayYmd } = require('../../utils/backendTime')

const OPERATING_FUND_COMPANY_ID = 1
const { generateMasterCode, generateDailyCode } = require('../../utils/codeGenerator')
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

// 金额、当前余额和逐笔余额均使用 DECIMAL(16,4)，整数部分最多 12 位。
function checkFundRange(cents) {
  if (cents <= -100000000000000n || cents >= 100000000000000n) {
    throw new AppError('金额或入账后余额超出范围，绝对值最多 999999999999.99 元', 400, 'CASH_AMOUNT_OUT_OF_RANGE')
  }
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
async function refreshBalance(conn, accountId, { asText = false, includeMaxDate = false } = {}) {
  const [[acc]] = await conn.query('SELECT opening_balance FROM finance_accounts WHERE id=? FOR UPDATE', [accountId])
  if (!acc) throw new AppError('账户不存在', 404)
  const [[agg]] = await conn.query(
    `SELECT COALESCE(SUM(CASE WHEN direction = 1 THEN amount ELSE -amount END), 0) AS delta,
            COALESCE(SUM(MOD(amount,0.01)<>0),0) AS fractional_count,
            MAX(happened_at) AS max_date
       FROM finance_account_transactions WHERE account_id = ? FOR UPDATE`,
    [accountId],
  )
  const openingCents = storedCashCents(acc.opening_balance, '账户原期初余额')
  if (Number(agg.fractional_count) > 0) throw new AppError('账户存在历史非分资金流水，请核对原账', 409, 'CASH_LEGACY_PRECISION_REVIEW_REQUIRED')
  const balanceCents = openingCents + storedCashCents(agg.delta, '账户资金流水合计')
  checkFundRange(balanceCents)
  const balanceNumber = cashNumber(balanceCents)
  const balance = moneyText(moneyUnits(balanceNumber))
  await conn.query('UPDATE finance_accounts SET current_balance=? WHERE id=?', [balance, accountId])
  const value = asText ? balance : balanceNumber
  return includeMaxDate ? { balance: value, maxDate: agg.max_date } : value
}

/**
 * 写一条账户流水并刷新余额。收付款核销、报销付款、工资发放等都走这里。
 * @param conn 调用方的事务连接——资金流水必须与业务动作同生共死，不能各写各的
 */
async function recordTransaction(conn, {
  accountId, direction, amount, bizType, bizId = null, bizNo = null,
  partyName = null, happenedAt, remark = null,
  counterpartAccountCode = null, transferPairId = null,
}, operator = {}) {
  const id = Number(accountId)
  cashCents(amount, { label: '实际资金流水金额' })
  const amountUnits = moneyUnits(amount)
  if (!Number.isFinite(id) || id <= 0) throw new AppError('请选择资金账户', 400)
  if (amountUnits <= 0n) throw new AppError('流水金额必须大于 0', 400)

  const [[acc]] = await conn.query('SELECT * FROM finance_accounts WHERE id=? AND deleted_at IS NULL FOR UPDATE', [id])
  if (!acc) throw new AppError('资金账户不存在', 404)
  if (!acc.is_active) throw new AppError(`账户「${acc.name}」已停用，不能再用于收付款`, 400)
  storedCashCents(acc.opening_balance, '账户原期初余额')
  storedCashCents(acc.current_balance, '账户原余额')

  // 先写流水再随余额聚合当前读最大日期，避免独立账户首次入账前锁住同一索引空隙。
  const [r] = await conn.query(
    `INSERT INTO finance_account_transactions
       (account_id,direction,amount,biz_type,biz_id,biz_no,party_name,balance_after,happened_at,remark,operator_id,operator_name,counterpart_account_code,transfer_pair_id)
     VALUES (?,?,?,?,?,?,?,0,?,?,?,?,?,?)`,
    [id, Number(direction), moneyText(amountUnits), Number(bizType), bizId, bizNo, partyName,
     happenedAt, remark, operator.operatorId ?? null, operator.operatorName ?? null,
     counterpartAccountCode || null, transferPairId ?? null],
  )
  const { balance, maxDate } = await refreshBalance(conn, id, { asText: true, includeMaxDate: true })
  const maxDateStr = maxDate instanceof Date ? beijingTodayYmd(maxDate) : String(maxDate || '').slice(0, 10)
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
      checkFundRange(runningCents)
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
    fundRequestVersion: 1,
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

async function create(body, operator, requestKey = null) {
  const { name, type, companyId = OPERATING_FUND_COMPANY_ID, accountNo, bankName, holder, openingBalance = 0, requireInvoice = false, sortOrder = 0, remark } = body
  checkFundRange(cashCents(openingBalance, { label: '账户期初余额' }))
  const cid = Number(companyId) || OPERATING_FUND_COMPANY_ID
  return require('./finance-fund-request').withFundRequest({
    requestKey, userId: operator.operatorId, action: 'finance.account.create', body, resourceType: 'finance_account',
  }, async conn => {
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
    return { id: r.insertId, code, companyId: cid }
  })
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
      checkFundRange(cashCents(openingBalance, { label: '账户期初余额' }))
      storedCashCents(acc.opening_balance, '账户原期初余额')
      // 与首次流水写入共用账户行锁，等待后用当前读检查已提交的流水。
      const [[transaction]] = await conn.query(
        'SELECT id FROM finance_account_transactions WHERE account_id=? LIMIT 1 FOR UPDATE', [id],
      )
      if (transaction) {
        throw new AppError('该账户已有资金流水，期初余额不能再改；如需调整请用「余额调整」', 409)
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
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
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

/** 内部资金互转（提现/存现/银行户互转）：双腿成对落账 */
async function createTransfer(body, operator, requestKey = null) {
  const { fromAccountId, toAccountId, amount, happenedAt, remark } = body
  const fromId = Number(fromAccountId), toId = Number(toAccountId)
  if (!Number.isSafeInteger(fromId) || !Number.isSafeInteger(toId) || fromId <= 0 || toId <= 0) {
    throw new AppError('请选择有效的转出和转入账户', 400)
  }
  if (fromId === toId) throw new AppError('转出账户和转入账户不能相同', 400)
  checkFundRange(cashCents(amount, { label: '互转金额' }))
  const amtText = moneyText(moneyUnits(amount))
  if (moneyUnits(amount) <= 0n) throw new AppError('互转金额必须大于 0', 400)
  const bizDate = happenedAt || beijingTodayYmd()
  return require('./finance-fund-request').withFundRequest({
    requestKey, userId: operator.operatorId, action: 'finance.transfer.create', body, resourceType: 'finance_transfer',
    legacyPayload: { fromAccountId: fromId, toAccountId: toId, amount: amtText, happenedAt: bizDate },
  }, async conn => {
    // 互转和其他收支共用当天流水号，先按账户 id 升序加锁，再取号。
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
    return { transferNo, outTransactionId: outTx.id, inTransactionId: inTx.id, amount: Number(amtText), happenedAt: bizDate }
  })
}

/** 其他资金收支（银行手续费/利息收入/缴纳税费/社保缴纳等 biz_type=10） */
async function createOtherTransaction(body, operator, requestKey = null) {
  const { accountId, direction, amount, counterpartAccountCode, happenedAt, partyName, remark } = body
  const aid = Number(accountId)
  const dir = Number(direction)
  if (![DIRECTION.IN, DIRECTION.OUT].includes(dir)) throw new AppError('收支方向无效（1收入 2支出）', 400)
  checkFundRange(cashCents(amount, { label: '收支金额' }))
  const amtText = moneyText(moneyUnits(amount))
  if (moneyUnits(amount) <= 0n) throw new AppError('金额必须大于 0', 400)
  const cpCode = String(counterpartAccountCode || '').trim() || null
  const bizDate = happenedAt || beijingTodayYmd()
  return require('./finance-fund-request').withFundRequest({
    requestKey, userId: operator.operatorId, action: 'finance.other.create', body, resourceType: 'finance_transaction',
    legacyPayload: { accountId: aid, direction: dir, amount: amtText, counterpartAccountCode: cpCode, happenedAt: bizDate },
  }, async conn => {
    // 旧版会丢弃对方单位，已有成功回执须先回放。新写入在锁账户和取号前校验。
    if (partyName?.length > 100) throw new AppError('对方单位最多 100 字', 400, 'VALIDATION_ERROR')
    await conn.query('SELECT id FROM finance_accounts WHERE id=? FOR UPDATE', [aid])
    const bizNo = await generateDailyCode(conn, 'FO', 'finance_account_transactions', 'biz_no')
    const tx = await recordTransaction(conn, {
      accountId: aid, direction: dir, amount: amtText, bizType: BIZ_TYPE.OTHER,
      bizNo, happenedAt: bizDate, remark: remark || cpCode || (dir === DIRECTION.IN ? '其他收入' : '其他支出'),
      counterpartAccountCode: cpCode, partyName: partyName?.trim() || null,
    }, operator)
    return { id: tx.id, bizNo, balanceAfter: tx.balanceAfter, counterpartAccountCode: cpCode }
  })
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
  // 四位定点数先在数据库内相加、比较，避免大额账户加减一分的浮点误差。
  const expected = 'a.opening_balance + COALESCE(SUM(CASE WHEN t.direction=1 THEN t.amount ELSE -t.amount END), 0)'
  const [rows] = await pool.query(
    `SELECT a.id, a.code, a.name, a.current_balance,
            ${expected} AS expected, a.current_balance <> (${expected}) AS differs
       FROM finance_accounts a
       LEFT JOIN finance_account_transactions t ON t.account_id = a.id
      WHERE a.deleted_at IS NULL
      GROUP BY a.id`,
  )
  const mismatches = rows
    .filter(r => Number(r.differs) === 1)
    .map(r => ({
      id: Number(r.id), code: r.code, name: r.name,
      recorded: Number(r.current_balance),
      expected: Number(r.expected),
    }))
  return { checked: rows.length, mismatchCount: mismatches.length, mismatches }
}

module.exports = {
  ACCOUNT_TYPE, ACCOUNT_TYPE_NAME, DIRECTION, BIZ_TYPE, BIZ_TYPE_NAME,
  findAll, findActive, findById, create, update, adjust, softDelete,
  createTransfer, createOtherTransaction,
  findTransactions, recordTransaction, refreshBalance, checkConsistency,
}
