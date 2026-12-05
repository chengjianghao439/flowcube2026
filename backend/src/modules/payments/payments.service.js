const { pool } = require('../../config/db')
const AppError = require('../../utils/AppError')
const { moneyUnits, moneyText } = require('../../utils/decimalMoney')
const { cashCents, storedCashCents, cashNumber } = require('../../utils/cashMoney')
const moneyNumber = units => cashNumber(storedCashCents(moneyText(units)))
const { getRequestId } = require('../../utils/requestContext')
const { beginCreationOperationRequest, beginResourceOperationRequest, completeOperationRequest } = require('../../utils/operationRequest')
const { PAYMENT_EVENT, record: recordPaymentEvent } = require('./payment-events.service')
const statementSvc = require('./reconciliation-statements.service')
const accountSvc = require('../finance/finance-accounts.service')
const {
  SETTLEMENT_SCOPE_COLUMN, SETTLEMENT_TYPE, isValidSettlementType,
  normalizeSettlementType, buildDueDateSql,
} = require('../../constants/settlementType')
const { normalizePagination } = require('../../utils/pagination')
const { assertFinancePeriodOpen, tryRecordBackfillApplication } = require('../accounting/finance-period.guard')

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
    // 非单据应付的借方科目（任务 3b）：NULL=历史未分类，勾稽按待处理差异报出
    debitAccountCode: row.debit_account_code || null,
    creditAccountCode: row.credit_account_code || null,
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
 * @param settlementTypes 只看这些结算方式的账款（回溯往来方主数据判定）。
 *        账款页传即时结算三种，对账页传月结，不传则不限。
 * @param keyword         按单号或往来方名称模糊查
 */
async function findAll({
  page = 1, pageSize = 20, type = '', status = '', settlementTypes = null, keyword = '',
  orderNo = '', partyName = '', partyId = null,
  confirmStatus = '', startDate = '', endDate = '', dueStart = '', dueEnd = '',
  minAmount = '', maxAmount = '',
} = {}, conn = pool) {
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
  if (endDate)   { conds.push('pr.created_at<DATE_ADD(?, INTERVAL 1 DAY)'); params.push(endDate) }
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
  const [rows] = await conn.query(
    `SELECT pr.* FROM payment_records pr ${where} ORDER BY pr.created_at DESC, pr.id DESC LIMIT ? OFFSET ?`,
    [...params, normalizedPageSize, offset],
  )
  const [[{ total }]] = await conn.query(`SELECT COUNT(*) AS total FROM payment_records pr ${where}`, params)
  const [[summary]] = await conn.query(
    `SELECT COALESCE(SUM(pr.total_amount),0) AS totalAmount,
            COALESCE(SUM(pr.paid_amount),0) AS paidAmount,
            COALESCE(SUM(pr.balance),0) AS balance
     FROM payment_records pr ${where}`,
    params,
  )

  return {
    list: rows.map(mapPaymentRecord),
    pagination: { page: normalizedPage, pageSize: normalizedPageSize, total },
    summary: {
      totalAmount: Number(summary.totalAmount),
      paidAmount: Number(summary.paidAmount),
      balance: Number(summary.balance),
    },
  }
}

/**
 * 手工应付的借方科目校验（任务 3b）。
 *
 * 借方科目是运行期数据（财务逐笔挑），静态映射表表达不了，故校验必须落到 acct_accounts 实际数据上：
 * 科目须存在、启用、未删除且为明细科目（is_leaf=1）——汇总科目挂分录会让科目余额表两边都错。
 * 另挡掉 2202 应付账款本身：借应付、贷应付等于没记，只会让勾稽平得莫名其妙。
 * 凭证引擎随后按同一 code 取科目，两侧同源，不各判一套。
 *
 * companyId 固定默认账套：payment_records 本身没有账套列（公司级表），凭证生成同样以账套 1 为默认，
 * 两侧必须一致，否则校验通过的科目在生成凭证时会「取不到」。多账套应付要先给 payment_records 加
 * company_id，不在本次范围。
 */
async function assertDebitAccount(conn, code, companyId = 1) {
  const [[row]] = await conn.query(
    'SELECT code, name, is_leaf, is_active FROM acct_accounts WHERE code = ? AND company_id = ? AND deleted_at IS NULL',
    [String(code), Number(companyId)],
  )
  if (!row) throw new AppError(`借方科目 ${code} 不存在`, 400)
  if (!Number(row.is_active)) throw new AppError(`借方科目「${row.name}」已停用，不能用于新应付`, 400)
  if (!Number(row.is_leaf)) throw new AppError(`借方科目「${row.name}」是汇总科目，不能直接记账，请选明细科目`, 400)
  if (String(row.code) === '2202') throw new AppError('借方科目不能是应付账款本身', 400)
  return row
}

async function assertCreditAccount(conn, code, companyId = 1) {
  const [[row]] = await conn.query(
    'SELECT code, name, is_leaf, is_active FROM acct_accounts WHERE code = ? AND company_id = ? AND deleted_at IS NULL',
    [String(code), Number(companyId)],
  )
  if (!row) throw new AppError(`贷方科目 ${code} 不存在`, 400)
  if (!Number(row.is_active)) throw new AppError(`贷方科目「${row.name}」已停用，不能用于新应收`, 400)
  if (!Number(row.is_leaf)) throw new AppError(`贷方科目「${row.name}」是汇总科目，不能直接记账，请选明细科目`, 400)
  if (String(row.code) === '1122') throw new AppError('贷方科目不能是应收账款本身', 400)
  return row
}

/** 可选借方科目：默认账套下启用、可记账的明细科目（供财务手工应付录入时挑选） */
async function listDebitAccountOptions(companyId = 1) {
  const [rows] = await pool.query(
    `SELECT code, name, category FROM acct_accounts
      WHERE company_id = ? AND deleted_at IS NULL AND is_active = 1 AND is_leaf = 1 AND code <> '2202'
      ORDER BY code`,
    [Number(companyId)],
  )
  return rows.map(r => ({ code: r.code, name: r.name, category: Number(r.category) }))
}

/** 可选贷方科目：默认账套下启用、可记账的明细科目（供财务手工应收录入时挑选，排除 1122） */
async function listCreditAccountOptions(companyId = 1) {
  const [rows] = await pool.query(
    `SELECT code, name, category FROM acct_accounts
      WHERE company_id = ? AND deleted_at IS NULL AND is_active = 1 AND is_leaf = 1 AND code <> '1122'
      ORDER BY code`,
    [Number(companyId)],
  )
  return rows.map(r => ({ code: r.code, name: r.name, category: Number(r.category) }))
}

async function createManual({ type, orderNo, partyId = null, partyName, totalAmount, dueDate, businessDate = null, remark, debitAccountCode, creditAccountCode, settlementType }, operator, requestKey) {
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
      const [[partyRow]] = await conn.query(`SELECT id, name FROM ${table} WHERE id=? AND deleted_at IS NULL`, [pid])
      if (!partyRow) throw new AppError('往来单位不存在', 404)
      resolvedPartyId = Number(partyRow.id)
      resolvedPartyName = partyRow.name || partyName
    }
    const sType = normalizeSettlementType(settlementType)
    const due = dueDate
      ? { expr: 'DATE(?)', params: [dueDate] }
      : buildDueDateSql(sType, sType === SETTLEMENT_TYPE.MONTHLY ? 30 : 0, new Date())
    const isPayable = Number(type) === 1
    if (isPayable) {
      if (!debitAccountCode) throw new AppError('手工应付必须选择借方科目', 400)
      await assertDebitAccount(conn, debitAccountCode)
    } else {
      if (!creditAccountCode) throw new AppError('手工应收必须选择贷方科目（如 6051 其他业务收入 / 6301 营业外收入）', 400)
      await assertCreditAccount(conn, creditAccountCode)
    }
    if (businessDate) {
      await assertFinancePeriodOpen(conn, businessDate, { bizLabel: isPayable ? '手工应付建账' : '手工应收建账' })
    }
    const reqState = await beginCreationOperationRequest(conn, {
      requestKey,
      action: 'payment.record.create',
      userId: operator?.operatorId ?? null,
      payload: {
        type, orderNo, partyId: resolvedPartyId, partyName: resolvedPartyName, totalAmount, dueDate,
        businessDate: businessDate || null, remark, settlementType: sType,
        debitAccountCode: isPayable ? String(debitAccountCode) : null,
        creditAccountCode: !isPayable ? String(creditAccountCode) : null,
      },
    })
    if (reqState.replay) {
      await conn.commit()
      return reqState.responseData ?? { id: null, replayed: true }
    }

    const [result] = await conn.query(
      `INSERT INTO payment_records (type,order_id,order_no,party_name,total_amount,balance,confirm_status,settlement_type,due_date,business_date,remark,debit_account_code,credit_account_code,party_id)
       VALUES (?,NULL,?,?,?,?,1,?,${due.expr},?,?,?,?,?)`,
      [type, orderNo, resolvedPartyName, totalText, totalText, sType, ...due.params, businessDate || null, remark || null,
       isPayable ? String(debitAccountCode) : null, !isPayable ? String(creditAccountCode) : null, resolvedPartyId],
    )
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
        partyName,
        totalAmount,
        balance: totalAmount,
        settlementType: sType,
        dueDate: dueDate || null,
        remark: remark || null,
        debitAccountCode: isPayable ? String(debitAccountCode) : null,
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

async function recordPayment(id, { amount, paymentDate, method, remark, accountId }, operator, requestKey, { backfill = null, conn: sharedConn = null } = {}) {
  cashCents(amount, { label: '实际收付款金额' })
  const amountUnits = moneyUnits(amount)
  if (amountUnits <= 0n) throw new AppError('付款金额必须大于 0', 400)
  if (!accountId || !Number.isSafeInteger(Number(accountId)) || Number(accountId) <= 0) {
    throw new AppError('登记收付款必须指定资金账户，否则资金流水与总账无法勾稽', 400, 'PAYMENT_ACCOUNT_REQUIRED')
  }
  const amountText = moneyText(amountUnits)
  // 结算方式取账款快照。先拒绝月结，涵盖补录申请和历史成功键的重试；
  // 历史回执仍可通过请求状态查询读取，不删除或改写原回执。这里不加锁，锁内再复核。
  const [[settlementRecord]] = await (sharedConn || pool).query('SELECT settlement_type FROM payment_records WHERE id=?', [id])
  if (!settlementRecord) throw new AppError('账款记录不存在', 404)
  assertDirectPaymentAllowed(settlementRecord)
  // 跨期补录的**申请**分支（2026-09-26 一致性审查 · 任务 7）：业务日期落在已结账期间时，
  // 只落一张待审批申请单，业务数据一行不写——批准前这笔钱不进账。放在业务事务**之前**：
  // 申请单必须独立提交，若与业务同事务，「业务没写成」会把申请单一起回滚，
  // 出纳手里拿着单号、库里却没有这张单。命中即返回，根本不进下面的业务逻辑。
  if (backfill?.mode === 'apply') {
    // 没有资金账户就不会写 finance_account_transactions，也就没有凭证来源——批准执行后
    // 会留下一个永远补不出调整凭证的差异（「钱动了、会计账上没有」正是补录要消灭的状态）。
    // 预先拒绝，让出纳先选账户；比事后把单子卡在「已批准 · 待执行」上清楚得多。
    if (!accountId) {
      throw new AppError(
        '这笔付款没有指定资金账户，不会产生资金流水，跨期补录也就生成不了调整凭证。'
        + '请先选择资金账户再申请补录。',
        400, 'FINANCE_BACKFILL_NO_FUND_ACCOUNT',
      )
    }
    const [[target]] = await pool.query(
      'SELECT order_no, status, type, confirm_status, total_amount, paid_amount, balance FROM payment_records WHERE id = ?',
      [id],
    )
    if (!target) throw new AppError('账款记录不存在', 404)
    for (const field of ['total_amount', 'paid_amount', 'balance']) storedCashCents(target[field], `原账款${field}`)
    // 申请时的**只读**可执行性预检（2026-09-26 一致性审查 · 任务 7）：拿此刻库里的账款状态判断
    // 这笔付款现在做不做得成。为什么必须有：审批是异步的，若申请时不看，一张明摆着付不成的单子
    // （账款已付清、应付未确认、金额超余额）也会走完审批，最后停在「已批准 · 待执行」上——审批人
    // 批了个注定执行不了的动作，还得人工去作废。同一张单子的申请期与执行期用同一条口径，见下面
    // 业务事务里的三处校验（那里带行锁，才是权威判定）。
    // 这里不加锁、不做承诺：审批期间别人先付了这笔钱仍然可能发生，那种漂移由作废/退回重提兜底
    // （finance-backfills.service.cancel），而不是靠这里假装能保证。
    if (Number(target.status) === 3) {
      throw new AppError(`账款 ${target.order_no} 已付清，无需再登记付款，也不必申请跨期补录`, 400, 'FINANCE_BACKFILL_NOT_APPLICABLE')
    }
    if (Number(target.type) === 1 && Number(target.confirm_status) !== 1) {
      throw new AppError(
        `应付账款 ${target.order_no} 尚未财务确认，请先确认结算金额再申请补录付款`,
        409, 'FINANCE_BACKFILL_NOT_APPLICABLE',
      )
    }
    if (moneyUnits(target.paid_amount) + amountUnits > moneyUnits(target.total_amount)) {
      throw new AppError(
        `付款金额超出账款 ${target.order_no} 的余额 ¥${moneyText(moneyUnits(target.balance))}`,
        400, 'FINANCE_BACKFILL_NOT_APPLICABLE',
      )
    }
    const applied = await tryRecordBackfillApplication({
      businessDate: paymentDate,
      bizType: 'payment',
      bizId: Number(id),
      bizNo: target.order_no,
      amount,
      reason: backfill.reason,
      requestKey,
      applicantId: backfill.applicantId,
      applicantName: backfill.applicantName,
      // 快照 = 批准后重放这次调用所需的入参，形状由 finance-backfills.replay 约定；
      // 指纹只覆盖影响金额与资金去向的字段，用于校验同一个键的载荷没变（见 finance-period.guard）。
      requestSnapshot: {
        kind: 'payment',
        recordId: Number(id),
        body: {
          amount, paymentDate, method: method || null, accountId: accountId || null, remark: remark || null,
        },
      },
      fingerprintPayload: { amount, paymentDate, method: method || null, accountId: accountId || null },
    })
    if (applied) return { backfillApplication: applied }
  }

  // sharedConn：补录执行（finance-backfills.execute）要在**一个事务**里做完「重放业务 + 回填申请单
  // 执行痕迹」，所以把连接传进来。此时事务的开启/提交/回滚与连接释放都归调用方，
  // 本函数只是这条事务里的一段——两者分开写就会出现「业务写成了、执行痕迹没写成」，
  // 申请单永远停在「已批准 · 待执行」。
  const own = !sharedConn
  const conn = sharedConn || await pool.getConnection()
  try {
    if (own) await conn.beginTransaction()
    // 幂等：直接登记付款/收款也是「改钱」，连点两次/断网重试不能重复登记（与收付款核销一致）。
    // 缺 X-Request-Key 时 beginOperationRequest 返回 enabled:false 直接放行，不影响老客户端。
    const reqState = await beginResourceOperationRequest(conn, {
      requestKey,
      action: 'payment.record.pay',
      userId: operator.operatorId,
      resourceType: 'payment_record',
      resourceId: id,
    })
    if (reqState.replay) {
      if (own) await conn.commit()
      return reqState.responseData ?? { replayed: true }
    }

    // 跨期闸门（2026-09-26 一致性审查 · 任务 7）：付款日期落在已结账期间时默认 409，
    // 以免这笔钱写进 payment_entries 后 voucher-engine 因期间已封而跳过生凭证——
    // 钱动了、资金流水动了，会计账上却没有。放在其余行锁之前：期间已封就不必再锁
    // 账户/对账单/账款，也不占着别人的锁等待。
    // 只有 mode='execute'（执行已批准的补录）才把补录授权交给闸门，由它放行并给出凭证归属日期；
    // 申请模式（'apply'）若期间真的已结账，早在上面就返回申请单了，走到这里说明期间未结账，
    // 闸门照常按未结账放行即可——授权不该递给一个用不上的分支。
    const periodState = await assertFinancePeriodOpen(conn, paymentDate, {
      bizLabel: '本次付款登记',
      backfill: backfill?.mode === 'execute' ? backfill : null,
    })

    // 补录执行同样必须有资金账户：没有账户就没有资金流水、没有凭证来源，执行完只会留下一个
    // 永远补不出调整凭证的差异。申请侧已挡过一次，这里再挡是因为单子可能来自检查上线之前。
    if (backfill?.mode === 'execute' && !accountId) {
      throw new AppError(
        '这笔补录付款没有资金账户，不会产生资金流水与调整凭证，不能执行。请驳回后重新申请并选择资金账户。',
        409, 'FINANCE_BACKFILL_NO_FUND_ACCOUNT',
      )
    }

    // 若指定资金账户：先锁账户行，保持与 receipts 核销路径「账户 → 对账单 → 账款」一致的加锁
    // 顺序，避免与并发核销(receipts.create 先 recordTransaction 锁账户、再核销锁对账单/账款)
    // 形成 account↔record 反向环死锁。后面的 recordTransaction 对同一账户行是同事务重入。
    if (accountId) {
      await conn.query('SELECT id FROM finance_accounts WHERE id=? FOR UPDATE', [accountId])
    }

    // 统一加锁顺序 statement→record：先锁该账款所属对账单行（若有，升序），再锁账款行。
    // ① 与核销路径（expandStatementAllocation 先锁 statement 再锁 record）方向一致，避免环形等待死锁；
    // ② 结尾 refreshSettlement 依赖的 statement 行必须在聚合重算前锁住，否则并发直付会丢失更新、
    //    把 settled_amount 算少（对照 finance-accounts.recordTransaction 先锁账户行再 refreshBalance 的正范式）。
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
    // 应付确认闸门：自动结算的应付须财务确认后才允许登记付款（分权：仓库结算、财务确认、出纳付款）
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
      [id, amountText, paymentDate, method || null, accountId || null, remark || null, operator.operatorId, operator.operatorName],
    )
    // 资金账户流水与账款登记同事务：钱记在哪个账户上必须与业务同生共死（与 receipts 路径对称）。
    // 应收(type=2)钱进来 → IN/RECEIPT；应付(type=1)钱出去 → OUT/PAYMENT。未选账户不传时跳过
    // （routes 里 accountId optional，兼容旧客户端；新前端弹窗必填）。
    if (accountId) {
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
        // 补录执行：资金流水仍按业务日期 happenedAt 记账（银行对账依据它，不能改成今天），
        // 只有凭证归属日期改用补录当期，并把申请单挂上供自动核对反查
        voucherDateOverride: periodState.voucherDateOverride,
        backfillId: backfill?.mode === 'execute' ? backfill.approvedId : null,
      }, operator)
    }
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
    // 纵深防御：若该账款属于某对账单，付款后同事务刷新对账单汇总投影。正常 UI 里月结账款只经
    // 对账单分配核销（必刷新），但 /payments/:id/pay 直付账款是另一条入口，不刷会让对账单
    // settled_amount/状态漂移（存疑修复 2026-07-28）。statement 行已在上面按序锁住。
    for (const s of stmtRows) {
      await statementSvc.refreshSettlement(conn, s.statement_id, { cashOnly: true })
    }

    // entryId 是本次付款登记写成的分录 id：跨期补录执行时要用它回填
    // finance_period_backfills.executed_biz_id（「这笔补录最终写成了哪条业务记录」的唯一指针）。
    // 少了它，补录单执行成功后该列恒为 NULL，事后无法从补录单反查到业务记录。
    const result = { newPaid, newBalance, status: newStatus, entryId: entryResult.insertId }
    await completeOperationRequest(conn, reqState, {
      data: result, resourceType: 'payment_record', resourceId: Number(id),
    })
    if (own) await conn.commit()
    return result
  } catch (error) {
    if (own) await conn.rollback()
    throw error
  } finally {
    if (own) conn.release()
  }
}

/** 财务确认应付结算金额：确认后才允许登记付款；金额被重算改变会自动打回待确认 */
async function confirmRecord(id, operator) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const [[record]] = await conn.query('SELECT * FROM payment_records WHERE id=? FOR UPDATE', [id])
    if (!record) throw new AppError('账款记录不存在', 404)
    if (Number(record.type) !== 1) throw new AppError('只有应付账款需要财务确认', 400)
    if (Number(record.confirm_status) === 1) throw new AppError('该应付账款已确认', 409)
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
  const [[record]] = await pool.query('SELECT * FROM payment_records WHERE id=?', [id])
  if (!record) throw new AppError('账款记录不存在', 404)
  if (Number(record.type) !== 1) throw new AppError('只有应付账款有结算明细', 400)
  const poId = Number(record.order_id)
  if (!poId) return { record: mapPaymentRecord(record), lines: [], returns: [] }

  const [lines] = await pool.query(
    `SELECT it.task_no, iti.product_name, iti.article_number, iti.putaway_qty,
            poi.unit_price, iti.putaway_qty * poi.unit_price AS amount
       FROM inbound_tasks it
       JOIN inbound_task_items iti ON iti.task_id = it.id
       JOIN purchase_order_items poi ON poi.id = iti.purchase_item_id
      WHERE iti.purchase_order_id = ? AND it.deleted_at IS NULL
        AND it.status <> 5 AND it.audit_status = 1 AND iti.putaway_qty > 0
      ORDER BY it.id, iti.id`,
    [poId],
  )
  const [returns] = await pool.query(
    `SELECT return_no, total_amount FROM purchase_returns
      WHERE purchase_order_id = ? AND deleted_at IS NULL AND status = 3`,
    [poId],
  )
  return {
    record: mapPaymentRecord(record),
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
async function convertExcessToAdvance(id, { amount = null, convertDate = null, remark = null } = {}, operator, requestKey = null) {
  const { beijingTodayYmd } = require('../../utils/backendTime')
  const { generateDailyCode } = require('../../utils/codeGenerator')
  const bizDate = convertDate || beijingTodayYmd()
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const reqState = await beginResourceOperationRequest(conn, {
      requestKey, action: 'payment.record.convertExcess', userId: operator?.operatorId ?? null,
      resourceType: 'payment_record', resourceId: id,
    })
    if (reqState.replay) { await conn.commit(); return reqState.responseData }
    await assertFinancePeriodOpen(conn, bizDate, { bizLabel: '超额款转预收/预付' })
    const [stmtRows] = await conn.query(
      'SELECT DISTINCT statement_id FROM reconciliation_statement_items WHERE record_id = ? ORDER BY statement_id',
      [id],
    )
    for (const s of stmtRows) {
      await conn.query('SELECT id FROM reconciliation_statements WHERE id = ? FOR UPDATE', [s.statement_id])
    }
    const [[record]] = await conn.query('SELECT * FROM payment_records WHERE id = ? FOR UPDATE', [id])
    if (!record) throw new AppError('账款记录不存在', 404)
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
 * 落 payment_adjustments，同时减少账款总额与未付余额，重算对账单；凭证引擎投影 PAYMENT_ADJUSTMENT。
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
  const bizDate = businessDate || happenedAt || beijingTodayYmd()
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const reqState = await beginResourceOperationRequest(conn, {
      requestKey, action: 'payment.record.adjust', userId: operator?.operatorId ?? null,
      resourceType: 'payment_record', resourceId: id,
    })
    if (reqState.replay) { await conn.commit(); return reqState.responseData }
    await assertFinancePeriodOpen(conn, bizDate, { bizLabel: '往来账款调整核销' })
    const [stmtRows] = await conn.query(
      'SELECT DISTINCT statement_id FROM reconciliation_statement_items WHERE record_id = ? ORDER BY statement_id',
      [id],
    )
    for (const s of stmtRows) {
      await conn.query('SELECT id FROM reconciliation_statements WHERE id = ? FOR UPDATE', [s.statement_id])
    }
    const [[record]] = await conn.query('SELECT * FROM payment_records WHERE id = ? FOR UPDATE', [id])
    if (!record) throw new AppError('账款记录不存在', 404)
    const balanceUnits = moneyUnits(record.balance)
    if (adjUnits > balanceUnits) {
      throw new AppError(`调整金额 ¥${moneyNumber(adjUnits).toFixed(2)} 超出账款未结余额 ¥${moneyNumber(balanceUnits).toFixed(2)}`, 400)
    }
    const defaultCode = adjustType === 'bad_debt' ? '6701' : (adjustType === 'rounding' || Number(record.type) === 1 ? '6301' : '6603')
    const finalCode = String(accountCode || defaultCode).trim()
    const [[acct]] = await conn.query(
      'SELECT code, is_leaf, is_active FROM acct_accounts WHERE company_id=1 AND code=? AND deleted_at IS NULL',
      [finalCode],
    )
    if (!acct || !Number(acct.is_active) || !Number(acct.is_leaf)) {
      throw new AppError(`对方科目 ${finalCode} 不存在、已停用或非明细科目`, 400)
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
        String(adjustType), adjText, finalCode, bizDate, reason || String(adjustType),
        operator?.operatorId ?? null, operator?.operatorName ?? null,
      ],
    )
    for (const s of stmtRows) {
      await statementSvc.refreshSettlement(conn, s.statement_id, { cashOnly: true })
    }
    await recordPaymentEvent(conn, {
      paymentRecordId: Number(id),
      orderNo: record.order_no,
      eventType: PAYMENT_EVENT.ADJUSTED_BY_RETURN,
      title: `往来调整（${adjustType}）`,
      description: `已核销调整 ¥${moneyNumber(adjUnits).toFixed(2)}（科目 ${finalCode}）${reason ? `：${reason}` : ''}`,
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
async function batchConfirmRecords(ids = [], operator) {
  if (!Array.isArray(ids) || !ids.length) throw new AppError('请选择要确认的应付账款', 400)
  const uniqueIds = [...new Set(ids.map(Number).filter(n => Number.isSafeInteger(n) && n > 0))].sort((a, b) => a - b)
  if (!uniqueIds.length) throw new AppError('无效账款编号列表', 400)
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const [rows] = await conn.query('SELECT id, type, confirm_status, order_no, total_amount FROM payment_records WHERE id IN (?) ORDER BY id FOR UPDATE', [uniqueIds])
    let confirmed = 0
    for (const r of rows) {
      if (Number(r.type) !== 1 || Number(r.confirm_status) === 1) continue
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

/** 作废删除未核销的手工应收/应付账款（仅 order_id IS NULL 且 paid_amount = 0 且未进对账单且期间未结账） */
async function voidManualRecord(id, operator) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const [[record]] = await conn.query('SELECT * FROM payment_records WHERE id = ? FOR UPDATE', [id])
    if (!record) throw new AppError('账款记录不存在', 404)
    if (record.order_id != null) throw new AppError('业务单据自动生成的账款不可删除', 409)
    if (moneyUnits(record.paid_amount) > 0n) throw new AppError('已有核销/收付款记录的账款不可删除', 409)
    const [[inStmt]] = await conn.query('SELECT statement_id FROM reconciliation_statement_items WHERE record_id = ? LIMIT 1', [id])
    if (inStmt) throw new AppError('该账款已加入对账单，请先移出对账单再删除', 409)
    const [[freight]] = await conn.query('SELECT id FROM logistics_freight_settlements WHERE payment_record_id = ? LIMIT 1', [id])
    if (freight) throw new AppError('运费汇总生成的应付不可直接删除', 409)
    await assertFinancePeriodOpen(conn, record.business_date || record.created_at, { bizLabel: '作废手工账款' })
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
  listDebitAccountOptions,
  listCreditAccountOptions,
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
