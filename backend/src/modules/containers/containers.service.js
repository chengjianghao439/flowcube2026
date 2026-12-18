const { pool } = require('../../config/db')
const { CONTAINER_STATUS } = require('../../engine/containerEngine')
const inboundTasksSvc = require('../inbound-tasks/inbound-tasks.service')
const { scopeFilter } = require('../../utils/warehouseScope')
const { filterInboundPurchaseRows, filterContainerInboundSources } = require('../inbound-tasks/inbound-purchase-visibility')

/**
 * 监控：待上架且已标记超时的容器（先刷新超时标记）
 * scopeWarehouseIds：仓库数据权限（2026-09-18 审计 P2）。此前该列表无范围过滤，
 * 限仓用户能列出其他仓库全部超期待上架容器（含条码、数量、采购单号）。
 */
async function listOverduePending(scopeWarehouseIds = null) {
  await inboundTasksSvc.refreshPutawayOverdueMarks()

  const scope = scopeFilter(scopeWarehouseIds, 'c.warehouse_id')
  const taskScope = scopeFilter(scopeWarehouseIds, 't.warehouse_id')
  const [rows] = await pool.query(
    `SELECT c.id, c.barcode, c.product_id, c.warehouse_id, c.remaining_qty,
            c.created_at, c.putaway_deadline_at, c.is_overdue, c.putaway_flagged_overdue,
            c.inbound_task_id, c.source_type, c.source_ref_type, c.source_ref_id, c.source_ref_no,
            t.task_no, t.purchase_order_id, t.purchase_order_no,
            CASE WHEN t.warehouse_id = c.warehouse_id THEN t.warehouse_name END AS warehouse_name,
            p.code AS product_code, p.name AS product_name
     FROM inventory_containers c
     LEFT JOIN inbound_tasks t ON t.id = c.inbound_task_id AND t.deleted_at IS NULL${taskScope.sql}
     LEFT JOIN product_items p ON p.id = c.product_id
     WHERE c.status = ? AND c.deleted_at IS NULL
       AND (c.is_overdue = 1 OR c.putaway_flagged_overdue = 1)
       AND (c.is_legacy = 0 OR c.is_legacy IS NULL)${scope.sql}
     ORDER BY c.putaway_deadline_at ASC, c.created_at ASC`,
    [...taskScope.params, CONTAINER_STATUS.PENDING_PUTAWAY, ...scope.params],
  )

  const sources = await filterContainerInboundSources(pool, scopeWarehouseIds, rows)
  const visible = await filterInboundPurchaseRows(pool, scopeWarehouseIds, sources)
  return visible.map(r => ({
    id: r.id,
    barcode: r.barcode,
    productId: r.product_id,
    productCode: r.product_code,
    productName: r.product_name,
    warehouseId: r.warehouse_id,
    warehouseName: r.warehouse_name,
    qty: Number(r.remaining_qty),
    createdAt: r.created_at,
    putawayDeadlineAt: r.putaway_deadline_at,
    isOverdue: !!Number(r.is_overdue ?? r.putaway_flagged_overdue),
    inboundTaskId: r.inbound_task_id,
    taskNo: r.task_no,
    purchaseOrderNo: r.purchase_order_no,
    sourceType: r.source_type,
    sourceRefId: r.source_ref_id != null ? Number(r.source_ref_id) : null,
    sourceRefNo: r.source_ref_no,
  }))
}

module.exports = { listOverduePending }
