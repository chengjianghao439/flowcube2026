'use strict'

const { lockStockDimensions } = require('../../engine/containerEngine')
const { reservationMismatch } = require('../../engine/reservationCoverage')
const { updateReservationBatches } = require('../../utils/reservationConsumption')
const { recordLockAcquisition } = require('../../utils/lockOrder')

const keyOf = row => `${Number(row.product_id)}:${Number(row.warehouse_id)}`
const units = value => Math.round(Number(value) * 100)

// 已持有销售单头锁。先将增减和保留的采购绑定合并，一次性按商品仓顺序锁定。
// 没有预占变化的商品也可能因销售行重建而需要重挂在途绑定。
async function lockAdjustmentStock(conn, orderId, changes, { rebuild = true } = {}) {
  const [bound] = rebuild ? await conn.query(
    'SELECT DISTINCT product_id, warehouse_id FROM sale_order_expected_bindings WHERE sale_order_id=? AND released_at IS NULL',
    [orderId],
  ) : [[]]
  const dimensions = new Map(changes.map(row => [keyOf(row), row]))
  for (const row of bound) dimensions.set(keyOf(row), row)
  if (dimensions.size) {
    recordLockAcquisition(conn, 'inventory', 'stock_dimension')
    await lockStockDimensions(conn, [...dimensions.values()])
  }
  return { conn, orderId, bound: new Set(bound.map(keyOf)) }
}

async function syncExpectedBindingsAfterRebuild(conn, orderId, locked) {
  const plan = locked || await lockAdjustmentStock(conn, orderId, [])
  if (plan.conn !== conn || plan.orderId !== orderId) throw reservationMismatch(null, null, 'adjust-lock')
  if (!plan.bound.size) return
  // 预读只用于加锁。数量、行号和释放状态均以本次当前读为准。
  const [bindings] = await conn.query(
    `SELECT id, sale_order_item_id, product_id, warehouse_id, qty FROM sale_order_expected_bindings
      WHERE sale_order_id=? AND released_at IS NULL ORDER BY id FOR UPDATE`, [orderId],
  )
  if (!bindings.length) return
  const [items] = await conn.query(
    `SELECT i.id, i.product_id, COALESCE(i.warehouse_id,s.warehouse_id) warehouse_id
       FROM sale_order_items i JOIN sale_orders s ON s.id=i.order_id WHERE i.order_id=?`, [orderId],
  )
  const [reservations] = await conn.query(
    `SELECT product_id, warehouse_id, SUM(qty) AS qty, MIN(qty) AS smallest
       FROM stock_reservations WHERE ref_type='sale_order' AND ref_id=? AND status=1
      GROUP BY product_id, warehouse_id`, [orderId],
  )
  const targets = new Map()
  for (const row of items) {
    const key = keyOf(row)
    if (!plan.bound.has(key)) continue
    if (targets.has(key)) throw reservationMismatch(row.product_id, row.warehouse_id, 'adjust-target')
    targets.set(key, row.id)
  }
  const remaining = new Map()
  for (const row of reservations) {
    if (units(row.smallest) <= 0 || !Number.isSafeInteger(units(row.qty))) {
      throw reservationMismatch(row.product_id, row.warehouse_id, 'adjust-quantity')
    }
    remaining.set(keyOf(row), units(row.qty))
  }

  const changes = [], releaseIds = []
  for (const row of bindings) {
    const key = keyOf(row)
    const target = targets.get(key)
    const available = remaining.get(key) || 0
    const qty = units(row.qty)
    if (!plan.bound.has(key) || !Number.isSafeInteger(qty) || qty <= 0 || (target != null && qty > available)) {
      throw reservationMismatch(row.product_id, row.warehouse_id, 'adjust-binding')
    }
    // 已移除的商品行仍可能有实物待归还，沿用原规则按绑定顺序最多保留剩余预占。
    const keep = Math.min(qty, available)
    remaining.set(key, available - keep)
    if (!keep) releaseIds.push(row.id)
    else if (keep !== qty || (target != null && String(row.sale_order_item_id) !== String(target))) {
      changes.push({ id: row.id, itemId: target ?? row.sale_order_item_id, qty: keep / 100 })
    }
  }
  await updateReservationBatches(changes, batch => conn.query(
    `UPDATE sale_order_expected_bindings b
       JOIN JSON_TABLE(?, '$[*]' COLUMNS (
         binding_id BIGINT UNSIGNED PATH '$.id' ERROR ON EMPTY ERROR ON ERROR,
         item_id BIGINT UNSIGNED PATH '$.itemId' ERROR ON EMPTY ERROR ON ERROR,
         qty DECIMAL(16,2) PATH '$.qty' ERROR ON EMPTY ERROR ON ERROR
       )) AS updates ON updates.binding_id=b.id
        SET b.sale_order_item_id=updates.item_id,b.qty=updates.qty
      WHERE b.sale_order_id=? AND b.released_at IS NULL AND b.id IN (?)`,
    [JSON.stringify(batch), orderId, batch.map(row => row.id)],
  ))
  await updateReservationBatches(releaseIds, ids => conn.query(
    'UPDATE sale_order_expected_bindings SET released_at=NOW() WHERE sale_order_id=? AND released_at IS NULL AND id IN (?)',
    [orderId, ids],
  ))
}

module.exports = { lockAdjustmentStock, syncExpectedBindingsAfterRebuild }
