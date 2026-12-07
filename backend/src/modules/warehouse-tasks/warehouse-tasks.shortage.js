'use strict'

const { pool } = require('../../config/db')
const AppError = require('../../utils/AppError')
const { lockStatusRow } = require('../../utils/statusTransition')
const { scopeFilter, assertInScope } = require('../../utils/warehouseScope')
const { assertQtyPrecision } = require('../../utils/qtyPrecision')
const { roundQty, round2 } = require('../../utils/unitConversion')
const { cashNumber, roundCashCents, sumCashCents } = require('../../utils/cashMoney')
const { WT_STATUS } = require('../../constants/warehouseTaskStatus')
const { beginResourceOperationRequest, completeOperationRequest } = require('../../utils/operationRequest')
const { partialReleaseByProduct } = require('../../engine/reservationEngine')
const { lockStockDimension } = require('../../engine/containerEngine')
const { commitFulfillment } = require('../fulfillment/fulfillment.refresh')
const { appendSaleEvent } = require('../sale/sale.events')
const { assertDiscountWithinTotal } = require('../sale/sale.contracts')
const { WT_EVENT, record: recordEvent } = require('./warehouse-task-events.service')
const { assertTaskScope, logSideEffectFailure } = require('./warehouse-tasks.helpers')

const SHORTAGE_STATUS = Object.freeze({
  PENDING: 1,
  RESOLVED_SHORT_SHIP: 2,
  RESOLVED_RESUME: 3,
})

const REASON_LABEL = Object.freeze({
  missing: '实物短缺',
  damaged: '商品破损',
  not_found: '库位无货',
})

function fmtShortage(r) {
  return {
    id: Number(r.id),
    taskId: Number(r.task_id),
    taskNo: r.task_no,
    saleOrderId: r.sale_order_id != null ? Number(r.sale_order_id) : null,
    taskItemId: Number(r.task_item_id),
    warehouseId: Number(r.warehouse_id),
    productId: Number(r.product_id),
    productCode: r.product_code || null,
    productName: r.product_name || null,
    unit: r.unit || null,
    requiredQty: Number(r.required_qty),
    pickedQty: Number(r.picked_qty),
    shortageQty: Number(r.shortage_qty),
    reasonType: r.reason_type || 'missing',
    reasonLabel: REASON_LABEL[r.reason_type] || '实物短缺',
    remark: r.remark || null,
    status: Number(r.status),
    statusLabel: Number(r.status) === 2 ? '已按实拣短发' : (Number(r.status) === 3 ? '已补货恢复' : '待处理'),
    reportedBy: r.reported_by != null ? Number(r.reported_by) : null,
    reportedByName: r.reported_by_name || null,
    resolvedBy: r.resolved_by != null ? Number(r.resolved_by) : null,
    resolvedByName: r.resolved_by_name || null,
    resolvedAt: r.resolved_at || null,
    resolutionRemark: r.resolution_remark || null,
    createdAt: r.created_at,
  }
}

/**
 * PDA 拣货现场上报实物短缺/破损，挂起任务等待销售或主管处置。
 */
async function reportShortage(taskId, {
  itemId,
  shortageQty,
  reasonType = 'missing',
  remark = null,
  requestKey = null,
  operator = null,
  scopeWarehouseIds = null,
  pdaWarehouseId = null,
} = {}) {
  const conn = await pool.getConnection()
  let saleOrderIdForNotify = null
  let notifyMeta = null
  try {
    await conn.beginTransaction()
    const taskRow = await lockStatusRow(conn, {
      table: 'warehouse_tasks',
      id: Number(taskId),
      columns: 'id, task_no, task_type, sale_order_id, warehouse_id, status, cancel_requested_at, adjustment_requested_at, shortage_reported_at',
      entityName: '仓库任务',
    })
    assertTaskScope(taskRow, { scopeWarehouseIds, pdaWarehouseId })

    const requestState = await beginResourceOperationRequest(conn, {
      requestKey,
      action: 'warehouse.shortage-report',
      userId: operator?.userId ?? null,
      resourceType: 'warehouse_task',
      resourceId: Number(taskId),
    })
    if (requestState.replay) {
      await conn.rollback()
      return requestState.responseData
    }

    if (taskRow.cancel_requested_at) throw new AppError('该任务正在拣货退回中，不可报缺', 409)
    if (taskRow.adjustment_requested_at) throw new AppError('该任务有改单正在等待仓库确认，请先处理完成', 409)
    if (Number(taskRow.status) !== WT_STATUS.PICKING) {
      throw new AppError('仅「拣货中」任务支持现场报缺/破损上报', 400)
    }

    const [[itemRow]] = await conn.query(
      `SELECT id, product_id, product_code, product_name, unit, required_qty, picked_qty
         FROM warehouse_task_items
        WHERE id = ? AND task_id = ? FOR UPDATE`,
      [Number(itemId), Number(taskId)],
    )
    if (!itemRow) throw new AppError('任务明细不存在', 404)

    await assertQtyPrecision(conn, [{ productId: itemRow.product_id, qty: shortageQty, label: '报缺数量' }])
    const qty = roundQty(shortageQty)
    const remaining = roundQty(Number(itemRow.required_qty) - Number(itemRow.picked_qty))
    if (!(qty > 0) || qty > remaining + 1e-6) {
      throw new AppError(`报缺数量须大于 0 且不超过当前未拣余量 ${remaining}`, 400, 'SHORTAGE_QTY_INVALID')
    }

    const normalizedReason = Object.prototype.hasOwnProperty.call(REASON_LABEL, reasonType) ? reasonType : 'missing'
    const trimmedRemark = remark ? String(remark).trim().slice(0, 200) : null

    const [ins] = await conn.query(
      `INSERT INTO warehouse_task_shortages
         (task_id, task_no, sale_order_id, task_item_id, warehouse_id,
          product_id, product_code, product_name, unit,
          required_qty, picked_qty, shortage_qty, reason_type, remark,
          status, reported_by, reported_by_name)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?,?)`,
      [
        Number(taskRow.id), taskRow.task_no, taskRow.sale_order_id ?? null, Number(itemRow.id), Number(taskRow.warehouse_id),
        Number(itemRow.product_id), itemRow.product_code, itemRow.product_name, itemRow.unit,
        Number(itemRow.required_qty), Number(itemRow.picked_qty), qty, normalizedReason, trimmedRemark,
        operator?.userId ?? null, operator?.realName ?? null,
      ],
    )

    await conn.query(
      'UPDATE warehouse_tasks SET shortage_reported_at = COALESCE(shortage_reported_at, NOW()) WHERE id = ?',
      [Number(taskRow.id)],
    )

    try {
      await recordEvent(conn, {
        taskId: Number(taskRow.id),
        taskNo: taskRow.task_no,
        eventType: WT_EVENT.SHORTAGE_REPORTED,
        operatorId: operator?.userId ?? null,
        operatorName: operator?.realName ?? null,
        detail: {
          shortageId: Number(ins.insertId),
          productId: Number(itemRow.product_id),
          productName: itemRow.product_name,
          shortageQty: qty,
          reasonType: normalizedReason,
          remark: trimmedRemark,
        },
      })
    } catch (eventErr) {
      logSideEffectFailure('仓库任务事件写入失败：拣货报缺事件', eventErr, { taskId: taskRow.id, shortageId: ins.insertId })
    }

    const [[createdRow]] = await conn.query('SELECT * FROM warehouse_task_shortages WHERE id = ?', [ins.insertId])
    const payload = fmtShortage(createdRow)
    await completeOperationRequest(conn, requestState, {
      data: payload,
      message: '已上报现场缺货/破损，任务已挂起等待销售处置',
      resourceType: 'warehouse_task',
      resourceId: Number(taskRow.id),
    })

    saleOrderIdForNotify = taskRow.sale_order_id != null ? Number(taskRow.sale_order_id) : null
    notifyMeta = { taskNo: taskRow.task_no, productName: itemRow.product_name, qty, reasonLabel: REASON_LABEL[normalizedReason] }
    await conn.commit()
    return payload
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
    if (saleOrderIdForNotify && notifyMeta) {
      try {
        const [[so]] = await pool.query('SELECT order_no, operator_id FROM sale_orders WHERE id = ?', [saleOrderIdForNotify])
        if (so?.operator_id) {
          const notifSvc = require('../notifications/notifications.service')
          if (typeof notifSvc.create === 'function') {
            await notifSvc.create({
              userId: Number(so.operator_id),
              title: `拣货报缺提醒：${notifyMeta.taskNo}`,
              content: `销售单 ${so.order_no} 任务 ${notifyMeta.taskNo} 上报「${notifyMeta.reasonLabel}」：${notifyMeta.productName} 缺口 ${notifyMeta.qty}，请及时处理（按实拣短发或补货恢复）。`,
              bizType: 'sale_order',
              bizId: saleOrderIdForNotify,
            })
          }
        }
      } catch (notifyErr) {
        logSideEffectFailure('拣货报缺站内通知发送失败', notifyErr, { saleOrderId: saleOrderIdForNotify })
      }
    }
  }
}

async function listShortages({ taskId = null, saleOrderId = null, status = null, scopeWarehouseIds = null } = {}) {
  const conds = []
  const params = []
  if (taskId != null) { conds.push('s.task_id = ?'); params.push(Number(taskId)) }
  if (saleOrderId != null) { conds.push('s.sale_order_id = ?'); params.push(Number(saleOrderId)) }
  if (status != null) { conds.push('s.status = ?'); params.push(Number(status)) }
  const scope = scopeFilter(scopeWarehouseIds, 's.warehouse_id')
  const where = conds.length ? `WHERE ${conds.join(' AND ')}${scope.sql}` : (scope.sql ? `WHERE 1=1${scope.sql}` : '')
  const [rows] = await pool.query(
    `SELECT s.* FROM warehouse_task_shortages s ${where} ORDER BY s.status ASC, s.created_at DESC, s.id DESC LIMIT 200`,
    [...params, ...scope.params],
  )
  return rows.map(fmtShortage)
}

/**
 * ERP 处置现场报缺：
 * - action = 'resume'：线下已补货/移库，解除挂起恢复继续拣货；
 * - action = 'short_ship'：普通销售单同意按实拣短发，精准扣减任务需求与销售行数量并释放缺口预占。
 */
async function resolveShortage(shortageId, {
  action = 'resume',
  remark = null,
  requestKey = null,
  operator = null,
  scopeWarehouseIds = null,
} = {}) {
  if (!['resume', 'short_ship'].includes(action)) {
    throw new AppError('处置动作无效，仅支持 resume 或 short_ship', 400)
  }
  const conn = await pool.getConnection()
  try {
    const [[peek]] = await conn.query(
      'SELECT id, task_id, sale_order_id, warehouse_id FROM warehouse_task_shortages WHERE id = ?',
      [Number(shortageId)],
    )
    if (!peek) throw new AppError('报缺记录不存在', 404)
    assertInScope(scopeWarehouseIds, peek.warehouse_id, '仓库任务')

    await conn.beginTransaction()
    // 严格遵守全局锁序：先 sale_orders（short_ship 时），再 warehouse_tasks，再报缺与明细行，再库存维度。
    let saleRow = null
    if (action === 'short_ship') {
      if (!peek.sale_order_id) {
        throw new AppError('非销售出库任务不支持按实拣短发，请选择恢复拣货或取消任务', 400)
      }
      saleRow = await lockStatusRow(conn, {
        table: 'sale_orders',
        id: Number(peek.sale_order_id),
        columns: 'id, order_no, status, warehouse_id, total_amount, discount_amount, commercial_model',
        entityName: '销售单',
      })
      assertInScope(scopeWarehouseIds, saleRow.warehouse_id, '销售单')
      if (saleRow.commercial_model === 'kit-v1') {
        throw new AppError('成套配件订单暂不支持按实拣短发，请使用补货恢复或取消剩余', 400, 'KIT_SHORT_SHIP_UNSUPPORTED')
      }
    }

    const taskRow = await lockStatusRow(conn, {
      table: 'warehouse_tasks',
      id: Number(peek.task_id),
      columns: 'id, task_no, task_type, sale_order_id, warehouse_id, status, cancel_requested_at, adjustment_requested_at, shortage_reported_at',
      entityName: '仓库任务',
    })
    assertInScope(scopeWarehouseIds, taskRow.warehouse_id, '仓库任务')

    const requestState = await beginResourceOperationRequest(conn, {
      requestKey,
      action: 'warehouse.shortage-resolve',
      userId: operator?.userId ?? null,
      resourceType: 'warehouse_task_shortage',
      resourceId: Number(shortageId),
    })
    if (requestState.replay) {
      await conn.rollback()
      return requestState.responseData
    }

    const [[shortageRow]] = await conn.query(
      'SELECT * FROM warehouse_task_shortages WHERE id = ? AND task_id = ? FOR UPDATE',
      [Number(shortageId), Number(taskRow.id)],
    )
    if (!shortageRow) throw new AppError('报缺记录归属已变化，请刷新后重试', 409)
    if (Number(shortageRow.status) !== SHORTAGE_STATUS.PENDING) {
      throw new AppError('该报缺记录已处理，请勿重复操作', 409, 'SHORTAGE_ALREADY_RESOLVED')
    }

    const trimmedRemark = remark ? String(remark).trim().slice(0, 200) : null
    const nextStatus = action === 'short_ship' ? SHORTAGE_STATUS.RESOLVED_SHORT_SHIP : SHORTAGE_STATUS.RESOLVED_RESUME

    if (action === 'short_ship') {
      if (Number(taskRow.status) !== WT_STATUS.PICKING) {
        throw new AppError('任务已不在拣货中，无法执行按实拣短发', 409)
      }
      if (taskRow.cancel_requested_at || taskRow.adjustment_requested_at) {
        throw new AppError('任务存在取消或改单挂起，请先处理完成后再处置报缺', 409)
      }
      const [[wtItem]] = await conn.query(
        'SELECT id, product_id, product_name, required_qty, picked_qty FROM warehouse_task_items WHERE id = ? AND task_id = ? FOR UPDATE',
        [Number(shortageRow.task_item_id), Number(taskRow.id)],
      )
      if (!wtItem) throw new AppError('任务明细不存在', 404)
      const reduceQty = roundQty(shortageRow.shortage_qty)
      const newRequired = roundQty(Number(wtItem.required_qty) - reduceQty)
      if (newRequired < Number(wtItem.picked_qty) - 1e-6) {
        throw new AppError('该明细已拣数量超过短发后目标量，请核对后选择恢复或走改单归还', 409)
      }
      if (newRequired <= 1e-6) {
        throw new AppError('短发后该任务明细数量将归零，请从销售单发起取消订单', 400, 'SHORT_SHIP_ZERO_USE_CANCEL')
      }

      const [saleItems] = await conn.query(
        'SELECT * FROM sale_order_items WHERE order_id = ? ORDER BY id ASC FOR UPDATE',
        [saleRow.id],
      )
      const targetSaleItem = saleItems.find(
        (r) => Number(r.product_id) === Number(wtItem.product_id)
          && Number(r.warehouse_id ?? saleRow.warehouse_id) === Number(taskRow.warehouse_id),
      )
      if (!targetSaleItem) throw new AppError('未找到对应销售单明细行', 409)
      const nextSaleQty = round2(Number(targetSaleItem.quantity) - reduceQty)
      const nextDispatched = round2(Number(targetSaleItem.dispatched_qty) - reduceQty)
      if (nextSaleQty < Number(targetSaleItem.shipped_qty || 0) - 1e-6 || nextSaleQty <= 1e-6) {
        throw new AppError('调减后销售数量不能低于已出库量或归零，请使用取消订单流程', 400)
      }
      const convRate = Number(targetSaleItem.conversion_rate || 1) || 1
      const nextEntryQty = round2(nextSaleQty / convRate)
      const nextLineAmount = cashNumber(roundCashCents(nextSaleQty * Number(targetSaleItem.unit_price)))
      const nextTotal = cashNumber(sumCashCents(
        saleItems.map((r) => (Number(r.id) === Number(targetSaleItem.id) ? nextLineAmount : Number(r.amount || 0))),
      ))
      assertDiscountWithinTotal(saleRow.discount_amount, nextTotal)

      await lockStockDimension(conn, Number(wtItem.product_id), Number(taskRow.warehouse_id))
      await partialReleaseByProduct(conn, {
        refType: 'sale_order',
        refId: Number(saleRow.id),
        productId: Number(wtItem.product_id),
        warehouseId: Number(taskRow.warehouse_id),
        qty: reduceQty,
      })

      await conn.query('UPDATE warehouse_task_items SET required_qty = ? WHERE id = ?', [newRequired, wtItem.id])
      await conn.query(
        `UPDATE sale_order_items
            SET quantity = ?, entry_qty = ?, amount = ?, dispatched_qty = ?,
                reserved_qty = GREATEST(0, reserved_qty - ?)
          WHERE id = ?`,
        [nextSaleQty, nextEntryQty, nextLineAmount, Math.max(0, nextDispatched), reduceQty, targetSaleItem.id],
      )
      await conn.query('UPDATE sale_orders SET total_amount = ? WHERE id = ?', [nextTotal, saleRow.id])
      await appendSaleEvent(
        conn,
        saleRow.id,
        'shortage_short_ship',
        '报缺按实拣短发',
        `任务 ${taskRow.task_no} 商品「${wtItem.product_name}」同意短发 ${reduceQty}，已同步减量并释放预占${trimmedRemark ? `（${trimmedRemark}）` : ''}`,
        operator,
        { shortageId: Number(shortageRow.id), taskId: Number(taskRow.id), productId: Number(wtItem.product_id), reduceQty },
      )
    }

    await conn.query(
      `UPDATE warehouse_task_shortages
          SET status = ?, resolved_by = ?, resolved_by_name = ?, resolved_at = NOW(), resolution_remark = ?
        WHERE id = ?`,
      [nextStatus, operator?.userId ?? null, operator?.realName ?? null, trimmedRemark, shortageRow.id],
    )

    const [[{ remainPending }]] = await conn.query(
      'SELECT COUNT(*) AS remainPending FROM warehouse_task_shortages WHERE task_id = ? AND status = 1',
      [taskRow.id],
    )
    if (Number(remainPending) === 0) {
      await conn.query('UPDATE warehouse_tasks SET shortage_reported_at = NULL WHERE id = ?', [taskRow.id])
    }

    try {
      await recordEvent(conn, {
        taskId: Number(taskRow.id),
        taskNo: taskRow.task_no,
        eventType: WT_EVENT.SHORTAGE_RESOLVED,
        operatorId: operator?.userId ?? null,
        operatorName: operator?.realName ?? null,
        detail: { shortageId: Number(shortageRow.id), action, remark: trimmedRemark, cleared: Number(remainPending) === 0 },
      })
    } catch (eventErr) {
      logSideEffectFailure('仓库任务事件写入失败：报缺处置事件', eventErr, { taskId: taskRow.id, shortageId: shortageRow.id })
    }

    const [[updatedRow]] = await conn.query('SELECT * FROM warehouse_task_shortages WHERE id = ?', [shortageRow.id])
    const payload = {
      ...fmtShortage(updatedRow),
      taskShortageCleared: Number(remainPending) === 0,
    }
    await completeOperationRequest(conn, requestState, {
      data: payload,
      message: action === 'short_ship' ? '已同意按实拣短发并释放缺口预占' : '已解除报缺挂起，仓库可继续拣货',
      resourceType: 'warehouse_task_shortage',
      resourceId: Number(shortageId),
    })

    if (action === 'short_ship' && saleRow) {
      await commitFulfillment(conn, 'sale', Number(saleRow.id))
    } else {
      await conn.commit()
    }
    return payload
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

module.exports = {
  SHORTAGE_STATUS,
  REASON_LABEL,
  fmtShortage,
  reportShortage,
  listShortages,
  resolveShortage,
}
