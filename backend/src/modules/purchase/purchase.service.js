const cash=require('../../utils/cashMoney')
const purchaseCash=require('./purchase.cash-money')
const { commitFulfillment, captureDimensions } = require('../fulfillment/fulfillment.refresh')
const { pool } = require('../../config/db')
const AppError = require('../../utils/AppError')
const { generateDailyCode } = require('../../utils/codeGenerator')
const { appendInboundEvent, fmtTask } = require('../inbound-tasks/inbound-tasks.helpers')
const { buildTaskWithClosure, loadInboundTaskClosureSummary } = require('../inbound-tasks/inbound-tasks.query')
const { getInboundClosureThresholds } = require('../../utils/inboundThresholds')
const { lockStatusRow, compareAndSetStatus } = require('../../utils/statusTransition')
const { assertStatusAction } = require('../../constants/documentStatusRules')
const { beginCreationOperationRequest, beginResourceOperationRequest, completeOperationRequest } = require('../../utils/operationRequest')
const { recomputePurchasePayable } = require('../inbound-tasks/inbound-tasks.settle')
const { foldEntryItems, roundQty, hasTooManyDecimals } = require('../../utils/unitConversion')  // 多单位折算（文档03 · 方案A，共享util）
const { scopeFilter, assertInScope } = require('../../utils/warehouseScope')
const { assertNotSelfApproval } = require('../../utils/selfApprove')
const { normalizePagination } = require('../../utils/pagination')
const { getPriceReferenceWarnings } = require('../../utils/priceReference')

const { PURCHASE_STATUS_NAME: STATUS } = require('../../constants/purchaseOrderStatus')
const { EFFECTIVE_ASSIGNED_QTY_SQL } = require('../inbound-tasks/inbound-tasks.short-receipt')
const { assertPurchaseCloseReceipt } = require('./purchase.close-receipt')
const { editHeadColumns, editFingerprint, assertEditBaseline } = require('./purchase.edit-baseline')
const { unchangedDraftRows, lockOrderUnits } = require('./purchase.unit-guard')

function receiptQuantityFields(row) {
  const ordered = Number(row.total_ordered_qty || 0), received = Number(row.total_received_qty || 0)
  const assigned = Number(row.total_assigned_qty || 0), putaway = Number(row.total_putaway_qty || 0)
  const unreceived = Math.max(0, roundQty(ordered - received))
  const open = [2, 5].includes(Number(row.status))
  return { totalOrderedQty: ordered, totalReceivedQty: received, totalAssignedQty: assigned, totalPutawayQty: putaway,
    remainingUnreceivedQty: unreceived, remainingReceivableQty: open ? unreceived : 0,
    availableToCreateQty: Number(row.status) === 2 && !Number(row.has_hidden_inbound) ? Math.max(0, roundQty(ordered - assigned)) : 0,
    pendingPutawayQty: Math.max(0, roundQty(received - putaway)),
    cancelledRemainingQty: row.closed_reason === 'short_close' ? unreceived : 0,
    closedReason: row.closed_reason || null }
}

function fmtOrder(row) {
  return {
    id: row.id,
    orderNo: row.order_no,
    supplierId: row.supplier_id,
    supplierName: row.supplier_name,
    warehouseId: row.warehouse_id,
    warehouseName: row.warehouse_name,
    status: row.status,
    statusName: STATUS[row.status],
    expectedDate: row.expected_date,
    taxIncluded: Number(row.tax_included || 0) === 1,
    taxRate: Number(row.tax_rate || 0),
    totalAmount: Number(row.total_amount),
    ...receiptQuantityFields(row),
    canCloseRemaining: row.pending_inbound_count !== undefined ? canCloseFromReceipts(row) : undefined,
    remark: row.remark,
    operatorId: row.operator_id,
    operatorName: row.operator_name,
    // 审计 4.7 审批字段
    needApproval: Number(row.need_approval || 0) === 1,
    approvedById: row.approved_by != null ? Number(row.approved_by) : null,
    approvedByName: row.approved_by_name || null,
    approvedAt: row.approved_at || null,
    rejectReason: row.reject_reason || null,
    sourcePlanId: row.source_plan_id != null ? Number(row.source_plan_id) : null,
    createdAt: row.created_at,
  }
}

/** 显式列清单（勿用 po.*，避免返回无关字段） */
const PO_COLUMNS = `po.id, po.order_no, po.supplier_id, po.supplier_name, po.warehouse_id, po.warehouse_name,
  po.status, po.expected_date, po.tax_included, po.tax_rate, po.total_amount, po.remark, po.operator_id, po.operator_name,
  po.created_at, po.updated_at, po.deleted_at, po.need_approval, po.approved_by, po.approved_by_name,
  po.approved_at, po.reject_reason, po.closed_reason, po.source_plan_id`

const genOrderNo = conn => generateDailyCode(conn, 'PO', 'purchase_orders', 'order_no')

function canCloseFromReceipts(row) {
  return !Number(row?.has_hidden_inbound) && !Number(row?.wrong_warehouse)
    && Number(row?.pending_inbound_count || 0) === 0 && Number(row?.putaway_received_qty || 0) > 0
}

// 正常收货任务与采购同仓。历史错链只展示授权数量，不把不可见的占量误报为可新建或可短装结案。
async function readInboundTotals(orderIds, scopeWarehouseIds) {
  const scope = scopeFilter(scopeWarehouseIds, 'it.warehouse_id')
  const [rows] = await pool.query(
    `SELECT order_id,
            COALESCE(SUM(CASE WHEN visible=1 THEN assigned_qty ELSE 0 END), 0) AS total_assigned_qty,
            COALESCE(SUM(CASE WHEN visible=1 THEN received_qty ELSE 0 END), 0) AS total_received_qty,
            COALESCE(SUM(CASE WHEN visible=1 THEN putaway_qty ELSE 0 END), 0) AS total_putaway_qty,
            MAX(1-visible) AS has_hidden_inbound,
            MAX(mismatched) AS wrong_warehouse,
            COUNT(DISTINCT CASE WHEN visible=1 AND audit_status <> 1 THEN task_id END) AS pending_inbound_count,
            COALESCE(SUM(CASE WHEN visible=1 AND audit_status=1 THEN putaway_qty ELSE 0 END), 0) AS putaway_received_qty
       FROM (
         SELECT iti.purchase_order_id AS order_id, it.id AS task_id, it.audit_status,
                ${EFFECTIVE_ASSIGNED_QTY_SQL} AS assigned_qty, iti.received_qty, iti.putaway_qty,
                CASE WHEN 1=1${scope.sql} THEN 1 ELSE 0 END AS visible,
                CASE WHEN it.warehouse_id=po.warehouse_id THEN 0 ELSE 1 END AS mismatched
           FROM inbound_task_items iti JOIN inbound_tasks it ON it.id = iti.task_id
           JOIN purchase_orders po ON po.id=iti.purchase_order_id
          WHERE iti.purchase_order_id IN (?) AND it.deleted_at IS NULL AND it.status <> 5
       ) AS facts
      GROUP BY order_id`,
    [...scope.params, orderIds],
  )
  return rows
}

function visibleSaleBindings(scopeWarehouseIds, canSale) {
  if (canSale !== true) return { sql: ' AND 1=0', params: [] }
  const { saleDocumentScopeFilter } = require('../../utils/saleDocumentScope')
  const sale = saleDocumentScopeFilter(scopeWarehouseIds, 'so.id')
  const binding = scopeFilter(scopeWarehouseIds, 'b.warehouse_id')
  return { sql: sale.sql + binding.sql, params: [...sale.params, ...binding.params] }
}

async function findAll({ page=1, pageSize=20, keyword='', status=null, productId=null, supplierId=null, warehouseId=null, startDate=null, endDate=null, remark=null, operatorId=null, overdueOnly=false, scopeWarehouseIds=null, canSale=false }) {
  const { page: currentPage, pageSize: ps, offset } = normalizePagination({ page, pageSize })
  const params = []
  let whereExtra = ''
  if (keyword) {
    whereExtra += ' AND po.order_no LIKE ?'
    params.push(`%${keyword}%`)
  }
  if (status) {
    whereExtra += ' AND po.status = ?'
    params.push(status)
  }
  if (productId) {
    whereExtra += ' AND EXISTS (SELECT 1 FROM purchase_order_items poi WHERE poi.order_id = po.id AND poi.product_id = ?)'
    params.push(productId)
  }
  if (supplierId) {
    whereExtra += ' AND po.supplier_id = ?'
    params.push(supplierId)
  }
  if (warehouseId) {
    whereExtra += ' AND po.warehouse_id = ?'
    params.push(warehouseId)
  }
  if (startDate) {
    // 半开区间（2026-08-22 性能）：DATE(col)>=? 废掉 (status,created_at) 索引
    whereExtra += ' AND po.created_at >= ?'
    params.push(`${startDate} 00:00:00`)
  }
  if (endDate) {
    whereExtra += ' AND po.created_at < DATE_ADD(?, INTERVAL 1 DAY)'
    params.push(endDate)
  }
  if (remark) {
    whereExtra += ' AND po.remark LIKE ?'
    params.push(`%${remark}%`)
  }
  if (operatorId) {
    whereExtra += ' AND po.operator_id = ?'
    params.push(operatorId)
  }
  if (overdueOnly) {
    // 到货看板"逾期未到"筛选：仍在草稿/已确认状态且预计到货日已过
    whereExtra += ' AND po.status IN (1,2) AND po.expected_date IS NOT NULL AND po.expected_date < CURDATE()'
  }
  // 仓库数据权限：列表与计数共用 whereExtra/params，加一次即两处生效
  const scope = scopeFilter(scopeWarehouseIds, 'po.warehouse_id')
  if (scope.sql) {
    whereExtra += scope.sql
    params.push(...scope.params)
  }
  const [[pageRows], [[{ total }]]] = await Promise.all([
    pool.query(
      `SELECT ${PO_COLUMNS}
       FROM purchase_orders po
       WHERE po.deleted_at IS NULL ${whereExtra}
       ORDER BY po.created_at DESC, po.id DESC LIMIT ? OFFSET ?`,
      [...params, ps, offset],
    ),
    pool.query(
      `SELECT COUNT(*) AS total FROM purchase_orders po
       WHERE po.deleted_at IS NULL ${whereExtra}`,
      params,
    ),
  ])

  const pageIds = pageRows.map(r => Number(r.id)).filter(Boolean)
  const orderedMap = new Map()
  const inboundMap = new Map()
  const waitingSaleMap = new Map()
  if (pageIds.length) {
    const visible = visibleSaleBindings(scopeWarehouseIds, canSale)
    const [[orderedRows], inboundRows, [waitingRows]] = await Promise.all([
      pool.query(
        'SELECT order_id, COALESCE(SUM(quantity), 0) AS total_ordered_qty FROM purchase_order_items WHERE order_id IN (?) GROUP BY order_id',
        [pageIds],
      ),
      readInboundTotals(pageIds, scopeWarehouseIds),
      canSale ? pool.query(
        `SELECT b.purchase_order_id AS order_id, COUNT(DISTINCT b.sale_order_id) AS waiting_sale_count, COALESCE(SUM(b.qty), 0) AS waiting_sale_qty
           FROM sale_order_expected_bindings b
           JOIN sale_orders so ON so.id = b.sale_order_id AND so.deleted_at IS NULL AND so.status NOT IN (4, 5)
          WHERE b.purchase_order_id IN (?) AND b.released_at IS NULL AND b.qty > 0${visible.sql}
          GROUP BY b.purchase_order_id`,
        [pageIds, ...visible.params],
      ) : [[]],
    ])
    for (const r of orderedRows) orderedMap.set(Number(r.order_id), r.total_ordered_qty)
    for (const r of inboundRows) inboundMap.set(Number(r.order_id), r)
    for (const r of waitingRows) waitingSaleMap.set(Number(r.order_id), { count: Number(r.waiting_sale_count || 0), qty: Number(r.waiting_sale_qty || 0) })
  }

  const rows = pageRows.map(r => {
    const oid = Number(r.id)
    const inb = inboundMap.get(oid)
    const wait = waitingSaleMap.get(oid)
    return {
      ...r,
      total_ordered_qty: orderedMap.get(oid) ?? 0,
      total_assigned_qty: inb?.total_assigned_qty ?? 0,
      total_putaway_qty: inb?.total_putaway_qty ?? 0,
      total_received_qty: inb?.total_received_qty ?? 0,
      has_hidden_inbound: inb?.has_hidden_inbound ?? 0,
      wrong_warehouse: inb?.wrong_warehouse ?? 0,
      pending_inbound_count: inb?.pending_inbound_count ?? 0,
      putaway_received_qty: inb?.putaway_received_qty ?? 0,
      waiting_sale_count: wait?.count ?? 0,
      waiting_sale_qty: wait?.qty ?? 0,
    }
  })
  return {
    list: rows.map(r => ({ ...fmtOrder(r), waitingSaleCount: Number(r.waiting_sale_count || 0), waitingSaleQty: Number(r.waiting_sale_qty || 0) })),
    pagination: { page: currentPage, pageSize: ps, total },
  }
}

// scopeWarehouseIds 默认 null（不限仓）——内部调用方（如 createFromPoId）不传即保持原行为；
// 只有来自 HTTP 的 controller 会把 req.user.warehouseIds 传进来，用于挡住「知道 id 就直查详情」
async function findById(id, scopeWarehouseIds = null, { canSale = false } = {}) {
  const [rows] = await pool.query(
    'SELECT * FROM purchase_orders WHERE id=? AND deleted_at IS NULL',
    [id],
  )
  if (!rows[0]) throw new AppError('采购单不存在', 404)
  assertInScope(scopeWarehouseIds, rows[0].warehouse_id, '采购单')
  const order = fmtOrder(rows[0])
  const inboundScope = scopeFilter(scopeWarehouseIds, 'it.warehouse_id')
  const relatedScope = scopeFilter(scopeWarehouseIds, 'warehouse_id')
  const [items] = await pool.query('SELECT * FROM purchase_order_items WHERE order_id=?',[id])
  if (Number(order.status) === 1) order.editFingerprint = editFingerprint(rows[0], items)
  const [lineProgressRows] = await pool.query(
    `SELECT iti.purchase_item_id,
            COALESCE(SUM(${EFFECTIVE_ASSIGNED_QTY_SQL}), 0) AS assigned_qty,
            COALESCE(SUM(iti.received_qty), 0) AS received_qty,
            COALESCE(SUM(iti.putaway_qty), 0) AS putaway_qty
       FROM inbound_task_items iti JOIN inbound_tasks it ON it.id = iti.task_id
      WHERE iti.purchase_order_id = ? AND it.deleted_at IS NULL AND it.status <> 5${inboundScope.sql}
      GROUP BY iti.purchase_item_id`,
    [id, ...inboundScope.params],
  )
  const progressByItem = new Map(lineProgressRows.map(r => [Number(r.purchase_item_id), r]))
  order.items = items.map(r => {
    const p = progressByItem.get(Number(r.id))
    const ordered = Number(r.quantity)
    const received = Number(p?.received_qty || 0)
    const assigned = Number(p?.assigned_qty || 0)
    const putaway = Number(p?.putaway_qty || 0)
    return {
      id: r.id, productId: r.product_id, productCode: r.product_code, productName: r.product_name,
      unit: r.unit, articleNumber: r.article_number, spec: r.spec, color: r.color,
      quantity: ordered, unitPrice: Number(r.unit_price), amount: Number(r.amount),
      entryUnit: r.entry_unit || r.unit, entryQty: r.entry_qty != null ? Number(r.entry_qty) : ordered,
      conversionRate: Number(r.conversion_rate), remark: r.remark,
      assignedQty: assigned, receivedQty: received, putawayQty: putaway,
      remainingUnreceivedQty: Math.max(0, roundQty(ordered - received)),
    }
  })

  const [qty] = await readInboundTotals([id], scopeWarehouseIds)
  Object.assign(order, receiptQuantityFields({ ...rows[0], ...qty,
    total_ordered_qty: roundQty(items.reduce((sum, item) => sum + Number(item.quantity), 0)) }))
  order.canCloseRemaining = canCloseFromReceipts(qty)

  const [[payableRow]] = await pool.query(
    `SELECT id, total_amount, paid_amount, balance, status, confirm_status, settlement_type, due_date
       FROM payment_records WHERE type = 1 AND order_id = ? LIMIT 1`,
    [id],
  )
  order.payableSummary = payableRow ? {
    id: Number(payableRow.id),
    totalAmount: Number(payableRow.total_amount),
    paidAmount: Number(payableRow.paid_amount),
    balance: Number(payableRow.balance),
    status: Number(payableRow.status),
    confirmStatus: Number(payableRow.confirm_status || 0),
    settlementType: Number(payableRow.settlement_type || 2),
    dueDate: payableRow.due_date || null,
  } : null

  const [returnRows] = await pool.query(
    `SELECT id, return_no, status, total_amount, created_at
       FROM purchase_returns
      WHERE purchase_order_id = ? AND deleted_at IS NULL${relatedScope.sql}
      ORDER BY id DESC`,
    [id, ...relatedScope.params],
  )
  order.purchaseReturns = returnRows.map(r => ({
    id: Number(r.id),
    returnNo: r.return_no,
    status: Number(r.status),
    totalAmount: Number(r.total_amount),
    createdAt: r.created_at,
  }))

  // 混合采购单收货单的 inbound_tasks.purchase_order_id 头字段为空，须按明细行关联查找
  const [taskRows] = await pool.query(
    `SELECT * FROM inbound_tasks
     WHERE id IN (SELECT DISTINCT task_id FROM inbound_task_items WHERE purchase_order_id = ?)
       AND deleted_at IS NULL${relatedScope.sql}
     ORDER BY created_at ASC`,
    [id, ...relatedScope.params],
  )
  // 展示的状态要跟收货订单详情页一致：不能只看 status（4=已完成）字段，还要叠加
  // 打印超时/失败、上架超期等异常——否则这里显示"已完成"，点进去却是"异常中"。
  const thresholds = await getInboundClosureThresholds()
  const closureSummaryMap = await loadInboundTaskClosureSummary(taskRows.map(r => r.id), thresholds, pool, scopeWarehouseIds)
  order.inboundTasks = taskRows.map(r => {
    const task = fmtTask(r)
    const withClosure = buildTaskWithClosure(task, [], closureSummaryMap.get(task.id), [], [], thresholds)
    return { id: task.id, taskNo: task.taskNo, status: task.status, receiptStatus: withClosure.receiptStatus }
  })

  // 关联触发采购的销售单溯源（procurement_demand_links）：需具备 SALE_ORDER_VIEW 权限并按完整销售单仓库范围过滤
  if (canSale) {
    const { saleDocumentScopeFilter } = require('../../utils/saleDocumentScope')
    const soScope = saleDocumentScopeFilter(scopeWarehouseIds, 'so.id')
    const [demandSaleRows] = await pool.query(
      `SELECT l.sale_order_id, so.order_no, so.customer_name, so.status,
              SUM(l.demand_qty) AS demand_qty, MAX(l.plan_id) AS plan_id
         FROM procurement_demand_links l
         JOIN sale_orders so ON so.id = l.sale_order_id AND so.deleted_at IS NULL
        WHERE l.purchase_order_id = ?${soScope.sql}
        GROUP BY l.sale_order_id, so.order_no, so.customer_name, so.status
        ORDER BY l.sale_order_id DESC`,
      [id, ...soScope.params],
    )
    order.demandSales = demandSaleRows.map(r => ({
      saleOrderId: Number(r.sale_order_id),
      orderNo: r.order_no,
      customerName: r.customer_name,
      status: Number(r.status),
      demandQty: Number(r.demand_qty || 0),
      planId: r.plan_id != null ? Number(r.plan_id) : null,
    }))
  } else {
    order.demandSales = []
  }

  return order
}

// 草稿保存会重建明细，不能用客户端行号证明旧商品归属。按原行逐笔匹配，防止复制同一条停用商品。
function purchaseLineKey({ productId, unit, entryUnit, quantity, entryQty, conversionRate, unitPrice }) {
  return JSON.stringify([Number(productId), unit, entryUnit || unit, Number(quantity),
    Number(entryQty ?? quantity), Number(conversionRate ?? 1), Number(unitPrice)])
}

async function preparePurchaseItems(conn, items, previous = [], fromPlan = false) {
  if (!items.length) return []
  const ids = [...new Set(items.map(item => Number(item.productId)))].sort((a, b) => a - b)
  const [products] = await conn.query(
    'SELECT id, is_active, name, unit, allow_decimal_qty FROM product_items WHERE id IN (?) AND deleted_at IS NULL ORDER BY id FOR SHARE', [ids],
  )
  const byId = new Map(products.map(p => [Number(p.id), p]))
  const inactiveError = id => new AppError(`商品 ${id} 已停用，无法新增或变更采购明细`, 400)
  for (const id of ids) {
    if (!byId.has(id)) throw new AppError(`商品 ${id} 不存在`, 404)
    if (Number(byId.get(id).is_active) !== 1 && !previous.length) throw inactiveError(id)
  }
  const retained = unchangedDraftRows(items, previous, byId, fromPlan)
  const remainingByLine = new Map()
  for (const row of previous) {
    const product = byId.get(Number(row.product_id))
    if (!product || Number(product.is_active) === 1) continue
    const key = purchaseLineKey({
      productId: row.product_id, unit: row.unit, entryUnit: row.entry_unit, quantity: row.quantity,
      entryQty: row.entry_qty, conversionRate: row.conversion_rate, unitPrice: row.unit_price,
    })
    remainingByLine.set(key, (remainingByLine.get(key) || 0) + 1)
  }
  const toFold = retained.size ? items.filter((_, index) => !retained.has(index)) : items
  const folded = await foldEntryItems(conn, toFold)
  let next = 0
  return items.map((_, index) => {
    const original = retained.get(index)
    const item = original ?? folded[next++]
    if (Number(byId.get(Number(item.productId)).is_active) !== 1) {
      const key = purchaseLineKey(item)
      const left = remainingByLine.get(key) || 0
      if (!left) throw inactiveError(item.productId)
      remainingByLine.set(key, left - 1)
    }
    return original ?? { ...item, amount: cash.cashNumber(cash.productCents(item.quantity, item.unitPrice)) }
  })
}

// 事务内建单核心：供应商校验 + 建采购单草稿(status=1) + 明细。承接调用方 conn，不自管事务、不做幂等
// （幂等由外层 create 的 operationRequest 负责）。供采购计划转采购(procurement.service.convert)在同一事务复用。
async function createWithinTransaction(conn, { supplierId, supplierName, warehouseId, warehouseName, expectedDate, taxIncluded = false, taxRate = 0, remark, sourcePlanId = null, demandLinks = null, items, operator, scopeWarehouseIds = null }) {
  assertInScope(scopeWarehouseIds, warehouseId, '采购单')
  const [[warehouseRow]] = await conn.query(
    'SELECT id,name,is_active FROM inventory_warehouses WHERE id=? AND deleted_at IS NULL FOR SHARE',
    [warehouseId],
  )
  if (!warehouseRow) throw new AppError('仓库不存在', 404)
  if (!Number(warehouseRow.is_active)) throw new AppError('该仓库已停用，无法新建采购单', 400)
  // 前端选择器已过滤停用供应商，这里补一道后端校验，防止绕过前端直接调 API 建单（禁用供应商未在下单流程过滤）
  const [[supplierRow]] = await conn.query(
    'SELECT id, name, is_active FROM supply_suppliers WHERE id = ? AND deleted_at IS NULL FOR SHARE',
    [supplierId],
  )
  if (!supplierRow) throw new AppError('供应商不存在', 404)
  if (!supplierRow.is_active) throw new AppError('该供应商已停用，无法新建采购单', 400)
  const resolvedSupplierName = supplierRow.name || supplierName
  const resolvedWarehouseName = warehouseRow.name || warehouseName
  const orderNo = await genOrderNo(conn)
  const folded = await preparePurchaseItems(conn, items, [], sourcePlanId != null)
  const total=cash.cashNumber(cash.sumCashCents(folded.map(i=>i.amount)))
  const taxIncludedFlag = taxIncluded ? 1 : 0
  const normalizedTaxRate = taxIncludedFlag ? Math.max(0, Math.min(1, Number(taxRate) || 0)) : 0
  const [r] = await conn.query(
    `INSERT INTO purchase_orders (order_no,supplier_id,supplier_name,warehouse_id,warehouse_name,expected_date,total_amount,tax_included,tax_rate,remark,operator_id,operator_name,source_plan_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [orderNo,supplierId,resolvedSupplierName,warehouseId,resolvedWarehouseName,expectedDate||null,total,taxIncludedFlag,normalizedTaxRate,remark||null,operator.userId,operator.realName,sourcePlanId||null]
  )
  const orderId = r.insertId
  if (folded.length) {
    const itemRows = folded.map(item => [
      orderId, item.productId, item.productCode, item.productName, item.unit, item.entryUnit,
      item.articleNumber || null, item.spec || null, item.color || null,
      item.quantity, item.entryQty, item.conversionRate, item.unitPrice, item.amount, item.remark || null,
    ])
    await conn.query(
      `INSERT INTO purchase_order_items (order_id,product_id,product_code,product_name,unit,entry_unit,article_number,spec,color,quantity,entry_qty,conversion_rate,unit_price,amount,remark) VALUES ?`,
      [itemRows],
    )
  }
  if (Array.isArray(demandLinks) && demandLinks.length) {
    for (const l of demandLinks) {
      if (hasTooManyDecimals(l.demandQty)) {
        throw new AppError('关联需求数量最多保留两位小数', 400, 'QTY_PRECISION_EXCEEDED')
      }
      const linkWh = Number(l.warehouseId || warehouseId)
      if (linkWh !== Number(warehouseId)) {
        throw new AppError('关联需求溯源仓库必须与采购单入库仓库一致', 400, 'DEMAND_LINK_WAREHOUSE_MISMATCH')
      }
      assertInScope(scopeWarehouseIds, linkWh, '采购单')
    }
    const saleIds = [...new Set(demandLinks.map(l => Number(l.saleOrderId)).filter(Boolean))]
    if (saleIds.length) {
      const { saleDocumentScopeFilter } = require('../../utils/saleDocumentScope')
      const soScope = saleDocumentScopeFilter(scopeWarehouseIds, 'so.id')
      const [validSaleRows] = await conn.query(
        `SELECT so.id FROM sale_orders so WHERE so.id IN (?) AND so.deleted_at IS NULL${soScope.sql}`,
        [saleIds, ...soScope.params],
      )
      const validSaleSet = new Set(validSaleRows.map(r => Number(r.id)))
      for (const sid of saleIds) {
        if (!validSaleSet.has(sid)) {
          throw new AppError(`关联销售单(${sid})不存在或超出当前仓库权限范围`, 403, 'DEMAND_LINK_SALE_FORBIDDEN')
        }
      }
    }
    const linkRows = demandLinks.map(l => [
      sourcePlanId || null,
      null,
      orderId,
      Number(l.saleOrderId),
      l.saleOrderItemId ? Number(l.saleOrderItemId) : null,
      Number(l.productId),
      Number(l.warehouseId || warehouseId),
      roundQty(l.demandQty),
    ])
    await conn.query(
      `INSERT INTO procurement_demand_links (plan_id, plan_item_id, purchase_order_id, sale_order_id, sale_order_item_id, product_id, warehouse_id, demand_qty) VALUES ?`,
      [linkRows],
    )
  }
  const [cashRows]=await conn.query('SELECT id,product_id,unit,quantity,unit_price,amount FROM purchase_order_items WHERE order_id=? ORDER BY id',[orderId])
  const basis=purchaseCash.freezeBasis({id:orderId,supplier_id:supplierId,warehouse_id:warehouseId,total_amount:total},cashRows)
  await conn.query('UPDATE purchase_orders SET cash_basis=? WHERE id=?',[JSON.stringify(basis),orderId])
  return { id:orderId, orderNo }
}

async function create({ supplierId, supplierName, warehouseId, warehouseName, expectedDate, taxIncluded = false, taxRate = 0, remark, demandLinks = null, items, operator, requestKey, scopeWarehouseIds = null }) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    // Current target scope precedes even a successful old-key replay.
    assertInScope(scopeWarehouseIds, warehouseId, '采购单')
    const requestState = await beginCreationOperationRequest(conn, {
      requestKey,
      action: 'purchase.create',
      userId: operator?.userId ?? null,
      payload: { supplierId, supplierName, warehouseId, warehouseName, expectedDate, taxIncluded: Boolean(taxIncluded), taxRate: Number(taxRate) || 0, remark, demandLinks: Array.isArray(demandLinks) ? demandLinks : null, items },
    })
    if (requestState.replay) {
      const [[receipt]] = await conn.query('SELECT resource_type,resource_id FROM operation_requests WHERE id=? FOR SHARE', [requestState.id])
      await require('./purchase.create-receipt').assertPurchaseCreateResult(conn, { resourceType: receipt?.resource_type, resourceId: receipt?.resource_id, data: requestState.responseData }, scopeWarehouseIds, { lock: true })
      await conn.rollback()
      return requestState.responseData
    }
    const result = await createWithinTransaction(conn, { supplierId, supplierName, warehouseId, warehouseName, expectedDate, taxIncluded, taxRate, remark, demandLinks, items, operator, scopeWarehouseIds })
    // 采购价格参考（P2-3）：以折算后基本单位单价对比历史均价（避免多单位录入价错位预警）
    const [savedItems] = await conn.query(
      'SELECT product_id AS productId, product_name AS productName, unit_price AS unitPrice FROM purchase_order_items WHERE order_id = ?',
      [result.id],
    )
    const sources = {}
    const priceWarnings = await getPriceReferenceWarnings(savedItems, conn, { scopeWarehouseIds, sources })
    if (priceWarnings.length) result.priceWarnings = priceWarnings
    await completeOperationRequest(conn, requestState, {
      data: priceWarnings.length ? { ...result, _priceWarningSources: sources } : result,
      message: '创建成功',
      resourceType: 'purchase_order',
      resourceId: result.id,
    })
    await commitFulfillment(conn, 'purchase', result.id)
    return result
  } catch(e){ await conn.rollback(); throw e }
  finally { conn.release() }
}

async function update(id, { supplierId, supplierName, warehouseId, warehouseName, expectedDate, taxIncluded, taxRate, remark, items, scopeWarehouseIds = null, canSale = false, expectedEditFingerprint }) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const row = await lockStatusRow(conn, { table: 'purchase_orders', id, columns: editHeadColumns, entityName: '采购单' })
    assertInScope(scopeWarehouseIds, row.warehouse_id, '采购单')
    // 改单同时限制目标仓：不能把单据「搬」到 scope 之外的仓库
    assertInScope(scopeWarehouseIds, warehouseId, '采购单')
    assertStatusAction('purchase', 'edit', row.status)
    const [[warehouseRow]] = await conn.query(
      'SELECT id, name, is_active FROM inventory_warehouses WHERE id = ? AND deleted_at IS NULL FOR SHARE',
      [warehouseId],
    )
    if (!warehouseRow) throw new AppError('仓库不存在', 404)
    if (!Number(warehouseRow.is_active)) throw new AppError('该仓库已停用，无法保存采购单', 400)
    const [[supplierRow]] = await conn.query(
      'SELECT id, name, is_active FROM supply_suppliers WHERE id = ? AND deleted_at IS NULL FOR SHARE',
      [supplierId],
    )
    if (!supplierRow) throw new AppError('供应商不存在', 404)
    if (!Number(supplierRow.is_active)) throw new AppError('该供应商已停用，无法保存采购单', 400)
    const resolvedSupplierName = supplierRow.name || supplierName
    const resolvedWarehouseName = warehouseRow.name || warehouseName
    const previousDimensions = await captureDimensions(conn, 'purchase', id)
    await assertNoActiveSaleBinding(conn, id, '修改采购明细', scopeWarehouseIds, canSale)
    const [[financial]]=await conn.query('SELECT id FROM payment_records WHERE type=1 AND order_id=? LIMIT 1 FOR SHARE',[id])
    const [[executed]]=await conn.query('SELECT id FROM purchase_returns WHERE purchase_order_id=? AND status=3 AND deleted_at IS NULL LIMIT 1 FOR SHARE',[id])
    if(financial||executed)throw new AppError('采购单已有执行财务事实，不能重冻原分预算，请核对原账',409,'PURCHASE_CASH_BASIS_REQUIRED')
    // 沿用单头、关联校验、原行、商品的锁序。版本和停用商品复核共用锁内原行。
    const [previous] = await conn.query(
      `SELECT id, product_id, product_code, product_name, unit, entry_unit, article_number, spec, color,
              quantity, entry_qty, conversion_rate, unit_price, amount, remark
         FROM purchase_order_items WHERE order_id=? ORDER BY id FOR UPDATE`, [id],
    )
    assertEditBaseline(row, previous, expectedEditFingerprint)
    const folded = await preparePurchaseItems(conn, items, previous)
    const total=cash.cashNumber(cash.sumCashCents(folded.map(i=>i.amount)))
    const nextTaxIncluded = taxIncluded !== undefined ? (taxIncluded ? 1 : 0) : Number(row.tax_included ? 1 : 0)
    const nextTaxRate = nextTaxIncluded
      ? Math.max(0, Math.min(1, Number(taxRate !== undefined ? taxRate : row.tax_rate) || 0))
      : 0
    await conn.query(
      `UPDATE purchase_orders
          SET supplier_id=?, supplier_name=?, warehouse_id=?, warehouse_name=?, expected_date=?,
              tax_included=?,
              tax_rate=?,
              total_amount=?, remark=?
        WHERE id=?`,
      [supplierId,resolvedSupplierName,warehouseId,resolvedWarehouseName,expectedDate||null,nextTaxIncluded,nextTaxRate,total,remark||null,id]
    )
    await conn.query('DELETE FROM purchase_order_items WHERE order_id=?', [id])
    if (folded.length) {
      const itemRows = folded.map(item => [
        id, item.productId, item.productCode, item.productName, item.unit, item.entryUnit,
        item.articleNumber || null, item.spec || null, item.color || null,
        item.quantity, item.entryQty, item.conversionRate, item.unitPrice, item.amount, item.remark || null,
      ])
      await conn.query(
        `INSERT INTO purchase_order_items (order_id,product_id,product_code,product_name,unit,entry_unit,article_number,spec,color,quantity,entry_qty,conversion_rate,unit_price,amount,remark) VALUES ?`,
        [itemRows],
      )
    }
    const [cashRows]=await conn.query('SELECT id,product_id,unit,quantity,unit_price,amount FROM purchase_order_items WHERE order_id=? ORDER BY id',[id])
    const basis=purchaseCash.freezeBasis({id,supplier_id:supplierId,warehouse_id:warehouseId,total_amount:total},cashRows)
    await conn.query('UPDATE purchase_orders SET cash_basis=? WHERE id=?',[JSON.stringify(basis),id])
    await commitFulfillment(conn, 'purchase', id, previousDimensions)
  } catch(e){ await conn.rollback(); throw e }
  finally { conn.release() }
  const saved = await findById(id, scopeWarehouseIds)
  // 采购价格参考（P2-3）：以折算后基本单位单价对比历史均价
  const priceWarnings = await getPriceReferenceWarnings(saved.items, pool, { scopeWarehouseIds })
  if (priceWarnings.length) saved.priceWarnings = priceWarnings
  return saved
}

// 短装结案：把「已提交(2)」采购单手动完成（剩余未收量作罢），前提是相关收货订单已全部上架完成（audit_status 随上架完成自动置1）且确有实收入库。
/**
 * 采购单退出有效供应或重建明细前检查：是否存在销售单占用了它的预计到货量。
 *
 * 用户语义：采购单取消/短装时，必须先解除绑定那些「占用了它预计量」的销售单，
 * 否则取消/短装动作被拒（列出来由操作员到销售单处理）。系统不自动改销售单。
 */
async function assertNoActiveSaleBinding(conn, purchaseOrderId, actionLabel, scopeWarehouseIds, canSale) {
  // 依赖检查与锁仍覆盖所有有效绑定。可见性只决定错误消息和明细允许返回哪些销售单。
  const visible = visibleSaleBindings(scopeWarehouseIds, canSale)
  const [bindingRows] = await conn.query(
    `SELECT b.sale_order_id, so.order_no, b.qty AS bound_qty,
            CASE WHEN so.deleted_at IS NULL${visible.sql} THEN 1 ELSE 0 END AS may_show
     FROM sale_order_expected_bindings b JOIN sale_orders so ON so.id=b.sale_order_id
     WHERE b.purchase_order_id=? AND b.released_at IS NULL AND b.qty>0
     ORDER BY b.sale_order_id FOR UPDATE OF b`,
    [...visible.params, purchaseOrderId],
  )
  if (!bindingRows.length) return
  const totals = new Map()
  for (const row of bindingRows) {
    if (Number(row.may_show) !== 1) continue
    const id = Number(row.sale_order_id)
    const current = totals.get(id) || { ...row, bound_qty: 0 }
    current.bound_qty = Math.round((current.bound_qty + Number(row.bound_qty)) * 100) / 100
    totals.set(id, current)
  }
  const binds = [...totals.values()]
  const list = binds.map(b => `${b.order_no}（${Number(b.bound_qty)}）`).join('、')
  throw new AppError(
    `无法${actionLabel}，采购单的预计到货量已被销售单占用。请先由有权人员解除绑定后再操作。${list ? '可查看的销售单有' + list + '。' : ''}`,
    409,
    'BINDING_SALE_DEPENDENCY',
    { saleOrders: binds.map(b => ({ saleOrderId: Number(b.sale_order_id), orderNo: b.order_no, boundQty: Number(b.bound_qty) })) },
  )
}

function inboundWarehouseMismatch() {
  return new AppError('关联收货订单与采购单仓库不一致，请先核对收货来源', 409, 'PURCHASE_INBOUND_WAREHOUSE_MISMATCH')
}

async function closeRemaining(id, operator, scopeWarehouseIds = null, { requestKey, canSale = false } = {}) {
  const conn = await pool.getConnection()
  try {
    await conn.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
    await conn.beginTransaction()
    const row = await lockStatusRow(conn, { table: 'purchase_orders', id, columns: 'id, order_no, status, warehouse_id', entityName: '采购单' })
    assertInScope(scopeWarehouseIds, row.warehouse_id, '采购单')
    const requestState = await beginResourceOperationRequest(conn, { requestKey, action: 'purchase.closeRemaining', userId: operator?.userId ?? null, resourceType: 'purchase_order', resourceId: Number(id) })
    if (requestState.replay) {
      await assertPurchaseCloseReceipt(conn, { status: 'success', resourceType: 'purchase_order', resourceId: Number(id), data: requestState.responseData }, scopeWarehouseIds, { requestedAction: `purchase.closeRemaining.${id}`, matchedAction: requestState.action })
      await conn.rollback()
      return requestState.responseData
    }
    const rule = assertStatusAction('purchase', 'close', row.status)
    await assertNoActiveSaleBinding(conn, id, '结案短装', scopeWarehouseIds, canSale)
    const [[{ pending, wrong_warehouse }]] = await conn.query(
      `SELECT COUNT(DISTINCT CASE WHEN it.audit_status<>1 THEN it.id END) AS pending,
              MAX(CASE WHEN it.warehouse_id=? THEN 0 ELSE 1 END) AS wrong_warehouse
         FROM inbound_task_items iti JOIN inbound_tasks it ON it.id=iti.task_id
        WHERE iti.purchase_order_id=? AND it.deleted_at IS NULL AND it.status<>5`,
      [row.warehouse_id, id],
    )
    if (Number(wrong_warehouse)) throw inboundWarehouseMismatch()
    if (Number(pending) > 0) throw new AppError('存在未全部上架完成的收货订单，请先处理完收货/上架再关闭剩余', 409)
    const [[{ received }]] = await conn.query(
      `SELECT COALESCE(SUM(iti.putaway_qty),0) AS received
         FROM inbound_task_items iti JOIN inbound_tasks it ON it.id=iti.task_id
        WHERE iti.purchase_order_id=? AND it.deleted_at IS NULL AND it.status<>5 AND it.audit_status=1`,
      [id],
    )
    if (Number(received) <= 0) throw new AppError('该采购单尚无已入库数量，不能关闭结案（如需终止请改用取消）', 409)
    // 已持准确PO X，下一事务RC下每条来源语句读当前提交；不反向等待IT/PR锁。
    await recomputePurchasePayable(conn, id, { sourceReadMode: 'current' })
    await compareAndSetStatus(conn, {
      table: 'purchase_orders', id,
      fromStatus: rule.from, toStatus: rule.to, entityName: '采购单',
      extraSet: { closed_reason: 'short_close' },
    })
    const payload = { purchaseOrderId: Number(id), status: Number(rule.to), closedReason: 'short_close' }
    await completeOperationRequest(conn, requestState, { data: payload, message: '已明确结束剩余采购，未收部分不再收货', resourceType: 'purchase_order', resourceId: Number(id) })
    await commitFulfillment(conn, 'purchase', id)
    return payload
  } catch(e){ await conn.rollback(); throw e }
  finally { conn.release() }
}

async function confirm(id, operator, scopeWarehouseIds = null) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const orderRow = await lockStatusRow(conn, { table: 'purchase_orders', id, columns: 'id, status, warehouse_id, total_amount, operator_id', entityName: '采购单' })
    assertInScope(scopeWarehouseIds, orderRow.warehouse_id, '采购单')
    const rule = assertStatusAction('purchase', 'confirm', orderRow.status)
    const itemPrices = await lockOrderUnits(conn, id)
    if (!itemPrices.length) throw new AppError('采购单无明细，无法提交', 400)
    const zeroItems = itemPrices.filter(i => !(Number(i.unit_price) > 0))
    if (zeroItems.length) {
      const names = zeroItems.slice(0, 3).map(i => i.product_name).join('、')
      throw new AppError(
        `存在单价为 0 的明细（${names}${zeroItems.length > 3 ? ` 等 ${zeroItems.length} 项` : ''}），请先补填采购单价后再提交，避免 0 元入账或绕过采购审批`,
        400,
        'PURCHASE_ZERO_PRICE_NOT_ALLOWED',
      )
    }
    // 审计 4.7：提交时按审批阈值计算是否需审批。超阈值单 → 状态 5 待审批
    // （审批通过后才回 2 可建收货）；未超阈值 → 原流程直接进 2。
    const threshold = await getApprovalThreshold(conn)
    const needApproval = threshold > 0 && Number(orderRow.total_amount) > threshold
    const toStatus = needApproval ? 5 : rule.to
    await conn.query(
      'UPDATE purchase_orders SET need_approval=?, approved_by=NULL, approved_by_name=NULL, approved_at=NULL, reject_reason=NULL WHERE id=?',
      [needApproval ? 1 : 0, id],
    )
    await compareAndSetStatus(conn, {
      table: 'purchase_orders',
      id,
      fromStatus: rule.from,
      toStatus,
      entityName: '采购单',
    })
    await commitFulfillment(conn, 'purchase', id)
    return { needApproval, status: toStatus, approved: !needApproval }
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

/** 读取采购审批阈值（sys_settings.purchase_approval_threshold，元；0 表示不启用） */
async function getApprovalThreshold(conn) {
  // 复用锁单连接。按唯一键当前读，避免沿用先前明细查询建立的旧快照。
  const [[row]] = await conn.query(
    "SELECT value FROM sys_settings WHERE key_name='purchase_approval_threshold' LIMIT 1 FOR SHARE",
  )
  const n = Number(row?.value)
  return Number.isFinite(n) && n > 0 ? n : 0
}

// 收货/上架先持收货任务锁，再锁采购单。收货建单持采购单锁后才插入新任务。
async function lockPurchaseAndInboundTasks(conn, id, scopeWarehouseIds) {
  const [[owner]] = await conn.query('SELECT warehouse_id FROM purchase_orders WHERE id=? AND deleted_at IS NULL', [id])
  if (!owner) throw new AppError('采购单不存在', 404)
  assertInScope(scopeWarehouseIds, owner.warehouse_id, '采购单')
  const membersSql = `SELECT DISTINCT i.task_id FROM inbound_task_items i JOIN inbound_tasks t ON t.id=i.task_id
    WHERE i.purchase_order_id=? AND t.deleted_at IS NULL AND t.status<>5 ORDER BY i.task_id`
  const [candidates] = await conn.query(membersSql, [id])
  const ids = candidates.map(row => row.task_id)
  const [taskRows] = ids.length ? await conn.query(
    `SELECT id,task_no,status,submitted_at,warehouse_id FROM inbound_tasks FORCE INDEX (PRIMARY)
      WHERE id IN (?) AND deleted_at IS NULL AND status<>5 ORDER BY id FOR UPDATE`, [ids],
  ) : [[]]
  const orderRow = await lockStatusRow(conn, { table: 'purchase_orders', id, entityName: '采购单' })
  assertInScope(scopeWarehouseIds, orderRow.warehouse_id, '采购单')
  const [current] = await conn.query(membersSql, [id])
  if (current.length !== taskRows.length || current.some((row, index) => Number(row.task_id) !== Number(taskRows[index].id))) {
    throw new AppError('关联收货单已变化，请刷新采购单后重试', 409, 'PURCHASE_INBOUND_TASKS_CHANGED')
  }
  for (const task of taskRows) {
    assertInScope(scopeWarehouseIds, task.warehouse_id, '收货订单')
    if (task.warehouse_id == null || Number(task.warehouse_id) !== Number(orderRow.warehouse_id)) throw inboundWarehouseMismatch()
  }
  return { orderRow, taskRows }
}

async function withdrawConfirm(id, operator, scopeWarehouseIds = null, { canSale = false } = {}) {
  const conn = await pool.getConnection()
  try {
    await conn.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
    await conn.beginTransaction()
    const { orderRow, taskRows } = await lockPurchaseAndInboundTasks(conn, id, scopeWarehouseIds)
    if (taskRows.length) {
      throw new AppError(
        `该采购单已创建收货订单 ${taskRows.map(t => t.task_no).join('、')}，请先取消收货订单后再撤回确认`,
        409,
      )
    }
    const rule = assertStatusAction('purchase', 'withdrawConfirm', orderRow.status)
    await assertNoActiveSaleBinding(conn, id, '撤回采购单', scopeWarehouseIds, canSale)
    await compareAndSetStatus(conn, {
      table: 'purchase_orders',
      id,
      fromStatus: rule.from,
      toStatus: rule.to,
      entityName: '采购单',
    })
    await commitFulfillment(conn, 'purchase', id)
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

/**
 * 采购审批通过（审计 4.7）：待审批(5) → 已提交(2)，可建收货订单。
 * 审批人不能是制单人（一级审批唯一内控，同报销单）；需 purchase.order.approve 权限。
 */
async function approve(id, operator, scopeWarehouseIds = null) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const orderRow = await lockStatusRow(conn, { table: 'purchase_orders', id, columns: 'id, status, warehouse_id, operator_id, order_no', entityName: '采购单' })
    assertInScope(scopeWarehouseIds, orderRow.warehouse_id, '采购单')
    const rule = assertStatusAction('purchase', 'approve', orderRow.status)
    await assertNotSelfApproval(orderRow.operator_id, operator?.userId, '不能审批自己提交的采购单，请由他人审批')
    await lockOrderUnits(conn, id)
    await conn.query(
      'UPDATE purchase_orders SET approved_by=?, approved_by_name=?, approved_at=NOW(), reject_reason=NULL WHERE id=?',
      [operator?.userId ?? null, operator?.realName ?? null, id],
    )
    await compareAndSetStatus(conn, {
      table: 'purchase_orders',
      id,
      fromStatus: rule.from,
      toStatus: rule.to,
      entityName: '采购单',
    })
    await commitFulfillment(conn, 'purchase', id)
    return { id: Number(id), orderNo: orderRow.order_no, status: 2 }
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

/** 采购审批驳回（审计 4.7）：待审批(5) → 草稿(1)，可改后可重新提交。驳回人不能是制单人。 */
async function reject(id, { reason }, operator, scopeWarehouseIds = null, { canSale = false } = {}) {
  if (!String(reason || '').trim()) throw new AppError('请填写驳回原因', 400)
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const orderRow = await lockStatusRow(conn, { table: 'purchase_orders', id, columns: 'id, status, warehouse_id, operator_id, order_no', entityName: '采购单' })
    assertInScope(scopeWarehouseIds, orderRow.warehouse_id, '采购单')
    const rule = assertStatusAction('purchase', 'reject', orderRow.status)
    await assertNoActiveSaleBinding(conn, id, '驳回采购单', scopeWarehouseIds, canSale)
    await assertNotSelfApproval(orderRow.operator_id, operator?.userId, '不能驳回自己提交的采购单')
    await conn.query(
      'UPDATE purchase_orders SET approved_by=?, approved_by_name=?, approved_at=NOW(), reject_reason=? WHERE id=?',
      [operator?.userId ?? null, operator?.realName ?? null, String(reason).trim(), id],
    )
    await compareAndSetStatus(conn, {
      table: 'purchase_orders',
      id,
      fromStatus: rule.from,
      toStatus: rule.to,
      entityName: '采购单',
    })
    await commitFulfillment(conn, 'purchase', id)
    return { id: Number(id), orderNo: orderRow.order_no, status: 1 }
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

async function cancel(id, operator, scopeWarehouseIds = null, { canSale = false } = {}) {
  const conn = await pool.getConnection()
  try {
    await conn.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
    await conn.beginTransaction()
    const { orderRow, taskRows } = await lockPurchaseAndInboundTasks(conn, id, scopeWarehouseIds)
    const cancelRule = assertStatusAction('purchase', 'cancel', orderRow.status)
    await assertNoActiveSaleBinding(conn, id, '取消采购单', scopeWarehouseIds, canSale)

    // 本采购单在收货单里已产生实际收货（即便是混单场景），不能随取消动作静默消失，必须先走收货流程处理
    for (const taskRow of taskRows) {
      const [[{ received }]] = await conn.query(
        `SELECT COALESCE(SUM(received_qty), 0) AS received
         FROM inbound_task_items
         WHERE task_id = ? AND purchase_order_id = ?`,
        [taskRow.id, id],
      )
      if (Number(received) > 0) {
        throw new AppError(`采购单在收货订单 ${taskRow.task_no} 中已产生实际收货，请先处理收货流程`, 409)
      }
      if (taskRow.submitted_at) throw new AppError('收货单已提交，无法随采购取消移除明细', 409)
      assertStatusAction('inboundTask', 'cancel', taskRow.status)
    }

    // 校验通过：本采购单在这些收货单里都还没实际收货，安全移出对应明细；
    // 收货单因此变空则整单级联取消（等同混单前的行为），否则保留收货单继续处理其余采购单的明细
    for (const taskRow of taskRows) {
      const [[{ remain }]] = await conn.query(
        'SELECT COUNT(*) AS remain FROM inbound_task_items WHERE task_id = ? AND NOT (purchase_order_id <=> ?)',
        [taskRow.id, id],
      )
      await conn.query(
        'DELETE FROM inbound_task_items WHERE task_id = ? AND purchase_order_id = ?',
        [taskRow.id, id],
      )
      if (Number(remain) === 0) {
        await compareAndSetStatus(conn, {
          table: 'inbound_tasks',
          id: Number(taskRow.id),
          fromStatus: 1,
          toStatus: 5,
          entityName: '收货订单',
        })
        await appendInboundEvent(
          conn,
          Number(taskRow.id),
          'cancelled_by_purchase',
          '采购单取消同步取消收货订单',
          `因采购单 ${orderRow.order_no} 已取消，收货订单 ${taskRow.task_no} 自动取消`,
          operator,
          { purchaseOrderId: id, purchaseOrderNo: orderRow.order_no },
        )
      } else {
        const [remainingSources] = await conn.query(
          `SELECT DISTINCT purchase_order_id, purchase_order_no
             FROM inbound_task_items
            WHERE task_id = ? AND purchase_order_id IS NOT NULL
            ORDER BY purchase_order_id ASC`,
          [taskRow.id],
        )
        const nextPoId = remainingSources.length === 1 ? Number(remainingSources[0].purchase_order_id) : null
        const nextPoNo = remainingSources.length === 1
          ? remainingSources[0].purchase_order_no
          : (remainingSources.length > 1 ? `${remainingSources.length} 单混合` : null)
        await conn.query(
          'UPDATE inbound_tasks SET purchase_order_id=?, purchase_order_no=?, lock_version=lock_version+1 WHERE id=?',
          [nextPoId, nextPoNo, taskRow.id],
        )
        await appendInboundEvent(
          conn,
          Number(taskRow.id),
          'items_removed_by_purchase_cancel',
          '采购单取消移出关联明细',
          `因采购单 ${orderRow.order_no} 已取消，已从收货订单 ${taskRow.task_no} 中移出其未收货明细`,
          operator,
          { purchaseOrderId: id, purchaseOrderNo: orderRow.order_no },
        )
      }
    }

    await compareAndSetStatus(conn, {
      table: 'purchase_orders',
      id,
      fromStatus: cancelRule.from,
      toStatus: cancelRule.to,
      entityName: '采购单',
    })

    // 若草稿采购单由采购计划转入，取消后自动释放原计划明细（2→1 待处理），使采购员可重新转单
    if (Number(orderRow.status) === 1) {
      const [planItems] = await conn.query(
        'SELECT id, plan_id FROM procurement_plan_items WHERE purchase_order_id = ? FOR UPDATE',
        [id],
      )
      if (planItems.length) {
        const planIds = [...new Set(planItems.map(i => Number(i.plan_id)))]
        await conn.query(
          'UPDATE procurement_plan_items SET status = 1, purchase_order_id = NULL WHERE purchase_order_id = ?',
          [id],
        )
        for (const planId of planIds) {
          const [[planRow]] = await conn.query('SELECT id, status FROM procurement_plans WHERE id = ? FOR UPDATE', [planId])
          if (!planRow || Number(planRow.status) === 4) continue
          const [[cnt]] = await conn.query(
            'SELECT SUM(CASE WHEN status = 2 THEN 1 ELSE 0 END) AS converted_cnt FROM procurement_plan_items WHERE plan_id = ?',
            [planId],
          )
          const nextPlanStatus = Number(cnt?.converted_cnt || 0) > 0 ? 2 : 1
          if (nextPlanStatus !== Number(planRow.status)) {
            await conn.query('UPDATE procurement_plans SET status = ? WHERE id = ?', [nextPlanStatus, planId])
          }
        }
      }
    }

    await commitFulfillment(conn, 'purchase', id)
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

/** 非财务事实变更：允许已提交(2)采购单更新预计到货日，统一同步交期承诺表与履约日志，闭合延期提醒并刷新下游销售预计交期。 */
async function updateExpectedDate(id, expectedDate, operator, scopeWarehouseIds = null, { reason = '', requestKey } = {}) {
  const { beginOrderChange } = require('../document-activity/order-change-receipt')
  const { dateOnly } = require('../fulfillment/fulfillment.rules')
  const { event: recordFulfillmentEvent } = require('../fulfillment/fulfillment.events')
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const row = await lockStatusRow(conn, { table: 'purchase_orders', id, columns: 'id, status, warehouse_id, expected_date', entityName: '采购单' })
    assertInScope(scopeWarehouseIds, row.warehouse_id, '采购单')
    const date = dateOnly(expectedDate)
    const reasonText = String(reason || '').trim()
    const request = await beginOrderChange(conn, {
      requestKey, action: `purchase.expectedDate:${Number(id)}`, userId: operator?.userId,
      payload: { expectedDate: date, reason: reasonText },
    })
    if (request.replay) {
      await conn.rollback()
      return request.responseData
    }
    if (Number(row.status) !== 2) {
      throw new AppError('只有已提交状态的采购单支持直接调整预计到货日', 400)
    }
    const [[previous]] = await conn.query(
      "SELECT promised_date, original_date, processing_days FROM order_delivery_commitments WHERE document_type='purchase' AND document_id=? AND item_id=0 FOR UPDATE",
      [id],
    )
    const before = dateOnly(row.expected_date)
    const original = dateOnly(previous?.original_date) || before || date
    await conn.query(
      `INSERT INTO order_delivery_commitments(document_type,document_id,item_id,promised_date,original_date,processing_days)
       VALUES('purchase',?,0,?,?,?)
       ON DUPLICATE KEY UPDATE promised_date=VALUES(promised_date),original_date=COALESCE(original_date,VALUES(original_date))`,
      [id, date, original, previous?.processing_days ?? null],
    )
    await conn.query('UPDATE purchase_orders SET expected_date = ? WHERE id = ?', [date, id])
    await recordFulfillmentEvent(
      conn, 'purchase', id, '更新采购预计到货日期',
      `整单：${before || '未设置'} → ${date || '未设置'}${reasonText ? `；${reasonText}` : ''}`,
      operator,
    )
    const data = { id: Number(id), expectedDate: date }
    await completeOperationRequest(conn, request, { data, resourceType: 'purchase_order', resourceId: id })
    await commitFulfillment(conn, 'purchase', id)
    return data
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

module.exports = { findAll, findById, create, createWithinTransaction, update, confirm, withdrawConfirm, approve, reject, cancel, closeRemaining, updateExpectedDate }
