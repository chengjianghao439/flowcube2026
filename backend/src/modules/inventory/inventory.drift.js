'use strict'

const { scopeFilter } = require('../../utils/warehouseScope')
const { productCents, cashNumber } = require('../../utils/cashMoney')

// 迁移 255 将数量列统一为两位，分别转成百分之一再相减。
function difference(cache, facts) {
  return (Math.round(cache * 100) - Math.round(facts * 100)) / 100
}

// 从容器和缓存两侧查找。校正只取候选，不加载无差异商品的资料或估值。
async function readStockQuantities(conn, { productId, warehouseId, scopeWarehouseIds }, differencesOnly = false) {
  const [scC, scS] = [scopeFilter(scopeWarehouseIds, 'c.warehouse_id'), scopeFilter(scopeWarehouseIds, 's.warehouse_id')]
  const condC = ['c.status = 1', 'c.deleted_at IS NULL']
  const paramsC = []
  if (productId) { condC.push('c.product_id = ?'); paramsC.push(productId) }
  if (warehouseId) { condC.push('c.warehouse_id = ?'); paramsC.push(warehouseId) }

  // 容器主视角：有 ACTIVE 容器的商品×仓（含缓存为 0 或缺失的）
  const [cRows] = await conn.query(
    `SELECT c.product_id AS productId, c.warehouse_id AS warehouseId, MAX(w.name) AS warehouseName,
            SUM(c.remaining_qty) AS containerQty,
            COALESCE(s.quantity, 0) AS cacheQty
     FROM inventory_containers c
     LEFT JOIN inventory_stock s ON s.product_id = c.product_id AND s.warehouse_id = c.warehouse_id
     LEFT JOIN inventory_warehouses w ON w.id = c.warehouse_id
     WHERE ${condC.join(' AND ')}${scC.sql}
     GROUP BY c.product_id, c.warehouse_id${differencesOnly ? ' HAVING containerQty <> cacheQty' : ''}`,
    [...paramsC, ...scC.params],
  )

  // 缓存主视角补查：无 ACTIVE 容器的非零缓存，负数同样核对。零总量的 ACTIVE 行由主查询覆盖。
  const condS = ['s.quantity <> 0']
  const paramsS = []
  if (productId) { condS.push('s.product_id = ?'); paramsS.push(productId) }
  if (warehouseId) { condS.push('s.warehouse_id = ?'); paramsS.push(warehouseId) }

  const [sRows] = await conn.query(
    `SELECT s.product_id AS productId, s.warehouse_id AS warehouseId, w.name AS warehouseName, s.quantity AS cacheQty
     FROM inventory_stock s
     LEFT JOIN inventory_warehouses w ON w.id = s.warehouse_id
     WHERE ${condS.join(' AND ')}${scS.sql}
       AND NOT EXISTS (
         SELECT 1 FROM inventory_containers c
         WHERE c.product_id = s.product_id AND c.warehouse_id = s.warehouse_id
           AND c.status = 1 AND c.deleted_at IS NULL
       )`,
    [...paramsS, ...scS.params],
  )

  // 两次读取共用快照。NOT EXISTS 已经排除主查询的商品与仓库。
  function quantityRow(row, hasContainer) {
    const cacheQty = Number(row.cacheQty)
    const containerQty = hasContainer ? Number(row.containerQty) : 0
    const diffQty = difference(cacheQty, containerQty)
    return {
      productId: Number(row.productId),
      warehouseId: Number(row.warehouseId),
      warehouseName: row.warehouseName ?? null,
      containerQty, cacheQty, diffQty,
      drifted: diffQty !== 0,
      note: hasContainer ? null : '库存表有量但无在库容器汇总',
    }
  }
  return cRows.map(row => quantityRow(row, true)).concat(sRows.map(row => quantityRow(row, false)))
}

// 两类差异共用商品资料。预占在途采购可能没有任何在库容器和缓存行。
async function readDriftProducts(conn, rows, reserved = []) {
  const unique = new Set(rows.map(row => Number(row.productId)))
  for (const row of reserved) unique.add(Number(row.productId))
  const ids = [...unique]
  const products = new Map()
  for (let start = 0; start < ids.length; start += 500) {
    const page = await readProductPage(conn, ids.slice(start, start + 500))
    for (const p of page) products.set(Number(p.id), p)
  }
  return products
}

async function readProductPage(conn, ids) {
  const [rows] = await conn.query(
    `SELECT id, code, name, unit, article_number, spec, color, COALESCE(NULLIF(avg_cost,0), NULLIF(cost_price,0), 0) AS unit_cost,
       CASE WHEN NULLIF(avg_cost,0) IS NOT NULL THEN 'avg_cost'
            WHEN NULLIF(cost_price,0) IS NOT NULL THEN 'cost_price'
            ELSE 'zero_fallback' END AS unit_cost_source
     FROM product_items WHERE id IN (?) AND deleted_at IS NULL`,
    [ids],
  )
  return rows
}

function identity(row, product) {
  return {
    rowKey: `${row.productId}-${row.warehouseId}`,
    productId: Number(row.productId),
    productCode: product?.code ?? '—',
    productName: product?.name ?? '—',
    unit: product?.unit ?? '',
    articleNumber: product?.article_number || null,
    spec: product?.spec || null,
    color: product?.color || null,
    warehouseId: Number(row.warehouseId),
    warehouseName: row.warehouseName ?? null,
  }
}

function compareProducts(a, b) {
  if (a.productName !== b.productName) return a.productName < b.productName ? -1 : 1
  return a.productId - b.productId || a.warehouseId - b.warehouseId
}

function valueOf(qty, price) {
  if (qty === 0 || price === 0) return 0
  const cents = productCents(Math.abs(qty), Math.abs(price))
  return cashNumber((qty < 0) !== (price < 0) ? -cents : cents)
}

// 在释放只读快照后格式化和排序。预占差额按预占缓存减有效账本，不能计入实物估值。
function describeStockDrift(products, rows, reserved) {
  const list = rows.map(row => {
    const product = products.get(row.productId)
    const unitCost = Number(product?.unit_cost ?? 0)
    const containerValue = valueOf(row.containerQty, unitCost)
    return {
      ...identity(row, product),
      unitCost,
      unitCostSource: product?.unit_cost_source ?? 'zero_fallback',
      cacheQty: row.cacheQty,
      containerQty: row.containerQty,
      diffQty: row.diffQty,
      cacheValue: row.cacheQty === row.containerQty ? containerValue : valueOf(row.cacheQty, unitCost),
      containerValue,
      diffValue: valueOf(row.diffQty, unitCost),
      drifted: row.drifted,
      note: row.note,
    }
  })
  list.sort((a, b) => Math.abs(b.diffQty) - Math.abs(a.diffQty) || compareProducts(a, b))
  if (!reserved) return { list }
  const differences = reserved.map(row => {
    const cacheReserved = Number(row.cacheReserved)
    const ledgerReserved = Number(row.ledgerReserved)
    return {
      ...identity(row, products.get(Number(row.productId))),
      cacheReserved, ledgerReserved,
      diffReserved: difference(cacheReserved, ledgerReserved),
    }
  })
  differences.sort((a, b) => Math.abs(b.diffReserved) - Math.abs(a.diffReserved) || compareProducts(a, b))
  return { list, reserved: differences }
}

module.exports = { readStockQuantities, readDriftProducts, describeStockDrift }
