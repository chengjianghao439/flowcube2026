const { getStockProjections } = require('../../engine/containerEngine')
const { physicalStockForOrder } = require('../../utils/physicalStock')
const { getExpectedStock } = require('../../utils/expectedStock')
const { beijingTodayYmd } = require('../../utils/backendTime')
const { dateOnly, quantity, deliveryEstimate, isDeliveryLate } = require('./fulfillment.rules')
const { can, definitions } = require('./fulfillment.access')

async function commitments(conn, type, id) {
  const [rows] = await conn.query('SELECT * FROM order_delivery_commitments WHERE document_type=? AND document_id=? ORDER BY item_id', [type, id])
  return rows.map(r => ({ itemId: Number(r.item_id), promisedDate: dateOnly(r.promised_date), originalDate: dateOnly(r.original_date), processingDays: r.processing_days == null ? null : Number(r.processing_days) }))
}
async function loadDefaultProcessingDays(conn) {
  try {
    const [[row]] = await conn.query("SELECT value FROM sys_settings WHERE key_name='default_delivery_processing_days' LIMIT 1")
    const val = row?.value != null ? Number(row.value) : 1
    return Number.isInteger(val) && val >= 0 ? val : 1
  } catch {
    return 1
  }
}

async function saleDelivery(conn, order, user) {
  const dates = await commitments(conn, 'sale', order.id)
  const head = dates.find(d => d.itemId === 0)
  const defaultProcessingDays = await loadDefaultProcessingDays(conn)
  const [rows] = await conn.query(`SELECT i.*,COALESCE(i.warehouse_id,?) AS delivery_warehouse_id,
    COALESCE(i.warehouse_name,?) AS delivery_warehouse_name FROM sale_order_items i WHERE i.order_id=? ORDER BY i.id`, [order.warehouse_id, order.warehouse_name, order.id])
  const pairs = [...new Map(rows.map(i => [`${i.product_id}:${i.delivery_warehouse_id}`, { productId: Number(i.product_id), warehouseId: Number(i.delivery_warehouse_id) }])).values()]
  const expected = await getExpectedStock(conn, pairs)
  const [bindings] = await conn.query(`SELECT b.*,p.order_no,p.expected_date,p.status AS purchase_status,
    COALESCE((SELECT SUM(GREATEST(0,iti.received_qty-iti.putaway_qty)) FROM inbound_task_items iti
      JOIN inbound_tasks t ON t.id=iti.task_id WHERE iti.purchase_item_id=b.purchase_item_id AND t.deleted_at IS NULL AND t.status<>5),0) AS waiting_putaway
    FROM sale_order_expected_bindings b JOIN purchase_orders p ON p.id=b.purchase_order_id
    WHERE b.sale_order_id=? AND b.released_at IS NULL AND p.deleted_at IS NULL AND p.status IN (2,5) ORDER BY b.id`, [order.id])
  const [reserves] = await conn.query(`SELECT product_id,warehouse_id,SUM(qty) AS qty FROM stock_reservations
    WHERE ref_type='sale_order' AND ref_id=? AND status=1 GROUP BY product_id,warehouse_id`, [order.id])
  const stocks = await getStockProjections(conn, pairs)
  const budgets = new Map()
  const stockSummary = new Map()
  for (const pair of pairs) {
    const key = `${pair.productId}:${pair.warehouseId}`
    const stock = stocks.get(key) || { quantity: 0, reserved: 0 }
    const own = Number(reserves.find(r => Number(r.product_id) === pair.productId && Number(r.warehouse_id) === pair.warehouseId)?.qty || 0)
    const ownBound = bindings.filter(b => Number(b.product_id) === pair.productId && Number(b.warehouse_id) === pair.warehouseId).reduce((n, b) => n + Number(b.qty), 0)
    const expectedQty = quantity(expected.byPair.get(key) || 0)
    const boundExpected = quantity(expected.boundByPair.get(key) || 0)
    const physicalStock = { quantity: stock.quantity, reserved: stock.reserved, bound: boundExpected }
    const physicalAvailable = physicalStockForOrder(physicalStock)
    const expectedAvailable = Math.max(0, quantity(expectedQty - boundExpected))
    const pairSources = expected.items.filter(s => s.product_id === pair.productId && s.warehouse_id === pair.warehouseId)
    const earliestExpectedDate = pairSources.map(s => dateOnly(s.expected_date)).filter(Boolean).sort()[0] || null
    stockSummary.set(key, {
      stockQty: quantity(stock.quantity),
      expectedQty,
      physicalAvailable,
      expectedAvailable,
      availableQty: Math.max(0, quantity(stock.quantity + expectedQty - stock.reserved)),
      earliestExpectedDate,
    })
    budgets.set(key, { physical: physicalStockForOrder({ ...physicalStock, ownReserved: own, ownBound }),
      sources: pairSources.map(s => ({ ...s, remaining: s.burnable })) })
  }
  const [shipments] = await conn.query(`SELECT wti.product_id,wt.warehouse_id,MAX(wt.shipped_at) AS shipped_at
    FROM warehouse_tasks wt JOIN warehouse_task_items wti ON wti.task_id=wt.id
    WHERE wt.sale_order_id=? AND wt.task_type='sale_out' AND wt.status=7 AND wt.deleted_at IS NULL AND wti.picked_qty>0
    GROUP BY wti.product_id,wt.warehouse_id`, [order.id])
  const canPurchase = can(user, definitions.purchase.view)
  const today = beijingTodayYmd()
  const orderShipDate = dateOnly(order.ship_date)
  const items = rows.map(row => {
    const itemId = Number(row.id)
    const ownDate = dates.find(d => d.itemId === itemId)
    const promisedDate = ownDate?.promisedDate || head?.promisedDate || null
    const hasExplicitCommitment = Boolean(ownDate || head)
    const processingDays = hasExplicitCommitment
      ? (ownDate ? ownDate.processingDays : head.processingDays)
      : defaultProcessingDays
    const orderedQty = quantity(Number(row.quantity || 0))
    const shippedQty = quantity(Number(row.shipped_qty || 0))
    const isShipped = Number(order.status) === 4
    const isCancelled = Number(order.status) === 5
    const reservedQty = isCancelled ? 0 : isShipped ? orderedQty : quantity(Number(row.reserved_qty || 0))
    const unreservedQty = (isShipped || isCancelled) ? 0 : Math.max(0, quantity(orderedQty - reservedQty))
    const remaining = (isShipped || isCancelled) ? 0 : quantity(orderedQty - shippedQty)
    const pairKey = `${row.product_id}:${row.delivery_warehouse_id}`
    const budget = budgets.get(pairKey)
    const pairStock = stockSummary.get(pairKey) || { stockQty: 0, expectedQty: 0, physicalAvailable: 0, expectedAvailable: 0, availableQty: 0, earliestExpectedDate: null }
    const bound = bindings.filter(b => Number(b.sale_order_item_id) === itemId)
    const boundQty = quantity(bound.reduce((n, b) => n + Number(b.qty), 0))
    const boundExpectedDate = bound.map(b => dateOnly(b.expected_date)).filter(Boolean).sort()[0] || null
    const physical = Math.min(quantity(remaining - boundQty), budget.physical)
    budget.physical = quantity(budget.physical - physical)
    const sources = bound.map(b => {
      const waitPutaway = Number(b.waiting_putaway || 0)
      const stage = waitPutaway >= Number(b.qty) - 1e-6
        ? '已到货待上架'
        : waitPutaway > 0
          ? '部分已到货待上架'
          : Number(b.purchase_status) === 5
            ? '采购待审批'
            : '待到货'
      return {
        quantity: Number(b.qty), date: dateOnly(b.expected_date), unconfirmed: Number(b.purchase_status) === 5,
        orderId: canPurchase ? Number(b.purchase_order_id) : null, orderNo: canPurchase ? b.order_no : '关联采购（无查看权限）', bound: true,
        waitingPutaway: waitPutaway,
        stage,
      }
    })
    let need = quantity(remaining - physical - boundQty)
    for (const s of budget.sources) {
      const take = Math.min(need, s.remaining)
      if (!take) continue
      sources.push({ quantity: take, date: dateOnly(s.expected_date), orderId: canPurchase ? s.purchase_order_id : null,
        orderNo: canPurchase ? `采购 #${s.purchase_order_id}` : '候选采购（无查看权限）', bound: false, unconfirmed: true, stage: '候选供货，待占库确认' })
      need = quantity(need - take); s.remaining = quantity(s.remaining - take)
    }
    const estimate = deliveryEstimate({ remaining, physical, sources, processingDays, today })
    const shippedAt = shipments.find(s => Number(s.product_id) === Number(row.product_id) && Number(s.warehouse_id) === Number(row.delivery_warehouse_id))?.shipped_at
    const actualShipDate = shippedAt ? dateOnly(shippedAt) : null
    const deliveryOutcome = !promisedDate ? '未设承诺' : Number(row.shipped_qty || 0) > 0 && actualShipDate ? (actualShipDate > promisedDate ? '已发部分逾期' : remaining > 0 ? '已发部分按期' : '按期发完') : '尚无出库记录'
    const delayed = isDeliveryLate({ remaining, promisedDate, allDate: estimate.allDate, sources, today })
    return { id: itemId, productId: Number(row.product_id), productCode: row.product_code, productName: row.product_name,
      articleNumber: row.article_number, spec: row.spec, color: row.color, unit: row.unit,
      warehouseId: Number(row.delivery_warehouse_id), warehouseName: row.delivery_warehouse_name,
      orderedQty, shippedQty, reservedQty, unreservedQty,
      stockQty: pairStock.stockQty,
      expectedQty: pairStock.expectedQty,
      physicalAvailable: pairStock.physicalAvailable,
      expectedAvailable: pairStock.expectedAvailable,
      availableQty: pairStock.availableQty,
      earliestExpectedDate: pairStock.earliestExpectedDate,
      boundExpectedDate,
      remaining, actualShipDate, deliveryOutcome, physical: quantity(physical), boundQty, sources, promisedDate, processingDays, ...estimate, delayed,
      state: !remaining ? '已结束' : estimate.shortage > 0 ? '供应未覆盖' : boundQty > 0 ? '依赖采购' : physical >= remaining ? (Number(row.reserved_qty || 0) > 0 ? '现货可安排' : '有货待占库') : '候选供应待确认' }
  })
  const open = items.filter(i => i.remaining > 0)
  const knownFirst = open.map(i => i.firstDate).filter(Boolean).sort()
  let commercialGroups
  if(order.commercial_model==='kit-v1'){
    const groups=await require('../sale/sale.commercial-store').loadGroups(conn,order.id)
    const [dispatch]=await conn.query('SELECT group_id,SUM(quantity) AS quantity FROM sale_dispatch_groups WHERE order_id=? AND confirmed_at IS NOT NULL GROUP BY group_id',[order.id])
    commercialGroups=require('../sale/sale.commercial-delivery').allocateCommercialDelivery(groups,new Map(dispatch.map(d=>[Number(d.group_id),Number(d.quantity)])),items,today)
  }
  return { shipDate: orderShipDate, commitments: dates, items,...(commercialGroups?{commercialGroups}:{}),firstDate: knownFirst[0] || null,
    allDate: open.length && open.every(i => i.allDate) ? open.map(i => i.allDate).sort().at(-1) : null }
}
async function purchaseImpacts(conn, id, user) {
  if (!can(user, definitions.sale.view)) return []
  const [rows] = await conn.query(`SELECT b.sale_order_id AS saleId,s.order_no AS orderNo,s.warehouse_id,
    b.warehouse_id AS itemWarehouseId,b.sale_order_item_id AS itemId,b.qty AS quantity,i.product_code AS productCode,i.product_name AS productName,i.unit,
    COALESCE(dc.promised_date,dh.promised_date) AS promisedDate,p.expected_date AS expectedDate
    FROM sale_order_expected_bindings b JOIN sale_orders s ON s.id=b.sale_order_id
    JOIN sale_order_items i ON i.id=b.sale_order_item_id JOIN purchase_orders p ON p.id=b.purchase_order_id
    LEFT JOIN order_delivery_commitments dc ON dc.document_type='sale' AND dc.document_id=s.id AND dc.item_id=i.id
    LEFT JOIN order_delivery_commitments dh ON dh.document_type='sale' AND dh.document_id=s.id AND dh.item_id=0
    WHERE b.purchase_order_id=? AND b.released_at IS NULL AND s.deleted_at IS NULL AND s.status NOT IN (4,5)
    ${Array.isArray(user.warehouseIds) ? 'AND NOT EXISTS(SELECT 1 FROM sale_order_items other WHERE other.order_id=s.id AND COALESCE(other.warehouse_id,s.warehouse_id) NOT IN (?))' : ''}
    ORDER BY s.id,i.id,b.id`, [id, ...(Array.isArray(user.warehouseIds) ? [user.warehouseIds.length ? user.warehouseIds : [-1]] : [])])
  return rows.filter(r => !Array.isArray(user.warehouseIds) || (user.warehouseIds.includes(Number(r.warehouse_id)) && user.warehouseIds.includes(Number(r.itemWarehouseId))))
    .map(r => ({ ...r, quantity: Number(r.quantity), promisedDate: dateOnly(r.promisedDate), expectedDate: dateOnly(r.expectedDate) }))
}

/**
 * 查询等待某张收货单上架的销售单（用于收货入库详情页「最后一公里」闭环）：
 * 1. 已在途绑定本批收货涉及的 purchase_item_id 的销售单（relation='bound'）
 * 2. 同仓待补占（草稿/部分占库）且包含本批商品的销售单（relation='unreserved'）
 * 严格按 SALE_ORDER_VIEW 权限与整单仓库范围过滤，越权返回空数组。
 */
async function inboundWaitingSales(conn, taskId, user) {
  if (!can(user, definitions.sale.view)) return []
  const [[task]] = await conn.query('SELECT id, warehouse_id FROM inbound_tasks WHERE id = ? AND deleted_at IS NULL', [taskId])
  if (!task) return []
  const whIds = Array.isArray(user?.warehouseIds) ? user.warehouseIds.map(Number) : null
  if (whIds && !whIds.includes(Number(task.warehouse_id))) return []
  const [taskItems] = await conn.query(
    'SELECT DISTINCT purchase_item_id, product_id FROM inbound_task_items WHERE task_id = ?',
    [taskId],
  )
  if (!taskItems.length) return []
  const purchaseItemIds = [...new Set(taskItems.map(r => Number(r.purchase_item_id)).filter(Boolean))]
  const productIds = [...new Set(taskItems.map(r => Number(r.product_id)).filter(Boolean))]
  const scopeCheckSql = whIds
    ? 'AND NOT EXISTS(SELECT 1 FROM sale_order_items other WHERE other.order_id=s.id AND COALESCE(other.warehouse_id,s.warehouse_id) NOT IN (?))'
    : ''
  const scopeParams = whIds ? [whIds.length ? whIds : [-1]] : []

  const results = new Map()
  if (purchaseItemIds.length) {
    const [boundRows] = await conn.query(
      `SELECT b.sale_order_id AS saleId, s.order_no AS orderNo, s.customer_name AS customerName, s.status, s.warehouse_id,
              COALESCE(SUM(b.qty), 0) AS waitingQty,
              MIN(COALESCE(dc.promised_date, dh.promised_date)) AS promisedDate
         FROM sale_order_expected_bindings b
         JOIN sale_orders s ON s.id = b.sale_order_id AND s.deleted_at IS NULL AND s.status NOT IN (4, 5)
         LEFT JOIN order_delivery_commitments dc ON dc.document_type='sale' AND dc.document_id=s.id AND dc.item_id=b.sale_order_item_id
         LEFT JOIN order_delivery_commitments dh ON dh.document_type='sale' AND dh.document_id=s.id AND dh.item_id=0
        WHERE b.purchase_item_id IN (?) AND b.released_at IS NULL AND b.qty > 0 ${scopeCheckSql}
        GROUP BY b.sale_order_id, s.order_no, s.customer_name, s.status, s.warehouse_id
        ORDER BY promisedDate IS NULL, promisedDate ASC, s.id ASC`,
      [purchaseItemIds, ...scopeParams],
    )
    for (const r of boundRows) {
      if (whIds && !whIds.includes(Number(r.warehouse_id))) continue
      results.set(Number(r.saleId), {
        saleId: Number(r.saleId),
        orderNo: r.orderNo,
        customerName: r.customerName,
        status: Number(r.status),
        waitingQty: Number(r.waitingQty || 0),
        promisedDate: dateOnly(r.promisedDate),
        relation: 'bound',
      })
    }
  }
  if (productIds.length) {
    const [unreservedRows] = await conn.query(
      `SELECT s.id AS saleId, s.order_no AS orderNo, s.customer_name AS customerName, s.status, s.warehouse_id,
              COALESCE(SUM(GREATEST(0, soi.quantity - soi.reserved_qty)), 0) AS waitingQty,
              MIN(COALESCE(dc.promised_date, dh.promised_date)) AS promisedDate
         FROM sale_orders s
         JOIN sale_order_items soi ON soi.order_id = s.id
         LEFT JOIN order_delivery_commitments dc ON dc.document_type='sale' AND dc.document_id=s.id AND dc.item_id=soi.id
         LEFT JOIN order_delivery_commitments dh ON dh.document_type='sale' AND dh.document_id=s.id AND dh.item_id=0
        WHERE s.deleted_at IS NULL AND s.status IN (1, 6)
          AND soi.product_id IN (?) AND COALESCE(soi.warehouse_id, s.warehouse_id) = ?
          AND soi.quantity > soi.reserved_qty ${scopeCheckSql}
        GROUP BY s.id, s.order_no, s.customer_name, s.status, s.warehouse_id
        ORDER BY promisedDate IS NULL, promisedDate ASC, s.id ASC
        LIMIT 30`,
      [productIds, Number(task.warehouse_id), ...scopeParams],
    )
    for (const r of unreservedRows) {
      if (whIds && !whIds.includes(Number(r.warehouse_id))) continue
      if (results.has(Number(r.saleId))) continue
      results.set(Number(r.saleId), {
        saleId: Number(r.saleId),
        orderNo: r.orderNo,
        customerName: r.customerName,
        status: Number(r.status),
        waitingQty: Number(r.waitingQty || 0),
        promisedDate: dateOnly(r.promisedDate),
        relation: 'unreserved',
      })
    }
  }
  return [...results.values()]
}

module.exports = { commitments, saleDelivery, purchaseImpacts, inboundWaitingSales }
