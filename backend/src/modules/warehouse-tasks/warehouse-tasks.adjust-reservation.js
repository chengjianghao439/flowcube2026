'use strict'

const AppError = require('../../utils/AppError')
const { readPendingRemovedReturns } = require('../sale/sale.pending-return-ledger')
const { lockStockDimension } = require('../../engine/containerEngine')
const { partialReleaseByProduct } = require('../../engine/reservationEngine')
const { WT_STATUS } = require('../../constants/warehouseTaskStatus')
const { roundQty } = require('../../utils/unitConversion')

function invalidAdjustmentReservation() {
  return new AppError('当前预占与原改单、任务数量不一致，请核对后再确认', 409, 'ADJUSTMENT_RETURN_RESERVATION_MISMATCH')
}

// 同一普通销售行可以分批派发。销售头已串行化派发、改单和出库，库存维度已锁。
// 两个确认入口均为 READ COMMITTED，此处不在库存锁后反向获取兄弟任务锁。
async function hasSharedReservation(conn, { sale, item, warehouseId, target, active }) {
  if (sale.commercial_model === 'kit-v1') return false
  const [lines] = await conn.query(
    `SELECT quantity, dispatched_qty, shipped_qty, reserved_qty FROM sale_order_items
       WHERE order_id=? AND product_id=? AND COALESCE(warehouse_id,?)=?`,
    [sale.id, item.product_id, sale.warehouse_id, warehouseId],
  )
  if (lines.length > 1 || (!lines.length && target > 0)) throw invalidAdjustmentReservation()
  if (!lines.length) {
    const pending = (await readPendingRemovedReturns(conn, sale.id)).filter(row =>
      Number(row.product_id) === Number(item.product_id) && Number(row.warehouse_id) === warehouseId)
    if (!pending.some(row => Number(row.item_id) === Number(item.id)) || pending.some(row => Number(row.valid) !== 1)) {
      throw invalidAdjustmentReservation()
    }
    const total = pending.reduce((sum, row) => roundQty(sum + Number(row.pending_return_qty)), 0)
    if (total === active) return true
    if (pending.length !== 1) throw invalidAdjustmentReservation()
    // 单任务历史队列还可能保留未拣层的预占，仍交由下方完整的旧单校验。
    return false
  }
  const line = lines[0]
  const quantity = Number(line.quantity)
  const shipped = Number(line.shipped_qty)
  const dispatched = Number(line.dispatched_qty)
  if (dispatched < roundQty(shipped + target) || dispatched > quantity) throw invalidAdjustmentReservation()
  if (quantity === roundQty(shipped + target)) return false
  if (Number(sale.status) !== 3 || roundQty(shipped + active) !== Number(line.reserved_qty)) throw invalidAdjustmentReservation()

  // 已发取实际拣出量。活动任务各保留新目标与尚未完成的归还量，不能只按当前任务的差额解锁。
  const [parts] = await conn.query(
    `SELECT w.id, w.status, w.adjustment_requested_at, i.required_qty, i.picked_qty,
            a.id AS item_id, a.new_required_qty, a.pending_return_qty
       FROM warehouse_tasks w
       JOIN warehouse_task_items i ON i.task_id=w.id AND i.product_id=?
       LEFT JOIN sale_order_adjustments h ON h.warehouse_task_id=w.id AND h.sale_order_id=w.sale_order_id AND h.status=1
       LEFT JOIN sale_order_adjustment_items a ON a.adjustment_id=h.id AND a.product_id=i.product_id AND a.status=1
      WHERE w.sale_order_id=? AND w.warehouse_id=? AND w.task_type='sale_out'
        AND w.deleted_at IS NULL AND w.status BETWEEN 1 AND 7`,
    [item.product_id, sale.id, warehouseId],
  )
  const tasks = new Set()
  let sent = 0, required = 0, pending = 0, found = false
  for (const part of parts) {
    if (tasks.has(part.id)) throw invalidAdjustmentReservation()
    tasks.add(part.id)
    const picked = Number(part.picked_qty)
    const qty = Number(part.required_qty)
    if (Number(part.status) === WT_STATUS.SHIPPED) {
      if (part.item_id != null) throw invalidAdjustmentReservation()
      sent += picked
      continue
    }
    required += qty
    if (part.item_id == null) {
      if (picked > qty) throw invalidAdjustmentReservation()
      continue
    }
    const wait = Number(part.pending_return_qty)
    if (!part.adjustment_requested_at || Number(part.new_required_qty) !== qty || wait < 0
      || picked !== roundQty(qty + wait)) throw invalidAdjustmentReservation()
    if (Number(part.item_id) === Number(item.id)) found = true
    pending += wait
  }
  // 账本扣除已派未发和待归还后，剩下的只能是未派发的预占，且不能超过尚未派发的需求。
  const undispatched = roundQty(active - required - pending)
  if (!found || roundQty(sent) !== shipped || roundQty(sent + required) !== dispatched
    || undispatched < 0 || undispatched > roundQty(quantity - dispatched)) throw invalidAdjustmentReservation()
  return true
}

async function releaseAdjustmentReservation(conn, { adj, item, sale, task, taskItem }) {
  const target = Number(item.new_required_qty)
  const expected = roundQty(target + Number(item.pending_return_qty))
  if (Number(sale.id) !== Number(adj.sale_order_id) || !task || Number(task.sale_order_id) !== Number(sale.id) || !taskItem
    || Number(taskItem.required_qty) !== target || Number(taskItem.picked_qty) !== expected) throw invalidAdjustmentReservation()

  const warehouseId = Number(task.warehouse_id)
  await lockStockDimension(conn, item.product_id, warehouseId)
  const [ledger] = await conn.query(
    `SELECT qty,status FROM stock_reservations WHERE ref_type='sale_order' AND ref_id=?
     AND product_id=? AND warehouse_id=? AND status IN (1,2) ORDER BY id FOR UPDATE`,
    [sale.id, item.product_id, warehouseId],
  )
  const active = roundQty(ledger.reduce((sum, row) => sum + (Number(row.status) === 1 ? Number(row.qty) : 0), 0))
  const shared = await hasSharedReservation(conn, { sale, item, warehouseId, target, active })
  if (!shared && active !== expected) {
    // 旧版本跨层减量只登记实拣归还，整笔改前预占仍在账本内。仅在旧层差额和来源均可证时补释。
    const old = Number(item.old_required_qty)
    if (active !== old || old <= expected || Number(sale.status) !== 3 || Number(sale.task_id) !== Number(adj.warehouse_task_id)
      || ledger.some(row => Number(row.status) === 2)) throw invalidAdjustmentReservation()
    const [tasks] = await conn.query(
      `SELECT id, status, cancel_requested_at, adjustment_requested_at FROM warehouse_tasks
       WHERE sale_order_id=? AND (deleted_at IS NULL OR status=7)`, [sale.id],
    )
    if (tasks.length !== 1 || Number(tasks[0].id) !== Number(adj.warehouse_task_id)
      || !tasks[0].adjustment_requested_at || tasks[0].cancel_requested_at
      || Number(tasks[0].status) < 2 || Number(tasks[0].status) > 6) throw invalidAdjustmentReservation()

    const [lines] = await conn.query(
      'SELECT product_id,warehouse_id,quantity,dispatched_qty,reserved_qty,shipped_qty FROM sale_order_items WHERE order_id=?', [sale.id],
    )
    if (lines.some(line => Number(line.warehouse_id) !== warehouseId || Number(line.shipped_qty) !== 0
      || Number(line.quantity) !== Number(line.dispatched_qty))) throw invalidAdjustmentReservation()
    const own = lines.filter(line => Number(line.product_id) === Number(item.product_id))
    // 普通单删行时目标为零，套单保留零目标的历史物料行。
    if ((target > 0 && !own.length) || own.length > 1
      || own.some(line => Number(line.quantity) !== target || Number(line.reserved_qty) !== active)) throw invalidAdjustmentReservation()
  }
  if (shared || active !== expected) {
    const [[balance]] = await conn.query(
      `SELECT s.reserved,
              (SELECT COALESCE(SUM(r.qty),0) FROM stock_reservations r WHERE r.product_id=s.product_id
               AND r.warehouse_id=s.warehouse_id AND r.status=1) AS ledger,
              (SELECT COALESCE(SUM(b.qty),0) FROM sale_order_expected_bindings b WHERE b.sale_order_id=?
               AND b.product_id=s.product_id AND b.warehouse_id=s.warehouse_id AND b.released_at IS NULL) AS bound
         FROM inventory_stock s WHERE s.product_id=? AND s.warehouse_id=?`, [sale.id, item.product_id, warehouseId],
    )
    if (!balance || Number(balance.reserved) !== Number(balance.ledger) || Number(balance.bound) > active) throw invalidAdjustmentReservation()
  }
  await partialReleaseByProduct(conn, {
    refType: 'sale_order', refId: sale.id, productId: item.product_id, warehouseId,
    qty: shared ? Number(item.pending_return_qty) : roundQty(active - target),
  })
}

module.exports = { releaseAdjustmentReservation }
