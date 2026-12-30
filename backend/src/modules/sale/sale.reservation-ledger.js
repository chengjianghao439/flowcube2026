'use strict'

const AppError = require('../../utils/AppError')
const { readPendingRemovedReturns } = require('./sale.pending-return-ledger')

function mismatch() {
  return new AppError('销售单累计已占与实发、有效预占不一致，请核对原销售单及各仓预占记录', 409, 'SALE_RESERVATION_LEDGER_MISMATCH')
}

function units(value) {
  const number = Number(value)
  const amount = Math.round(number * 100)
  if (!Number.isSafeInteger(amount) || amount < 0 || amount / 100 !== number) throw mismatch()
  return amount
}

// 预览在同一个只读快照内。写入口在锁定销售单、复核仓库范围及回放回执后调用，
// 同单变更以单头锁串行化。此处不能在商品与库存维度锁前反向锁预占明细。
async function assertReservationLedger(conn, order, items, { checkRemovedReturns = false } = {}) {
  if (order.commercial_model === 'kit-v1') return
  const outstanding = new Map()
  for (const item of items) {
    const key = `${item.product_id}:${item.warehouse_id ?? order.warehouse_id}`
    const reserved = units(item.reserved_qty)
    const shipped = units(item.shipped_qty)
    if (shipped > reserved) throw mismatch()
    const active = (outstanding.get(key) || 0) + (reserved - shipped)
    if (!Number.isSafeInteger(active)) throw mismatch()
    outstanding.set(key, active)
  }
  if (checkRemovedReturns) {
    const returns = await readPendingRemovedReturns(conn, order.id)
    for (const row of returns) {
      if (Number(row.valid) !== 1) throw mismatch()
      const key = `${row.product_id}:${row.warehouse_id}`
      const total = (outstanding.get(key) || 0) + units(row.pending_return_qty)
      if (!Number.isSafeInteger(total)) throw mismatch()
      outstanding.set(key, total)
    }
  }
  const [ledger] = await conn.query(
    `SELECT product_id, warehouse_id, SUM(qty) AS active_qty, MIN(qty) AS minimum_qty
       FROM stock_reservations
      WHERE ref_type='sale_order' AND ref_id=? AND status=1
      GROUP BY product_id, warehouse_id`,
    [order.id],
  )
  for (const row of ledger) {
    const key = `${row.product_id}:${row.warehouse_id}`
    if (!units(row.minimum_qty) || outstanding.get(key) !== units(row.active_qty)) throw mismatch()
    outstanding.delete(key)
  }
  for (const remaining of outstanding.values()) if (remaining) throw mismatch()
}

function assertReservationLineWrite(result, expected = 1) {
  if (result.affectedRows !== expected) throw mismatch()
}

// 仅用于覆盖草稿、取消草稿或软删除已取消单。调用者已持有销售单头锁、核过行仓和回执。
// 不顺带清理历史差异。只判断是否仍有关联，不返回订单以外的仓库和任务信息。
async function assertNoOpenSaleWork(conn, orderId, { draft = false } = {}) {
  const [[row]] = await conn.query(
    `SELECT (
       EXISTS (SELECT 1 FROM stock_reservations
                WHERE ref_type='sale_order' AND ref_id=? AND status=1)
       OR EXISTS (SELECT 1 FROM sale_order_expected_bindings
                   WHERE sale_order_id=? AND released_at IS NULL)
       OR EXISTS (SELECT 1 FROM warehouse_tasks
                   WHERE sale_order_id=? AND deleted_at IS NULL AND status NOT IN (7,8))
       OR (?=1 AND EXISTS (SELECT 1 FROM sale_order_items WHERE order_id=?
                             AND (reserved_qty<>0 OR dispatched_qty<>0 OR shipped_qty<>0)))
     ) AS has_open_work`,
    [orderId, orderId, orderId, Number(draft), orderId],
  )
  if (Number(row?.has_open_work) !== 0) {
    throw new AppError('销售单仍有仓库作业或占用记录，请核对预占、采购绑定和仓库任务', 409, 'SALE_RESERVATION_STATE_CONFLICT')
  }
}

module.exports = { assertReservationLedger, assertReservationLineWrite, assertNoOpenSaleWork }
