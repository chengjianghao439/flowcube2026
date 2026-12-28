'use strict'

const { scopeFilter } = require('../../utils/warehouseScope')
const { saleDocumentScopeFilter } = require('../../utils/saleDocumentScope')
const { SALE_STATUS } = require('../../constants/saleOrderStatus')

// 普通明细已经保存基本数量和基本单价。辅助包装只核对快照，不能再除一次换算率。
const sameUnit = `CAST(i.unit AS BINARY) = CAST(p.unit AS BINARY)
  AND p.unit <> '' AND CAST(p.unit AS BINARY) = CAST(TRIM(p.unit) AS BINARY)`
const validEntry = `(
  (COALESCE(i.conversion_rate, 1) = 1 AND COALESCE(i.entry_qty, i.quantity) = i.quantity
    AND (i.entry_unit IS NULL OR i.entry_unit = '' OR CAST(i.entry_unit AS BINARY) = CAST(p.unit AS BINARY)))
  OR (i.conversion_rate > 1 AND i.conversion_rate = FLOOR(i.conversion_rate)
    AND i.entry_qty > 0 AND i.entry_qty * i.conversion_rate = i.quantity
    AND TRIM(i.entry_unit) <> '' AND CAST(i.entry_unit AS BINARY) = CAST(TRIM(i.entry_unit) AS BINARY)
    AND CAST(i.entry_unit AS BINARY) <> CAST(p.unit AS BINARY))
)`

function saleLines(scope) {
  return `SELECT i.product_id, p.unit, o.created_at, o.id AS order_id, i.id AS line_id, g.id AS group_id,
          COALESCE(g.target_qty, i.quantity) AS qty, COALESCE(g.unit_price, i.unit_price) AS price
     FROM sale_orders o
     JOIN sale_order_items i ON i.order_id = o.id
     JOIN product_items p ON p.id = i.product_id AND p.deleted_at IS NULL
     LEFT JOIN (sale_commercial_components c
       JOIN sale_commercial_groups g ON g.id = c.group_id
         AND g.kind = 'ordinary' AND g.superseded = 0 AND g.target_qty > 0
     ) ON o.commercial_model = 'kit-v1' AND c.sale_item_id = i.id AND c.product_id = i.product_id
         AND g.order_id = o.id AND g.warehouse_id = COALESCE(i.warehouse_id, o.warehouse_id)
    WHERE o.customer_id = ? AND i.product_id IN (?) AND o.status IN (?)
      AND o.deleted_at IS NULL AND i.quantity > 0 AND ${sameUnit} ${scope.sql}
      AND ((o.commercial_model IS NULL AND i.split_price_origin IS NULL AND ${validEntry})
        OR (g.id IS NOT NULL AND c.base_qty = 1 AND CAST(c.unit AS BINARY) = CAST(p.unit AS BINARY)
          AND g.metadata_json->'$.splitPriceConverted' IS NULL
          AND CAST(g.metadata_json->>'$.entry.entryUnit' AS BINARY) = CAST(p.unit AS BINARY)
          AND g.metadata_json->'$.entry.conversionRate' = 1))`
}

function purchaseLines(scope) {
  return `SELECT i.product_id, p.unit, o.created_at, o.id AS order_id, i.id AS line_id, NULL AS group_id,
          i.quantity AS qty, i.unit_price AS price
     FROM purchase_orders o
     JOIN purchase_order_items i ON i.order_id = o.id
     JOIN product_items p ON p.id = i.product_id AND p.deleted_at IS NULL
    WHERE o.supplier_id = ? AND i.product_id IN (?) AND o.status IN (?)
      AND o.deleted_at IS NULL AND i.quantity > 0 AND ${sameUnit} AND ${validEntry} ${scope.sql}`
}

// 巡检只查本次商品。先按整单权限和原始行筛选，再取最近一笔，不能被画像前 15 名截断。
// 同单同商品多行合计一次，均价用未收分的基本价按数量加权。
async function loadComparableHistory(db, isPurchase, partyId, productIds, warehouseIds) {
  if (!productIds.length || (Array.isArray(warehouseIds) && !warehouseIds.length)) return new Map()
  const scope = isPurchase ? scopeFilter(warehouseIds, 'o.warehouse_id') : saleDocumentScopeFilter(warehouseIds, 'o.id')
  const statuses = isPurchase ? [2, 3]
    : [SALE_STATUS.RESERVED, SALE_STATUS.PARTIAL_RESERVED, SALE_STATUS.PICKING, SALE_STATUS.SHIPPED]
  const [rows] = await db.query(
    `WITH eligible AS (${isPurchase ? purchaseLines(scope) : saleLines(scope)}),
          ranked AS (
            SELECT product_id, unit, order_id, price, qty,
                   ROW_NUMBER() OVER (PARTITION BY product_id ORDER BY created_at DESC, order_id DESC, line_id DESC, group_id DESC) AS rn,
                   SUM(qty) OVER (PARTITION BY product_id, order_id) AS order_qty
              FROM eligible WHERE price > 0
          )
     SELECT product_id, unit, COUNT(DISTINCT order_id) AS order_count,
            SUM(qty) / COUNT(DISTINCT order_id) AS avg_qty, MIN(order_qty) AS min_qty, MAX(order_qty) AS max_qty,
            MAX(CASE WHEN rn = 1 THEN price END) AS last_price, ROUND(SUM(price * qty) / SUM(qty), 8) AS avg_price
       FROM ranked GROUP BY product_id, unit`,
    [partyId, productIds, statuses, ...scope.params],
  )
  return new Map(rows.map(row => [Number(row.product_id), {
    unit: row.unit, orderCount: Number(row.order_count), avgQtyPerOrder: Number(row.avg_qty),
    minQty: Number(row.min_qty), maxQty: Number(row.max_qty),
    lastUnitPrice: row.last_price, avgUnitPrice: row.avg_price,
  }]))
}

module.exports = { loadComparableHistory }
