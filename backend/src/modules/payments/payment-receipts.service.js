const { createHash } = require('node:crypto')
const { moneyUnits, moneyText } = require('../../utils/decimalMoney')
const { cashCents, storedCashCents, cashNumber, sumCashCents } = require('../../utils/cashMoney')
const moneyNumber = units => cashNumber(storedCashCents(moneyText(units)))
const { assertAllocationParty, resolveReceiptParty, recordParties } = require('./party-identity')
const { pool } = require('../../config/db')
const AppError = require('../../utils/AppError')
const { generateDailyCode } = require('../../utils/codeGenerator')
const { getRequestId } = require('../../utils/requestContext')
const { beginCreationOperationRequest, beginResourceOperationRequest, completeOperationRequest } = require('../../utils/operationRequest')
const { PAYMENT_EVENT, record: recordPaymentEvent } = require('./payment-events.service')
const { reversalBatches } = require('./payment-reapply-batches')
const statementSvc = require('./reconciliation-statements.service')
const accountSvc = require('../finance/finance-accounts.service')
const { normalizePagination } = require('../../utils/pagination')
const { assertFinancePeriodOpen, tryRecordBackfillApplication } = require('../accounting/finance-period.guard')
const { normalizeSettlementType, SETTLEMENT_TYPE } = require('../../constants/settlementType')

/**
 * 收付款单（汇款）与核销。
 *
 * 一笔汇款可以冲抵多笔账款：先落一张 payment_receipts 记录「钱进来了」，再按 allocations
 * 把这笔钱分配到各笔 payment_records 上，每条分配生成一行 payment_entries（带 receipt_id）。
 * 「按单登记」只是 allocations 长度为 1 的特例，两者共用同一套逻辑，不做成两条代码路径。
 *
 * 允许部分核销：分配合计可以小于汇款额，剩余留在 receipt.balance 上供下次继续核销
 * （这也就是预收/预付款）；单笔分配额也可以小于该账款余额，账款留「部分付」。
 */

const RECEIPT_STATUS = { PENDING: 1, PARTIAL: 2, SETTLED: 3 }

function fmtReceipt(row) {
  return {
    id: Number(row.id),
    receiptNo: row.receipt_no,
    type: Number(row.type),
    typeName: Number(row.type) === 1 ? '付款单' : '收款单',
    partyName: row.party_name,
    partyId: row.party_id ? Number(row.party_id) : null,
    amount: Number(row.amount),
    settledAmount: Number(row.settled_amount),
    balance: Number(row.balance),
    status: Number(row.status),
    statusName: { 1: '待核销', 2: '部分核销', 3: '已核销' }[Number(row.status)],
    paymentDate: row.payment_date,
    method: row.method,
    accountId: row.account_id != null ? Number(row.account_id) : null,
    accountName: row.account_name || null,
    remark: row.remark,
    operatorName: row.operator_name,
    createdAt: row.created_at,
  }
}

/**
 * 把「核销对账单 N 元」展开成「核销其下各笔账款」。
 *
 * 按账款创建时间从早到晚依次填满（先清老账），最后一笔可能是部分核销。
 * 对账单必须是已确认状态——草稿单还能改明细，此时核销会让钱对不上账。
 */
async function expandStatementAllocation(conn, statementId, amount, receipt, expected, itemAllocations = null) {
  const [[st]] = await conn.query(
    'SELECT * FROM reconciliation_statements WHERE id=? AND deleted_at IS NULL FOR UPDATE',
    [statementId],
  )
  if (!st) throw new AppError(`对账单 ${statementId} 不存在`, 404)
  if (Number(st.type) !== Number(receipt.type)) throw new AppError(`${st.statement_no} 与本单类型不符`, 400)
  if (receipt.party_id == null && st.party_name !== receipt.party_name) {
    throw new AppError(`${st.statement_no} 属于「${st.party_name}」，与本单往来方「${receipt.party_name}」不一致`, 400)
  }
  const lockedItems = expected ? await lockExpectedStatementItems(conn, st, expected) : null
  if (Number(st.status) === statementSvc.ST.DRAFT) {
    throw new AppError(`${st.statement_no} 还是草稿，请先确认后再核销`, 409)
  }
  cashCents(amount, { label: '核销金额' })
  for (const field of ['total_amount', 'settled_amount', 'balance']) storedCashCents(st[field], `原对账单${field}`)
  const amountUnits = moneyUnits(amount)
  const items = lockedItems ?? (await conn.query(
    `SELECT r.id, r.total_amount, r.paid_amount, r.balance
       FROM reconciliation_statement_items i
       JOIN payment_records r ON r.id = i.record_id
      WHERE i.statement_id = ? AND r.status <> 3
      ORDER BY r.created_at ASC, r.id ASC FOR SHARE`,
    [statementId],
  ))[0]
  const liveBalance = items.reduce((sum, row) => sum + moneyUnits(row.balance), 0n)
  if (liveBalance <= 0n) throw new AppError(`${st.statement_no} 已核销完毕`, 400)
  if (amountUnits > liveBalance) {
    throw new AppError(`核销 ¥${amount.toFixed(2)} 超出 ${st.statement_no} 未核销余额 ¥${moneyNumber(liveBalance).toFixed(2)}`, 400)
  }
  // 可选逐单指定核销明细（替代强制 FIFO）：校验每条 recordId 属于本对账单且金额合计等于本次核销额
  if (Array.isArray(itemAllocations) && itemAllocations.length) {
    const itemById = new Map(items.map(it => [Number(it.id), it]))
    const parts = []
    let sumUnits = 0n
    for (const ia of itemAllocations) {
      const rid = Number(ia.recordId)
      const target = itemById.get(rid)
      if (!target) throw new AppError(`指定账款 #${rid} 不属于对账单 ${st.statement_no} 或已结清`, 400)
      cashCents(ia.amount, { label: '明细核销金额' })
      const u = moneyUnits(ia.amount)
      if (u <= 0n || u > moneyUnits(target.balance)) {
        throw new AppError(`账款 #${rid} 指定核销金额超出余额`, 400)
      }
      sumUnits += u
      parts.push({ recordId: rid, amount: moneyNumber(u), statementId: Number(statementId) })
    }
    if (sumUnits !== amountUnits) {
      throw new AppError(`明细核销合计 ¥${moneyNumber(sumUnits).toFixed(2)} 与对账单核销总额 ¥${moneyNumber(amountUnits).toFixed(2)} 不一致`, 400)
    }
    return parts
  }
  const parts = []
  let left = amountUnits
  for (const it of items) {
    if (left <= 0n) break
    for (const field of ['total_amount', 'paid_amount', 'balance']) storedCashCents(it[field], `原账款${field}`)
    const balance = moneyUnits(it.balance)
    const take = left < balance ? left : balance
    if (take > 0n) {
      // Every selected principal and generated allocation is exact cents;
      // historical fractional balances require review instead of rounding.
      parts.push({ recordId: Number(it.id), amount: moneyNumber(take), statementId: Number(statementId) })
      left -= take
    }
  }
  if (left > 0n) {
    throw new AppError(`${st.statement_no} 下属账款可核销额不足，尚余 ¥${moneyNumber(left).toFixed(2)} 无法分配`, 400)
  }
  return parts
}

/** 汇款单余额变动后重算状态：未动过=待核销，动过但没用完=部分核销，用完=已核销 */
function resolveReceiptStatus(amount, settled) {
  if (settled <= 0) return RECEIPT_STATUS.PENDING
  if (settled >= amount) return RECEIPT_STATUS.SETTLED
  return RECEIPT_STATUS.PARTIAL
}

/**
 * 申请跨期补录前的**只读**可执行性预检（2026-09-26 一致性审查 · 任务 7）。
 *
 * 为什么必须有：审批是异步的。申请时不看这笔业务此刻做不做得成，一张明摆着核销不成的单子
 * （账款已结清、对账单还是草稿、金额超余额）也会一路走到审批，批准后执行失败停在
 * 「已批准 · 待执行」——审批人批了个注定执行不了的动作，还得人工作废。
 * 这里与下面 applyAllocations 的校验用同一套判定，但那边的判定带行锁、才是权威；
 * 这里只读不锁、**不做任何承诺**：审批期间账款被别的单子先结清仍然可能发生，那种漂移由
 * 「作废 / 重新申请」兜底（finance-backfills.service.cancel），不靠这里假装能保证。
 */
async function precheckAllocations(allocations, { type, partyId = null, partyName = null } = {}) {
  allocations.forEach(a => cashCents(a.amount, { label: '核销金额' }))
  const label = Number(type) === 1 ? '付款单' : '收款单'
  const statementIds = [...new Set(allocations.filter(a => a.statementId).map(a => a.statementId))]
  const recordIds = [...new Set(allocations.filter(a => !a.statementId).map(a => a.recordId))]
  const [statements] = statementIds.length ? await pool.query(
    'SELECT id, statement_no, type, party_name, status, total_amount, settled_amount, balance FROM reconciliation_statements WHERE id IN (?) AND deleted_at IS NULL',
    [statementIds],
  ) : [[]]
  const [members] = statementIds.length ? await pool.query(
    'SELECT i.statement_id, r.total_amount,r.paid_amount,r.balance,r.status FROM reconciliation_statement_items i JOIN payment_records r ON r.id=i.record_id WHERE i.statement_id IN (?)',
    [statementIds],
  ) : [[]]
  const [records] = recordIds.length ? await pool.query(
    'SELECT id, order_no, type, party_name, status, confirm_status, total_amount, paid_amount, balance FROM payment_records WHERE id IN (?)', [recordIds],
  ) : [[]]
  const statementById = new Map(statements.map(row => [Number(row.id), row]))
  const recordById = new Map(records.map(row => [Number(row.id), row]))
  const membersByStatement = new Map()
  for (const member of members) {
    const id = Number(member.statement_id)
    if (!membersByStatement.has(id)) membersByStatement.set(id, [])
    membersByStatement.get(id).push(member)
  }
  for (const alloc of allocations) {
    if (alloc.statementId) {
      const st = statementById.get(Number(alloc.statementId))
      if (!st) throw new AppError(`对账单 ${alloc.statementId} 不存在`, 404)
      for (const field of ['total_amount', 'settled_amount', 'balance']) storedCashCents(st[field], `原对账单${field}`)
      for (const member of membersByStatement.get(Number(alloc.statementId)) || []) {
        for (const field of ['total_amount', 'paid_amount', 'balance']) storedCashCents(member[field], `原账款${field}`)
      }
      if (Number(st.type) !== Number(type)) {
        throw new AppError(`${st.statement_no} 与本${label}类型不符`, 400, 'FINANCE_BACKFILL_NOT_APPLICABLE')
      }
      if (partyId == null && partyName != null && st.party_name !== partyName) {
        throw new AppError(
          `${st.statement_no} 属于「${st.party_name}」，与本单往来方「${partyName}」不一致`,
          400, 'FINANCE_BACKFILL_NOT_APPLICABLE',
        )
      }
      if (Number(st.status) === statementSvc.ST.DRAFT) {
        throw new AppError(`${st.statement_no} 还是草稿，请先确认后再申请补录核销`, 409, 'FINANCE_BACKFILL_NOT_APPLICABLE')
      }
      const liveBalance = (membersByStatement.get(Number(alloc.statementId)) || []).reduce((sum, row) => Number(row.status) === 3 ? sum : sum + moneyUnits(row.balance), 0n)
      if (liveBalance <= 0n) {
        throw new AppError(`${st.statement_no} 已核销完毕，无需再申请补录`, 400, 'FINANCE_BACKFILL_NOT_APPLICABLE')
      }
      if (moneyUnits(alloc.amount) > liveBalance) {
        throw new AppError(
          `核销 ¥${Number(alloc.amount).toFixed(2)} 超出 ${st.statement_no} 未核销余额 ¥${moneyNumber(liveBalance).toFixed(2)}`,
          400, 'FINANCE_BACKFILL_NOT_APPLICABLE',
        )
      }
      continue
    }
    const record = recordById.get(Number(alloc.recordId))
    if (!record) throw new AppError(`账款记录 ${alloc.recordId} 不存在`, 404)
    for (const field of ['total_amount', 'paid_amount', 'balance']) storedCashCents(record[field], `原账款${field}`)
    if (Number(record.type) !== Number(type)) {
      throw new AppError(`${record.order_no} 与本${label}类型不符`, 400, 'FINANCE_BACKFILL_NOT_APPLICABLE')
    }
    if (partyId == null && partyName != null && record.party_name !== partyName) {
      throw new AppError(
        `${record.order_no} 属于「${record.party_name}」，与本单往来方「${partyName}」不一致`,
        400, 'FINANCE_BACKFILL_NOT_APPLICABLE',
      )
    }
    if (Number(record.status) === 3) {
      throw new AppError(`${record.order_no} 已结清，无需再申请补录核销`, 400, 'FINANCE_BACKFILL_NOT_APPLICABLE')
    }
    if (Number(record.type) === 1 && Number(record.confirm_status) !== 1) {
      throw new AppError(`${record.order_no} 尚未财务确认，请先确认结算金额再申请补录`, 409, 'FINANCE_BACKFILL_NOT_APPLICABLE')
    }
    if (moneyUnits(alloc.amount) > moneyUnits(record.balance)) {
      throw new AppError(
        `${record.order_no} 核销 ¥${Number(alloc.amount).toFixed(2)} 超出其余额 ¥${Number(record.balance).toFixed(2)}`,
        400, 'FINANCE_BACKFILL_NOT_APPLICABLE',
      )
    }
  }
}

function allocationPreviewConflict() {
  return new AppError('原收款单或目标账款已变化，请重新核对当前预览', 409, 'RECEIPT_ALLOCATION_PREVIEW_CONFLICT')
}

function checkAllocationTarget(record, expected, settlementType = SETTLEMENT_TYPE.CASH) {
  const storedType = settlementType === SETTLEMENT_TYPE.MONTHLY ? Number(record.settlement_type) : normalizeSettlementType(record.settlement_type)
  if (!expected || Number(record.type) !== 2 || Number(record.order_id) !== expected.orderId
    || record.order_no !== expected.orderNo || storedType !== settlementType
    || storedCashCents(record.balance) !== BigInt(expected.balanceCents)
    || storedCashCents(record.paid_amount) !== BigInt(expected.paidCents)
    || storedCashCents(record.total_amount) !== BigInt(expected.totalCents)) throw allocationPreviewConflict()
}

async function lockExpectedStatementItems(conn, row, { statement, targets, partyId }) {
  if (Number(row.status) !== statementSvc.ST.CONFIRMED || row.statement_no !== statement.no
    || (row.confirmed_at == null ? null : new Date(row.confirmed_at).toISOString()) !== statement.confirmedAt
    || storedCashCents(row.total_amount) !== BigInt(statement.totalCents)
    || storedCashCents(row.settled_amount) !== BigInt(statement.paidCents)
    || storedCashCents(row.balance) !== BigInt(statement.balanceCents)) throw allocationPreviewConflict()

  // 已持对账单行锁。先当前读成员，再按正式账款锁序锁住全部成员，包括本次尚未分配的销售单。
  const [members] = await conn.query(
    'SELECT record_id, order_no FROM reconciliation_statement_items WHERE statement_id=? ORDER BY record_id FOR SHARE', [row.id],
  )
  if (members.length !== targets.size || members.some(member => targets.get(Number(member.record_id))?.orderNo !== member.order_no)) {
    throw allocationPreviewConflict()
  }
  const memberIds = members.map(member => Number(member.record_id))
  const [records] = await conn.query(
    'SELECT * FROM payment_records FORCE INDEX (PRIMARY) WHERE id IN (?) ORDER BY id ASC FOR UPDATE', [memberIds],
  )
  if (records.length !== members.length) throw allocationPreviewConflict()
  let total = 0n, paid = 0n, balance = 0n
  for (const record of records) {
    const target = targets.get(Number(record.id))
    checkAllocationTarget(record, target, SETTLEMENT_TYPE.MONTHLY)
    const status = target.balanceCents === 0 ? 3 : target.paidCents > 0 ? 2 : 1
    if (Number(record.status) !== status || target.paidCents + target.balanceCents !== target.totalCents) throw allocationPreviewConflict()
    total += BigInt(target.totalCents)
    paid += BigInt(target.paidCents)
    balance += BigInt(target.balanceCents)
  }
  if (total !== BigInt(statement.totalCents) || paid !== BigInt(statement.paidCents) || balance !== BigInt(statement.balanceCents)) {
    throw allocationPreviewConflict()
  }
  const parties = await recordParties(conn, memberIds, 2)
  if (parties.some(id => id !== partyId)) throw allocationPreviewConflict()
  const ordered = records.sort((a, b) => new Date(a.created_at) - new Date(b.created_at) || Number(a.id) - Number(b.id))
  const expectedOrder = [...targets.keys()]
  if (ordered.some((record, index) => Number(record.id) !== expectedOrder[index])) throw allocationPreviewConflict()
  return ordered.filter(record => Number(record.status) !== 3)
}

/**
 * 把一笔汇款分配核销到若干账款。调用方已开启事务并锁好 receipt 行。
 *
 * 加锁顺序：账款按 id 升序逐行 FOR UPDATE，与 payments.service.recordPayment 的单行锁
 * 共存时不会形成环路（见 docs/claude-md-archive-2026-09-04.md 第 11 节「加锁顺序统一」）。
 */
async function applyAllocations(conn, receipt, allocations, operator, expectedTargets, expectedStatement, ledgerFingerprint, supplement, effectiveEntryDate = null) {
  allocations.forEach(a => cashCents(a.amount, { label: '核销金额' }))
  storedCashCents(receipt.amount, '原收付款本金')
  storedCashCents(receipt.settled_amount, '原收付款已核销金额')
  if (receipt.balance != null) storedCashCents(receipt.balance, '原收付款余额')
  // 跨期闸门（2026-09-26 一致性审查 · 任务 7）由调用方在核销前完成：本函数被调用时，create 路径
  // 已持有 finance_accounts 锁，若在此处再取账套锁，就与直付路径（recordPayment：账套锁 → 账户锁）
  // 形成 ABBA 环。这里只做分配本身——补录留痕不在这里，申请单在执行入口就落了。
  // 统一加锁顺序 statement→record，且 statement 之间也按 id 全局升序：先把本次会触及的所有对账单行
  // （显式核销的 + 直核账款所属的）去重、升序、一次性 FOR UPDATE，再展开、再按 record id 升序锁账款。
  // 原实现里显式对账单在 expandStatementAllocation 内按 allocations 数组顺序逐个加锁、extra 对账单
  // 又在展开后另行升序加锁，两段合起来并非全局有序——两个请求传入的对账单顺序相反（或与 recordPayment
  // 的 ORDER BY statement_id 交错）时会 ABBA 死锁。全局升序预锁后，expandStatementAllocation 内部的
  // FOR UPDATE 成同事务重入，顺序由此处统一掌控；也保证结尾 refreshSettlement 聚合时 statement 已锁。
  const explicitStatementIds = allocations.filter(a => a.statementId).map(a => Number(a.statementId))
  const directRecordIds = [...new Set(
    allocations.filter(a => !a.statementId && a.recordId).map(a => Number(a.recordId)),
  )]
  const extraStatementIds = []
  if (directRecordIds.length) {
    const [extra] = await conn.query(
      'SELECT DISTINCT statement_id FROM reconciliation_statement_items WHERE record_id IN (?)',
      [directRecordIds],
    )
    extra.forEach(s => extraStatementIds.push(Number(s.statement_id)))
  }
  const touchedStatements = [...new Set([...explicitStatementIds, ...extraStatementIds])].sort((a, b) => a - b)
  const stmtStatusById = new Map()
  for (const sid of touchedStatements) {
    const [[stRow]] = await conn.query('SELECT id, statement_no, status FROM reconciliation_statements WHERE id=? FOR UPDATE', [sid])
    if (stRow) stmtStatusById.set(Number(stRow.id), stRow)
  }
  // 直核账款若已归入草稿对账单，同样禁止绕过对账单确认闸门直接核销
  for (const sid of extraStatementIds) {
    const stRow = stmtStatusById.get(sid)
    if (stRow && Number(stRow.status) === statementSvc.ST.DRAFT) {
      throw new AppError(`该账款属于草稿对账单 ${stRow.statement_no}，请先确认对账单后再核销`, 409, 'STATEMENT_DRAFT_NOT_SETTLEABLE')
    }
  }

  // 对账单头已锁。将所有受刷新影响的成员与直核账款合并，按主键升序一次取得锁。
  const [members] = touchedStatements.length ? await conn.query(
    'SELECT record_id FROM reconciliation_statement_items WHERE statement_id IN (?) ORDER BY statement_id,record_id FOR SHARE',
    [touchedStatements],
  ) : [[]]
  const recordIds = [...new Set([...directRecordIds, ...members.map(row => Number(row.record_id))])].sort((a, b) => a - b)
  if (recordIds.length) await conn.query(
    'SELECT id FROM payment_records FORCE INDEX (PRIMARY) WHERE id IN (?) ORDER BY id FOR UPDATE', [recordIds],
  )
  if (directRecordIds.length) {
    const [current] = await conn.query(
      'SELECT statement_id FROM reconciliation_statement_items WHERE record_id IN (?) ORDER BY record_id FOR SHARE', [directRecordIds],
    )
    const currentIds = new Set(current.map(row => Number(row.statement_id)))
    if (currentIds.size !== extraStatementIds.length || extraStatementIds.some(id => !currentIds.has(id))) {
      throw new AppError('账款所属对账单已变化，请重新核对后核销', 409, 'RECEIPT_STATEMENT_CHANGED')
    }
  }

  // 展开对账单类分配成账款级分配：核销的钱最终必须落到 payment_records 上，账款余额才是唯一事实源，
  // 对账单的 settled_amount 只是它们的汇总投影。上面已按序预锁 statement，此处展开时不再新增锁序风险。
  const flattened = []
  for (const a of allocations) {
    if (a.statementId) {
      flattened.push(...await expandStatementAllocation(conn, Number(a.statementId), Number(a.amount), receipt, expectedStatement, a.itemAllocations || null))
    } else {
      flattened.push({ recordId: Number(a.recordId), amount: Number(a.amount), statementId: null })
    }
  }
  const sorted = flattened.sort((a, b) => a.recordId - b.recordId)

  let allocatedUnits = 0n
  const applied = []

  for (const alloc of sorted) {
    if (!Number.isFinite(alloc.amount) || alloc.amount <= 0) {
      throw new AppError('核销金额必须大于 0', 400)
    }
    cashCents(alloc.amount, { label: '展开后核销金额' })
    const allocUnits = moneyUnits(alloc.amount)
    const [[record]] = await conn.query('SELECT * FROM payment_records WHERE id=? FOR UPDATE', [alloc.recordId])
    if (!record) throw new AppError(`账款记录 ${alloc.recordId} 不存在`, 404)
    if (ledgerFingerprint) {
      // 已持原收款单和原应收的锁。当前读校验分录，覆盖余额回到同值却发生过新操作的情况。
      const [entries] = await conn.query('SELECT id, record_id, statement_id, amount FROM payment_entries WHERE receipt_id=? ORDER BY id FOR SHARE', [receipt.id])
      let fingerprint
      try {
        fingerprint = createHash('sha256').update(JSON.stringify(entries.map(row => [Number(row.id), Number(row.record_id),
          Number(row.statement_id ?? 0), String(storedCashCents(row.amount))]))).digest('hex')
      } catch {
        throw allocationPreviewConflict()
      }
      if (fingerprint !== ledgerFingerprint) throw allocationPreviewConflict()
      if (supplement) {
        if (entries.reduce((sum, row) => sum + storedCashCents(row.amount), 0n) !== storedCashCents(receipt.settled_amount)) {
          throw allocationPreviewConflict()
        }
        const ownEntries = entries.filter(row => Number(row.record_id) === Number(record.id))
          .map(row => ({ ...row, order_no: record.order_no }))
        const batch = (await reversalBatches(conn, receipt.id, ownEntries, true)).find(row => row.id === supplement.reversalId)
        if (!batch || batch.issue || batch.proofVersion !== supplement.proofVersion
            || !(batch.open >= Number(storedCashCents(alloc.amount)))) throw allocationPreviewConflict()
      }
    }
    if (expectedTargets && !expectedStatement) checkAllocationTarget(record, expectedTargets.get(alloc.recordId))
    for (const field of ['total_amount', 'paid_amount', 'balance']) storedCashCents(record[field], `原账款${field}`)
    if (Number(record.type) !== Number(receipt.type)) {
      throw new AppError(`${record.order_no} 与本${receipt.type === 1 ? '付款' : '收款'}单类型不符`, 400)
    }
    if (receipt.party_id == null && record.party_name !== receipt.party_name) {
      throw new AppError(`${record.order_no} 属于「${record.party_name}」，与本单往来方「${receipt.party_name}」不一致`, 400)
    }
    if (Number(record.status) === 3) {
      throw new AppError(`${record.order_no} 已结清，无需再核销`, 400)
    }
    // 应付确认闸门与单笔登记保持一致：未经财务确认的应付不允许出款
    if (Number(record.type) === 1 && Number(record.confirm_status) !== 1) {
      throw new AppError(`${record.order_no} 尚未财务确认，请先确认结算金额`, 409)
    }
    const recordBalance = moneyUnits(record.balance)
    if (allocUnits > recordBalance) {
      throw new AppError(`${record.order_no} 核销 ¥${alloc.amount.toFixed(2)} 超出其余额 ¥${moneyNumber(recordBalance).toFixed(2)}`, 400)
    }

    await assertAllocationParty(conn, record.id, receipt)
    const newPaid = moneyUnits(record.paid_amount) + allocUnits
    const newBalance = moneyUnits(record.total_amount) - newPaid
    const newStatus = newBalance <= 0n ? 3 : 2
    await conn.query(
      'UPDATE payment_records SET paid_amount=?,balance=?,status=? WHERE id=?',
      [moneyText(newPaid), moneyText(newBalance > 0n ? newBalance : 0n), newStatus, alloc.recordId],
    )
    const [entry] = await conn.query(
      `INSERT INTO payment_entries (record_id,receipt_id,statement_id,amount,payment_date,method,remark,operator_id,operator_name)
       VALUES (?,?,?,?,?,?,?,?,?)`,
      [
        alloc.recordId, receipt.id, alloc.statementId || null, moneyText(allocUnits), effectiveEntryDate || receipt.payment_date,
        receipt.method || null, `核销自 ${receipt.receipt_no}`,
        operator.operatorId, operator.operatorName,
      ],
    )
    await recordPaymentEvent(conn, {
      paymentRecordId: alloc.recordId,
      orderNo: record.order_no,
      eventType: PAYMENT_EVENT.PAYMENT_RECORDED,
      title: '核销登记',
      description: `由${receipt.type === 1 ? '付款' : '收款'}单 ${receipt.receipt_no} 核销 ¥${alloc.amount.toFixed(2)}${newStatus === 3 ? '，账款已结清' : ''}`,
      operatorId: operator.operatorId,
      operatorName: operator.operatorName,
      requestId: getRequestId(),
      payload: { receiptId: receipt.id, receiptNo: receipt.receipt_no, amount: alloc.amount, balanceAfter: moneyNumber(newBalance > 0n ? newBalance : 0n),
        ...(supplement ? { reapply: { reversalId: supplement.reversalId, receiptId: supplement.receiptId, amount: alloc.amount, entryId: Number(entry.insertId) } } : {}) },
    })

    allocatedUnits += allocUnits
    applied.push({ recordId: alloc.recordId, orderNo: record.order_no, amount: alloc.amount, settled: newStatus === 3,
      ...(expectedTargets ? { entryId: Number(entry.insertId) } : {}),
      ...(expectedStatement ? { statementId: alloc.statementId } : {}) })
  }

  const newSettled = moneyUnits(receipt.settled_amount) + allocatedUnits
  if (newSettled > moneyUnits(receipt.amount)) {
    throw new AppError(
      `核销合计 ¥${moneyNumber(newSettled).toFixed(2)} 超出汇款金额 ¥${Number(receipt.amount).toFixed(2)}`,
      400,
    )
  }
  const newReceiptBalance = moneyUnits(receipt.amount) - newSettled
  await conn.query(
    'UPDATE payment_receipts SET settled_amount=?,balance=?,status=? WHERE id=?',
    [moneyText(newSettled), moneyText(newReceiptBalance), resolveReceiptStatus(moneyUnits(receipt.amount), newSettled), receipt.id],
  )

  // 账款动过之后重算对账单汇总（投影，不独立累加，避免两处漂移）。
  // touchedStatements 含显式核销的对账单与直核账款所属的对账单，两类的 statement 行都已在
  // 记录循环之前 FOR UPDATE 锁住，聚合重算不会与并发直付/核销相互丢失更新。
  for (const sid of touchedStatements) {
    await statementSvc.refreshSettlement(conn, sid, { cashOnly: true })
  }

  return { allocatedTotal: moneyNumber(allocatedUnits), settledAmount: moneyNumber(newSettled), applied, receiptBalance: moneyNumber(newReceiptBalance) }
}

/**
 * 新建收付款单，并可同时核销若干账款（allocations 可为空 = 先挂账，之后再核销）。
 * 接 requestKey 幂等：核销直接改钱，连点两次或断网重试都不能重复扣。
 */
async function create({ type, partyId, partyName, amount, paymentDate, method, accountId, remark, allocations = [] }, operator, requestKey, { backfill = null, conn: sharedConn = null } = {}) {
  cashCents(amount, { label: '实际收付款金额' })
  allocations.forEach(a => cashCents(a.amount, { label: '核销金额' }))
  // 跨期补录的**申请**分支（2026-09-26 一致性审查 · 任务 7）：只落一张待审批申请单，业务数据
  // 一行不写。放在业务事务**之前**——申请单必须独立提交，业务回滚不能把它一起抹掉。
  if (backfill?.mode === 'apply') {
    // 没有资金账户就没有资金流水，也就没有凭证来源：批准执行后会留下一个永远补不出调整凭证的
    // 差异。路由层 accountId 是必填，这里是防御（旧客户端/重放数据）。
    if (!accountId) {
      throw new AppError(
        '本次登记没有指定资金账户，不会产生资金流水，跨期补录也就生成不了调整凭证。'
        + '请先选择资金账户再申请补录。',
        400, 'FINANCE_BACKFILL_NO_FUND_ACCOUNT',
      )
    }
    // 申请期的只读可执行性预检（新建单只有 allocations 有漂移风险：账款可能在审批期间被别人结清）
    if (allocations.length) await precheckAllocations(allocations, { type, partyId, partyName })
    const applied = await tryRecordBackfillApplication({
      businessDate: paymentDate,
      bizType: 'receipt',
      amount,
      reason: backfill.reason,
      requestKey,
      applicantId: backfill.applicantId,
      applicantName: backfill.applicantName,
      // 快照 = 批准后重放这次调用所需的入参（形状见 finance-backfills.replay）
      requestSnapshot: {
        kind: 'receipt',
        body: {
          type, partyId: partyId ?? null, partyName, amount, paymentDate,
          method: method || null, accountId: accountId || null, remark: remark || null, allocations,
        },
      },
      fingerprintPayload: {
        type, partyName, amount, paymentDate, method: method || null, accountId: accountId || null,
        allocations: allocations.map(a => ({
          recordId: a.recordId ?? null, statementId: a.statementId ?? null, amount: a.amount,
        })),
      },
    })
    if (applied) return { backfillApplication: applied }
  }

  // sharedConn：补录执行要在**一个事务**里做完「重放业务 + 回填申请单执行痕迹」，
  // 此时事务边界归调用方，本函数只是这条事务里的一段（详见 payments.service.recordPayment 同段注释）。
  const own = !sharedConn
  const conn = sharedConn || await pool.getConnection()
  try {
    if (own) {
      await conn.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
      await conn.beginTransaction()
    }
    const reqState = await beginCreationOperationRequest(conn, {
      requestKey,
      action: 'payment.receipt.create',
      userId: operator.operatorId,
      payload: { type, partyId, partyName, amount, paymentDate, method, accountId, remark, allocations },
    })
    if (reqState.replay) {
      // 重放命中已成功的请求：直接返回原响应，绝不重复核销
      if (own) await conn.commit()
      return reqState.responseData ?? { replayed: true }
    }

    const total = moneyNumber(moneyUnits(amount))
    if (!Number.isFinite(total) || total <= 0) throw new AppError('汇款金额必须大于 0', 400)

    // 跨期闸门（2026-09-26 一致性审查 · 任务 7）：本单落库必写资金账户流水（accountId 必填），
    // 流水会生成 receipt_in / payment_out 凭证；业务日期落在已结账期间时凭证引擎会跳过它——
    // 钱进了账户、会计账上却没有。所以**无条件**过闸门，不按「本次是否核销」分叉：按
    // allocations.length 分叉会漏掉「只挂账不核销」（预收/预付）那一类，它同样写流水。
    // 业务日期取 paymentDate（钱实际发生的那天）而非今天——单子可能是上月建的、今天才提交，
    // 凭证仍按 paymentDate 落在上月。
    // 位置必须在下面 recordTransaction（取 finance_accounts 锁）之前：全局加锁顺序统一为
    // 「账套锁 → 账户锁 → 对账单锁 → 账款锁」，否则与直付路径（recordPayment 同序）成 ABBA 环。
    const periodState = await assertFinancePeriodOpen(conn, paymentDate, {
      bizLabel: '本次登记',
      backfill: backfill?.mode === 'execute' ? backfill : null,
    })

    // 补录执行必须有资金账户：没有账户就没有资金流水、没有凭证来源，执行完只会留下一个永远
    // 补不出调整凭证的差异。路由层 accountId 必填，这里是防御（旧单子/快照来自检查之前）。
    if (backfill?.mode === 'execute' && !accountId) {
      throw new AppError(
        '本次补录登记没有资金账户，不会产生资金流水与调整凭证，不能执行。请驳回后重新申请并选择资金账户。',
        409, 'FINANCE_BACKFILL_NO_FUND_ACCOUNT',
      )
    }

    const resolvedPartyId = await resolveReceiptParty(conn, { type, partyId, partyName, allocations })
    if (resolvedPartyId != null) {
      const table = Number(type) === 2 ? 'sale_customers' : 'supply_suppliers'
      const [[party]] = await conn.query(`SELECT name FROM ${table} WHERE id=?`, [resolvedPartyId])
      if (party) partyName = party.name
    }
    const prefix = Number(type) === 1 ? 'PY' : 'RC'
    const receiptNo = await generateDailyCode(conn, prefix, 'payment_receipts', 'receipt_no')
    const [r] = await conn.query(
      `INSERT INTO payment_receipts
         (receipt_no,type,party_name,amount,settled_amount,balance,status,payment_date,method,account_id,remark,operator_id,operator_name,party_id)
       VALUES (?,?,?,?,0,?,1,?,?,?,?,?,?,?)`,
      [receiptNo, Number(type), partyName, total, total, paymentDate, method || null, accountId || null,
       remark || null, operator.operatorId, operator.operatorName, resolvedPartyId],
    )

    // 资金流水与收付款单同事务：钱记在哪个账户上必须和这笔业务同生共死。
    // 应收(type=2)是钱进来，应付(type=1)是钱出去。
    if (accountId) {
      await accountSvc.recordTransaction(conn, {
        accountId,
        direction: Number(type) === 2 ? accountSvc.DIRECTION.IN : accountSvc.DIRECTION.OUT,
        amount: total,
        bizType: Number(type) === 2 ? accountSvc.BIZ_TYPE.RECEIPT : accountSvc.BIZ_TYPE.PAYMENT,
        bizId: r.insertId,
        bizNo: receiptNo,
        partyName,
        happenedAt: paymentDate,
        remark: remark || null,
        // 补录执行：资金流水仍按业务日期 happenedAt 记账（银行对账依据它，不能改成今天），
        // 只有凭证归属日期改用补录当期，并把申请单挂上供自动核对反查
        voucherDateOverride: periodState.voucherDateOverride,
        backfillId: backfill?.mode === 'execute' ? backfill.approvedId : null,
      }, operator)
    }
    const receipt = {
      id: r.insertId, receipt_no: receiptNo, type: Number(type), party_name: partyName, party_id: resolvedPartyId,
      amount: total, settled_amount: 0, payment_date: paymentDate, method: method || null,
    }

    let result = { allocatedTotal: 0, applied: [], receiptBalance: total }
    if (allocations.length) result = await applyAllocations(conn, receipt, allocations, operator)

    const data = {
      id: r.insertId,
      receiptNo,
      amount: total,
      settledAmount: result.allocatedTotal,
      balance: result.receiptBalance,
      applied: result.applied,
    }
    await completeOperationRequest(conn, reqState, { data, resourceType: 'payment_receipt', resourceId: r.insertId })
    if (own) await conn.commit()
    return data
  } catch (error) {
    if (own) await conn.rollback()
    throw error
  } finally {
    if (own) conn.release()
  }
}

/** 用某张收付款单的剩余余额继续核销（预收款后续冲抵订单走这里） */
async function settle(receiptId, { allocations = [], settleDate = null, expectedAllocation }, operator, requestKey, { backfill = null, conn: sharedConn = null } = {}) {
  allocations.forEach(a => cashCents(a.amount, { label: '核销金额' }))
  if (!allocations.length) throw new AppError('请至少选择一笔账款进行核销', 400)
  let expectedTargets, expectedStatement
  if (expectedAllocation) {
    const { statement, partyId } = expectedAllocation
    expectedTargets = new Map(expectedAllocation.targets.map(row => [row.recordId, row]))
    const bound = statement
      ? allocations.length === 1 && allocations[0].statementId === statement.id
      : expectedTargets.size === allocations.length && new Set(allocations.map(row => row.recordId)).size === allocations.length
        && allocations.every(row => !row.statementId && expectedTargets.has(row.recordId))
    if (!requestKey || backfill || !bound || expectedTargets.size !== expectedAllocation.targets.length) {
      throw new AppError('核销预览必须绑定同一原对账单或逐笔现结账款，并使用原请求键', 400)
    }
    if (statement) expectedStatement = { statement, partyId, targets: expectedTargets }
  }
  // 跨期补录的**申请**分支（2026-09-26 一致性审查 · 任务 7）：只落待审批申请单，不进业务事务。
  // 金额是本次核销的合计（各分配额之和），不是整张单的余额。
  if (backfill?.mode === 'apply') {
    const [[target]] = await pool.query(
      'SELECT receipt_no, payment_date, type, party_id, party_name, amount, settled_amount, balance FROM payment_receipts WHERE id = ? AND deleted_at IS NULL',
      [receiptId],
    )
    if (!target) throw new AppError('收付款单不存在', 404)
    // 申请期的只读可执行性预检：这张单本身可能已被别人核销掉一部分，逐笔账款也可能已结清。
    // 两处都查——单子余额不够与某笔账款余额不够是两种不同的拒绝理由，合并成一句申请人看不懂。
    for (const field of ['amount', 'settled_amount', 'balance']) storedCashCents(target[field], `原收付款${field}`)
    const allocTotalUnits = allocations.reduce((sum, a) => sum + moneyUnits(a.amount), 0n)
    if (allocTotalUnits > moneyUnits(target.balance)) {
      throw new AppError(
        `本次核销合计 ¥${moneyNumber(allocTotalUnits).toFixed(2)} 超出该单剩余可核销金额 ¥${Number(target.balance).toFixed(2)}`,
        400, 'FINANCE_BACKFILL_NOT_APPLICABLE',
      )
    }
    await precheckAllocations(allocations, {
      type: target.type, partyId: target.party_id, partyName: target.party_name,
    })
    const applied = await tryRecordBackfillApplication({
      businessDate: settleDate || target.payment_date,
      bizType: 'receipt_settle',
      bizId: Number(receiptId),
      bizNo: target.receipt_no,
      amount: cashNumber(sumCashCents(allocations.map(a => a.amount))),
      reason: backfill.reason,
      requestKey,
      applicantId: backfill.applicantId,
      applicantName: backfill.applicantName,
      requestSnapshot: {
        kind: 'receipt_settle',
        receiptId: Number(receiptId),
        body: { allocations, ...(settleDate ? { settleDate } : {}) },
      },
      fingerprintPayload: {
        receiptId: Number(receiptId),
        settleDate: settleDate || null,
        allocations: allocations.map(a => ({
          recordId: a.recordId ?? null, statementId: a.statementId ?? null, amount: a.amount,
        })),
      },
    })
    if (applied) return { backfillApplication: applied }
  }

  // sharedConn：补录执行要在一个事务里做完「重放业务 + 回填申请单执行痕迹」（同 create）。
  const own = !sharedConn
  const conn = sharedConn || await pool.getConnection()
  try {
    if (own) {
      await conn.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
      await conn.beginTransaction()
    }
    const reqState = await beginResourceOperationRequest(conn, {
      requestKey,
      action: 'payment.receipt.settle',
      userId: operator.operatorId,
      resourceType: 'payment_receipt',
      resourceId: receiptId,
    })
    if (reqState.replay) {
      // 分次补办的同键回放须仍指向原冲回及原分配。
      const ack = reqState.responseData
      if (expectedAllocation?.reversalEntryId != null || ack?.reversalEntryId != null) {
        if (ack?.reversalEntryId !== expectedAllocation?.reversalEntryId || allocations.length !== 1 || ack?.applied?.length !== 1
            || ack.applied[0].recordId !== allocations[0].recordId || ack.applied[0].amount !== allocations[0].amount) {
          throw allocationPreviewConflict()
        }
      }
      if (own) await conn.commit()
      return reqState.responseData ?? { replayed: true }
    }

    // 跨期闸门（2026-09-26 一致性审查 · 任务 7）：业务日期取单子的 payment_date（钱实际发生的
    // 那天），不是今天。这里先用非锁读取日期，好让账套锁排在 receipt 行锁之前——与 create
    // 路径保持同一全局加锁顺序（账套锁 → 收付款单 → 对账单 → 账款），避免与直付路径成 ABBA 环。
    // 非锁读不会读到中途改动的值：payment_date 在单据建好之后没有更新入口。
    // 核销本身不写资金流水（钱在 create 时已进账户），所以这里只拦不留痕：已结账期间不该再改
    // 往来清账进度（会与已封存的账龄/对账口径不一致）。只有 mode='execute' 才把补录授权交给闸门。
    const [[dateRow]] = await conn.query(
      'SELECT payment_date FROM payment_receipts WHERE id=? AND deleted_at IS NULL',
      [receiptId],
    )
    if (!dateRow) throw new AppError('收付款单不存在', 404)
    const rawReceiptDate = dateRow.payment_date instanceof Date
      ? require('../../utils/backendTime').beijingTodayYmd(dateRow.payment_date)
      : String(dateRow.payment_date).slice(0, 10)
    if (settleDate && settleDate < rawReceiptDate) {
      throw new AppError(`核销日期（${settleDate}）不能早于原收付款日期（${rawReceiptDate}）`, 400, 'INVALID_SETTLE_DATE')
    }
    // 支持显式传入核销日期 settleDate，解决「上月预付且已结账、本月到货无法核销」的阻断；
    // 未传 settleDate 时沿用原 receipt.payment_date，完整保持既有跨期补录契约。
    const effectiveSettleDate = settleDate || dateRow.payment_date
    await assertFinancePeriodOpen(conn, effectiveSettleDate, {
      bizLabel: '本次核销',
      backfill: backfill?.mode === 'execute' ? backfill : null,
    })

    const [[receipt]] = await conn.query(
      'SELECT * FROM payment_receipts WHERE id=? AND deleted_at IS NULL FOR UPDATE',
      [receiptId],
    )
    if (!receipt) throw new AppError('收付款单不存在', 404)
    if (expectedAllocation && (Number(receipt.type) !== 2 || Number(receipt.party_id) !== expectedAllocation.partyId
      || receipt.receipt_no !== expectedAllocation.receiptNo
      || storedCashCents(receipt.balance) !== BigInt(expectedAllocation.receiptBalanceCents)
      || storedCashCents(receipt.settled_amount) !== BigInt(expectedAllocation.settledCents))) throw allocationPreviewConflict()
    if (Number(receipt.status) === RECEIPT_STATUS.SETTLED) throw new AppError('该单已核销完毕', 400)

    if (expectedAllocation?.receiptLedgerFingerprint && (allocations.length !== 1 || expectedStatement)) throw allocationPreviewConflict()
    const reversalId = expectedAllocation?.reversalEntryId
    if (reversalId != null && (!expectedAllocation.receiptLedgerFingerprint || !reqState.id || !operator.operatorId)) throw allocationPreviewConflict()
    const supplement = reversalId == null ? undefined : { reversalId, receiptId: reqState.id, proofVersion: expectedAllocation.reversalProofVersion }
    const result = await applyAllocations(conn, receipt, allocations, operator, expectedTargets, expectedStatement,
      expectedAllocation?.receiptLedgerFingerprint, supplement, settleDate || null)
    const data = {
      id: Number(receiptId),
      receiptNo: receipt.receipt_no,
      settledAmount: result.settledAmount,
      balance: result.receiptBalance,
      applied: result.applied,
      ...(supplement ? { reversalEntryId: reversalId } : {}),
    }
    await completeOperationRequest(conn, reqState, { data, resourceType: 'payment_receipt', resourceId: Number(receiptId) })
    if (own) await conn.commit()
    return data
  } catch (error) {
    if (own) await conn.rollback()
    throw error
  } finally {
    if (own) conn.release()
  }
}

async function findAll({
  page = 1, pageSize = 20, type = '', status = '', keyword = '',
  receiptNo = '', partyId = '', partyName = '',
  startDate = '', endDate = '', minAmount = '', maxAmount = '',
} = {}) {
  const { page: p, pageSize: ps, offset } = normalizePagination({ page, pageSize })
  // 列名一律带 r. 前缀：主查询要 JOIN 账户表取名称，不加前缀会有歧义
  const conds = ['r.deleted_at IS NULL']
  const params = []
  if (type) { conds.push('r.type=?'); params.push(Number(type)) }
  if (status) { conds.push('r.status=?'); params.push(Number(status)) }
  const pid = Number(partyId)
  if (Number.isInteger(pid) && pid > 0) { conds.push('r.party_id=?'); params.push(pid) }
  const kw = String(keyword || '').trim()
  if (kw) { conds.push('(r.receipt_no LIKE ? OR r.party_name LIKE ?)'); params.push(`%${kw}%`, `%${kw}%`) }
  const no = String(receiptNo || '').trim()
  if (no) { conds.push('r.receipt_no LIKE ?'); params.push(`%${no}%`) }
  const party = String(partyName || '').trim()
  if (party) { conds.push('r.party_name LIKE ?'); params.push(`%${party}%`) }
  if (startDate) { conds.push('r.payment_date>=?'); params.push(startDate) }
  if (endDate)   { conds.push('r.payment_date<=?'); params.push(endDate) }
  if (minAmount !== '' && minAmount != null) { conds.push('r.amount>=?'); params.push(Number(minAmount)) }
  if (maxAmount !== '' && maxAmount != null) { conds.push('r.amount<=?'); params.push(Number(maxAmount)) }
  const where = `WHERE ${conds.join(' AND ')}`

  const [rows] = await pool.query(
    `SELECT r.*, a.name AS account_name
       FROM payment_receipts r
       LEFT JOIN finance_accounts a ON a.id = r.account_id
       ${where}
      ORDER BY r.created_at DESC, r.id DESC LIMIT ? OFFSET ?`,
    [...params, ps, offset],
  )
  const [[{ total }]] = await pool.query(`SELECT COUNT(*) AS total FROM payment_receipts r ${where}`, params)
  const [[summary]] = await pool.query(
    `SELECT COALESCE(SUM(r.amount),0) AS amount,
            COALESCE(SUM(r.settled_amount),0) AS settledAmount,
            COALESCE(SUM(r.balance),0) AS balance
     FROM payment_receipts r ${where}`,
    params,
  )
  return {
    list: rows.map(fmtReceipt),
    summary: { amount: Number(summary.amount), settledAmount: Number(summary.settledAmount), balance: Number(summary.balance) },
    pagination: { page: p, pageSize: ps, total },
  }
}

/** 收付款单详情：含核销到哪些账款 */
async function findById(id, { trace = false } = {}) {
  const [[row]] = await pool.query(
    `SELECT r.*, a.name AS account_name FROM payment_receipts r
       LEFT JOIN finance_accounts a ON a.id = r.account_id
      WHERE r.id=? AND r.deleted_at IS NULL`, [id])
  if (!row) throw new AppError('收付款单不存在', 404)
  const [entries] = await pool.query(
    `SELECT e.id, e.amount, e.payment_date, e.created_at, e.statement_id,
            r.id AS record_id, r.order_id, r.type, r.order_no, r.total_amount, r.paid_amount, r.balance, r.status
       FROM payment_entries e
       JOIN payment_records r ON r.id = e.record_id
      WHERE e.receipt_id = ?
      ORDER BY e.id ASC`,
    [id],
  )
  let fundSourceId = null
  if (trace && Number(row.type) === 2 && row.account_id) {
    const [funds] = await pool.query(
      'SELECT id FROM finance_account_transactions WHERE biz_type=? AND biz_id=? AND biz_no=? AND account_id=? AND direction=? LIMIT 2',
      [accountSvc.BIZ_TYPE.RECEIPT, id, row.receipt_no, row.account_id, accountSvc.DIRECTION.IN],
    )
    if (funds.length === 1) fundSourceId = Number(funds[0].id)
  }
  return {
    ...fmtReceipt(row),
    ...(trace ? { fundSourceId } : {}),
    ...(Number(row.type) === 2 ? { reversalBatches: await reversalBatches(pool, id, entries) } : {}),
    settlements: entries.map(e => ({
      entryId: Number(e.id),
      recordId: Number(e.record_id),
      ...(e.statement_id == null ? {} : { statementId: Number(e.statement_id) }),
      orderId: e.order_id == null ? null : Number(e.order_id),
      type: Number(e.type),
      orderNo: e.order_no,
      amount: Number(e.amount),
      orderTotal: Number(e.total_amount),
      orderPaid: Number(e.paid_amount),
      orderBalance: Number(e.balance),
      orderStatus: Number(e.status),
      createdAt: e.created_at,
    })),
  }
}

/**
 * 反核销（仅未结账期间允许）：撤回某条 payment_entries 核销分配，
 * 恢复原账款未结余额与收付款单剩余可核销余额，同事务刷新所属对账单投影。
 * 严格遵循锁序：账套锁(期间闸门) → payment_receipts → reconciliation_statements → payment_records。
 */
async function unallocate(receiptId, { entryId, reason = null }, operator) {
  const eid = Number(entryId)
  if (!Number.isSafeInteger(eid) || eid <= 0) throw new AppError('请指定要反核销的明细编号', 400)
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const [[entryPeek]] = await conn.query(
      'SELECT id, record_id, receipt_id, amount, payment_date FROM payment_entries WHERE id=? AND receipt_id=?',
      [eid, Number(receiptId)],
    )
    if (!entryPeek) throw new AppError('核销明细不存在', 404)
    const entryUnits = moneyUnits(entryPeek.amount)
    if (entryUnits <= 0n) throw new AppError('仅正向核销明细可反核销', 400)
    await assertFinancePeriodOpen(conn, entryPeek.payment_date, { bizLabel: '反核销操作' })

    const [[receipt]] = await conn.query('SELECT * FROM payment_receipts WHERE id=? AND deleted_at IS NULL FOR UPDATE', [Number(receiptId)])
    if (!receipt) throw new AppError('收付款单不存在', 404)
    const [stmtRows] = await conn.query(
      'SELECT DISTINCT statement_id FROM reconciliation_statement_items WHERE record_id = ? ORDER BY statement_id',
      [entryPeek.record_id],
    )
    for (const s of stmtRows) {
      await conn.query('SELECT id FROM reconciliation_statements WHERE id=? FOR UPDATE', [s.statement_id])
    }
    const [[record]] = await conn.query('SELECT * FROM payment_records WHERE id=? FOR UPDATE', [entryPeek.record_id])
    if (!record) throw new AppError('关联账款记录不存在', 404)
    const [[entry]] = await conn.query('SELECT * FROM payment_entries WHERE id=? AND receipt_id=? FOR UPDATE', [eid, Number(receiptId)])
    if (!entry) throw new AppError('核销明细已被撤回', 409)
    // 检查该明细是否已被供应商退款分配占用
    try {
      const [[rfUsed]] = await conn.query(
        "SELECT id FROM supplier_refund_allocations WHERE entry_id=? AND budget_state IN ('draft','reserved','received') LIMIT 1",
        [eid],
      )
      if (rfUsed) throw new AppError('该核销记录已关联供应商退款单，不可反核销', 409)
    } catch (e) {
      if (!e || e.code !== 'ER_NO_SUCH_TABLE') throw e
    }
    const newPaidUnits = moneyUnits(record.paid_amount) - entryUnits
    if (newPaidUnits < 0n) throw new AppError('原账款已付金额不足以反核销', 409)
    const newBalanceUnits = moneyUnits(record.total_amount) > newPaidUnits ? moneyUnits(record.total_amount) - newPaidUnits : 0n
    const newStatus = newBalanceUnits === 0n ? 3 : newPaidUnits > 0n ? 2 : 1
    await conn.query(
      'UPDATE payment_records SET paid_amount=?, balance=?, status=? WHERE id=?',
      [moneyText(newPaidUnits), moneyText(newBalanceUnits), newStatus, record.id],
    )
    const newSettledUnits = moneyUnits(receipt.settled_amount) - entryUnits
    if (newSettledUnits < 0n) throw new AppError('收付款单已核销金额不足以反核销', 409)
    const newReceiptBalUnits = moneyUnits(receipt.amount) - newSettledUnits
    await conn.query(
      'UPDATE payment_receipts SET settled_amount=?, balance=?, status=? WHERE id=?',
      [moneyText(newSettledUnits), moneyText(newReceiptBalUnits), resolveReceiptStatus(moneyUnits(receipt.amount), newSettledUnits), receipt.id],
    )
    await conn.query('DELETE FROM payment_entries WHERE id=?', [eid])
    for (const s of stmtRows) {
      await statementSvc.refreshSettlement(conn, s.statement_id, { cashOnly: true })
    }
    await recordPaymentEvent(conn, {
      paymentRecordId: Number(record.id),
      orderNo: record.order_no,
      eventType: PAYMENT_EVENT.REFUND,
      title: '反核销',
      description: `已撤销来自 ${receipt.receipt_no} 的核销 ¥${moneyNumber(entryUnits).toFixed(2)}${reason ? `（${reason}）` : ''}`,
      operatorId: operator?.operatorId ?? null,
      operatorName: operator?.operatorName ?? null,
      requestId: getRequestId(),
      payload: { receiptId: Number(receipt.id), entryId: eid, amount: moneyNumber(entryUnits), reason: reason || null },
    })
    await conn.commit()
    return {
      receiptId: Number(receipt.id),
      entryId: eid,
      recordId: Number(record.id),
      amount: moneyNumber(entryUnits),
      receiptBalance: moneyNumber(newReceiptBalUnits),
    }
  } catch (error) {
    await conn.rollback()
    throw error
  } finally {
    conn.release()
  }
}

/**
 * 未核销预收/预付余额直接原路退款（无需绑定单笔订单）。
 * 锁序：账套锁(期间闸门) → finance_accounts → payment_receipts。
 *   - 客户预收(type=2)退回：资金账户 OUT + biz_type=REFUND → 凭证 借 1122 / 贷 1002
 *   - 供应商预付(type=1)收回：资金账户 IN + biz_type=OTHER(counterpart=2202) → 凭证 借 1002 / 贷 2202
 */
async function refundAdvance(receiptId, { amount, accountId, refundDate, remark = null }, operator, requestKey = null) {
  const amtCents = cashCents(amount, { label: '退款金额' })
  const amtNum = cashNumber(amtCents)
  if (!Number.isFinite(amtNum) || amtNum <= 0) throw new AppError('退款金额必须大于 0', 400)
  const amtUnits = moneyUnits(amtNum)
  const accId = Number(accountId)
  if (!Number.isSafeInteger(accId) || accId <= 0) throw new AppError('请选择退款资金账户', 400, 'REFUND_ACCOUNT_REQUIRED')
  const bizDate = String(refundDate || beijingTodayYmd()).slice(0, 10)

  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const reqState = await beginResourceOperationRequest(conn, {
      requestKey,
      action: 'payment.receipt.refund',
      userId: operator?.operatorId ?? operator?.userId ?? null,
      resourceType: 'payment_receipt',
      resourceId: Number(receiptId),
    })
    if (reqState.replay) {
      await conn.commit()
      return reqState.responseData
    }
    await assertFinancePeriodOpen(conn, bizDate, { bizLabel: '预收/预付余额退款' })
    const [[acct]] = await conn.query('SELECT id, is_active, company_id FROM finance_accounts WHERE id=? AND deleted_at IS NULL FOR UPDATE', [accId])
    if (!acct || Number(acct.is_active) === 0) throw new AppError('退款资金账户不存在或已停用', 400, 'REFUND_ACCOUNT_INVALID')
    if (acct.company_id != null && Number(acct.company_id) !== 1) {
      throw new AppError('往来预收/预付退款仅允许使用主账套资金账户', 400, 'REFUND_ACCOUNT_INVALID')
    }
    const [[receipt]] = await conn.query('SELECT * FROM payment_receipts WHERE id=? AND deleted_at IS NULL FOR UPDATE', [Number(receiptId)])
    if (!receipt) throw new AppError('收付款单不存在', 404)
    const balUnits = moneyUnits(receipt.balance)
    if (amtUnits > balUnits) {
      throw new AppError(`退款金额 ¥${amtNum.toFixed(2)} 超过该单未核销余额 ¥${moneyNumber(balUnits).toFixed(2)}`, 400, 'RECEIPT_REFUND_EXCEED_BALANCE')
    }
    const isCustomer = Number(receipt.type) === 2
    const newSettledUnits = moneyUnits(receipt.settled_amount) + amtUnits
    const newBalUnits = balUnits - amtUnits
    await conn.query(
      'UPDATE payment_receipts SET settled_amount=?, balance=?, status=? WHERE id=?',
      [moneyText(newSettledUnits), moneyText(newBalUnits), resolveReceiptStatus(moneyUnits(receipt.amount), newSettledUnits), receipt.id],
    )
    await accountSvc.recordTransaction(conn, {
      accountId: accId,
      direction: isCustomer ? accountSvc.DIRECTION.OUT : accountSvc.DIRECTION.IN,
      amount: amtNum,
      bizType: isCustomer ? accountSvc.BIZ_TYPE.REFUND : accountSvc.BIZ_TYPE.OTHER,
      bizId: Number(receipt.id),
      bizNo: `${receipt.receipt_no}-RF`,
      partyName: receipt.party_name,
      happenedAt: bizDate,
      counterpartAccountCode: isCustomer ? null : '2202',
      remark: remark || `${isCustomer ? '退回客户预收款' : '收回供应商预付款'} ${receipt.receipt_no}`,
    }, { operatorId: operator?.operatorId ?? operator?.userId, operatorName: operator?.operatorName })
    const result = {
      receiptId: Number(receipt.id),
      receiptNo: receipt.receipt_no,
      refundAmount: amtNum,
      balance: moneyNumber(newBalUnits),
    }
    await completeOperationRequest(conn, reqState, { data: result, resourceType: 'payment_receipt', resourceId: Number(receipt.id) })
    await conn.commit()
    return result
  } catch (error) {
    await conn.rollback()
    throw error
  } finally {
    conn.release()
  }
}

module.exports = { create, settle, unallocate, refundAdvance, findAll, findById }
