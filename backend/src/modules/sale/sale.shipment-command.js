'use strict'

const AppError = require('../../utils/AppError')
const { cashNumber, storedCashCents } = require('../../utils/cashMoney')
const { lockStatusRow, compareAndSetStatus } = require('../../utils/statusTransition')
const { assertStatusAction } = require('../../constants/documentStatusRules')
const { buildDueDateSql, normalizeSettlementType } = require('../../constants/settlementType')
const { activeAdjustmentCents, netAfterAdjustments, adjustmentReview } = require('../payments/record-adjustments')
const { appendSaleEvent } = require('./sale.events')
const commercialMoney = require('./sale.commercial-money')
const ordinaryReturnMoney = require('./sale.ordinary-return-money')

// Invoked on the caller's transaction under the original sale/task/source locks.
// 应收全量重算采用冻结的实发成交净额，扣除已执行退货和原账款生效调整。
// 复用采购应付的幂等模式（见 inbound-tasks.settle.recomputePurchasePayable）——分批出库、
// 退货冲减任意顺序都不会重复计账。应收视为已确认（确认闸门只针对采购自动结算的应付）。
async function recomputeSaleReceivable(conn, saleOrderId, ordinaryReturnContext = null, taskId = null) {
  // 先按 statement → record 锁序锁住包含该应收的对账单（若有），以便在应收金额重算后同事务刷新对账单汇总投影
  const [linkedStmts] = await conn.query(
    `SELECT DISTINCT rsi.statement_id
       FROM reconciliation_statement_items rsi
       JOIN payment_records pr ON pr.id = rsi.record_id
      WHERE pr.type = 2 AND pr.order_id = ?
      ORDER BY rsi.statement_id`,
    [saleOrderId],
  )
  const statementSvc = require('../payments/reconciliation-statements.service')
  for (const s of linkedStmts) {
    const [[header]] = await conn.query('SELECT id FROM reconciliation_statements WHERE id = ? AND deleted_at IS NULL FOR UPDATE', [s.statement_id])
    if (!header) throw statementSvc.membershipChanged()
  }
  const [[row]] = await conn.query(
    `SELECT so.order_no, so.customer_name, so.created_at, so.commercial_model, so.customer_id,
            COALESCE(c.settlement_type, 2) AS settlement_type,
            COALESCE(c.payment_terms_days, 30) AS terms
     FROM sale_orders so LEFT JOIN sale_customers c ON c.id = so.customer_id WHERE so.id = ?`,
    [saleOrderId],
  )
  if (!row) throw new AppError('销售单不存在，无法核对应收', 409, 'SALE_RECEIVABLE_SOURCE_MISSING')
  const isKit = row.commercial_model === 'kit-v1'
  if (!isKit && !ordinaryReturnContext) {
    throw new AppError('普通销售缺少库存动作前的分位成交依据，请核对原单', 409, 'SALE_RETURN_NET_BASIS_REQUIRED')
  }
  const shipped = isKit ? null : await ordinaryReturnMoney.currentShippedGross(conn, ordinaryReturnContext)
  // 首次发货尚无应收。后续分批的应收被锁定后，检查等锁期间财务是否已建单或移单。
  const [[currentAR]] = await conn.query(
    'SELECT id,party_id,total_amount,paid_amount,balance FROM payment_records WHERE type=2 AND order_id=? FOR UPDATE',
    [saleOrderId],
  )
  if (currentAR) await statementSvc.assertRecordMembership(conn, currentAR.id, linkedStmts)
  else if (linkedStmts.length) throw statementSvc.membershipChanged()
  const adjusted = currentAR ? await activeAdjustmentCents(conn, currentAR, 2, row.customer_id) : 0n

  // 两类销售各用已冻结的成交依据和实际退货凭据，对应已发的折扣已包含在净额中。
  let sourceCents
  if (isKit) {
    const money = await commercialMoney.orderMoney(conn, saleOrderId, adjusted > 0n ? taskId : null)
    if (currentAR) {
      const total = storedCashCents(currentAR.total_amount, '原套单应收总额')
      const paid = storedCashCents(currentAR.paid_amount, '原套单应收已收金额')
      const balance = storedCashCents(currentAR.balance, '原套单应收余额')
      if (adjusted > 0n && (total + adjusted !== storedCashCents(money.previousReceivable)
          || balance !== (total > paid ? total - paid : 0n))) throw adjustmentReview()
    }
    sourceCents = storedCashCents(money.netEarned) - storedCashCents(money.returnedFinancial)
  } else {
    ordinaryReturnMoney.assertReceivableRow(ordinaryReturnContext, currentAR, adjusted)
    const money = await ordinaryReturnMoney.orderMoney(conn, saleOrderId, ordinaryReturnContext)
    sourceCents = storedCashCents(ordinaryReturnMoney.receivableTotal(money.basis, shipped, money.returnedFinancial))
  }
  const total = cashNumber(netAfterAdjustments(sourceCents, adjusted))
  if (total <= 0 && !currentAR) return
  // 到期日按客户主数据的结算方式 + 账期天数计算：现结从销售单创建日起算，
  // 月结从本次出库结算时刻起算（见 constants/settlementType.js 的对照表）。
  //
  // settlement_type 与 due_date 一样只在首次 INSERT 时写入，**不在分批发货重算时更新**：
  // 账款是历史事实，当初按什么条件结算就是什么条件；之后把客户从现结改成月结，
  // 不该把这批老账追溯改写成月结（迁移 136）。后续批次只重算金额。
  const settlementSnapshot = normalizeSettlementType(row.settlement_type)
  const due = buildDueDateSql(settlementSnapshot, row.terms, row.created_at)
  await conn.query(
    `INSERT INTO payment_records (type, order_id, order_no, party_name, total_amount, paid_amount, balance, status, confirm_status, settlement_type, due_date)
     VALUES (2, ?, ?, ?, ?, 0, ?, 1, 1, ?, ${due.expr})
     ON DUPLICATE KEY UPDATE
       total_amount = VALUES(total_amount),
       balance = GREATEST(0, VALUES(total_amount) - paid_amount),
       status = CASE WHEN paid_amount >= VALUES(total_amount) THEN 3
                     WHEN paid_amount > 0 THEN 2 ELSE 1 END`,
    [saleOrderId, row.order_no, row.customer_name, total, total, settlementSnapshot, ...due.params],
  )
  for (const s of linkedStmts) {
    await statementSvc.refreshSettlement(conn, s.statement_id, { cashOnly: true })
  }
}

// 某个仓库任务出库完成时的回调：累加该任务实发量到对应明细行 shipped_qty、重算应收、
// 判断整单是否全部发完（所有行 shipped_qty>=quantity）。全发完 → 3→4；否则订单留在 3（履约中）。
// 单仓订单只有一个任务，一次就全发完，行为与旧版一致。
async function recordShippedWarehouseTask(conn, id, { taskId = null, taskNo = null,ordinaryReturnContext=null } = {}) {
  const orderRow = await lockStatusRow(conn, {
    table: 'sale_orders',
    id,
    columns: 'id, order_no, status, task_id, task_no, warehouse_id',
    entityName: '销售单',
  })

  // 1. 累加本任务实发量：按 warehouse_task_items.picked_qty 回写到对应明细行
  //    （一个商品只在一个仓库，用 product_id + 任务仓库 精确定位明细行）
  if (taskId) {
    const [[task]] = await conn.query('SELECT warehouse_id FROM warehouse_tasks WHERE id = ?', [taskId])
    const taskWhId = task ? Number(task.warehouse_id) : Number(orderRow.warehouse_id)
    const [taskItems] = await conn.query(
      'SELECT product_id, picked_qty FROM warehouse_task_items WHERE task_id = ?',
      [taskId],
    )
    for (const ti of taskItems) {
      await conn.query(
        `UPDATE sale_order_items
         SET shipped_qty = LEAST(quantity, shipped_qty + ?)
         WHERE order_id = ? AND product_id = ? AND warehouse_id = ?`,
        [Number(ti.picked_qty), id, ti.product_id, taskWhId],
      )
    }
  }

  // 2. 应收全量重算（按实发汇总）
  await recomputeSaleReceivable(conn, id, ordinaryReturnContext, taskId)

  // 3. 判断整单是否全部发完
  const [[{ pending }]] = await conn.query(
    'SELECT COUNT(*) AS pending FROM sale_order_items WHERE order_id = ? AND shipped_qty < quantity',
    [id],
  )
  const allShipped = Number(pending) === 0

  if (allShipped) {
    const rule = assertStatusAction('sale', 'completeShip', orderRow.status)
    await compareAndSetStatus(conn, {
      table: 'sale_orders',
      id,
      fromStatus: rule.from,
      toStatus: rule.to,
      entityName: '销售单',
    })
    await appendSaleEvent(
      conn, id, 'warehouse_shipped', '已完成出库',
      `销售单 ${orderRow.order_no} 已全部出库`,
      null,
      { taskId: taskId != null ? Number(taskId) : null, taskNo: taskNo || null },
    )
    return { orderRow, status: rule.to }
  }

  // 部分出库：订单保持"履约中(3)"，等其余仓库任务陆续出库
  await appendSaleEvent(
    conn, id, 'warehouse_partial_shipped', '部分出库',
    `销售单 ${orderRow.order_no} 部分商品已出库，仍有未发部分`,
    null,
    { taskId: taskId != null ? Number(taskId) : null, taskNo: taskNo || null },
  )
  return { orderRow, status: Number(orderRow.status) }
}

async function snapshotShippedCosts(conn, saleOrderId, warehouseId, items, { taskId = null } = {}) {
  // 1. 每次出库固化当次仓库任务明细的不含税单位成本快照（warehouse_task_items.unit_cost_snapshot），
  //    使用 COALESCE(NULLIF(p.avg_cost, 0), NULLIF(p.cost_price, 0)) 防止 avg_cost=0 击穿兜底。
  if (taskId != null) {
    await conn.query(
      `UPDATE warehouse_task_items wti
       JOIN product_items p ON p.id = wti.product_id
       SET wti.unit_cost_snapshot = COALESCE(NULLIF(p.avg_cost, 0), NULLIF(p.cost_price, 0))
       WHERE wti.task_id = ? AND wti.unit_cost_snapshot IS NULL`,
      [taskId],
    )
  }
  // 2. 分批出库跨成本价时，按该销售单该商品已出库任务（status=7）的实发加权均价重算 sale_order_items.cost_snapshot；
  //    兼容迁移 318 前已出库任务（wti.unit_cost_snapshot IS NULL）时回退已有 soi.cost_snapshot，避免第二批覆盖第一批成本。
  const productIds = [...new Set(items.map(i => Number(i.productId)).filter(Boolean))]
  for (const productId of productIds) {
    let weightedCost = null
    if (taskId != null) {
      const [[existingSoi]] = await conn.query(
        `SELECT MAX(soi.cost_snapshot) AS cost_snapshot
           FROM sale_order_items soi
           JOIN sale_orders so ON so.id = soi.order_id
          WHERE soi.order_id = ? AND soi.product_id = ? AND COALESCE(soi.warehouse_id, so.warehouse_id) = ?`,
        [saleOrderId, productId, warehouseId],
      )
      const legacyCost = existingSoi?.cost_snapshot != null ? Number(existingSoi.cost_snapshot) : null
      const [[agg]] = await conn.query(
        `SELECT COALESCE(SUM(CASE WHEN COALESCE(wti.unit_cost_snapshot, ?) IS NOT NULL THEN wti.picked_qty ELSE 0 END), 0) AS qty,
                COALESCE(SUM(CASE WHEN COALESCE(wti.unit_cost_snapshot, ?) IS NOT NULL THEN wti.picked_qty * COALESCE(wti.unit_cost_snapshot, ?) ELSE 0 END), 0) AS val
           FROM warehouse_task_items wti
           JOIN warehouse_tasks wt ON wt.id = wti.task_id
          WHERE wt.sale_order_id = ? AND wt.warehouse_id = ? AND wt.task_type = 'sale_out' AND wt.status = 7 AND wt.deleted_at IS NULL
            AND wti.product_id = ? AND wti.picked_qty > 0`,
        [legacyCost, legacyCost, legacyCost, saleOrderId, warehouseId, productId],
      )
      if (agg && Number(agg.qty) > 0) {
        weightedCost = Math.round((Number(agg.val) / Number(agg.qty)) * 10000) / 10000
      }
    }
    if (weightedCost != null) {
      await conn.query(
        `UPDATE sale_order_items soi
         JOIN sale_orders so ON so.id = soi.order_id
         SET soi.cost_snapshot = ?
         WHERE soi.order_id = ? AND soi.product_id = ? AND COALESCE(soi.warehouse_id, so.warehouse_id) = ?`,
        [weightedCost, saleOrderId, productId, warehouseId],
      )
    } else {
      await conn.query(
        `UPDATE sale_order_items soi
         JOIN sale_orders so ON so.id = soi.order_id
         JOIN product_items p ON p.id = soi.product_id
         SET soi.cost_snapshot = COALESCE(NULLIF(p.avg_cost, 0), NULLIF(p.cost_price, 0))
         WHERE soi.order_id = ? AND soi.product_id = ? AND COALESCE(soi.warehouse_id, so.warehouse_id) = ? AND soi.cost_snapshot IS NULL`,
        [saleOrderId, productId, warehouseId],
      )
    }
  }
}

module.exports = { recordShippedWarehouseTask, recomputeSaleReceivable, snapshotShippedCosts }
