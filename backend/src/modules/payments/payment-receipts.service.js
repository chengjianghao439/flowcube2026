const { createHash } = require('node:crypto')
const { moneyUnits, moneyText } = require('../../utils/decimalMoney')
const { cashCents, storedCashCents, cashNumber } = require('../../utils/cashMoney')
const { beijingTodayYmd } = require('../../utils/backendTime')
const moneyNumber = units => cashNumber(storedCashCents(moneyText(units)))
const { receiptSettlementSql } = require('./advance-refund-proof')
const { assertNetBalance, assertRecordBalance } = require('./payment-balances')
const { lockedRecordParty, assertAllocationParty, resolveReceiptParty, recordParties, statementPartyMismatch } = require('./party-identity')
const { pool } = require('../../config/db')
const { parsePartyScope } = require('./payment-query')
const { settlementIntent, refundIntent, rethrowPaymentConflict } = require('./payment-intent')
const { withReadSnapshot } = require('../../utils/readSnapshot')
const AppError = require('../../utils/AppError')
const { generateDailyCode } = require('../../utils/codeGenerator')
const { getRequestId } = require('../../utils/requestContext')
const { beginCreationOperationRequest, beginResourceOperationRequest, completeOperationRequest } = require('../../utils/operationRequest')
const { PAYMENT_EVENT, record: recordPaymentEvent } = require('./payment-events.service')
const { reversalBatches } = require('./payment-reapply-batches')
const statementSvc = require('./reconciliation-statements.service')
const accountSvc = require('../finance/finance-accounts.service')
const { normalizePagination } = require('../../utils/pagination')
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

// 核销、反核销和退回预收预付都依赖同一笔可用余额。锁内先验证，不能用新余额覆盖旧差异。
function assertReceiptBalance(receipt) {
  const amount = storedCashCents(receipt.amount, '原收付款本金')
  const settled = storedCashCents(receipt.settled_amount, '原收付款已核销金额')
  const balance = storedCashCents(receipt.balance, '原收付款余额')
  if (amount < 0n || settled < 0n || balance < 0n || amount !== settled + balance
      || Number(receipt.status) !== resolveReceiptStatus(amount, settled)) {
    throw new AppError('收付款单本金、已核销金额、余款或状态不一致，请先核对原单与分录', 409, 'RECEIPT_BALANCE_REVIEW_REQUIRED')
  }
}

// 所有收付款单分配和退回均先锁单头。当前事务 READ COMMITTED，等待锁后再按同一时点核对明细。
async function assertReceiptSettlement(conn, receipt) {
  assertReceiptBalance(receipt)
  const [[proof]] = await conn.query(receiptSettlementSql, [receipt.id, receipt.id, receipt.id])
  if (Number(proof.fractional_count) > 0) {
    throw new AppError('核销分录存在历史非分金额，请核对原账，不能自动舍入', 409, 'CASH_LEGACY_PRECISION_REVIEW_REQUIRED')
  }
  const entries = storedCashCents(proof.entry_amount, '核销分录净额')
  const returned = storedCashCents(proof.verified, '已核实的预收预付退款')
  if (entries < 0n || entries + returned !== storedCashCents(receipt.settled_amount)
      || Number(proof.unverified_count) !== 0 || Number(proof.verified_count) !== Number(proof.refund_events)) {
    throw new AppError('已核销金额、核销分录与预收预付退款凭据不一致，请先核对原单与资金流水', 409, 'RECEIPT_SETTLEMENT_REVIEW_REQUIRED')
  }
  return entries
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
 * 先按对账单 id、再按账款主键升序取锁。同一账款的多次核销按顺序消费剩余余额。
 */
async function applyAllocations(conn, receipt, allocations, operator, expectedTargets, expectedStatement, ledgerFingerprint, supplement, effectiveEntryDate = null) {
  allocations.forEach(a => cashCents(a.amount, { label: '核销金额' }))
  assertReceiptBalance(receipt)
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
    const [[stRow]] = await conn.query('SELECT id, statement_no, status, type, party_id, party_name, deleted_at FROM reconciliation_statements WHERE id=? FOR UPDATE', [sid])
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
  const statementMembers = new Set(members.map(row => Number(row.record_id)))
  const recordIds = [...new Set([...directRecordIds, ...statementMembers])].sort((a, b) => a - b)
  const [lockedRows] = recordIds.length ? await conn.query(
    `SELECT id,type,order_id,order_no,party_name,total_amount,paid_amount,balance,status,confirm_status,settlement_type
       FROM payment_records FORCE INDEX (PRIMARY) WHERE id IN (?) ORDER BY id FOR UPDATE`, [recordIds],
  ) : [[]]
  const lockedRecords = new Map(lockedRows.map(row => [Number(row.id), row]))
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
  const targets = [...new Set(sorted.map(a => a.recordId))]
  for (const id of targets) {
    const record = lockedRecords.get(id)
    if (!record) throw new AppError(`账款记录 ${id} 不存在`, 404)
    if (Number(record.type) !== Number(receipt.type)) {
      throw new AppError(`${record.order_no} 与本${receipt.type === 1 ? '付款' : '收款'}单类型不符`, 400)
    }
  }
  // 指定部分核销时也要校验整单，包含已结清和本次没有分配到的成员。
  for (const sid of touchedStatements) {
    const header = stmtStatusById.get(sid)
    if (!header || header.deleted_at != null || Number(header.type) !== Number(receipt.type)
        || (header.party_id != null && Number(header.party_id) !== Number(receipt.party_id))
        || (receipt.party_id == null && header.party_name !== receipt.party_name)) throw statementPartyMismatch()
  }
  for (const id of statementMembers) {
    const member = lockedRecords.get(id)
    if (!member || Number(member.type) !== Number(receipt.type)
        || (receipt.party_id == null && member.party_name !== receipt.party_name)) throw statementPartyMismatch()
  }
  // 已锁定全部目标且使用 READ COMMITTED。一并核验原单归属，不在写入过程中逐行回查。
  await assertAllocationParty(conn, recordIds, receipt, statementMembers)

  let allocatedUnits = 0n
  const applied = []

  for (const alloc of sorted) {
    if (!Number.isFinite(alloc.amount) || alloc.amount <= 0) {
      throw new AppError('核销金额必须大于 0', 400)
    }
    cashCents(alloc.amount, { label: '展开后核销金额' })
    const allocUnits = moneyUnits(alloc.amount)
    const record = lockedRecords.get(alloc.recordId)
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

    // 与按单登记一致，按已锁账款的结算快照判定。仅经对账单展开的分配带有 statementId。
    if (!alloc.statementId && Number(record.settlement_type) === SETTLEMENT_TYPE.MONTHLY) {
      throw new AppError('月结账款请通过对账单核销付款', 409, 'MONTHLY_PAYMENT_REQUIRES_STATEMENT')
    }
    const total = moneyUnits(record.total_amount)
    const paid = moneyUnits(record.paid_amount)
    assertNetBalance(total, paid, recordBalance)
    const newPaid = paid + allocUnits
    const newBalance = total - newPaid
    const newStatus = newBalance <= 0n ? 3 : 2
    const paidText = moneyText(newPaid)
    const balanceText = moneyText(newBalance > 0n ? newBalance : 0n)
    await conn.query(
      'UPDATE payment_records SET paid_amount=?,balance=?,status=? WHERE id=?',
      [paidText, balanceText, newStatus, alloc.recordId],
    )
    // 同一请求可能分两次核销同一账款，后续分配以刚写入的余额为准。
    Object.assign(record, { paid_amount: paidText, balance: balanceText, status: newStatus })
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
async function create({ type, partyId, partyName, amount, paymentDate, method, accountId, remark, allocations = [] }, operator, requestKey) {
  cashCents(amount, { label: '实际收付款金额' })
  allocations.forEach(a => cashCents(a.amount, { label: '核销金额' }))

  const conn = await pool.getConnection()
  try {
    await conn.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
    await conn.beginTransaction()
    const reqState = await beginCreationOperationRequest(conn, {
      requestKey,
      action: 'payment.receipt.create',
      userId: operator.operatorId,
      payload: { type, partyId, partyName, amount, paymentDate, method, accountId, remark, allocations },
    })
    if (reqState.replay) {
      await conn.commit()
      return reqState.responseData ?? { replayed: true }
    }

    const total = moneyNumber(moneyUnits(amount))
    if (!Number.isFinite(total) || total <= 0) throw new AppError('汇款金额必须大于 0', 400)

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
      }, operator)
    }
    const receipt = {
      id: r.insertId, receipt_no: receiptNo, type: Number(type), party_name: partyName, party_id: resolvedPartyId,
      amount: total, settled_amount: 0, balance: total, status: RECEIPT_STATUS.PENDING,
      payment_date: paymentDate, method: method || null,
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
    await conn.commit()
    return data
  } catch (error) {
    await conn.rollback()
    throw error
  } finally {
    conn.release()
  }
}

/** 用某张收付款单的剩余余额继续核销（预收款后续冲抵订单走这里） */
async function settle(receiptId, { allocations = [], settleDate = null, expectedAllocation }, operator, requestKey) {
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
    if (!requestKey || !bound || expectedTargets.size !== expectedAllocation.targets.length) {
      throw new AppError('核销预览必须绑定同一原对账单或逐笔现结账款，并使用原请求键', 400)
    }
    if (statement) expectedStatement = { statement, partyId, targets: expectedTargets }
  }

  const conn = await pool.getConnection()
  try {
    await conn.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
    await conn.beginTransaction()
    const reqState = await beginResourceOperationRequest(conn, {
      requestKey,
      action: 'payment.receipt.settle',
      userId: operator.operatorId,
      resourceType: 'payment_receipt',
      resourceId: receiptId,
      intent: settlementIntent({ allocations, settleDate, expectedAllocation }),
    }).catch(rethrowPaymentConflict)
    if (reqState.replay) {
      const ack = reqState.responseData
      if (expectedAllocation?.reversalEntryId != null || ack?.reversalEntryId != null) {
        if (ack?.reversalEntryId !== expectedAllocation?.reversalEntryId || allocations.length !== 1 || ack?.applied?.length !== 1
            || ack.applied[0].recordId !== allocations[0].recordId || ack.applied[0].amount !== allocations[0].amount) {
          throw allocationPreviewConflict()
        }
      }
      await conn.commit()
      return reqState.responseData ?? { replayed: true }
    }

    const [[receipt]] = await conn.query(
      'SELECT * FROM payment_receipts WHERE id=? AND deleted_at IS NULL FOR UPDATE',
      [receiptId],
    )
    if (!receipt) throw new AppError('收付款单不存在', 404)
    const rawReceiptDate = receipt.payment_date instanceof Date
      ? beijingTodayYmd(receipt.payment_date)
      : String(receipt.payment_date).slice(0, 10)
    if (settleDate && settleDate < rawReceiptDate) {
      throw new AppError(`核销日期（${settleDate}）不能早于原收付款日期（${rawReceiptDate}）`, 400, 'INVALID_SETTLE_DATE')
    }
    if (expectedAllocation && (Number(receipt.type) !== 2 || Number(receipt.party_id) !== expectedAllocation.partyId
      || receipt.receipt_no !== expectedAllocation.receiptNo
      || storedCashCents(receipt.balance) !== BigInt(expectedAllocation.receiptBalanceCents)
      || storedCashCents(receipt.settled_amount) !== BigInt(expectedAllocation.settledCents))) throw allocationPreviewConflict()
    if (Number(receipt.status) === RECEIPT_STATUS.SETTLED) throw new AppError('该单已核销完毕', 400)

    if (expectedAllocation?.receiptLedgerFingerprint && (allocations.length !== 1 || expectedStatement)) throw allocationPreviewConflict()
    const reversalId = expectedAllocation?.reversalEntryId
    if (reversalId != null && (!expectedAllocation.receiptLedgerFingerprint || !reqState.id || !operator.operatorId)) throw allocationPreviewConflict()
    const supplement = reversalId == null ? undefined : { reversalId, receiptId: reqState.id, proofVersion: expectedAllocation.reversalProofVersion }
    await assertReceiptSettlement(conn, receipt)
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
    await conn.commit()
    return data
  } catch (error) {
    await conn.rollback()
    throw error
  } finally {
    conn.release()
  }
}

async function findAll({
  page = 1, pageSize = 20, type = '', status = '', keyword = '',
  receiptNo = '', partyId = '', partyName = '',
  startDate = '', endDate = '', minAmount = '', maxAmount = '',
} = {}, conn = pool) {
  const { page: p, pageSize: ps, offset } = normalizePagination({ page, pageSize })
  // 列名一律带 r. 前缀：主查询要 JOIN 账户表取名称，不加前缀会有歧义
  const conds = ['r.deleted_at IS NULL']
  const params = []
  const scope = parsePartyScope(type, partyId === '' ? null : partyId)
  if (scope.type) { conds.push('r.type=?'); params.push(scope.type) }
  if (status) { conds.push('r.status=?'); params.push(Number(status)) }
  if (scope.partyId != null) { conds.push('r.party_id=?'); params.push(scope.partyId) }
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

  // 同一条语句中取合计和明细，空页仍能读到合计，账户名称只连本页。
  const [result] = await conn.query(
    `SELECT items.*, totals.*, a.name AS account_name
       FROM (
         SELECT COUNT(*) AS row_count, COALESCE(SUM(r.amount),0) AS sum_amount,
                COALESCE(SUM(r.settled_amount),0) AS sum_settled, COALESCE(SUM(r.balance),0) AS sum_balance
           FROM payment_receipts r ${where}
       ) totals
       LEFT JOIN (
         SELECT r.* FROM payment_receipts r ${where}
          ORDER BY r.created_at DESC, r.id DESC LIMIT ? OFFSET ?
       ) items ON 1=1
       LEFT JOIN finance_accounts a ON a.id = items.account_id
      ORDER BY items.created_at DESC, items.id DESC`,
    [...params, ...params, ps, offset],
  )
  const [summary] = result
  return {
    list: summary.id == null ? [] : result.map(fmtReceipt),
    summary: {
      amount: Number(summary.sum_amount),
      settledAmount: Number(summary.sum_settled),
      balance: Number(summary.sum_balance),
    },
    pagination: { page: p, pageSize: ps, total: Number(summary.row_count) },
  }
}

/** 收付款单详情：含核销到哪些账款 */
async function findById(id, { trace = false } = {}) {
  return withReadSnapshot(pool, conn => readReceipt(conn, id, trace))
}

async function readReceipt(conn, id, trace) {
  const [[row]] = await conn.query(
    `SELECT r.*, a.name AS account_name FROM payment_receipts r
       LEFT JOIN finance_accounts a ON a.id = r.account_id
      WHERE r.id=? AND r.deleted_at IS NULL`, [id])
  if (!row) throw new AppError('收付款单不存在', 404)
  const [entries] = await conn.query(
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
    const [funds] = await conn.query(
      'SELECT id FROM finance_account_transactions WHERE biz_type=? AND biz_id=? AND biz_no=? AND account_id=? AND direction=? LIMIT 2',
      [accountSvc.BIZ_TYPE.RECEIPT, id, row.receipt_no, row.account_id, accountSvc.DIRECTION.IN],
    )
    if (funds.length === 1) fundSourceId = Number(funds[0].id)
  }
  return {
    ...fmtReceipt(row),
    ...(trace ? { fundSourceId } : {}),
    ...(Number(row.type) === 2 ? { reversalBatches: await reversalBatches(conn, id, entries) } : {}),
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

function entryMismatch() {
  return new AppError('原核销分录与收付款单或账款不一致，请先核对归属和金额', 409, 'RECEIPT_ENTRY_MISMATCH')
}

async function lockReversalEntry(conn, receipt, record, peek, totalEntries) {
  const [[entry]] = await conn.query(
    `SELECT e.id,e.record_id,e.receipt_id,e.statement_id,e.amount,e.payment_date,
        (SELECT SUM(p.amount) FROM payment_entries p WHERE p.receipt_id=e.receipt_id
           AND p.record_id=e.record_id AND p.statement_id <=> e.statement_id) source_amount
       FROM payment_entries e WHERE e.id=? AND e.receipt_id=? FOR UPDATE OF e`,
    [peek.id, receipt.id],
  )
  if (!entry) throw new AppError('核销明细已被撤回', 409)
  if (String(entry.record_id) !== String(record.id) || String(entry.record_id) !== String(peek.record_id)
      || String(entry.receipt_id) !== String(receipt.id) || String(entry.statement_id) !== String(peek.statement_id)
      || moneyUnits(entry.amount) !== moneyUnits(peek.amount) || String(entry.payment_date) !== String(peek.payment_date)
      || Number(receipt.type) !== Number(record.type) || ![1, 2].includes(Number(record.type))) throw entryMismatch()

  const owner = await lockedRecordParty(conn, record)
  if (receipt.party_id == null ? owner != null || receipt.party_name !== record.party_name
    : !Number.isSafeInteger(Number(receipt.party_id)) || owner !== Number(receipt.party_id)) throw entryMismatch()

  // 退款和其他账款的核销不能抵扣原分录已冲回的部分。只允许整笔撤回。
  const amount = storedCashCents(entry.amount, '原核销金额')
  if (amount > totalEntries || amount > storedCashCents(entry.source_amount, '原核销来源净额')) {
    throw new AppError('原分录已有冲回，整笔撤回会超过有效核销净额，请核对冲回明细', 409, 'RECEIPT_REVERSAL_EXCEEDS_NET')
  }
  return moneyUnits(entry.amount)
}

/**
 * 反核销撤回某条 payment_entries 核销分配，
 * 恢复原账款未结余额与收付款单剩余可核销余额，同事务刷新所属对账单投影。
 * 严格遵循锁序：payment_receipts → reconciliation_statements → payment_records。
 */
async function unallocate(receiptId, { entryId, reason = null }, operator) {
  const eid = Number(entryId)
  if (!Number.isSafeInteger(eid) || eid <= 0) throw new AppError('请指定要反核销的明细编号', 400)
  const conn = await pool.getConnection()
  try {
    await conn.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
    await conn.beginTransaction()
    const [[entryPeek]] = await conn.query(
      'SELECT id, record_id, receipt_id, statement_id, amount, payment_date FROM payment_entries WHERE id=? AND receipt_id=?',
      [eid, Number(receiptId)],
    )
    if (!entryPeek) throw new AppError('核销明细不存在', 404)
    if (moneyUnits(entryPeek.amount) <= 0n) throw new AppError('仅正向核销明细可反核销', 400)

    const [[receipt]] = await conn.query('SELECT * FROM payment_receipts WHERE id=? AND deleted_at IS NULL FOR UPDATE', [Number(receiptId)])
    if (!receipt) throw new AppError('收付款单不存在', 404)
    const totalEntries = await assertReceiptSettlement(conn, receipt)
    const { record, stmtRows } = await statementSvc.lockStatementRecord(conn, entryPeek.record_id)
    if (!record) throw new AppError('关联账款记录不存在', 404)
    const entryUnits = await lockReversalEntry(conn, receipt, record, entryPeek, totalEntries)
    // 取消退款只释放预算。迁移 280 的 fk_sra_entry 仍禁止删除原付款分配。
    try {
      const [[rfUsed]] = await conn.query(
        'SELECT id FROM supplier_refund_allocations WHERE entry_id=? LIMIT 1 FOR SHARE',
        [eid],
      )
      if (rfUsed) throw new AppError('该核销记录已关联供应商退款单，取消退款后也须保留原分配，不可反核销，请联系财务核对', 409, 'SUPPLIER_REFUND_ALLOCATION_LINKED')
    } catch (e) {
      if (!e || e.code !== 'ER_NO_SUCH_TABLE') throw e
    }
    assertRecordBalance(record)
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
    const [removed] = await conn.query(
      'DELETE FROM payment_entries WHERE id=? AND receipt_id=? AND record_id=?', [eid, receipt.id, record.id],
    )
    if (removed.affectedRows !== 1) throw entryMismatch()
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
 * 锁序：finance_accounts → payment_receipts。退回客户预收款为支出，收回供应商预付款为收入。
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
    await conn.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
    await conn.beginTransaction()
    const reqState = await beginResourceOperationRequest(conn, {
      requestKey,
      action: 'payment.receipt.refund',
      userId: operator?.operatorId ?? operator?.userId ?? null,
      resourceType: 'payment_receipt',
      resourceId: Number(receiptId),
      intent: refundIntent({ amount: amtNum, accountId: accId, refundDate, remark }),
    }).catch(rethrowPaymentConflict)
    if (reqState.replay) {
      await conn.commit()
      return reqState.responseData
    }
    const [[acct]] = await conn.query('SELECT id, is_active FROM finance_accounts WHERE id=? AND deleted_at IS NULL FOR UPDATE', [accId])
    if (!acct || Number(acct.is_active) === 0) throw new AppError('退款资金账户不存在或已停用', 400, 'REFUND_ACCOUNT_INVALID')
    const [[receipt]] = await conn.query('SELECT * FROM payment_receipts WHERE id=? AND deleted_at IS NULL FOR UPDATE', [Number(receiptId)])
    if (!receipt) throw new AppError('收付款单不存在', 404)
    await assertReceiptSettlement(conn, receipt)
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
    const fund = await accountSvc.recordTransaction(conn, {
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
    // 汇款新增已全额抵减往来，退回未核销款只改变收付款单余额，没有分录触发器补回。
    await conn.query(
      `INSERT INTO party_ledger_events
         (type,party_id,party_name,receipt_id,document_no,event_type,delta,business_date,baseline_key)
       VALUES (?,?,?,?,?,?,?,?,?)`,
      [receipt.type, receipt.party_id, receipt.party_name, receipt.id, `${receipt.receipt_no}-RF`,
       isCustomer ? 'CUSTOMER_ADVANCE_REFUND' : 'SUPPLIER_ADVANCE_REFUND',
       moneyText(amtUnits), bizDate, `advance_refund:${fund.id}`],
    )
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
