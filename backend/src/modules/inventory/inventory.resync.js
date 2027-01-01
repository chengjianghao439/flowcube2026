const { lockStockDimension, syncStockFromContainers } = require('../../engine/containerEngine')
const { syncReservedFromLedger } = require('../../engine/reservationEngine')
const { scopeFilter, assertInScope } = require('../../utils/warehouseScope')

/** Repair one dimension atomically; candidates never supply absolute values. */
async function repairDimension(pool, productId, warehouseId, scopeWarehouseIds) {
  assertInScope(scopeWarehouseIds, warehouseId, '库存缓存')
  const conn = await pool.getConnection()
  let reusable = true
  try {
    await conn.beginTransaction()
    // Existing helper locks current product policy first, then the stock row.
    // Both facts and both cache writes stay on this same connection until commit.
    await lockStockDimension(conn, productId, warehouseId)
    const quantity = await syncStockFromContainers(conn, productId, warehouseId)
    const reserved = await syncReservedFromLedger(conn, productId, warehouseId)
    await conn.commit()
    return { quantity, reserved }
  } catch (error) {
    try { await conn.rollback() } catch {
      // An uncertain rollback must not lend this connection to another request.
      reusable = false
      conn.destroy()
    }
    throw error
  } finally {
    if (reusable) conn.release()
  }
}

// 从两侧发现差异。仅预占在途采购时可能没有任何在库容器，也不能假定缓存行已存在。
async function readReservedDrift(conn, scopeWarehouseIds = null, { productId, warehouseId } = {}) {
  const ledger = scopeFilter(scopeWarehouseIds, 'r.warehouse_id')
  const stock = scopeFilter(scopeWarehouseIds, 's.warehouse_id')
  const ids = []
  if (productId) ids.push(productId)
  if (warehouseId) ids.push(warehouseId)
  const ledgerFilter = (productId ? ' AND r.product_id = ?' : '') + (warehouseId ? ' AND r.warehouse_id = ?' : '')
  const stockFilter = (productId ? ' AND s.product_id = ?' : '') + (warehouseId ? ' AND s.warehouse_id = ?' : '')
  const [rows] = await conn.query(
    `WITH ledger AS (
       SELECT r.product_id, r.warehouse_id, SUM(r.qty) AS qty
         FROM stock_reservations r
        WHERE r.status = 1${ledger.sql}${ledgerFilter}
        GROUP BY r.product_id, r.warehouse_id
     ), drift AS (
       SELECT s.product_id AS productId, s.warehouse_id AS warehouseId,
              s.reserved AS cacheReserved, COALESCE(l.qty, 0) AS ledgerReserved
         FROM inventory_stock s
         LEFT JOIN ledger l ON l.product_id = s.product_id AND l.warehouse_id = s.warehouse_id
        WHERE s.reserved <> COALESCE(l.qty, 0)${stock.sql}${stockFilter}
       UNION ALL
       SELECT l.product_id, l.warehouse_id, 0, l.qty
         FROM ledger l
        WHERE NOT EXISTS (SELECT 1 FROM inventory_stock s
                           WHERE s.product_id = l.product_id AND s.warehouse_id = l.warehouse_id)
     )
     SELECT d.*, w.name AS warehouseName
       FROM drift d LEFT JOIN inventory_warehouses w ON w.id = d.warehouseId
      ORDER BY d.productId, d.warehouseId`,
    [...ledger.params, ...ids, ...stock.params, ...ids],
  )
  return rows
}

async function resyncDimensions(pool, drifted, scopeWarehouseIds = null, reservedCandidates) {
  const reservedDrift = reservedCandidates ?? await readReservedDrift(pool, scopeWarehouseIds)
  const dimensions = new Map()
  for (const row of [...drifted, ...reservedDrift]) {
    const productId = Number(row.productId), warehouseId = Number(row.warehouseId)
    dimensions.set(`${productId}:${warehouseId}`, { productId, warehouseId })
  }
  const ordered = [...dimensions.values()].sort((a, b) => a.productId - b.productId || a.warehouseId - b.warehouseId)
  const repaired = new Map()
  for (const { productId, warehouseId } of ordered) {
    repaired.set(`${productId}:${warehouseId}`, await repairDimension(pool, productId, warehouseId, scopeWarehouseIds))
  }
  // Keep the original discovery counts/before fields and response shape. They
  // describe the diagnostic snapshot; only locked facts decide cache values.
  const rows = drifted.map(row => ({
    productId: row.productId, warehouseId: row.warehouseId, before: row.cacheQty,
    after: repaired.get(`${Number(row.productId)}:${Number(row.warehouseId)}`).quantity,
  }))
  const reservedRows = reservedDrift.map(row => ({
    productId: row.productId, warehouseId: row.warehouseId, before: Number(row.cacheReserved),
    after: repaired.get(`${Number(row.productId)}:${Number(row.warehouseId)}`).reserved,
  }))
  return { ok: true, affectedDimensions: ordered.length, fixed: rows.length, total: drifted.length, rows, reservedFixed: reservedRows.length, reservedRows }
}

module.exports = { repairDimension, resyncDimensions, readReservedDrift }
