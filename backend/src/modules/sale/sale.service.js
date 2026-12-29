const { creditBalance } = require('../../utils/creditAmounts')
const { autoAssignAfterCommit } = require('../warehouse-tasks/warehouse-tasks.sorting-bin')
const { financialTarget, assertLegacyCut } = require('./sale.commercial-financial')
const {cashNumber,sumCashCents,storedCashCents,ratioCents}=require('../../utils/cashMoney')
const handlingGuards = require('../disposal/disposal.handling.target-guards')
const commercialDispatch = require('./sale.commercial-dispatch')
const commercialStore = require('./sale.commercial-store')
const commercialResolver = require('./sale.commercial-resolver')
const { commitFulfillment, notifyFulfillment, captureDimensions } = require('../fulfillment/fulfillment.refresh')
const { normalizeProduct } = require('../logistics/shipping-products')
const { snapshotItemCommitments, restoreItemCommitments } = require('../fulfillment/fulfillment.sale-items')
const { loadSalePresentation } = require('./sale.presentation')
const { insertSaleItems } = require('./sale.items')
const { appendSaleEvent } = require('./sale.events')
const { fmt } = require('./sale.format')
const { beijingTodayYmd } = require('../../utils/backendTime')
const { syncPickingByWarehouseTaskWithinTransaction } = require('./sale.picking-sync')
const { releaseBatches, canSupplementRelease } = require('./sale.release-batches')
const { pool } = require('../../config/db')
const { scopeFilter, assertInScope } = require('../../utils/warehouseScope')
const { normalizePagination } = require('../../utils/pagination')
const AppError = require('../../utils/AppError')
const { reserve, releaseByRef, partialReleaseByProduct } = require('../../engine/reservationEngine')
const { getStockProjection, lockStockDimensions } = require('../../engine/containerEngine')
const { assertOutboundPhysicalAvailable } = require('../../engine/inventoryEngine')
const { lockExpectedPurchaseOrders, rebindExpectedBindingWithinTx } = require('../../utils/expectedStock')
const { getAvailabilityByProducts } = require('../inventory/inventory.service')
const { generateDailyCode } = require('../../utils/codeGenerator')
const { round2 } = require('../../utils/unitConversion')  // 金额仍保留原精度
const { normalizeFixedSaleItems, originalSaleItems, legacyPreviewGroups, splitPriceOrigin } = require('./sale.shipping-quantity')
const { withReadSnapshot } = require('../../utils/readSnapshot')
const { assertQtyPrecision } = require('../../utils/qtyPrecision')  // 商品级数量精度开关（迁移 254）
const { lockStatusRow, compareAndSetStatus } = require('../../utils/statusTransition')
const { getSaleCreditExposure } = require('../../utils/creditExposure')
const { frozenAmountColumns, frozenAmountJoin, viewFrozenAmounts } = require('./sale.frozen-amounts')
const creditOverrideSvc = require('../credit-overrides/credit-overrides.service')
const { assertCreditWithinLimit } = require('./sale.credit')
const { assertStatusAction } = require('../../constants/documentStatusRules')
const { SALE_STATUS, SALE_STATUS_NAME } = require('../../constants/saleOrderStatus')
const { SETTLEMENT_TYPE } = require('../../constants/settlementType')
const { WT_STATUS_TERMINAL } = require('../../constants/warehouseTaskStatus')
const { beginOperationRequest, beginCreationOperationRequest, completeOperationRequest, creationFingerprint } = require('../../utils/operationRequest')
const {
  getNetOrderAmount,
  calculateDiscountApplied,
  remainingSaleQty,
  selectDispatchRows,
  assertDiscountWithinTotal,
  saleOperationAction,
} = require('./sale.contracts')

const { editFingerprint, assertEditBaseline } = require('./sale.edit-baseline')
const { appendChangeAudit, captureSaleSnapshot, assertChangeRequest, bindChangeRequest, normalizeReason } = require('../document-activity/document-change-audit')

const operationAction = (action,id,order) => order.commercial_model === 'kit-v1' ? `sale.${action}.${Number(id)}` : saleOperationAction(action,id)

// sale_orders.task_id 保存最近创建的任务，供列表快速展示当前履约状态；分仓或分批时
// 一个销售单可关联多个 warehouse_tasks，详情与业务判断必须按 sale_order_id 查询完整任务集。
const latestWarehouseTaskJoin = `
  LEFT JOIN warehouse_tasks wt_by_id ON wt_by_id.id = so.task_id AND wt_by_id.deleted_at IS NULL
`

const warehouseTaskProjection = `
  (SELECT COUNT(*) FROM warehouse_tasks wt_count WHERE wt_count.sale_order_id=so.id AND wt_count.deleted_at IS NULL) AS execution_task_count,
  (SELECT COUNT(*) FROM sale_order_items si_count WHERE si_count.order_id=so.id AND (si_count.dispatched_qty <> si_count.quantity OR si_count.reserved_qty <> si_count.quantity)) AS incomplete_dispatch_count,
  wt_by_id.id AS warehouse_task_id,
  wt_by_id.task_no AS warehouse_task_no,
  wt_by_id.status AS warehouse_task_status,
  wt_by_id.cancel_requested_at AS warehouse_task_cancel_requested_at,
  wt_by_id.adjustment_requested_at AS warehouse_task_adjustment_requested_at
`

// 单据详情发货进度汇总（按单号下推过滤，避免全表 GROUP BY 派生表扫描）
const singleOrderItemAggJoin = `
  LEFT JOIN (
    SELECT order_id,
           SUM(quantity) AS ordered_total_qty,
           SUM(shipped_qty) AS shipped_total_qty,
           COUNT(DISTINCT warehouse_id) AS warehouse_count,
           SUM(CASE WHEN dispatched_qty < LEAST(reserved_qty, quantity) THEN 1 ELSE 0 END) AS undispatched_count,
           SUM(CASE WHEN reserved_qty < quantity THEN 1 ELSE 0 END) AS unreserved_count
    FROM sale_order_items
    WHERE order_id = ?
    GROUP BY order_id
  ) soi_agg ON soi_agg.order_id = so.id
`
const itemAggProjection = `
  soi_agg.ordered_total_qty, soi_agg.shipped_total_qty, soi_agg.warehouse_count,
  soi_agg.undispatched_count, soi_agg.unreserved_count
`

// 回款信息（不改订单状态机，独立于订单状态展示）：payment_records type=2（应收）。
// 结算方式读「应收快照优先、回退客户主数据」——未出库订单还没有应收记录，只能靠
// 客户主数据的 settlement_type 区分现结/月结（COALESCE 默认月结，与 normalizeSettlementType 一致）。
const paymentJoin = `
  LEFT JOIN payment_records pr_recv ON pr_recv.type = 2 AND pr_recv.order_id = so.id
  LEFT JOIN sale_customers cust ON cust.id = so.customer_id AND cust.deleted_at IS NULL
`
const paymentProjection = `
  pr_recv.status AS receivable_status,
  CASE
    WHEN pr_recv.due_date IS NOT NULL THEN pr_recv.due_date
    WHEN COALESCE(pr_recv.settlement_type, cust.settlement_type, 2) = ${SETTLEMENT_TYPE.CASH} THEN DATE(so.created_at)
    ELSE NULL
  END AS receivable_due_date,
  pr_recv.balance AS receivable_balance,
  COALESCE(pr_recv.settlement_type, cust.settlement_type, 2) AS receivable_settlement_type
`

const genOrderNo = conn => generateDailyCode(conn, 'SO', 'sale_orders', 'order_no')

// 拒绝同一 (商品, 发货仓库) 的重复明细行：出库时 warehouse_task_items↔sale_order_items 的
// JOIN 会因重复行放大成 N 倍，assertNoShipItemFanout 永久 409 卡死出库（扫描 low-8）。
function assertNoDuplicateSaleItemLines(items, fallbackWarehouseId) {
  const seen = new Set()
  for (const it of items) {
    const whId = it.warehouseId ? Number(it.warehouseId) : Number(fallbackWarehouseId)
    const key = `${Number(it.productId)}:${whId}`
    if (seen.has(key)) {
      throw new AppError('同一商品在同一发货仓库出现了重复明细行，请合并为一行后再提交', 400)
    }
    seen.add(key)
  }
}

async function hydrateSaleInput(conn, { customerId, warehouseId, carrierId = null, shippingProduct = null, items, scopeWarehouseIds }, { lockDraftMasters = false } = {}) {
  assertInScope(scopeWarehouseIds, warehouseId, '销售单')
  // 建单和草稿编辑用当前读，直到保存结束才允许并发停用。执行期改单另有授信排他锁，不能在此提前取得客户共享锁。
  const draftLock = lockDraftMasters ? ' FOR SHARE' : ''
  const [[customer]] = await conn.query(
    'SELECT id, name, is_active FROM sale_customers WHERE id=? AND deleted_at IS NULL' + draftLock,
    [customerId],
  )
  if (!customer) throw new AppError('客户不存在', 404)
  if (!customer.is_active) throw new AppError('该客户已停用，无法保存销售单', 400)

  const warehouseIds = [...new Set([warehouseId, ...items.map(item => item.warehouseId || warehouseId)].map(Number))]
  const [warehouses] = await conn.query(
    'SELECT id, name, is_active FROM inventory_warehouses WHERE id IN (?) AND deleted_at IS NULL' + (lockDraftMasters ? ' ORDER BY id FOR SHARE' : ''),
    [warehouseIds],
  )
  const warehouseById = new Map(warehouses.map(row => [Number(row.id), row]))
  for (const id of warehouseIds) {
    assertInScope(scopeWarehouseIds, id, '销售单')
    const warehouse = warehouseById.get(id)
    if (!warehouse) throw new AppError(`仓库 ${id} 不存在`, 404)
    if (!warehouse.is_active) throw new AppError(`仓库「${warehouse.name}」已停用，无法保存销售单`, 400)
  }

  const productIds = [...new Set(items.map(item => Number(item.productId)))]
  const [products] = await conn.query(
    `SELECT id, code, name, unit, article_number, spec, color, cost_price, allow_decimal_qty, is_active
       FROM product_items WHERE id IN (?) AND deleted_at IS NULL ORDER BY id FOR SHARE`,
    [productIds],
  )
  const productById = new Map(products.map(row => [Number(row.id), row]))
  let carrier = null
  let product = null
  if (carrierId != null) {
    const [[carrierRow]] = await conn.query(
      'SELECT id, name, is_active, platform_code, shipping_product FROM carriers WHERE id = ? AND deleted_at IS NULL' + draftLock,
      [Number(carrierId)],
    )
    if (!carrierRow) throw new AppError('承运商不存在', 404)
    if (!carrierRow.is_active) throw new AppError(`承运商「${carrierRow.name}」已停用，无法保存销售单`, 400)
    carrier = carrierRow.name
    product = normalizeProduct(carrierRow.platform_code, shippingProduct || carrierRow.shipping_product)
  }
  const hydratedItems = items.map(item => {
    const product = productById.get(Number(item.productId))
    if (!product) throw new AppError(`商品 ${item.productId} 不存在`, 404)
    if (!product.is_active) throw new AppError(`商品「${product.name}」已停用，无法保存销售单`, 400)
    const itemWarehouseId = Number(item.warehouseId || warehouseId)
    return {
      ...item,
      productCode: product.code,
      productName: product.name,
      articleNumber: product.article_number || null,
      spec: product.spec || null,
      color: product.color || null,
      unit: product.unit,
      costPrice: Number(product.cost_price) || 0,
      allowDecimalQtySnapshot: product.allow_decimal_qty == null || Number(product.allow_decimal_qty) === 1 ? 1 : 0,
      warehouseId: itemWarehouseId,
      warehouseName: warehouseById.get(itemWarehouseId).name,
    }
  })
  return {
    customerName: customer.name,
    warehouseName: warehouseById.get(Number(warehouseId)).name,
    carrier,
    shippingProduct: product,
    items: hydratedItems,
  }
}

async function recordSaleChange(conn, { orderRow, before, operator, changeReason, requestState, requestFingerprint, commercial, saleEventId, phase, ...context }) {
  const after = await captureSaleSnapshot(conn, orderRow.id, { ...orderRow, commercial_model: commercial ? 'kit-v1' : orderRow.commercial_model })
  return appendChangeAudit(conn, { documentType: 'sale', documentId: orderRow.id, title: phase === 'draft_edit' ? '编辑订单' : phase === 'cancellation_requested' ? '取消 / 关闭未发' : '修改明细', operator, reason: changeReason, before, after, requestState, context: { phase, requestFingerprint, saleEventId, warehouseId: orderRow.warehouse_id, warehouseTaskId: orderRow.task_id || null, ...context } })
}

async function buildPricingEvents(conn, saleOrderId, items, operator) {
  for (const item of items) {
    const costPrice = Number(item.costPrice ?? 0)
    const resolvedPrice = item.resolvedPrice != null ? Number(item.resolvedPrice) : null
    const unitPrice = Number(item.unitPrice || 0)
    if (item.priceSource === 'manual') {
      const parts = [`${item.productName} 单价手工改为 ¥${unitPrice.toFixed(2)}`]
      if (resolvedPrice != null) parts.push(`等级价参考 ¥${resolvedPrice.toFixed(2)}`)
      await appendSaleEvent(conn, saleOrderId, 'pricing_override', '手工改价', parts.join('，'), operator, {
        productId: item.productId,
        productName: item.productName,
        unitPrice,
        resolvedPrice,
        resolvedPriceLevel: item.resolvedPriceLevel || null,
      })
    }
    if (costPrice > 0 && unitPrice < costPrice) {
      await appendSaleEvent(
        conn,
        saleOrderId,
        'below_cost',
        '低于进价销售预警',
        `${item.productName} 销售价 ¥${unitPrice.toFixed(2)} 低于当前进价 ¥${costPrice.toFixed(2)}`,
        operator,
        { productId: item.productId, productName: item.productName, unitPrice, costPrice },
      )
    }
  }
}

// Compatibility DTO for internal callers of the existing sale service.
async function syncShippedByWarehouseTaskWithinTransaction(conn, id, options) {
  const { orderRow, status } = await require('./sale.shipment-command').recordShippedWarehouseTask(conn, id, options)
  return { ...fmt(orderRow), status, statusName: SALE_STATUS_NAME[status] }
}

async function findAll({ page=1, pageSize=20, keyword='', status=null, productId=null, customerId=null, warehouseId=null, startDate=null, endDate=null, remark=null, operatorId=null, scopeWarehouseIds=null, focus=null }) {
  const { page: currentPage, pageSize: ps, offset } = normalizePagination({ page, pageSize })
  const params = []
  let where = 'so.deleted_at IS NULL'
  if (keyword) {
    const like = `%${keyword}%`
    where += ' AND (so.order_no LIKE ? OR so.customer_name LIKE ?)'
    params.push(like, like)
  }
  if (productId) {
    where += ' AND EXISTS (SELECT 1 FROM sale_order_items soi WHERE soi.order_id = so.id AND soi.product_id = ?)'
    params.push(productId)
  }
  if (customerId) {
    where += ' AND so.customer_id=?'
    params.push(customerId)
  }
  if (warehouseId) {
    where += ' AND so.warehouse_id=?'
    params.push(warehouseId)
  }
  if (startDate) {
    // 用半开区间保留 created_at 的索引范围查询。
    where += ' AND so.created_at >= ?'
    params.push(`${startDate} 00:00:00`)
  }
  if (endDate) {
    where += ' AND so.created_at < DATE_ADD(?, INTERVAL 1 DAY)'
    params.push(endDate)
  }
  if (remark) {
    where += ' AND so.remark LIKE ?'
    params.push(`%${remark}%`)
  }
  if (operatorId) {
    where += ' AND so.operator_id=?'
    params.push(operatorId)
  }
  const scope = scopeFilter(scopeWarehouseIds, 'so.warehouse_id')
  where += scope.sql
  params.push(...scope.params)
  if (Array.isArray(scopeWarehouseIds) && scopeWarehouseIds.length) {
    where += ' AND NOT EXISTS (SELECT 1 FROM sale_order_items soi_scope WHERE soi_scope.order_id=so.id AND soi_scope.warehouse_id NOT IN (?))'
    params.push(scopeWarehouseIds)
  }
  const { pendingWhere, orderSql } = require('./sale.list-order').saleListOrder(focus, 'so')
  where += pendingWhere

  // 状态分布用于状态栏，按基础条件统计；当前选定状态只用于列表和分页总数。
  const [statusRows] = await pool.query(
    `SELECT so.status, COUNT(*) AS count FROM sale_orders so WHERE ${where} GROUP BY so.status`, params,
  )
  const statusCounts = Object.fromEntries(statusRows.map(r => [String(r.status), Number(r.count)]))
  const filteredWhere = status ? `${where} AND so.status=?` : where
  const filteredParams = status ? [...params, status] : params
  // 所有筛选和排序只依赖订单及其 EXISTS 子查询。先分页取 ID，再在同一条 SQL 内
  // 回表关联唯一的快照、最近任务、应收和客户，避免全量宽行参与排序。
  // 派生表的顺序不保证传到外层，须按同一规则重排本页。明细仍按本页 ID 批量聚合。
  const [pageRows] = await pool.query(
    `SELECT so.*, ${warehouseTaskProjection}, ${paymentProjection}, ${frozenAmountColumns()}
     FROM (
       SELECT so.id FROM sale_orders so
       WHERE ${filteredWhere}
       ORDER BY ${orderSql} LIMIT ? OFFSET ?
     ) page_ids
     INNER JOIN sale_orders so ON so.id = page_ids.id
     ${frozenAmountJoin()}
     ${latestWarehouseTaskJoin}
     ${paymentJoin}
     ORDER BY ${orderSql}`,
    [...filteredParams, ps, offset],
  )
  const pageIds = pageRows.map(r => r.id)
  const aggMap = new Map()
  if (pageIds.length) {
    const [aggRows] = await pool.query(
      `SELECT order_id,
              SUM(quantity) AS ordered_total_qty,
              SUM(shipped_qty) AS shipped_total_qty,
              COUNT(DISTINCT warehouse_id) AS warehouse_count,
              SUM(CASE WHEN dispatched_qty < LEAST(reserved_qty, quantity) THEN 1 ELSE 0 END) AS undispatched_count,
              SUM(CASE WHEN reserved_qty < quantity THEN 1 ELSE 0 END) AS unreserved_count
       FROM sale_order_items WHERE order_id IN (?) GROUP BY order_id`,
      [pageIds],
    )
    for (const a of aggRows) aggMap.set(Number(a.order_id), a)
  }
  const rows = pageRows.map(r => ({ ...r, ...(aggMap.get(r.id) || {}) }))
  const [[{total}]] = await pool.query(`SELECT COUNT(*) AS total FROM sale_orders so WHERE ${filteredWhere}`, filteredParams)
  const presentation = await loadSalePresentation(pool, pageIds)
  return { list:rows.map(r => ({ ...fmt(r), ...viewFrozenAmounts(r), ...presentation.get(Number(r.id)) })), statusCounts, pagination: { page: currentPage, pageSize: ps, total } }
}

async function findById(id, scopeWarehouseIds = null, closurePermissions = null) {
  return require('./sale.detail-query').findSaleById(id, scopeWarehouseIds, closurePermissions, {
    fmt,
    warehouseTaskProjection,
    itemAggProjection,
    paymentProjection,
    latestWarehouseTaskJoin,
    singleOrderItemAggJoin,
    paymentJoin,
  })
}

async function create({ customerId, warehouseId, shipDate, remark, isUrgent = false,
  carrierId, carrier, freightType, shippingProduct, receiverName, receiverPhone, receiverAddress, items, operator, requestKey, discountAmount, scopeWarehouseIds = null, commercialModel, commercialGroups, repeatCreate = false, disposalSource, disposalSourceAuthorized = false }) {
  if (disposalSource !== undefined && (commercialModel !== undefined || commercialGroups !== undefined || repeatCreate)) throw new AppError('处理来源不支持套单或重复开单组合', 400, 'DISPOSAL_HANDLING_INPUT_INVALID')
  commercialStore.assertRequestKey(commercialModel,requestKey)
  const conn = await pool.getConnection()
  let requestState = null, commitStarted = false
  try {
    await conn.beginTransaction()
    assertInScope(scopeWarehouseIds,warehouseId,'销售单')
    for (const g of commercialGroups || []) assertInScope(scopeWarehouseIds,g.warehouseId || warehouseId,'销售单')
    // 创建类动作没有既有单据 ID 可绑，用**载荷指纹**充当作用域（2026-09-18 审计 [6] 收尾）：
    // 同一次创建的重试仍幂等，而把同一个键误用到另一次内容不同的创建上时不会再回放上一单的结果。
    const creationPayload = { customerId, warehouseId, ...(shipDate !== undefined ? { shipDate } : {}), remark, ...(isUrgent ? { isUrgent: true } : {}), carrierId, carrier, freightType, shippingProduct, receiverName, receiverPhone, receiverAddress, items, discountAmount, commercialModel, commercialGroups,
      ...(disposalSource !== undefined ? { disposalSource } : {}) }
    // Opt-in only: no source does not load/query the new domain or add fingerprint fields.
    const handling = disposalSource !== undefined ? require('../disposal/disposal.handling.targets') : null
    const handlingContext = handling ? await handling.prepare(conn, { reference: disposalSource, type: 'sale_order', authorized: disposalSourceAuthorized, payload: creationPayload, requestKey, operator, scopeWarehouseIds }) : null
    if (handlingContext?.response) { await conn.rollback(); return handlingContext.response }
    requestState = await beginCreationOperationRequest(conn, {
      requestKey,
      action: 'sale.create',
      userId: operator?.userId ?? null,
      payload: creationPayload,
    })
    if (requestState.replay) {
      if (handling) throw new AppError('原通用结果缺少永久来源关联，请人工核对', 409, 'DISPOSAL_HANDLING_RECEIPT_INVALID')
      const replayCode = commercialModel === 'kit-v1' ? 'SALE_COMMERCIAL_SOURCE_INVALID' : 'SALE_CREATE_RECEIPT_INVALID'
      const [[receipt]] = await conn.query('SELECT resource_type,resource_id FROM operation_requests WHERE id=? FOR SHARE', [requestState.id])
      const resourceId = Number(receipt?.resource_id)
      if (receipt?.resource_type !== 'sale_order' || !Number.isSafeInteger(resourceId) || resourceId <= 0 || resourceId !== Number(requestState.responseData?.id)) {
        throw new AppError('原创建结果缺少销售单记录，请联系管理员核对', 409, replayCode)
      }
      const [[saved]] = await conn.query('SELECT id,warehouse_id,commercial_model FROM sale_orders WHERE id=? FOR SHARE', [resourceId])
      if (!saved || (commercialModel === 'kit-v1' && saved.commercial_model !== 'kit-v1')) {
        throw new AppError('原创建结果与销售单记录不一致，请联系管理员核对', 409, replayCode)
      }
      assertInScope(scopeWarehouseIds, saved.warehouse_id, '销售单')
      const [authRows] = await conn.query('SELECT warehouse_id FROM sale_order_items WHERE order_id=? FOR SHARE', [resourceId])
      for (const row of authRows) assertInScope(scopeWarehouseIds, row.warehouse_id ?? saved.warehouse_id, '销售单')
      await conn.rollback()
      return requestState.responseData
    }
    const commercial = commercialModel === 'kit-v1' ? await commercialResolver.resolve(conn,{customerId,warehouseId,commercialGroups,scopeWarehouseIds}) : null
    if (commercial) items=commercial.items
    const hydrated = await hydrateSaleInput(conn, { customerId, warehouseId, carrierId, shippingProduct, items, scopeWarehouseIds }, { lockDraftMasters: true })
    const customerName = hydrated.customerName
    const warehouseName = hydrated.warehouseName
    carrier = hydrated.carrier
    shippingProduct = hydrated.shippingProduct
    items = hydrated.items
    assertNoDuplicateSaleItemLines(items, warehouseId)
    const orderNo = await genOrderNo(conn)
    const folded = commercial ? commercial.items : normalizeFixedSaleItems(items)   // 新销售固定单位；未变旧行仅保留原事实
    if (handling) await handling.validateItems(conn, handlingContext, folded, warehouseId)
    const total = commercial ? commercial.total : cashNumber(sumCashCents(folded.map(i=>i.amount)))
    const discount = Math.max(0, Number(discountAmount) || 0)
    assertDiscountWithinTotal(discount, total)
    const resolvedShipDate = shipDate === undefined ? beijingTodayYmd() : (shipDate || null)
    const [r] = await conn.query(
      `INSERT INTO sale_orders (order_no,customer_id,customer_name,warehouse_id,warehouse_name,sale_date,ship_date,total_amount,discount_amount,is_urgent,remark,carrier_id,carrier,freight_type,receiver_name,receiver_phone,receiver_address,shipping_product,operator_id,operator_name,cash_policy) VALUES (?,?,?,?,?,CURDATE(),?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [orderNo,customerId,customerName,warehouseId,warehouseName,resolvedShipDate,total,discount,isUrgent ? 1 : 0,remark||null,carrierId||null,carrier||null,freightType||null,receiverName||null,receiverPhone||null,receiverAddress||null,shippingProduct,operator.userId,operator.realName,'cash-cents-v1']
    )
    const orderId = r.insertId
    if (commercial) await commercialStore.save(conn,orderId,1,commercial)
    else await insertSaleItems(conn, orderId, warehouseId, warehouseName, folded)
    await appendSaleEvent(conn, orderId, 'created', '创建订单', `共 ${items.length} 条明细`, operator)
    if (!commercial) await buildPricingEvents(conn, orderId, folded, operator)   // folded：单价已折成每基本单位价，与基本单位进价可比
    const result = { id:orderId, orderNo }
    if (handling) await handling.complete(conn, handlingContext, result)
    await completeOperationRequest(conn, requestState, {
      data: result,
      message: '创建成功',
      resourceType: 'sale_order',
      resourceId: orderId,
    })
    commitStarted = true
    await commitFulfillment(conn, 'sale', orderId)
    return result
  } catch(e){
    await conn.rollback()
    // 只给重复开单首发的已回滚事务修正出口；回放、pending及提交阶段未知不得解冻原请求。
    if (repeatCreate && requestState?.enabled && requestState.id && !requestState.replay && !commitStarted && e instanceof AppError && e.statusCode >= 400 && e.statusCode < 500) {
      e.data = { ...e.data, saleCreateNotExecuted: true }
    }
    throw e
  }
  finally { conn.release() }
}

// 编辑草稿：仅在 status=1（草稿）时允许，整体替换明细行
async function update(id, { customerId, warehouseId, shipDate, remark, isUrgent,
  carrierId, carrier, freightType, shippingProduct, receiverName, receiverPhone, receiverAddress, items, operator, scopeWarehouseIds = null, discountAmount, requestKey = null, commercialModel, commercialGroups, expectedRevision, expectedEditFingerprint, changeReason }) {
  normalizeReason(changeReason)
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const orderRow = await lockStatusRow(conn, { table: 'sale_orders', id, columns: 'id, status, is_urgent, ship_date, warehouse_id, commercial_model, commercial_revision, disposal_handling_link_id', entityName: '销售单' })
    assertInScope(scopeWarehouseIds, orderRow.warehouse_id, '销售单')
    const handlingLink = await handlingGuards.readLink(conn, orderRow, 'sale_order', scopeWarehouseIds)
    commercialStore.assertModel(orderRow,{commercialModel,expectedRevision,expectedEditFingerprint},{allowEdit:true})
    commercialStore.assertRequestKey(commercialModel || orderRow.commercial_model,requestKey)
    if (Array.isArray(scopeWarehouseIds)) {
      const [authRows] = await conn.query('SELECT warehouse_id FROM sale_order_items WHERE order_id=? FOR SHARE', [id])
      for (const row of authRows) assertInScope(scopeWarehouseIds, row.warehouse_id ?? orderRow.warehouse_id, '销售单')
    }
    for (const g of commercialGroups || []) assertInScope(scopeWarehouseIds,g.warehouseId || warehouseId,'销售单')
    const action = operationAction('update', id, { ...orderRow, commercial_model: commercialModel || orderRow.commercial_model })
    const payload = { customerId, warehouseId, ...(shipDate !== undefined ? { shipDate } : {}), remark, ...(isUrgent !== undefined ? { isUrgent } : {}), carrierId, carrier, freightType, shippingProduct, receiverName, receiverPhone, receiverAddress, items, discountAmount, commercialModel, commercialGroups, ...(expectedEditFingerprint ? { expectedEditFingerprint } : {}), ...(changeReason !== undefined ? { changeReason } : {}) }
    const requestFingerprint = await assertChangeRequest(conn, { requestKey, action, userId: operator?.userId, payload })
    const requestState = await beginCreationOperationRequest(conn, { requestKey, action, userId: operator?.userId ?? null, payload })
    await bindChangeRequest(conn, requestState, requestFingerprint)
    if (requestState.replay) { if (operator) operator.changeAuditHandled = true; await conn.rollback(); return requestState.responseData }
    await assertEditBaseline(conn,orderRow,{commercialModel,expectedRevision,expectedEditFingerprint})
    handlingGuards.assertEditable(handlingLink)
    commercialStore.assertRevision(orderRow,{expectedRevision})
    const previousDimensions = await captureDimensions(conn, 'sale', id)
    assertStatusAction('sale', 'edit', orderRow.status)
    const before = await captureSaleSnapshot(conn, id, orderRow)
    const commercial = commercialModel === 'kit-v1' ? await commercialResolver.resolve(conn,{customerId,warehouseId,commercialGroups,scopeWarehouseIds},await commercialStore.loadGroups(conn,id,{lock:true})) : null
    if (commercial) items=commercial.items
    if (!items || !items.length) throw new AppError('至少需要一条商品明细', 400)
    const hydrated = await hydrateSaleInput(conn, { customerId, warehouseId, carrierId, shippingProduct, items, scopeWarehouseIds }, { lockDraftMasters: true })
    const customerName = hydrated.customerName
    const warehouseName = hydrated.warehouseName
    carrier = hydrated.carrier
    shippingProduct = hydrated.shippingProduct
    items = hydrated.items
    assertNoDuplicateSaleItemLines(items, warehouseId)
    const folded = commercial ? commercial.items : normalizeFixedSaleItems(items, await originalSaleItems(conn, id))   // 新销售固定单位；未变旧行仅保留原事实
    const total = commercial ? commercial.total : cashNumber(sumCashCents(folded.map(i=>i.amount)))
    const discount = Math.max(0, Number(discountAmount) || 0)
    assertDiscountWithinTotal(discount, total)
    const deliverySnapshot = await snapshotItemCommitments(conn, id)
    const nextUrgent = isUrgent === undefined ? (Number(orderRow.is_urgent) === 1 ? 1 : 0) : (isUrgent ? 1 : 0)
    const nextShipDate = shipDate === undefined ? (orderRow.ship_date ? beijingTodayYmd(new Date(orderRow.ship_date)) : null) : (shipDate || null)
    await conn.query(
      `UPDATE sale_orders SET customer_id=?,customer_name=?,warehouse_id=?,warehouse_name=?,ship_date=?,total_amount=?,discount_amount=?,is_urgent=?,remark=?,carrier_id=?,carrier=?,freight_type=?,receiver_name=?,receiver_phone=?,receiver_address=?,shipping_product=? WHERE id=?`,
      [customerId, customerName, warehouseId, warehouseName, nextShipDate, total, discount, nextUrgent, remark||null, carrierId||null, carrier||null, freightType||null, receiverName||null, receiverPhone||null, receiverAddress||null, shippingProduct, id]
    )
    if (commercial) await commercialStore.save(conn,id,Number(orderRow.commercial_revision)+1,commercial)
    else {
      await conn.query('DELETE FROM sale_order_items WHERE order_id=?', [id])
      await insertSaleItems(conn, id, warehouseId, warehouseName, folded)
    }
    await restoreItemCommitments(conn, id, deliverySnapshot)
    const saleEventId = await appendSaleEvent(conn, id, 'updated', '编辑订单', `现有 ${items.length} 条明细`, operator)
    await recordSaleChange(conn, { orderRow, before, operator, changeReason, requestState, requestFingerprint, commercial, saleEventId, phase: 'draft_edit' })
    if (!commercial) await buildPricingEvents(conn, id, folded, operator)
    await completeOperationRequest(conn, requestState, { data: null, message: '保存成功', resourceType: 'sale_order', resourceId: id })
    await commitFulfillment(conn, 'sale', id, previousDimensions)
  } catch (e) { await conn.rollback(); throw e }
  finally { conn.release() }
}

// 执行期改单：已占库/拣货中（对应仓库任务在活跃阶段）均可修改明细——增减数量、
// 新增/删除商品行。按 product_id 聚合新旧明细算出净变化，逐 product 委托
// warehouse-tasks.adjust.js 分层处理（增量直接生效补拣；减量视命中深度决定是否需要
// PDA 物理确认）。sale_order_items 本身仍是整表删除重建（同 update() 的模式），
// 因为这是唯一用户可见的"行"，WMS 侧只认按商品聚合后的净数量，详见方案说明。
async function cancelPendingCreditOverrides(conn, saleOrderId) {
  const [pendingOverrides] = await conn.query(
    'SELECT id FROM sale_credit_overrides WHERE sale_order_id = ? AND status IN (1, 2) AND deleted_at IS NULL ORDER BY id FOR UPDATE',
    [saleOrderId],
  )
  if (!pendingOverrides.length) return
  const overrideIds = pendingOverrides.map(r => Number(r.id))
  await conn.query('UPDATE sale_credit_overrides SET status = 5 WHERE id IN (?)', [overrideIds])
  const [instances] = await conn.query(
    "SELECT id FROM approval_instances WHERE biz_type = 'sale_credit_override' AND biz_id IN (?) AND status = 1 ORDER BY id FOR UPDATE",
    [overrideIds],
  )
  if (instances.length) {
    const instanceIds = instances.map(r => Number(r.id))
    await conn.query(
      "UPDATE approval_instance_tasks SET status = 3, action_at = NOW(), comment = '关联销售单取消/结案自动撤销' WHERE instance_id IN (?) AND status = 1",
      [instanceIds],
    )
    await conn.query(
      'UPDATE approval_instances SET status = 4, finished_at = NOW() WHERE id IN (?) AND status = 1',
      [instanceIds],
    )
  }
}

function adjustmentHelpers() {
  return {
    hydrateSaleInput,
    assertNoDuplicateSaleItemLines,
    recordSaleChange,
    buildPricingEvents,
    operationAction,
  }
}

async function requestAdjustment(id, input) {
  return require('./sale.adjust-command').requestAdjustment(id, input, adjustmentHelpers())
}

async function submitAdjustmentRequest(id, input) {
  return require('./sale.adjustment-requests').submitAdjustmentRequest(id, input, adjustmentHelpers())
}

async function listAdjustmentRequests(id, scopeWarehouseIds = null) {
  return require('./sale.adjustment-requests').listAdjustmentRequestsBySale(id, scopeWarehouseIds)
}

async function cancelAdjustmentRequest(id, requestId, options) {
  return require('./sale.adjustment-requests').cancelAdjustmentRequest(id, requestId, options)
}

async function reportAdjustmentIntercept(requestId, options) {
  return require('./sale.adjustment-requests').reportAdjustmentIntercept(requestId, options)
}

async function confirmAdjustmentRequestByErp(id, requestId, options) {
  return require('./sale.adjustment-requests').confirmAdjustmentRequestByErp(id, requestId, options, adjustmentHelpers())
}

async function approveAdjustmentRequest(requestId, options) {
  return require('./sale.adjustment-requests').approveAdjustmentRequest(requestId, options, adjustmentHelpers())
}

async function rejectAdjustmentRequest(requestId, options) {
  return require('./sale.adjustment-requests').rejectAdjustmentRequest(requestId, options)
}

async function latestReservationEventId(db, id, locking = false) {
  const [[event]] = await db.query(`SELECT id FROM sale_order_events
    WHERE sale_order_id=? AND event_type IN ('reserved', 'released') ORDER BY id DESC LIMIT 1${locking ? ' FOR SHARE' : ''}`, [id])
  return Number(event?.id ?? 0)
}

// 旧的分批发货改单可能把累计已占改写为当前活动量。补占不能据此再次占用已发数量。
async function assertExecutionReservations(db, orderRow, rows) {
  if (Number(orderRow.status) !== SALE_STATUS.PICKING || orderRow.commercial_model === 'kit-v1'
      || !rows.some(row => Number(row.shipped_qty) > 0)) return
  const mismatch = () => new AppError('累计预占与已发数量、当前预占不一致，请核对原销售单后再补占', 409, 'SALE_RESERVATION_LEDGER_MISMATCH')
  const units = value => Math.round(Number(value ?? 0) * 100)
  const outstanding = new Map()
  for (const row of rows) {
    const key = `${row.product_id}:${row.warehouse_id ?? orderRow.warehouse_id}`
    const remaining = units(row.reserved_qty) - units(row.shipped_qty)
    if (remaining < 0) throw mismatch()
    outstanding.set(key, (outstanding.get(key) ?? 0) + remaining)
  }
  const [ledger] = await db.query(
    `SELECT product_id, warehouse_id, SUM(qty) AS active_qty FROM stock_reservations
       WHERE ref_type='sale_order' AND ref_id=? AND status=1 GROUP BY product_id, warehouse_id`,
    [orderRow.id],
  )
  for (const row of ledger) {
    const key = `${row.product_id}:${row.warehouse_id}`
    if (outstanding.get(key) !== units(row.active_qty)) throw mismatch()
    outstanding.delete(key)
  }
  if ([...outstanding.values()].some(value => value !== 0)) throw mismatch()
}

// 占库前按明细列出可用量，供占库弹窗逐行选仓库。
async function getReservePreview(id, scopeWarehouseIds = null) {
  return withReadSnapshot(pool, conn => readReservePreview(conn, id, scopeWarehouseIds))
}

async function readReservePreview(conn, id, scopeWarehouseIds) {
  const [[orderRow]] = await conn.query(
    `SELECT so.*, EXISTS (SELECT 1 FROM sale_ordinary_return_bases b WHERE b.order_id = so.id) AS has_frozen_source
       FROM sale_orders so WHERE so.id = ? AND so.deleted_at IS NULL`, [id],
  )
  if (!orderRow) throw new AppError('销售单不存在', 404)
  assertInScope(scopeWarehouseIds, orderRow.warehouse_id, '销售单')
  assertStatusAction('sale', 'reserve', orderRow.status)
  if (Number(orderRow.status) === SALE_STATUS.PICKING) {
    const [pending] = await conn.query(
      'SELECT id FROM warehouse_tasks WHERE sale_order_id=? AND deleted_at IS NULL AND (cancel_requested_at IS NOT NULL OR adjustment_requested_at IS NOT NULL) LIMIT 1', [id],
    )
    if (pending.length) throw new AppError('请先完成仓库取消或改单确认，再补占剩余库存', 409, 'SALE_RESERVATION_EXECUTION_PENDING')
  }
  const [itemRows] = await conn.query(
    `SELECT i.*, p.allow_decimal_qty FROM sale_order_items i LEFT JOIN product_items p ON p.id = i.product_id
     WHERE i.order_id = ? ORDER BY i.id`, [id],
  )
  if (!itemRows.length) throw new AppError('销售单无明细，无法占用库存', 400)
  for (const item of itemRows) assertInScope(scopeWarehouseIds, item.warehouse_id ?? orderRow.warehouse_id, '销售单')
  await assertExecutionReservations(conn, orderRow, itemRows)

  const productIds = [...new Set(itemRows.map(r => r.product_id))]
  const availability = await getAvailabilityByProducts({ productIds, scopeWarehouseIds, includeExpected: true }, conn)
  const availByProduct = new Map()
  for (const a of availability) {
    if (!availByProduct.has(a.productId)) availByProduct.set(a.productId, [])
    availByProduct.get(a.productId).push({
      warehouseId: a.warehouseId, warehouseName: a.warehouseName,
      available: a.available, expected: a.expected, quantity: a.quantity, reserved: a.reserved,
      physicalAvailable: a.physicalAvailable,
      expectedAvailable: a.expectedAvailable,
      earliestExpectedDate: a.earliestExpectedDate ?? null,
      pickableQuantity: a.pickableQuantity,
    })
  }
  const [boundRows] = await conn.query(
    `SELECT b.sale_order_item_id, SUM(b.qty) AS bound_qty, MIN(p.expected_date) AS earliest_date
       FROM sale_order_expected_bindings b
       JOIN purchase_orders p ON p.id = b.purchase_order_id
      WHERE b.sale_order_id = ? AND b.released_at IS NULL AND p.deleted_at IS NULL AND p.status IN (2, 5)
      GROUP BY b.sale_order_item_id`,
    [id],
  )
  const boundByItemId = new Map(boundRows.map(row => {
    const dt = row.earliest_date instanceof Date
      ? beijingTodayYmd(row.earliest_date)
      : (row.earliest_date ? String(row.earliest_date).slice(0, 10) : null)
    return [Number(row.sale_order_item_id), { boundQty: Number(row.bound_qty || 0), boundExpectedDate: dt }]
  }))

  // 信用预检（文档05：预检是提示不是判定——真正的拦截仍在 reserve 事务内做）。
  // 授信和预占事件必须与原单及采购绑定处于同一只读快照。
  // 未清应收(A) + 在途敞口(B)，排除本单后加回，兼容草稿首次占库及部分占库后的补占。
  let credit = null
  if (orderRow.customer_id) {
    const [[cust]] = await conn.query(
      'SELECT id, credit_limit FROM sale_customers WHERE id=? AND deleted_at IS NULL',
      [orderRow.customer_id],
    )
    if (cust && cust.credit_limit != null) {
      const limit = Number(cust.credit_limit)
      const { used, thisAmount: thisOrder } = await getSaleCreditExposure(
        conn, orderRow.customer_id, id, getNetOrderAmount(orderRow.total_amount, orderRow.discount_amount),
      )
      const { willExceed, overAmount } = creditBalance(used, thisOrder, cust.credit_limit)
      credit = {
        customerId: Number(orderRow.customer_id),
        creditLimit: limit,
        used,
        thisOrder,
        willExceed,
        overAmount,
        // 超额占库会消耗绑定原始明细和行仓的批准。预览不披露审批人或流程信息。
        originalWarehouseOnly: willExceed,
      }
    }
  }

  return {
    orderId: orderRow.id,
    warehouseChangesLocked: Number(orderRow.has_frozen_source) === 1,
    warehouseId: Number(orderRow.warehouse_id),
    warehouseName: orderRow.warehouse_name,
    commercialModel: orderRow.commercial_model ?? null,
    commercialRevision: orderRow.commercial_revision == null ? null : Number(orderRow.commercial_revision),
    reserveFingerprint: editFingerprint(orderRow, itemRows),
    reservationEventId: await latestReservationEventId(conn, id),
    items: itemRows.map(item => ({
      itemId: item.id,
      allowDecimalQty: item.allow_decimal_qty == null || Number(item.allow_decimal_qty) === 1,
      productId: item.product_id,
      productCode: item.product_code,
      productName: item.product_name,
      articleNumber: item.article_number || null,
      spec: item.spec || null,
      color: item.color || null,
      unit: item.unit,
      quantity: Number(item.quantity),
      reservedQty: item.reserved_qty != null ? Number(item.reserved_qty) : 0,
      remainToReserve: remainingSaleQty(item.quantity, item.reserved_qty),
      boundQty: boundByItemId.get(Number(item.id))?.boundQty ?? 0,
      boundExpectedDate: boundByItemId.get(Number(item.id))?.boundExpectedDate ?? null,
      currentWarehouseId: item.warehouse_id != null ? Number(item.warehouse_id) : Number(orderRow.warehouse_id),
      currentWarehouseName: item.warehouse_name || orderRow.warehouse_name,
      warehouses: (availByProduct.get(item.product_id) || []).sort((a, b) => b.available - a.available),
    })),
    credit,
  }
}

// ① 占用库存：仅调用 reservationEngine.reserve()，不创建仓库任务
//
// 按产品/按数量占库：items 指定「本次占哪些行、每行占多少」（qty 可 < quantity，未传的行不占）。
// 草稿/部分占库补占后全满→2，否则→6；执行中补占始终保持3。
// reserved_qty 是累计承诺，包含已履行量；只补 quantity-reserved_qty，不重复占已发部分。
//
// items: [{ id, warehouseId, warehouseName, qty }]（qty 为本次要占的数量，>0）
// 先做一次全量可用量检查（不实际预占），把所有不足的商品一次性收集进错误明细。
async function reserveStock(id, operator, items = [], { splits = [], scopeWarehouseIds = null, requestKey = null, commercialModel, expectedRevision, expectedReserveFingerprint, expectedReservationEventId, releaseEventId, releaseProofVersion } = {}) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const orderRow = await lockStatusRow(conn, { table: 'sale_orders', id, entityName: '销售单' })
    assertInScope(scopeWarehouseIds, orderRow.warehouse_id, '销售单')
    const handlingLink = await handlingGuards.readLink(conn, orderRow, 'sale_order', scopeWarehouseIds)
    const commercialInput = {commercialModel,expectedRevision}
    commercialStore.assertModel(orderRow,commercialInput)
    commercialStore.assertRequestKey(orderRow.commercial_model,requestKey)
    // 范围仍在重放前校验，但此处必须当前读：普通 SELECT 会在客户锁前建立 RR 快照，
    // 令后续等待客户锁的占库事务漏掉刚提交的同客户授信占用。
    // 固定走不含可变仓库的 order_id 索引（迁移086），避免覆盖索引 gap S 与另一单改仓、客户 X 成环。
    const [authRows] = await conn.query('SELECT warehouse_id FROM sale_order_items FORCE INDEX (idx_order_id) WHERE order_id=? FOR SHARE',[id])
    for (const r of authRows) assertInScope(scopeWarehouseIds,r.warehouse_id ?? orderRow.warehouse_id,'销售单')
    const normalizedSplits = Array.isArray(splits) ? splits : []
    // 重放同样核对本次指定的仓库。原单行可能已调整，不能只看目前保存的仓。
    for (const line of [...items, ...normalizedSplits]) assertInScope(scopeWarehouseIds, line.warehouseId, '销售单')
    if (normalizedSplits.length && orderRow.commercial_model === 'kit-v1') {
      throw new AppError('含成套配件的销售单暂不支持分仓拆行占库', 400, 'RESERVE_SPLIT_NOT_ALLOWED')
    }
    if (normalizedSplits.length && releaseEventId != null) {
      throw new AppError('原释放批次补占不支持同时分仓拆行', 400)
    }
    const requestState = await beginOperationRequest(conn, {
      requestKey,
      action: operationAction('reserve', id, orderRow),
      userId: operator?.userId ?? null,
    })
    // 套单沿用已有原键空正文确认，原释放批次仍按回执中的批次及逐行数量核对。
    // 重放按主键当前读。新请求在校验通过后才绑定，不能在授信客户行锁之前建立普通读快照。
    let reserveIntent
    if (requestState.enabled && orderRow.commercial_model !== 'kit-v1'
        && releaseEventId == null && requestState.responseData?.releaseEventId == null) {
      reserveIntent = creationFingerprint({
        action: 'sale.reserve', version: 1, orderId: Number(id),
        items: items.map(row => [Number(row.id), row.warehouseId == null ? null : Number(row.warehouseId), Number(row.qty)])
          .sort((left, right) => left[0] - right[0]),
        // 分拆按提交顺序分配剩余金额，仓库名称则由服务端读取。
        splits: normalizedSplits.map(row => [Number(row.sourceItemId), Number(row.warehouseId), Number(row.qty)]),
        expectedReserveFingerprint: expectedReserveFingerprint ?? null,
        expectedReservationEventId: expectedReservationEventId ?? null,
      })
    }
    if (requestState.replay) {
      if (reserveIntent) await bindChangeRequest(conn, requestState, reserveIntent)
      const ack = requestState.responseData
      if (releaseEventId != null || ack?.releaseEventId != null) {
        const saved = ack?.reserved
        if (ack?.releaseEventId !== releaseEventId || !Array.isArray(saved) || saved.length !== items.length
            || new Set(items.map(row => row.id)).size !== items.length || !items.every(row => saved.some(line =>
              line.itemId === row.id && line.warehouseId === row.warehouseId && line.qty === row.qty))) {
          throw new AppError('这次补占已对应其他批次或数量，请核对办理记录', 409, 'SALE_RESERVATION_PREVIEW_CONFLICT')
        }
      }
      await conn.rollback()
      return null
    }
    if (expectedReservationEventId != null && await latestReservationEventId(conn, id, true) !== expectedReservationEventId) {
      throw new AppError('原销售单此后已有占库或释放，请重新核对待占量', 409, 'SALE_RESERVATION_PREVIEW_CONFLICT')
    }
    commercialStore.assertRevision(orderRow,commercialInput)
    const rule = assertStatusAction('sale', 'reserve', orderRow.status)
    const wasExecuting = Number(orderRow.status) === SALE_STATUS.PICKING
    if (wasExecuting) {
      // SO锁串行化同单动作；当前锁读不在授信客户锁之前建立旧RR快照。
      const [pending] = await conn.query(
        'SELECT id FROM warehouse_tasks WHERE sale_order_id=? AND deleted_at IS NULL AND (cancel_requested_at IS NOT NULL OR adjustment_requested_at IS NOT NULL) ORDER BY id FOR SHARE', [id],
      )
      if (pending.length) throw new AppError('请先完成仓库取消或改单确认，再补占剩余库存', 409, 'SALE_RESERVATION_EXECUTION_PENDING')
    }

    let approvedOverrideId = null
    // —— 信用额度校验（在锁库存之前）。客户行 FOR UPDATE 是同客户并发占库的串行化点：
    // 第二个占库事务会在此阻塞，直到第一单 COMMIT 落入在途敞口(B)，再读到的 used 已含第一单。
    // 授信是「订单级」额度，按整单 total_amount 校验，不因本次只占部分货而打折。
    const [[cust]] = await conn.query(
      'SELECT id, credit_limit FROM sale_customers WHERE id = ? FOR UPDATE',
      [orderRow.customer_id],
    )
    if (cust && cust.credit_limit != null) {
      // 补占仍排除本单再加回。已发普通单与其它在途单共用冻结成交依据。
      const { used, thisAmount: thisOrder } = await getSaleCreditExposure(
        conn, orderRow.customer_id, id, getNetOrderAmount(orderRow.total_amount, orderRow.discount_amount),
      )
      const limit = Number(cust.credit_limit)
      const { willExceed, overAmount: overBy } = creditBalance(used, thisOrder, cust.credit_limit)
      if (willExceed) {
        approvedOverrideId = await creditOverrideSvc.hasApprovedOverride(id, {
          explainInvalid: true,
          conn,
          customerId: orderRow.customer_id,
          creditLimit: limit,
          thisAmount: thisOrder,
          order: orderRow,
          overAmount: overBy,
        })
        const allowOverride = approvedOverrideId != null
        if (!allowOverride) {
          throw new AppError('客户授信额度不足', 409, 'CREDIT_LIMIT_EXCEEDED', { creditLimit: limit, used, thisOrder, overBy })
        }
        const via = `已批准放行申请单 CO#${approvedOverrideId} 放行`
        await appendSaleEvent(conn, id, 'credit_override', '超额授信放行',
          `额度 ${limit}，已用 ${used}，本单 ${thisOrder}，超出 ${overBy}，${via}`, operator,
          { creditLimit: limit, used, thisOrder, overBy, via: 'approved_override', approvedOverrideId })
      }
    }

    // RR普通SELECT会建立快照，必须在客户行锁和授信读取之后捕获旧维度。
    const previousDimensions = await captureDimensions(conn, 'sale', id)

    // 按 items 里的 id 精确取本次要占的明细行，并用 items 里的 qty/仓库覆盖
    const [allItemRows] = await conn.query('SELECT * FROM sale_order_items WHERE order_id = ? ORDER BY id', [id])
    if (expectedReserveFingerprint && editFingerprint(orderRow, allItemRows) !== expectedReserveFingerprint) {
      throw new AppError('原占库预览已失效，请重新核对销售单后再确认', 409, 'SALE_RESERVATION_PREVIEW_CONFLICT')
    }
    handlingGuards.assertSaleItems(handlingLink, allItemRows, orderRow)
    if (!allItemRows.length) throw new AppError('销售单无明细，无法占用库存', 400)
    await assertExecutionReservations(conn, orderRow, allItemRows)
    const itemById = new Map(allItemRows.map(r => [Number(r.id), r]))
    // 向后兼容：不传 items 且不传 splits（旧客户端/测试）＝占满所有未占余量（等价于旧的整单占库）
    const effectiveItems = (items.length || normalizedSplits.length)
      ? items
      : allItemRows.map(r => ({ id: r.id, qty: remainingSaleQty(r.quantity, r.reserved_qty) }))
    const reserveItems = []
    const requestedIds = new Set()
    const selectedWarehouses = new Map()
    for (const it of effectiveItems) {
      const row = itemById.get(Number(it.id))
      if (!row) throw new AppError(`明细行 ${it.id} 不存在`, 400)
      const lineId = Number(it.id)
      if (requestedIds.has(lineId)) throw new AppError(`明细行 ${lineId} 重复提交`, 400)
      requestedIds.add(lineId)
      const qty = Number(it.qty)
      if (!(qty > 0)) continue   // 本次不占该行
      const remain = remainingSaleQty(row.quantity, row.reserved_qty)
      if (qty > remain + 1e-6) {
        throw new AppError(`商品「${row.product_name}」本次占库量 ${qty} 超过未占余量 ${remain}`, 400)
      }
      const whId = it.warehouseId != null ? Number(it.warehouseId)
        : (row.warehouse_id != null ? Number(row.warehouse_id) : Number(orderRow.warehouse_id))
      assertInScope(scopeWarehouseIds, whId, '销售单')
      handlingGuards.assertWarehouse(handlingLink, whId)
      // 已占库的行禁止在补占时更换发货仓库（2026-09-18 审计 P0-4）。
      // 预占账按 (商品, 仓库) 记账，而明细行只保存一个 warehouse_id：若无条件改写行仓库，
      // 旧仓那笔预占会变成永不释放的孤儿（该仓可用量永久虚低），而新仓出库时又按「行仓库」
      // 整量扣减，把新仓同商品其它订单的预占一并截断（inventoryEngine 的 GREATEST(0,...)
      // 收敛 + [GUARD] 日志）——即静默释放他人预占 → 超卖。
      // 想换仓必须先释放该行预占（releaseStock 按产品/数量）再重新占库。
      const existingWhId = row.warehouse_id != null ? Number(row.warehouse_id) : Number(orderRow.warehouse_id)
      if ((orderRow.commercial_model === 'kit-v1' || Number(row.reserved_qty) > 0) && whId !== existingWhId) {
        throw new AppError(
          `商品「${row.product_name}」已有预占且在原仓库，不能在补占时更换发货仓库；请先释放该行预占后再重新占库`,
          400,
          'RESERVE_WAREHOUSE_CHANGE_NOT_ALLOWED',
        )
      }
      selectedWarehouses.set(lineId, whId)
      reserveItems.push({ ...row, reserveQty: qty, warehouseId: whId })
    }
    const splitPlans = []
    const splitQtyBySource = new Map()
    for (const sp of normalizedSplits) {
      const sourceId = Number(sp.sourceItemId)
      const sourceRow = itemById.get(sourceId)
      if (!sourceRow) throw new AppError(`分仓原明细行 ${sp.sourceItemId} 不存在`, 400)
      const whId = Number(sp.warehouseId)
      assertInScope(scopeWarehouseIds, whId, '销售单')
      handlingGuards.assertWarehouse(handlingLink, whId)
      const qty = Number(sp.qty)
      if (!(qty > 0)) continue
      splitQtyBySource.set(sourceId, round2((splitQtyBySource.get(sourceId) || 0) + qty))
      splitPlans.push({ sourceId, sourceRow, warehouseId: whId, reserveQty: qty, product_id: sourceRow.product_id, product_name: sourceRow.product_name, unit: sourceRow.unit })
    }
    for (const [sourceId, totalSplitQty] of splitQtyBySource.entries()) {
      const sourceRow = itemById.get(sourceId)
      const sourceNewReserve = reserveItems.find(it => Number(it.id) === sourceId)?.reserveQty || 0
      const remainOrderQty = round2(Number(sourceRow.quantity) - totalSplitQty)
      const minRequired = round2(Number(sourceRow.reserved_qty || 0) + sourceNewReserve)
      if (remainOrderQty <= 1e-6 || remainOrderQty < minRequired - 1e-6) {
        throw new AppError(`商品「${sourceRow.product_name}」分仓拆出数量 ${totalSplitQty} 超出可拆余量`, 400)
      }
    }
    if (!reserveItems.length && !splitPlans.length) throw new AppError('本次没有有效的占库数量', 400)
    // 首发冻结后原明细 ID 与仓库共同确定成交依据。旧页面仍可能按发货前的预览提交。
    // 已持有销售单锁，只在实际拆行或换仓时读取最新依据，保留同仓补占和原键回放。
    const changesWarehouse = reserveItems.some(row => row.warehouseId !== Number(row.warehouse_id ?? orderRow.warehouse_id))
    if (splitPlans.length || changesWarehouse) {
      const [[basis]] = await conn.query('SELECT order_id FROM sale_ordinary_return_bases WHERE order_id = ? FOR SHARE', [id])
      if (basis) {
        throw new AppError('首批已发货，只能按原明细在原仓补占。请核对最新明细后再保存', 409, 'SALE_ADJUSTMENT_FROZEN_SOURCE_CONFLICT')
      }
      if (approvedOverrideId != null) {
        // 审批内容包含行编号、数量及发货仓。不能先按原行通过，再改写同一笔预占的依据。
        throw new AppError('本次超额批准只适用于原明细和原发货仓。请按原仓占库，或先调整销售单再核对授信',
          409, 'CREDIT_APPROVAL_INVALID', { reasonCode: 'WAREHOUSE_CHANGE_NOT_APPROVED', canReapply: false })
      }
    }
    assertNoDuplicateSaleItemLines([
      ...allItemRows.map(row => ({
        productId: row.product_id,
        warehouseId: selectedWarehouses.get(Number(row.id)) ?? row.warehouse_id,
      })),
      ...splitPlans.map(sp => ({
        productId: sp.product_id,
        warehouseId: sp.warehouseId,
      })),
    ], orderRow.warehouse_id)
    if (releaseEventId != null) {
      if (!requestState.id || !operator?.userId || !expectedReserveFingerprint || expectedReservationEventId == null || !items.length) {
        throw new AppError('请从原释放批次重新预览，再确认补占', 400)
      }
      const [events] = await conn.query(
        `SELECT id,event_type,payload_json,created_by,created_by_name,batch_proof_revision FROM sale_order_events
          WHERE sale_order_id=? AND event_type IN ('reserved','released') ORDER BY id FOR SHARE`, [id],
      )
      const batch = (await releaseBatches(conn, id, events, scopeWarehouseIds, true)).find(row => row.id === releaseEventId)
      if (batch?.proofVersion !== releaseProofVersion || !canSupplementRelease(batch, reserveItems)) {
        throw new AppError('原释放批次的办理记录或剩余量已变化，请核对原批次', 409, 'SALE_RESERVATION_PREVIEW_CONFLICT')
      }
    }
    // 「只能整数」的商品不得按小数占库（迁移 254）。先校验两位精度，
    // 再检查商品整数策略；不依赖数据库舍入。
    await assertQtyPrecision(conn, [...reserveItems, ...splitPlans].map((item, index) => ({
      productId: item.product_id,
      qty: item.reserveQty,
      label: `第 ${index + 1} 行占库数量`,
    })))

    // 授信和旧维度查询可能已建立普通读快照。按主键当前读，直至事务结束才允许并发停用。
    const reserveWarehouseIds = [...new Set([...reserveItems, ...splitPlans].map(item => Number(item.warehouseId)))].sort((a, b) => a - b)
    const [reserveWarehouses] = await conn.query(
      'SELECT id, name, is_active FROM inventory_warehouses WHERE id IN (?) AND deleted_at IS NULL ORDER BY id FOR SHARE',
      [reserveWarehouseIds],
    )
    const reserveWarehouseById = new Map(reserveWarehouses.map(row => [Number(row.id), row]))
    for (const item of [...reserveItems, ...splitPlans]) {
      const warehouse = reserveWarehouseById.get(Number(item.warehouseId))
      if (!warehouse) throw new AppError(`仓库 ${item.warehouseId} 不存在`, 404)
      if (!warehouse.is_active) throw new AppError(`仓库「${warehouse.name}」已停用，无法占库`, 400)
      item.warehouseName = warehouse.name
    }

    if (reserveIntent) await bindChangeRequest(conn, requestState, reserveIntent)
    // 写回每行仓库（分仓发货：占库时选定发货仓库）
    for (const it of reserveItems) {
      await conn.query(
        'UPDATE sale_order_items SET warehouse_id = ?, warehouse_name = ? WHERE id = ? AND order_id = ?',
        [it.warehouseId, it.warehouseName, it.id, id],
      )
    }

    // 同一商品分仓拆行：单事务内按分守恒拆出新明细行，再并入统一占库锁序与预占引擎。
    if (splitPlans.length) {
      const existingIds = allItemRows.map(r => Number(r.id))
      const splitsBySource = new Map()
      for (const sp of splitPlans) {
        if (!splitsBySource.has(sp.sourceId)) splitsBySource.set(sp.sourceId, [])
        splitsBySource.get(sp.sourceId).push(sp)
      }
      const toInsert = []
      const resolveEntry = (row, qtyVal) => {
        const rate = Number(row.conversion_rate || 1) || 1
        if (rate > 1) {
          const entryCandidate = round2(qtyVal / rate)
          if (Math.abs(round2(entryCandidate * rate) - qtyVal) <= 1e-6) {
            return { entryUnit: row.entry_unit || row.unit, entryQty: entryCandidate, conversionRate: rate }
          }
        }
        return { entryUnit: row.unit, entryQty: qtyVal, conversionRate: 1 }
      }
      for (const [sourceId, children] of splitsBySource.entries()) {
        const sourceRow = itemById.get(sourceId)
        const quoteOrigin = splitPriceOrigin(sourceRow)
        const origCents = storedCashCents(sourceRow.amount, `商品「${sourceRow.product_name}」原金额`)
        const origQtyUnits = BigInt(Math.round(Number(sourceRow.quantity) * 100))
        let allocatedCents = 0n
        let totalSplitQty = 0
        for (const child of children) {
          const childQtyUnits = BigInt(Math.round(child.reserveQty * 100))
          let childCents = ratioCents(origCents, childQtyUnits, origQtyUnits)
          if (allocatedCents + childCents > origCents) childCents = origCents - allocatedCents
          allocatedCents += childCents
          totalSplitQty = round2(totalSplitQty + child.reserveQty)
          const entry = resolveEntry(sourceRow, child.reserveQty)
          toInsert.push({
            warehouseId: child.warehouseId,
            warehouseName: child.warehouseName,
            productId: sourceRow.product_id,
            productCode: sourceRow.product_code,
            productName: sourceRow.product_name,
            unit: sourceRow.unit,
            entryUnit: entry.entryUnit,
            splitPriceOrigin: quoteOrigin,
            articleNumber: sourceRow.article_number || null,
            spec: sourceRow.spec || null,
            color: sourceRow.color || null,
            quantity: child.reserveQty,
            entryQty: entry.entryQty,
            conversionRate: entry.conversionRate,
            unitPrice: Number(sourceRow.unit_price),
            amount: cashNumber(childCents),
            remark: sourceRow.remark || null,
            allowDecimalQtySnapshot: sourceRow.allow_decimal_qty_snapshot ?? null,
          })
        }
        const remainQty = round2(Number(sourceRow.quantity) - totalSplitQty)
        const parentEntry = resolveEntry(sourceRow, remainQty)
        const parentAmount = cashNumber(origCents - allocatedCents)
        await conn.query(
          'UPDATE sale_order_items SET quantity = ?, entry_unit = ?, entry_qty = ?, conversion_rate = ?, amount = ?, split_price_origin = ? WHERE id = ? AND order_id = ?',
          [remainQty, parentEntry.entryUnit, parentEntry.entryQty, parentEntry.conversionRate, parentAmount, quoteOrigin, sourceId, id],
        )
      }
      await insertSaleItems(conn, id, orderRow.warehouse_id, orderRow.warehouse_name, toInsert)
      const [insertedRows] = await conn.query(
        'SELECT * FROM sale_order_items WHERE order_id = ? AND id NOT IN (?) ORDER BY id',
        [id, existingIds],
      )
      const insertedByKey = new Map(insertedRows.map(r => [`${Number(r.product_id)}:${Number(r.warehouse_id)}`, r]))
      for (const sp of splitPlans) {
        const created = insertedByKey.get(`${Number(sp.product_id)}:${Number(sp.warehouseId)}`)
        if (!created) throw new AppError('分仓拆行写入失败，请重试', 500)
        reserveItems.push({ ...created, reserveQty: sp.reserveQty, warehouseId: sp.warehouseId, warehouseName: sp.warehouseName })
      }
    }

    // 可用量按本次要占的数量检查（分仓订单不同行可能在不同仓库）。
    // includeExpected：把「已提交采购单预计到货量」算进可用（ATP）。仅销售占库走此口径。
    const itemWh = it => Number(it.warehouseId)
    const uniqPairs = [...new Map(reserveItems.map(it => [`${Number(it.product_id)}:${itemWh(it)}`, it])).values()]
    const availMap = new Map()
    // 一次锁定全部采购供应，再按统一维度顺序锁现货；后续每行 reserve 重新分配绑定。
    await lockExpectedPurchaseOrders(conn, uniqPairs.map(p => ({ productId: p.product_id, warehouseId: itemWh(p) })))
    const sortedPairs = [...uniqPairs].sort((a, b) => Number(a.product_id) - Number(b.product_id) || itemWh(a) - itemWh(b))
    for (const p of sortedPairs) {
      const projection = await getStockProjection(conn, { productId: p.product_id, warehouseId: itemWh(p), lock: true, includeExpected: true })
      availMap.set(`${Number(p.product_id)}:${itemWh(p)}`, projection.available)
    }
    const shortages = []
    for (const it of reserveItems) {
      const key = `${Number(it.product_id)}:${itemWh(it)}`
      const available = availMap.get(key) ?? 0
      availMap.set(key, Math.max(0, Math.round(available * 100) - Math.round(Number(it.reserveQty) * 100)) / 100)
      if (available < Number(it.reserveQty)) {
        shortages.push({
          productId: it.product_id,
          productName: it.product_name,
          warehouseName: it.warehouseName,
          required: Number(it.reserveQty),
          available,
        })
      }
    }
    if (shortages.length) {
      throw new AppError(
        `以下商品可用库存不足，共 ${shortages.length} 项：` +
        shortages.map(s => `${s.productName}（${s.warehouseName}｜需 ${s.required}，可用 ${s.available}）`).join('；'),
        400,
        'STOCK_SHORTAGE',
        { shortages },
      )
    }

    // 按 (product_id, warehouse_id) 排序后逐行预占，统一加锁顺序防死锁（审计 P1-6）。
    const reserveOrder = [...reserveItems].sort(
      (a, b) => Number(a.product_id) - Number(b.product_id) || itemWh(a) - itemWh(b),
    )
    for (const item of reserveOrder) {
      await reserve(conn, {
        productId:   item.product_id,
        productName: item.product_name,
        warehouseId: itemWh(item),
        qty:         Number(item.reserveQty),
        refType:     'sale_order',
        refId:       Number(orderRow.id),
        refItemId:   Number(item.id),
        refNo:       orderRow.order_no,
        includeExpected: true,
      })
      await conn.query(
        'UPDATE sale_order_items SET reserved_qty = reserved_qty + ? WHERE id = ?',
        [Number(item.reserveQty), item.id],
      )
    }

    // 原执行阶段保持；累计承诺全满不代表仓库任务退回占库期。
    const [[{ unfilled }]] = await conn.query(
      'SELECT COUNT(*) AS unfilled FROM sale_order_items WHERE order_id = ? AND reserved_qty < quantity',
      [id],
    )
    const toStatus = wasExecuting ? SALE_STATUS.PICKING : (Number(unfilled) === 0 ? SALE_STATUS.RESERVED : SALE_STATUS.PARTIAL_RESERVED)
    await compareAndSetStatus(conn, {
      table: 'sale_orders',
      id,
      fromStatus: rule.from,
      toStatus,
      entityName: '销售单',
    })
    const wasPartial = wasExecuting || Number(orderRow.status) === SALE_STATUS.PARTIAL_RESERVED
    const nowFull = Number(unfilled) === 0
    const reserved = reserveItems.map(item => ({
      itemId: Number(item.id), qty: Number(item.reserveQty), warehouseId: itemWh(item), unit: item.unit,
    }))
    const reservationEventId = await appendSaleEvent(conn, id, 'reserved',
      nowFull ? (wasPartial ? '补占完成' : '确认占库') : (wasPartial ? '补充占库' : '部分占库'),
      nowFull
        ? (wasPartial ? `补占后已全部占满` : `已预占全部库存`)
        : `本次预占 ${reserveItems.length} 行，仍有未占部分`,
      operator,
      { reserveCount: reserveItems.length, fullReserved: nowFull, reserved,
        ...(releaseEventId != null ? { supplement: { releaseId: releaseEventId, receiptId: requestState.id } } : {}) })
    await completeOperationRequest(conn, requestState, {
      data: { reservationEventId, ...(releaseEventId != null ? { releaseEventId, reserved } : {}) },
      message: nowFull ? (wasPartial ? '补占完成' : '确认占库') : (wasPartial ? '补充占库' : '部分占库'),
      resourceType: 'sale_order',
      resourceId: id,
    })
    // 等库存锁时批准也可能到期。回执与预占在同一事务内，最后核对失败时一并回滚。
    if (approvedOverrideId != null) await creditOverrideSvc.assertApprovalDeadline(conn, id, approvedOverrideId)
    await commitFulfillment(conn, 'sale', id, previousDimensions)
  } catch (e) { await conn.rollback(); throw e }
  finally { conn.release() }
}

// 按订单真实生效的明细与数量核对。旧 itemIds 只选择行集合；空数组与不传相同。
// 派单和释放都由订单明细确定仓库，不能根据后来变化的数量倒推当时的整单含义。
async function bindOrdinarySaleAction(conn, requestState, orderRow, action, items, itemIds = null, preview = null) {
  if (!requestState.enabled || orderRow.commercial_model === 'kit-v1') return
  const lines = (Array.isArray(items) ? items : []).map(row => [Number(row.id), Number(row.qty)])
    .sort((left, right) => left[0] - right[0])
  const ids = Array.isArray(itemIds) ? [...new Set(itemIds.map(Number))].sort((a, b) => a - b) : []
  await bindChangeRequest(conn, requestState, creationFingerprint({
    action, version: 1, orderId: Number(orderRow.id), items: lines, itemIds: ids,
    ...(preview ? { preview } : {}),
  }))
}

// ② 发起出库：按明细行的发货仓库分组，每个仓库创建一个仓库任务，不扣减库存，
// 订单进入拣货中（status=3）。单仓订单 = 只有一组 = 一个任务（与旧行为一致）。
// sale_orders.task_id/task_no 记录"最近创建的任务"（兼容旧字段，主查询走 sale_order_id 反查）。
//
// 发货量不能超过「已占未发」差额；传 items 时按行按量分批，不传时发完全部差额。
// 建完任务按实际请求量累加 dispatched_qty。首次发货 2/6→3；继续发剩余保持 3。
async function ship(id, operator, { itemIds = null, items = null, scopeWarehouseIds = null, requestKey = null, commercialModel, expectedRevision, groups:commercialGroups = null } = {}) {
  const conn = await pool.getConnection()
  let dispatchedWarehouses
  try {
    await conn.beginTransaction()
    const orderRow = await lockStatusRow(conn, { table: 'sale_orders', id, entityName: '销售单' })
    assertInScope(scopeWarehouseIds, orderRow.warehouse_id, '销售单')
    const handlingLink = await handlingGuards.readLink(conn, orderRow, 'sale_order', scopeWarehouseIds)
    const commercialInput = {commercialModel,expectedRevision}
    commercialStore.assertModel(orderRow,commercialInput)
    commercialStore.assertRequestKey(orderRow.commercial_model,requestKey)
    // 范围仍在重放前校验，且使用当前读 + order_id 索引：避免在客户行锁前建立旧 RR 快照，
    // 确保并发授信校验读到已提交敞口，并与占库保持一致的锁序与索引策略。
    const [authRows] = await conn.query('SELECT warehouse_id FROM sale_order_items FORCE INDEX (idx_order_id) WHERE order_id=? FOR SHARE',[id])
    for (const r of authRows) assertInScope(scopeWarehouseIds,r.warehouse_id ?? orderRow.warehouse_id,'销售单')
    const requestState = await beginOperationRequest(conn, {
      requestKey,
      action: operationAction('ship', id, orderRow),
      userId: operator?.userId ?? null,
    })
    await bindOrdinarySaleAction(conn, requestState, orderRow, 'sale.ship', items, itemIds)
    if (requestState.replay) {
      await conn.rollback()
      return requestState.responseData ?? null
    }
    commercialStore.assertRevision(orderRow,commercialInput)
    const curStatus = Number(orderRow.status)
    // 允许从「已占库(2)/部分占库(6)」首次发货，或「履约中(3)」继续发剩余；其它状态走标准报错
    if (curStatus !== SALE_STATUS.RESERVED && curStatus !== SALE_STATUS.PARTIAL_RESERVED && curStatus !== SALE_STATUS.PICKING) {
      assertStatusAction('sale', 'ship', orderRow.status)
    }

    if (orderRow.commercial_model !== 'kit-v1') {
      const [pendingTasks] = await conn.query(
        'SELECT id FROM warehouse_tasks WHERE sale_order_id=? AND deleted_at IS NULL AND (cancel_requested_at IS NOT NULL OR adjustment_requested_at IS NOT NULL) ORDER BY id FOR SHARE',
        [id],
      )
      if (pendingTasks.length) throw new AppError('请先完成仓库取消或改单确认，再发起出库', 409, 'SALE_DISPATCH_EXECUTION_PENDING')
    }

    let creditOverrideResult = null
    // 授信硬闸门（发送库房前最终拦截）：锁客户行串行化并发敞口校验，
    // 未通过授信或有效超额审批的单据禁止建仓库任务；单据进入库房后出库不再因授信卡月台。
    if (orderRow.customer_id != null) {
      creditOverrideResult = await assertCreditWithinLimit(
        conn,
        orderRow.customer_id,
        getNetOrderAmount(orderRow.total_amount, orderRow.discount_amount),
        operator,
        Number(orderRow.id),
        { orderRow, actionLabel: '发送库房出库' },
      )
      if (creditOverrideResult?.approvedOverrideId != null) {
        const { approvedOverrideId, creditLimit, used, thisOrder, overBy } = creditOverrideResult
        await appendSaleEvent(
          conn, id, 'credit_override', '派发超额授信放行',
          `额度 ${creditLimit}，已用 ${used}，本单 ${thisOrder}，超出 ${overBy}，已批准放行申请单 CO#${approvedOverrideId} 放行`,
          operator,
          { creditLimit, used, thisOrder, overBy, via: 'approved_override', approvedOverrideId },
        )
      }
    }

    const commercialBatch = orderRow.commercial_model === 'kit-v1' ? await commercialDispatch.select(conn,orderRow,commercialGroups,scopeWarehouseIds) : null
    if (commercialBatch) items=commercialBatch.items
    // Only new linked dispatches validate the entire current line set. Eligibility
    // must not hide extra unreserved/already-dispatched lines from the frozen identity.
    if (handlingLink) {
      const [linkedItems] = await conn.query('SELECT * FROM sale_order_items WHERE order_id=? ORDER BY id FOR SHARE', [id])
      handlingGuards.assertSaleItems(handlingLink, linkedItems, orderRow)
    }
    // 取「已占未发完」的行，再按新 items 或兼容的旧 itemIds 契约选择本批数量。
    let [itemRows] = await conn.query(
      'SELECT * FROM sale_order_items WHERE order_id = ? AND dispatched_qty < LEAST(reserved_qty, quantity) ORDER BY id',
      [id],
    )
    if (!itemRows.length) throw new AppError('该销售单已无可发货明细，请先占库', 400)
    itemRows = selectDispatchRows(itemRows, { items, itemIds })

    // 按发货仓库分组（缺省行仓库=订单头）；每行本次发货量 = 已占 - 已派发
    const groups = new Map()
    for (const r of itemRows) {
      const whId = r.warehouse_id != null ? Number(r.warehouse_id) : Number(orderRow.warehouse_id)
      const whName = r.warehouse_name || orderRow.warehouse_name
      assertInScope(scopeWarehouseIds, whId, '销售单')
      const shipQty = r.requested_ship_qty
      if (!groups.has(whId)) groups.set(whId, { warehouseId: whId, warehouseName: whName, items: [] })
      groups.get(whId).items.push({
        id: r.id,
        productId: r.product_id,
        productCode: r.product_code,
        productName: r.product_name,
        unit: r.unit,
        articleNumber: r.article_number || null,
        spec: r.spec || null,
        color: r.color || null,
        quantity: shipQty,
        allowDecimalQtySnapshot: r.allow_decimal_qty_snapshot,
      })
    }
    // 「只能整数」的商品不得按小数出库（迁移 254）。先校验两位精度，
    // 再检查商品整数策略；不依赖数据库舍入。
    await assertQtyPrecision(conn, [...groups.values()].flatMap(g => g.items).map((it, index) => ({
      productId: it.productId,
      qty: it.quantity,
      label: `第 ${index + 1} 行发货数量`,
    })))

    // 普通销售单现货硬闸门（与 kit-v1 sale.commercial-dispatch.js 对齐）：
    // 发起出库建任务前按 (productId, warehouseId) 升序核验本单所需现货（含既有未出库已派发量 + 本批派发量），
    // 阻断仅靠采购在途绑定的订单提前建任务抢锁他人现货容器。
    if (!commercialBatch) {
      const [allOrderItems] = await conn.query(
        'SELECT product_id, warehouse_id, dispatched_qty, shipped_qty FROM sale_order_items WHERE order_id = ? ORDER BY id',
        [id],
      )
      const unshippedByDim = new Map()
      for (const row of allOrderItems) {
        const wh = row.warehouse_id != null ? Number(row.warehouse_id) : Number(orderRow.warehouse_id)
        const key = `${Number(row.product_id)}:${wh}`
        const unshipped = Math.max(0, round2(Number(row.dispatched_qty || 0) - Number(row.shipped_qty || 0)))
        unshippedByDim.set(key, round2((unshippedByDim.get(key) || 0) + unshipped))
      }
      const dispatchByDim = new Map()
      for (const grp of groups.values()) {
        for (const it of grp.items) {
          const key = `${Number(it.productId)}:${Number(grp.warehouseId)}`
          const cur = dispatchByDim.get(key) || {
            productId: Number(it.productId),
            productName: it.productName,
            warehouseId: Number(grp.warehouseId),
            qty: unshippedByDim.get(key) || 0,
          }
          cur.qty = round2(cur.qty + Number(it.quantity))
          dispatchByDim.set(key, cur)
        }
      }
      const sortedChecks = [...dispatchByDim.values()].sort(
        (a, b) => a.productId - b.productId || a.warehouseId - b.warehouseId,
      )
      for (const chk of sortedChecks) {
        await assertOutboundPhysicalAvailable(conn, {
          productId: chk.productId,
          productName: chk.productName,
          warehouseId: chk.warehouseId,
          qty: chk.qty,
          reservationRefType: 'sale_order',
          reservationRefId: Number(id),
        })
      }
    }

    const { createForSaleOrder } = require('../warehouse-tasks/warehouse-tasks.sale-dispatch-command')
    const created = []
    for (const grp of groups.values()) {
      const { taskId, taskNo } = await createForSaleOrder({
        saleOrderId:   Number(orderRow.id),
        saleOrderNo:   orderRow.order_no,
        customerId:    Number(orderRow.customer_id),
        customerName:  orderRow.customer_name,
        warehouseId:   grp.warehouseId,
        warehouseName: grp.warehouseName,
        items:         grp.items,
        priority:      Number(orderRow.is_urgent) === 1 ? 1 : 2,
        conn,
      })
      if (commercialBatch) await commercialDispatch.record(conn,taskId,grp.warehouseId,commercialBatch.selected,id)
      created.push({ taskId, taskNo, warehouseName: grp.warehouseName })
    }
    // 标记本次已派发：按实际请求量累加，支持同一明细分多次创建任务。
    for (const r of itemRows) {
      const dispatchedQty = r.requested_ship_qty
      await conn.query(
        'UPDATE sale_order_items SET dispatched_qty = dispatched_qty + ? WHERE id = ?',
        [dispatchedQty, r.id],
      )
    }

    const last = created[created.length - 1]
    if (curStatus !== SALE_STATUS.PICKING) {
      // 首次发货：已占库(2)/部分占库(6) → 履约中(3)
      const rule = assertStatusAction('sale', 'ship', orderRow.status)
      await compareAndSetStatus(conn, {
        table: 'sale_orders', id,
        fromStatus: rule.from, toStatus: rule.to, entityName: '销售单',
        extraSet: { task_id: last.taskId, task_no: last.taskNo },
      })
    } else {
      // 继续发剩余行：订单已在履约中(3)，只更新最近任务字段
      await conn.query('UPDATE sale_orders SET task_id = ?, task_no = ? WHERE id = ?', [last.taskId, last.taskNo, id])
    }

    // 是否还有「已占未发」的行（用于事件描述与前端「继续发货」入口判断）
    const [[{ remaining }]] = await conn.query(
      'SELECT COUNT(*) AS remaining FROM sale_order_items WHERE order_id = ? AND dispatched_qty < LEAST(reserved_qty, quantity)',
      [id],
    )
    const partial = Number(remaining) > 0
    await appendSaleEvent(
      conn, id, 'ship_requested', partial ? '发起出库（部分）' : '发起出库',
      partial
        ? `本次对 ${itemRows.length} 条明细发起出库，还有 ${remaining} 条未发`
        : (created.length > 1 ? `已按 ${created.length} 个仓库分别创建出库任务` : `已创建仓库任务，等待拣货`),
      operator,
      { tasks: created, partial, remaining: Number(remaining) },
    )
    await completeOperationRequest(conn, requestState, {
      data: { tasks: created, partial, remaining: Number(remaining) },
      message: partial ? '已发起部分出库' : '出库任务已创建，等待仓库操作',
      resourceType: 'sale_order',
      resourceId: id,
    })
    if (creditOverrideResult?.approvedOverrideId != null) {
      await creditOverrideSvc.assertApprovalDeadline(conn, id, creditOverrideResult.approvedOverrideId)
    }
    await commitFulfillment(conn, 'sale', id)
    dispatchedWarehouses = [...groups.keys()]
    if (commercialBatch) return { tasks: created, partial, remaining: Number(remaining) }
  } catch (e) { await conn.rollback(); throw e }
  finally {
    conn.release()
    if (dispatchedWarehouses) await autoAssignAfterCommit(dispatchedWarehouses, 'auto_after_sale_dispatch')
  }
}

// 取消占库：按产品/数量释放（items 传 [{id, qty}]）或整单释放（items 为 null）。
// 释放后统计：全部行 reserved_qty=0 → 草稿(1)；仍有部分 → 部分占库(6)。
async function releaseStock(id, operator, items = null, scopeWarehouseIds = null, requestKey = null, commercialInput = {}) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const orderRow = await lockStatusRow(conn, { table: 'sale_orders', id, entityName: '销售单' })
    assertInScope(scopeWarehouseIds, orderRow.warehouse_id, '销售单')
    const handlingLink = await handlingGuards.readLink(conn, orderRow, 'sale_order', scopeWarehouseIds)
    commercialStore.assertModel(orderRow,commercialInput)
    commercialStore.assertRequestKey(orderRow.commercial_model,requestKey)
    const { expectedReserveFingerprint, expectedReservationEventId } = commercialInput
    const preview = orderRow.commercial_model !== 'kit-v1' && (expectedReserveFingerprint || expectedReservationEventId != null)
      ? { expectedReserveFingerprint: expectedReserveFingerprint ?? null, expectedReservationEventId: expectedReservationEventId ?? null }
      : null
    const [authRows] = await conn.query(preview
      ? 'SELECT * FROM sale_order_items WHERE order_id=? ORDER BY id FOR SHARE'
      : 'SELECT warehouse_id FROM sale_order_items WHERE order_id=?', [id])
    for (const r of authRows) assertInScope(scopeWarehouseIds,r.warehouse_id ?? orderRow.warehouse_id,'销售单')
    const requestState = await beginOperationRequest(conn, {
      requestKey,
      action: operationAction('release', id, orderRow),
      userId: operator?.userId ?? null,
    })
    await bindOrdinarySaleAction(conn, requestState, orderRow, 'sale.release', items, null, preview)
    if (requestState.replay) {
      await conn.rollback()
      return requestState.responseData ?? null
    }
    // 先按现有范围查原回执。已办成的释放本身就会改变占用，不再拿新状态否定原结果。
    if (preview && ((expectedReserveFingerprint && editFingerprint(orderRow, authRows) !== expectedReserveFingerprint)
      || (expectedReservationEventId != null && await latestReservationEventId(conn, id, true) !== expectedReservationEventId))) {
      throw new AppError('原占用已变化，请重新核对销售单后再释放', 409, 'SALE_RESERVATION_PREVIEW_CONFLICT')
    }
    commercialStore.assertRevision(orderRow,commercialInput)
    const isPicking = Number(orderRow.status) === SALE_STATUS.PICKING
    const rule = isPicking ? null : assertStatusAction('sale', 'release', orderRow.status)
    if (isPicking && (orderRow.commercial_model === 'kit-v1' || !Array.isArray(items) || !items.length)) {
      assertStatusAction('sale', 'release', orderRow.status)
    }
    if (isPicking) {
      const [pendingTasks] = await conn.query(
        `SELECT id, task_no, cancel_requested_at, adjustment_requested_at
           FROM warehouse_tasks
          WHERE sale_order_id = ? AND deleted_at IS NULL AND status NOT IN (7, 8)
            AND (cancel_requested_at IS NOT NULL OR adjustment_requested_at IS NOT NULL)
          LIMIT 1 FOR SHARE`,
        [id],
      )
      if (pendingTasks.length) {
        const pt = pendingTasks[0]
        throw new AppError(
          pt.cancel_requested_at
            ? `任务 ${pt.task_no} 正在等待逆向归还确认，暂不可释放预占`
            : `任务 ${pt.task_no} 有改单正在等待仓库确认，暂不可释放预占`,
          409,
        )
      }
    }
    if (handlingLink) {
      const [linkedItems] = await conn.query('SELECT * FROM sale_order_items WHERE order_id=? ORDER BY id FOR SHARE', [id])
      handlingGuards.assertSaleItems(handlingLink, linkedItems, orderRow)
    }

    if (Array.isArray(items) && items.length) {
      // 按产品/数量释放：先锁明细行，逐行 partialReleaseByProduct，回写 reserved_qty
      const [itemRows] = await conn.query('SELECT * FROM sale_order_items WHERE order_id = ? FOR UPDATE', [id])
      for (const row of itemRows) {
        assertInScope(scopeWarehouseIds, row.warehouse_id ?? orderRow.warehouse_id, '销售单')
      }
      const itemById = new Map(itemRows.map(r => [Number(r.id), r]))
      const requestedIds = new Set(items.map(item => Number(item.id)))
      if (requestedIds.size !== items.length) throw new AppError('释放占库不能重复提交同一明细行', 400)
      const resolvedItems = items.map(it => {
        const row = itemById.get(Number(it.id))
        if (!row) throw new AppError(`明细行 ${it.id} 不存在`, 400)
        return { it, row, whId: Number(row.warehouse_id ?? orderRow.warehouse_id) }
      })
      await assertQtyPrecision(conn, resolvedItems.map(({ it, row }) => ({
        productId: row.product_id,
        qty: it.qty, label: '释放占库数量',
      })))
      // 按 (product_id, warehouse_id) 升序加锁释放，与占库/改单保持统一锁序防死锁
      resolvedItems.sort((a, b) => Number(a.row.product_id) - Number(b.row.product_id) || a.whId - b.whId)
      if (isPicking) {
        await lockStockDimensions(conn, resolvedItems.map(r => ({ product_id: Number(r.row.product_id), warehouse_id: Number(r.whId) })))
      }
      const released = []
      for (const { it, row, whId } of resolvedItems) {
        const qty = Number(it.qty)
        if (!(qty > 0)) continue
        const already = Number(row.reserved_qty) || 0
        if (isPicking) {
          // 履约中(3)仅允许释放「未派发且仍处于在途绑定」的预占量，不影响已派发任务与已发部分，用于疏通采购短装解绑死锁
          const unDispatchedReserved = Math.max(0, round2(already - (Number(row.dispatched_qty) || 0)))
          const [[boundRow]] = await conn.query(
            `SELECT COALESCE(SUM(qty), 0) AS bound_qty FROM sale_order_expected_bindings
              WHERE sale_order_id=? AND sale_order_item_id=? AND product_id=? AND warehouse_id=? AND released_at IS NULL FOR UPDATE`,
            [id, row.id, row.product_id, whId],
          )
          const activeBoundQty = round2(Number(boundRow?.bound_qty || 0))
          const maxReleasable = round2(Math.min(unDispatchedReserved, activeBoundQty))
          if (qty > maxReleasable + 1e-6) {
            throw new AppError(
              `履约中销售单仅支持释放未派发且在途绑定的预占量，商品「${row.product_name}」当前最多可释放 ${maxReleasable}`,
              409,
              'SALE_PICKING_RELEASE_EXCEEDS_UNBOUND',
            )
          }
        } else if (qty > already + 1e-6) {
          throw new AppError(`商品「${row.product_name}」释放数量 ${qty} 超过已占量 ${already}`, 400)
        }
        await partialReleaseByProduct(conn, {
          refType: 'sale_order', refId: Number(orderRow.id),
          saleOrderItemId: isPicking ? Number(row.id) : null,
          productId: row.product_id, warehouseId: whId, qty,
        })
        await conn.query(
          'UPDATE sale_order_items SET reserved_qty = reserved_qty - ? WHERE id = ?',
          [qty, row.id],
        )
        released.push({ itemId: Number(row.id), qty, warehouseId: whId, unit: row.unit })
      }
      if (isPicking) {
        await appendSaleEvent(conn, id, 'released', '释放未派发在途预占',
          `销售单 ${orderRow.order_no} 履约中已释放部分未派发在途预占`,
          operator, { released })
      } else {
        const [[{ remaining }]] = await conn.query(
          'SELECT COALESCE(SUM(reserved_qty), 0) AS remaining FROM sale_order_items WHERE order_id = ?',
          [id],
        )
        const toStatus = Number(remaining) === 0 ? SALE_STATUS.DRAFT : SALE_STATUS.PARTIAL_RESERVED
        await compareAndSetStatus(conn, {
          table: 'sale_orders', id,
          fromStatus: rule.from, toStatus, entityName: '销售单',
        })
        await appendSaleEvent(conn, id, 'released',
          toStatus === SALE_STATUS.DRAFT ? '取消占库' : '部分取消占库',
          toStatus === SALE_STATUS.DRAFT ? `销售单 ${orderRow.order_no} 已取消占库并恢复草稿` : `销售单 ${orderRow.order_no} 已释放部分预占`,
          operator, { released })
      }
    } else {
      // 整单释放
      const [scopeRows] = await conn.query('SELECT id, warehouse_id, reserved_qty, unit FROM sale_order_items WHERE order_id = ? FOR UPDATE', [id])
      for (const row of scopeRows) assertInScope(scopeWarehouseIds, row.warehouse_id ?? orderRow.warehouse_id, '销售单')
      await releaseByRef(conn, 'sale_order', id)
      await conn.query('UPDATE sale_order_items SET reserved_qty = 0 WHERE order_id = ?', [id])
      await compareAndSetStatus(conn, {
        table: 'sale_orders', id,
        fromStatus: rule.from, toStatus: SALE_STATUS.DRAFT, entityName: '销售单',
      })
      const released = scopeRows.filter(row => Number(row.reserved_qty) > 0)
        .map(row => ({ itemId: Number(row.id), qty: Number(row.reserved_qty), warehouseId: Number(row.warehouse_id ?? orderRow.warehouse_id), unit: row.unit }))
      await appendSaleEvent(conn, id, 'released', '取消占库', `销售单 ${orderRow.order_no} 已取消占库并恢复草稿`, operator, { released })
    }
    await completeOperationRequest(conn, requestState, {
      data: null,
      message: '已释放预占库存',
      resourceType: 'sale_order',
      resourceId: id,
    })
    await commitFulfillment(conn, 'sale', id)
  } catch (e) { await conn.rollback(); throw e }
  finally { conn.release() }
}

async function closeCommercialRemainder(conn, order) {
  const groups=await commercialStore.loadGroups(conn,order.id,{lock:true})
  const [dispatch]=await conn.query(`SELECT dg.group_id,dg.quantity FROM sale_dispatch_groups dg JOIN warehouse_tasks wt ON wt.id=dg.task_id
    JOIN sale_commercial_groups g ON g.id=dg.group_id WHERE g.order_id=? AND wt.status=7 AND wt.deleted_at IS NULL ORDER BY dg.id FOR SHARE`,[order.id])
  const actual=new Map(); for (const d of dispatch) actual.set(Number(d.group_id),(actual.get(Number(d.group_id))||0)+Number(d.quantity))
  const targets=groups.map(g=>({...g,retained:true,targetQty:actual.get(g.id)||0}))
  const [physical]=await conn.query('SELECT * FROM sale_order_items WHERE order_id=? FOR UPDATE',[order.id])
  const products=new Map(physical.map(p=>[Number(p.product_id),{code:p.product_code,name:p.product_name,unit:p.unit,article_number:p.article_number,spec:p.spec,color:p.color}]))
  const warehouses=new Map(physical.map(p=>[Number(p.warehouse_id),{name:p.warehouse_name}]))
  const resolved=commercialResolver.materialize(targets,products,warehouses)
  const basis = {orderGross:order.total_amount, discount:order.discount_amount}
  if (order.cash_policy == null) assertLegacyCut(basis,resolved.total)
  const discount = cashNumber(storedCashCents(resolved.total) - financialTarget(basis,resolved.total))
  await commercialStore.save(conn,order.id,Number(order.commercial_revision)+1,resolved)
  await conn.query('UPDATE sale_orders SET discount_amount=? WHERE id=?',[discount,order.id])
  await conn.query(`UPDATE sale_order_items soi SET reserved_qty=(SELECT COALESCE(SUM(sr.qty),0) FROM stock_reservations sr
    WHERE sr.ref_type='sale_order' AND sr.ref_id=soi.order_id AND sr.product_id=soi.product_id AND sr.warehouse_id=soi.warehouse_id AND sr.status=1),dispatched_qty=shipped_qty WHERE order_id=?`,[order.id])
}

// 销售持有整单取消的事务、状态、变更记录及回执。部分实发按原规则关闭剩余。
async function cancel(id, operator, scopeWarehouseIds = null, requestKey = null, commercialInput = {}) {
  normalizeReason(commercialInput.changeReason)
  const conn = await pool.getConnection()
  const releasedWarehouses = []
  let committed = false
  try {
    // PDA 首拣锁仓库任务，不锁销售单。取消取得任务锁后必须看见此前已提交的容器锁。
    // 只设置本次事务，避免沿用事务前段的快照，也无需在库存维度前加容器行锁。
    await conn.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
    await conn.beginTransaction()
    const orderRow = await lockStatusRow(conn, { table: 'sale_orders', id, entityName: '销售单' })
    assertInScope(scopeWarehouseIds, orderRow.warehouse_id, '销售单')
    await handlingGuards.readLink(conn, orderRow, 'sale_order', scopeWarehouseIds)
    commercialStore.assertModel(orderRow,commercialInput)
    commercialStore.assertRequestKey(orderRow.commercial_model,requestKey)
    const [authRows] = await conn.query('SELECT warehouse_id FROM sale_order_items WHERE order_id=?',[id])
    for (const r of authRows) assertInScope(scopeWarehouseIds,r.warehouse_id ?? orderRow.warehouse_id,'销售单')
    const action = operationAction('cancel', id, orderRow)
    const requestFingerprint = await assertChangeRequest(conn, { requestKey, action, userId: operator?.userId, payload: commercialInput })
    const requestState = await beginOperationRequest(conn, { requestKey, action, userId: operator?.userId ?? null })
    await bindChangeRequest(conn, requestState, requestFingerprint)
    if (requestState.replay) {
      if (operator) operator.changeAuditHandled = true
      await conn.rollback()
      return requestState.responseData ?? null
    }
    const ordinaryReturnContext=orderRow.commercial_model!=='kit-v1'
      ? await require('./sale.ordinary-return-money').assertCloseRemainder(conn,orderRow) : null
    const previousDimensions = await captureDimensions(conn, 'sale', id)
    commercialStore.assertRevision(orderRow,commercialInput)
    const rule = assertStatusAction('sale', 'cancel', orderRow.status)
    const before = await captureSaleSnapshot(conn, id, orderRow)
    let warehouseTaskIds = []
    const recordCancellation = saleEventId => recordSaleChange(conn, { orderRow, before, operator, changeReason: commercialInput.changeReason, requestState, requestFingerprint, commercial: orderRow.commercial_model === 'kit-v1', saleEventId, phase: 'cancellation_requested', warehouseTaskIds })

    if (Number(orderRow.status) === 2 || Number(orderRow.status) === 6) {
      const [scopeRows] = await conn.query('SELECT warehouse_id FROM sale_order_items WHERE order_id = ? FOR UPDATE', [id])
      for (const row of scopeRows) assertInScope(scopeWarehouseIds, row.warehouse_id ?? orderRow.warehouse_id, '销售单')
      await releaseByRef(conn, 'sale_order', id)
      await conn.query('UPDATE sale_order_items SET reserved_qty = 0 WHERE order_id = ?', [id])
    }

    if (Number(orderRow.status) === 3) {
      const taskSvc = require('../warehouse-tasks/warehouse-tasks.service')
      // 分仓单可有多个任务。销售统一取消活跃任务，保留已出库任务。
      const [tasks] = await conn.query(
        'SELECT id, status, warehouse_id FROM warehouse_tasks WHERE sale_order_id = ? AND deleted_at IS NULL',
        [id],
      )
      for (const task of tasks) assertInScope(scopeWarehouseIds, task.warehouse_id, '销售单')
      warehouseTaskIds = tasks.filter(t => ![7, 8].includes(Number(t.status))).map(t => Number(t.id))
      const activeTasks = tasks.filter(t => ![7, 8].includes(Number(t.status)))
      const shippedTasks = tasks.filter(t => Number(t.status) === 7)
      if (!tasks.length) {
        throw new AppError('销售单处于拣货中但未关联仓库任务，请先排查异常', 409)
      }
      const isKit = orderRow.commercial_model === 'kit-v1'
      const releaseOrderReservation = isKit ? null : transaction => releaseByRef(transaction, 'sale_order', id)
      for (const t of activeTasks) {
        const releasedWarehouse = await taskSvc.cancelForSaleWithinTransaction(conn, t.id, {
          saleOrderId: Number(id),
          operator,
          releaseOrderReservation,
        })
        if (releasedWarehouse) releasedWarehouses.push(releasedWarehouse)
      }
      // 普通单补齐没有活跃任务时的释放。套单保留已拣待归还的预占。
      if (isKit) await require('./sale.commercial-cancellation').releaseUnpicked(conn, id)
      else await releaseOrderReservation(conn)
      // 部分已发：有货已经发出，不能整单取消，改为按实发精简明细——未发过的行整行删除，
      // 发了一部分的行把数量降到实发量，这样订单里剩下的每一行都是"要求数量=实发数量"，
      // 状态就能老老实实显示"已出库"，不需要再挂一个"部分发货"的特殊标记。
      // 原始要求数量记录进事件里，供事后追溯本单原本要发多少。
      if (shippedTasks.length > 0 && orderRow.commercial_model === 'kit-v1') {
        await closeCommercialRemainder(conn,orderRow)
        await require('./sale.shipment-command').recomputeSaleReceivable(conn,id)
        await cancelPendingCreditOverrides(conn, id)
        await compareAndSetStatus(conn,{table:'sale_orders',id,fromStatus:[3],toStatus:4,entityName:'销售单'})
        const saleEventId = await appendSaleEvent(conn,id,'partial_ship_closed','关闭剩余未发','按真实商业实发结案，原快照保留',operator)
        await recordCancellation(saleEventId)
        await completeOperationRequest(conn,requestState,{data:null,message:'已关闭剩余未发',resourceType:'sale_order',resourceId:id})
        await commitFulfillment(conn,'sale',id,previousDimensions)
        committed = true
        return
      }
      if (shippedTasks.length > 0) {
        const originalTotal = Number(orderRow.total_amount) || 0
        const originalDiscount = Number(orderRow.discount_amount) || 0
        const closedCash=ordinaryReturnContext?require('./sale.ordinary-return-money').closedMoney(ordinaryReturnContext):null
        const [itemRows] = await conn.query(
          'SELECT id, product_id, product_name, quantity, shipped_qty, unit_price FROM sale_order_items WHERE order_id = ? FOR UPDATE',
          [id],
        )
        const removed = []
        const trimmed = []
        const deleteIds = []
        for (const item of itemRows) {
          const shipped = Number(item.shipped_qty)
          const qty = Number(item.quantity)
          if (shipped <= 0) {
            deleteIds.push(item.id)
            removed.push({ productId: item.product_id, productName: item.product_name, quantity: qty })
          } else if (shipped < qty) {
            await conn.query(
              'UPDATE sale_order_items SET quantity = ?, entry_qty = ROUND(? / COALESCE(NULLIF(conversion_rate, 0), 1), 2), amount = ?, reserved_qty = ?, dispatched_qty = ? WHERE id = ?',
              [shipped, shipped, closedCash?closedCash.lines.get(Number(item.id)):round2(shipped*Number(item.unit_price)), shipped, shipped, item.id],
            )
            trimmed.push({ productId: item.product_id, productName: item.product_name, fromQuantity: qty, toQuantity: shipped })
          }
        }
        if (deleteIds.length) {
          await conn.query('DELETE FROM sale_order_items WHERE id IN (?)', [deleteIds])
        }
        const [[{ total }]] = await conn.query(
          'SELECT COALESCE(SUM(amount), 0) AS total FROM sale_order_items WHERE order_id = ?',
          [id],
        )
        const closedDiscount = calculateDiscountApplied({
          discount: originalDiscount,
          shippedGross: Number(total),
          orderGross: originalTotal,
        })
        await conn.query(
          'UPDATE sale_orders SET total_amount = ?, discount_amount = ? WHERE id = ?',
          [closedCash?closedCash.gross:total,closedCash?closedCash.discount:closedDiscount,id],
        )
        await require('./sale.shipment-command').recomputeSaleReceivable(conn, id,ordinaryReturnContext)
        await cancelPendingCreditOverrides(conn, id)

        await compareAndSetStatus(conn, {
          table: 'sale_orders', id,
          fromStatus: [3], toStatus: 4, entityName: '销售单',
        })
        const saleEventId = await appendSaleEvent(
          conn, id, 'partial_ship_closed', '关闭剩余未发',
          `销售单 ${orderRow.order_no} 已发部分保留，未发商品已从明细中移除，按实发结案`,
          operator,
          { removed, trimmed },
        )
        await recordCancellation(saleEventId)
        await completeOperationRequest(conn, requestState, {
          data: null, message: '已关闭剩余未发', resourceType: 'sale_order', resourceId: id,
        })
        await commitFulfillment(conn, 'sale', id, previousDimensions)
        committed = true
        return
      }
      // 无实发（没有任何已出库任务）的执行期取消：整单作废，明细的已占/已派发投影必须归零。
      // 2026-09-17 验收修复：此前只释放预占账与取消任务，sale_order_items 仍留着
      // reserved_qty/dispatched_qty，取消单继续显示「已占/已派发」，与预占账（已 release）不一致，
      // 也让任何以明细列为口径的下游功能读到错误的占用（开发库已累积 56 张此类单据）。
      if(orderRow.commercial_model!=='kit-v1')await conn.query(
        'UPDATE sale_order_items SET reserved_qty = 0, dispatched_qty = 0 WHERE order_id = ?',
        [id],
      )
      else await conn.query('UPDATE sale_order_items SET dispatched_qty=0 WHERE order_id=?',[id])
    }

    await cancelPendingCreditOverrides(conn, id)
    await compareAndSetStatus(conn, {
      table: 'sale_orders',
      id,
      fromStatus: rule.from,
      toStatus: rule.to,
      entityName: '销售单',
    })
    const saleEventId = await appendSaleEvent(conn, id, 'cancelled', '取消订单', `销售单已取消`, operator)
    await recordCancellation(saleEventId)
    await completeOperationRequest(conn, requestState, {
      data: null, message: '已取消', resourceType: 'sale_order', resourceId: id,
    })
    await commitFulfillment(conn, 'sale', id, previousDimensions)
    committed = true
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
    if (committed && releasedWarehouses.length) await autoAssignAfterCommit(releasedWarehouses, 'auto_after_sale_cancel')
  }
}

// 删除订单：仅 CANCELLED(5) 可删
async function deleteOrder(id, operator, scopeWarehouseIds = null, requestKey = null, commercialInput = {}) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    // Auth/model checks precede replay, including a soft-deleted resource's original receipt.
    const [[order]] = await conn.query('SELECT * FROM sale_orders WHERE id=? FOR UPDATE',[id])
    if (!order) throw new AppError('订单不存在',404)
    assertInScope(scopeWarehouseIds,order.warehouse_id,'销售单')
    const handlingLink = await handlingGuards.readLink(conn, order, 'sale_order', scopeWarehouseIds)
    commercialStore.assertModel(order,commercialInput)
    commercialStore.assertRequestKey(order.commercial_model,requestKey)
    const [authRows] = await conn.query('SELECT warehouse_id FROM sale_order_items WHERE order_id=?',[id])
    for(const r of authRows)assertInScope(scopeWarehouseIds,r.warehouse_id ?? order.warehouse_id,'销售单')
    const requestState = await beginOperationRequest(conn, {
      requestKey,action:operationAction('delete',id,order),userId:operator?.userId ?? null,
    })
    if(requestState.replay){await conn.rollback();return requestState.responseData ?? null}
    commercialStore.assertRevision(order,commercialInput)
    if(order.deleted_at)throw new AppError('订单不存在',404)
    await handlingGuards.assertDeleteClosed(conn, order, handlingLink)
    const [pending]=await conn.query('SELECT id FROM warehouse_tasks WHERE sale_order_id=? AND deleted_at IS NULL AND (cancel_requested_at IS NOT NULL OR adjustment_requested_at IS NOT NULL) ORDER BY id FOR SHARE',[id])
    if(pending.length)throw new AppError('请先完成仓库实物归还或改单确认再删除销售单',409,order.commercial_model==='kit-v1'?'SALE_COMMERCIAL_PHYSICAL_RETURN_PENDING':'SALE_PHYSICAL_RETURN_PENDING')
    assertStatusAction('sale', 'delete', order.status)
    const [scopeRows] = await conn.query('SELECT warehouse_id FROM sale_order_items WHERE order_id = ? FOR UPDATE', [id])
    for (const row of scopeRows) assertInScope(scopeWarehouseIds, row.warehouse_id ?? order.warehouse_id, '销售单')
    await conn.query('UPDATE sale_orders SET deleted_at=NOW() WHERE id=? AND deleted_at IS NULL', [id])
    await completeOperationRequest(conn, requestState, {
      data: null, message: '订单删除成功', resourceType: 'sale_order', resourceId: id,
    })
    await commitFulfillment(conn, 'sale', id)
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

async function commercialPreview(id,input) {
  const conn=await pool.getConnection()
  try {
    await conn.query('START TRANSACTION READ ONLY')
    const [[order]]=await conn.query('SELECT * FROM sale_orders WHERE id=? AND deleted_at IS NULL',[id])
    if(!order)throw new AppError('销售单不存在',404)
    assertInScope(input.scopeWarehouseIds,order.warehouse_id,'销售单')
    const [physical]=await conn.query('SELECT * FROM sale_order_items WHERE order_id=?',[id])
    for(const p of physical)assertInScope(input.scopeWarehouseIds,p.warehouse_id ?? order.warehouse_id,'销售单')
    commercialStore.assertModel(order,input,{allowEdit:true})
    await assertEditBaseline(conn,order,input)
    commercialStore.assertRevision(order,input)
    assertStatusAction('sale',Number(order.status)===1?'edit':'adjust',order.status)
    // Executing adjustment headers are read-only, as in the write endpoint.
    const effective=Number(order.status)===1?input:{...input,customerId:Number(order.customer_id),warehouseId:Number(order.warehouse_id)}
    const saved = order.commercial_model === 'kit-v1' ? await commercialStore.loadGroups(conn,id)
      : legacyPreviewGroups(physical, effective.commercialGroups, order)
    const result=await require('./sale.commercial-preview').resolvePreview(conn,effective,saved)
    await conn.commit();return {...result,commercialModel:'kit-v1',commercialRevision:Number(order.commercial_revision)}
  }catch(e){await conn.rollback();throw e}finally{conn.release()}
}
/** 受控在途改绑：在不释放客户预占的前提下，将在途采购绑定从原采购单迁移到目标已批准采购单。 */
async function rebindExpectedPurchase(id, {
  fromPurchaseOrderId, toPurchaseOrderId, productId, warehouseId, qty = null,
  operator = null, scopeWarehouseIds = null, requestKey = null,
} = {}) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const orderRow = await lockStatusRow(conn, {
      table: 'sale_orders', id,
      columns: 'id, order_no, status, warehouse_id, commercial_model',
      entityName: '销售单',
    })
    // 复核主单及全部明细行发货仓范围（与 reserve/release/ship/cancel 一致，且须在幂等回放之前）
    assertInScope(scopeWarehouseIds, orderRow.warehouse_id, '销售单')
    assertInScope(scopeWarehouseIds, warehouseId, '销售单')
    const [itemScopeRows] = await conn.query(
      'SELECT warehouse_id FROM sale_order_items WHERE order_id = ? FOR SHARE',
      [id],
    )
    for (const r of itemScopeRows) {
      assertInScope(scopeWarehouseIds, r.warehouse_id ?? orderRow.warehouse_id, '销售单')
    }
    const requestState = await beginOperationRequest(conn, {
      requestKey,
      action: saleOperationAction('rebind_expected', id),
      userId: operator?.userId ?? null,
    })
    if (requestState.replay) {
      await require('./sale.ordinary-receipt').assertExpectedRebind(conn, requestState.responseData, scopeWarehouseIds, true)
      await conn.rollback()
      return requestState.responseData ?? null
    }
    if (![SALE_STATUS.RESERVED, SALE_STATUS.PICKING, SALE_STATUS.PARTIAL_RESERVED].includes(Number(orderRow.status))) {
      throw new AppError('当前销售单状态不支持改绑在途采购', 409, 'SALE_REBIND_STATUS_INVALID')
    }
    if (orderRow.commercial_model === 'kit-v1') {
      throw new AppError('套件单暂不支持手工改绑在途采购，请通过套件占库调整', 409, 'KIT_REBIND_NOT_SUPPORTED')
    }
    // 数量精度检查下沉至 rebindExpectedBindingWithinTx（锁 PO 之后），避免 product_items S-lock 先于 PO 锁导致 ABBA 死锁
    const result = await rebindExpectedBindingWithinTx(conn, {
      saleOrderId: Number(id),
      fromPurchaseOrderId,
      toPurchaseOrderId,
      productId,
      warehouseId,
      qty,
      scopeWarehouseIds,
    })
    await appendSaleEvent(
      conn, id, 'expected_rebound', '改绑在途采购',
      `在途预占 ${result.movedQty} 已从采购单 ${result.fromOrderNo} 改绑至 ${result.toOrderNo}`,
      operator, result,
    )
    await completeOperationRequest(conn, requestState, {
      data: result,
      message: '在途采购改绑成功',
      resourceType: 'sale_order',
      resourceId: id,
    })
    await commitFulfillment(conn, 'sale', id)
    notifyFulfillment('purchase', result.fromPurchaseOrderId)
    notifyFulfillment('purchase', result.toPurchaseOrderId)
    return result
  } catch (e) { await conn.rollback(); throw e }
  finally { conn.release() }
}

async function updateUrgent(id, { isUrgent, operator, scopeWarehouseIds = null, requestKey }) {
  const { beginOrderChange } = require('../document-activity/order-change-receipt')
  const nextUrgent = Boolean(isUrgent)
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const orderRow = await lockStatusRow(conn, {
      table: 'sale_orders',
      id,
      columns: 'id, order_no, status, is_urgent, warehouse_id',
      entityName: '销售单',
    })
    assertInScope(scopeWarehouseIds, orderRow.warehouse_id, '销售单')
    const [itemWhRows] = await conn.query(
      'SELECT DISTINCT warehouse_id FROM sale_order_items WHERE order_id = ?',
      [id],
    )
    for (const r of itemWhRows) {
      assertInScope(scopeWarehouseIds, r.warehouse_id ?? orderRow.warehouse_id, '销售单')
    }
    const request = await beginOrderChange(conn, {
      requestKey, action: saleOperationAction('urgent', id), userId: operator?.userId,
      payload: { isUrgent: nextUrgent },
    })
    if (request.replay) {
      await conn.rollback()
      return request.responseData
    }
    const status = Number(orderRow.status)
    if (status === SALE_STATUS.SHIPPED || status === SALE_STATUS.CANCELLED) {
      throw new AppError('已出库或已取消的销售单不允许修改加急状态', 409, 'SALE_URGENT_TERMINAL_FORBIDDEN')
    }

    await conn.query(
      'UPDATE sale_orders SET is_urgent = ? WHERE id = ?',
      [nextUrgent ? 1 : 0, id],
    )
    const [taskUpd] = await conn.query(
      `UPDATE warehouse_tasks
          SET priority = ?
        WHERE sale_order_id = ?
          AND deleted_at IS NULL
          AND status NOT IN (?)`,
      [nextUrgent ? 1 : 2, id, WT_STATUS_TERMINAL],
    )
    const syncedTaskCount = Number(taskUpd.affectedRows || 0)
    await appendSaleEvent(
      conn,
      id,
      'urgent_updated',
      nextUrgent ? '设为加急' : '取消加急',
      syncedTaskCount > 0
        ? `已同步更新 ${syncedTaskCount} 个进行中仓库任务为${nextUrgent ? '加急' : '普通'}`
        : (nextUrgent ? '派发仓库任务时将自动标记为加急' : '已恢复为普通优先级'),
      operator,
      { isUrgent: nextUrgent, syncedTaskCount },
    )
    const data = { id: Number(id), isUrgent: nextUrgent, syncedTaskCount }
    await completeOperationRequest(conn, request, { data, resourceType: 'sale_order', resourceId: id })
    await conn.commit()
    return data
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

module.exports = {
  commercialPreview,
  findAll,
  findById,
  create,
  update,
  updateUrgent,
  requestAdjustment,
  submitAdjustmentRequest,
  listAdjustmentRequests,
  cancelAdjustmentRequest,
  reportAdjustmentIntercept,
  confirmAdjustmentRequestByErp,
  approveAdjustmentRequest,
  rejectAdjustmentRequest,
  getReservePreview,
  reserveStock,
  rebindExpectedPurchase,
  releaseStock,
  ship,
  assertCreditWithinLimit,
  cancel,
  deleteOrder,
  syncPickingByWarehouseTaskWithinTransaction,
  syncShippedByWarehouseTaskWithinTransaction,
}
