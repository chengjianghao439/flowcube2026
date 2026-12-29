const { pool } = require('../../config/db')
const { paymentIntent, conversionIntent, assertAdjustmentReplay, rethrowPaymentConflict } = require('./payment-intent')
const AppError = require('../../utils/AppError')
const { moneyUnits, moneyText } = require('../../utils/decimalMoney')
const { cashCents, storedCashCents, cashNumber } = require('../../utils/cashMoney')
const moneyNumber = units => cashNumber(storedCashCents(moneyText(units)))
const { getRequestId } = require('../../utils/requestContext')
const { beginCreationOperationRequest, beginResourceOperationRequest, completeOperationRequest, creationFingerprint } = require('../../utils/operationRequest')
const { PAYMENT_EVENT, record: recordPaymentEvent } = require('./payment-events.service')
const statementSvc = require('./reconciliation-statements.service')
const accountSvc = require('../finance/finance-accounts.service')
const {
  SETTLEMENT_SCOPE_COLUMN, SETTLEMENT_TYPE, isValidSettlementType,
  normalizeSettlementType, buildDueDateSql,
} = require('../../constants/settlementType')
const { normalizePagination } = require('../../utils/pagination')

/** 状态文案按应付/应收分开：应付说「付」，应收说「收」，前端两个页面直接用不必再改写 */
const STATUS_NAME = {
  1: { 1: '未付', 2: '部分付', 3: '已付清' },
  2: { 1: '未收', 2: '部分收', 3: '已收清' },
}

function mapPaymentRecord(row) {
  return {
    id: row.id,
    type: row.type,
    typeName: row.type === 1 ? '应付' : '应收',
    orderId: row.order_id == null ? null : Number(row.order_id),
    orderNo: row.order_no,
    partyName: row.party_name,
    totalAmount: Number(row.total_amount),
    paidAmount: Number(row.paid_amount),
    balance: Number(row.balance),
    status: row.status,
    statusName: (STATUS_NAME[row.type] || STATUS_NAME[1])[row.status],
    confirmStatus: row.confirm_status != null ? Number(row.confirm_status) : 1,
    confirmedByName: row.confirmed_by_name || null,
    confirmedAt: row.confirmed_at || null,
    dueDate: row.due_date,
    remark: row.remark,
    businessDate: row.business_date || null,
    excessPaidAmount: Math.max(0, Math.round((Number(row.paid_amount) - Number(row.total_amount)) * 100) / 100),
    createdAt: row.created_at,
  }
}

/** 把 '1,3,4' / ['1','3'] / 1 统一成合法的结算方式数组；无有效值返回 null（= 不过滤） */
function normalizeSettlementList(input) {
  if (input == null || input === '') return null
  const raw = Array.isArray(input) ? input : String(input).split(',')
  const list = raw.map(Number).filter(isValidSettlementType)
  return list.length ? list : null
}

/**
 * @param settlementTypes 只看这些结算方式的账款（按账款保存的结算方式快照判定）。
 *        账款页传即时结算三种，对账页传月结，不传则不限。
 * @param keyword         按单号或往来方名称模糊查
 */
async function findAll(query = {}, conn = pool) {
  const preview = query.includeConfirmation === '1' && Number(query.type) === 1
  if (preview && conn === pool) {
    return require('../../utils/exportRows').withExportSnapshot(pool, tx => findAll(query, tx))
  }
  const {
    page = 1, pageSize = 20, type = '', status = '', settlementTypes = null, keyword = '',
    orderNo = '', partyName = '', partyId = null,
    confirmStatus = '', startDate = '', endDate = '', dueStart = '', dueEnd = '',
    minAmount = '', maxAmount = '',
  } = query
  const { page: normalizedPage, pageSize: normalizedPageSize, offset } = normalizePagination({ page, pageSize })
  const conds = []
  const params = []

  if (type) {
    conds.push('pr.type=?')
    params.push(Number(type))
  }
  if (partyId != null) {
    const id = Number(partyId), side = Number(type)
    if (![1,2].includes(side) || !Number.isSafeInteger(id) || id < 1) throw new AppError('往来单位参数无效',400)
    const table = side === 2 ? 'sale_orders' : 'purchase_orders'
    const column = side === 2 ? 'customer_id' : 'supplier_id'
    conds.push(`(pr.party_id=? OR EXISTS(SELECT 1 FROM ${table} po WHERE po.id=pr.order_id AND po.${column}=?))`)
    params.push(id, id)
  }
  if (status === 'unsettled') {
    conds.push('pr.status IN (1,2) AND pr.balance>0')
  } else if (status) {
    conds.push('pr.status=?')
    params.push(Number(status))
  }
  // keyword 是跨两列的模糊搜索（旧调用方仍在用）；orderNo/partyName 是查询弹窗拆开后的独立条件
  const trimmedKeyword = String(keyword || '').trim()
  if (trimmedKeyword) {
    conds.push('(pr.order_no LIKE ? OR pr.party_name LIKE ?)')
    params.push(`%${trimmedKeyword}%`, `%${trimmedKeyword}%`)
  }
  const trimmedOrderNo = String(orderNo || '').trim()
  if (trimmedOrderNo) { conds.push('pr.order_no LIKE ?'); params.push(`%${trimmedOrderNo}%`) }
  const trimmedParty = String(partyName || '').trim()
  if (trimmedParty) { conds.push('pr.party_name LIKE ?'); params.push(`%${trimmedParty}%`) }
  // 查询弹窗的高级条件：确认状态、创建日期区间、到期日区间、金额区间
  if (confirmStatus !== '' && confirmStatus != null) {
    conds.push('pr.confirm_status=?'); params.push(Number(confirmStatus))
  }
  // 半开区间（对齐 sale/purchase 的写法）：DATE(col) 包裹会废掉 created_at 索引（审计 2026-08-30）
  if (startDate) { conds.push('pr.created_at>=?'); params.push(`${startDate} 00:00:00`) }
  if (endDate === '9999-12-31') {
    conds.push('pr.created_at<=?')
    params.push('9999-12-31 23:59:59.999999')
  } else if (endDate) {
    conds.push('pr.created_at<DATE_ADD(?, INTERVAL 1 DAY)')
    params.push(endDate)
  }
  if (dueStart)  { conds.push('pr.due_date>=?'); params.push(dueStart) }
  if (dueEnd)    { conds.push('pr.due_date<=?'); params.push(dueEnd) }
  if (minAmount !== '' && minAmount != null) { conds.push('pr.total_amount>=?'); params.push(Number(minAmount)) }
  if (maxAmount !== '' && maxAmount != null) { conds.push('pr.total_amount<=?'); params.push(Number(maxAmount)) }

  // 读账款自带的结算方式快照，不回溯往来方主数据——改客户类型不影响历史账款归属。
  // query 传进来可能是 '1,3,4' 或数组，统一归一并丢掉非法值。
  const scopeList = normalizeSettlementList(settlementTypes)
  if (scopeList) {
    conds.push(`${SETTLEMENT_SCOPE_COLUMN} IN (${scopeList.map(() => '?').join(',')})`)
    params.push(...scopeList)
  }

  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : ''
  // 汇总始终产生一行，用它左连当前页。越界页也有完整合计，无需再查另一个时点。
  const [result] = await conn.query(
    `SELECT items.*, totals.*
       FROM (
         SELECT COUNT(*) AS row_count, COALESCE(SUM(pr.total_amount),0) AS sum_total,
                COALESCE(SUM(pr.paid_amount),0) AS sum_paid, COALESCE(SUM(pr.balance),0) AS sum_balance
           FROM payment_records pr ${where}
       ) totals
       LEFT JOIN (
         SELECT pr.* FROM payment_records pr ${where}
          ORDER BY pr.created_at DESC, pr.id DESC LIMIT ? OFFSET ?
       ) items ON 1=1
      ORDER BY items.created_at DESC, items.id DESC`,
    [...params, ...params, normalizedPageSize, offset],
  )
  const [summary] = result
  const rows = summary.id == null ? [] : result

  const pending = preview ? rows.filter(r => Number(r.confirm_status) === 0) : []
  const sources = pending.length ? await confirmationSources(conn, pending) : null
  const list = rows.map(r => {
    const item = mapPaymentRecord(r)
    if (preview && item.confirmStatus === 0) item.confirmationPreview = confirmationPreview(r, sources)
    return item
  })
  return {
    list,
    pagination: { page: normalizedPage, pageSize: normalizedPageSize, total: Number(summary.row_count) },
    summary: {
      totalAmount: Number(summary.sum_total),
      paidAmount: Number(summary.sum_paid),
      balance: Number(summary.sum_balance),
    },
  }
}

const CREATE_ACTION = 'payment.record.create'

// 关联主档的账款按 ID 识别往来单位，名称只用作入账时的快照。旧版指纹含当时
// 的主档名（可能与请求和当前主档都不同），用同一操作者的创建事件还原并比对全文。
async function manualCreationIdentity(conn, requestKey, userId, payload) {
  const key = String(requestKey ?? '').trim()
  if (!key || payload.partyId == null) return payload
  const stable = { ...payload, partyName: null }
  const [prior] = await conn.query(
    `SELECT o.action, COALESCE(e.payload_json->>'$.partyName', r.party_name) AS original_name
       FROM operation_requests o
       LEFT JOIN payment_records r
         ON r.id=CAST(IF(JSON_VALID(o.response_json), JSON_UNQUOTE(JSON_EXTRACT(o.response_json,'$.id')), NULL) AS UNSIGNED)
        AND r.type=? AND r.party_id=?
       LEFT JOIN payment_record_events e
         ON e.payment_record_id=r.id
        AND e.created_by=o.user_id AND e.event_type='PAYMENT_RECORD_CREATED'
      WHERE o.request_key=? AND o.user_id <=> ? AND o.action LIKE 'payment.record.create.%'`,
    [payload.type, payload.partyId, key, userId],
  )
  if (!prior.length) return stable
  const stableAction = `${CREATE_ACTION}.${creationFingerprint(stable)}`
  const matches = new Map()
  for (const row of prior) {
    if (row.action === stableAction) {
      matches.set(stableAction, stable)
      continue
    }
    const legacy = row.original_name ? { ...payload, partyName: row.original_name } : payload
    if (row.action === `${CREATE_ACTION}.${creationFingerprint(legacy)}`) matches.set(row.action, legacy)
  }
  if (matches.size > 1) throw new AppError('该请求已有多笔匹配账款，请先核对原单', 409, 'PAYMENT_CREATION_AMBIGUOUS')
  // 这里只选定兼容指纹。并发时仍由原有唯一键、重复插入和当前读决定是否回放。
  return matches.values().next().value ?? stable
}

async function createManual({ type, orderNo, partyId = null, partyName, totalAmount, dueDate, businessDate = null, remark, settlementType }, operator, requestKey) {
  cashCents(totalAmount, { label: '账款总额' })
  const totalText = moneyText(moneyUnits(totalAmount))
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    let resolvedPartyId = null
    let resolvedPartyName = partyName
    if (partyId != null) {
      const pid = Number(partyId)
      if (!Number.isSafeInteger(pid) || pid <= 0) throw new AppError('往来单位编号无效', 400)
      const table = Number(type) === 2 ? 'sale_customers' : 'supply_suppliers'
      const [[partyRow]] = await conn.query(`SELECT id, name FROM ${table} WHERE id=? AND deleted_at IS NULL FOR SHARE`, [pid])
      if (!partyRow) throw new AppError('往来单位不存在', 404)
      resolvedPartyId = Number(partyRow.id)
      resolvedPartyName = partyRow.name || partyName
    }
    const sType = normalizeSettlementType(settlementType)
    const due = dueDate
      ? { expr: 'DATE(?)', params: [dueDate] }
      : buildDueDateSql(sType, sType === SETTLEMENT_TYPE.MONTHLY ? 30 : 0, new Date())
    const userId = operator?.operatorId ?? null
    const payload = await manualCreationIdentity(conn, requestKey, userId, {
      type, orderNo, partyId: resolvedPartyId, partyName: resolvedPartyName, totalAmount, dueDate,
      businessDate: businessDate || null, remark, settlementType: sType,
    })
    const reqState = await beginCreationOperationRequest(conn, { requestKey, action: CREATE_ACTION, userId, payload })
    if (reqState.replay) {
      await conn.commit()
      return reqState.responseData ?? { id: null, replayed: true }
    }

    const [result] = await conn.query(
      `INSERT INTO payment_records (type,order_id,order_no,party_name,total_amount,balance,confirm_status,settlement_type,due_date,business_date,remark,party_id)
       VALUES (?,NULL,?,?,?,?,1,?,${due.expr},?,?,?)`,
      [type, orderNo, resolvedPartyName, totalText, totalText, sType, ...due.params, businessDate || null, remark || null, resolvedPartyId],
    )
    if (resolvedPartyId != null) {
      // 生产库开启 binlog 且关闭 log_bin_trust_function_creators，避免迁移重建触发器；
      // 同事务回填手工账款对应的 party_ledger_events.party_id，保证原子落入客户/供应商往来明细账。
      await conn.query(
        'UPDATE party_ledger_events SET party_id = ? WHERE record_id = ? AND party_id IS NULL',
        [resolvedPartyId, result.insertId],
      )
    }
    const created = { id: result.insertId, settlementType: sType }
    await recordPaymentEvent(conn, {
      paymentRecordId: result.insertId,
      orderNo,
      eventType: PAYMENT_EVENT.CREATED,
      title: '账款记录已创建',
      description: `${type === 1 ? '应付' : '应收'}账款已创建`,
      operatorId: operator?.operatorId ?? null,
      operatorName: operator?.operatorName ?? null,
      requestId: getRequestId(),
      payload: {
        type,
        partyName: resolvedPartyName,
        totalAmount,
        balance: totalAmount,
        settlementType: sType,
        dueDate: dueDate || null,
        remark: remark || null,
      },
    })
    await completeOperationRequest(conn, reqState, { data: created })
    await conn.commit()
    return created
  } catch (error) {
    await conn.rollback()
    throw error
  } finally {
    conn.release()
  }
}

function assertDirectPaymentAllowed(record) {
  if (Number(record?.settlement_type) === SETTLEMENT_TYPE.MONTHLY) {
    throw new AppError('月结账款请通过对账单核销付款', 409, 'MONTHLY_PAYMENT_REQUIRES_STATEMENT')
  }
}

async function recordPayment(id, { amount, paymentDate, method, remark, accountId }, operator, requestKey) {
  cashCents(amount, { label: '实际收付款金额' })
  const amountUnits = moneyUnits(amount)
  if (amountUnits <= 0n) throw new AppError('付款金额必须大于 0', 400)
  if (!accountId || !Number.isSafeInteger(Number(accountId)) || Number(accountId) <= 0) {
    throw new AppError('登记收付款必须指定资金账户，否则资金流水与账款余额无法核对', 400, 'PAYMENT_ACCOUNT_REQUIRED')
  }
  const amountText = moneyText(amountUnits)
  const [[settlementRecord]] = await pool.query('SELECT settlement_type FROM payment_records WHERE id=?', [id])
  if (!settlementRecord) throw new AppError('账款记录不存在', 404)
  assertDirectPaymentAllowed(settlementRecord)

  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const reqState = await beginResourceOperationRequest(conn, {
      requestKey,
      action: 'payment.record.pay',
      userId: operator.operatorId,
      resourceType: 'payment_record',
      resourceId: id,
      intent: paymentIntent({ amount: amountText, accountId, paymentDate, method, remark }),
    }).catch(rethrowPaymentConflict)
    if (reqState.replay) {
      await conn.commit()
      return reqState.responseData ?? { replayed: true }
    }

    // 统一加锁顺序：账户 → 对账单 → 账款
    await conn.query('SELECT id FROM finance_accounts WHERE id=? FOR UPDATE', [accountId])

    const [stmtRows] = await conn.query(
      'SELECT DISTINCT statement_id FROM reconciliation_statement_items WHERE record_id = ? ORDER BY statement_id',
      [id],
    )
    for (const s of stmtRows) {
      await conn.query('SELECT id FROM reconciliation_statements WHERE id=? FOR UPDATE', [s.statement_id])
    }

    const [[record]] = await conn.query('SELECT * FROM payment_records WHERE id=? FOR UPDATE', [id])
    if (!record) throw new AppError('账款记录不存在', 404)
    assertDirectPaymentAllowed(record)
    for (const field of ['total_amount', 'paid_amount', 'balance']) storedCashCents(record[field], `原账款${field}`)
    if (record.status === 3) throw new AppError('该账款已付清', 400)
    if (Number(record.type) === 1 && Number(record.confirm_status) !== 1) {
      throw new AppError('该应付账款尚未财务确认，请先在往来页确认结算金额后再登记付款', 409)
    }

    const totalUnits = moneyUnits(record.total_amount)
    const newPaidUnits = moneyUnits(record.paid_amount) + amountUnits
    if (newPaidUnits > totalUnits) {
      throw new AppError(`付款金额超出余额 ¥${moneyText(moneyUnits(record.balance))}`, 400)
    }

    const newBalanceUnits = totalUnits - newPaidUnits
    const newPaid = moneyNumber(newPaidUnits), newBalance = moneyNumber(newBalanceUnits)
    const newStatus = newBalanceUnits === 0n ? 3 : 2
    await conn.query(
      'UPDATE payment_records SET paid_amount=?,balance=?,status=? WHERE id=?',
      [moneyText(newPaidUnits), moneyText(newBalanceUnits), newStatus, id],
    )
    const [entryResult] = await conn.query(
      `INSERT INTO payment_entries (record_id,amount,payment_date,method,account_id,remark,operator_id,operator_name)
       VALUES (?,?,?,?,?,?,?,?)`,
      [id, amountText, paymentDate, method || null, accountId, remark || null, operator.operatorId, operator.operatorName],
    )
    await accountSvc.recordTransaction(conn, {
      accountId,
      direction: Number(record.type) === 2 ? accountSvc.DIRECTION.IN : accountSvc.DIRECTION.OUT,
      amount: amountText,
      bizType: Number(record.type) === 2 ? accountSvc.BIZ_TYPE.RECEIPT : accountSvc.BIZ_TYPE.PAYMENT,
      bizId: entryResult.insertId,
      bizNo: record.order_no,
      partyName: record.party_name,
      happenedAt: paymentDate,
      remark: remark || null,
    }, operator)
    await recordPaymentEvent(conn, {
      paymentRecordId: id,
      orderNo: record.order_no,
      eventType: PAYMENT_EVENT.PAYMENT_RECORDED,
      title: '账款登记成功',
      description: newStatus === 3 ? '账款已付清' : '账款部分结清',
      operatorId: operator.operatorId,
      operatorName: operator.operatorName,
      requestId: getRequestId(),
      payload: {
        entryId: entryResult.insertId,
        amount,
        paymentDate,
        method: method || null,
        remark: remark || null,
        newPaid,
        newBalance,
        status: newStatus,
      },
    })
    for (const s of stmtRows) {
      await statementSvc.refreshSettlement(conn, s.statement_id, { cashOnly: true })
    }

    const result = { newPaid, newBalance, status: newStatus, entryId: entryResult.insertId }
    await completeOperationRequest(conn, reqState, {
      data: result, resourceType: 'payment_record', resourceId: Number(id),
    })
    await conn.commit()
    return result
  } catch (error) {
    await conn.rollback()
    throw error
  } finally {
    conn.release()
  }
}

/** 财务确认应付结算金额：确认后才允许登记付款；金额被重算改变会自动打回待确认 */
async function confirmRecord(id, operator, expectedConfirmation) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const [[record]] = await conn.query('SELECT * FROM payment_records WHERE id=? FOR UPDATE', [id])
    if (!record) throw new AppError('账款记录不存在', 404)
    if (Number(record.type) !== 1) throw new AppError('只有应付账款需要财务确认', 400)
    if (Number(record.confirm_status) === 1) throw new AppError('该应付账款已确认', 409)
    if (expectedConfirmation !== undefined) {
      assertCurrentConfirmation(record, await confirmationSources(conn, [record]), expectedConfirmation)
    }
    await conn.query(
      `UPDATE payment_records
       SET confirm_status=1, confirmed_by=?, confirmed_by_name=?, confirmed_at=NOW()
       WHERE id=?`,
      [operator.operatorId ?? null, operator.operatorName ?? null, id],
    )
    await recordPaymentEvent(conn, {
      paymentRecordId: id,
      orderNo: record.order_no,
      eventType: PAYMENT_EVENT.CREATED,
      title: '应付结算已财务确认',
      description: `确认金额 ¥${Number(record.total_amount).toFixed(2)}，可登记付款`,
      operatorId: operator.operatorId,
      operatorName: operator.operatorName,
      requestId: getRequestId(),
      payload: { totalAmount: Number(record.total_amount) },
    })
    await conn.commit()
    return { id: Number(id), confirmStatus: 1 }
  } catch (error) {
    await conn.rollback()
    throw error
  } finally {
    conn.release()
  }
}

/**
 * 应付结算明细对照（财务确认页用）：与 recomputePurchasePayable 完全同口径——
 * 按收货订单×商品分行展示 实际上架量×采购单价，外加已执行采购退货的冲减行。
 */
async function settlementDetail(id) {
  return require('../../utils/exportRows').withExportSnapshot(pool, async conn => {
    const [[record]] = await conn.query('SELECT * FROM payment_records WHERE id=?', [id])
    if (!record) throw new AppError('账款记录不存在', 404)
    if (Number(record.type) !== 1) throw new AppError('只有应付账款有结算明细', 400)
    const sources = await confirmationSources(conn, [record])
    const { lines, returns } = sources.get(Number(record.order_id)) || { lines: [], returns: [] }
    return {
      record: { ...mapPaymentRecord(record), confirmationPreview: confirmationPreview(record, sources) },
      lines: lines.map(r => ({
        taskNo: r.task_no,
        productName: r.product_name,
        articleNumber: r.article_number || null,
        putawayQty: Number(r.putaway_qty),
        unitPrice: Number(r.unit_price),
        amount: Number(r.amount),
      })),
      returns: returns.map(r => ({ returnNo: r.return_no, amount: -Number(r.total_amount) })),
    }
  })
}

// 一页或一批只查两次原始明细。写入时先锁定全部应付，再做一致性读；不能反向锁住收货与退货行。
async function confirmationSources(conn, records) {
  const sources = new Map()
  for (const r of records) {
    if (r.order_id) sources.set(Number(r.order_id), { lines: [], returns: [] })
  }
  if (!sources.size) return sources
  const ids = [...sources.keys()]
  const [lines] = await conn.query(
    `SELECT iti.purchase_order_id, it.id AS task_id, it.warehouse_id, iti.id AS item_id, iti.purchase_item_id,
            it.task_no, iti.product_name, iti.article_number, iti.putaway_qty,
            poi.unit_price, iti.putaway_qty * poi.unit_price AS amount
       FROM inbound_tasks it
       JOIN inbound_task_items iti ON iti.task_id = it.id
       JOIN purchase_order_items poi ON poi.id = iti.purchase_item_id
      WHERE iti.purchase_order_id IN (?) AND it.deleted_at IS NULL
        AND it.status <> 5 AND it.audit_status = 1 AND iti.putaway_qty > 0
      ORDER BY iti.purchase_order_id, it.id, iti.id`,
    [ids],
  )
  const [returns] = await conn.query(
    `SELECT purchase_order_id, id, warehouse_id, return_no, total_amount FROM purchase_returns
      WHERE purchase_order_id IN (?) AND deleted_at IS NULL AND status = 3 ORDER BY purchase_order_id, id`,
    [ids],
  )
  for (const row of lines) sources.get(Number(row.purchase_order_id)).lines.push(row)
  for (const row of returns) sources.get(Number(row.purchase_order_id)).returns.push(row)
  return sources
}

function confirmationPreview(row, sources) {
  // 保留历史四位 DECIMAL；金额相同也可能有新上架批次或不同退货单。摘要仅用于比较，不代替权限。
  const totalAmount = moneyText(moneyUnits(row.total_amount))
  const source = sources.get(Number(row.order_id))
  const basis = [row.id, row.order_id, row.order_no, row.party_name, totalAmount, source]
  const version = require('node:crypto').createHash('sha256').update(JSON.stringify(basis)).digest('hex')
  return { totalAmount, version }
}

function assertCurrentConfirmation(record, sources, expected) {
  const current = confirmationPreview(record, sources)
  if (current.totalAmount !== expected?.totalAmount || current.version !== expected?.version) {
    throw new AppError('应付金额或结算明细已变化，请重新核对后确认', 409, 'PAYMENT_CONFIRMATION_CHANGED')
  }
}

async function findEntries(recordId, includeReceipt = false) {
  const [rows] = await pool.query(
    includeReceipt
      ? `SELECT e.*, r.receipt_no FROM payment_entries e
         JOIN payment_records pr ON pr.id=e.record_id
         LEFT JOIN payment_receipts r ON r.id=e.receipt_id AND r.type=pr.type AND r.deleted_at IS NULL
         WHERE e.record_id=? ORDER BY e.created_at ASC, e.id ASC`
      : 'SELECT * FROM payment_entries WHERE record_id=? ORDER BY created_at ASC',
    [recordId],
  )
  const list = rows.map((row) => ({
    id: row.id,
    entryType: 'payment',
    amount: Number(row.amount),
    ...(includeReceipt ? { recordId: Number(row.record_id), receiptId: row.receipt_id == null ? null : Number(row.receipt_id), receiptNo: row.receipt_no || null,
      ...(row.statement_id == null ? {} : { statementId: Number(row.statement_id) }) } : {}),
    paymentDate: row.payment_date,
    method: row.method,
    remark: row.remark,
    operatorName: row.operator_name,
    createdAt: row.created_at,
  }))
  // 附带已收款供应商退款冲减明细（status=3），使明细合计与 payment_records.paid_amount 一致
  try {
    const [rfRows] = await pool.query(
      `SELECT rf.id, rf.refund_no, rf.refund_date, rf.amount, rf.remark, rf.received_at AS created_at
         FROM supplier_refund_orders rf
        WHERE rf.payment_record_id = ? AND rf.status = 3
        ORDER BY rf.received_at ASC, rf.id ASC`,
      [recordId],
    )
    for (const rf of rfRows) {
      list.push({
        id: -Number(rf.id),
        entryType: 'supplier_refund',
        amount: -Number(rf.amount),
        ...(includeReceipt ? { recordId: Number(recordId), receiptId: null, receiptNo: rf.refund_no } : {}),
        paymentDate: rf.refund_date,
        method: '供应商退款冲回',
        remark: rf.remark || `供应商退款 ${rf.refund_no}`,
        operatorName: null,
        createdAt: rf.created_at,
      })
    }
  } catch (e) {
    if (!e || e.code !== 'ER_NO_SUCH_TABLE') throw e
  }
  return list
}

/**
 * 退货多收/多付超额信用余额一键转为预收/预付款单（payment_receipts）：
 * 不产生现金流水（钱此前已经进/出账户），仅将超额已付金额从本单转为往来单位未核销预收/预付，
 * 供后续任意订单核销抵扣，或再通过退款单退回现金。
 */
async function convertExcessToAdvance(id, { amount = null, businessDate = null, convertDate = null, remark = null } = {}, operator, requestKey = null) {
  const { beijingTodayYmd } = require('../../utils/backendTime')
  const { generateDailyCode } = require('../../utils/codeGenerator')
  const bizDate = businessDate || convertDate || beijingTodayYmd()
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const reqState = await beginResourceOperationRequest(conn, {
      requestKey, action: 'payment.record.convertExcess', userId: operator?.operatorId ?? null,
      resourceType: 'payment_record', resourceId: id,
      intent: conversionIntent({ amount, businessDate: businessDate || convertDate || null, remark }),
    }).catch(rethrowPaymentConflict)
    if (reqState.replay) { await conn.commit(); return reqState.responseData }
    const [stmtRows] = await conn.query(
      'SELECT DISTINCT statement_id FROM reconciliation_statement_items WHERE record_id = ? ORDER BY statement_id',
      [id],
    )
    for (const s of stmtRows) {
      await conn.query('SELECT id FROM reconciliation_statements WHERE id = ? FOR UPDATE', [s.statement_id])
    }
    const [[record]] = await conn.query('SELECT * FROM payment_records WHERE id = ? FOR UPDATE', [id])
    if (!record) throw new AppError('账款记录不存在', 404)
    for (const field of ['total_amount', 'paid_amount', 'balance']) storedCashCents(record[field], `原账款${field}`)
    const totalUnits = moneyUnits(record.total_amount)
    const paidUnits = moneyUnits(record.paid_amount)
    const excessUnits = paidUnits - totalUnits
    if (excessUnits <= 0n) {
      throw new AppError('该账款当前没有多收/多付的超额信用余额，无需转预收/预付', 400, 'NO_EXCESS_CREDIT')
    }
    const convertUnits = amount != null ? moneyUnits(cashNumber(cashCents(amount, { label: '转预收/预付金额' }))) : excessUnits
    if (convertUnits <= 0n || convertUnits > excessUnits) {
      throw new AppError(`转入金额须在 0.01 至 ¥${moneyNumber(excessUnits).toFixed(2)} 之间`, 400)
    }
    const convertAmt = moneyNumber(convertUnits)
    const convertText = moneyText(convertUnits)
    const newPaidUnits = paidUnits - convertUnits
    const newBalanceUnits = totalUnits > newPaidUnits ? totalUnits - newPaidUnits : 0n
    const newStatus = newBalanceUnits === 0n ? 3 : newPaidUnits > 0n ? 2 : 1
    await conn.query(
      'UPDATE payment_records SET paid_amount=?, balance=?, status=? WHERE id=?',
      [moneyText(newPaidUnits), moneyText(newBalanceUnits), newStatus, id],
    )
    await conn.query(
      `INSERT INTO payment_entries (record_id, amount, payment_date, method, remark, operator_id, operator_name)
       VALUES (?, ?, ?, 'excess_to_advance', ?, ?, ?)`,
      [id, moneyText(-convertUnits), bizDate, remark || `多收/多付转预收预付款（原单 ${record.order_no}）`, operator?.operatorId ?? null, operator?.operatorName ?? null],
    )
    // 解析稳定往来单位 party_id（单据或原账款 party_id）
    let resolvedPartyId = record.party_id ? Number(record.party_id) : null
    if (!resolvedPartyId && record.order_id) {
      const tbl = Number(record.type) === 2 ? 'sale_orders' : 'purchase_orders'
      const col = Number(record.type) === 2 ? 'customer_id' : 'supplier_id'
      const [[ord]] = await conn.query(`SELECT ${col} AS pid FROM ${tbl} WHERE id = ?`, [record.order_id])
      if (ord?.pid) resolvedPartyId = Number(ord.pid)
    }
    const prefix = Number(record.type) === 1 ? 'PY' : 'RC'
    const receiptNo = await generateDailyCode(conn, prefix, 'payment_receipts', 'receipt_no')
    const [r] = await conn.query(
      `INSERT INTO payment_receipts
         (receipt_no, type, party_name, amount, settled_amount, balance, status, payment_date, method, account_id, remark, operator_id, operator_name, party_id)
       VALUES (?, ?, ?, ?, 0, ?, 1, ?, ?, NULL, ?, ?, ?, ?)`,
      [
        receiptNo, Number(record.type), record.party_name, convertText, convertText,
        bizDate, Number(record.type) === 2 ? '退货转预收' : '退货转预付',
        remark || `由 ${record.order_no} 退货超额款转入`,
        operator?.operatorId ?? null, operator?.operatorName ?? null, resolvedPartyId,
      ],
    )
    for (const s of stmtRows) {
      await statementSvc.refreshSettlement(conn, s.statement_id, { cashOnly: true })
    }
    await recordPaymentEvent(conn, {
      paymentRecordId: Number(id),
      orderNo: record.order_no,
      eventType: PAYMENT_EVENT.PAYMENT_RECORDED,
      title: Number(record.type) === 2 ? '多收款转客户预收余额' : '多付款转供应商预付余额',
      description: `已转出 ¥${convertAmt.toFixed(2)} 至${Number(record.type) === 2 ? '预收款单' : '预付款单'} ${receiptNo}，可用于抵扣其他订单`,
      operatorId: operator?.operatorId ?? null,
      operatorName: operator?.operatorName ?? null,
      requestId: getRequestId(),
      payload: { receiptId: r.insertId, receiptNo, amount: convertAmt },
    })
    const result = {
      recordId: Number(id),
      receiptId: r.insertId,
      receiptNo,
      amount: convertAmt,
      remainingExcess: moneyNumber(excessUnits - convertUnits),
    }
    await completeOperationRequest(conn, reqState, { data: result, resourceType: 'payment_record', resourceId: Number(id) })
    await conn.commit()
    return result
  } catch (error) {
    await conn.rollback()
    throw error
  } finally {
    conn.release()
  }
}

/**
 * 应收/应付调整核销（坏账核销 6701 / 折让抹零 6603 / 营业外收入 6301 等）：
 * 落 payment_adjustments，同时减少账款总额与未付余额，重算对账单。
 */
async function createAdjustment(id, { adjustType = 'discount', amount, accountCode = null, businessDate = null, happenedAt = null, reason = null }, operator, requestKey = null) {
  const { beijingTodayYmd } = require('../../utils/backendTime')
  const { generateDailyCode } = require('../../utils/codeGenerator')
  if (!['bad_debt', 'discount', 'rounding', 'tail_writeoff', 'other'].includes(String(adjustType))) {
    throw new AppError('调整类型无效（bad_debt / discount / rounding / tail_writeoff / other）', 400)
  }
  cashCents(amount, { label: '调整核销金额' })
  const adjUnits = moneyUnits(amount)
  if (adjUnits <= 0n) throw new AppError('调整核销金额必须大于 0', 400)
  const adjText = moneyText(adjUnits)
  const finalCode = String(accountCode || adjustType).trim()
  const note = reason || String(adjustType)
  const bizDate = businessDate || happenedAt || beijingTodayYmd()
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const reqState = await beginResourceOperationRequest(conn, {
      requestKey, action: 'payment.record.adjust', userId: operator?.operatorId ?? null,
      resourceType: 'payment_record', resourceId: id,
    })
    if (reqState.replay) {
      await assertAdjustmentReplay(conn, reqState.responseData, {
        recordId: id, userId: operator?.operatorId ?? null, amount: adjText, adjustType, accountCode: finalCode,
        businessDate: businessDate || happenedAt, reason: note,
      })
      await conn.commit()
      return reqState.responseData
    }
    const [stmtRows] = await conn.query(
      'SELECT DISTINCT statement_id FROM reconciliation_statement_items WHERE record_id = ? ORDER BY statement_id',
      [id],
    )
    for (const s of stmtRows) {
      await conn.query('SELECT id FROM reconciliation_statements WHERE id = ? FOR UPDATE', [s.statement_id])
    }
    const [[record]] = await conn.query('SELECT * FROM payment_records WHERE id = ? FOR UPDATE', [id])
    if (!record) throw new AppError('账款记录不存在', 404)
    for (const field of ['total_amount', 'paid_amount', 'balance']) storedCashCents(record[field], `原账款${field}`)
    const balanceUnits = moneyUnits(record.balance)
    if (adjUnits > balanceUnits) {
      throw new AppError(`调整金额 ¥${moneyNumber(adjUnits).toFixed(2)} 超出账款未结余额 ¥${moneyNumber(balanceUnits).toFixed(2)}`, 400)
    }
    const newTotalUnits = moneyUnits(record.total_amount) - adjUnits
    const newBalanceUnits = balanceUnits - adjUnits
    const newStatus = newBalanceUnits === 0n ? 3 : moneyUnits(record.paid_amount) > 0n ? 2 : 1
    await conn.query(
      'UPDATE payment_records SET total_amount=?, balance=?, status=? WHERE id=?',
      [moneyText(newTotalUnits), moneyText(newBalanceUnits), newStatus, id],
    )
    const adjustNo = await generateDailyCode(conn, 'PA', 'payment_adjustments', 'adjust_no')
    const [ins] = await conn.query(
      `INSERT INTO payment_adjustments
         (adjust_no, company_id, party_type, party_id, party_name, payment_record_id, adjust_type, amount, account_code, business_date, reason, status, operator_id, operator_name)
       VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      [
        adjustNo, Number(record.type), record.party_id || null, record.party_name, Number(id),
        String(adjustType), adjText, finalCode, bizDate, note,
        operator?.operatorId ?? null, operator?.operatorName ?? null,
      ],
    )
    for (const s of stmtRows) {
      await statementSvc.refreshSettlement(conn, s.statement_id, { cashOnly: true })
    }
    // 调整单保留原始原因，事件摘要列仅容纳 255 个字符。
    const description = `已核销调整 ¥${moneyNumber(adjUnits).toFixed(2)}（科目 ${finalCode}）${reason ? `：${reason}` : ''}`
    await recordPaymentEvent(conn, {
      paymentRecordId: Number(id),
      orderNo: record.order_no,
      eventType: PAYMENT_EVENT.ADJUSTED_BY_RETURN,
      title: `往来调整（${adjustType}）`,
      description: Array.from(description).slice(0, 255).join(''),
      operatorId: operator?.operatorId ?? null,
      operatorName: operator?.operatorName ?? null,
      requestId: getRequestId(),
      payload: { adjustmentId: ins.insertId, adjustNo, adjustType, amount: moneyNumber(adjUnits), accountCode: finalCode },
    })
    const result = { id: ins.insertId, adjustNo, recordId: Number(id), amount: moneyNumber(adjUnits), accountCode: finalCode, newBalance: moneyNumber(newBalanceUnits), status: newStatus }
    await completeOperationRequest(conn, reqState, { data: result, resourceType: 'payment_adjustment', resourceId: ins.insertId })
    await conn.commit()
    return result
  } catch (error) {
    await conn.rollback()
    throw error
  } finally {
    conn.release()
  }
}

async function listAdjustments({ recordId = null, partyType = null, page = 1, pageSize = 20 } = {}) {
  const { page: p, pageSize: ps, offset } = normalizePagination({ page, pageSize })
  const conds = ['1=1']
  const params = []
  if (recordId) { conds.push('payment_record_id = ?'); params.push(Number(recordId)) }
  if (partyType) { conds.push('party_type = ?'); params.push(Number(partyType)) }
  const where = `WHERE ${conds.join(' AND ')}`
  const [rows] = await pool.query(`SELECT * FROM payment_adjustments ${where} ORDER BY id DESC LIMIT ? OFFSET ?`, [...params, ps, offset])
  const [[{ total }]] = await pool.query(`SELECT COUNT(*) AS total FROM payment_adjustments ${where}`, params)
  return {
    list: rows.map(r => ({
      id: Number(r.id), adjustNo: r.adjust_no, partyType: Number(r.party_type), partyId: r.party_id ? Number(r.party_id) : null,
      partyName: r.party_name, paymentRecordId: r.payment_record_id ? Number(r.payment_record_id) : null,
      adjustType: r.adjust_type, amount: Number(r.amount), accountCode: r.account_code,
      businessDate: r.business_date, happenedAt: r.business_date, reason: r.reason, status: Number(r.status), operatorName: r.operator_name, createdAt: r.created_at,
    })),
    pagination: { page: p, pageSize: ps, total: Number(total) },
  }
}

/** 批量财务确认应付账款 */
async function batchConfirmRecords(ids = [], operator, expectedConfirmations) {
  if (!Array.isArray(ids) || !ids.length) throw new AppError('请选择要确认的应付账款', 400)
  const uniqueIds = [...new Set(ids.map(Number).filter(n => Number.isSafeInteger(n) && n > 0))].sort((a, b) => a - b)
  if (!uniqueIds.length) throw new AppError('无效账款编号列表', 400)
  let previews
  if (expectedConfirmations !== undefined) {
    if (!Array.isArray(expectedConfirmations)) throw new AppError('应付确认明细格式不正确', 400)
    previews = new Map(expectedConfirmations.map(p => [p?.id, p]))
    if (previews.size !== uniqueIds.length || previews.size !== expectedConfirmations.length || uniqueIds.some(id => !previews.has(id))) {
      throw new AppError('每笔应付账款都应对应一份确认明细', 400)
    }
  }
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const [rows] = await conn.query('SELECT id, type, confirm_status, order_id, order_no, party_name, total_amount FROM payment_records WHERE id IN (?) ORDER BY id FOR UPDATE', [uniqueIds])
    const pending = rows.filter(r => Number(r.type) === 1 && Number(r.confirm_status) !== 1)
    if (previews) {
      const sources = await confirmationSources(conn, pending)
      for (const r of pending) assertCurrentConfirmation(r, sources, previews.get(Number(r.id)))
    }
    let confirmed = 0
    for (const r of pending) {
      await conn.query(
        'UPDATE payment_records SET confirm_status=1, confirmed_by=?, confirmed_by_name=?, confirmed_at=NOW() WHERE id=?',
        [operator?.operatorId ?? null, operator?.operatorName ?? null, r.id],
      )
      await recordPaymentEvent(conn, {
        paymentRecordId: r.id,
        orderNo: r.order_no,
        eventType: PAYMENT_EVENT.CREATED,
        title: '应付结算批量确认',
        description: `批量确认金额 ¥${Number(r.total_amount).toFixed(2)}`,
        operatorId: operator?.operatorId ?? null,
        operatorName: operator?.operatorName ?? null,
        requestId: getRequestId(),
        payload: { totalAmount: Number(r.total_amount), batch: true },
      })
      confirmed += 1
    }
    await conn.commit()
    return { requested: uniqueIds.length, confirmed }
  } catch (error) {
    await conn.rollback()
    throw error
  } finally {
    conn.release()
  }
}

/** 仅无关联业务、无核销及调整的手工账款可作废，保留已发生的往来流水。 */
async function voidManualRecord(id, operator) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const [[record]] = await conn.query('SELECT * FROM payment_records WHERE id = ? FOR UPDATE', [id])
    if (!record) throw new AppError('账款记录不存在', 404)
    if (record.order_id != null) throw new AppError('业务单据自动生成的账款不可删除', 409)
    if (moneyUnits(record.paid_amount) !== 0n) throw new AppError('已有核销/收付款记录的账款不可删除', 409)
    const [[inStmt]] = await conn.query('SELECT statement_id FROM reconciliation_statement_items WHERE record_id = ? LIMIT 1', [id])
    if (inStmt) throw new AppError('该账款已加入对账单，请先移出对账单再删除', 409)
    const [[freight]] = await conn.query('SELECT id FROM logistics_freight_settlements WHERE payment_record_id = ? LIMIT 1', [id])
    if (freight) throw new AppError('运费汇总生成的应付不可直接删除', 409)
    if (Number(record.type) === 1) {
      const [[inbound]] = await conn.query('SELECT id FROM inbound_tasks WHERE freight_payable_id = ? LIMIT 1', [id])
      if (inbound) throw new AppError('采购入库运费生成的应付不可直接删除', 409)
    }
    const [[linked]] = await conn.query(
      `SELECT id FROM payment_entries WHERE record_id = ?
       UNION ALL SELECT id FROM payment_adjustments WHERE payment_record_id = ? LIMIT 1`, [id, id],
    )
    if (linked) throw new AppError('已有收付款明细或调整单的账款不可删除', 409)
    // 删除没有记账触发器。原记录行锁串行化作废，保留原入账，按同一单位反向记账。
    await conn.query(
      `INSERT INTO party_ledger_events
         (type,party_id,party_name,record_id,document_no,event_type,delta,business_date,baseline_key)
       VALUES (?,?,?,?,?,'MANUAL_VOID',?,CURRENT_DATE(),?)`,
      [record.type, record.party_id, record.party_name, record.id, record.order_no,
       moneyText(-moneyUnits(record.total_amount)), `manual_void:${record.id}`],
    )
    await recordPaymentEvent(conn, {
      paymentRecordId: record.id, orderNo: record.order_no,
      eventType: PAYMENT_EVENT.VOIDED, title: '手工账款作废',
      operatorId: operator?.operatorId ?? null, operatorName: operator?.operatorName ?? null,
      requestId: getRequestId(), payload: { type: record.type, partyId: record.party_id, totalAmount: record.total_amount },
    })
    await conn.query('DELETE FROM payment_records WHERE id = ?', [id])
    await conn.commit()
    return { id: Number(id), deletedBy: operator?.operatorName ?? null }
  } catch (error) {
    await conn.rollback()
    throw error
  } finally {
    conn.release()
  }
}

module.exports = {
  findAll,
  createManual,
  recordPayment,
  confirmRecord,
  batchConfirmRecords,
  convertExcessToAdvance,
  createAdjustment,
  listAdjustments,
  voidManualRecord,
  settlementDetail,
  findEntries,
}
