'use strict'

const AppError = require('../utils/AppError')
const logger = require('../utils/logger')
const { physicalStockForOrder } = require('../utils/physicalStock')

const units = qty => Math.round(Number(qty) * 100)

function reservationMismatch(productId, warehouseId, reason) {
  logger.error('[GUARD] 库存预占核对失败，已阻止本次变更', null, { productId, warehouseId, reason }, 'StockClampGuard')
  return new AppError('库存预占与有效明细或采购绑定不一致，请先核对本仓预占记录', 409, 'STOCK_RESERVATION_MISMATCH')
}

// 调用者先持有商品策略和库存维度锁。两次当前读只取此商品仓仍有效的来源，
// 不回头锁销售、采购单头。关联单据状态及来源链另由业务入口和只读核查验证。
async function lockedReservationCoverage(conn, { productId, warehouseId, reserved, refType, refId }) {
  const [bindings] = await conn.query(
    `SELECT sale_order_id,SUM(qty) qty,MIN(qty) smallest
       FROM sale_order_expected_bindings FORCE INDEX (idx_seb_wh_live_sale)
      WHERE product_id=? AND warehouse_id=? AND released_at IS NULL
      GROUP BY sale_order_id FOR UPDATE`,
    [productId, warehouseId],
  )
  const [ledger] = await conn.query(
    `SELECT ref_type,ref_id,SUM(qty) qty,MIN(qty) smallest
       FROM stock_reservations FORCE INDEX (idx_sr_wh_active_ref)
      WHERE product_id=? AND warehouse_id=? AND status=1
      GROUP BY ref_type,ref_id FOR UPDATE`,
    [productId, warehouseId],
  )
  return verifyCoverage({ productId, warehouseId, reserved, refType, refId }, ledger, bindings)
}

// 同一仓的整单出库已按商品升序持有全部维度锁。不能在不同商品间凑平预占，也不能共用一张销售单的绑定余额。
async function checkOutboundReservations(conn, warehouseId, reservedByProduct) {
  const productIds = [...reservedByProduct.keys()].sort((a, b) => a - b)
  if (!productIds.length) return
  const [bindings] = await conn.query(
    `SELECT product_id,sale_order_id,SUM(qty) qty,MIN(qty) smallest
       FROM sale_order_expected_bindings FORCE INDEX (idx_seb_wh_live_sale)
      WHERE product_id IN (?) AND warehouse_id=? AND released_at IS NULL
      GROUP BY product_id,sale_order_id FOR UPDATE`,
    [productIds, warehouseId],
  )
  const [ledger] = await conn.query(
    `SELECT product_id,ref_type,ref_id,SUM(qty) qty,MIN(qty) smallest
       FROM stock_reservations FORCE INDEX (idx_sr_wh_active_ref)
      WHERE product_id IN (?) AND warehouse_id=? AND status=1
      GROUP BY product_id,ref_type,ref_id FOR UPDATE`,
    [productIds, warehouseId],
  )
  const entries = Map.groupBy(ledger, row => Number(row.product_id))
  const allocations = Map.groupBy(bindings, row => Number(row.product_id))
  for (const [productId, reserved] of reservedByProduct) {
    verifyCoverage({ productId, warehouseId, reserved }, entries.get(productId) || [], allocations.get(productId) || [])
  }
}

function verifyCoverage({ productId, warehouseId, reserved, refType, refId }, ledger, bindings) {
  let total = 0, own = 0, bound = 0, ownBound = 0
  const bySale = new Map()
  for (const row of ledger) {
    const qty = units(row.qty)
    if (!Number.isSafeInteger(qty) || !(units(row.smallest) > 0) || !(Number(row.ref_id) > 0)) {
      throw reservationMismatch(productId, warehouseId, 'ledger')
    }
    total += qty
    if (row.ref_type === 'sale_order') bySale.set(String(row.ref_id), qty)
    if (row.ref_type === refType && String(row.ref_id) === String(refId)) own = qty
  }
  if (!Number.isSafeInteger(total) || total !== units(reserved)) {
    throw reservationMismatch(productId, warehouseId, 'projection')
  }
  for (const row of bindings) {
    const qty = units(row.qty)
    // 不同销售单的预计量不互抵，不能把采购退货或其他销售的实物预占变成可用现货。
    if (!Number.isSafeInteger(qty) || !(units(row.smallest) > 0) || qty > (bySale.get(String(row.sale_order_id)) || 0)) {
      throw reservationMismatch(productId, warehouseId, 'binding')
    }
    bound += qty
    if (refType === 'sale_order' && String(row.sale_order_id) === String(refId)) ownBound = qty
  }
  return { bound: bound / 100, ownReserved: own / 100, ownBound: ownBound / 100 }
}

// projection 必须是本事务按库存维度锁定后的当前读。盘亏、期初核减、撤收
// 没有可自行核销的预占，只有按原单出库时才能扣除本单已占用的份额。
async function lockedPhysicalCoverage(conn, { productId, warehouseId, projection, refType, refId }) {
  const coverage = await lockedReservationCoverage(conn, { productId, warehouseId, reserved: projection.reserved, refType, refId })
  const physicalAvailable = physicalStockForOrder({
    quantity: projection.quantity,
    reserved: projection.reserved,
    ...coverage,
  })
  return { physicalAvailable, ownReserved: coverage.ownReserved }
}

module.exports = { lockedReservationCoverage, lockedPhysicalCoverage, checkOutboundReservations, reservationMismatch }
