const { autoAssignAfterCommit } = require('./warehouse-tasks.sorting-bin')
const { pool } = require('../../config/db')
const AppError = require('../../utils/AppError')
const { lockStatusRow, compareAndSetStatus } = require('../../utils/statusTransition')
const {
  WT_STATUS,
  WT_STATUS_NAME,
  WT_STATUS_PICK_POOL,
  isValidTransition,
  assertWarehouseTaskAction,
} = require('../../constants/warehouseTaskStatus')
const { WT_EVENT, record: recordEvent } = require('./warehouse-task-events.service')
const { beginResourceOperationRequest, completeOperationRequest } = require('../../utils/operationRequest')
const { logSideEffectFailure, assertTaskPickScanClosure, assertTaskScope } = require('./warehouse-tasks.helpers')
const { findById } = require('./warehouse-tasks.query')
const { planPickSuggestions } = require('./pick-suggestions')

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
async function readyToShipWithinTransaction(conn, id, { requestKey, userId, scopeWarehouseIds = null, pdaWarehouseId = null, lockedSaleId = null, onSorting } = {}) {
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

  // 散件盒拆零取货生成的取货标签（status=4 待手动打印）必须先点击打印释放，
  // 否则下游分拣/复核/打包强制扫描该 I 码时现场无纸标签可扫导致卡死。
  if (!isReturnOut) {
    const [unprintedPickLabels] = await conn.query(
      `SELECT DISTINCT j.id
         FROM print_jobs j
         INNER JOIN scan_logs sl
           ON sl.container_id = j.ref_id
          AND sl.task_id = ?
          AND COALESCE(sl.scan_purpose, 1) = 1
          AND sl.source_container_id IS NOT NULL
        WHERE j.ref_type = 'inventory_container'
          AND j.status = 4
        ORDER BY j.id ASC`,
      [id],
    )
    if (unprintedPickLabels.length > 0) {
      const awaitingPrintJobIds = unprintedPickLabels.map(r => Number(r.id))
      throw new AppError(
        `本任务还有 ${awaitingPrintJobIds.length} 张散件盒取货标签尚未打印，请先点击打印贴标后再完成拣货`,
        409,
        'PICK_LABELS_AWAITING_PRINT',
        { awaitingPrintJobIds },
      )
    }
  }

  // 若在「拣货中」已边拣边把全部货品扫入分拣格，拣货完成后直接进入「待复核(4)」，等待复核员扫码确认
  let targetStatus = isReturnOut ? WT_STATUS.SHIPPING : WT_STATUS.SORTING
  if (!isReturnOut) {
    const [sortCheckRows] = await conn.query(
      'SELECT required_qty, sorted_qty FROM warehouse_task_items WHERE task_id = ?',
      [id],
    )
    const allAlreadySorted = sortCheckRows.length > 0
      && sortCheckRows.every(i => Number(i.sorted_qty) >= Number(i.required_qty))
    if (allAlreadySorted && isValidTransition(taskRow.status, WT_STATUS.CHECKING)) {
      targetStatus = WT_STATUS.CHECKING
    }
  }

  await compareAndSetStatus(conn, {
    table: 'warehouse_tasks',
    id,
    fromStatus: taskRow.status,
    toStatus: targetStatus,
    entityName: '仓库任务',
  })
  if (lockedSaleId != null) {
    const { syncPickingByWarehouseTaskWithinTransaction } = require('../sale/sale.picking-sync')
    await syncPickingByWarehouseTaskWithinTransaction(conn, lockedSaleId, {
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
      message: isReturnOut
        ? '已标记为待出库'
        : targetStatus === WT_STATUS.CHECKING
          ? '拣货与入格已完成，已进入待复核'
          : '已标记为待分拣',
      resourceType: 'warehouse_task',
      resourceId: id,
    })
  }
  if (payload.status === WT_STATUS.SORTING) onSorting?.(taskRow.warehouse_id)
  return payload
}

async function readyToShip(id, { requestKey, userId, scopeWarehouseIds = null, pdaWarehouseId = null } = {}) {
  const conn = await pool.getConnection()
  let queueWarehouse
  let payload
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
    payload = await readyToShipWithinTransaction(conn, id, {
      requestKey, userId, scopeWarehouseIds, pdaWarehouseId, lockedSaleId: saleId,
      onSorting: warehouseId => { queueWarehouse = warehouseId },
    })
    await conn.commit()
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
  if (queueWarehouse) await autoAssignAfterCommit([queueWarehouse], 'auto_after_pick_done')
  return payload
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
  const params = [productIds, warehouseId]
  let lockClause
  if (opts.lockedTaskIds) {
    if (!opts.lockedTaskIds.length) return {}
    lockClause = 'AND c.locked_by_task_id IN (?)'
    params.push(opts.lockedTaskIds)
  } else if (opts.onlyUnlocked) {
    lockClause = 'AND c.locked_by_task_id IS NULL'
  } else {
    lockClause = opts.onlyLockedByTask
      ? 'AND c.locked_by_task_id = ?'
      : 'AND (c.locked_by_task_id IS NULL OR c.locked_by_task_id = ?)'
    params.push(taskId)
  }
  const [containers] = await pool.query(
    `SELECT c.id AS containerId, c.barcode, c.container_type AS containerType, c.remaining_qty AS remainingQty,
            c.product_id AS productId,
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
       loc.zone ASC, loc.aisle ASC, loc.rack ASC, loc.level ASC, loc.position ASC,
       c.created_at ASC, c.id ASC`,
    params,
  )
  const grouped = {}
  for (const c of containers) {
    if (!grouped[c.productId]) grouped[c.productId] = []
    grouped[c.productId].push(c)
  }
  return grouped
}

/** 当前任务没有可拣容器时，说明同仓哪些任务独占了相关 ACTIVE 容器。 */
async function _fetchBlockingTasks(productIds, warehouseId, taskId, { singleSkuBatch = false } = {}) {
  if (!productIds.length) return {}
  // 单一 SKU 的多任务共用阻塞列表。按任务编号取前 4，逐行排除自己后仍可保留前 3。
  const filter = singleSkuBatch ? 'c.locked_by_task_id IS NOT NULL' : 'c.locked_by_task_id <> ?'
  const limit = singleSkuBatch ? 4 : 3
  const [rows] = await pool.query(
    `SELECT c.product_id AS productId, wt.id AS taskId, wt.task_no AS taskNo,
            COUNT(*) AS containerCount, SUM(c.remaining_qty) AS quantity
       FROM inventory_containers c
       JOIN warehouse_tasks wt ON wt.id = c.locked_by_task_id
      WHERE c.product_id IN (?) AND c.warehouse_id = ? AND wt.warehouse_id = ?
        AND ${filter} AND c.status = 1 AND c.deleted_at IS NULL
        AND c.remaining_qty > 0 AND wt.deleted_at IS NULL AND wt.status NOT IN (?, ?)
      GROUP BY c.product_id, wt.id, wt.task_no
      ORDER BY c.product_id, wt.id
      LIMIT ?`,
    [productIds, warehouseId, warehouseId, ...(singleSkuBatch ? [] : [taskId]),
      WT_STATUS.SHIPPED, WT_STATUS.CANCELLED, singleSkuBatch ? 4 : 200],
  )
  const grouped = {}
  for (const row of rows) {
    const entries = grouped[row.productId] || (grouped[row.productId] = [])
    if (entries.length < limit) entries.push({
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

  const plansByItemId = new Map()
  const emptySuggestionProductIds = []
  for (const item of pendingItems) {
    const remaining = Math.max(0, Math.round((item.requiredQty - item.pickedQty) * 100) / 100)
    const plan = planPickSuggestions({
      containers: grouped[item.productId] || [],
      remaining,
      taskId,
      isSaleReturnReverse,
    })
    plansByItemId.set(item.id, plan)
    if (!plan.suggestions.length) emptySuggestionProductIds.push(item.productId)
  }
  const blockedProductIds = [...new Set(emptySuggestionProductIds)]
  const blockedByProduct = await _fetchBlockingTasks(blockedProductIds, task.warehouseId, taskId)

  const items = task.items.map(item => {
    const remaining = Math.max(0, Math.round((item.requiredQty - item.pickedQty) * 100) / 100)
    if (remaining <= 0) {
      return {
        ...item,
        remaining: 0,
        suggestions: [],
        blockedByTasks: [],
        pickPlanSummary: { unmatchedQty: 0, oversizedCaseCount: 0, minOversizedCaseQty: null },
        locationSummaries: [],
      }
    }
    const plan = plansByItemId.get(item.id) || {
      suggestions: [],
      pickPlanSummary: { unmatchedQty: remaining, oversizedCaseCount: 0, minOversizedCaseQty: null },
      locationSummaries: [],
    }
    return {
      ...item,
      remaining,
      blockedByTasks: blockedByProduct[item.productId] || [],
      suggestions: plan.suggestions,
      pickPlanSummary: plan.pickPlanSummary,
      locationSummaries: plan.locationSummaries || [],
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
    const remaining = Math.max(0, Math.round((item.requiredQty - item.pickedQty) * 100) / 100)
    const rawList = grouped[item.productId] || []
    const rawById = new Map(rawList.map(c => [Number(c.containerId), c]))
    const plan = planPickSuggestions({
      containers: rawList,
      remaining,
      taskId,
      isSaleReturnReverse,
    })
    for (const s of plan.suggestions.filter(entry => entry.recommended)) {
      const raw = rawById.get(Number(s.containerId))
      allSteps.push({
        itemId:       item.id,
        productId:    item.productId,
        productCode:  item.productCode,
        productName:  item.productName,
        unit:         item.unit,
        containerId:  s.containerId,
        barcode:      s.barcode,
        locationCode: s.locationCode || null,
        zone:         raw?.zone     || '',
        aisle:        raw?.aisle    || '',
        rack:         raw?.rack     || '',
        level:        raw?.level    || '',
        position:     raw?.position || '',
        qty:          s.suggestedPickQty,
        locked:       s.locked,
      })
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

// 只汇集已通过任务范围筛选、仍有待拣量的行。每个仓单独查，保留原库位和 FIFO 顺序。
async function _populateSkuPlans(productId, lines) {
  const pendingByWarehouse = new Map()
  for (const line of lines) {
    if (line.remaining <= 0) continue
    if (!pendingByWarehouse.has(line.warehouseId)) pendingByWarehouse.set(line.warehouseId, [])
    pendingByWarehouse.get(line.warehouseId).push(line)
  }
  await Promise.all(Array.from(pendingByWarehouse, async ([warehouseId, pending]) => {
    const reverseIds = new Set()
    let needsUnlocked = false
    for (const line of pending) {
      if (line.taskType === 'sale_return_out') reverseIds.add(line.taskId)
      else needsUnlocked = true
    }
    const [free, locked] = await Promise.all([
      needsUnlocked ? _fetchContainersForProducts([productId], warehouseId, null, { onlyUnlocked: true }) : {},
      reverseIds.size ? _fetchContainersForProducts([productId], warehouseId, null, { lockedTaskIds: [...reverseIds] }) : {},
    ])
    const byTask = new Map()
    for (const box of locked[productId] || []) {
      const id = Number(box.lockedByTaskId)
      if (!byTask.has(id)) byTask.set(id, [])
      byTask.get(id).push(box)
    }
    const empty = []
    for (const line of pending) {
      const isSaleReturnReverse = line.taskType === 'sale_return_out'
      const containers = isSaleReturnReverse ? byTask.get(line.taskId) : free[productId]
      const plan = planPickSuggestions({
        containers: containers || [], remaining: line.remaining, taskId: line.taskId, isSaleReturnReverse,
      })
      line.suggestions = plan.suggestions
      line.pickPlanSummary = plan.pickPlanSummary
      line.locationSummaries = plan.locationSummaries || []
      if (!line.suggestions.length) empty.push(line)
    }
    if (!empty.length) return
    const singleSkuBatch = empty.some(line => line.taskId !== empty[0].taskId)
    const blocked = await _fetchBlockingTasks([productId], warehouseId, empty[0].taskId, { singleSkuBatch })
    for (const line of empty) {
      line.blockedByTasks = (blocked[productId] || []).filter(task => task.taskId !== line.taskId).slice(0, 3)
    }
  }))
}

/**
 * 按商品（SKU）聚合当前待拣任务明细与推荐库位：
 * 用于 PDA「商品列表」直接进入按商品拣货视图，无需先跳入单个订单任务页。
 */
async function getMySkuPickDetail(productId, scopeWarehouseIds = null) {
  const pid = Number(productId)
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    throw new AppError('商品编号无效', 400, 'INVALID_ID')
  }
  const params = [pid]
  let scopeSql = ''
  if (Array.isArray(scopeWarehouseIds)) {
    if (scopeWarehouseIds.length) { scopeSql = ' AND wt.warehouse_id IN (?)'; params.push(scopeWarehouseIds) }
    else scopeSql = ' AND 1=0'
  }
  const [rows] = await pool.query(
    `SELECT
       wt.id AS taskId, wt.task_no AS taskNo, wt.task_type AS taskType,
       wt.sale_order_no AS saleOrderNo, wt.customer_name AS customerName,
       wt.warehouse_id AS warehouseId, wt.warehouse_name AS warehouseName,
       wt.status, wt.priority, wt.shortage_reported_at AS shortageReportedAt,
       wti.id AS itemId, wti.product_id AS productId,
       wti.product_code AS productCode, wti.product_name AS productName,
       wti.article_number AS articleNumber, wti.spec, wti.color, wti.unit,
       wti.required_qty AS requiredQty, wti.picked_qty AS pickedQty,
       wti.allow_decimal_qty_snapshot AS allowDecimalQtySnapshot
     FROM warehouse_task_items wti
     INNER JOIN warehouse_tasks wt ON wt.id = wti.task_id
     WHERE wti.product_id = ?
       AND wt.status IN (${WT_STATUS_PICK_POOL.join(',')})
       AND wt.deleted_at IS NULL
       AND wt.cancel_requested_at IS NULL
       AND wt.adjustment_requested_at IS NULL${scopeSql}
     ORDER BY
       CASE WHEN wti.picked_qty >= wti.required_qty THEN 1 ELSE 0 END ASC,
       wt.priority ASC,
       wt.id ASC,
       wti.id ASC`,
    params,
  )

  if (!rows.length) {
    const [[prod]] = await pool.query(
      'SELECT id, code, name, article_number, spec, color, unit FROM product_items WHERE id = ? AND deleted_at IS NULL',
      [pid],
    )
    if (!prod) throw new AppError('商品不存在', 404)
    return {
      productId: Number(prod.id),
      productCode: prod.code,
      productName: prod.name,
      articleNumber: prod.article_number || null,
      spec: prod.spec || null,
      color: prod.color || null,
      unit: prod.unit || '',
      totalRequired: 0,
      totalPicked: 0,
      totalRemaining: 0,
      lines: [],
    }
  }

  const taskIds = [...new Set(rows.map(r => Number(r.taskId)))]
  const [taskTotals] = await pool.query(
    `SELECT task_id AS taskId,
            COALESCE(SUM(required_qty), 0) AS totalRequired,
            COALESCE(SUM(picked_qty), 0) AS totalPicked
     FROM warehouse_task_items
     WHERE task_id IN (?)
     GROUP BY task_id`,
    [taskIds],
  )
  const taskTotalById = new Map(taskTotals.map(t => [Number(t.taskId), {
    totalRequired: Number(t.totalRequired),
    totalPicked: Number(t.totalPicked),
  }]))

  const lines = rows.map(r => {
    const taskId = Number(r.taskId)
    const warehouseId = Number(r.warehouseId)
    const requiredQty = Number(r.requiredQty)
    const pickedQty = Number(r.pickedQty)
    const remaining = Math.max(0, Math.round((requiredQty - pickedQty) * 100) / 100)
    const totals = taskTotalById.get(taskId) || { totalRequired: requiredQty, totalPicked: pickedQty }
    return {
      taskId,
      taskNo: r.taskNo,
      taskType: r.taskType || 'sale_out',
      saleOrderNo: r.saleOrderNo || null,
      customerName: r.customerName || null,
      warehouseId,
      warehouseName: r.warehouseName || null,
      status: Number(r.status),
      statusName: WT_STATUS_NAME[r.status] ?? String(r.status),
      priority: Number(r.priority || 2),
      shortagePending: Boolean(r.shortageReportedAt),
      itemId: Number(r.itemId),
      requiredQty,
      pickedQty,
      remaining,
      allowDecimalQty: r.allowDecimalQtySnapshot == null ? true : Number(r.allowDecimalQtySnapshot) === 1,
      taskTotalRequired: totals.totalRequired,
      taskTotalPicked: totals.totalPicked,
      suggestions: [],
      blockedByTasks: [],
      pickPlanSummary: { unmatchedQty: 0, oversizedCaseCount: 0, minOversizedCaseQty: null },
      locationSummaries: [],
    }
  })
  await _populateSkuPlans(pid, lines)

  const first = rows[0]
  const totalRequired = Math.round(lines.reduce((s, l) => s + l.requiredQty, 0) * 100) / 100
  const totalPicked = Math.round(lines.reduce((s, l) => s + l.pickedQty, 0) * 100) / 100
  const totalRemaining = Math.max(0, Math.round((totalRequired - totalPicked) * 100) / 100)

  return {
    productId: pid,
    productCode: first.productCode,
    productName: first.productName,
    articleNumber: first.articleNumber || null,
    spec: first.spec || null,
    color: first.color || null,
    unit: first.unit || '',
    totalRequired,
    totalPicked,
    totalRemaining,
    lines,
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
  getMySkuPickDetail,
}
