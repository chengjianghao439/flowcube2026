'use strict'

// 只处理同一作业仓、仅本单指定的商品，调用者持有事务直到实扣和回执一并完成。
const AppError = require('../utils/AppError')
const { loadQtyPolicies, assertQtyPrecisionWith } = require('../utils/qtyPrecision')

const dimensionChanged = () => new AppError('库存维度已变化，请刷新后重试', 409, 'STOCK_DIMENSION_CHANGED')

async function lockProducts(conn, warehouseId, demands) {
  const productIds = demands.map(d => d.productId)
  if (productIds.length < 2 || productIds.some((id, i) => !Number.isSafeInteger(id) || id <= 0 || (i && id <= productIds[i - 1]))) {
    throw dimensionChanged()
  }
  const policies = await loadQtyPolicies(conn, productIds)
  for (const { productId, total, byContainer } of demands) {
    const policy = policies.get(productId)
    if (!policy) throw dimensionChanged()
    assertQtyPrecisionWith(policy, total / 100, '出库扣减数量')
    for (const units of byContainer.values()) assertQtyPrecisionWith(policy, units / 100, '单箱扣减数量')
  }

  // 与单维度相同，先按商品顺序占位，已有记录只锁定，不改数量或预占；避免先空读再插入的间隙锁冲突。
  await conn.query(
    `INSERT INTO inventory_stock (product_id, warehouse_id, quantity, reserved)
     VALUES ? ON DUPLICATE KEY UPDATE product_id = product_id`,
    [productIds.map(id => [id, warehouseId, 0, 0])],
  )
  const [rows] = await conn.query(
    `SELECT product_id,quantity,COALESCE(reserved, 0) AS reserved FROM inventory_stock
      WHERE product_id IN (?) AND warehouse_id=? ORDER BY product_id FOR UPDATE`,
    [productIds, warehouseId],
  )
  if (rows.length !== productIds.length || rows.some((row, i) => Number(row.product_id) !== productIds[i])) {
    throw dimensionChanged()
  }
  const reserved = new Map(rows.map(row => [Number(row.product_id), Number(row.reserved)]))
  const cached = new Map(rows.map(row => [Number(row.product_id), Number(row.quantity)]))
  return { policies, reserved, cached }
}

async function activeBalances(conn, warehouseId, productIds, policies) {
  const [rows] = await conn.query(
    `SELECT product_id,SUM(remaining_qty) AS total, MIN(remaining_qty) AS smallest,
            MAX(CASE WHEN remaining_qty <> TRUNCATE(remaining_qty, 0) THEN remaining_qty END) AS fractional
       FROM inventory_containers FORCE INDEX (idx_container_hot)
      WHERE product_id IN (?) AND warehouse_id=? AND status=1 AND deleted_at IS NULL
      GROUP BY product_id ORDER BY product_id FOR UPDATE`,
    [productIds, warehouseId],
  )
  // 已扣空的商品不会出现在分组结果中。
  const balances = new Map(productIds.map(productId => [productId, 0]))
  for (const row of rows) {
    const id = Number(row.product_id)
    const policy = policies.get(id)
    if (!policy || !balances.has(id)) throw dimensionChanged()
    if (!(Number(row.smallest) >= 0)) throw new AppError('在库条码余量异常，请核对本仓实物明细', 409, 'INVALID_CONTAINER_BALANCE')
    if (row.fractional != null) assertQtyPrecisionWith(policy, row.fractional, '在库条码余量')
    const qty = Number(row.total)
    assertQtyPrecisionWith(policy, qty, '在库数量')
    if (!Number.isSafeInteger(Math.round(qty * 100))) throw dimensionChanged()
    balances.set(id, qty)
  }
  return balances
}

module.exports = { lockProducts, activeBalances, dimensionChanged }
