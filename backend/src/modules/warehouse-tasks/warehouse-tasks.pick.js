const { pool } = require('../../config/db')
const AppError = require('../../utils/AppError')
const { lockStatusRow, compareAndSetStatus } = require('../../utils/statusTransition')
const {
  WT_STATUS,
  isValidTransition,
  assertWarehouseTaskAction,
} = require('../../constants/warehouseTaskStatus')
const { WT_EVENT, record: recordEvent } = require('./warehouse-task-events.service')
const { beginResourceOperationRequest, completeOperationRequest } = require('../../utils/operationRequest')
const { logSideEffectFailure, assertTaskPickScanClosure, assertTaskScope } = require('./warehouse-tasks.helpers')
const { findById } = require('./warehouse-tasks.query')

/**
 * 清理本仓孤立容器锁（历史兼容入口：新任务已直接以 PICKING(2) 创建，跳过废弃的 PENDING(1) 态）
 */
async function startPicking(id, { scopeWarehouseIds = null, pdaWarehouseId = null } = {}) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const taskRow = await lockStatusRow(conn, {
      table: 'warehouse_tasks',
      id,
      columns: 'id, status, warehouse_id, cancel_requested_at, adjustment_requested_at',
      entityName: '仓库任务',
    })
    assertTaskScope(taskRow, { scopeWarehouseIds, pdaWarehouseId })
    if (taskRow.cancel_requested_at) {
      throw new AppError('该任务正在拣货退回中，不可开始备货', 409)
    }
    if (taskRow.adjustment_requested_at) {
      throw new AppError('该任务有改单正在等待仓库确认，请先处理完成', 409)
    }
    assertWarehouseTaskAction('startPicking', taskRow.status)
    // 兼容历史库中可能残存的 PENDING(1) 记录：推进至 PICKING(2)；现行所有新任务创建即为 PICKING(2)。
    if (Number(taskRow.status) === WT_STATUS.PENDING) {
      await compareAndSetStatus(conn, {
        table: 'warehouse_tasks',
        id,
        fromStatus: WT_STATUS.PENDING,
        toStatus: WT_STATUS.PICKING,
        entityName: '仓库任务',
      })
    }
    // 清除本仓孤立容器锁（限定 warehouse_id = taskRow.warehouse_id，防止跨仓无意解锁）。
    await conn.query(
      `UPDATE inventory_containers c
       LEFT JOIN warehouse_tasks wt ON wt.id = c.locked_by_task_id
       SET c.locked_by_task_id = NULL, c.locked_at = NULL
       WHERE c.warehouse_id = ?
         AND c.locked_by_task_id IS NOT NULL
         AND (wt.id IS NULL OR wt.status IN (?,?))`,
      [taskRow.warehouse_id, WT_STATUS.SHIPPED, WT_STATUS.CANCELLED],
    )
    await conn.commit()
  } catch (e) { await conn.rollback(); throw e }
  finally { conn.release() }
}

/**
 * 已废弃：已拣数量仅允许由拣货扫码（scan_logs）累加
 */
async function updatePickedQty() {
  throw new AppError('禁止直接修改已拣数量，请使用 PDA 拣货扫码', 400)
}

function getPickingSaleId(task) {
  if (task.task_type === 'purchase_return' || task.task_type === 'sale_return_out') return null
  return task.sale_order_id == null ? null : Number(task.sale_order_id)
}

async function lockPickingSales(conn, saleIds) {
  const ids = [...new Set(saleIds.filter(id => id != null))]
  if (!ids.length) return
  await conn.query('SELECT id FROM sale_orders FORCE INDEX (PRIMARY) WHERE id IN (?) ORDER BY id FOR UPDATE', [ids])
}

/** 拣货完成后推进任务，调用方须已锁定需同步的关联销售单。 */
async function readyToShipWithinTransaction(conn, id, { requestKey, userId, scopeWarehouseIds = null, pdaWarehouseId = null, lockedSaleId = null } = {}) {
  const taskRow = await lockStatusRow(conn, {
    table: 'warehouse_tasks',
    id,
    columns: 'id, task_no, task_type, status, sale_order_id, cancel_requested_at, adjustment_requested_at, shortage_reported_at, warehouse_id',
    entityName: '仓库任务',
  })
  assertTaskScope(taskRow, { scopeWarehouseIds, pdaWarehouseId })
  if (getPickingSaleId(taskRow) !== lockedSaleId) {
    throw new AppError('拣货任务关联的销售单已变化，请刷新后核对', 409, 'WAREHOUSE_PICK_SALE_CHANGED')
  }
  if (taskRow.cancel_requested_at) {
    throw new AppError('该任务正在拣货退回中，不可继续拣货', 409)
  }
  if (taskRow.adjustment_requested_at) {
    throw new AppError('该任务有改单正在等待仓库确认，请先处理完成', 409)
  }
  if (taskRow.shortage_reported_at) {
    throw new AppError('该任务有待处理的现场报缺/破损异常，请先由销售或主管处置后再推进', 409, 'WAREHOUSE_TASK_SHORTAGE_PENDING')
  }
  // 两类退货出库（采购退货、销售退货返货）都不走分拣/复核/打包：货要退回给供应商/客户，
  // 不是销售发货，装箱打印那套在这里没有对应物
  const isReturnOut = taskRow.task_type === 'purchase_return' || taskRow.task_type === 'sale_return_out'

  let requestState = { enabled: false }
  if (requestKey) {
    requestState = await beginResourceOperationRequest(conn, {
      requestKey,
      action: 'warehouse.ready-to-ship',
      userId: userId || null,
      resourceType: 'warehouse_task',
      resourceId: id,
    })
    if (requestState.replay) {
      return requestState.responseData
    }
  }

  // 同键重放取原结果。新请求才按当前阶段判断能否推进。
  const targetStatus = isReturnOut ? WT_STATUS.SHIPPING : WT_STATUS.SORTING
  if (isReturnOut) {
    if (Number(taskRow.status) !== WT_STATUS.PICKING) {
      throw new AppError('退货出库任务已不在拣货中，请核对原操作结果', 409, 'RETURN_READY_STATUS_CHANGED')
    }
  } else {
    const rule = assertWarehouseTaskAction('readyToShip', taskRow.status)
    if (!isValidTransition(taskRow.status, rule.toStatus)) {
      throw new AppError(`非法状态迁移：${taskRow.status} → ${rule.toStatus}`, 400)
    }
  }

  await assertTaskPickScanClosure(conn, id)
  await compareAndSetStatus(conn, {
    table: 'warehouse_tasks',
    id,
    fromStatus: taskRow.status,
    toStatus: targetStatus,
    entityName: '仓库任务',
  })
  if (lockedSaleId != null) {
    const saleSvc = require('../sale/sale.service')
    await saleSvc.syncPickingByWarehouseTaskWithinTransaction(conn, lockedSaleId, {
      taskId: Number(taskRow.id),
      taskNo: taskRow.task_no,
    })
  }
  try {
    await recordEvent(conn, {
      taskId: id,
      taskNo: taskRow.task_no,
      eventType: WT_EVENT.PICKING_DONE,
      fromStatus: taskRow.status,
      toStatus: targetStatus,
    })
  } catch (eventErr) {
    logSideEffectFailure('仓库任务事件写入失败：拣货完成事件', eventErr, {
      taskId: id,
      taskNo: taskRow.task_no,
      eventType: WT_EVENT.PICKING_DONE,
      fromStatus: taskRow.status,
      toStatus: targetStatus,
    })
  }
  const payload = { taskId: id, status: targetStatus }
  if (requestState.enabled) {
    await completeOperationRequest(conn, requestState, {
      data: payload,
      message: isReturnOut ? '已标记为待出库' : '已标记为待分拣',
      resourceType: 'warehouse_task',
      resourceId: id,
    })
  }
  return payload
}

async function readyToShip(id, { requestKey, userId, scopeWarehouseIds = null, pdaWarehouseId = null } = {}) {
  const conn = await pool.getConnection()
  try {
    // 在事务前定位销售单，避免加锁等待前建立一致性读快照。
    const [[identity]] = await conn.query(
      'SELECT task_type, sale_order_id, warehouse_id FROM warehouse_tasks WHERE id=? AND deleted_at IS NULL', [id],
    )
    if (!identity) throw new AppError('仓库任务不存在', 404)
    assertTaskScope(identity, { scopeWarehouseIds, pdaWarehouseId })
    const saleId = getPickingSaleId(identity)
    await conn.beginTransaction()
    // 与销售改单、取消、出库使用相同的销售单 → 仓库任务锁序。
    await lockPickingSales(conn, [saleId])
    const payload = await readyToShipWithinTransaction(conn, id, { requestKey, userId, scopeWarehouseIds, pdaWarehouseId, lockedSaleId: saleId })
    await conn.commit()
    return payload
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

/**
 * 公共容器查询 — 一次性批量获取多个商品的可用容器，按库位路径排序
 * 消除 getPickSuggestions / getPickRoute 的 N+1 查询
 *
 * @param {number[]} productIds
 * @param {number}   warehouseId
 * @param {number}   taskId       - 当前任务ID（排除其他任务锁定的容器）
 * @param {object}  [opts]
 * @param {boolean} [opts.onlyLockedByTask] - 只取「本任务已锁定」的容器。
 *   返货出库（sale_return_out）建单时就把这张退货单的原批次容器整批预锁给本任务，
 *   对它是「分配给我的待拣目标」而非「已占用」。若沿用默认口径，会把同商品**别的批**
 *   （未预锁）也一起推荐出来，操作员点了必被 scan-logs 的返货白名单拒掉（409），
 *   而真正该拣的原批次反而因为带锁定标记被前端禁用。
 * @returns {Record<number, Array>}  key = productId
 */
async function _fetchContainersForProducts(productIds, warehouseId, taskId, opts = {}) {
  if (!productIds.length) return {}
  const lockClause = opts.onlyLockedByTask
    ? 'AND c.locked_by_task_id = ?'
    : 'AND (c.locked_by_task_id IS NULL OR c.locked_by_task_id = ?)'
  const [containers] = await pool.query(
    `SELECT c.id AS containerId, c.barcode, c.container_type AS containerType, c.remaining_qty AS remainingQty,
            c.product_id AS productId,
            c.batch_no AS batchNo, c.exp_date AS expDate,
            c.locked_by_task_id AS lockedByTaskId,
            loc.code AS locationCode,
            loc.zone, loc.aisle, loc.rack, loc.level, loc.position
     FROM inventory_containers c
     LEFT JOIN warehouse_locations loc ON loc.id = c.location_id
     WHERE c.product_id IN (?)
       AND c.warehouse_id = ?
       AND c.remaining_qty > 0
       AND c.status = 1
       AND c.deleted_at IS NULL
       ${lockClause}
     ORDER BY
       (c.exp_date IS NULL) ASC, c.exp_date ASC,
       loc.zone ASC, loc.aisle ASC, loc.rack ASC, loc.level ASC, loc.position ASC,
       c.created_at ASC`,
    [productIds, warehouseId, taskId],
  )
  const grouped = {}
  for (const c of containers) {
    if (!grouped[c.productId]) grouped[c.productId] = []
    grouped[c.productId].push(c)
  }
  return grouped
}

/** 当前任务没有可拣容器时，说明同仓哪些任务独占了相关 ACTIVE 容器。 */
async function _fetchBlockingTasks(productIds, warehouseId, taskId) {
  if (!productIds.length) return {}
  const [rows] = await pool.query(
    `SELECT c.product_id AS productId, wt.id AS taskId, wt.task_no AS taskNo,
            COUNT(*) AS containerCount, SUM(c.remaining_qty) AS quantity
       FROM inventory_containers c
       JOIN warehouse_tasks wt ON wt.id = c.locked_by_task_id
      WHERE c.product_id IN (?) AND c.warehouse_id = ? AND wt.warehouse_id = ?
        AND c.locked_by_task_id <> ? AND c.status = 1 AND c.deleted_at IS NULL
        AND c.remaining_qty > 0 AND wt.deleted_at IS NULL AND wt.status NOT IN (?, ?)
      GROUP BY c.product_id, wt.id, wt.task_no
      ORDER BY c.product_id, wt.id
      LIMIT 200`,
    [productIds, warehouseId, warehouseId, taskId, WT_STATUS.SHIPPED, WT_STATUS.CANCELLED],
  )
  const grouped = {}
  for (const row of rows) {
    const entries = grouped[row.productId] || (grouped[row.productId] = [])
    if (entries.length < 3) entries.push({
      taskId: Number(row.taskId), taskNo: row.taskNo,
      containerCount: Number(row.containerCount), quantity: Number(row.quantity),
    })
  }
  return grouped
}

/**
 * 自动推荐拣货容器（N+1 已优化：批量查询后 JS 分组）
 */
async function getPickSuggestions(taskId, scopeWarehouseIds = null) {
  const task = await findById(taskId, scopeWarehouseIds)
  if (task.cancelRequestedAt) {
    throw new AppError('该任务正在拣货退回中，不可继续拣货', 409)
  }
  assertWarehouseTaskAction('viewPickWork', task.status)

  const isSaleReturnReverse = task.taskType === 'sale_return_out'
  const pendingItems = task.items.filter(i => i.requiredQty - i.pickedQty > 0)
  const productIds   = pendingItems.map(i => i.productId)
  const grouped      = await _fetchContainersForProducts(productIds, task.warehouseId, taskId,
    { onlyLockedByTask: isSaleReturnReverse })
  const blockedProductIds = [...new Set(productIds.filter(productId => !(grouped[productId] || []).length))]
  const blockedByProduct = await _fetchBlockingTasks(blockedProductIds, task.warehouseId, taskId)

  const items = task.items.map(item => {
    const remaining = item.requiredQty - item.pickedQty
    if (remaining <= 0) return { ...item, remaining: 0, suggestions: [], blockedByTasks: [] }
    // 返货出库的预锁容器是**整批白名单**（出库要逐个容器数量闭合），不能只给前 10 个：
    // 少显示的那几个操作员在推荐里点不到，只能去手工翻库位扫码。
    const containers = isSaleReturnReverse ? (grouped[item.productId] || []) : (grouped[item.productId] || []).slice(0, 10)
    return {
      ...item,
      remaining,
      blockedByTasks: blockedByProduct[item.productId] || [],
      suggestions: containers.map(c => ({
        containerId:  c.containerId,
        barcode:      c.barcode,
        containerKind: Number(c.containerType) === 2 || /^B/i.test(String(c.barcode || '')) ? 'plastic_box' : 'inventory',
        locationCode: c.locationCode || null,
        remainingQty: Number(c.remainingQty),
        batchNo:      c.batchNo || null,
        expDate:      c.expDate || null,
        // 前端 SuggestionRow 把 locked 当作「不可点」。对普通任务，本任务已锁的容器代表
        // 「这次拣货已经扫过它」，禁用是对的；但返货出库的预锁容器恰恰是分配给本任务的
        // 待拣目标，标成锁定会让正确批次全部点不了（2026-09-26 PDA 实测）。
        locked:       isSaleReturnReverse ? false : c.lockedByTaskId === taskId,
      })),
    }
  })

  return { taskId, taskNo: task.taskNo, items }
}

/**
 * 生成最优拣货路线（N+1 已优化：批量查询后 JS 分组排序）
 */
async function getPickRoute(taskId, scopeWarehouseIds = null) {
  const task = await findById(taskId, scopeWarehouseIds)
  if (task.cancelRequestedAt) {
    throw new AppError('该任务正在拣货退回中，不可继续拣货', 409)
  }
  assertWarehouseTaskAction('viewPickWork', task.status)

  const isSaleReturnReverse = task.taskType === 'sale_return_out'
  const pendingItems = task.items.filter(i => i.requiredQty - i.pickedQty > 0)
  const productIds   = pendingItems.map(i => i.productId)
  const grouped      = await _fetchContainersForProducts(productIds, task.warehouseId, taskId,
    { onlyLockedByTask: isSaleReturnReverse })

  const allSteps = []
  for (const item of pendingItems) {
    let need = item.requiredQty - item.pickedQty
    for (const c of (grouped[item.productId] || [])) {
      if (need <= 0) break
      const qty = Math.min(Number(c.remainingQty), need)
      allSteps.push({
        itemId:       item.id,
        productId:    item.productId,
        productCode:  item.productCode,
        productName:  item.productName,
        unit:         item.unit,
        containerId:  c.containerId,
        barcode:      c.barcode,
        locationCode: c.locationCode || null,
        zone:     c.zone     || '',
        aisle:    c.aisle    || '',
        rack:     c.rack     || '',
        level:    c.level    || '',
        position: c.position || '',
        qty,
        // 同 getPickSuggestions：返货出库的预锁容器是待拣目标，不是「已占用」，不标锁定
        locked: isSaleReturnReverse ? false : c.lockedByTaskId === taskId,
      })
      need -= qty
    }
  }

  allSteps.sort((a, b) => {
    for (const k of ['zone','aisle','rack','level','position']) {
      if (a[k] < b[k]) return -1
      if (a[k] > b[k]) return  1
    }
    return 0
  })

  return {
    taskId,
    taskNo: task.taskNo,
    totalSteps: allSteps.length,
    route: allSteps.map((s, idx) => ({
      step:         idx + 1,
      itemId:       s.itemId,
      productName:  s.productName,
      productCode:  s.productCode,
      unit:         s.unit,
      containerId:  s.containerId,
      barcode:      s.barcode,
      locationCode: s.locationCode,
      qty:          s.qty,
      locked:       s.locked,
    })),
  }
}

module.exports = {
  startPicking,
  updatePickedQty,
  readyToShip,
  readyToShipWithinTransaction,
  getPickingSaleId,
  lockPickingSales,
  getPickSuggestions,
  getPickRoute,
}
