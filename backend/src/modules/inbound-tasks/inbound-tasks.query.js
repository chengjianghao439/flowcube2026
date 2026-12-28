const { pool } = require('../../config/db')
const AppError = require('../../utils/AppError')
const logger = require('../../utils/logger')
const { CONTAINER_STATUS } = require('../../engine/containerEngine')
const { getInboundClosureThresholds } = require('../../utils/inboundThresholds')
const { scopeFilter, assertInScope } = require('../../utils/warehouseScope')
const { normalizePagination } = require('../../utils/pagination')
const {
  parseJson,
  fmtTask,
  fmtItem,
  fmtPurchasableItem,
  fmtContainer,
} = require('./inbound-tasks.helpers')
const {
  DEFAULT_INBOUND_THRESHOLDS,
  buildPrintStatus,
  buildPutawayStatus,
  buildAuditStatus,
  buildExceptionFlags,
  buildReceiptStatus,
  deriveInboundPrintJobState,
  buildInboundPrintBatches,
  ensureInboundTaskExists,
} = require('./inbound-tasks.status')
const { EXPIRE_MESSAGE, CLIENT_OFFLINE_MESSAGE } = require('../print-jobs/print-jobs.status')
const { EFFECTIVE_ASSIGNED_QTY_SQL } = require('./inbound-tasks.short-receipt')
const { inboundPurchaseFilter, filterInboundPurchaseRefs } = require('./inbound-purchase-visibility')

// 收货任务关联贯穿条码历史，当前可操作的容器另按仓库和调拨归属筛选。
const AT_RECEIVING_WAREHOUSE = 'c.transfer_order_id IS NULL AND c.warehouse_id = t.warehouse_id'

function buildTaskWithClosure(task, items = [], summary = {}, timeline = [], recentPrintJobs = [], thresholds = DEFAULT_INBOUND_THRESHOLDS) {
  // 汇总数量以 summary（loadInboundTaskClosureSummary 的 SQL 聚合结果）为准，而非重新对
  // items 求和——findAll（列表页）为省流量不传 items，若在这里对空数组 reduce 会把
  // orderedQty/receivedQty/putawayQty 都算成 0，掩盖 summary 里已经算对的真实数据。
  const orderedQty = Number(summary.orderedQty || 0)
  const receivedQty = Number(summary.receivedQty || 0)
  const putawayQty = Number(summary.putawayQty || 0)
  const lineCount = items.length > 0 ? items.length : Number(summary.lineCount || 0)
  const printSummary = {
    total: Number(summary.totalContainers || 0),
    awaitingPrint: Number(summary.awaitingPrintJobs || 0),
    queued: Number(summary.queuedPrintJobs || 0),
    printing: Number(summary.printingPrintJobs || 0),
    success: Number(summary.successPrintJobs || 0),
    failed: Number(summary.failedPrintJobs || 0),
    timeout: Number(summary.timeoutPrintJobs || 0),
    unassigned: Number(summary.unassignedPrintJobs || 0),
  }
  const putawaySummary = {
    waitingContainers: Number(summary.waitingContainers || 0),
    storedContainers: Number(summary.storedContainers || 0),
    waitingQty: Number(summary.waitingQty || 0),
    storedQty: Number(summary.storedQty || 0),
    overdueContainers: Number(summary.overdueContainers || 0),
  }
  const printBatches = buildInboundPrintBatches(recentPrintJobs)
  const base = {
    ...task,
    items,
    orderedQty,
    receivedQty,
    putawayQty,
    lineCount,
    draftEditable: Number(task.status) === 1 && task.submittedAt == null && lineCount > 0
      && Number(summary.executionLineCount || 0) === 0 && Number(summary.editContainerCount || 0) === 0,
    printSummary,
    putawaySummary,
    timeline,
    recentPrintJobs,
    printBatches,
    printTimeoutMinutes: Number(thresholds.printTimeoutMinutes || DEFAULT_INBOUND_THRESHOLDS.printTimeoutMinutes),
    putawayTimeoutHours: Number(thresholds.putawayTimeoutHours || DEFAULT_INBOUND_THRESHOLDS.putawayTimeoutHours),
  }
  base.printStatus = buildPrintStatus(printSummary, Number(task.status) === 5)
  base.putawayStatus = buildPutawayStatus(putawaySummary, Number(task.status) === 5)
  base.auditFlowStatus = buildAuditStatus(base)
  base.exceptionFlags = buildExceptionFlags(base)
  base.receiptStatus = buildReceiptStatus(base)
  return base
}

async function loadInboundTaskClosureSummary(taskIds, thresholds = DEFAULT_INBOUND_THRESHOLDS, conn = pool, scopeWarehouseIds = null) {
  const ids = [...new Set((taskIds || []).map(Number).filter(id => Number.isFinite(id) && id > 0))]
  if (!ids.length) return new Map()
  const placeholders = ids.map(() => '?').join(',')
  const printTimeoutMinutes = Number(thresholds.printTimeoutMinutes || DEFAULT_INBOUND_THRESHOLDS.printTimeoutMinutes)
  const putawayTimeoutHours = Number(thresholds.putawayTimeoutHours || DEFAULT_INBOUND_THRESHOLDS.putawayTimeoutHours)
  const [itemRows] = await conn.query(
    `SELECT
        task_id,
        COUNT(*) AS line_count,
        COALESCE(SUM(ordered_qty), 0) AS ordered_qty,
        COALESCE(SUM(received_qty), 0) AS received_qty,
        COALESCE(SUM(putaway_qty), 0) AS putaway_qty,
        SUM(CASE WHEN received_qty IS NULL OR putaway_qty IS NULL OR received_qty <> 0 OR putaway_qty <> 0 THEN 1 ELSE 0 END) AS execution_line_count
     FROM inbound_task_items
     WHERE task_id IN (${placeholders})
     GROUP BY task_id`,
    ids,
  )

  // 编辑门必须包括所有未删除容器，历史容器也证明已有执行事实。
  const [editContainerRows] = await conn.query(
    `SELECT inbound_task_id AS task_id, COUNT(*) AS edit_container_count
     FROM inventory_containers WHERE inbound_task_id IN (${placeholders}) AND deleted_at IS NULL
     GROUP BY inbound_task_id`, ids,
  )

  const [containerRows] = await conn.query(
    `SELECT
        c.inbound_task_id AS task_id,
        COALESCE(SUM(CASE WHEN c.status = ? AND ${AT_RECEIVING_WAREHOUSE} THEN 1 ELSE 0 END), 0) AS waiting_containers,
        COALESCE(SUM(CASE WHEN c.status = ? AND ${AT_RECEIVING_WAREHOUSE} THEN 1 ELSE 0 END), 0) AS stored_containers,
        COALESCE(SUM(CASE WHEN c.status = ? AND ${AT_RECEIVING_WAREHOUSE} THEN c.remaining_qty ELSE 0 END), 0) AS waiting_qty,
        COALESCE(SUM(CASE WHEN c.status = ? AND ${AT_RECEIVING_WAREHOUSE} THEN c.remaining_qty ELSE 0 END), 0) AS stored_qty,
        COALESCE(SUM(
          CASE
            WHEN c.status = ? AND ${AT_RECEIVING_WAREHOUSE}
             AND (
               (c.putaway_deadline_at IS NOT NULL AND c.putaway_deadline_at < NOW())
               OR (c.putaway_deadline_at IS NULL AND TIMESTAMPDIFF(HOUR, c.created_at, NOW()) >= ?)
             )
            THEN 1 ELSE 0
          END
        ), 0) AS overdue_containers,
        COALESCE(COUNT(DISTINCT c.id), 0) AS total_containers
     FROM inventory_containers c
     JOIN inbound_tasks t ON t.id = c.inbound_task_id
     WHERE c.inbound_task_id IN (${placeholders})
       AND c.deleted_at IS NULL
       AND (c.is_legacy = 0 OR c.is_legacy IS NULL)
     GROUP BY c.inbound_task_id`,
    [
      CONTAINER_STATUS.PENDING_PUTAWAY,
      CONTAINER_STATUS.ACTIVE,
      CONTAINER_STATUS.PENDING_PUTAWAY,
      CONTAINER_STATUS.ACTIVE,
      CONTAINER_STATUS.PENDING_PUTAWAY,
      putawayTimeoutHours,
      ...ids,
    ],
  )

  // 先限定历史任务的仓库再取最近一条。调入仓补打不能替代原仓最近一次的打印结果。
  const jobs = scopeFilter(scopeWarehouseIds, 'warehouse_id')
  const [printRows] = await conn.query(
    `SELECT
        task_id,
        SUM(job_state = 'awaiting_print') AS awaiting_print_jobs,
        SUM(job_state = 'queued') AS queued_jobs,
        SUM(job_state = 'printing') AS printing_jobs,
        SUM(job_state = 'success') AS success_jobs,
        SUM(job_state = 'failed') AS failed_jobs,
        SUM(job_state = 'timeout') AS timeout_jobs,
        SUM(job_state = 'unassigned') AS unassigned_jobs
     FROM (
       SELECT c.inbound_task_id AS task_id,
         CASE
           WHEN latest.status = 4 THEN 'awaiting_print'
           WHEN latest.status = 3 AND latest.printer_id IS NULL AND latest.error_message = ? THEN 'unassigned'
           WHEN latest.status IN (0,1) AND TIMESTAMPDIFF(MINUTE, latest.updated_at, NOW()) >= ? THEN 'timeout'
           WHEN latest.status = 3 AND latest.error_message IN (?, ?) THEN 'timeout'
           WHEN latest.status = 3 THEN 'failed'
           WHEN latest.status = 2 THEN 'success'
           WHEN latest.status = 1 THEN 'printing'
           ELSE 'queued'
         END AS job_state
       FROM inventory_containers c
       INNER JOIN (
         SELECT ref_id, MAX(id) AS max_id
         FROM print_jobs
         WHERE ref_type = 'inventory_container'${jobs.sql}
         GROUP BY ref_id
       ) latest_ref ON latest_ref.ref_id = c.id
       INNER JOIN print_jobs latest ON latest.id = latest_ref.max_id
       WHERE c.inbound_task_id IN (${placeholders})
     ) AS jobs
     GROUP BY task_id`,
    [EXPIRE_MESSAGE, printTimeoutMinutes, EXPIRE_MESSAGE, CLIENT_OFFLINE_MESSAGE, ...jobs.params, ...ids],
  )

  const map = new Map(ids.map(id => [id, {
    lineCount: 0,
    executionLineCount: 0,
    editContainerCount: 0,
    orderedQty: 0,
    receivedQty: 0,
    putawayQty: 0,
    waitingContainers: 0,
    storedContainers: 0,
    waitingQty: 0,
    storedQty: 0,
    overdueContainers: 0,
    totalContainers: 0,
    awaitingPrintJobs: 0,
    queuedPrintJobs: 0,
    printingPrintJobs: 0,
    successPrintJobs: 0,
    failedPrintJobs: 0,
    timeoutPrintJobs: 0,
    unassignedPrintJobs: 0,
  }]))

  for (const row of itemRows) {
    map.set(Number(row.task_id), {
      ...(map.get(Number(row.task_id)) || {}),
      lineCount: Number(row.line_count || 0),
      executionLineCount: Number(row.execution_line_count || 0),
      orderedQty: Number(row.ordered_qty || 0),
      receivedQty: Number(row.received_qty || 0),
      putawayQty: Number(row.putaway_qty || 0),
    })
  }
  for (const row of editContainerRows) {
    map.set(Number(row.task_id), { ...(map.get(Number(row.task_id)) || {}), editContainerCount: Number(row.edit_container_count || 0) })
  }
  for (const row of containerRows) {
    map.set(Number(row.task_id), {
      ...(map.get(Number(row.task_id)) || {}),
      waitingContainers: Number(row.waiting_containers || 0),
      storedContainers: Number(row.stored_containers || 0),
      waitingQty: Number(row.waiting_qty || 0),
      storedQty: Number(row.stored_qty || 0),
      overdueContainers: Number(row.overdue_containers || 0),
      totalContainers: Number(row.total_containers || 0),
    })
  }
  for (const row of printRows) {
    map.set(Number(row.task_id), {
      ...(map.get(Number(row.task_id)) || {}),
      awaitingPrintJobs: Number(row.awaiting_print_jobs || 0),
      queuedPrintJobs: Number(row.queued_jobs || 0),
      printingPrintJobs: Number(row.printing_jobs || 0),
      successPrintJobs: Number(row.success_jobs || 0),
      failedPrintJobs: Number(row.failed_jobs || 0),
      timeoutPrintJobs: Number(row.timeout_jobs || 0),
      unassignedPrintJobs: Number(row.unassigned_jobs || 0),
    })
  }
  return map
}

const JOB_EVENTS = new Set(['print_queued', 'print_requeued', 'print_completed', 'print_failed'])

function eventPrintJobIds({ eventType, payload }) {
  if (!JOB_EVENTS.has(eventType)) return null
  if (!payload || typeof payload !== 'object') return []
  const values = Object.hasOwn(payload, 'printJobId') ? [payload.printJobId] : []
  for (const key of ['printJobIds', 'jobIds', 'failedJobIds']) {
    if (!Object.hasOwn(payload, key)) continue
    if (!Array.isArray(payload[key])) return []
    for (const value of payload[key]) values.push(value)
  }
  if (values.some(v => !['number', 'string'].includes(typeof v) || !/^[1-9]\d*$/.test(String(v)) || !Number.isSafeInteger(Number(v)))) return []
  return values.map(Number)
}

async function loadInboundTimeline(taskId, conn = pool, scopeWarehouseIds = null) {
  const [rows] = await conn.query(
    `SELECT * FROM inbound_task_events WHERE task_id = ? ORDER BY created_at DESC, id DESC`,
    [taskId],
  )
  const events = rows.map(row => ({
    id: Number(row.id),
    eventType: row.event_type,
    title: row.title,
    description: row.description || null,
    payload: parseJson(row.payload_json),
    createdBy: row.created_by != null ? Number(row.created_by) : null,
    createdByName: row.created_by_name || null,
    createdAt: row.created_at,
  }))
  if (!Array.isArray(scopeWarehouseIds)) return events
  // 调拨后他仓打印的回报也写入原收货时间线。事件含整批描述，不能只遮盖其中一个任务号。
  const links = events.map(eventPrintJobIds)
  const ids = [...new Set(links.flat().filter(Boolean))]
  if (!ids.length) return events.filter((_, index) => links[index] === null)
  const job = scopeFilter(scopeWarehouseIds, 'j.warehouse_id')
  const device = scopeFilter(scopeWarehouseIds, 'pr.warehouse_id')
  const [visible] = await conn.query(
    `SELECT j.id FROM print_jobs j
       JOIN inventory_containers c ON j.ref_type='inventory_container' AND c.id=j.ref_id
       LEFT JOIN printers pr ON pr.id=j.printer_id
      WHERE c.inbound_task_id=? AND j.id IN (?)${job.sql}
        AND (j.printer_id IS NULL OR (pr.id IS NOT NULL${device.sql}))`,
    [taskId, ids, ...job.params, ...device.params],
  )
  const allowed = new Set(visible.map(row => Number(row.id)))
  return events.filter((_, index) => {
    const refs = links[index]
    return refs === null || (refs.length > 0 && refs.every(id => allowed.has(id)))
  })
}

async function loadInboundRecentPrintJobs(taskId, thresholds = DEFAULT_INBOUND_THRESHOLDS, conn = pool, scopeWarehouseIds = null) {
  const current = scopeFilter(scopeWarehouseIds, 'c.warehouse_id')
  const jobs = scopeFilter(scopeWarehouseIds, 'j.warehouse_id')
  const printers = scopeFilter(scopeWarehouseIds, 'pr.warehouse_id')
  const [rows] = await conn.query(
    `SELECT
        j.id,
        j.status,
        j.printer_id,
        CASE WHEN j.printer_id IS NULL OR pr.id IS NOT NULL THEN j.error_message END AS error_message,
        j.ref_id,
        j.ref_code,
        j.created_at,
        j.updated_at,
        j.dispatch_reason,
        pr.code AS printer_code,
        pr.name AS printer_name,
        t.status AS task_status,
        c.product_id,
        p.code AS product_code,
        p.name AS product_name,
        CASE WHEN c.deleted_at IS NULL${current.sql} THEN c.remaining_qty END AS remaining_qty
     FROM print_jobs j
     INNER JOIN inventory_containers c
       ON j.ref_type = 'inventory_container'
      AND j.ref_id = c.id
     LEFT JOIN inbound_tasks t ON t.id = c.inbound_task_id
     LEFT JOIN product_items p ON p.id = c.product_id
     LEFT JOIN printers pr ON pr.id = j.printer_id${printers.sql}
     WHERE c.inbound_task_id = ?${jobs.sql}
     ORDER BY j.id DESC
     LIMIT 20`,
    [...current.params, ...printers.params, taskId, ...jobs.params],
  )
  return rows.map(row => ({
    ...deriveInboundPrintJobState(row, thresholds),
    id: Number(row.id),
    status: Number(row.status),
    printerCode: row.printer_code || null,
    printerName: row.printer_name || null,
    errorMessage: row.error_message || null,
    dispatchReason: row.dispatch_reason || null,
    containerId: row.ref_id != null ? Number(row.ref_id) : null,
    barcode: row.ref_code || null,
    productId: row.product_id != null ? Number(row.product_id) : null,
    productCode: row.product_code || null,
    productName: row.product_name || null,
    qty: row.remaining_qty == null ? null : Number(row.remaining_qty),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }))
}

async function findAll({ page = 1, pageSize = 20, keyword = '', status = null, productId = null, warehouseId = null, operatorId = null, startDate = null, endDate = null, remark = null, supplierId = null, submittedOnly = false, scopeWarehouseIds = null }) {
  const { page: currentPage, pageSize: ps, offset } = normalizePagination({ page, pageSize })
  const { conds, params } = inboundPurchaseFilter({ keyword, supplierId, scopeWarehouseIds })
  conds.push('t.deleted_at IS NULL')
  if (submittedOnly) {
    conds.push('t.submitted_at IS NOT NULL')
  }
  if (status) {
    const statusList = Array.isArray(status) ? status : [status]
    if (statusList.length) {
      conds.push(`t.status IN (${statusList.map(() => '?').join(',')})`)
      params.push(...statusList)
    }
  }
  if (productId) {
    conds.push('EXISTS (SELECT 1 FROM inbound_task_items iti WHERE iti.task_id = t.id AND iti.product_id = ?)')
    params.push(productId)
  }
  if (warehouseId) { conds.push('t.warehouse_id = ?'); params.push(warehouseId) }
  if (operatorId) { conds.push('t.operator_id = ?'); params.push(operatorId) }
  if (startDate) { conds.push('t.created_at >= ?'); params.push(`${startDate} 00:00:00`) }
  if (endDate) { conds.push('t.created_at < DATE_ADD(?, INTERVAL 1 DAY)'); params.push(endDate) }
  if (remark) { conds.push('t.remark LIKE ?'); params.push(`%${remark}%`) }
  // 仓库数据权限：列表与计数共用 conds/params
  const scope = scopeFilter(scopeWarehouseIds, 't.warehouse_id')
  if (scope.sql) {
    conds.push(scope.sql.replace(/^ AND /, ''))
    params.push(...scope.params)
  }
  const where = conds.join(' AND ')

  const [rows] = await pool.query(
    `SELECT t.* FROM inbound_tasks t WHERE ${where} ORDER BY t.created_at DESC, t.id DESC LIMIT ? OFFSET ?`,
    [...params, ps, offset],
  )
  const [[{ total }]] = await pool.query(
    `SELECT COUNT(*) AS total FROM inbound_tasks t WHERE ${where}`,
    params,
  )
  const { tasks: list } = await filterInboundPurchaseRefs(pool, scopeWarehouseIds, { tasks: rows.map(fmtTask) })
  const thresholds = await getInboundClosureThresholds()
  const summaryMap = await loadInboundTaskClosureSummary(list.map(item => item.id), thresholds, pool, scopeWarehouseIds)
  return {
    list: list.map(task => buildTaskWithClosure(task, [], summaryMap.get(task.id), [], [], thresholds)),
    pagination: { page: currentPage, pageSize: ps, total },
  }
}

// 详情和提交后的回读都要传原作业范围，包含已认证 PDA 的单仓约束。
// 内部不限仓调用仍可传 null。
async function findById(id, scopeWarehouseIds = null, conn = pool) {
  const [[row]] = await conn.query('SELECT * FROM inbound_tasks WHERE id = ? AND deleted_at IS NULL', [id])
  if (!row) throw new AppError('入库任务不存在', 404)
  assertInScope(scopeWarehouseIds, row.warehouse_id, '收货订单')
  const task = fmtTask(row)
  // 单价现查采购单明细，不落在 inbound_task_items 上——跟审核结算时 recomputePurchasePayable
  // 的取价方式保持一致，避免出现两份价格数据源
  // 多单位（文档03 Phase4b）：带出该商品的主辅助单位 + 换算率，供 PDA 收货「按箱快捷录入」
  // （率由系统给定、现场不可改；配了辅助单位才有值，否则 null 走原逐件录入）。取 sort_order 最靠前的辅助单位。
  const [items] = await conn.query(
    `SELECT iti.*, p.barcode AS product_barcode, poi.order_id AS linked_order_id, poi.unit_price, poi.remark AS purchase_item_remark,
            pu.unit_name AS box_unit, pu.conversion_rate AS box_rate
     FROM inbound_task_items iti
     LEFT JOIN product_items p ON p.id = iti.product_id
     LEFT JOIN purchase_order_items poi ON poi.id = iti.purchase_item_id AND poi.product_id = iti.product_id
     LEFT JOIN product_units pu ON pu.id = (
       SELECT pu2.id FROM product_units pu2
       WHERE pu2.product_id = iti.product_id AND pu2.is_base = 0 AND pu2.is_active = 1
       ORDER BY pu2.sort_order, pu2.id LIMIT 1)
     WHERE iti.task_id = ?`,
    [id],
  )
  const thresholds = await getInboundClosureThresholds()
  const summaryMap = await loadInboundTaskClosureSummary([id], thresholds, conn, scopeWarehouseIds)
  const timeline = await loadInboundTimeline(id, conn, scopeWarehouseIds)
  const recentPrintJobs = await loadInboundRecentPrintJobs(id, thresholds, conn, scopeWarehouseIds)
  // 手动打印是当前收货作业，不能把已调走的箱或他仓补打任务交给原仓继续打印。
  const [awaitingRows] = await conn.query(
    `SELECT j.id
       FROM print_jobs j
       INNER JOIN inventory_containers c
         ON j.ref_type = 'inventory_container'
        AND j.ref_id = c.id
       INNER JOIN inbound_tasks t ON t.id = c.inbound_task_id
      WHERE c.inbound_task_id = ?
        AND c.deleted_at IS NULL
        AND ${AT_RECEIVING_WAREHOUSE}
        AND j.warehouse_id = t.warehouse_id
        AND j.status = 4
      ORDER BY j.id ASC`,
    [id],
  )
  const visible = await filterInboundPurchaseRefs(conn, scopeWarehouseIds, { tasks: [task], items, events: timeline })
  const taskWithClosure = buildTaskWithClosure(visible.tasks[0], visible.items.map(fmtItem), summaryMap.get(id), visible.events, recentPrintJobs, thresholds)
  taskWithClosure.awaitingPrintJobIds = awaitingRows.map(r => Number(r.id))
  return taskWithClosure
}

/** 先锁真实采购头，再按稳定 ID 锁采购明细。聚合 SELECT 不提供来源互斥。
 * 调用方必须在 begin 前设置 NEXT TRANSACTION READ COMMITTED，锁后汇总才能读到
 * 等锁期间已提交的其它草稿占量，同时避免反锁其它收货任务头。
 */
async function lockPurchasableSources(conn, purchaseItemIds) {
  const ids = [...new Set(purchaseItemIds.map(Number))].sort((a, b) => a - b)
  if (!ids.length || ids.some(id => !Number.isSafeInteger(id) || id <= 0)) throw new AppError('采购来源无效', 409, 'INBOUND_PURCHASE_SOURCE_INVALID')
  const [peek] = await conn.query('SELECT id, order_id FROM purchase_order_items WHERE id IN (?) ORDER BY id', [ids])
  if (peek.length !== ids.length) throw new AppError('采购来源缺失，请保留原单并核对', 409, 'INBOUND_PURCHASE_SOURCE_INVALID')
  const orderIds = [...new Set(peek.map(item => Number(item.order_id)))].sort((a, b) => a - b)
  const [orders] = await conn.query('SELECT * FROM purchase_orders WHERE id IN (?) ORDER BY id FOR UPDATE', [orderIds])
  const [items] = await conn.query('SELECT * FROM purchase_order_items WHERE id IN (?) ORDER BY id FOR UPDATE', [ids])
  const oldOrders = new Map(peek.map(item => [Number(item.id), Number(item.order_id)]))
  if (orders.length !== orderIds.length || items.length !== ids.length || items.some(item => oldOrders.get(Number(item.id)) !== Number(item.order_id))) throw new AppError('采购来源归属已变化，请保留原单并核对', 409, 'INBOUND_PURCHASE_SOURCE_INVALID')
  return { orders, items }
}

async function loadPurchasableCandidates(conn, { supplierId, keyword = '', purchaseItemIds = null, forUpdate = false, scopeWarehouseIds = null, readPage = null, excludeTaskId = null, warehouseId = null } = {}) {
  const supplierIdN = Number(supplierId)
  if (!Number.isFinite(supplierIdN) || supplierIdN <= 0) throw new AppError('请选择供应商', 400)

  if (forUpdate) await lockPurchasableSources(conn, purchaseItemIds || [])
  const params = [supplierIdN]
  let whereExtra
  if (Array.isArray(purchaseItemIds) && purchaseItemIds.length) {
    whereExtra = ` AND poi.id IN (${purchaseItemIds.map(() => '?').join(',')})`
    params.push(...purchaseItemIds)
  } else {
    const like = `%${keyword}%`
    whereExtra = ' AND (poi.product_code LIKE ? OR poi.product_name LIKE ? OR po.order_no LIKE ?)'
    params.push(like, like, like)
  }
  // 候选读取和新建/编辑共同按服务器当前仓范围过滤，客户端不能指定范围。
  const scope = scopeFilter(scopeWarehouseIds, 'po.warehouse_id')
  whereExtra += scope.sql
  params.push(...scope.params)
  if (warehouseId != null) { whereExtra += ' AND po.warehouse_id = ?'; params.push(Number(warehouseId)) }
  const excluded = excludeTaskId == null ? '' : ' OR it.id = ?'
  const excludedParams = excludeTaskId == null ? [] : [Number(excludeTaskId), Number(excludeTaskId), Number(excludeTaskId)]
  // 先完整聚合占量，再按采购行排除有不可见收货的候选。直接筛掉 JOIN 的任务会虚增可收量。
  const receiptScope = scopeFilter(scopeWarehouseIds, 'it.warehouse_id')
  const having = []
  if (!purchaseItemIds?.length) having.push('remaining_qty > 0')
  if (receiptScope.sql) {
    having.push(`MAX(CASE WHEN it.id IS NULL OR it.deleted_at IS NOT NULL OR it.status = 5 THEN 0
                      WHEN 1=1${receiptScope.sql} THEN 0 ELSE 1 END) = 0`)
    params.push(...receiptScope.params)
  }
  const havingClause = having.length ? `HAVING ${having.join(' AND ')}` : ''

  const sql = `SELECT
        poi.id AS purchase_item_id,
        po.id AS purchase_order_id,
        po.order_no AS purchase_order_no,
        po.created_at AS purchase_created_at,
        po.supplier_id,
        po.supplier_name,
        po.warehouse_id,
        po.warehouse_name,
        poi.product_id,
        poi.product_code,
        poi.product_name,
        poi.article_number,
        poi.spec,
        poi.color,
        poi.unit,
        poi.unit_price,
        poi.quantity AS ordered_qty,
        COALESCE(SUM(
          CASE
            WHEN it.id IS NULL OR it.deleted_at IS NOT NULL OR it.status = 5${excluded} THEN 0
            ELSE ${EFFECTIVE_ASSIGNED_QTY_SQL}
          END
        ), 0) AS assigned_qty,
        poi.quantity - COALESCE(SUM(
          CASE
            WHEN it.id IS NULL OR it.deleted_at IS NOT NULL OR it.status = 5${excluded} THEN 0
            ELSE ${EFFECTIVE_ASSIGNED_QTY_SQL}
          END
        ), 0) AS remaining_qty,
        COALESCE(SUM(
          CASE
            WHEN it.id IS NULL OR it.deleted_at IS NOT NULL OR it.status = 5${excluded} THEN 0
            ELSE iti.received_qty
          END
        ), 0) AS received_qty
      FROM purchase_order_items poi
      INNER JOIN purchase_orders po
        ON po.id = poi.order_id
       AND po.deleted_at IS NULL
       AND po.status = 2
      LEFT JOIN inbound_task_items iti
        ON iti.purchase_item_id = poi.id
      LEFT JOIN inbound_tasks it
        ON it.id = iti.task_id
      WHERE po.supplier_id = ?${whereExtra}
      GROUP BY
        poi.id, po.id, po.order_no, po.created_at, po.supplier_id, po.supplier_name,
        po.warehouse_id, po.warehouse_name,
        poi.product_id, poi.product_code, poi.product_name, poi.article_number, poi.spec, poi.color, poi.unit,
        poi.unit_price, poi.quantity
      ${havingClause}
      ORDER BY po.created_at ASC, poi.id ASC`
  // LIMIT 仅用于显式只读浏览；建单按 ID 加锁取齐的 SQL 与返回形状保持原样。
  const paged = !forUpdate && readPage
  const [rows] = await conn.query(paged ? `SELECT candidate.*, COUNT(*) OVER() AS total_count FROM (${sql}) candidate ORDER BY candidate.purchase_created_at ASC, candidate.purchase_item_id ASC LIMIT ? OFFSET ?` : sql,
    paged ? [...excludedParams, ...params, readPage.pageSize, readPage.offset] : [...excludedParams, ...params])
  if (paged) return { list: rows.map(fmtPurchasableItem), pagination: { page: readPage.page, pageSize: readPage.pageSize, total: Number(rows[0]?.total_count || 0) } }

  return rows.map(fmtPurchasableItem)
}

async function findPurchasableItems({ supplierId, keyword = '', scopeWarehouseIds = null, bounded = false, page = 1, pageSize = 200, purchaseItemIds = null }) {
  let ids = null
  if (purchaseItemIds != null) {
    if (typeof purchaseItemIds !== 'string') throw new AppError('采购明细参数无效', 400)
    const parts = purchaseItemIds.split(',')
    if (!parts.length || parts.length > 200 || parts.some(id => !/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id)))) throw new AppError('采购明细参数无效', 400)
    ids = [...new Set(parts.map(Number))]
  }
  const normalized = normalizePagination({ page, pageSize: Math.min(200, Number(pageSize) || 200) })
  if (!Number.isSafeInteger(normalized.page) || !Number.isSafeInteger(normalized.pageSize) || !Number.isSafeInteger(normalized.offset)) throw new AppError('分页参数无效或超出安全范围', 400)
  return loadPurchasableCandidates(pool, { supplierId, keyword, scopeWarehouseIds, purchaseItemIds: ids, readPage: bounded && !ids ? normalized : null })
}

async function queryWaitingContainers(taskId, scopeWarehouseIds) {
  const [rows] = await pool.query(
    `SELECT c.*, p.code AS product_code, p.name AS product_name, loc.code AS location_code
     FROM inventory_containers c
     JOIN inbound_tasks t ON t.id = c.inbound_task_id
     LEFT JOIN product_items p ON p.id = c.product_id
     LEFT JOIN warehouse_locations loc ON loc.id = c.location_id
     WHERE c.inbound_task_id = ? AND c.deleted_at IS NULL AND c.status = ? AND ${AT_RECEIVING_WAREHOUSE}
       AND (c.is_legacy = 0 OR c.is_legacy IS NULL)
     ORDER BY c.id ASC`,
    [taskId, CONTAINER_STATUS.PENDING_PUTAWAY],
  )
  for (const row of rows) assertInScope(scopeWarehouseIds, row.warehouse_id, '收货容器')
  return rows.map(fmtContainer)
}

async function queryStoredContainers(taskId, scopeWarehouseIds) {
  const [rows] = await pool.query(
    `SELECT c.*, p.code AS product_code, p.name AS product_name, loc.code AS location_code
     FROM inventory_containers c
     JOIN inbound_tasks t ON t.id = c.inbound_task_id
     LEFT JOIN product_items p ON p.id = c.product_id
     LEFT JOIN warehouse_locations loc ON loc.id = c.location_id
     WHERE c.inbound_task_id = ? AND c.deleted_at IS NULL AND c.status = ? AND ${AT_RECEIVING_WAREHOUSE} AND c.location_id IS NOT NULL
       AND (c.is_legacy = 0 OR c.is_legacy IS NULL)
     ORDER BY c.id ASC`,
    [taskId, CONTAINER_STATUS.ACTIVE],
  )
  for (const row of rows) assertInScope(scopeWarehouseIds, row.warehouse_id, '收货容器')
  return rows.map(fmtContainer)
}

// listWaitingContainers/listStoredContainers 各自校验任务存在，供独立调用；
// listContainers 只校验一次，两条明细查询并行，避免重复的重量级 findById。
async function listWaitingContainers(taskId, scopeWarehouseIds = null) {
  await ensureInboundTaskExists(pool, taskId, scopeWarehouseIds)
  return queryWaitingContainers(taskId, scopeWarehouseIds)
}

async function listStoredContainers(taskId, scopeWarehouseIds = null) {
  await ensureInboundTaskExists(pool, taskId, scopeWarehouseIds)
  return queryStoredContainers(taskId, scopeWarehouseIds)
}

async function listContainers(taskId, scopeWarehouseIds = null) {
  await ensureInboundTaskExists(pool, taskId, scopeWarehouseIds)
  const [waiting, stored] = await Promise.all([
    queryWaitingContainers(taskId, scopeWarehouseIds),
    queryStoredContainers(taskId, scopeWarehouseIds),
  ])
  return { waiting, stored }
}

async function refreshPutawayOverdueMarks() {
  try {
    const thresholds = await getInboundClosureThresholds()
    const [u] = await pool.query(
      `UPDATE inventory_containers c
       JOIN inbound_tasks t ON t.id = c.inbound_task_id
       SET c.putaway_flagged_overdue = 1, c.is_overdue = 1
       WHERE c.status = ? AND c.deleted_at IS NULL AND (c.is_legacy = 0 OR c.is_legacy IS NULL)
         AND ${AT_RECEIVING_WAREHOUSE}
         AND (
           (putaway_deadline_at IS NOT NULL AND putaway_deadline_at < NOW())
           OR (putaway_deadline_at IS NULL AND TIMESTAMPDIFF(HOUR, c.created_at, NOW()) >= ?)
         )
         AND (is_overdue = 0 OR is_overdue IS NULL)`,
      [CONTAINER_STATUS.PENDING_PUTAWAY, Number(thresholds.putawayTimeoutHours || DEFAULT_INBOUND_THRESHOLDS.putawayTimeoutHours)],
    )
    if (u.affectedRows > 0) {
      logger.warn(`[PutawayOverdue] 新标记 ${u.affectedRows} 个待上架超时容器`)
    }
  } catch (e) {
    if (e.code === 'ER_BAD_FIELD_ERROR') {
      // 迁移未执行
    } else {
      throw e
    }
  }
}

async function listAllPendingPutawayContainers(scopeWarehouseIds = null) {
  await refreshPutawayOverdueMarks()

  const scope = scopeFilter(scopeWarehouseIds, 'c.warehouse_id')
  const [rows] = await pool.query(
    `SELECT c.id, c.barcode, c.product_id, c.warehouse_id, c.remaining_qty, c.created_at,
            c.putaway_deadline_at, c.putaway_flagged_overdue, c.is_overdue, c.inbound_task_id,
            t.task_no, t.purchase_order_id, t.purchase_order_no, t.warehouse_name
     FROM inventory_containers c
     INNER JOIN inbound_tasks t ON t.id = c.inbound_task_id
     WHERE c.status = ? AND c.deleted_at IS NULL AND (c.is_legacy = 0 OR c.is_legacy IS NULL)
       AND ${AT_RECEIVING_WAREHOUSE}${scope.sql}
     ORDER BY c.created_at ASC`,
    [CONTAINER_STATUS.PENDING_PUTAWAY, ...scope.params],
  )
  const { tasks } = await filterInboundPurchaseRefs(pool, scopeWarehouseIds, {
    tasks: rows.map(r => ({ purchaseOrderId: r.purchase_order_id, purchaseOrderNo: r.purchase_order_no })),
  })
  return rows.map((r, index) => ({
    id: r.id,
    barcode: r.barcode,
    productId: r.product_id,
    warehouseId: r.warehouse_id,
    qty: Number(r.remaining_qty),
    createdAt: r.created_at,
    putawayDeadlineAt: r.putaway_deadline_at || null,
    isOverdue: !!Number(r.is_overdue ?? r.putaway_flagged_overdue),
    inboundTaskId: r.inbound_task_id,
    taskNo: r.task_no,
    purchaseOrderNo: tasks[index].purchaseOrderNo,
    warehouseName: r.warehouse_name,
  }))
}

module.exports = {
  buildTaskWithClosure,
  loadInboundTaskClosureSummary,
  findAll,
  findById,
  findPurchasableItems,
  loadPurchasableCandidates,
  lockPurchasableSources,
  listWaitingContainers,
  listStoredContainers,
  listContainers,
  refreshPutawayOverdueMarks,
  listAllPendingPutawayContainers,
}
