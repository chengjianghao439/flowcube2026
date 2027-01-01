'use strict'

const { scopeFilter } = require('../../utils/warehouseScope')
const { productCents, cashNumber } = require('../../utils/cashMoney')

// 迁移 255 将数量列统一为两位，分别转成百分之一再相减。
function difference(cache, facts) {
  return (Math.round(cache * 100) - Math.round(facts * 100)) / 100
}

// 从容器和缓存两侧查找。校正只取候选，不加载无差异商品的资料或估值。
async function readStockQuantities(conn, { productId, warehouseId, scopeWarehouseIds }, { differencesOnly = false, previewLimit } = {}) {
  const [scC, scS] = [scopeFilter(scopeWarehouseIds, 'c.warehouse_id'), scopeFilter(scopeWarehouseIds, 's.warehouse_id')]
  const condC = ['c.status = 1', 'c.deleted_at IS NULL']
  const paramsC = []
  if (productId) { condC.push('c.product_id = ?'); paramsC.push(productId) }
  if (warehouseId) { condC.push('c.warehouse_id = ?'); paramsC.push(warehouseId) }

  // 容器主视角：有 ACTIVE 容器的商品×仓（含缓存为 0 或缺失的）
  const active = `SELECT c.product_id AS productId, c.warehouse_id AS warehouseId, MAX(w.name) AS warehouseName,
            SUM(c.remaining_qty) AS containerQty,
            COALESCE(s.quantity, 0) AS cacheQty, 1 AS hasContainer
     FROM inventory_containers c
     LEFT JOIN inventory_stock s ON s.product_id = c.product_id AND s.warehouse_id = c.warehouse_id
     LEFT JOIN inventory_warehouses w ON w.id = c.warehouse_id
     WHERE ${condC.join(' AND ')}${scC.sql}
     GROUP BY c.product_id, c.warehouse_id${differencesOnly ? ' HAVING containerQty <> cacheQty' : ''}`
  const activeParams = [...paramsC, ...scC.params]

  // 缓存主视角补查：无 ACTIVE 容器的非零缓存，负数同样核对。零总量的 ACTIVE 行由主查询覆盖。
  const condS = ['s.quantity <> 0']
  const paramsS = []
  if (productId) { condS.push('s.product_id = ?'); paramsS.push(productId) }
  if (warehouseId) { condS.push('s.warehouse_id = ?'); paramsS.push(warehouseId) }

  const orphan = `SELECT s.product_id AS productId, s.warehouse_id AS warehouseId, w.name AS warehouseName,
            0 AS containerQty, s.quantity AS cacheQty, 0 AS hasContainer
     FROM inventory_stock s
     LEFT JOIN inventory_warehouses w ON w.id = s.warehouse_id
     WHERE ${condS.join(' AND ')}${scS.sql}
       AND NOT EXISTS (
         SELECT 1 FROM inventory_containers c
         WHERE c.product_id = s.product_id AND c.warehouse_id = s.warehouse_id
           AND c.status = 1 AND c.deleted_at IS NULL
       )`
  const orphanParams = [...paramsS, ...scS.params]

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
  if (previewLimit != null) {
    // 按 JS 比较商品名时的 UTF-16 码元顺序取预览。保留预览外的全部差异，
    // 使全量估值、预占交集和差异数不受预览上限影响。
    const [pairs] = await conn.query(
      `WITH physical AS (
         ${active}
         UNION ALL
         ${orphan}
       ), ranked AS (
         SELECT v.*, COUNT(*) OVER() AS matchedRows,
                ROW_NUMBER() OVER(ORDER BY ABS(v.containerQty - v.cacheQty) DESC,
                  CAST(CONVERT(COALESCE(p.name,'—') USING utf16) AS BINARY), v.productId, v.warehouseId) AS rowPosition
           FROM physical v
           LEFT JOIN product_items p ON p.id = v.productId AND p.deleted_at IS NULL
       )
       SELECT * FROM ranked WHERE rowPosition <= ? OR cacheQty <> containerQty`,
      [...activeParams, ...orphanParams, previewLimit],
    )
    return {
      rows: pairs.map(row => quantityRow(row, Number(row.hasContainer) === 1)),
      matchedRows: Number(pairs[0]?.matchedRows ?? 0),
    }
  }
  const [cRows] = await conn.query(active, activeParams)
  const [sRows] = await conn.query(orphan, orphanParams)
  const rows = cRows.map(row => quantityRow(row, true)).concat(sRows.map(row => quantityRow(row, false)))
  return { rows, matchedRows: rows.length }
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
