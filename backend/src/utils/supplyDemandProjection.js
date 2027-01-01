'use strict'

const { roundQty } = require('./unitConversion')
const { scopeFilter } = require('./warehouseScope')

function normalizePairs(pairs) {
  return [...new Map((pairs || []).map(p => [
    `${Number(p.productId)}:${Number(p.warehouseId)}`,
    [Number(p.productId), Number(p.warehouseId)],
  ])).values()]
}

// 库存总览只需调入在途，复用采购预测的查询与状态条件，避免再读三类无关供需。
async function getTransferInByPairs(conn, pairs) {
  const list = normalizePairs(pairs)
  if (!list.length) return new Map()
  return readTransferIn(conn, list.map(() => '(?,?)').join(','), list.flat())
}

async function readTransferIn(conn, tuple, flat) {
  const transferInByPair = new Map()
  const [transferInRows] = await conn.query(
    `SELECT c.product_id, t.to_warehouse_id AS warehouse_id, COALESCE(SUM(c.remaining_qty), 0) AS qty
       FROM inventory_containers c
       JOIN transfer_orders t ON t.id = c.transfer_order_id
      WHERE t.deleted_at IS NULL AND t.status = 3
        AND c.deleted_at IS NULL AND c.status = 4 AND c.remaining_qty > 0
        AND (c.product_id, t.to_warehouse_id) IN (${tuple})
      GROUP BY c.product_id, t.to_warehouse_id`,
    flat,
  )
  for (const r of transferInRows) transferInByPair.set(`${Number(r.product_id)}:${Number(r.warehouse_id)}`, roundQty(Number(r.qty)))
  return transferInByPair
}

/**
 * 共享供需补充投影（2026-12 采销协同单一事实源）：
 * - 供给侧补充：调拨在途（transfer status=3 容器）+ 销售退货质检合格待上架（PENDING_PUTAWAY 合格容器）
 * - 需求侧补充：已确认采购退货待出库（purchase_returns.status=2）+ 已派发待扫出调拨（transfer_orders.status=2）
 * 所有查询均按维度批查，禁止循环内逐行查询。
 */
async function getExtraSupplyDemandByPairs(conn, pairs) {
  const list = normalizePairs(pairs)
  const returnPendingByPair = new Map()
  const prDemandByPair = new Map()
  const transferOutDemandByPair = new Map()
  if (!list.length) {
    return { transferInByPair: new Map(), returnPendingByPair, prDemandByPair, transferOutDemandByPair }
  }
  const tuple = list.map(() => '(?,?)').join(',')
  const flat = list.flat()

  const [transferInByPair, [returnPendingRows], [prDemandRows], [transferOutRows]] = await Promise.all([
    readTransferIn(conn, tuple, flat),
    conn.query(
      `SELECT c.product_id, c.warehouse_id, COALESCE(SUM(c.remaining_qty), 0) AS qty
         FROM inventory_containers c
        WHERE c.source_ref_type = 'sale_return' AND c.status = 4
          AND c.deleted_at IS NULL AND c.transfer_order_id IS NULL AND c.remaining_qty > 0
          AND (c.product_id, c.warehouse_id) IN (${tuple})
        GROUP BY c.product_id, c.warehouse_id`,
      flat,
    ),
    conn.query(
      `SELECT pri.product_id, pr.warehouse_id, COALESCE(SUM(pri.quantity), 0) AS qty
         FROM purchase_return_items pri
         JOIN purchase_returns pr ON pr.id = pri.return_id
        WHERE pr.deleted_at IS NULL AND pr.status = 2
          AND (pri.product_id, pr.warehouse_id) IN (${tuple})
        GROUP BY pri.product_id, pr.warehouse_id`,
      flat,
    ),
    conn.query(
      `SELECT toi.product_id, t.from_warehouse_id AS warehouse_id, COALESCE(SUM(toi.quantity), 0) AS qty
         FROM transfer_order_items toi
         JOIN transfer_orders t ON t.id = toi.order_id
        WHERE t.deleted_at IS NULL AND t.status = 2
          AND (toi.product_id, t.from_warehouse_id) IN (${tuple})
        GROUP BY toi.product_id, t.from_warehouse_id`,
      flat,
    ),
  ])

  for (const r of returnPendingRows) returnPendingByPair.set(`${Number(r.product_id)}:${Number(r.warehouse_id)}`, roundQty(Number(r.qty)))
  for (const r of prDemandRows) prDemandByPair.set(`${Number(r.product_id)}:${Number(r.warehouse_id)}`, roundQty(Number(r.qty)))
  for (const r of transferOutRows) transferOutDemandByPair.set(`${Number(r.product_id)}:${Number(r.warehouse_id)}`, roundQty(Number(r.qty)))

  return { transferInByPair, returnPendingByPair, prDemandByPair, transferOutDemandByPair }
}

/**
 * 统一低库存计数（与补货建议同口径）：
 * 可用供给 = 现货(quantity) + 采购未上架(po.status IN 2,5) + 调拨在途(transfer status=3) + 退货合格待上架 - 已预占(reserved)。
 * 仅当「可用供给 < 补货点(reorder_point)」时计入低库存提醒，避免已下单采购在途仍误报红点。
 */
async function countLowStockWithInTransit(conn, scopeWarehouseIds = null) {
  const stSc = scopeFilter(scopeWarehouseIds, 's.warehouse_id')
  const [[row]] = await conn.query(
    `SELECT COUNT(*) AS lowStockCount FROM (
       SELECT s.product_id, s.warehouse_id
       FROM inventory_stock s
       JOIN product_items p ON p.id = s.product_id AND p.deleted_at IS NULL AND p.is_active = 1
       JOIN inventory_warehouses w ON w.id = s.warehouse_id AND w.deleted_at IS NULL AND w.is_active = 1
       LEFT JOIN product_stock_policies sp_wh  ON sp_wh.product_id = s.product_id AND sp_wh.warehouse_id = s.warehouse_id
       LEFT JOIN product_stock_policies sp_def ON sp_def.product_id = s.product_id AND sp_def.warehouse_id = 0
       LEFT JOIN (
         SELECT poi.product_id, po.warehouse_id,
                SUM(GREATEST(0, poi.quantity - COALESCE(rc.putaway_qty, 0))) AS po_in_transit
         FROM purchase_orders po
         JOIN purchase_order_items poi ON poi.order_id = po.id
         LEFT JOIN (
           SELECT iti.purchase_item_id, SUM(iti.putaway_qty) AS putaway_qty
           FROM inbound_task_items iti
           JOIN inbound_tasks it ON it.id = iti.task_id
           WHERE it.deleted_at IS NULL AND it.status <> 5
           GROUP BY iti.purchase_item_id
         ) rc ON rc.purchase_item_id = poi.id
         WHERE po.deleted_at IS NULL AND po.status IN (2, 5)
         GROUP BY poi.product_id, po.warehouse_id
       ) po_it ON po_it.product_id = s.product_id AND po_it.warehouse_id = s.warehouse_id
       LEFT JOIN (
         SELECT c.product_id, t.to_warehouse_id AS warehouse_id, SUM(c.remaining_qty) AS tr_in_transit
         FROM inventory_containers c
         JOIN transfer_orders t ON t.id = c.transfer_order_id
         WHERE t.deleted_at IS NULL AND t.status = 3 AND c.deleted_at IS NULL AND c.status = 4
         GROUP BY c.product_id, t.to_warehouse_id
       ) tr_it ON tr_it.product_id = s.product_id AND tr_it.warehouse_id = s.warehouse_id
       LEFT JOIN (
         SELECT c.product_id, c.warehouse_id, SUM(c.remaining_qty) AS ret_pending
         FROM inventory_containers c
         WHERE c.deleted_at IS NULL AND c.status = 4 AND c.source_ref_type = 'sale_return' AND c.transfer_order_id IS NULL
         GROUP BY c.product_id, c.warehouse_id
       ) ret_it ON ret_it.product_id = s.product_id AND ret_it.warehouse_id = s.warehouse_id
       WHERE COALESCE(sp_wh.reorder_point, sp_def.reorder_point, 0) > 0
         AND (s.quantity + COALESCE(po_it.po_in_transit, 0) + COALESCE(tr_it.tr_in_transit, 0) + COALESCE(ret_it.ret_pending, 0) - s.reserved)
             < COALESCE(sp_wh.reorder_point, sp_def.reorder_point, 0)${stSc.sql}
     ) t`,
    stSc.params,
  )
  return Number(row?.lowStockCount || 0)
}

module.exports = {
  getTransferInByPairs,
  getExtraSupplyDemandByPairs,
  countLowStockWithInTransit,
}
