'use strict'

/**
 * 销售提交申请后挂起目标仓库任务。PDA 回报现场能否截停，
 * ERP 依据可截停回报确认改单，或撤回申请并恢复原任务。
 */

const { pool } = require('../../config/db')
const AppError = require('../../utils/AppError')
const { assertReservationLedger } = require('./sale.reservation-ledger')
const { assertInScope, scopeFilter } = require('../../utils/warehouseScope')
const { assertSaleDocumentInScope } = require('../../utils/saleDocumentScope')
const { lockStatusRow } = require('../../utils/statusTransition')
const { generateDailyCode } = require('../../utils/codeGenerator')
const { roundQty } = require('../../utils/unitConversion')
const { cashNumber, sumCashCents } = require('../../utils/cashMoney')
const { beginResourceOperationRequest, completeOperationRequest } = require('../../utils/operationRequest')
const { resetLockOrder } = require('../../utils/lockOrder')
const { assertStatusAction } = require('../../constants/documentStatusRules')
const { WT_STATUS_ACTIVE } = require('../../constants/warehouseTaskStatus')
const { SALE_STATUS } = require('../../constants/saleOrderStatus')
const { normalizeFixedSaleItems, originalSaleItems } = require('./sale.shipping-quantity')
const { assertDiscountWithinTotal } = require('./sale.contracts')
const { assertEditBaseline } = require('./sale.edit-baseline')
const { appendSaleEvent } = require('./sale.events')
const { assertCreditForAdjustedOrder, executeAdjustmentWithConn, planSingleTaskAdjustment, assertTaskPlanCanShip } = require('./sale.adjust-command')
const commercialStore = require('./sale.commercial-store')
const commercialResolver = require('./sale.commercial-resolver')
const handlingGuards = require('../disposal/disposal.handling.target-guards')
const { WT_EVENT, record: recordWtEvent } = require('../warehouse-tasks/warehouse-task-events.service')
const { assertTaskScope, logSideEffectFailure } = require('../warehouse-tasks/warehouse-tasks.helpers')
const { commitFulfillment } = require('../fulfillment/fulfillment.refresh')

const ADJUSTMENT_REQUEST_STATUS = Object.freeze({
  PENDING: 1,
  APPROVED: 2,
  REJECTED: 3,
  CANCELLED: 4,
  INTERCEPTABLE: 5,
  NOT_INTERCEPTABLE: 6,
})

const STATUS_LABEL = Object.freeze({
  1: '待PDA核查截停',
  2: 'ERP已确认生效',
  3: '已拒绝',
  4: 'ERP已撤回',
  5: 'PDA已回报可截停，待ERP确认',
  6: 'PDA回报无法截停，待ERP处理',
})

function safeParseJson(raw, fallback) {
  if (raw == null) return fallback
  if (typeof raw === 'object') return raw
  try { return JSON.parse(raw) } catch { return fallback }
}

function fmtRequest(row) {
  if (!row) return null
  return {
    id: Number(row.id),
    requestNo: row.request_no,
    saleOrderId: Number(row.sale_order_id),
    saleOrderNo: row.sale_order_no,
    warehouseTaskId: Number(row.warehouse_task_id),
    taskNo: row.task_no || null,
    taskStatus: row.task_status != null ? Number(row.task_status) : null,
    warehouseId: Number(row.warehouse_id),
    warehouseName: row.warehouse_name || null,
    customerName: row.customer_name || null,
    status: Number(row.status),
    statusName: STATUS_LABEL[Number(row.status)] || '未知',
    diffSnapshot: safeParseJson(row.diff_snapshot_json, { items: [], oldTotal: 0, newTotal: 0 }),
    reason: row.reason || null,
    requestedBy: row.requested_by != null ? Number(row.requested_by) : null,
    requestedByName: row.requested_by_name || null,
    requestedAt: row.requested_at || null,
    reviewedBy: row.reviewed_by != null ? Number(row.reviewed_by) : null,
    reviewedByName: row.reviewed_by_name || null,
    reviewedAt: row.reviewed_at || null,
    reviewRemark: row.review_remark || null,
    pdaInterceptStatus: row.pda_intercept_status != null ? Number(row.pda_intercept_status) : 0,
    pdaReportedBy: row.pda_reported_by != null ? Number(row.pda_reported_by) : null,
    pdaReportedByName: row.pda_reported_by_name || null,
    pdaReportedAt: row.pda_reported_at || null,
    pdaReportRemark: row.pda_report_remark || null,
    pdaDeviceId: row.pda_device_id != null ? Number(row.pda_device_id) : null,
    adjustmentId: row.adjustment_id != null ? Number(row.adjustment_id) : null,
    adjustmentNo: row.adjustment_no || null,
  }
}

/**
 * 构造改前 vs 改后逐商品差异快照，供 ERP 状态条与 PDA 审批弹窗直观展示。
 */
function buildDiffSnapshot(oldItemRows, newFoldedItems, { oldTotal, newTotal, targetWarehouseId = null }) {
  const oldByPid = new Map()
  for (const r of oldItemRows) {
    const wid = Number(r.warehouse_id ?? targetWarehouseId ?? 0)
    if (targetWarehouseId != null && wid !== Number(targetWarehouseId)) continue
    const pid = Number(r.product_id)
    const prev = oldByPid.get(pid)
    if (prev) {
      prev.oldQty = roundQty(prev.oldQty + Number(r.quantity))
    } else {
      oldByPid.set(pid, {
        productId: pid,
        productCode: r.product_code || '',
        productName: r.product_name || `商品#${pid}`,
        unit: r.unit || '',
        oldQty: roundQty(Number(r.quantity)),
        oldPrice: r.unit_price != null ? Number(r.unit_price) : null,
      })
    }
  }

  const newByPid = new Map()
  for (const it of newFoldedItems) {
    const pid = Number(it.productId)
    const prev = newByPid.get(pid)
    if (prev) {
      prev.newQty = roundQty(prev.newQty + Number(it.quantity))
    } else {
      newByPid.set(pid, {
        productId: pid,
        productCode: it.productCode || '',
        productName: it.productName || `商品#${pid}`,
        unit: it.unit || '',
        newQty: roundQty(Number(it.quantity)),
        newPrice: it.unitPrice != null ? Number(it.unitPrice) : null,
      })
    }
  }

  const allPids = [...new Set([...oldByPid.keys(), ...newByPid.keys()])].sort((a, b) => a - b)
  const items = []
  for (const pid of allPids) {
    const o = oldByPid.get(pid)
    const n = newByPid.get(pid)
    const oldQty = o ? o.oldQty : 0
    const newQty = n ? n.newQty : 0
    const delta = roundQty(newQty - oldQty)
    const oldPrice = o?.oldPrice ?? null
    const newPrice = n?.newPrice ?? null
    const priceChanged = oldPrice != null && newPrice != null && Math.abs(newPrice - oldPrice) > 1e-6
    if (Math.abs(delta) < 1e-6 && !priceChanged && o && n) continue
    items.push({
      productId: pid,
      productCode: n?.productCode || o?.productCode || '',
      productName: n?.productName || o?.productName || `商品#${pid}`,
      unit: n?.unit || o?.unit || '',
      oldQty,
      newQty,
      delta,
      oldPrice,
      newPrice,
      changeType: !o ? 'add' : (!n || newQty <= 0 ? 'remove' : (delta > 0 ? 'increase' : (delta < 0 ? 'decrease' : 'price'))),
    })
  }
  return {
    items,
    oldTotal: Number(oldTotal) || 0,
    newTotal: Number(newTotal) || 0,
  }
}

function assertApprovedTaskChange(saved, oldTaskRows, folded, totals) {
  // 历史申请可能曾用整单数量减去本任务数量。不能让已审核的减量变成实际增量。
  const current = buildDiffSnapshot(oldTaskRows, folded, totals)
  const fields = ['productId', 'oldQty', 'newQty', 'delta', 'oldPrice', 'newPrice', 'changeType']
  if (!Array.isArray(saved?.items) || saved.oldTotal !== current.oldTotal || saved.newTotal !== current.newTotal
    || saved.items.length !== current.items.length
    || current.items.some((line, i) => fields.some(field => line[field] !== saved.items[i]?.[field]))) {
    throw new AppError('目标任务的实际变更与改单申请不一致，请撤回后重新提交并核查截停', 409, 'SALE_ADJUSTMENT_SNAPSHOT_CHANGED')
  }
}

// 单头只读，与 sale.adjust-command.js 同口径。
function assertHeaderReadOnly(orderRow, input, commercialModel) {
  const carrierIdUnchanged = input.carrierId !== undefined && Number(input.carrierId ?? 0) === Number(orderRow.carrier_id ?? 0)
  const fixed = {
    customerId: 'customer_id',
    warehouseId: 'warehouse_id',
    carrierId: 'carrier_id',
    ...(carrierIdUnchanged ? {} : { carrier: 'carrier' }),
    freightType: 'freight_type',
    shippingProduct: 'shipping_product',
    receiverName: 'receiver_name',
    receiverPhone: 'receiver_phone',
    receiverAddress: 'receiver_address',
    discountAmount: 'discount_amount',
    ...(commercialModel === 'kit-v1' ? { remark: 'remark' } : {}),
  }
  for (const [field, column] of Object.entries(fixed)) {
    if (input[field] !== undefined && String(input[field] ?? '') !== String(orderRow[column] ?? '')) {
      if (['customerId', 'warehouseId', 'carrierId', 'freightType', 'discountAmount'].includes(field)
        && Number(input[field] ?? 0) === Number(orderRow[column] ?? 0)) continue
      throw new AppError('改单仅能调整成交明细，客户、仓库和收货等订单信息须保持原值', 400, 'SALE_ADJUSTMENT_HEADER_READ_ONLY')
    }
  }
}

function assertRequestWarehouses(row, scopeWarehouseIds) {
  assertInScope(scopeWarehouseIds, row.warehouse_id, '改单申请')
  assertInScope(scopeWarehouseIds, row.task_warehouse_id, '仓库任务')
}

/** 销售端提交申请，挂起目标任务等待 PDA 核查截停。 */
async function submitAdjustmentRequest(saleOrderId, input, helpers) {
  const id = Number(saleOrderId)
  const { hydrateSaleInput, assertNoDuplicateSaleItemLines } = helpers
  const {
    operator,
    requestKey = null,
    scopeWarehouseIds = null,
    commercialModel,
    commercialGroups,
    expectedRevision,
    expectedEditFingerprint,
    changeReason = null,
    targetTaskId = null,
  } = input
  const trimmedReason = typeof changeReason === 'string' && changeReason.trim() ? changeReason.trim().slice(0, 255) : null

  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const orderRow = await lockStatusRow(conn, {
      table: 'sale_orders',
      id,
      columns: 'id, order_no, status, task_id, task_no, warehouse_id, warehouse_name, customer_id, customer_name, total_amount, discount_amount, cash_policy, commercial_model, commercial_revision, disposal_handling_link_id, carrier_id, carrier, freight_type, shipping_product, receiver_name, receiver_phone, receiver_address, remark',
      entityName: '销售单',
    })
    assertInScope(scopeWarehouseIds, orderRow.warehouse_id, '销售单')
    const handlingLink = await handlingGuards.readLink(conn, orderRow, 'sale_order', scopeWarehouseIds)
    commercialStore.assertModel(orderRow, { commercialModel, expectedRevision, expectedEditFingerprint }, { allowEdit: true })
    const [authRows] = await conn.query('SELECT warehouse_id FROM sale_order_items WHERE order_id=?', [id])
    for (const r of authRows) assertInScope(scopeWarehouseIds, r.warehouse_id ?? orderRow.warehouse_id, '销售单')

    const requestState = await beginResourceOperationRequest(conn, {
      requestKey,
      action: 'sale.adjustment-request.create',
      userId: operator?.userId ?? null,
      resourceType: 'sale_order',
      resourceId: id,
    })
    if (requestState.replay) {
      // 原任务的行可能已经从销售单删除，仍要验证申请和任务的归属。
      const original = requestState.responseData
      const [[owner]] = await conn.query(
        `SELECT r.warehouse_id, r.warehouse_task_id, wt.warehouse_id AS task_warehouse_id
           FROM sale_order_adjustment_requests r
           JOIN warehouse_tasks wt ON wt.id = r.warehouse_task_id AND wt.sale_order_id = r.sale_order_id
          WHERE r.id = ? AND r.sale_order_id = ?`,
        [original?.id ?? null, id],
      )
      if (!owner || Number(owner.warehouse_task_id) !== Number(original?.warehouseTaskId)
        || (targetTaskId != null && Number(targetTaskId) !== Number(owner.warehouse_task_id))) {
        throw new AppError('原改单申请与目标任务不一致，请重新核对', 409, 'SALE_ADJUSTMENT_TASK_MISMATCH')
      }
      assertRequestWarehouses(owner, scopeWarehouseIds)
      assertInScope(scopeWarehouseIds, original.warehouseId, '改单申请')
      await conn.rollback()
      return requestState.responseData
    }

    assertStatusAction('sale', 'adjust', orderRow.status)
    if (Number(orderRow.status) !== SALE_STATUS.PICKING || (!orderRow.task_id && targetTaskId == null)) {
      throw new AppError('仅已发送到库房（拣货/执行中）的销售单需要提交改单申请，未派发订单请直接修改', 400, 'SALE_ADJUSTMENT_REQUEST_NOT_EXECUTION')
    }
    await assertEditBaseline(conn, orderRow, { commercialModel, expectedRevision, expectedEditFingerprint })
    handlingGuards.assertEditable(handlingLink)
    commercialStore.assertRevision(orderRow, { expectedRevision })
    assertHeaderReadOnly(orderRow, input, commercialModel)

    // 定位目标仓库任务并加锁
    let resolvedTaskId = targetTaskId != null ? Number(targetTaskId) : Number(orderRow.task_id)
    if (targetTaskId == null) {
      const [executionTasks] = await conn.query(
        'SELECT id FROM warehouse_tasks WHERE sale_order_id=? AND deleted_at IS NULL ORDER BY id FOR UPDATE',
        [id],
      )
      const [[dispatchGuard]] = await conn.query(
        'SELECT COUNT(*) AS incomplete FROM sale_order_items WHERE order_id=? AND (dispatched_qty <> quantity OR reserved_qty <> quantity)',
        [id],
      )
      if (executionTasks.length !== 1 || Number(executionTasks[0].id) !== Number(orderRow.task_id) || Number(dispatchGuard.incomplete) > 0) {
        throw new AppError('分批派发或多任务订单请指定目标仓库任务后再提交改单申请', 409, 'SALE_ADJUSTMENT_SPLIT_UNSUPPORTED')
      }
      resolvedTaskId = Number(executionTasks[0].id)
    }

    const taskRow = await lockStatusRow(conn, {
      table: 'warehouse_tasks',
      id: resolvedTaskId,
      columns: 'id, task_no, sale_order_id, warehouse_id, status, cancel_requested_at, adjustment_requested_at, shortage_reported_at',
      entityName: '仓库任务',
    })
    if (Number(taskRow.sale_order_id) !== id) {
      throw new AppError('目标仓库任务不属于当前销售单', 400, 'SALE_ADJUSTMENT_TASK_MISMATCH')
    }
    assertInScope(scopeWarehouseIds, taskRow.warehouse_id, '仓库任务')
    if (!WT_STATUS_ACTIVE.includes(Number(taskRow.status))) {
      throw new AppError('目标仓库任务已出库或已取消，不支持申请改单', 409, 'SALE_ADJUSTMENT_TASK_NOT_ACTIVE')
    }
    if (taskRow.cancel_requested_at) throw new AppError('该任务正在拣货退回中，暂不能申请改单', 409)
    if (taskRow.adjustment_requested_at) throw new AppError('该任务已有改单申请或实物归还在等待仓库处理，请先完成或撤回原申请', 409, 'SALE_ADJUSTMENT_REQUEST_PENDING')

    const [[existingPending]] = await conn.query(
      'SELECT id, request_no FROM sale_order_adjustment_requests WHERE warehouse_task_id = ? AND status IN (1, 5, 6) LIMIT 1 FOR UPDATE',
      [resolvedTaskId],
    )
    if (existingPending) {
      throw new AppError(`该任务已有处理中的改单申请（${existingPending.request_no}），请等待处理或先撤回`, 409, 'SALE_ADJUSTMENT_REQUEST_PENDING')
    }

    // 校验拟改商品明细合法性、单价、折扣及增额授信
    let items = input.items
    const commercial = commercialModel === 'kit-v1'
      ? await commercialResolver.resolve(
        conn,
        { customerId: orderRow.customer_id, warehouseId: orderRow.warehouse_id, commercialGroups, scopeWarehouseIds },
        await commercialStore.loadGroups(conn, id, { lock: true }),
      )
      : null
    if (commercial) items = commercial.items
    if (!Array.isArray(items) || !items.length) throw new AppError('至少需要一条商品明细', 400)

    const hydrated = await hydrateSaleInput(conn, {
      customerId: orderRow.customer_id,
      warehouseId: orderRow.warehouse_id,
      items,
      scopeWarehouseIds,
    })
    items = hydrated.items
    assertNoDuplicateSaleItemLines(items, orderRow.warehouse_id)
    const taskItemRows = targetTaskId == null ? [] : (await conn.query(
      'SELECT product_id, required_qty FROM warehouse_task_items WHERE task_id = ? ORDER BY id FOR SHARE',
      [resolvedTaskId],
    ))[0]
    const oldItemRows = commercial
      ? (await conn.query(
        'SELECT id, product_id, product_code, product_name, unit, quantity, reserved_qty, shipped_qty, unit_price, amount, warehouse_id FROM sale_order_items WHERE order_id = ? FOR SHARE',
        [id],
      ))[0]
      : await originalSaleItems(conn, id)
    await assertReservationLedger(conn, orderRow, oldItemRows, { checkRemovedReturns: targetTaskId != null })
    const folded = commercial ? commercial.items : normalizeFixedSaleItems(items, oldItemRows)

    if (targetTaskId == null) {
      const whSet = new Set(oldItemRows.map(r => Number(r.warehouse_id ?? orderRow.warehouse_id)))
      if (whSet.size > 1) throw new AppError('多仓发货的销售单请指定目标仓库任务后再提交改单申请', 400)
      if (oldItemRows.some(r => Number(r.shipped_qty || 0) > 0)) {
        throw new AppError('销售单已部分发货，请指定未出库任务提交单任务改单申请', 400)
      }
    }
    const plan = targetTaskId == null ? null : planSingleTaskAdjustment({
      orderRow, taskRow, folded, taskItemRows, saleItemRows: oldItemRows,
    })
    const frozenAmounts = plan && await assertTaskPlanCanShip(conn, orderRow, oldItemRows, plan)
    const newTotal = plan?.total ?? (commercial ? commercial.total : cashNumber(sumCashCents(folded.map(i => i.amount))))
    assertDiscountWithinTotal(orderRow.discount_amount, newTotal)
    await assertCreditForAdjustedOrder(conn, { orderRow, newTotal, frozenAmounts, operator })

    const diffSnapshot = buildDiffSnapshot(plan?.oldTaskRows ?? oldItemRows, folded, {
      oldTotal: Number(orderRow.total_amount),
      newTotal,
      targetWarehouseId: targetTaskId != null ? Number(taskRow.warehouse_id) : null,
    })
    if (!diffSnapshot.items.length) {
      throw new AppError('商品明细未发生任何数量或价格变化，无需提交改单申请', 400, 'SALE_ADJUSTMENT_NO_CHANGES')
    }

    // 只保存业务字段，ERP 确认时用当前权限和操作人执行。
    const {
      operator: _op,
      requestKey: _rk,
      scopeWarehouseIds: _scope,
      approvedByPdaRequest: _internalFlag,
      ...storedPayload
    } = input
    storedPayload.changeReason = trimmedReason
    if (targetTaskId != null) storedPayload.targetTaskId = resolvedTaskId

    const requestNo = await generateDailyCode(conn, 'ADR', 'sale_order_adjustment_requests', 'request_no')
    const [ins] = await conn.query(
      `INSERT INTO sale_order_adjustment_requests
         (request_no, sale_order_id, sale_order_no, warehouse_task_id, warehouse_id, status,
          payload_json, diff_snapshot_json, reason, requested_by, requested_by_name)
       VALUES (?,?,?,?,?,1,?,?,?,?,?)`,
      [
        requestNo,
        id,
        orderRow.order_no,
        resolvedTaskId,
        Number(taskRow.warehouse_id),
        JSON.stringify(storedPayload),
        JSON.stringify(diffSnapshot),
        trimmedReason,
        operator?.userId ?? null,
        operator?.realName ?? null,
      ],
    )

    // 立即挂起对应仓库任务，阻止审批空窗期继续拣货/分拣/复核/打包/出库，并点亮 PDA「改单确认」角标
    await conn.query('UPDATE warehouse_tasks SET adjustment_requested_at = NOW() WHERE id = ?', [resolvedTaskId])

    await appendSaleEvent(
      conn,
      id,
      'adjustment_request_submitted',
      '提交改单申请',
      `已提交改单申请 ${requestNo}（任务 ${taskRow.task_no} 已暂停，等待仓库 PDA 同意）${trimmedReason ? `；原因：${trimmedReason}` : ''}`,
      operator,
      { requestId: ins.insertId, requestNo, warehouseTaskId: resolvedTaskId, diffCount: diffSnapshot.items.length },
    )
    try {
      await recordWtEvent(conn, {
        taskId: resolvedTaskId,
        taskNo: taskRow.task_no,
        eventType: WT_EVENT.ADJUSTMENT_REQUESTED,
        operatorId: operator?.userId ?? null,
        operatorName: operator?.realName ?? null,
        detail: { requestId: ins.insertId, requestNo, saleOrderId: id, awaitingPdaApproval: true, reason: trimmedReason },
      })
    } catch (eventErr) {
      logSideEffectFailure('仓库任务事件写入失败：改单申请提交事件', eventErr, { taskId: resolvedTaskId, requestId: ins.insertId })
    }

    const [[created]] = await conn.query(
      `SELECT r.*, wt.task_no, wt.status AS task_status, w.name AS warehouse_name, so.customer_name
         FROM sale_order_adjustment_requests r
         JOIN warehouse_tasks wt ON wt.id = r.warehouse_task_id
         JOIN sale_orders so ON so.id = r.sale_order_id
         LEFT JOIN inventory_warehouses w ON w.id = r.warehouse_id
        WHERE r.id = ?`,
      [ins.insertId],
    )
    const payload = fmtRequest(created)
    await completeOperationRequest(conn, requestState, {
      data: payload,
      message: '改单申请已提交，等待仓库 PDA 核查现场可否截停',
      resourceType: 'sale_order',
      resourceId: id,
    })
    await conn.commit()
    return payload
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    resetLockOrder(conn)
    conn.release()
  }
}

/**
 * 销售端：查询指定销售单的改单申请记录（最新在前）。
 */
async function listAdjustmentRequestsBySale(saleOrderId, scopeWarehouseIds = null) {
  const id = Number(saleOrderId)
  const [[so]] = await pool.query('SELECT id, warehouse_id FROM sale_orders WHERE id = ? AND deleted_at IS NULL', [id])
  if (!so) throw new AppError('销售单不存在', 404)
  assertInScope(scopeWarehouseIds, so.warehouse_id, '销售单')
  await assertSaleDocumentInScope(pool, scopeWarehouseIds, id)
  const [rows] = await pool.query(
    `SELECT r.*, wt.task_no, wt.status AS task_status, wt.warehouse_id AS task_warehouse_id, w.name AS warehouse_name, so.customer_name
       FROM sale_order_adjustment_requests r
       JOIN warehouse_tasks wt ON wt.id = r.warehouse_task_id
       JOIN sale_orders so ON so.id = r.sale_order_id
       LEFT JOIN inventory_warehouses w ON w.id = r.warehouse_id
      WHERE r.sale_order_id = ?
      ORDER BY r.id DESC`,
    [id],
  )
  for (const row of rows) assertRequestWarehouses(row, scopeWarehouseIds)
  return rows.map(fmtRequest)
}

/**
 * 销售端：撤回待审批的改单申请，立即解除仓库任务挂起恢复原状作业。
 */
async function cancelAdjustmentRequest(saleOrderId, requestId, { operator = null, requestKey = null, scopeWarehouseIds = null } = {}) {
  const id = Number(saleOrderId)
  const reqId = Number(requestId)
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const orderRow = await lockStatusRow(conn, {
      table: 'sale_orders',
      id,
      columns: 'id, order_no, warehouse_id',
      entityName: '销售单',
    })
    assertInScope(scopeWarehouseIds, orderRow.warehouse_id, '销售单')

    await assertSaleDocumentInScope(conn, scopeWarehouseIds, id)
    const [[peek]] = await conn.query(
      'SELECT id, sale_order_id, warehouse_task_id, warehouse_id FROM sale_order_adjustment_requests WHERE id = ?',
      [reqId],
    )
    if (!peek || Number(peek.sale_order_id) !== id) {
      throw new AppError('改单申请不存在', 404)
    }
    assertInScope(scopeWarehouseIds, peek.warehouse_id, '改单申请')

    const taskRow = await lockStatusRow(conn, {
      table: 'warehouse_tasks',
      id: Number(peek.warehouse_task_id),
      columns: 'id, task_no, sale_order_id, warehouse_id, adjustment_requested_at',
      entityName: '仓库任务',
    })
    assertInScope(scopeWarehouseIds, taskRow.warehouse_id, '仓库任务')
    if (Number(taskRow.sale_order_id) !== id) throw new AppError('改单申请不存在', 404)

    const requestState = await beginResourceOperationRequest(conn, {
      requestKey,
      action: 'sale.adjustment-request.cancel',
      userId: operator?.userId ?? null,
      resourceType: 'sale_order_adjustment_request',
      resourceId: reqId,
    })
    if (requestState.replay) {
      await conn.rollback()
      return requestState.responseData
    }

    const [[reqRow]] = await conn.query(
      'SELECT * FROM sale_order_adjustment_requests WHERE id = ? FOR UPDATE',
      [reqId],
    )
    if (!reqRow || ![ADJUSTMENT_REQUEST_STATUS.PENDING, ADJUSTMENT_REQUEST_STATUS.INTERCEPTABLE, ADJUSTMENT_REQUEST_STATUS.NOT_INTERCEPTABLE].includes(Number(reqRow.status))) {
      throw new AppError('该改单申请已处理或已撤回，无法再次撤回', 409, 'ADJUSTMENT_REQUEST_ALREADY_HANDLED')
    }

    const cancelReason = Number(reqRow.status) === ADJUSTMENT_REQUEST_STATUS.NOT_INTERCEPTABLE
      ? `仓库回报无法截停，ERP 终止改单${reqRow.pda_report_remark ? `（${reqRow.pda_report_remark}）` : ''}`
      : 'ERP 主动撤回改单申请'
    await conn.query(
      `UPDATE sale_order_adjustment_requests
          SET status = ?, reviewed_by = ?, reviewed_by_name = ?, reviewed_at = NOW(), review_remark = ?
        WHERE id = ?`,
      [ADJUSTMENT_REQUEST_STATUS.CANCELLED, operator?.userId ?? null, operator?.realName ?? null, cancelReason.slice(0, 255), reqId],
    )
    await conn.query('UPDATE warehouse_tasks SET adjustment_requested_at = NULL WHERE id = ?', [taskRow.id])

    await appendSaleEvent(
      conn,
      id,
      'adjustment_request_cancelled',
      '撤回改单申请',
      `已撤回改单申请 ${reqRow.request_no}，仓库任务 ${taskRow.task_no} 已恢复作业`,
      operator,
      { requestId: reqId, requestNo: reqRow.request_no, warehouseTaskId: taskRow.id },
    )

    const result = { id: reqId, requestNo: reqRow.request_no, status: ADJUSTMENT_REQUEST_STATUS.CANCELLED, warehouseTaskId: taskRow.id }
    await completeOperationRequest(conn, requestState, {
      data: result,
      message: '已撤回改单申请，仓库任务已恢复作业',
      resourceType: 'sale_order_adjustment_request',
      resourceId: reqId,
    })
    await conn.commit()
    return result
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    resetLockOrder(conn)
    conn.release()
  }
}

/**
 * PDA 端：查询待审批的改单申请列表（按用户仓库范围与 PDA 设备仓过滤）。
 */
async function listPendingAdjustmentRequests(warehouseId = null, scopeWarehouseIds = null) {
  const wh = warehouseId ? Number(warehouseId) : null
  const effectiveScope = wh
    ? (Array.isArray(scopeWarehouseIds) && !scopeWarehouseIds.map(Number).includes(wh) ? [] : [wh])
    : scopeWarehouseIds
  const scope = scopeFilter(effectiveScope, 'r.warehouse_id')
  const [rows] = await pool.query(
    `SELECT r.*, wt.task_no, wt.status AS task_status, w.name AS warehouse_name, so.customer_name
       FROM sale_order_adjustment_requests r
       JOIN warehouse_tasks wt ON wt.id = r.warehouse_task_id AND wt.deleted_at IS NULL
       JOIN sale_orders so ON so.id = r.sale_order_id AND so.deleted_at IS NULL
       LEFT JOIN inventory_warehouses w ON w.id = r.warehouse_id
      WHERE r.status = 1 ${scope.sql}
      ORDER BY r.id ASC`,
    scope.params,
  )
  return rows.map(fmtRequest)
}

/**
 * PDA 端：仅回报现场可否截停，绝不直接批准或拒绝销售订单修改。
 * - interceptable = true  → 状态 1 → 5（待 ERP 确认改单生效），任务保持挂起，零订单改写；
 * - interceptable = false → 状态 1 → 6（待 ERP 终止改单并恢复原任务），零订单改写。
 */
async function reportAdjustmentIntercept(requestId, {
  interceptable,
  remark = null,
  operator = null,
  requestKey = null,
  scopeWarehouseIds = null,
  pdaWarehouseId = null,
  deviceId = null,
} = {}) {
  const reqId = Number(requestId)
  const canIntercept = Boolean(interceptable)
  const trimmedRemark = typeof remark === 'string' && remark.trim() ? remark.trim().slice(0, 255) : null
  if (!canIntercept && !trimmedRemark) {
    throw new AppError('回报现场无法截停时必须填写原因', 400, 'ADJUSTMENT_INTERCEPT_REMARK_REQUIRED')
  }

  const [[peek]] = await pool.query(
    'SELECT id, sale_order_id, warehouse_task_id, warehouse_id FROM sale_order_adjustment_requests WHERE id = ?',
    [reqId],
  )
  if (!peek) throw new AppError('改单申请不存在', 404)
  assertTaskScope({ warehouse_id: peek.warehouse_id }, { scopeWarehouseIds, pdaWarehouseId })

  const conn = await pool.getConnection()
  let notifyInfo = null
  try {
    await conn.beginTransaction()
    const orderRow = await lockStatusRow(conn, {
      table: 'sale_orders',
      id: Number(peek.sale_order_id),
      columns: 'id, order_no, warehouse_id, status',
      entityName: '销售单',
    })
    const taskRow = await lockStatusRow(conn, {
      table: 'warehouse_tasks',
      id: Number(peek.warehouse_task_id),
      columns: 'id, task_no, sale_order_id, warehouse_id, status, cancel_requested_at, adjustment_requested_at',
      entityName: '仓库任务',
    })
    assertTaskScope(taskRow, { scopeWarehouseIds, pdaWarehouseId })

    const requestState = await beginResourceOperationRequest(conn, {
      requestKey,
      action: 'warehouse.adjustment-request.report-intercept',
      userId: operator?.userId ?? null,
      resourceType: 'sale_order_adjustment_request',
      resourceId: reqId,
    })
    if (requestState.replay) {
      await conn.rollback()
      return requestState.responseData
    }

    const [[reqRow]] = await conn.query(
      'SELECT * FROM sale_order_adjustment_requests WHERE id = ? FOR UPDATE',
      [reqId],
    )
    if (!reqRow) throw new AppError('改单申请不存在', 404)
    if (Number(reqRow.status) !== ADJUSTMENT_REQUEST_STATUS.PENDING) {
      throw new AppError('该改单申请已回报或已处理，请勿重复提交', 409, 'ADJUSTMENT_REQUEST_ALREADY_HANDLED')
    }
    if (taskRow.cancel_requested_at) throw new AppError('该任务正在拣货退回中，不能回报改单截停', 409)
    if (!WT_STATUS_ACTIVE.includes(Number(taskRow.status))) {
      throw new AppError('目标仓库任务已出库或已取消，无法截停改单', 409, 'SALE_ADJUSTMENT_TASK_NOT_ACTIVE')
    }

    const nextStatus = canIntercept ? ADJUSTMENT_REQUEST_STATUS.INTERCEPTABLE : ADJUSTMENT_REQUEST_STATUS.NOT_INTERCEPTABLE
    const interceptFlag = canIntercept ? 1 : 2
    await conn.query(
      `UPDATE sale_order_adjustment_requests
          SET status = ?,
              pda_intercept_status = ?,
              pda_reported_by = ?,
              pda_reported_by_name = ?,
              pda_reported_at = NOW(),
              pda_report_remark = ?,
              pda_device_id = ?
        WHERE id = ?`,
      [
        nextStatus,
        interceptFlag,
        operator?.userId ?? null,
        operator?.realName ?? null,
        trimmedRemark,
        deviceId ?? null,
        reqId,
      ],
    )

    await appendSaleEvent(
      conn,
      Number(orderRow.id),
      canIntercept ? 'adjustment_intercept_reported_ok' : 'adjustment_intercept_reported_blocked',
      canIntercept ? 'PDA 回报现场可截停' : 'PDA 回报现场无法截停',
      canIntercept
        ? `仓库 PDA（${operator?.realName || '作业员'}）已核实任务 ${taskRow.task_no} 现场可截停，待 ERP 最终确认生效改单${trimmedRemark ? `（说明：${trimmedRemark}）` : ''}`
        : `仓库 PDA（${operator?.realName || '作业员'}）回报任务 ${taskRow.task_no} 现场无法截停（原因：${trimmedRemark}），待 ERP 终止改单`,
      operator,
      { requestId: reqId, requestNo: reqRow.request_no, interceptable: canIntercept, remark: trimmedRemark },
    )

    const payload = {
      id: reqId,
      requestNo: reqRow.request_no,
      saleOrderId: Number(orderRow.id),
      warehouseTaskId: Number(taskRow.id),
      status: nextStatus,
      pdaInterceptStatus: interceptFlag,
      interceptable: canIntercept,
      pdaReportRemark: trimmedRemark,
    }
    await completeOperationRequest(conn, requestState, {
      data: payload,
      message: canIntercept ? '已回报现场可截停，等待 ERP 确认生效' : '已回报无法截停，等待 ERP 终止改单',
      resourceType: 'sale_order_adjustment_request',
      resourceId: reqId,
    })

    notifyInfo = {
      userId: reqRow.requested_by ? Number(reqRow.requested_by) : null,
      orderNo: orderRow.order_no,
      requestNo: reqRow.request_no,
      canIntercept,
      remark: trimmedRemark,
    }
    await conn.commit()
    return payload
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    resetLockOrder(conn)
    conn.release()
    if (notifyInfo?.userId) {
      try {
        const notifSvc = require('../notifications/notifications.service')
        if (typeof notifSvc.create === 'function') {
          await notifSvc.create({
            userId: notifyInfo.userId,
            title: notifyInfo.canIntercept ? `仓库已截停，待确认改单：${notifyInfo.orderNo}` : `仓库回报无法截停：${notifyInfo.orderNo}`,
            content: notifyInfo.canIntercept
              ? `仓库 PDA 已核实改单申请 ${notifyInfo.requestNo} 可现场截停，请在 ERP 销售单详情确认改单生效。`
              : `仓库 PDA 回报改单申请 ${notifyInfo.requestNo} 无法截停（原因：${notifyInfo.remark}），请在 ERP 终止改单以恢复原任务。`,
            type: 'sale_adjustment',
          })
        }
      } catch (notifyErr) {
        logSideEffectFailure('改单现场回报站内通知发送失败', notifyErr, { requestId: reqId })
      }
    }
  }
}

/**
 * ERP 端：基于仓库 PDA 已回报「可截停」（status=5），由 ERP 正式决定并执行销售改单生效（5 → 2）。
 * 若命中已拣/已打包实物，同事务生成待拆箱/归还任务交由 PDA 扫码执行。
 */
async function confirmAdjustmentRequestByErp(saleOrderId, requestId, {
  operator = null,
  remark = null,
  requestKey = null,
  scopeWarehouseIds = null,
} = {}, helpers) {
  const soId = Number(saleOrderId)
  const reqId = Number(requestId)
  const trimmedRemark = typeof remark === 'string' && remark.trim() ? remark.trim().slice(0, 255) : null

  const [[peek]] = await pool.query(
    'SELECT id, sale_order_id, warehouse_task_id, warehouse_id FROM sale_order_adjustment_requests WHERE id = ?',
    [reqId],
  )
  if (!peek || Number(peek.sale_order_id) !== soId) throw new AppError('改单申请不存在', 404)
  assertInScope(scopeWarehouseIds, peek.warehouse_id, '改单申请')

  const conn = await pool.getConnection()
  let previousDimensions = null
  try {
    await conn.beginTransaction()
    // 严格遵守全局锁序：sale_orders X → warehouse_tasks X → sale_order_adjustment_requests X
    const orderRow = await lockStatusRow(conn, {
      table: 'sale_orders',
      id: soId,
      columns: 'id, order_no, warehouse_id, status',
      entityName: '销售单',
    })
    assertInScope(scopeWarehouseIds, orderRow.warehouse_id, '销售单')
    const taskRow = await lockStatusRow(conn, {
      table: 'warehouse_tasks',
      id: Number(peek.warehouse_task_id),
      columns: 'id, task_no, sale_order_id, warehouse_id, status, cancel_requested_at, adjustment_requested_at, shortage_reported_at',
      entityName: '仓库任务',
    })
    assertInScope(scopeWarehouseIds, taskRow.warehouse_id, '仓库任务')
    if (Number(taskRow.sale_order_id) !== soId) throw new AppError('改单申请不存在', 404)
    await assertSaleDocumentInScope(conn, scopeWarehouseIds, soId)

    const requestState = await beginResourceOperationRequest(conn, {
      requestKey,
      action: 'sale.adjustment-request.confirm',
      userId: operator?.userId ?? null,
      resourceType: 'sale_order_adjustment_request',
      resourceId: reqId,
    })
    if (requestState.replay) {
      await conn.rollback()
      return requestState.responseData
    }

    const [[reqRow]] = await conn.query(
      'SELECT * FROM sale_order_adjustment_requests WHERE id = ? FOR UPDATE',
      [reqId],
    )
    if (!reqRow || Number(reqRow.sale_order_id) !== soId) throw new AppError('改单申请不存在', 404)
    if (Number(reqRow.status) === ADJUSTMENT_REQUEST_STATUS.PENDING) {
      throw new AppError('请先等待仓库 PDA 核查并回报现场可截停后，再由 ERP 确认改单生效', 409, 'ADJUSTMENT_INTERCEPT_REQUIRED')
    }
    if (Number(reqRow.status) === ADJUSTMENT_REQUEST_STATUS.NOT_INTERCEPTABLE) {
      throw new AppError('仓库已回报现场无法截停，不可确认改单生效，请在 ERP 终止该改单申请', 409, 'ADJUSTMENT_NOT_INTERCEPTABLE')
    }
    if (Number(reqRow.status) !== ADJUSTMENT_REQUEST_STATUS.INTERCEPTABLE) {
      throw new AppError('该改单申请已处理，请勿重复确认', 409, 'ADJUSTMENT_REQUEST_ALREADY_HANDLED')
    }
    if (taskRow.cancel_requested_at) throw new AppError('该任务正在拣货退回中，不能确认改单', 409)
    if (!WT_STATUS_ACTIVE.includes(Number(taskRow.status))) {
      throw new AppError('目标仓库任务已出库或已取消，无法确认改单', 409, 'SALE_ADJUSTMENT_TASK_NOT_ACTIVE')
    }

    // 临时解除申请挂起标记，把控制权交给权威改单引擎（若需拆箱/归还会在同事务内重新置回 adjustment_requested_at）
    await conn.query('UPDATE warehouse_tasks SET adjustment_requested_at = NULL WHERE id = ?', [taskRow.id])

    const storedPayload = safeParseJson(reqRow.payload_json, null)
    if (!storedPayload || typeof storedPayload !== 'object') {
      throw new AppError('改单申请载荷已损坏，无法执行', 500, 'ADJUSTMENT_REQUEST_PAYLOAD_INVALID')
    }
    if (storedPayload.targetTaskId != null && Number(storedPayload.targetTaskId) !== Number(taskRow.id)) {
      throw new AppError('原改单申请与目标任务不一致，请重新核对', 409, 'SALE_ADJUSTMENT_TASK_MISMATCH')
    }
    const adjustResult = await executeAdjustmentWithConn(
      conn,
      soId,
      {
        ...storedPayload,
        operator,
        requestKey: `adr-exec-${reqId}`,
        scopeWarehouseIds,
        approvedByPdaRequest: true,
      },
      {
        ...helpers,
        verifyTaskChange: (rows, items, totals) => assertApprovedTaskChange(
          safeParseJson(reqRow.diff_snapshot_json, null), rows, items, totals,
        ),
      },
    )
    previousDimensions = adjustResult._previousDimensions || null

    await conn.query(
      `UPDATE sale_order_adjustment_requests
          SET status = ?, reviewed_by = ?, reviewed_by_name = ?, reviewed_at = NOW(), review_remark = ?,
              adjustment_id = ?, adjustment_no = ?
        WHERE id = ?`,
      [
        ADJUSTMENT_REQUEST_STATUS.APPROVED,
        operator?.userId ?? null,
        operator?.realName ?? null,
        trimmedRemark,
        adjustResult.adjustmentId ?? null,
        adjustResult.adjustmentNo ?? null,
        reqId,
      ],
    )

    await appendSaleEvent(
      conn,
      soId,
      'adjustment_request_confirmed_by_erp',
      'ERP 确认改单生效',
      `ERP（${operator?.realName || '业务员'}）已依据仓库截停回报确认改单申请 ${reqRow.request_no} 生效${adjustResult.pending ? `，待仓库 PDA 完成拆箱/归还确认（${adjustResult.adjustmentNo}）` : '，新明细已立即生效'}${trimmedRemark ? `；备注：${trimmedRemark}` : ''}`,
      operator,
      {
        requestId: reqId,
        requestNo: reqRow.request_no,
        adjustmentId: adjustResult.adjustmentId ?? null,
        adjustmentNo: adjustResult.adjustmentNo ?? null,
        pending: Boolean(adjustResult.pending),
      },
    )

    const payload = {
      id: reqId,
      requestNo: reqRow.request_no,
      saleOrderId: soId,
      warehouseTaskId: Number(taskRow.id),
      status: ADJUSTMENT_REQUEST_STATUS.APPROVED,
      adjustmentId: adjustResult.adjustmentId ?? null,
      adjustmentNo: adjustResult.adjustmentNo ?? null,
      pending: Boolean(adjustResult.pending),
    }
    await completeOperationRequest(conn, requestState, {
      data: payload,
      message: adjustResult.pending ? 'ERP 已确认改单，待仓库 PDA 完成拆箱/归还确认' : 'ERP 已确认改单，变更已生效',
      resourceType: 'sale_order_adjustment_request',
      resourceId: reqId,
    })

    await commitFulfillment(conn, 'sale', soId, previousDimensions)
    return payload
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    resetLockOrder(conn)
    conn.release()
  }
}

/** 废止：PDA 不允许直接批准销售改单 */
async function approveAdjustmentRequest() {
  throw new AppError(
    'PDA 不能直接批准销售改单：请先在 PDA 回报现场可否截停，再由 ERP 确认改单生效',
    410,
    'ADJUSTMENT_PDA_DECISION_MOVED',
  )
}

/** 废止：PDA 不允许直接拒绝销售改单 */
async function rejectAdjustmentRequest() {
  throw new AppError(
    'PDA 不能直接拒绝销售改单：请在 PDA 回报现场无法截停及原因，由 ERP 决定终止改单',
    410,
    'ADJUSTMENT_PDA_DECISION_MOVED',
  )
}

module.exports = {
  ADJUSTMENT_REQUEST_STATUS,
  buildDiffSnapshot,
  assertApprovedTaskChange,
  submitAdjustmentRequest,
  listAdjustmentRequestsBySale,
  cancelAdjustmentRequest,
  listPendingAdjustmentRequests,
  reportAdjustmentIntercept,
  confirmAdjustmentRequestByErp,
  approveAdjustmentRequest,
  rejectAdjustmentRequest,
}
