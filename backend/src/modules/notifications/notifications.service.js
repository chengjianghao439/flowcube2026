const { pool } = require('../../config/db')
const { cachedRead } = require('../../utils/cachedRead')
const { getInboundClosureThresholds } = require('../../utils/inboundThresholds')
const { scopeFilter, transferScopeFilter } = require('../../utils/warehouseScope')
const { saleDocumentScopeFilter } = require('../../utils/saleDocumentScope')
const { CONTAINER_STATUS } = require('../../engine/containerEngine')
const { PERMISSIONS: P } = require('../../constants/permissions')
const { countLowStockWithInTransit } = require('../../utils/supplyDemandProjection')

function pushNotification(items, seen, item) {
  const dedupeKey = item.dedupeKey || `${item.category || 'general'}:${item.text}:${item.path}`
  if (seen.has(dedupeKey)) return
  seen.add(dedupeKey)
  items.push({ ...item, dedupeKey })
}

const NOTIF_CACHE_TTL_MS = 30_000
const STALE_COUNT_CACHE_TTL_MS = 5 * 60 * 1000
const notifCache = new Map()
const staleCountCache = new Map()

function cacheScopeKey(scopeWarehouseIds) {
  if (!Array.isArray(scopeWarehouseIds)) return 'all'
  return [...scopeWarehouseIds].map(Number).sort((a, b) => a - b).join(',')
}

function queryStaleCount(cSc, staleDays, useCache) {
  if (!useCache) return loadStaleCount(cSc, staleDays)
  const key = `${cacheScopeKey(cSc.params[0])}:${staleDays}:${cSc.sql}`
  return cachedRead(staleCountCache, key, STALE_COUNT_CACHE_TTL_MS, 100, () => loadStaleCount(cSc, staleDays))
}

async function loadStaleCount(cSc, staleDays) {
  const [[{ staleCount }]] = await pool.query(
    `SELECT COUNT(*) AS staleCount FROM (
       SELECT c.product_id, c.warehouse_id
       FROM inventory_containers c
       LEFT JOIN (SELECT product_id, warehouse_id, MAX(created_at) AS last_out
                  FROM inventory_logs WHERE type=2 GROUP BY product_id, warehouse_id) lo
              ON lo.product_id=c.product_id AND lo.warehouse_id=c.warehouse_id
       WHERE c.status=1 AND c.remaining_qty>0 AND c.deleted_at IS NULL${cSc.sql}
       GROUP BY c.product_id, c.warehouse_id
       HAVING MAX(lo.last_out) IS NULL OR DATEDIFF(NOW(), MAX(lo.last_out)) > ?
     ) t`,
    [...cSc.params, staleDays],
  )
  return staleCount
}

/**
 * 站内通知：按当前用户仓库 scope 过滤「仓库相关」的计数，同时按角色权限过滤模块通知，
 * 避免无财务/库存/采购权限的账号在通知栏看到越权经营统计。
 */
async function buildNotifications(scopeWarehouseIds = null, userId = null, authContext = null) {
  const enforcePermissions = Boolean(authContext && (authContext.roleId != null || Array.isArray(authContext.permissions)))
  const permSet = enforcePermissions && Number(authContext.roleId) !== 1
    ? new Set(Array.isArray(authContext.permissions) ? authContext.permissions : [])
    : null
  const can = perm => !permSet || permSet.has(perm)
  const access = {
    canPurchase: can(P.PURCHASE_ORDER_VIEW),
    canSale: can(P.SALE_ORDER_VIEW),
    canInventory: can(P.INVENTORY_VIEW),
    canPayment: can(P.PAYMENT_VIEW),
    canTransfer: can(P.TRANSFER_ORDER_VIEW),
    canInbound: can(P.INBOUND_TASK_VIEW),
    canPrint: can(P.PRINT_JOB_VIEW),
    canWave: can(P.PICKING_WAVE_VIEW),
    canShortageReview: can(P.STOCKCHECK_VIEW) || can(P.WAREHOUSE_TASK_VIEW),
  }
  const permMask = Object.values(access).map(v => (v ? '1' : '0')).join('')

  const useCache = process.env.NODE_ENV !== 'test' && !process.env.NODE_TEST_CONTEXT && !process.execArgv.includes('--test')
  // 查询可在下一次微任务执行，键和 SQL 必须沿用同一份已授权范围。
  const scope = Array.isArray(scopeWarehouseIds) ? [...scopeWarehouseIds] : scopeWarehouseIds
  const cacheKey = `${cacheScopeKey(scope)}:${userId ?? 'anon'}:${permMask}`
  const load = () => loadNotifications(scope, userId, access, useCache)
  return useCache ? cachedRead(notifCache, cacheKey, NOTIF_CACHE_TTL_MS, 200, load) : load()
}

async function loadNotifications(scopeWarehouseIds, userId, access, useCache) {
  const { canPurchase, canSale, canInventory, canPayment, canTransfer, canInbound, canPrint, canWave, canShortageReview } = access

  const inboundThresholds = await getInboundClosureThresholds()
  const printTimeoutMinutes = Number(inboundThresholds.printTimeoutMinutes)
  const putawayTimeoutHours = Number(inboundThresholds.putawayTimeoutHours)

  const poSc = scopeFilter(scopeWarehouseIds, 'warehouse_id')
  const soSc = scopeFilter(scopeWarehouseIds, 'warehouse_id')
  const soDocSc = saleDocumentScopeFilter(scopeWarehouseIds, 'so.id')
  const sDocSc = saleDocumentScopeFilter(scopeWarehouseIds, 's.id')
  const trSc = transferScopeFilter(scopeWarehouseIds, 'from_warehouse_id', 'to_warehouse_id')
  const inSc = scopeFilter(scopeWarehouseIds, 'warehouse_id')
  const cSc = scopeFilter(scopeWarehouseIds, 'c.warehouse_id')
  const printSc = scopeFilter(scopeWarehouseIds, 'j.warehouse_id')
  const warehouseSc = scopeFilter(scopeWarehouseIds, 'warehouse_id')

  const STALE_DAYS = Number(process.env.STALE_WARNING_DAYS || 90)
  const printFailureCond = '(j.status = 3 OR (j.status IN (0,1) AND j.updated_at <= DATE_SUB(NOW(), INTERVAL ? MINUTE)))'
  const noNewerSuccessPrintCond = `(j.ref_type IS NULL OR j.ref_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM print_jobs newer WHERE newer.ref_type = j.ref_type AND newer.ref_id = j.ref_id
      AND newer.id > j.id AND newer.status = 2 AND newer.package_label_invalidated_at IS NULL
      AND (j.ref_type <> 'package' OR COALESCE(newer.job_type, 'package_label') = COALESCE(j.job_type, 'package_label'))))`
  const putawayTimeoutCond = '(putaway_deadline_at IS NOT NULL AND putaway_deadline_at < NOW()) OR (putaway_deadline_at IS NULL AND created_at <= DATE_SUB(NOW(), INTERVAL ? HOUR))'
  const zeroRow = alias => Promise.resolve([[{ [alias]: 0 }]])
  const emptyRow = () => Promise.resolve([[null]])

  const [
    [[{ pendingPurchase }]],
    [[{ pendingSale }]],
    lowStockCount,
    staleCount,
    [[{ unpaidPayable }]],
    [[{ unpaidReceivable }]],
    [[{ pendingTransfer }]],
    [[{ overduePayable }]],
    [[{ overdueReceivable }]],
    [[{ pendingInbound }]],
    [[{ failedPrintJobs }]],
    [[{ inboundPrintFailures }]],
    [[failedInboundTarget]],
    [[{ overdueInboundPutaway }]],
    [[putawayTimeoutTarget]],
    [[{ outboundPrintFailures }]],
    [[failedOutboundTarget]],
    [[{ staleWavePicking }]],
    [[staleWavePickingTarget]],
    [[{ staleWaveSorting }]],
    [[staleWaveSortingTarget]],
    [[{ logisticsPrintFailures }]],
    pendingApprovals,
    [[{ arrivalReadySales }]],
    [[{ openFulfillmentIssues }]],
    [[{ pendingShortages }]],
  ] = await Promise.all([
    canPurchase
      ? pool.query(`SELECT COUNT(*) AS pendingPurchase FROM purchase_orders WHERE status IN (1,2,5) AND deleted_at IS NULL${poSc.sql}`, poSc.params)
      : zeroRow('pendingPurchase'),
    canSale
      ? pool.query(`SELECT COUNT(*) AS pendingSale FROM sale_orders WHERE status IN (1,2,3,6) AND deleted_at IS NULL${soSc.sql}`, soSc.params)
      : zeroRow('pendingSale'),
    canInventory
      ? countLowStockWithInTransit(pool, scopeWarehouseIds)
      : Promise.resolve(0),
    canInventory ? queryStaleCount(cSc, STALE_DAYS, useCache) : Promise.resolve(0),
    canPayment ? pool.query(`SELECT COUNT(*) AS unpaidPayable FROM payment_records WHERE type=1 AND status IN (1,2)`) : zeroRow('unpaidPayable'),
    canPayment ? pool.query(`SELECT COUNT(*) AS unpaidReceivable FROM payment_records WHERE type=2 AND status IN (1,2)`) : zeroRow('unpaidReceivable'),
    canTransfer
      ? pool.query(`SELECT COUNT(*) AS pendingTransfer FROM transfer_orders WHERE status IN (1,2) AND deleted_at IS NULL${trSc.sql}`, trSc.params)
      : zeroRow('pendingTransfer'),
    canPayment ? pool.query(`SELECT COUNT(*) AS overduePayable FROM payment_records WHERE type=1 AND status IN (1,2) AND due_date IS NOT NULL AND due_date < CURDATE()`) : zeroRow('overduePayable'),
    canPayment ? pool.query(`SELECT COUNT(*) AS overdueReceivable FROM payment_records WHERE type=2 AND status IN (1,2) AND due_date IS NOT NULL AND due_date < CURDATE()`) : zeroRow('overdueReceivable'),
    canInbound
      ? pool.query(`SELECT COUNT(*) AS pendingInbound FROM inbound_tasks WHERE status IN (1,2,3) AND deleted_at IS NULL${inSc.sql}`, inSc.params)
      : zeroRow('pendingInbound'),
    canPrint
      ? pool.query(`SELECT COUNT(*) AS failedPrintJobs FROM print_jobs j WHERE j.status = 3 AND j.package_label_invalidated_at IS NULL AND ${noNewerSuccessPrintCond}${printSc.sql}`, printSc.params)
      : zeroRow('failedPrintJobs'),
    canPrint
      ? pool.query(
        `SELECT COUNT(*) AS inboundPrintFailures
         FROM print_jobs j
         INNER JOIN inventory_containers c ON c.id = j.ref_id AND j.ref_type = 'inventory_container'
         WHERE c.deleted_at IS NULL AND c.status NOT IN (3, 6)
           AND c.inbound_task_id IS NOT NULL
           AND ${printFailureCond} AND ${noNewerSuccessPrintCond}${printSc.sql}`,
        [printTimeoutMinutes, ...printSc.params],
      )
      : zeroRow('inboundPrintFailures'),
    canPrint
      ? pool.query(
        `SELECT c.inbound_task_id AS taskId
         FROM print_jobs j
         INNER JOIN inventory_containers c ON c.id = j.ref_id AND j.ref_type = 'inventory_container'
         WHERE c.deleted_at IS NULL AND c.status NOT IN (3, 6)
           AND c.inbound_task_id IS NOT NULL
           AND ${printFailureCond} AND ${noNewerSuccessPrintCond}${printSc.sql}
         ORDER BY j.updated_at DESC
         LIMIT 1`,
        [printTimeoutMinutes, ...printSc.params],
      )
      : emptyRow(),
    canInbound
      ? pool.query(
        `SELECT COUNT(*) AS overdueInboundPutaway
         FROM inventory_containers
         WHERE deleted_at IS NULL
           AND status = ?
           AND inbound_task_id IS NOT NULL
           AND (${putawayTimeoutCond})${warehouseSc.sql}`,
        [CONTAINER_STATUS.PENDING_PUTAWAY, putawayTimeoutHours, ...warehouseSc.params],
      )
      : zeroRow('overdueInboundPutaway'),
    canInbound
      ? pool.query(
        `SELECT inbound_task_id AS taskId
         FROM inventory_containers
         WHERE deleted_at IS NULL
           AND status = ?
           AND inbound_task_id IS NOT NULL
           AND (${putawayTimeoutCond})${warehouseSc.sql}
         ORDER BY created_at ASC
         LIMIT 1`,
        [CONTAINER_STATUS.PENDING_PUTAWAY, putawayTimeoutHours, ...warehouseSc.params],
      )
      : emptyRow(),
    canPrint
      ? pool.query(
        `SELECT COUNT(*) AS outboundPrintFailures
         FROM print_jobs j
         INNER JOIN packages p ON p.id = j.ref_id AND j.ref_type = 'package'
         INNER JOIN warehouse_tasks wt ON wt.id = p.warehouse_task_id
         WHERE p.status = 2 AND j.package_label_invalidated_at IS NULL
           AND (j.job_type = 'package_label' OR j.job_type IS NULL) AND wt.deleted_at IS NULL AND wt.status IN (5, 6)
           AND ${printFailureCond} AND ${noNewerSuccessPrintCond}${printSc.sql}`,
        [printTimeoutMinutes, ...printSc.params],
      )
      : zeroRow('outboundPrintFailures'),
    canPrint
      ? pool.query(
        `SELECT pw.id AS waveId, pw.wave_no AS waveNo, wt.task_no AS taskNo
         FROM print_jobs j
         INNER JOIN packages p ON p.id = j.ref_id AND j.ref_type = 'package'
         INNER JOIN warehouse_tasks wt ON wt.id = p.warehouse_task_id
         LEFT JOIN (
           SELECT pwt_in.task_id, MAX(pwt_in.wave_id) AS wave_id
           FROM picking_wave_tasks pwt_in
           INNER JOIN picking_waves pw_in ON pw_in.id = pwt_in.wave_id AND pw_in.status <> 5
           GROUP BY pwt_in.task_id
         ) pwt ON pwt.task_id = wt.id
         LEFT JOIN picking_waves pw ON pw.id = pwt.wave_id
         WHERE p.status = 2 AND j.package_label_invalidated_at IS NULL
           AND (j.job_type = 'package_label' OR j.job_type IS NULL) AND wt.deleted_at IS NULL AND wt.status IN (5, 6)
           AND ${printFailureCond} AND ${noNewerSuccessPrintCond}${printSc.sql}
         ORDER BY j.updated_at DESC
         LIMIT 1`,
        [printTimeoutMinutes, ...printSc.params],
      )
      : emptyRow(),
    canWave
      ? pool.query(
        `SELECT COUNT(*) AS staleWavePicking
         FROM picking_waves
         WHERE status = 2
           AND created_at < DATE_SUB(NOW(), INTERVAL 8 HOUR)${warehouseSc.sql}`,
        warehouseSc.params,
      )
      : zeroRow('staleWavePicking'),
    canWave
      ? pool.query(
        `SELECT id AS waveId, wave_no AS waveNo
         FROM picking_waves
         WHERE status = 2
           AND created_at < DATE_SUB(NOW(), INTERVAL 8 HOUR)${warehouseSc.sql}
         ORDER BY created_at ASC
         LIMIT 1`,
        warehouseSc.params,
      )
      : emptyRow(),
    canWave
      ? pool.query(
        `SELECT COUNT(*) AS staleWaveSorting
         FROM picking_waves
         WHERE status = 3
           AND updated_at < DATE_SUB(NOW(), INTERVAL 4 HOUR)${warehouseSc.sql}`,
        warehouseSc.params,
      )
      : zeroRow('staleWaveSorting'),
    canWave
      ? pool.query(
        `SELECT id AS waveId, wave_no AS waveNo
         FROM picking_waves
         WHERE status = 3
           AND updated_at < DATE_SUB(NOW(), INTERVAL 4 HOUR)${warehouseSc.sql}
         ORDER BY updated_at ASC
         LIMIT 1`,
        warehouseSc.params,
      )
      : emptyRow(),
    canPrint
      ? pool.query(
        `SELECT COUNT(*) AS logisticsPrintFailures
         FROM print_jobs j
         WHERE (j.ref_type = 'waybill' OR j.job_type = 'waybill')
           AND ${printFailureCond} AND ${noNewerSuccessPrintCond}${printSc.sql}`,
        [printTimeoutMinutes, ...printSc.params],
      )
      : zeroRow('logisticsPrintFailures'),
    userId != null
      ? require('../../engine/approvalEngine').countPendingTasks(pool, { userId: Number(userId) })
      : Promise.resolve(0),
    canSale
      ? pool.query(
        `SELECT COUNT(DISTINCT so.id) AS arrivalReadySales
           FROM sale_orders so
           JOIN sale_order_events e ON e.sale_order_id = so.id AND e.event_type = 'expected_fulfilled'
          WHERE so.deleted_at IS NULL AND so.status IN (2, 3, 6)
            AND e.created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)
            AND EXISTS (
              SELECT 1 FROM sale_order_items soi
               WHERE soi.order_id = so.id AND soi.dispatched_qty < LEAST(soi.reserved_qty, soi.quantity)
            )${soDocSc.sql}`,
        soDocSc.params,
      )
      : zeroRow('arrivalReadySales'),
    (canSale || canPurchase || canInbound || canTransfer)
      ? pool.query(
        `SELECT COUNT(*) AS openFulfillmentIssues
           FROM order_fulfillment_issues i
          WHERE i.status <> 'resolved'
            AND (
              (i.document_type = 'sale' AND ? = 1 AND EXISTS (SELECT 1 FROM sale_orders s WHERE s.id = i.document_id AND s.deleted_at IS NULL${sDocSc.sql}))
              OR (i.document_type = 'purchase' AND ? = 1 AND EXISTS (SELECT 1 FROM purchase_orders po WHERE po.id = i.document_id AND po.deleted_at IS NULL${poSc.sql}))
              OR (i.document_type = 'inbound' AND ? = 1 AND EXISTS (SELECT 1 FROM inbound_tasks it WHERE it.id = i.document_id AND it.deleted_at IS NULL${inSc.sql}))
              OR (i.document_type = 'transfer' AND ? = 1 AND EXISTS (SELECT 1 FROM transfer_orders t WHERE t.id = i.document_id AND t.deleted_at IS NULL${trSc.sql}))
            )`,
        [canSale ? 1 : 0, ...sDocSc.params, canPurchase ? 1 : 0, ...poSc.params, canInbound ? 1 : 0, ...inSc.params, canTransfer ? 1 : 0, ...trSc.params],
      )
      : zeroRow('openFulfillmentIssues'),
    canShortageReview
      ? pool.query(
        `SELECT COUNT(*) AS pendingShortages FROM warehouse_task_shortages WHERE status = 1${warehouseSc.sql}`,
        warehouseSc.params,
      )
      : zeroRow('pendingShortages'),
  ])
  const items = []
  const seen = new Set()
  if (pendingApprovals > 0) pushNotification(items, seen, { code: 'PENDING_APPROVAL', category: 'approval', priority: 5, type: 'warning', icon: '✅', text: `${pendingApprovals} 条审批待处理`, path: '/approvals' })
  if (overduePayable > 0) pushNotification(items, seen, { code: 'OVERDUE_PAYABLE', category: 'finance', priority: 10, type: 'danger', icon: '🚨', text: `${overduePayable} 笔应付账款已逾期`, path: '/payments/payable' })
  if (overdueReceivable > 0) pushNotification(items, seen, { code: 'OVERDUE_RECEIVABLE', category: 'finance', priority: 10, type: 'danger', icon: '🚨', text: `${overdueReceivable} 笔应收账款已逾期`, path: '/payments/receivable' })
  if (lowStockCount > 0) pushNotification(items, seen, { code: 'LOW_STOCK', category: 'inventory', priority: 20, type: 'warning', icon: '⚠️', text: `${lowStockCount} 项库存低于补货点`, path: '/reports/replenishment' })
  if (staleCount > 0) pushNotification(items, seen, { code: 'STALE_STOCK', category: 'inventory', priority: 17, type: 'warning', icon: '🏚️', text: `${staleCount} 项在库商品从未出库，或距最近一次出库超过 ${STALE_DAYS} 天（按仓计数）`, path: '/reports/inventory-aging' })
  if (pendingPurchase > 0) pushNotification(items, seen, { code: 'PENDING_PURCHASE', category: 'operations', priority: 30, type: 'info', icon: '📦', text: `${pendingPurchase} 笔采购单待处理`, path: '/purchase' })
  if (pendingSale > 0) pushNotification(items, seen, { code: 'PENDING_SALE', category: 'operations', priority: 30, type: 'info', icon: '🚚', text: `${pendingSale} 笔销售单待处理`, path: '/sale' })
  if (unpaidPayable > 0) pushNotification(items, seen, { code: 'UNPAID_PAYABLE', category: 'finance', priority: 12, type: 'danger', icon: '💳', text: `${unpaidPayable} 笔应付账款未结清`, path: '/payments/payable' })
  if (unpaidReceivable > 0) pushNotification(items, seen, { code: 'UNPAID_RECEIVABLE', category: 'finance', priority: 12, type: 'danger', icon: '💰', text: `${unpaidReceivable} 笔应收账款未结清`, path: '/payments/receivable' })
  if (pendingTransfer > 0) pushNotification(items, seen, { code: 'PENDING_TRANSFER', category: 'operations', priority: 30, type: 'info', icon: '🔄', text: `${pendingTransfer} 笔调拨单待处理`, path: '/transfer' })
  if (pendingInbound > 0) pushNotification(items, seen, { code: 'PENDING_INBOUND', category: 'operations', priority: 25, type: 'info', icon: '📥', text: `${pendingInbound} 笔收货订单待处理`, path: '/inbound-tasks' })
  if (failedPrintJobs > 0) pushNotification(items, seen, { code: 'PRINT_FAILED', category: 'operations', priority: 25, type: 'warning', icon: '🖨️', text: `${failedPrintJobs} 条打印任务失败，建议补打`, path: '/settings/barcode-print-query' })
  // 2026-09-14：补打只在「打印记录」页，收货详情不再展示打印记录，通知改为直接落到
  // 打印记录页并按该收货单过滤（仍带 taskId 便于客服对单）。
  if (inboundPrintFailures > 0) pushNotification(items, seen, { code: 'INBOUND_PRINT_FAILED', category: 'operations', priority: 20, type: 'warning', icon: '🏷️', text: `${inboundPrintFailures} 条收货条码打印失败待补打`, path: failedInboundTarget?.taskId ? `/settings/barcode-print-query?category=inbound&status=failed&inboundTaskId=${failedInboundTarget.taskId}` : '/settings/barcode-print-query?category=inbound&status=failed' })
  if (overdueInboundPutaway > 0) pushNotification(items, seen, { code: 'INBOUND_PUTAWAY_TIMEOUT', category: 'operations', priority: 15, type: 'warning', icon: '📦', text: `${overdueInboundPutaway} 箱打印后未上架超时`, path: putawayTimeoutTarget?.taskId ? `/inbound-tasks/${putawayTimeoutTarget.taskId}?focus=waiting-putaway` : '/inbound-tasks' })
  if (outboundPrintFailures > 0) pushNotification(items, seen, { code: 'OUTBOUND_PRINT_FAILED', category: 'operations', priority: 21, type: 'warning', icon: '📮', text: `${outboundPrintFailures} 条出库条码打印失败待补打`, path: failedOutboundTarget?.waveId ? `/picking-waves?waveId=${failedOutboundTarget.waveId}&focus=print-closure` : '/settings/barcode-print-query?category=outbound&status=failed' })
  if (logisticsPrintFailures > 0) pushNotification(items, seen, { code: 'LOGISTICS_PRINT_FAILED', category: 'operations', priority: 22, type: 'warning', icon: '🚛', text: `${logisticsPrintFailures} 条物流标签打印失败待补打`, path: '/settings/barcode-print-query?category=logistics&status=failed' })
  if (staleWavePicking > 0) pushNotification(items, seen, { code: 'WAVE_STALE_PICKING', category: 'operations', priority: 18, type: 'warning', icon: '🛒', text: `${staleWavePicking} 个波次拣货推进缓慢`, path: staleWavePickingTarget?.waveId ? `/picking-waves?waveId=${staleWavePickingTarget.waveId}&focus=wave-progress` : '/picking-waves' })
  if (arrivalReadySales > 0) pushNotification(items, seen, { code: 'ARRIVAL_READY_SALES', category: 'operations', priority: 14, type: 'warning', icon: '📦', text: `${arrivalReadySales} 笔销售单所等采购已上架，可发起出库`, path: '/sale?focus=pending' })
  if (openFulfillmentIssues > 0) pushNotification(items, seen, { code: 'OPEN_FULFILLMENT_ISSUES', category: 'operations', priority: 16, type: 'warning', icon: '⚡', text: `${openFulfillmentIssues} 条采销履约卡点待处理`, path: '/reports/role-workbench?tab=fulfillment' })
  if (staleWaveSorting > 0) pushNotification(items, seen, { code: 'WAVE_STALE_SORTING', category: 'operations', priority: 19, type: 'warning', icon: '📚', text: `${staleWaveSorting} 个波次分拣超时`, path: staleWaveSortingTarget?.waveId ? `/picking-waves?waveId=${staleWaveSortingTarget.waveId}&focus=wave-progress` : '/picking-waves' })
  if (pendingShortages > 0) pushNotification(items, seen, { code: 'PENDING_PICK_SHORTAGES', category: 'inventory', priority: 16, type: 'warning', icon: '📋', text: `${pendingShortages} 条拣货异常待审查（可转盘点草稿）`, path: '/stockcheck/shortages' })

  items.sort((a, b) => (a.priority ?? 100) - (b.priority ?? 100))

  return {
    total: items.length,
    items,
    counts: {
      lowStockCount,
      pendingPurchase,
      pendingSale,
      unpaidPayable,
      unpaidReceivable,
      pendingTransfer,
      overduePayable,
      overdueReceivable,
      pendingInbound,
      staleCount,
      failedPrintJobs,
      inboundPrintFailures,
      overdueInboundPutaway,
      outboundPrintFailures,
      staleWavePicking,
      staleWaveSorting,
      logisticsPrintFailures,
      arrivalReadySales: Number(arrivalReadySales || 0),
      openFulfillmentIssues: Number(openFulfillmentIssues || 0),
      pendingShortages: Number(pendingShortages || 0),
      healthAnomalies: 0, // 保留旧响应字段；巡检功能已取消，不再查询或发提醒。
    },
  }
}

module.exports = {
  buildNotifications,
}
