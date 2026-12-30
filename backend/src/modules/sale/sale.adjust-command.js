'use strict'

/**
 * 销售单改单命令（占库期改单 + 执行期改单）：
 * 从 sale.service.js 拆出以降低主服务复杂度，保持原有状态机、单头只读、锁序与幂等契约 100% 一致。
 */

const { cashNumber, sumCashCents, productCents } = require('../../utils/cashMoney')
const handlingGuards = require('../disposal/disposal.handling.target-guards')
const commercialDispatch = require('./sale.commercial-dispatch')
const commercialStore = require('./sale.commercial-store')
const commercialResolver = require('./sale.commercial-resolver')
const { commitFulfillment, captureDimensions } = require('../fulfillment/fulfillment.refresh')
const { snapshotItemCommitments, restoreItemCommitments } = require('../fulfillment/fulfillment.sale-items')
const { appendSaleEvent } = require('./sale.events')
const { pool } = require('../../config/db')
const { assertInScope } = require('../../utils/warehouseScope')
const AppError = require('../../utils/AppError')
const { assertReservationLedger } = require('./sale.reservation-ledger')
const { partialReleaseByProduct } = require('../../engine/reservationEngine')
const { lockStockDimensions } = require('../../engine/containerEngine')
const { generateDailyCode } = require('../../utils/codeGenerator')
const { round2 } = require('../../utils/unitConversion')
const { normalizeFixedSaleItems, originalSaleItems, sameSplitPrice } = require('./sale.shipping-quantity')
const { assertFrozenAdjustment, CASH_POLICY } = require('./sale.ordinary-return-money')
const { projectedAmounts } = require('./sale.frozen-amounts')
const { lockStatusRow, compareAndSetStatus } = require('../../utils/statusTransition')
const { creditBalance } = require('../../utils/creditAmounts')
const { getCustomerCreditUsed } = require('../../utils/creditExposure')
const { assertStatusAction } = require('../../constants/documentStatusRules')
const { SALE_STATUS } = require('../../constants/saleOrderStatus')
const { WT_STATUS_ACTIVE } = require('../../constants/warehouseTaskStatus')
const { beginOperationRequest, completeOperationRequest } = require('../../utils/operationRequest')
const { recordLockAcquisition, resetLockOrder } = require('../../utils/lockOrder')
const adjustSvc = require('../warehouse-tasks/warehouse-tasks.adjust')
const { WT_EVENT, record: recordWtEvent } = require('../warehouse-tasks/warehouse-task-events.service')
const { getNetOrderAmount, assertDiscountWithinTotal } = require('./sale.contracts')
const { normalizeProduct } = require('../logistics/shipping-products')
const { beijingTodayYmd } = require('../../utils/backendTime')
const { assertEditBaseline } = require('./sale.edit-baseline')
const { captureSaleSnapshot, assertChangeRequest, bindChangeRequest, normalizeReason } = require('../document-activity/document-change-audit')

async function assertCreditForAdjustedOrder(conn, { orderRow, newTotal, frozenAmounts }) {
  const id = Number(orderRow.id)
  const oldNet = frozenAmounts?.before ?? getNetOrderAmount(orderRow.total_amount, orderRow.discount_amount)
  const newNet = frozenAmounts?.after ?? getNetOrderAmount(newTotal, orderRow.discount_amount)
  if (!(newNet > oldNet + 1e-6)) return
  recordLockAcquisition(conn, 'inventory', 'customer')
  const [[cust]] = await conn.query(
    'SELECT id, credit_limit FROM sale_customers WHERE id = ? FOR UPDATE',
    [orderRow.customer_id],
  )
  if (!cust || cust.credit_limit == null) return
  const used = await getCustomerCreditUsed(conn, orderRow.customer_id, { excludeSaleOrderId: id })
  const limit = Number(cust.credit_limit)
  const { willExceed, overAmount: overBy } = creditBalance(used, newNet, cust.credit_limit)
  if (!willExceed) return
  const excess = overBy.toFixed(4).replace(/(\.\d{2})00$/, '$1')
  throw new AppError(
    `改单增额后超出客户授信额度（超出 ¥${excess}），请先调高客户授信额度、回款释放额度，或释放占库回到草稿态后修改并申请超额放行`,
    409,
    'CREDIT_LIMIT_EXCEEDED',
    { creditLimit: limit, used, thisOrder: newNet, overBy },
  )
}

async function syncExpectedBindingsAfterRebuild(conn, orderId) {
  const [preview] = await conn.query(
    'SELECT product_id, warehouse_id FROM sale_order_expected_bindings WHERE sale_order_id = ? AND released_at IS NULL',
    [orderId],
  )
  if (!preview.length) return
  // 严格遵循全局锁序：先按 (product_id, warehouse_id) 升序锁 inventory_stock 维度，再按 id 锁在途绑定
  recordLockAcquisition(conn, 'inventory', 'stock_dimension')
  await lockStockDimensions(conn, preview)
  const [bindings] = await conn.query(
    'SELECT id, product_id, warehouse_id, qty FROM sale_order_expected_bindings WHERE sale_order_id = ? AND released_at IS NULL ORDER BY id FOR UPDATE',
    [orderId],
  )
  if (!bindings.length) return
  const [newItems] = await conn.query(
    'SELECT id, product_id, warehouse_id FROM sale_order_items WHERE order_id = ? ORDER BY id',
    [orderId],
  )
  const [activeReservations] = await conn.query(
    `SELECT product_id, warehouse_id, COALESCE(SUM(qty), 0) AS qty
       FROM stock_reservations
      WHERE ref_type='sale_order' AND ref_id=? AND status=1
      GROUP BY product_id, warehouse_id`,
    [orderId],
  )
  const itemByKey = new Map(newItems.map(r => [`${Number(r.product_id)}:${Number(r.warehouse_id)}`, Number(r.id)]))
  const remainingResByKey = new Map(activeReservations.map(r => [`${Number(r.product_id)}:${Number(r.warehouse_id)}`, round2(Number(r.qty))]))
  for (const b of bindings) {
    const key = `${Number(b.product_id)}:${Number(b.warehouse_id)}`
    const newItemId = itemByKey.get(key)
    if (newItemId) {
      await conn.query('UPDATE sale_order_expected_bindings SET sale_order_item_id = ? WHERE id = ?', [newItemId, b.id])
    } else {
      const remRes = remainingResByKey.get(key) || 0
      if (remRes <= 1e-6) {
        await conn.query(
          'UPDATE sale_order_expected_bindings SET released_at = NOW() WHERE id = ? AND released_at IS NULL',
          [b.id],
        )
      } else {
        const keep = round2(Math.min(Number(b.qty), remRes))
        remainingResByKey.set(key, round2(remRes - keep))
        if (keep < Number(b.qty) - 1e-6) {
          await conn.query('UPDATE sale_order_expected_bindings SET qty = ? WHERE id = ?', [keep, b.id])
        }
      }
    }
  }
}

async function adjustReservedWithinTransaction(conn, {
  orderRow, items, headerUpdate = null, operator, requestState, previousDimensions, commercial = null, before, changeReason, requestFingerprint,
}, helpers) {
  const { recordSaleChange, buildPricingEvents } = helpers
  const id = Number(orderRow.id)
  const folded = commercial ? commercial.items : normalizeFixedSaleItems(items, await originalSaleItems(conn, id))
  if (!folded.length) throw new AppError('至少需要一条商品明细', 400)

  const [oldItemRows] = await conn.query(
    'SELECT * FROM sale_order_items WHERE order_id = ? FOR UPDATE',
    [id],
  )
  const whCount = new Set(oldItemRows.map(r => Number(r.warehouse_id))).size
  if (whCount > 1) {
    throw new AppError('多仓发货的销售单不支持占库期改单，如需调整请先取消占库再编辑', 400)
  }
  const keptWhRow = oldItemRows.find(r => r.warehouse_id != null)
  const keptWhId = keptWhRow?.warehouse_id != null
    ? Number(keptWhRow.warehouse_id)
    : Number(orderRow.warehouse_id)
  const keptWhName = keptWhRow?.warehouse_name || orderRow.warehouse_name
  const hasAnyReserved = oldItemRows.some(r => (Number(r.reserved_qty) || 0) > 0)
  const resolveLineWhId = item => {
    if (item.warehouseId == null) return keptWhId
    const wid = Number(item.warehouseId)
    if (hasAnyReserved && keptWhId !== Number(orderRow.warehouse_id) && wid === Number(orderRow.warehouse_id) && oldItemRows.every(r => Number(r.warehouse_id) === keptWhId)) {
      return keptWhId
    }
    return wid
  }
  const newWhSet = new Set(folded.map(resolveLineWhId))
  if (newWhSet.size > 1) {
    throw new AppError('占库期改单不支持多仓混合，如需分仓请先取消占库再编辑', 400)
  }
  const targetWhId = newWhSet.size === 1 ? [...newWhSet][0] : null
  if (hasAnyReserved && targetWhId != null && targetWhId !== keptWhId) {
    throw new AppError('已有预占的明细不允许在改单时更换发货仓库，请先释放占库后再修改', 400, 'RESERVE_WAREHOUSE_CHANGE_NOT_ALLOWED')
  }

  // 先做授信增额校验（保持 sale_orders -> sale_customers -> stock 的统一锁序）
  const total = commercial ? commercial.total : cashNumber(sumCashCents(folded.map(i => i.amount)))
  assertDiscountWithinTotal(orderRow.discount_amount, total)
  await assertCreditForAdjustedOrder(conn, { orderRow, newTotal: total, operator })

  // 输入已按商品精度校验，数据库列为两位小数。每步累计与相减均恢复到百分位，
  // 避免 1.01 - 1 等合法差值携带浮点尾数进入预占引擎。
  const oldReservedByKey = new Map()
  for (const r of oldItemRows) {
    const key = `${Number(r.product_id)}:${r.warehouse_id != null ? Number(r.warehouse_id) : Number(orderRow.warehouse_id)}`
    oldReservedByKey.set(key, round2((oldReservedByKey.get(key) || 0) + (Number(r.reserved_qty) || 0)))
  }
  const newQtyByKey = new Map()
  for (const item of folded) {
    const whId = resolveLineWhId(item)
    const key = `${Number(item.productId)}:${whId}`
    newQtyByKey.set(key, round2((newQtyByKey.get(key) || 0) + Number(item.quantity)))
  }

  const releaseDeltas = []
  for (const [key, oldReserved] of oldReservedByKey) {
    const newQty = newQtyByKey.get(key) || 0
    const keep = Math.min(oldReserved, newQty)
    const release = Math.max(0, round2(oldReserved - keep))
    if (release > 0) releaseDeltas.push({ key, productId: Number(key.split(':')[0]), warehouseId: Number(key.split(':')[1]), release })
  }
  releaseDeltas.sort((a, b) => a.productId - b.productId || a.warehouseId - b.warehouseId)
  for (const d of releaseDeltas) {
    await partialReleaseByProduct(conn, {
      refType: 'sale_order', refId: id,
      productId: d.productId, warehouseId: d.warehouseId, qty: d.release,
    })
  }

  if (headerUpdate) {
    await conn.query(
      `UPDATE sale_orders
          SET total_amount=?, ship_date=?, carrier_id=?, carrier=?, shipping_product=?, freight_type=?,
              receiver_name=?, receiver_phone=?, receiver_address=?, is_urgent=?, remark=?
        WHERE id=?`,
      [
        total,
        headerUpdate.shipDate,
        headerUpdate.carrierId,
        headerUpdate.carrier,
        headerUpdate.shippingProduct,
        headerUpdate.freightType,
        headerUpdate.receiverName,
        headerUpdate.receiverPhone,
        headerUpdate.receiverAddress,
        headerUpdate.isUrgent ? 1 : 0,
        headerUpdate.remark,
        id,
      ],
    )
  } else {
    await conn.query('UPDATE sale_orders SET total_amount=? WHERE id=?', [total, id])
  }
  const deliverySnapshot = await snapshotItemCommitments(conn, id)
  if (commercial) {
    await commercialStore.save(conn, id, Number(orderRow.commercial_revision) + 1, commercial)
    await conn.query('UPDATE sale_order_items SET reserved_qty=LEAST(reserved_qty,quantity) WHERE order_id=?', [id])
  } else {
    await conn.query('DELETE FROM sale_order_items WHERE order_id=?', [id])
    const insertRows = folded.map(item => {
      const whId = resolveLineWhId(item)
      const whName = whId === keptWhId ? keptWhName : (item.warehouseName || orderRow.warehouse_name)
      const key = `${Number(item.productId)}:${whId}`
      const reservedQty = Math.min(oldReservedByKey.get(key) || 0, Number(item.quantity))
      return [
        id, whId, whName, item.productId, item.productCode, item.productName,
        item.unit, item.entryUnit, item.articleNumber || null, item.spec || null, item.color || null,
        item.quantity, item.entryQty, item.conversionRate, item.unitPrice, item.amount, item.remark || null,
        item.allowDecimalQtySnapshot, reservedQty, 0, item.splitPriceOrigin ?? null,
      ]
    })
    if (insertRows.length) {
      await conn.query(
        'INSERT INTO sale_order_items (order_id,warehouse_id,warehouse_name,product_id,product_code,product_name,unit,entry_unit,article_number,spec,color,quantity,entry_qty,conversion_rate,unit_price,amount,remark,allow_decimal_qty_snapshot,reserved_qty,dispatched_qty,split_price_origin) VALUES ?',
        [insertRows],
      )
    }
    await syncExpectedBindingsAfterRebuild(conn, id)
  }

  await restoreItemCommitments(conn, id, deliverySnapshot)

  const [[stat]] = await conn.query(
    'SELECT COUNT(CASE WHEN reserved_qty < quantity THEN 1 END) AS unfilled, COALESCE(SUM(reserved_qty), 0) AS totalReserved FROM sale_order_items WHERE order_id = ?',
    [id],
  )
  const toStatus = Number(stat.totalReserved) <= 0
    ? SALE_STATUS.DRAFT
    : (Number(stat.unfilled) === 0 ? SALE_STATUS.RESERVED : SALE_STATUS.PARTIAL_RESERVED)
  await compareAndSetStatus(conn, {
    table: 'sale_orders', id,
    fromStatus: Number(orderRow.status), toStatus, entityName: '销售单',
  })

  const statusText = toStatus === SALE_STATUS.DRAFT
    ? '已释放全部预占，退回草稿'
    : (toStatus === SALE_STATUS.RESERVED ? '已全部占满' : '仍有未占部分')
  const saleEventId = await appendSaleEvent(conn, id, 'adjusted', '占库期改单',
    `改单完成，已占量按新明细对齐，当前${statusText}`, operator)
  if (!commercial) await buildPricingEvents(conn, id, folded, operator)
  await recordSaleChange(conn, { orderRow, before, operator, changeReason, requestState, requestFingerprint, commercial, saleEventId, phase: 'reserved_adjustment', pending: false, adjustmentId: null, adjustmentNo: null })

  const result = { adjustmentId: null, adjustmentNo: null, pending: false }
  await completeOperationRequest(conn, requestState, {
    data: result, message: '修改成功', resourceType: 'sale_order', resourceId: id,
  })
  await commitFulfillment(conn, 'sale', id, previousDimensions)
  return result
}

// 单任务只改变本任务数量。整单金额还要包含已发部分、同仓其他任务及其他仓库的行。
function planSingleTaskAdjustment({ orderRow, taskRow, folded, taskItemRows, saleItemRows }) {
  const id = Number(orderRow.id)
  const taskWhId = Number(taskRow.warehouse_id)
  const taskWhName = taskRow.warehouse_name || orderRow.warehouse_name
  if (folded.some(it => it.warehouseId != null && Number(it.warehouseId) !== taskWhId)) {
    throw new AppError('单任务级改单须保持目标仓库任务所属仓库，不可跨仓调整', 400, 'SALE_ADJUSTMENT_WAREHOUSE_READ_ONLY')
  }

  const oldTaskQtyByProduct = new Map()
  const taskMetaByProduct = new Map()
  for (const r of taskItemRows) {
    const pid = Number(r.product_id)
    oldTaskQtyByProduct.set(pid, round2((oldTaskQtyByProduct.get(pid) || 0) + Number(r.required_qty || 0)))
    if (!taskMetaByProduct.has(pid)) {
      taskMetaByProduct.set(pid, {
        productCode: r.product_code,
        productName: r.product_name,
        unit: r.unit,
        articleNumber: r.article_number || null,
        spec: r.spec || null,
        color: r.color || null,
      })
    }
  }

  const newTaskQtyByProduct = new Map()
  const foldedByProduct = new Map()
  for (const item of folded) {
    const pid = Number(item.productId)
    if (foldedByProduct.has(pid)) {
      throw new AppError('同一任务改单中不能存在重复商品行', 400, 'DUPLICATE_SALE_ITEM_LINE')
    }
    foldedByProduct.set(pid, item)
    newTaskQtyByProduct.set(pid, round2(Number(item.quantity)))
  }

  const saleRowByProduct = new Map()
  const otherSaleRows = []
  for (const r of saleItemRows) {
    const rowWh = r.warehouse_id != null ? Number(r.warehouse_id) : Number(orderRow.warehouse_id)
    if (rowWh === taskWhId) {
      saleRowByProduct.set(Number(r.product_id), r)
    } else {
      otherSaleRows.push(r)
    }
  }

  const allProductIds = [...new Set([...oldTaskQtyByProduct.keys(), ...newTaskQtyByProduct.keys()])]
    .sort((a, b) => Number(a) - Number(b))

  const nextTaskWhUpdates = []
  const nextTaskWhInserts = []
  const nextTaskWhDeletes = []
  const taskWhAmounts = []

  // 先保留本仓未涉及本次目标任务的既有销售行金额
  for (const [pid, sRow] of saleRowByProduct.entries()) {
    if (!oldTaskQtyByProduct.has(pid) && !newTaskQtyByProduct.has(pid)) {
      taskWhAmounts.push(Number(sRow.amount || 0))
    }
  }

  for (const pid of allProductIds) {
    const oldTaskQty = oldTaskQtyByProduct.get(pid) || 0
    const newTaskQty = newTaskQtyByProduct.get(pid) || 0
    const delta = round2(newTaskQty - oldTaskQty)
    const saleRow = saleRowByProduct.get(pid)
    const foldedItem = foldedByProduct.get(pid)

    if (saleRow) {
      const nextQty = round2(Number(saleRow.quantity || 0) + delta)
      const shippedQty = Number(saleRow.shipped_qty || 0)
      const nextDispatchedQty = round2(Number(saleRow.dispatched_qty || 0) + delta)
      if (nextQty < shippedQty - 1e-6 || nextDispatchedQty < shippedQty - 1e-6) {
        throw new AppError(`商品「${saleRow.product_name}」调减后数量不能小于已出库数量 ${shippedQty}`, 400, 'SALE_ADJUSTMENT_BELOW_SHIPPED')
      }
      if (nextQty <= 1e-6) {
        nextTaskWhDeletes.push(Number(saleRow.id))
      } else {
        const unitPrice = foldedItem ? Number(foldedItem.unitPrice) : Number(saleRow.unit_price)
        const nextAmount = cashNumber(productCents(nextQty, unitPrice))
        const convRate = Number(saleRow.conversion_rate || 1) || 1
        const nextEntryQty = round2(nextQty / convRate)
        nextTaskWhUpdates.push({
          id: Number(saleRow.id),
          productId: pid,
          warehouseId: taskWhId,
          quantity: nextQty,
          entryQty: nextEntryQty,
          unitPrice,
          amount: nextAmount,
          dispatchedQty: Math.max(0, nextDispatchedQty),
          remark: foldedItem?.remark ?? saleRow.remark ?? null,
        })
        taskWhAmounts.push(nextAmount)
      }
    } else if (foldedItem && newTaskQty > 0) {
      const nextAmount = Number(foldedItem.amount)
      nextTaskWhInserts.push([
        id, taskWhId, taskWhName, foldedItem.productId, foldedItem.productCode, foldedItem.productName,
        foldedItem.unit, foldedItem.entryUnit, foldedItem.articleNumber || null, foldedItem.spec || null, foldedItem.color || null,
        newTaskQty, foldedItem.entryQty, foldedItem.conversionRate, foldedItem.unitPrice, nextAmount, foldedItem.remark || null,
        foldedItem.allowDecimalQtySnapshot, 1, newTaskQty, newTaskQty,
      ])
      taskWhAmounts.push(nextAmount)
    }
  }

  const total = cashNumber(sumCashCents([
    ...otherSaleRows.map(r => Number(r.amount || 0)),
    ...taskWhAmounts,
  ]))
  const oldTaskRows = Array.from(oldTaskQtyByProduct, ([productId, quantity]) => ({
    ...saleRowByProduct.get(productId), product_id: productId, quantity, warehouse_id: taskWhId,
  }))
  return {
    total, oldTaskRows, taskWhId, allProductIds, foldedByProduct, taskMetaByProduct,
    oldTaskQtyByProduct, newTaskQtyByProduct, nextTaskWhUpdates, nextTaskWhInserts, nextTaskWhDeletes,
  }
}

async function assertTaskPlanCanShip(conn, orderRow, saleItemRows, plan) {
  if (orderRow.commercial_model === 'kit-v1' || !saleItemRows.some(row => Number(row.shipped_qty) > 0)) return
  const basis = await assertFrozenAdjustment(conn, orderRow.id, plan.nextTaskWhUpdates, plan.nextTaskWhInserts.length > 0)
  if (!basis || basis.cashPolicy !== CASH_POLICY || orderRow.cash_policy !== CASH_POLICY) return
  const changes = new Map(plan.nextTaskWhUpdates.map(row => [row.id, row.quantity]))
  const removed = new Set(plan.nextTaskWhDeletes)
  const next = saleItemRows.filter(row => !removed.has(Number(row.id))).map(row => ({
    ...row, quantity: changes.get(Number(row.id)) ?? row.quantity,
  }))
  const net = rows => cashNumber(projectedAmounts(basis, rows, orderRow.warehouse_id).targetCents)
  return { before: net(saleItemRows), after: net(next) }
}

async function adjustSingleTaskWithinTransaction(conn, {
  orderRow, targetTaskId, items, operator, requestState, previousDimensions, before, changeReason, requestFingerprint, scopeWarehouseIds = null, ownsTransaction = true,
}, helpers) {
  const { recordSaleChange, buildPricingEvents } = helpers
  const id = Number(orderRow.id)
  if (!items || !items.length) throw new AppError('至少需要一条商品明细', 400)

  const taskRow = await lockStatusRow(conn, {
    table: 'warehouse_tasks',
    id: Number(targetTaskId),
    columns: 'id, task_no, sale_order_id, warehouse_id, warehouse_name, status, cancel_requested_at, adjustment_requested_at',
    entityName: '仓库任务',
  })
  if (Number(taskRow.sale_order_id) !== id) {
    throw new AppError('目标仓库任务不属于当前销售单', 400, 'SALE_ADJUSTMENT_TASK_MISMATCH')
  }
  assertInScope(scopeWarehouseIds, taskRow.warehouse_id, '仓库任务')
  if (taskRow.cancel_requested_at) throw new AppError('该任务正在拣货退回中，暂不能改单', 409)
  if (taskRow.adjustment_requested_at) throw new AppError('该任务已有改单在等待仓库确认，请先处理完成', 409)
  if (!WT_STATUS_ACTIVE.includes(Number(taskRow.status))) {
    throw new AppError('当前仓库任务状态不支持改单', 400)
  }

  const [taskItemRows] = await conn.query(
    `SELECT id, product_id, product_code, product_name, unit, article_number, spec, color, required_qty, picked_qty
       FROM warehouse_task_items
      WHERE task_id = ?
      ORDER BY id ASC FOR UPDATE`,
    [taskRow.id],
  )
  const saleItemRows = await originalSaleItems(conn, id)
  const folded = normalizeFixedSaleItems(items, saleItemRows)
  const plan = planSingleTaskAdjustment({ orderRow, taskRow, folded, taskItemRows, saleItemRows })
  const {
    total, oldTaskRows, taskWhId, allProductIds, foldedByProduct, taskMetaByProduct,
    oldTaskQtyByProduct, newTaskQtyByProduct, nextTaskWhUpdates, nextTaskWhInserts, nextTaskWhDeletes,
  } = plan
  helpers.verifyTaskChange(oldTaskRows, folded, { oldTotal: orderRow.total_amount, newTotal: total })
  const frozenAmounts = await assertTaskPlanCanShip(conn, orderRow, saleItemRows, plan)
  assertDiscountWithinTotal(orderRow.discount_amount, total)
  await assertCreditForAdjustedOrder(conn, { orderRow, newTotal: total, frozenAmounts, operator })

  await conn.query('UPDATE sale_orders SET total_amount = ? WHERE id = ?', [total, id])
  if (nextTaskWhDeletes.length) {
    await conn.query('DELETE FROM sale_order_items WHERE id IN (?)', [nextTaskWhDeletes])
  }
  if (nextTaskWhUpdates.length) {
    const qtyCases = []
    const entryCases = []
    const priceCases = []
    const amountCases = []
    const dispCases = []
    const dispFlagCases = []
    const remarkCases = []
    const qtyParams = []
    const entryParams = []
    const priceParams = []
    const amountParams = []
    const dispParams = []
    const dispFlagParams = []
    const remarkParams = []
    const ids = []
    for (const u of nextTaskWhUpdates) {
      ids.push(u.id)
      qtyCases.push('WHEN ? THEN ?'); qtyParams.push(u.id, u.quantity)
      entryCases.push('WHEN ? THEN ?'); entryParams.push(u.id, u.entryQty)
      priceCases.push('WHEN ? THEN ?'); priceParams.push(u.id, u.unitPrice)
      amountCases.push('WHEN ? THEN ?'); amountParams.push(u.id, u.amount)
      dispCases.push('WHEN ? THEN ?'); dispParams.push(u.id, u.dispatchedQty)
      dispFlagCases.push('WHEN ? THEN ?'); dispFlagParams.push(u.id, u.dispatchedQty > 0 ? 1 : 0)
      remarkCases.push('WHEN ? THEN ?'); remarkParams.push(u.id, u.remark)
    }
    await conn.query(
      `UPDATE sale_order_items
          SET quantity = CASE id ${qtyCases.join(' ')} END,
              entry_qty = CASE id ${entryCases.join(' ')} END,
              unit_price = CASE id ${priceCases.join(' ')} END,
              amount = CASE id ${amountCases.join(' ')} END,
              dispatched_qty = CASE id ${dispCases.join(' ')} END,
              dispatched = CASE id ${dispFlagCases.join(' ')} END,
              remark = CASE id ${remarkCases.join(' ')} END
        WHERE order_id = ? AND id IN (?)`,
      [...qtyParams, ...entryParams, ...priceParams, ...amountParams, ...dispParams, ...dispFlagParams, ...remarkParams, id, ids],
    )
  }
  // 任务内同一行改数量仍沿用原报价。实际改价才可作为新的普通报价。
  const prices = new Map(nextTaskWhUpdates.map(update => [update.id, update.unitPrice]))
  const repriced = saleItemRows.filter(row => row.split_price_origin != null && prices.has(Number(row.id))
    && !sameSplitPrice(row, prices.get(Number(row.id)))).map(row => Number(row.id))
  if (repriced.length) {
    await conn.query('UPDATE sale_order_items SET split_price_origin=NULL WHERE order_id=? AND id IN (?)', [id, repriced])
  }
  if (nextTaskWhInserts.length) {
    await conn.query(
      'INSERT INTO sale_order_items (order_id,warehouse_id,warehouse_name,product_id,product_code,product_name,unit,entry_unit,article_number,spec,color,quantity,entry_qty,conversion_rate,unit_price,amount,remark,allow_decimal_qty_snapshot,dispatched,reserved_qty,dispatched_qty) VALUES ?',
      [nextTaskWhInserts],
    )
  }

  await buildPricingEvents(conn, id, folded, operator)

  const preLockDims = allProductIds.map(pid => ({ product_id: pid, warehouse_id: taskWhId }))
  if (preLockDims.length) {
    recordLockAcquisition(conn, 'inventory', 'stock_dimension')
    await lockStockDimensions(conn, preLockDims)
  }

  const descriptors = []
  for (const pid of allProductIds) {
    const oldQty = oldTaskQtyByProduct.get(pid) || 0
    const newQty = newTaskQtyByProduct.get(pid) || 0
    if (Math.abs(newQty - oldQty) < 1e-6) continue
    const f = foldedByProduct.get(pid)
    const meta = f
      ? { productCode: f.productCode, productName: f.productName, unit: f.unit, articleNumber: f.articleNumber || null, spec: f.spec || null, color: f.color || null }
      : (taskMetaByProduct.get(pid) || { productCode: '', productName: `商品#${pid}`, unit: '', articleNumber: null, spec: null, color: null })
    const descriptor = await adjustSvc.applyProductDeltaWithinTransaction(conn, {
      taskId: Number(taskRow.id),
      warehouseId: taskWhId,
      saleOrderId: id,
      saleOrderNo: orderRow.order_no,
      productId: pid,
      productCode: meta.productCode,
      productName: meta.productName,
      unit: meta.unit,
      articleNumber: meta.articleNumber || null,
      spec: meta.spec || null,
      color: meta.color || null,
      oldRequiredQty: oldQty,
      newRequiredQty: newQty,
    })
    if (descriptor) descriptors.push(descriptor)
  }

  await syncExpectedBindingsAfterRebuild(conn, id)
  await conn.query(
    `UPDATE sale_order_items soi SET reserved_qty = COALESCE(soi.shipped_qty, 0) + (
       SELECT COALESCE(SUM(sr.qty), 0) FROM stock_reservations sr
       WHERE sr.ref_type='sale_order' AND sr.ref_id=soi.order_id
         AND sr.product_id=soi.product_id AND sr.warehouse_id=COALESCE(soi.warehouse_id, ?) AND sr.status=1
     ) WHERE soi.order_id=?`,
    [orderRow.warehouse_id, id],
  )

  if (!descriptors.length) {
    const saleEventId = await appendSaleEvent(conn, id, 'adjusted', `任务 ${taskRow.task_no} 修改明细`, '本次单任务修改未涉及数量变化', operator, { targetTaskId: Number(taskRow.id) })
    await recordSaleChange(conn, { orderRow, before, operator, changeReason, requestState, requestFingerprint, commercial: null, saleEventId, phase: 'execution_task_adjustment', pending: false, adjustmentId: null, adjustmentNo: null })
    const result = { adjustmentId: null, adjustmentNo: null, pending: false, targetTaskId: Number(taskRow.id) }
    await completeOperationRequest(conn, requestState, {
      data: result, message: '修改成功', resourceType: 'sale_order', resourceId: id,
    })
    if (ownsTransaction) {
      await commitFulfillment(conn, 'sale', id, previousDimensions)
      return result
    }
    return { ...result, _previousDimensions: previousDimensions }
  }

  await adjustSvc.finalizeTaskStatusAfterAdjustment(conn, {
    taskId: Number(taskRow.id), taskNo: taskRow.task_no, descriptors,
  })

  const needsPending = descriptors.some(d => d.pendingReturnQty > 0 || d.packageVoids.length || d.containerReturns.length)
  let adjustmentId = null
  let adjustmentNo = null
  if (needsPending) {
    adjustmentNo = await generateDailyCode(conn, 'ADJ', 'sale_order_adjustments', 'adjustment_no')
    const [adjRes] = await conn.query(
      `INSERT INTO sale_order_adjustments (sale_order_id, warehouse_task_id, adjustment_no, status, requested_by, requested_by_name)
       VALUES (?,?,?,1,?,?)`,
      [id, taskRow.id, adjustmentNo, operator?.userId ?? null, operator?.realName ?? null],
    )
    adjustmentId = adjRes.insertId
    for (const d of descriptors) {
      const hasPending = d.pendingReturnQty > 0 || d.packageVoids.length > 0 || d.containerReturns.length > 0
      const [itemRes] = await conn.query(
        `INSERT INTO sale_order_adjustment_items
           (adjustment_id, product_id, product_code, product_name, old_required_qty, new_required_qty, pending_return_qty, pending_pick_qty, status)
         VALUES (?,?,?,?,?,?,?,?,?)`,
        [adjustmentId, d.productId, d.productCode, d.productName, d.oldRequiredQty, d.newRequiredQty,
          d.pendingReturnQty, d.pendingPickQty, hasPending ? 1 : 3],
      )
      const itemId = itemRes.insertId
      for (const v of d.packageVoids) {
        await conn.query(
          `INSERT INTO sale_order_adjustment_package_voids (adjustment_item_id, package_id, barcode, other_products_snapshot)
           VALUES (?,?,?,?)`,
          [itemId, v.packageId, v.barcode, JSON.stringify(v.otherProducts || [])],
        )
      }
      for (const c of d.containerReturns) {
        await conn.query(
          `INSERT INTO sale_order_adjustment_container_returns (adjustment_item_id, source_container_id, original_container_id, qty)
           VALUES (?,?,?,?)`,
          [itemId, c.containerId, c.originalContainerId ?? c.containerId, c.qty],
        )
      }
    }
    await conn.query('UPDATE warehouse_tasks SET adjustment_requested_at=NOW() WHERE id=?', [taskRow.id])
    try {
      await recordWtEvent(conn, {
        taskId: Number(taskRow.id), taskNo: taskRow.task_no,
        eventType: WT_EVENT.ADJUSTMENT_REQUESTED,
        operatorId: operator?.userId ?? null, operatorName: operator?.realName ?? null,
        detail: { adjustmentId, adjustmentNo, saleOrderId: id, productCount: descriptors.length, scopedToTask: true },
      })
    } catch (eventErr) {
      require('../warehouse-tasks/warehouse-tasks.helpers').logSideEffectFailure(
        '仓库任务事件写入失败：单任务改单发起事件', eventErr, { taskId: taskRow.id, adjustmentId },
      )
    }
  }

  const saleEventId = await appendSaleEvent(
    conn, id, 'adjusted', `任务 ${taskRow.task_no} 修改明细`,
    needsPending
      ? `已针对任务 ${taskRow.task_no} 提交改单 ${adjustmentNo}，等待仓库确认后生效`
      : `已针对任务 ${taskRow.task_no} 修改明细，变更已直接生效`,
    operator,
    { adjustmentId, adjustmentNo, targetTaskId: Number(taskRow.id), productCount: descriptors.length, pending: needsPending },
  )

  await recordSaleChange(conn, { orderRow, before, operator, changeReason, requestState, requestFingerprint, commercial: null, saleEventId, phase: 'execution_task_adjustment', adjustmentId, adjustmentNo, pending: needsPending })
  const result = { adjustmentId, adjustmentNo, pending: needsPending, targetTaskId: Number(taskRow.id) }
  await completeOperationRequest(conn, requestState, {
    data: result,
    message: needsPending ? '单任务改单已提交，等待仓库确认' : '修改成功',
    resourceType: 'sale_order',
    resourceId: id,
  })
  if (ownsTransaction) {
    await commitFulfillment(conn, 'sale', id, previousDimensions)
    return result
  }
  return { ...result, _previousDimensions: previousDimensions }
}

async function executeAdjustmentWithConn(conn, id, input, helpers, { ownsTransaction = false } = {}) {
  const { hydrateSaleInput, assertNoDuplicateSaleItemLines, recordSaleChange, buildPricingEvents, operationAction } = helpers
  let { items } = input
  const {
    operator, requestKey, scopeWarehouseIds = null, commercialModel, commercialGroups,
    expectedRevision, expectedEditFingerprint, changeReason, targetTaskId = null,
    approvedByPdaRequest = false,
  } = input
  normalizeReason(changeReason)
  const orderRow = await lockStatusRow(conn, {
    table: 'sale_orders', id,
    columns: 'id, order_no, status, task_id, task_no, warehouse_id, warehouse_name, customer_id, total_amount, discount_amount, cash_policy, commercial_model, commercial_revision, disposal_handling_link_id, ship_date, is_urgent, carrier_id, carrier, freight_type, shipping_product, receiver_name, receiver_phone, receiver_address, remark',
    entityName: '销售单',
  })
  assertInScope(scopeWarehouseIds, orderRow.warehouse_id, '销售单')
  const handlingLink = await handlingGuards.readLink(conn, orderRow, 'sale_order', scopeWarehouseIds)
  commercialStore.assertModel(orderRow, { commercialModel, expectedRevision, expectedEditFingerprint }, { allowEdit: true })
  commercialStore.assertRequestKey(commercialModel || orderRow.commercial_model, requestKey)
  const [authRows] = await conn.query(
    'SELECT product_id, warehouse_id, reserved_qty, shipped_qty FROM sale_order_items WHERE order_id=?', [id],
  )
  for (const r of authRows) assertInScope(scopeWarehouseIds, r.warehouse_id ?? orderRow.warehouse_id, '销售单')
  const action = operationAction('adjust', id, { ...orderRow, commercial_model: commercialModel || orderRow.commercial_model })
  const { operator: _operator, requestKey: _requestKey, scopeWarehouseIds: _scope, approvedByPdaRequest: _approvedFlag, ...intent } = input
  const requestFingerprint = await assertChangeRequest(conn, { requestKey, action, userId: operator?.userId, payload: intent })
  const requestState = await beginOperationRequest(conn, { requestKey, action, userId: operator?.userId ?? null })
  await bindChangeRequest(conn, requestState, requestFingerprint)
  if (requestState.replay) {
    if (operator) operator.changeAuditHandled = true
    if (ownsTransaction) await conn.rollback()
    return requestState.responseData
  }

  await assertEditBaseline(conn, orderRow, { commercialModel, expectedRevision, expectedEditFingerprint })
  handlingGuards.assertEditable(handlingLink)
  commercialStore.assertRevision(orderRow, { expectedRevision })
  const isExecutionPhase = Number(orderRow.status) === SALE_STATUS.PICKING || Boolean(orderRow.task_id) || targetTaskId != null
  const carrierIdUnchanged = input.carrierId !== undefined && Number(input.carrierId ?? 0) === Number(orderRow.carrier_id ?? 0)
  // 未发送库房（占库期且无仓库任务）允许一并修改发货日期、快递、收货信息、加急与备注，仍锁定客户/仓库/折扣；
  // 已发送库房（执行期）维持全表头只读，发货/物流修改走独立打印与运单校验接口。
  const fixed = isExecutionPhase
    ? {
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
    : {
        customerId: 'customer_id',
        warehouseId: 'warehouse_id',
        discountAmount: 'discount_amount',
      }
  for (const [field, column] of Object.entries(fixed)) if (input[field] !== undefined && String(input[field] ?? '') !== String(orderRow[column] ?? '')) {
    if (['customerId', 'warehouseId', 'carrierId', 'freightType', 'discountAmount'].includes(field) && Number(input[field] ?? 0) === Number(orderRow[column] ?? 0)) continue
    throw new AppError(
      isExecutionPhase
        ? '改单仅能调整成交明细，客户、仓库和收货等订单信息须保持原值'
        : '占库期改单不能更换客户、默认仓库或整单折扣',
      400,
      'SALE_ADJUSTMENT_HEADER_READ_ONLY',
    )
  }
  const before = await captureSaleSnapshot(conn, id, orderRow)
  const commercial = commercialModel === 'kit-v1' ? await commercialResolver.resolve(conn, { customerId: orderRow.customer_id, warehouseId: orderRow.warehouse_id, commercialGroups, scopeWarehouseIds }, await commercialStore.loadGroups(conn, id, { lock: true })) : null
  if (commercial) items = commercial.items
  const previousDimensions = await captureDimensions(conn, 'sale', id)
  assertStatusAction('sale', 'adjust', orderRow.status)
  // 已发送到库房（执行期）的销售单严禁绕过 PDA 审批直接修改商品明细
  if (isExecutionPhase && approvedByPdaRequest !== true) {
    throw new AppError(
      '订单已发送库房，修改商品需先提交改单申请并经 PDA 仓库同意后才可生效',
      409,
      'SALE_ADJUSTMENT_APPROVAL_REQUIRED',
    )
  }
  // 申请至确认之间可能有其他任务完成。已锁定销售单，在重建行或释放预占前重新核对。
  await assertReservationLedger(conn, orderRow, authRows, { checkRemovedReturns: targetTaskId != null })
  const hydrated = await hydrateSaleInput(conn, {
    customerId: orderRow.customer_id,
    warehouseId: orderRow.warehouse_id,
    items,
    scopeWarehouseIds,
  })
  items = hydrated.items
  assertNoDuplicateSaleItemLines(items, orderRow.warehouse_id)
  if (targetTaskId != null && !commercial) {
    return await adjustSingleTaskWithinTransaction(conn, {
      orderRow,
      targetTaskId: Number(targetTaskId),
      items,
      operator,
      requestState,
      previousDimensions,
      before,
      changeReason,
      requestFingerprint,
      scopeWarehouseIds,
      ownsTransaction,
    }, helpers)
  }
  const [[adjGuard]] = await conn.query(
    `SELECT COUNT(DISTINCT warehouse_id) AS whCount,
            COALESCE(SUM(CASE WHEN shipped_qty > 0 THEN 1 ELSE 0 END), 0) AS shippedAny
     FROM sale_order_items WHERE order_id = ?`,
    [id],
  )
  if (Number(adjGuard.whCount) > 1) {
    throw new AppError('多仓发货的销售单不支持执行期改单，如需调整请用「取消剩余未发」', 400)
  }
  if (Number(adjGuard.shippedAny) > 0) {
    throw new AppError('销售单已部分发货，明细已锁定，只能继续发剩余或取消剩余', 400)
  }
  if (!orderRow.task_id) {
    let headerUpdate = null
    if (!isExecutionPhase) {
      const nextCarrierId = input.carrierId !== undefined
        ? (input.carrierId == null ? null : Number(input.carrierId))
        : (orderRow.carrier_id != null ? Number(orderRow.carrier_id) : null)
      let nextCarrierName = orderRow.carrier || null
      let nextShippingProduct = input.shippingProduct !== undefined ? (input.shippingProduct || null) : (orderRow.shipping_product || null)
      if (nextCarrierId != null) {
        const [[carrierRow]] = await conn.query(
          'SELECT id, name, is_active, platform_code, shipping_product FROM carriers WHERE id = ? AND deleted_at IS NULL',
          [nextCarrierId],
        )
        if (!carrierRow) throw new AppError('承运商不存在', 404)
        if (!carrierRow.is_active) throw new AppError(`承运商「${carrierRow.name}」已停用，无法保存`, 400)
        nextCarrierName = carrierRow.name
        nextShippingProduct = normalizeProduct(carrierRow.platform_code, nextShippingProduct || carrierRow.shipping_product)
      } else {
        nextCarrierName = null
        nextShippingProduct = null
      }
      const oldShipDate = orderRow.ship_date ? beijingTodayYmd(new Date(orderRow.ship_date)) : null
      headerUpdate = {
        shipDate: input.shipDate !== undefined ? (input.shipDate || null) : oldShipDate,
        carrierId: nextCarrierId,
        carrier: nextCarrierName,
        shippingProduct: nextShippingProduct,
        freightType: input.freightType !== undefined
          ? (input.freightType == null ? null : Number(input.freightType))
          : (orderRow.freight_type != null ? Number(orderRow.freight_type) : null),
        receiverName: input.receiverName !== undefined ? (String(input.receiverName).trim() || null) : (orderRow.receiver_name || null),
        receiverPhone: input.receiverPhone !== undefined ? (String(input.receiverPhone).trim() || null) : (orderRow.receiver_phone || null),
        receiverAddress: input.receiverAddress !== undefined ? (String(input.receiverAddress).trim() || null) : (orderRow.receiver_address || null),
        isUrgent: input.isUrgent !== undefined ? Boolean(input.isUrgent) : Boolean(orderRow.is_urgent),
        remark: input.remark !== undefined ? (String(input.remark).trim() || null) : (orderRow.remark || null),
      }
    }
    return await adjustReservedWithinTransaction(conn, { orderRow, items, headerUpdate, operator, requestState, previousDimensions, commercial, before, changeReason, requestFingerprint }, helpers)
  }

  const [executionTasks] = await conn.query(
    'SELECT id FROM warehouse_tasks WHERE sale_order_id=? AND deleted_at IS NULL ORDER BY id FOR UPDATE', [id],
  )
  const [[dispatchGuard]] = await conn.query(
    'SELECT COUNT(*) AS incomplete FROM sale_order_items WHERE order_id=? AND (dispatched_qty <> quantity OR reserved_qty <> quantity)', [id],
  )
  if (executionTasks.length !== 1 || Number(executionTasks[0].id) !== Number(orderRow.task_id) || Number(dispatchGuard.incomplete) > 0) {
    throw new AppError('分批派发或多任务订单暂不支持改单，请继续发货或取消剩余未发', 409, 'SALE_ADJUSTMENT_SPLIT_UNSUPPORTED')
  }
  const taskRow = await lockStatusRow(conn, {
    table: 'warehouse_tasks', id: orderRow.task_id,
    columns: 'id, task_no, status, cancel_requested_at, adjustment_requested_at',
    entityName: '仓库任务',
  })
  if (taskRow.cancel_requested_at) throw new AppError('该任务正在拣货退回中，暂不能改单', 409)
  if (taskRow.adjustment_requested_at) throw new AppError('该任务已有改单在等待仓库确认，请先处理完成', 409)
  if (!WT_STATUS_ACTIVE.includes(Number(taskRow.status))) {
    throw new AppError('当前仓库任务状态不支持改单', 400)
  }

  if (!items || !items.length) throw new AppError('至少需要一条商品明细', 400)

  const folded = commercial ? commercial.items : normalizeFixedSaleItems(items, await originalSaleItems(conn, id))

  const [oldItemRows] = await conn.query(
    'SELECT product_id, quantity, warehouse_id, warehouse_name FROM sale_order_items WHERE order_id=?',
    [id],
  )
  const oldQtyByProduct = new Map()
  for (const r of oldItemRows) {
    const pid = Number(r.product_id)
    oldQtyByProduct.set(pid, round2((oldQtyByProduct.get(pid) || 0) + Number(r.quantity)))
  }
  const executionWarehouseId = Number(oldItemRows.find(r => r.warehouse_id != null)?.warehouse_id ?? orderRow.warehouse_id)
  if (commercial && folded.some(item => Number(item.warehouseId) !== executionWarehouseId)) throw new AppError('执行期改单须保持原发货仓库', 400, 'SALE_ADJUSTMENT_WAREHOUSE_READ_ONLY')
  const newQtyByProduct = new Map()
  const productMeta = new Map()
  for (const item of folded) {
    const pid = Number(item.productId)
    newQtyByProduct.set(pid, round2((newQtyByProduct.get(pid) || 0) + Number(item.quantity)))
    if (!productMeta.has(pid)) {
      productMeta.set(pid, {
        productCode: item.productCode, productName: item.productName, unit: item.unit,
        articleNumber: item.articleNumber || null, spec: item.spec || null, color: item.color || null,
      })
    }
  }

  const total = commercial ? commercial.total : cashNumber(sumCashCents(folded.map(i => i.amount)))
  assertDiscountWithinTotal(orderRow.discount_amount, total)
  await assertCreditForAdjustedOrder(conn, { orderRow, newTotal: total, operator })
  await conn.query('UPDATE sale_orders SET total_amount=? WHERE id=?', [total, id])
  const deliverySnapshot = await snapshotItemCommitments(conn, id)
  if (commercial) await commercialStore.save(conn, id, Number(orderRow.commercial_revision) + 1, commercial)
  else await conn.query('DELETE FROM sale_order_items WHERE order_id=?', [id])
  const keptWarehouseId = oldItemRows.find(r => r.warehouse_id != null)?.warehouse_id
    ?? Number(orderRow.warehouse_id)
  const keptWarehouseName = oldItemRows.find(r => r.warehouse_name != null)?.warehouse_name
    ?? orderRow.warehouse_name
  const nonCommercialItems = commercial ? [] : folded
  if (nonCommercialItems.length) {
    const itemRows = nonCommercialItems.map(item => [
      id, keptWarehouseId, keptWarehouseName, item.productId, item.productCode, item.productName,
      item.unit, item.entryUnit, item.articleNumber || null, item.spec || null, item.color || null,
      item.quantity, item.entryQty, item.conversionRate, item.unitPrice, item.amount, item.remark || null,
      item.allowDecimalQtySnapshot, 1, item.quantity, item.quantity, item.splitPriceOrigin ?? null,
    ])
    await conn.query(
      'INSERT INTO sale_order_items (order_id,warehouse_id,warehouse_name,product_id,product_code,product_name,unit,entry_unit,article_number,spec,color,quantity,entry_qty,conversion_rate,unit_price,amount,remark,allow_decimal_qty_snapshot,dispatched,reserved_qty,dispatched_qty,split_price_origin) VALUES ?',
      [itemRows],
    )
  }

  if (commercial) {
    await conn.query('UPDATE sale_order_items SET dispatched_qty=quantity,dispatched=(quantity>0) WHERE order_id=?', [id])
    await commercialDispatch.replaceUnconfirmed(conn, id, Number(orderRow.task_id))
  }
  await restoreItemCommitments(conn, id, deliverySnapshot)
  if (!commercial) await buildPricingEvents(conn, id, folded, operator)

  const allProductIds = [...new Set([...oldQtyByProduct.keys(), ...newQtyByProduct.keys()])]
    .sort((a, b) => Number(a) - Number(b))
  const [bindingDims] = !commercial
    ? await conn.query(
      'SELECT product_id, warehouse_id FROM sale_order_expected_bindings WHERE sale_order_id = ? AND released_at IS NULL',
      [id],
    )
    : [[]]
  const preLockDims = [
    ...allProductIds.map(pid => ({ product_id: pid, warehouse_id: Number(keptWarehouseId) })),
    ...(bindingDims || []),
  ]
  if (preLockDims.length) {
    recordLockAcquisition(conn, 'inventory', 'stock_dimension')
    await lockStockDimensions(conn, preLockDims)
  }
  const descriptors = []
  for (const pid of allProductIds) {
    const oldQty = oldQtyByProduct.get(pid) || 0
    const newQty = newQtyByProduct.get(pid) || 0
    if (Math.abs(newQty - oldQty) < 1e-6) continue
    let meta = productMeta.get(pid)
    if (!meta) {
      const [[ti]] = await conn.query(
        'SELECT product_code, product_name, unit, article_number, spec, color FROM warehouse_task_items WHERE task_id=? AND product_id=?',
        [orderRow.task_id, pid],
      )
      meta = ti
        ? { productCode: ti.product_code, productName: ti.product_name, unit: ti.unit, articleNumber: ti.article_number, spec: ti.spec, color: ti.color }
        : { productCode: '', productName: `商品#${pid}`, unit: '', articleNumber: null, spec: null, color: null }
    }
    const descriptor = await adjustSvc.applyProductDeltaWithinTransaction(conn, {
      taskId: Number(orderRow.task_id),
      warehouseId: Number(keptWarehouseId),
      saleOrderId: id,
      saleOrderNo: orderRow.order_no,
      productId: pid,
      productCode: meta.productCode,
      productName: meta.productName,
      unit: meta.unit,
      articleNumber: meta.articleNumber || null,
      spec: meta.spec || null,
      color: meta.color || null,
      oldRequiredQty: oldQty,
      newRequiredQty: newQty,
    })
    if (descriptor) descriptors.push(descriptor)
  }
  if (!commercial) await syncExpectedBindingsAfterRebuild(conn, id)

  await conn.query(
    `UPDATE sale_order_items soi SET reserved_qty = (
       SELECT COALESCE(SUM(sr.qty), 0) FROM stock_reservations sr
       WHERE sr.ref_type='sale_order' AND sr.ref_id=soi.order_id
         AND sr.product_id=soi.product_id AND sr.warehouse_id=soi.warehouse_id AND sr.status=1
     ) WHERE soi.order_id=?`, [id],
  )
  if (!descriptors.length) {
    const saleEventId = await appendSaleEvent(conn, id, 'adjusted', '修改明细', '本次修改未涉及数量变化', operator)
    await recordSaleChange(conn, { orderRow, before, operator, changeReason, requestState, requestFingerprint, commercial, saleEventId, phase: 'execution_adjustment', pending: false, adjustmentId: null, adjustmentNo: null })
    const result = { adjustmentId: null, adjustmentNo: null, pending: false }
    await completeOperationRequest(conn, requestState, {
      data: result, message: '修改成功', resourceType: 'sale_order', resourceId: id,
    })
    if (ownsTransaction) {
      await commitFulfillment(conn, 'sale', id, previousDimensions)
      return result
    }
    return { ...result, _previousDimensions: previousDimensions }
  }

  await adjustSvc.finalizeTaskStatusAfterAdjustment(conn, {
    taskId: Number(orderRow.task_id), taskNo: orderRow.task_no, descriptors,
  })

  const needsPending = descriptors.some(d => d.pendingReturnQty > 0 || d.packageVoids.length || d.containerReturns.length)
  let adjustmentId = null
  let adjustmentNo = null
  if (needsPending) {
    adjustmentNo = await generateDailyCode(conn, 'ADJ', 'sale_order_adjustments', 'adjustment_no')
    const [adjRes] = await conn.query(
      `INSERT INTO sale_order_adjustments (sale_order_id, warehouse_task_id, adjustment_no, status, requested_by, requested_by_name)
       VALUES (?,?,?,1,?,?)`,
      [id, orderRow.task_id, adjustmentNo, operator?.userId ?? null, operator?.realName ?? null],
    )
    adjustmentId = adjRes.insertId
    for (const d of descriptors) {
      const hasPending = d.pendingReturnQty > 0 || d.packageVoids.length > 0 || d.containerReturns.length > 0
      const [itemRes] = await conn.query(
        `INSERT INTO sale_order_adjustment_items
           (adjustment_id, product_id, product_code, product_name, old_required_qty, new_required_qty, pending_return_qty, pending_pick_qty, status)
         VALUES (?,?,?,?,?,?,?,?,?)`,
        [adjustmentId, d.productId, d.productCode, d.productName, d.oldRequiredQty, d.newRequiredQty,
          d.pendingReturnQty, d.pendingPickQty, hasPending ? 1 : 3],
      )
      const itemId = itemRes.insertId
      for (const v of d.packageVoids) {
        await conn.query(
          `INSERT INTO sale_order_adjustment_package_voids (adjustment_item_id, package_id, barcode, other_products_snapshot)
           VALUES (?,?,?,?)`,
          [itemId, v.packageId, v.barcode, JSON.stringify(v.otherProducts || [])],
        )
      }
      for (const c of d.containerReturns) {
        await conn.query(
          `INSERT INTO sale_order_adjustment_container_returns (adjustment_item_id, source_container_id, original_container_id, qty)
           VALUES (?,?,?,?)`,
          [itemId, c.containerId, c.originalContainerId ?? c.containerId, c.qty],
        )
      }
    }
    await conn.query('UPDATE warehouse_tasks SET adjustment_requested_at=NOW() WHERE id=?', [orderRow.task_id])
    try {
      await recordWtEvent(conn, {
        taskId: Number(orderRow.task_id), taskNo: orderRow.task_no,
        eventType: WT_EVENT.ADJUSTMENT_REQUESTED,
        operatorId: operator?.userId ?? null, operatorName: operator?.realName ?? null,
        detail: { adjustmentId, adjustmentNo, saleOrderId: id, productCount: descriptors.length },
      })
    } catch (eventErr) {
      require('../warehouse-tasks/warehouse-tasks.helpers').logSideEffectFailure(
        '仓库任务事件写入失败：改单发起事件', eventErr, { taskId: orderRow.task_id, adjustmentId },
      )
    }
  }

  const saleEventId = await appendSaleEvent(
    conn, id, 'adjusted', '修改明细',
    needsPending
      ? `已提交改单 ${adjustmentNo}，等待仓库确认后生效`
      : '已修改明细，变更已直接生效',
    operator,
    { adjustmentId, adjustmentNo, productCount: descriptors.length, pending: needsPending },
  )

  await recordSaleChange(conn, { orderRow, before, operator, changeReason, requestState, requestFingerprint, commercial, saleEventId, phase: 'execution_adjustment', adjustmentId, adjustmentNo, pending: needsPending })
  const result = { adjustmentId, adjustmentNo, pending: needsPending }
  await completeOperationRequest(conn, requestState, {
    data: result,
    message: needsPending ? '改单已提交，等待仓库确认' : '修改成功',
    resourceType: 'sale_order',
    resourceId: id,
  })
  if (ownsTransaction) {
    await commitFulfillment(conn, 'sale', id, previousDimensions)
    return result
  }
  return { ...result, _previousDimensions: previousDimensions }
}

async function requestAdjustment(id, input, helpers) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    return await executeAdjustmentWithConn(conn, id, { ...input, approvedByPdaRequest: false }, helpers, { ownsTransaction: true })
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    resetLockOrder(conn)
    conn.release()
  }
}

module.exports = {
  planSingleTaskAdjustment,
  assertTaskPlanCanShip,
  assertCreditForAdjustedOrder,
  syncExpectedBindingsAfterRebuild,
  adjustReservedWithinTransaction,
  executeAdjustmentWithConn,
  requestAdjustment,
}
