'use strict'

const AppError = require('../../utils/AppError')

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
async function assertReservationLedger(conn, order, items) {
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

module.exports = { assertReservationLedger, assertReservationLineWrite }
