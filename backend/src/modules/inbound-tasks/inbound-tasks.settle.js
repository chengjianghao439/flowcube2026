const { assertStatusAction } = require('../../constants/documentStatusRules')
const { buildDueDateSql, normalizeSettlementType, SETTLEMENT_TYPE } = require('../../constants/settlementType')
const { compareAndSetStatus } = require('../../utils/statusTransition')
const { assertPurchaseSettlementSources } = require('./inbound-purchase-source')
const AppError = require('../../utils/AppError')
const cash = require('../../utils/cashMoney')
const purchaseCash = require('../purchase/purchase.cash-money')
const { hasValidNetBalance } = require('../payments/payment-balances')

// 申请与执行预检给出已付清单。最终以重算时锁定的同一条应付为准。
function assertReceiptVoidUnpaid(paidRows) {
  if (!paidRows.length) return
  const rows = paidRows.map(row => ({
    orderNo: row.order_no,
    cents: cash.storedCashCents(row.paid_amount, '应付已付款'),
  })).filter(row => row.cents > 0n)
  if (!rows.length) return
  const detail = rows.map(row => `${row.orderNo} 已付 ¥${cash.cashText(row.cents)}`).join('、')
  throw new AppError(
    `该收货单对应的应付已登记付款（${detail}），不能撤回收货。`
    + '撤回会冲减应付，已付金额将失去对应的应付。如需退货，请使用采购退货单，并与供应商核对多付金额。',
    409,
    'INBOUND_TASK_PAYABLE_PAID',
    {
      paidTotal: cash.cashNumber(rows.reduce((sum, row) => sum + row.cents, 0n)),
      orders: rows.map(row => ({ orderNo: row.orderNo, paidAmount: cash.cashNumber(row.cents) })),
    },
  )
}

async function recomputeCashPayable(conn, po, { sourceReadMode, forReceiptVoid }) {
  const locking=sourceReadMode==='current'?'':' FOR UPDATE'
  // 原采购已经确认，关闭剩余只改状态。一次读取全部原行核对冻结依据，不逆序加锁。
  const [original] = await conn.query(
    `SELECT id,order_id,product_id,unit,quantity,unit_price,amount
       FROM purchase_order_items WHERE order_id=? ORDER BY id`, [po.id],
  )
  purchaseCash.assertOrderBasis(po, original)
  const [received]=await conn.query(`SELECT iti.purchase_item_id AS id, iti.putaway_qty AS quantity
    FROM inbound_tasks it JOIN inbound_task_items iti ON iti.task_id=it.id
    JOIN purchase_order_items poi ON poi.id=iti.purchase_item_id
    WHERE iti.purchase_order_id=? AND it.deleted_at IS NULL AND it.status<>5 AND it.audit_status=1
    ORDER BY iti.purchase_item_id,iti.id${locking}`,[po.id])
  const vector=new Map()
  const {decimalUnits}=require('../accounting/voucher-sale-money')
  for(const r of received)vector.set(Number(r.id),(vector.get(Number(r.id))||0n)+decimalUnits(r.quantity,2))
  const audited=[...vector].map(([id,q])=>({id,quantity:`${q/100n}.${String(q%100n).padStart(2,'0')}`}))
  const [returns]=await conn.query(`SELECT * FROM purchase_returns WHERE purchase_order_id=? AND deleted_at IS NULL AND status=3 ORDER BY id${locking}`,[po.id])
  const [items]=returns.length?await conn.query(`SELECT * FROM purchase_return_items WHERE return_id IN (?) ORDER BY return_id,id${sourceReadMode==='current'?'':' FOR SHARE'}`,[returns.map(r=>r.id)]):[[]]
  const facts=returns.map(r=>purchaseCash.validateReturn(po.cash_basis,r,items.filter(i=>Number(i.return_id)===Number(r.id))))
  const projection=purchaseCash.payableProjection(po.cash_basis,audited,facts)
  const total=cash.storedCashCents(projection.payable)
  await writePurchasePayable(conn, po, cash.cashNumber(total), { projection, forReceiptVoid })
}

// 新旧采购共用应付的定位和锁序，金额和投影仍分别按原口径计算。
// 普通读只用于定位对账单。RR 下的旧快照可能看不到另一笔事务刚提交的应付。
async function writePurchasePayable(conn, po, amount, { projection = null, forReceiptVoid }) {
  const legacy = projection === null
  const changed = legacy ? '旧应付对账关系已变化，请重试核对' : '应付对账关系已变化，请重试核对'
  const projectionParams = legacy ? [] : [JSON.stringify(projection)]
  const [[located]] = await conn.query('SELECT id FROM payment_records WHERE type=1 AND order_id=?', [po.id])
  if (!located && amount > 0) {
    // 不在空区间先取 FOR UPDATE。由 091 的 UNIQUE(type, order_id) 判定首次写入，
    // 旧快照漏掉应付时只允许回滚，不得覆盖尚未锁定对账单、核对原金额的记录。
    const settlement = normalizeSettlementType(po.settlement_type)
    const due = buildDueDateSql(settlement, po.payment_terms_days, po.created_at)
    try {
      await conn.query(
        `INSERT INTO payment_records
           (type, order_id, order_no, party_name, total_amount, paid_amount, balance,
            status, confirm_status, settlement_type, due_date${legacy ? '' : ', cash_projection'})
         VALUES (1, ?, ?, ?, ?, 0, ?, 1, 0, ?, ${due.expr}${legacy ? '' : ', ?'})`,
        [po.id, po.order_no, po.supplier_name, amount, amount, settlement, ...due.params, ...projectionParams],
      )
    } catch (error) {
      if (error.code === 'ER_DUP_ENTRY' || error.errno === 1062) purchaseCash.review(changed)
      throw error
    }
    return
  }

  const [members] = located ? await conn.query(
    'SELECT DISTINCT statement_id FROM reconciliation_statement_items WHERE record_id=? ORDER BY statement_id', [located.id],
  ) : [[]]
  for (const { statement_id: id } of members) {
    const [[statement]] = await conn.query('SELECT id FROM reconciliation_statements WHERE id=? FOR UPDATE', [id])
    if (!statement || String(statement.id) !== String(id)) purchaseCash.review(changed)
  }

  // 零额没有 INSERT 兜底，必须当前读。没有应付时不造空账，已有应付必须如实归零。
  const [[existing]] = await conn.query('SELECT * FROM payment_records WHERE type=1 AND order_id=? FOR UPDATE', [po.id])
  if (!existing) {
    if (located) purchaseCash.review(changed)
    return
  }
  const total = cash.storedCashCents(existing.total_amount, legacy ? '旧应付总额' : '原应付金额')
  const paid = cash.storedCashCents(existing.paid_amount, legacy ? '旧应付已付' : '原应付已付款')
  // 预检后仍可有独立付款入账。沿用对账单→应付的锁序，不在容器操作前提前锁应付。
  if (forReceiptVoid && paid > 0n) assertReceiptVoidUnpaid([existing])
  const balance = cash.storedCashCents(existing.balance, legacy ? '旧应付余额' : '原应付余额')
  const [current] = await conn.query(
    'SELECT statement_id FROM reconciliation_statement_items WHERE record_id=? ORDER BY statement_id,id FOR SHARE', [existing.id],
  )
  const ids = [...new Set(current.map(r => String(r.statement_id)))]
  if (!located || String(located.id) !== String(existing.id) || ids.length !== members.length ||
      ids.some((id, n) => id !== String(members[n].statement_id))) purchaseCash.review(changed)

  // 分摊凭据只记录收货和退货。先用旧净应付加回生效调整，严格对照旧凭据。
  // 本批按最新累计业务金额扣一次调整，不向原凭据写入财务折让。
  const { activeAdjustmentCents, netAfterAdjustments } = require('../payments/record-adjustments')
  const adjusted = await activeAdjustmentCents(conn, existing, 1, po.supplier_id)
  // 即便没有折让，也不能用本次收货金额覆盖旧账差异。退货形成超付时，原余额应为零。
  if (!hasValidNetBalance(total, paid, balance)) purchaseCash.review('原应付金额、已付款与余额不一致')
  if (!legacy) purchaseCash.validateProjection(po.cash_basis, existing.cash_projection, cash.cashText(total + adjusted))
  const net = cash.cashNumber(netAfterAdjustments(cash.storedCashCents(amount), adjusted))

  // 先与旧总额比较确认状态。保留已付款、首次结算方式和到期日，零额不能显示为已付清。
  await conn.query(
    `UPDATE payment_records SET confirm_status = CASE WHEN total_amount <> ? THEN 0 ELSE confirm_status END,
       total_amount = ?, balance = GREATEST(0, ? - paid_amount),
       status = CASE WHEN ? > 0 AND paid_amount >= ? THEN 3 WHEN paid_amount > 0 THEN 2 ELSE 1 END
       ${legacy ? '' : ', cash_projection = ?'}
     WHERE id = ? AND type = 1 AND order_id = ?`,
    [net, net, net, net, net, ...projectionParams, existing.id, po.id],
  )
  const statementSvc = require('../payments/reconciliation-statements.service')
  for (const s of members) {
    await statementSvc.refreshSettlement(conn, s.statement_id, { currentRead: true, cashOnly: true })
  }
}

/**
 * 重算某采购单的应付，首次建账与更新已核对账款分开处理。
 *
 * 关键：**全量重算**（按该采购单下所有「已审核通过」收货订单的实际上架数量 × 采购单价求和，
 * 再扣除该采购单下所有「已执行(3)」的采购退货单金额），用 SET 覆盖而非累加——这样审核退回后
 * 重新通过、多批到货多次结算、以及退货发生在结算前后的任意顺序，都幂等，不会重复计账也不会
 * 把已经冲减的退货金额覆盖回去（见 P0-1：曾经出现过"退货冲减后，下一批到货结算把退货冲减吞掉"
 * 的静默财务问题）。金额=实收（上架）量，天然反映短装。依赖 payment_records 的
 * UNIQUE(type, order_id)（迁移 091）。
 */
async function recomputePurchasePayable(conn, purchaseOrderId, { sourceReadMode = 'locked', forReceiptVoid = false } = {}) {
  const poId = Number(purchaseOrderId)
  if (!Number.isFinite(poId) || poId <= 0) return
  const [[po]] = await conn.query(
    `SELECT po.id, po.order_no, po.supplier_name, po.created_at, po.cash_basis, po.supplier_id, po.warehouse_id, po.total_amount,
            po.cash_basis IS NOT NULL AS has_cash_basis,
            COALESCE(s.settlement_type, 2) AS settlement_type,
            COALESCE(s.payment_terms_days, 30) AS payment_terms_days
     FROM purchase_orders po
     LEFT JOIN supply_suppliers s ON s.id = po.supplier_id
     WHERE po.id = ?`,
    [poId],
  )
  if (!po) return
  await assertPurchaseSettlementSources(conn, poId)
  // JSON null 解码后和 SQL NULL 相同，前者仍是损坏的新单依据。
  if (po.cash_basis != null || Number(po.has_cash_basis)) return recomputeCashPayable(conn, po, { sourceReadMode, forReceiptVoid })
  // 唯一current调用为closeRemaining：同连接已持准确PO X并设置本次RC，不反向锁IT/PRI。
  // 其他调用继续以下默认锁读；source断言、金额、确认与历史快照均共用。
  // 聚合必须走当前读（FOR UPDATE），不能用快照读。否则在默认 REPEATABLE READ 下会 lost-update：
  // 同一采购单的多张收货单并发上架末箱、各自触发本函数时，事务的 read view 早在 putaway 前段
  // （非锁定 SELECT）就已固定，此处快照 SUM 看不到并发事务刚提交的另一张收货单 audit_status=1，
  // 只算到自己那一批 → 与下方按绝对值重算的更新叠加，后提交方把先提交
  // 方写入的应付金额直接覆盖少算，静默少付供应商（已用两连接确定性复现：50+30 被覆盖成 30）。
  // FOR UPDATE 让 SUM 读最新已提交并对相关行加锁串行化，与 containerEngine.syncStockFromContainers
  // 用 SUM(...) FOR UPDATE 防库存缓存 lost-update 是同一手法。极端并发下两批同时上架可能相互等待
  // 触发死锁，但那是 fail-safe（InnoDB 回滚一方、PDA 重试即读到正确值），远优于静默少算。
  const [[{ amount }]] = await conn.query(
    `SELECT COALESCE(SUM(iti.putaway_qty * poi.unit_price), 0) AS amount
       FROM inbound_tasks it
       JOIN inbound_task_items iti ON iti.task_id = it.id
       JOIN purchase_order_items poi ON poi.id = iti.purchase_item_id
      WHERE iti.purchase_order_id = ? AND it.deleted_at IS NULL
        AND it.status <> 5 AND it.audit_status = 1
      ${sourceReadMode === 'current' ? '' : 'FOR UPDATE'}`,
    [poId],
  )
  const grossCents=cash.storedCashCents(amount,'旧已审采购毛额')
  // 同理走当前读：退货执行(status→3)与到货结算并发时，快照读会漏看已提交的退货冲减，
  // 使全量重算少减退货、应付偏大。FOR UPDATE 读最新已提交的退货金额。
  const [[{ returnedAmount }]] = await conn.query(
    `SELECT COALESCE(SUM(total_amount), 0) AS returnedAmount
       FROM purchase_returns
      WHERE purchase_order_id = ? AND deleted_at IS NULL AND status = 3
      ${sourceReadMode === 'current' ? '' : 'FOR UPDATE'}`,
    [poId],
  )
  const returnedCents=cash.storedCashCents(returnedAmount,'旧已执行退货金额')
  const total=cash.cashNumber(grossCents>returnedCents?grossCents-returnedCents:0n)
  // Legacy NULL is not silently upgraded. Whole-cent original flows continue;
  // fractional persisted facts are explicitly left for review.
  await writePurchasePayable(conn, po, total, { forReceiptVoid })
}

/**
 * 采购单是否「全部明细都已由已审核通过的收货订单收齐」且无未审核收货订单。
 * 满足则可自动完成；短装（未收齐）时返回 false，需人工「关闭剩余」结案。
 */
async function isPurchaseFullyReceivedAndAudited(conn, purchaseOrderId) {
  const poId = Number(purchaseOrderId)
  if (!Number.isFinite(poId) || poId <= 0) return false
  const [[{ pending }]] = await conn.query(
    `SELECT COUNT(DISTINCT it.id) AS pending
       FROM inbound_tasks it
       JOIN inbound_task_items iti ON iti.task_id = it.id
      WHERE iti.purchase_order_id = ? AND it.deleted_at IS NULL
        AND it.status <> 5 AND it.audit_status <> 1`,
    [poId],
  )
  if (Number(pending) > 0) return false
  const [rows] = await conn.query(
    `SELECT poi.quantity,
            COALESCE(SUM(CASE WHEN it.status <> 5 AND it.audit_status = 1 THEN iti.putaway_qty ELSE 0 END), 0) AS ap
       FROM purchase_order_items poi
       LEFT JOIN inbound_task_items iti ON iti.purchase_item_id = poi.id
       LEFT JOIN inbound_tasks it ON it.id = iti.task_id
      WHERE poi.order_id = ?
      GROUP BY poi.id, poi.quantity`,
    [poId],
  )
  return rows.length > 0 && rows.every(r => Number(r.ap) >= Number(r.quantity))
}

/** 尝试把采购单推进到「已完成(3)」，已完成/状态不符则静默忽略（幂等）。 */
async function tryCompletePurchase(conn, purchaseOrderId) {
  const rule = assertStatusAction('purchase', 'complete', 2)
  try {
    await compareAndSetStatus(conn, {
      table: 'purchase_orders',
      id: Number(purchaseOrderId),
      fromStatus: rule.from,
      toStatus: rule.to,
      entityName: '采购单',
    })
  } catch (e) {
    if (e?.statusCode !== 409) throw e
  }
}

/**
 * 收货订单审核通过后的结算：重算涉及的每个采购单应付；若已收齐且无待审核订单则自动完成。
 * 一张收货订单可能混合多个采购单的明细（此时 inbound_tasks.purchase_order_id 为空），
 * 因此改从 inbound_task_items 按明细归属的采购单逐一结算，而非只看收货单头字段。
 * 在 audit 的同一事务内调用。
 */
async function syncInboundFreightPayable(conn, taskId) {
  const [[task]] = await conn.query(
    `SELECT id, task_no, supplier_name, freight_amount, freight_settlement_mode, freight_payable_id, audit_status, status
       FROM inbound_tasks WHERE id = ? AND deleted_at IS NULL FOR UPDATE`,
    [taskId],
  )
  if (!task || Number(task.audit_status) !== 1 || Number(task.status) === 5) return
  const grossCents = cash.storedCashCents(task.freight_amount ?? 0, '收货单运费')
  const mode = task.freight_settlement_mode || 'none'
  // 采购收货运费严禁进入商品成本 avg_cost / 1405；仅在明确选择挂应付（supplier_ap / carrier_pool）
  // 时自动挂入 6601 销售费用-运费对应的非单据应付账款，避免沦为无人对账的孤岛备注。
  if (!['supplier_ap', 'carrier_pool'].includes(mode)) return
  if (!task.freight_payable_id && grossCents === 0n) return
  if (grossCents < 0n) throw new AppError('原收货运费不能为负数，请核对原单', 409, 'FREIGHT_SETTLEMENT_REVIEW_REQUIRED')
  const { beijingTodayYmd } = require('../../utils/backendTime')
  const orderNo = `FRT-${task.task_no}`.slice(0, 50)
  const partyName = mode === 'carrier_pool'
    ? `承运运费(${task.supplier_name || task.task_no})`.slice(0, 100)
    : (task.supplier_name || '采购运费供应商').slice(0, 100)
  const bizDate = beijingTodayYmd()
  if (task.freight_payable_id) {
    const { refreshFreightPayable } = require('../payments/freight-payable')
    const found = await refreshFreightPayable(conn, {
      recordId: task.freight_payable_id, orderNo, settlementType: SETTLEMENT_TYPE.CASH, grossCents,
    })
    if (found || grossCents === 0n) return
  }
  const amt = cash.cashText(grossCents)
  const [ins] = await conn.query(
    `INSERT INTO payment_records
       (type, order_id, order_no, party_name, total_amount, paid_amount, balance, status, confirm_status, settlement_type, debit_account_code, business_date, remark)
     VALUES (1, NULL, ?, ?, ?, 0, ?, 1, 0, 1, '6601', ?, ?)`,
    [orderNo, partyName, amt, amt, bizDate, `采购收货单 ${task.task_no} 入库运费（不计入商品成本，入费用 6601）`],
  )
  await conn.query('UPDATE inbound_tasks SET freight_payable_id = ? WHERE id = ?', [ins.insertId, task.id])
}

async function settlePurchaseOnAudit(conn, taskId) {
  const [rows] = await conn.query(
    'SELECT DISTINCT purchase_order_id FROM inbound_task_items WHERE task_id = ?',
    [taskId],
  )
  for (const row of rows) {
    const poId = Number(row.purchase_order_id)
    if (!Number.isFinite(poId) || poId <= 0) continue
    await recomputePurchasePayable(conn, poId)
    if (await isPurchaseFullyReceivedAndAudited(conn, poId)) {
      await tryCompletePurchase(conn, poId)
    }
  }
  await syncInboundFreightPayable(conn, taskId)
}

module.exports = {
  assertReceiptVoidUnpaid,
  recomputePurchasePayable,
  settlePurchaseOnAudit,
}
