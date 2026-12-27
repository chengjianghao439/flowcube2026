'use strict'

/**
 * 销售单详情与时间线查询：从 sale.service.js 拆出以降低主服务复杂度。
 */

const commercialStore = require('./sale.commercial-store')
const { loadSalePresentation } = require('./sale.presentation')
const { releaseBatches } = require('./sale.release-batches')
const { pool } = require('../../config/db')
const { scopeFilter, assertInScope } = require('../../utils/warehouseScope')
const AppError = require('../../utils/AppError')
const { WT_STATUS_NAME } = require('../../constants/warehouseTaskStatus')
const { scansForSaleItem } = require('./sale.contracts')
const { editFingerprint } = require('./sale.edit-baseline')
const { frozenAmountColumns, frozenAmountJoin, viewFrozenAmounts } = require('./sale.frozen-amounts')
const { getDeliveryInfoPrintLock } = require('./sale.delivery-info')

function mapTimeline(rows, order, scopeWarehouseIds) {
  const base = rows.some(r => r.event_type === 'created') ? [] : [{
    id: `created-${order.id}`,
    eventType: 'created',
    title: '创建订单',
    description: `销售单 ${order.orderNo} 已创建`,
    createdBy: order.operatorId,
    createdByName: order.operatorName,
    createdAt: order.createdAt,
    payload: null,
  }]
  const mapped = rows.map(r => ({
    id: r.id,
    eventType: r.event_type,
    title: r.title,
    description: r.description,
    createdBy: r.created_by,
    createdByName: r.created_by_name,
    createdAt: r.created_at,
    payload: r.payload_json
      ? (typeof r.payload_json === 'string'
        ? (() => { try { return JSON.parse(r.payload_json) } catch { return null } })()
        : r.payload_json)
      : null,
  }))
  for (const event of mapped) {
    if (event.payload?.supplement) {
      event.payload = { ...event.payload }
      delete event.payload.supplement
    }
    if (!Array.isArray(scopeWarehouseIds)) continue
    const field = event.eventType === 'reserved' ? 'reserved' : event.eventType === 'released' ? 'released' : null
    if (field && Array.isArray(event.payload?.[field]) && event.payload[field].some(line => line.warehouseId != null
      && !scopeWarehouseIds.some(id => Number(id) === Number(line.warehouseId)))) {
      delete event.payload[field]
    }
  }
  return [...base, ...mapped].sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
}

async function findSaleById(id, scopeWarehouseIds = null, closurePermissions = null, ctx = {}) {
  const {
    fmt,
    warehouseTaskProjection,
    itemAggProjection,
    paymentProjection,
    latestWarehouseTaskJoin,
    singleOrderItemAggJoin,
    paymentJoin,
  } = ctx
  const [rows] = await pool.query(
    `SELECT so.*, c.name AS carrier_name, ${warehouseTaskProjection}, ${itemAggProjection}, ${paymentProjection}, ${frozenAmountColumns()}
     FROM sale_orders so
     ${frozenAmountJoin()}
     LEFT JOIN carriers c ON c.id = so.carrier_id AND c.deleted_at IS NULL
     ${latestWarehouseTaskJoin}
     ${singleOrderItemAggJoin}
     ${paymentJoin}
     WHERE so.id=? AND so.deleted_at IS NULL`,
    [id, id],
  )
  if (!rows[0]) throw new AppError('销售单不存在', 404)
  assertInScope(scopeWarehouseIds, rows[0].warehouse_id, '销售单')
  const order = { ...fmt(rows[0]), ...viewFrozenAmounts(rows[0]), ...(await loadSalePresentation(pool, [Number(id)])).get(Number(id)) }

  const [taskRows] = await pool.query(
    `SELECT id, task_no, warehouse_id, warehouse_name, status, priority, sorting_bin_id, sorting_bin_code,
            cancel_requested_at, adjustment_requested_at, shipped_at
     FROM warehouse_tasks WHERE sale_order_id = ? AND deleted_at IS NULL ORDER BY id`,
    [id],
  )
  order.tasks = taskRows.map(t => ({
    taskId: Number(t.id),
    taskNo: t.task_no,
    warehouseId: t.warehouse_id != null ? Number(t.warehouse_id) : null,
    warehouseName: t.warehouse_name,
    status: Number(t.status),
    statusName: WT_STATUS_NAME[Number(t.status)] || null,
    priority: t.priority != null ? Number(t.priority) : 2,
    sortingBinId: t.sorting_bin_id != null ? Number(t.sorting_bin_id) : null,
    sortingBinCode: t.sorting_bin_code || null,
    cancelRequestedAt: t.cancel_requested_at || null,
    adjustmentRequestedAt: t.adjustment_requested_at || null,
    shippedAt: t.shipped_at || null,
  }))
  const [items] = await pool.query(
    `SELECT soi.*, p.cost_price, p.allow_decimal_qty
     FROM sale_order_items soi
     LEFT JOIN product_items p ON p.id = soi.product_id
     WHERE soi.order_id=?`,
    [id],
  )
  for (const item of items) {
    assertInScope(scopeWarehouseIds, item.warehouse_id ?? order.warehouseId, '销售单')
  }
  const orderTaskIds = order.tasks.map(t => t.taskId)
  if (Number(order.status) === 3 || orderTaskIds.length > 0) {
    const printLock = await getDeliveryInfoPrintLock(pool, id)
    order.deliveryInfoLocked = printLock.locked
    order.deliveryInfoLockReason = printLock.reason
  } else {
    order.deliveryInfoLocked = false
    order.deliveryInfoLockReason = null
  }
  let scans = []
  if (orderTaskIds.length) {
    const [scanRows] = await pool.query(
      `SELECT task_id, item_id, product_id, barcode, qty, operator_name, scanned_at
       FROM scan_logs WHERE task_id IN (?) AND COALESCE(scan_purpose, 1) = 1 ORDER BY scanned_at ASC`,
      [orderTaskIds],
    )
    scans = scanRows
  }
  if (order.commercialModel !== 'kit-v1') order.editFingerprint = editFingerprint(rows[0], items)
  order.items = items.map(r => ({
    id: r.id,
    productId: r.product_id,
    productCode: r.product_code,
    productName: r.product_name,
    articleNumber: r.article_number || null,
    spec: r.spec || null,
    color: r.color || null,
    unit: r.unit,
    allowDecimalQty: r.allow_decimal_qty == null || Number(r.allow_decimal_qty) === 1,
    warehouseId: r.warehouse_id != null ? Number(r.warehouse_id) : null,
    warehouseName: r.warehouse_name || null,
    shippedQty: r.shipped_qty != null ? Number(r.shipped_qty) : 0,
    reservedQty: r.reserved_qty != null ? Number(r.reserved_qty) : 0,
    dispatchedQty: r.dispatched_qty != null ? Number(r.dispatched_qty) : 0,
    dispatched: Number(r.dispatched) === 1,
    quantity: Number(r.quantity),
    unitPrice: Number(r.unit_price),
    amount: Number(r.amount),
    entryUnit: r.entry_unit || r.unit,
    entryQty: r.entry_qty != null ? Number(r.entry_qty) : Number(r.quantity),
    conversionRate: Number(r.conversion_rate),
    remark: r.remark,
    costPrice: r.cost_price != null ? Number(r.cost_price) : null,
    belowCost: r.cost_price != null ? Number(r.unit_price) < Number(r.cost_price) : false,
    scans: scansForSaleItem(scans, order.tasks, { productId: r.product_id, warehouseId: r.warehouse_id })
      .map(s => ({
        barcode: s.barcode,
        qty: Number(s.qty),
        operatorName: s.operator_name,
        scannedAt: s.scanned_at,
      })),
  }))
  let packages = []
  if (orderTaskIds.length) {
    const [pkgRows] = await pool.query(
      'SELECT id, barcode, status FROM packages WHERE warehouse_task_id IN (?) AND status != 3 ORDER BY id',
      [orderTaskIds],
    )
    if (pkgRows.length > 0) {
      const pkgIds = pkgRows.map(p => p.id)
      const [itemRows] = await pool.query(
        `SELECT pi.package_id, pi.product_code, pi.product_name, pi.unit, pi.qty, pi.created_at,
                pi.article_number, pi.spec, pi.color
         FROM package_items pi
         WHERE pi.package_id IN (?) ORDER BY pi.id`,
        [pkgIds],
      )
      packages = pkgRows.map(p => ({
        id: p.id,
        barcode: p.barcode,
        status: p.status,
        items: itemRows.filter(i => i.package_id === p.id).map(i => ({
          productCode: i.product_code,
          productName: i.product_name,
          articleNumber: i.article_number || null,
          spec: i.spec || null,
          color: i.color || null,
          unit: i.unit,
          packedAt: i.created_at,
          qty: Number(i.qty),
        })),
      }))
    }
  }
  if (order.commercialModel === 'kit-v1') {
    const groups = await commercialStore.loadGroups(pool, id)
    const dispatch = await require('./sale.commercial-dispatch-read').load(pool, id, groups)
    order.commercialGroups = groups.map(g => ({ ...commercialStore.view(g), dispatch: dispatch.projections.get(g.id) }))
    order.commercialDispatches = dispatch.facts
    order.physicalItems = order.items.map(i => ({ ...i, active: i.quantity > 0 }))
  }
  order.packages = packages
  const [events] = await pool.query(
    `SELECT id,event_type,title,description,payload_json,created_by,created_by_name,created_at,batch_proof_revision
     FROM sale_order_events WHERE sale_order_id=? ORDER BY created_at DESC, id DESC`,
    [id],
  )
  order.timeline = mapTimeline(events, order, scopeWarehouseIds)
  order.releaseBatches = await releaseBatches(pool, id, events, scopeWarehouseIds)
  const canViewPayments = closurePermissions ? closurePermissions.canViewPayments !== false : true
  const canViewReturns = closurePermissions ? closurePermissions.canViewReturns !== false : true
  const canViewInvoices = closurePermissions ? closurePermissions.canViewInvoices !== false : true
  const canViewRefunds = closurePermissions ? closurePermissions.canViewRefunds !== false : true
  if (canViewPayments) {
    const [[arRow]] = await pool.query(
      `SELECT id, total_amount, paid_amount, balance, status, settlement_type,
              DATE_FORMAT(due_date, '%Y-%m-%d') AS due_date
         FROM payment_records
        WHERE type = 2 AND order_id = ? LIMIT 1`,
      [id],
    )
    order.receivableSummary = arRow ? {
      id: Number(arRow.id),
      totalAmount: Number(arRow.total_amount),
      paidAmount: Number(arRow.paid_amount),
      balance: Number(arRow.balance),
      status: Number(arRow.status),
      settlementType: Number(arRow.settlement_type),
      dueDate: arRow.due_date || null,
    } : null
  } else {
    order.receivableSummary = null
  }
  if (canViewReturns) {
    const srScope = scopeFilter(scopeWarehouseIds, 'warehouse_id')
    const [returnRows] = await pool.query(
      `SELECT id, return_no, status, total_amount, created_at
         FROM sale_returns
        WHERE sale_order_id = ? AND deleted_at IS NULL${srScope.sql}
        ORDER BY id DESC`,
      [id, ...srScope.params],
    )
    order.saleReturns = returnRows.map(r => ({
      id: Number(r.id),
      returnNo: r.return_no,
      status: Number(r.status),
      totalAmount: Number(r.total_amount),
      createdAt: r.created_at,
    }))
  } else {
    order.saleReturns = []
  }
  if (canViewInvoices) {
    const scope = require('../accounting/accounting.invoice-scope').invoiceVisibility(scopeWarehouseIds)
    const [invoiceRows] = await pool.query(
      `SELECT id, invoice_no, status, amount_with_tax,
              DATE_FORMAT(invoice_date, '%Y-%m-%d') AS invoice_date
         FROM fin_invoices
        WHERE invoice_type = 2 AND deleted_at IS NULL AND company_id = ? AND ${scope.sql}
          AND (source_type IS NULL OR source_type = 'sale_order')
          AND (source_id = ? OR (source_id IS NULL AND source_no = ?))
        ORDER BY id DESC`,
      [closurePermissions?.companyId ?? 1, ...scope.params, id, order.orderNo],
    )
    order.invoices = invoiceRows.map(r => ({
      id: Number(r.id),
      invoiceNo: r.invoice_no,
      status: Number(r.status),
      amountWithTax: Number(r.amount_with_tax),
      invoiceDate: r.invoice_date || null,
    }))
  } else {
    order.invoices = []
  }
  if (canViewRefunds) {
    const [refundRows] = await pool.query(
      `SELECT id, refund_no, status, amount, created_at
         FROM refund_orders
        WHERE sale_order_id = ? AND deleted_at IS NULL
        ORDER BY id DESC`,
      [id],
    )
    order.refundOrders = refundRows.map(r => ({
      id: Number(r.id),
      refundNo: r.refund_no,
      status: Number(r.status),
      amount: Number(r.amount),
      createdAt: r.created_at,
    }))
  } else {
    order.refundOrders = []
  }
  return order
}

module.exports = {
  mapTimeline,
  findSaleById,
}
