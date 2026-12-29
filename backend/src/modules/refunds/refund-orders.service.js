const { cashCents, storedCashCents, cashNumber, cashText } = require('../../utils/cashMoney')
const { confirmationVersion, refundCheck } = require('./refund-orders.proof')
const { advanceRefundJoins } = require('../payments/advance-refund-proof')
const { checkedPartyId } = require('../payments/party-identity')
const { assertRecordBalance } = require('../payments/payment-balances')
/**
 * 已收款退货退款单（P2-6）：专用红冲退款链路。
 *
 * 背景：销售退货在「已登记收款 > 退货冲减后账款总额」时被 returns.helpers 的负余额
 * 守卫硬拦截（提示「请先处理退款」），此前系统没有退款功能，已收款的退货直接卡死。
 * 本模块提供退款单：把多收的钱退还给客户，退款完成后退货链路即可通过。
 *
 * 状态机（documentStatusRules.refundOrder）：1草稿 → 2已确认 → 3已完成 / 4已取消。
 *
 * 执行退款语义（execute，事务内）：
 *   1. 锁退款单 + 锁关联 payment_records（FOR UPDATE）
 *   2. 校验退款金额 ≤ 已收金额（paid_amount）
 *   3. paid_amount -= 退款额，balance += 退款额，重算 status
 *   4. 写负向 payment_entries（退款留痕，与收款登记对称）
 *   5. 资金账户 OUT（BIZ_TYPE.REFUND）——钱出去与单据状态同生共死（同报销付款）
 *   6. 退款单 → 已完成
 * 幂等：执行走 compareAndSetStatus（2→3），重复执行 409。
 *
 * 负余额口径：退款金额上限是「已收金额」，不是账款总额——把已收的多退部分退回即可，
 * 不允许把尚未收到的钱也退掉（那会造成账款倒挂）。
 */

const { pool } = require('../../config/db')
const AppError = require('../../utils/AppError')
const { beijingTodayYmd } = require('../../utils/backendTime')
const { generateDailyCode } = require('../../utils/codeGenerator')
const { lockStatusRow, compareAndSetStatus } = require('../../utils/statusTransition')
const { beginCreationOperationRequest, beginResourceOperationRequest, completeOperationRequest } = require('../../utils/operationRequest')
const { assertStatusAction } = require('../../constants/documentStatusRules')
const { getRequestId } = require('../../utils/requestContext')
const { PAYMENT_EVENT, record: recordPaymentEvent } = require('../payments/payment-events.service')
const statementSvc = require('../payments/reconciliation-statements.service')
const accountSvc = require('../finance/finance-accounts.service')
const { withReadSnapshot } = require('../../utils/readSnapshot')
const { normalizeDateRange } = require('../../utils/dateRange')
const { normalizePagination } = require('../../utils/pagination')
const { saleDocumentScopeFilter, assertSaleDocumentInScope } = require('../../utils/saleDocumentScope')
const { assertNotSelfApproval } = require('../../utils/selfApprove')

function checkedRefundCents(amount) {
  const cents = storedCashCents(amount, '原退款金额')
  if (cents <= 0n) throw new AppError('原退款金额必须大于零，请先核对退款单', 409, 'REFUND_AMOUNT_REVIEW_REQUIRED')
  return cents
}

function refundSourceMismatch() {
  return new AppError('退款单、原销售单与应收账款不一致，请先核对退款来源', 409, 'REFUND_SOURCE_MISMATCH')
}

function assertRefundRecord(sale, record) {
  if (!sale || Number(record.type) !== 2 || String(record.order_id) !== String(sale.sale_order_id)
      || record.order_no !== sale.order_no) throw refundSourceMismatch()
  checkedPartyId(record.party_id, sale.customer_id)
  assertRecordBalance(record)
}

const STATUS = { 1: '草稿', 2: '已确认', 3: '已完成', 4: '已取消' }
const genNo = conn => generateDailyCode(conn, 'RF', 'refund_orders', 'refund_no')

/**
 * 日期归一成 'YYYY-MM-DD'。
 * mysql2 读回的 DATE 是 Date（进 JSON 会变成带时区的 ISO 串），同字段在不同驱动/配置下
 * 也可能是字符串——快照要跨「申请」与「批准执行」两次请求做等值核对，两边形态必须一致。
 */
function ymdOf(v) {
  if (!v) return null
  if (typeof v === 'string') return v.slice(0, 10)
  return beijingTodayYmd(new Date(v))
}

const fmt = r => ({
  id: r.id,
  refundNo: r.refund_no,
  saleOrderId: r.sale_order_id,
  saleOrderNo: r.sale_order_no,
  customerName: r.customer_name,
  amount: Number(r.amount),
  status: r.status,
  statusName: STATUS[r.status] || '未知',
  paymentRecordId: r.payment_record_id,
  accountId: r.account_id,
  accountName: r.account_name || null,
  refundDate: r.refund_date,
  remark: r.remark,
  operatorId: r.operator_id,
  operatorName: r.operator_name,
  confirmedByName: r.confirmed_by_name,
  confirmedAt: r.confirmed_at,
  refundedAt: r.refunded_at,
  createdAt: r.created_at,
})

async function findAll({ page = 1, pageSize = 20, keyword = '', saleOrderNo = '', status = null, startDate = null, endDate = null, scopeWarehouseIds = null } = {}) {
  const { page: currentPage, pageSize: ps, offset } = normalizePagination({ page, pageSize })
  const hasStatus = status != null && status !== ''
  if (typeof keyword !== 'string' || typeof saleOrderNo !== 'string'
    || (hasStatus && ((typeof status !== 'string' && typeof status !== 'number') || !Object.hasOwn(STATUS, status)))) {
    throw new AppError('请核对退款单号、销售单号和退款状态', 400, 'INVALID_REFUND_FILTER')
  }
  const { start, end } = normalizeDateRange(startDate, endDate, 'INVALID_REFUND_DATE_RANGE')
  const conds = ['ro.deleted_at IS NULL']
  const params = []
  if (keyword) { conds.push('(ro.refund_no LIKE ? OR ro.sale_order_no LIKE ? OR ro.customer_name LIKE ?)'); const k = `%${keyword}%`; params.push(k, k, k) }
  if (saleOrderNo) { conds.push('ro.sale_order_no = ?'); params.push(saleOrderNo) }
  if (hasStatus) { conds.push('ro.status = ?'); params.push(Number(status)) }
  if (start) { conds.push('ro.created_at >= ?'); params.push(`${start} 00:00:00`) }
  if (end) { conds.push('ro.created_at <= ?'); params.push(`${end} 23:59:59.999999`) }
  // 列表与COUNT均先核关联SO头仓及全部保存明细仓，再分页。
  const scope = saleDocumentScopeFilter(scopeWarehouseIds, 'ro.sale_order_id')
  params.push(...scope.params)
  const where = conds.join(' AND ') + scope.sql
  return withReadSnapshot(pool, async db => {
    const [[{ total }]] = await db.query(`SELECT COUNT(*) AS total FROM refund_orders ro WHERE ${where}`, params)
    const [rows] = await db.query(
      `SELECT ro.*, fa.name AS account_name
         FROM refund_orders ro
         LEFT JOIN finance_accounts fa ON fa.id = ro.account_id
        WHERE ${where}
        ORDER BY ro.created_at DESC, ro.id DESC LIMIT ? OFFSET ?`,
      [...params, ps, offset],
    )
    return { list: rows.map(fmt), pagination: { page: currentPage, pageSize: ps, total: Number(total) } }
  })
}

// 退货退款单与预收款单独立编号，预收退款也写 REFUND。只有与收款单和唯一往来事件
// 全部对上的他单支出才可排除。锁定模式只锁流水，避免反向锁收款单及往来事件。
async function refundFunds(db, row, { lock = false } = {}) {
  const [funds] = await db.query(
    `SELECT f.id, f.amount, f.account_id, f.direction, f.biz_no, f.happened_at, e.id AS advance_event_id
       FROM finance_account_transactions f
       ${advanceRefundJoins}
      WHERE f.biz_type=? AND f.biz_id=? ORDER BY f.id${lock ? ' FOR SHARE OF f' : ''}`,
    [accountSvc.BIZ_TYPE.REFUND, row.id],
  )
  return funds.filter(fund => !fund.advance_event_id || fund.biz_no === row.refund_no)
}

async function assertNoPriorRefundFunds(conn, row, expectedPreview = null) {
  const funds = await refundFunds(conn, row, { lock: true })
  if (funds.length === 0) return
  if (expectedPreview) throw refundPreviewConflict()
  throw new AppError('该退款单已有出账或存在待核对的资金流水，请先核对原单', 409, 'REFUND_FUND_CONFLICT')
}

async function readRefund(db, id, scopeWarehouseIds, trace) {
  const [[row]] = await db.query(
    `SELECT ro.*, fa.name AS account_name, IF(fa.deleted_at IS NULL,fa.is_active,0) AS account_active
       FROM refund_orders ro
       LEFT JOIN finance_accounts fa ON fa.id = ro.account_id
      WHERE ro.id = ? AND ro.deleted_at IS NULL`,
    [Number(id)],
  )
  if (!row) throw new AppError('退款单不存在', 404)
  await assertSaleDocumentInScope(db, scopeWarehouseIds, row.sale_order_id, { entityName: '退款单' })
  const data = fmt(row)
  if (!trace) return data
  const [warehouses] = await db.query(
    `SELECT warehouse_id FROM sale_orders WHERE id=?
     UNION SELECT COALESCE(i.warehouse_id, s.warehouse_id) FROM sale_order_items i
       JOIN sale_orders s ON s.id=i.order_id WHERE i.order_id=?`, [row.sale_order_id, row.sale_order_id],
  )
  const funds = await refundFunds(db, row)
  const matching = funds.filter(fund => Number(fund.direction) === accountSvc.DIRECTION.OUT && fund.biz_no === row.refund_no
    && Number(fund.account_id) === Number(row.account_id))
  const effectiveDate = ymdOf(row.refund_date) || beijingTodayYmd()
  const check = refundCheck(row, funds, matching, effectiveDate, ymdOf(matching[0]?.happened_at))
  const businessPeriod = effectiveDate.replaceAll('-', '').slice(0, 6)
  return { ...data, trace: {
    warehouseIds: warehouses.map(item => Number(item.warehouse_id)),
    effectiveDate, businessPeriod, periodClosed: false,
    ...check,
    outgoing: matching.map(fund => Number(fund.amount)), fundConflict: check.fundState === 'fund_conflict',
    fundTransactions: matching.map(fund => ({
      id: Number(fund.id), businessDate: ymdOf(fund.happened_at),
      postingDate: ymdOf(fund.happened_at),
      backfillId: null,
    })),
  } }
}

async function findById(id, scopeWarehouseIds = null, { trace = false } = {}) {
  // 无范围限制的普通详情只读一次，保留单查询。校验整单仓或读取资金凭据时固定同一时点。
  if (!trace && !Array.isArray(scopeWarehouseIds)) return readRefund(pool, id, scopeWarehouseIds, false)
  return withReadSnapshot(pool, db => readRefund(db, id, scopeWarehouseIds, trace))
}

/**
 * 新建退款单（草稿）。
 * @param {object} d - { saleOrderId?, saleOrderNo?, amount, accountId, refundDate, remark }
 *   按 saleOrderId 或 saleOrderNo 定位，同时提供时核对是否同一销售单。
 * 金额校验：≤ 该销售单已收金额（paid_amount，FOR UPDATE 读，避免并发下超退）。
 */
async function create(d, operator, scopeWarehouseIds = null, requestKey = null) {
  const saleOrderId = Number(d.saleOrderId)
  const saleOrderNo = String(d.saleOrderNo ?? '').trim()
  const amountCents = cashCents(d.amount, { label: '实际退款金额' })
  const amount = cashNumber(amountCents)
  const accountId = Number(d.accountId)
  if (!(Number.isInteger(saleOrderId) && saleOrderId > 0) && !saleOrderNo) {
    throw new AppError('请选择关联销售单', 400)
  }
  if (amountCents <= 0n) throw new AppError('退款金额必须大于 0', 400)

  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    // 严格遵守全局锁序（sale_orders → refund_orders → payment_records），与 execute() 对齐防 AB-BA 死锁；
    // 且先做仓库范围校验再校验账户参数，防止越仓请求绕过 403 拿到参数校验提示。
    const cond = Number.isInteger(saleOrderId) && saleOrderId > 0 ? 'so.id = ?' : 'so.order_no = ?'
    const condParam = Number.isInteger(saleOrderId) && saleOrderId > 0 ? saleOrderId : saleOrderNo
    const [[sale]] = await conn.query(
      `SELECT so.id AS sale_order_id, so.order_no, so.warehouse_id, so.customer_name, so.customer_id
         FROM sale_orders so
        WHERE ${cond} AND so.deleted_at IS NULL
        FOR UPDATE`,
      [condParam],
    )
    if (!sale) throw new AppError('关联销售单不存在', 404, 'REFUND_SALE_NOT_FOUND')
    await assertSaleDocumentInScope(conn, scopeWarehouseIds, sale.sale_order_id, { entityName: '退款单', currentRead: true })
    if (!Number.isInteger(accountId) || accountId <= 0) {
      throw new AppError('请选择退款资金账户（退款必须落地资金流水与会计凭证）', 400, 'REFUND_ACCOUNT_REQUIRED')
    }
    const requestState = requestKey
      ? await beginCreationOperationRequest(conn, {
        requestKey,
        action: 'refund.order.create',
        userId: operator?.userId ?? null,
        payload: {
          saleOrderId: Number(sale.sale_order_id),
          amount,
          accountId,
          refundDate: d.refundDate || null,
          remark: d.remark || null,
        },
      })
      : { enabled: false }
    if (requestState.replay) {
      await conn.commit()
      return requestState.responseData
    }
    if (saleOrderId > 0 && saleOrderNo && sale.order_no !== saleOrderNo) throw refundSourceMismatch()
    const [[accountRow]] = await conn.query('SELECT id, is_active FROM finance_accounts WHERE id = ? AND deleted_at IS NULL', [accountId])
    if (!accountRow || Number(accountRow.is_active) === 0) {
      throw new AppError('退款资金账户不存在或已停用', 400, 'REFUND_ACCOUNT_INVALID')
    }
    // 先锁同销售单在途（草稿/已确认）退款单，再锁应收账款，与 execute() 保持 refund_orders → payment_records 单向锁序
    const [pendingRows] = await conn.query(
      `SELECT id, amount
         FROM refund_orders
        WHERE sale_order_id = ? AND status IN (1, 2) AND deleted_at IS NULL
        ORDER BY id
        FOR UPDATE`,
      [sale.sale_order_id],
    )
    const [[prRow]] = await conn.query(
      `SELECT id AS payment_record_id, type, order_id, order_no, party_id, total_amount, paid_amount, balance
         FROM payment_records
        WHERE type = 2 AND order_id = ?
        FOR UPDATE`,
      [sale.sale_order_id],
    )
    if (prRow?.payment_record_id) assertRefundRecord(sale, prRow)
    const paidCents = prRow ? storedCashCents(prRow.paid_amount, '原账款已收金额') : 0n
    const pendingCents = pendingRows.reduce((sum, row) => sum + checkedRefundCents(row.amount), 0n)
    const availableCents = paidCents > pendingCents ? paidCents - pendingCents : 0n
    if (amountCents > availableCents) {
      throw new AppError(
        pendingCents > 0n
          ? `退款金额 ¥${cashText(amountCents)} 超过剩余可退金额 ¥${cashText(availableCents)}（已收 ¥${cashText(paidCents)}，另有在途退款单 ¥${cashText(pendingCents)}）`
          : `退款金额 ¥${cashText(amountCents)} 超过该销售单已收金额 ¥${cashText(paidCents)}`,
        400,
        'REFUND_EXCEED_PAID',
      )
    }

    const refundNo = await genNo(conn)
    const [r] = await conn.query(
      `INSERT INTO refund_orders
         (refund_no, sale_order_id, sale_order_no, customer_name, amount, status,
          payment_record_id, account_id, refund_date, remark, operator_id, operator_name)
       VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`,
      [refundNo, sale.sale_order_id, sale.order_no, sale.customer_name, amount,
       prRow?.payment_record_id || null, accountId, d.refundDate || null, d.remark || null,
       operator?.userId || null, operator?.realName || operator?.username || null],
    )
    const result = { id: r.insertId, refundNo }
    if (requestState.enabled) {
      await completeOperationRequest(conn, requestState, {
        data: result,
        message: '退款单已创建',
        resourceType: 'refund_order',
        resourceId: r.insertId,
      })
    }
    await conn.commit()
    return result
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

/**
 * 锁单后按关联销售单头仓及全部保存明细仓做范围校验。
 * 超管/不限仓（scopeWarehouseIds 非数组）直接放行。
 */
async function assertRefundInScope(conn, scopeWarehouseIds, refundId) {
  if (!Array.isArray(scopeWarehouseIds)) return
  const [[refund]] = await conn.query('SELECT sale_order_id FROM refund_orders WHERE id=?', [refundId])
  if (!refund?.sale_order_id) throw new AppError('退款单未关联销售单，无法校验仓库范围', 403, 'WAREHOUSE_SCOPE_DENIED')
  await assertSaleDocumentInScope(conn, scopeWarehouseIds, refund.sale_order_id, { entityName: '退款单', currentRead: conn !== pool })
}

/** 确认退款：草稿 → 已确认（财务认可金额后进入可执行态；强制制单与确认分离） */
async function submit(id, operator, scopeWarehouseIds = null) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const row = await lockStatusRow(conn, { table: 'refund_orders', id, columns: 'id, refund_no, status, amount, operator_id', entityName: '退款单' })
    await assertRefundInScope(conn, scopeWarehouseIds, id)
    if (row.operator_id != null && operator?.userId != null) {
      await assertNotSelfApproval(row.operator_id, operator.userId, '不能确认自己创建的退款单，请由他人确认')
    }
    const rule = assertStatusAction('refundOrder', 'submit', row.status)
    checkedRefundCents(row.amount)
    await assertNoPriorRefundFunds(conn, row)
    await compareAndSetStatus(conn, { table: 'refund_orders', id, fromStatus: rule.from, toStatus: rule.to, entityName: '退款单' })
    await conn.query(
      'UPDATE refund_orders SET confirmed_by=?, confirmed_by_name=?, confirmed_at=NOW() WHERE id=?',
      [operator?.userId || null, operator?.realName || operator?.username || null, id],
    )
    await conn.commit()
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

/**
 * 执行退款：已确认 → 已完成。事务内做四件事（同生共死）：
 *   锁账款 → 校验 → 冲减已收 → 写退款流水 + 账户出账 → 状态推进。
 */
const REFUND_EXECUTION_COLUMNS = 'id, refund_no, sale_order_id, sale_order_no, customer_name, amount, status, payment_record_id, account_id, refund_date'

function assertRefundPreviewIdentity(row, expected) {
  if (expected && (row.refund_no !== expected.refundNo || row.sale_order_no !== expected.saleOrderNo
    || Number(row.sale_order_id) !== expected.saleOrderId || Number(row.payment_record_id) !== expected.paymentRecordId
    || Number(row.account_id) !== expected.accountId || (ymdOf(row.refund_date) || beijingTodayYmd()) !== expected.effectiveDate
    || storedCashCents(row.amount) !== BigInt(expected.amountCents))) throw refundPreviewConflict()
}

async function execute(id, operator, scopeWarehouseIds = null, requestKey = null, { expectedPreview = null, expectedVersion = null } = {}) {
  if ((expectedPreview || expectedVersion != null) && !requestKey) throw new AppError('退款预览须使用原请求键', 400)

  const conn = await pool.getConnection()
  try {
    // 锁住本张退款单串行出账，避免查无同号流水时锁住其他退款即将插入的索引间隙。
    await conn.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
    await conn.beginTransaction()
    const row = await lockStatusRow(conn, {
      table: 'refund_orders', id,
      columns: REFUND_EXECUTION_COLUMNS,
      entityName: '退款单',
    })
    await assertRefundInScope(conn, scopeWarehouseIds, id)
    const requestState = await beginResourceOperationRequest(conn, {
      requestKey,
      action: 'refund.execute',
      userId: operator?.userId ?? null,
      resourceType: 'refund_order',
      resourceId: id,
      intent: expectedVersion == null ? undefined : { body: { expectedVersion, expectedPreview } },
    })
    if (requestState.replay) {
      await conn.rollback()
      return requestState.responseData
    }
    const rule = assertStatusAction('refundOrder', 'execute', row.status)
    assertRefundPreviewIdentity(row, expectedPreview)

    const amountCents = checkedRefundCents(row.amount)
    const amount = cashNumber(amountCents)
    if (!row.account_id) {
      throw new AppError('该退款单未指定退款资金账户，无法执行退款（请取消后重新创建并选择退款账户）', 400, 'REFUND_ACCOUNT_REQUIRED')
    }

    if (!row.payment_record_id) {
      throw new AppError('该退款单未关联账款记录，无法执行退款', 400)
    }
    // 统一加锁顺序：finance_accounts → reconciliation_statements → payment_records
    const [[account]] = await conn.query(
      'SELECT id,name,is_active FROM finance_accounts WHERE id=? AND deleted_at IS NULL FOR UPDATE', [row.account_id],
    )
    const bizDate = ymdOf(row.refund_date) || beijingTodayYmd()
    if (expectedPreview && bizDate !== expectedPreview.effectiveDate) throw refundPreviewConflict()
    if (expectedVersion != null && (!account || Number(account.is_active) !== 1
        || expectedVersion !== confirmationVersion(row, amountCents, bizDate, account.name))) {
      throw new AppError('退款内容或账户已变化，请刷新并重新核对后再执行', 409, 'REFUND_CONFIRMATION_CHANGED')
    }
    await assertNoPriorRefundFunds(conn, row, expectedPreview)
    const [stmtRows] = await conn.query(
      'SELECT DISTINCT statement_id FROM reconciliation_statement_items WHERE record_id = ? ORDER BY statement_id',
      [row.payment_record_id],
    )
    for (const s of stmtRows) {
      const [[header]] = await conn.query('SELECT id FROM reconciliation_statements WHERE id=? AND deleted_at IS NULL FOR UPDATE', [s.statement_id])
      if (!header) throw expectedPreview ? refundPreviewConflict() : statementSvc.membershipChanged()
    }

    const [[record]] = await conn.query(
      'SELECT * FROM payment_records WHERE id = ? FOR UPDATE', [row.payment_record_id],
    )
    if (!record) throw new AppError('关联账款记录不存在，无法执行退款', 404)
    for (const field of ['total_amount', 'paid_amount', 'balance']) storedCashCents(record[field], `原账款${field}`)
    if (expectedPreview) await assertRefundPreviewLedger(conn, record, stmtRows, expectedPreview)
    else await statementSvc.assertRecordMembership(conn, record.id, stmtRows)
    // 旧请求也必须核实来源。销售单在建账后不能换客户，不在持有应收锁时反向加锁销售单。
    const [[sale]] = await conn.query(
      'SELECT id AS sale_order_id, order_no, customer_id FROM sale_orders WHERE id=? AND deleted_at IS NULL',
      [row.sale_order_id],
    )
    if (!sale || sale.order_no !== row.sale_order_no || String(record.id) !== String(row.payment_record_id)) {
      throw refundSourceMismatch()
    }
    assertRefundRecord(sale, record)
    const paidCents = storedCashCents(record.paid_amount)
    if (amountCents > paidCents) {
      throw new AppError(`退款金额 ¥${cashText(amountCents)} 超过该账款已收金额 ¥${cashText(paidCents)}，无法退款`, 409, 'REFUND_EXCEED_PAID')
    }

    const paid = cashNumber(paidCents)
    const newPaidCents = paidCents - amountCents
    const newPaid = cashNumber(newPaidCents)
    const remainingCents = storedCashCents(record.total_amount) - newPaidCents
    const newBalance = cashNumber(remainingCents > 0n ? remainingCents : 0n)
    const newStatus = remainingCents <= 0n ? 3 : newPaidCents > 0n ? 2 : 1
    await conn.query(
      'UPDATE payment_records SET paid_amount=?, balance=?, status=? WHERE id=?',
      [newPaid, newBalance, newStatus, row.payment_record_id],
    )

    await conn.query(
      `INSERT INTO payment_entries (record_id, amount, payment_date, method, remark, operator_id, operator_name)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [row.payment_record_id, -amount, bizDate, 'refund',
       `退货退款 ${row.refund_no}`, operator?.userId || null, operator?.realName || operator?.username || null],
    )

    await accountSvc.recordTransaction(conn, {
      accountId: row.account_id,
      direction: accountSvc.DIRECTION.OUT,
      amount,
      bizType: accountSvc.BIZ_TYPE.REFUND,
      bizId: Number(id),
      bizNo: row.refund_no,
      partyName: row.customer_name,
      happenedAt: bizDate,
      remark: `退货退款 ${row.refund_no}（销售单 ${row.sale_order_no}）`,
    }, { operatorId: operator?.userId, operatorName: operator?.realName || operator?.username })

    for (const s of stmtRows) {
      await statementSvc.refreshSettlement(conn, s.statement_id, { cashOnly: true })
    }

    await recordPaymentEvent(conn, {
      paymentRecordId: Number(row.payment_record_id),
      orderNo: record.order_no,
      eventType: PAYMENT_EVENT.REFUND,
      title: '退货退款',
      description: `退款单 ${row.refund_no} 已退 ¥${amount.toFixed(2)}，已收 ¥${paid.toFixed(2)} → ¥${newPaid.toFixed(2)}`,
      operatorId: operator?.userId,
      operatorName: operator?.realName || operator?.username,
      requestId: getRequestId(),
      payload: { refundId: Number(id), refundNo: row.refund_no, amount, paidBefore: paid, paidAfter: newPaid },
    })

    await compareAndSetStatus(conn, { table: 'refund_orders', id, fromStatus: rule.from, toStatus: rule.to, entityName: '退款单' })
    await conn.query('UPDATE refund_orders SET refunded_at=NOW() WHERE id=?', [id])

    await completeOperationRequest(conn, requestState, {
      data: { id: Number(id), refundNo: row.refund_no, amount },
      message: '退款完成',
      resourceType: 'refund_order',
      resourceId: Number(id),
    })
    await conn.commit()
    return { id: Number(id), refundNo: row.refund_no, amount }
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

function refundPreviewConflict() {
  return new AppError('原退款单、应收或对账单已变化，请重新核对', 409, 'REFUND_PREVIEW_CONFLICT')
}

async function assertRefundPreviewLedger(conn, record, stmtRows, preview) {
  const status = preview.balanceCents === 0 ? 3 : preview.paidCents > 0 ? 2 : 1
  if (Number(record.type) !== 2 || Number(record.order_id) !== preview.saleOrderId || record.order_no !== preview.saleOrderNo
    || Number(record.status) !== status || preview.totalCents !== preview.paidCents + preview.balanceCents
    || storedCashCents(record.total_amount) !== BigInt(preview.totalCents)
    || storedCashCents(record.paid_amount) !== BigInt(preview.paidCents)
    || storedCashCents(record.balance) !== BigInt(preview.balanceCents)) throw refundPreviewConflict()
  const [memberships] = await conn.query(
    'SELECT statement_id FROM reconciliation_statement_items WHERE record_id=? FOR SHARE', [preview.paymentRecordId],
  )
  const expected = preview.statement
  if (memberships.length !== (expected ? 1 : 0)) throw refundPreviewConflict()
  if (!expected) return
  if (Number(memberships[0].statement_id) !== expected.id || !stmtRows.some(row => Number(row.statement_id) === expected.id)) {
    throw refundPreviewConflict()
  }
  const [[statement]] = await conn.query(
    'SELECT statement_no,type,total_amount,settled_amount,balance,status FROM reconciliation_statements WHERE id=? AND deleted_at IS NULL FOR SHARE',
    [expected.id],
  )
  if (!statement || Number(statement.type) !== 2 || statement.statement_no !== expected.no || Number(statement.status) !== expected.status
    || storedCashCents(statement.total_amount) !== BigInt(expected.totalCents)
    || storedCashCents(statement.settled_amount) !== BigInt(expected.paidCents)
    || storedCashCents(statement.balance) !== BigInt(expected.balanceCents)) throw refundPreviewConflict()
}

/** 取消：草稿/已确认 → 已取消 */
async function cancel(id, scopeWarehouseIds = null) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const row = await lockStatusRow(conn, { table: 'refund_orders', id, columns: 'id, refund_no, status', entityName: '退款单' })
    await assertRefundInScope(conn, scopeWarehouseIds, id)
    const rule = assertStatusAction('refundOrder', 'cancel', row.status)
    await assertNoPriorRefundFunds(conn, row)
    await compareAndSetStatus(conn, { table: 'refund_orders', id, fromStatus: rule.from, toStatus: rule.to, entityName: '退款单' })
    await conn.commit()
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

module.exports = { findAll, findById, create, submit, execute, cancel }
