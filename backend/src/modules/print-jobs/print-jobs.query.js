const { pool } = require('../../config/db')
const AppError = require('../../utils/AppError')
const { getInboundClosureThresholds } = require('../../utils/inboundThresholds')
const { assertBoundWarehouseInScope, scopeFilter } = require('../../utils/warehouseScope')
const { normalizePagination } = require('../../utils/pagination')
const { CONTAINER_STATUS } = require('../../engine/containerEngine')
const { MOVE_TYPE } = require('../../engine/inventoryEngine')
const { fmt } = require('./print-jobs.helpers')
const { PACKAGE_LABEL_SQL, packageLabelBlockReason } = require('../packages/package-label')
const {
  STATUS,
  EXPIRE_MESSAGE,
  CLIENT_OFFLINE_MESSAGE,
  normalizeBarcodeQueryKeyword,
  normalizeBarcodeRecordStatus,
  deriveInboundBarcodeStatus,
  deriveInboundPrintJobResult,
  deriveGenericBarcodeStatus,
  statusKey,
  printStateLabel,
} = require('./print-jobs.status')

function requestMetadata(row) {
  return {
    reprintReason: row.reprint_reason ?? null,
    requestPurpose: ['initial', 'reprint'].includes(row.request_purpose) ? row.request_purpose : null,
    createdById: row.created_by == null ? null : Number(row.created_by),
    createdByName: row.created_by_name ?? null,
    requestedCopies: row.copies == null ? null : Number(row.copies),
    acknowledgedAt: row.acknowledged_at ?? null,
    sourcePrintJobId: row.source_print_job_id == null ? null : Number(row.source_print_job_id),
    refType: row.ref_type ?? null,
    refId: row.ref_id == null ? null : Number(row.ref_id),
    refCode: row.ref_code ?? null,
  }
}

function normalizePrintPagination({ page, pageSize }) {
  if (![page, pageSize].every(v => (typeof v === 'number' || typeof v === 'string') && Number.isSafeInteger(Number(v)) && Number(v) > 0)) {
    throw new AppError('分页参数须为有限的正整数', 400, 'PRINT_PAGINATION_INVALID')
  }
  try {
    return normalizePagination({ page, pageSize })
  } catch (err) {
    // 页码与页长已校验，通用分页仍可能因计算偏移量溢出而拒绝。保留打印接口的错误码。
    if (err instanceof AppError && err.statusCode === 400) {
      throw new AppError('分页范围超过安全限制', 400, 'PRINT_PAGINATION_INVALID')
    }
    throw err
  }
}

async function listJobsByIds(ids, { includeAckToken = false, exec = pool } = {}) {
  const uniq = [...new Set(ids.map(Number).filter((n) => Number.isFinite(n) && n > 0))]
  if (!uniq.length) return []
  const [rows] = await exec.query(
    `SELECT j.*, p.code AS printer_code, p.name AS printer_name, p.print_mode AS printer_print_mode
     FROM print_jobs j
     LEFT JOIN printers p ON p.id = j.printer_id
     WHERE j.id IN (${uniq.map(() => '?').join(',')})
     ORDER BY j.priority DESC, j.id ASC`,
    uniq,
  )
  return rows.map((row) => fmt(row, {
    includeAckToken,
    statusKey: statusKey(row.status),
    printStateLabel: printStateLabel(row.status),
  }))
}

// 任务仓是历史事实。当前设备和补打来源还需各自验仓，原始状态仍按实际派发事实计算。
function visibleJobRow(row, scopeWarehouseIds) {
  if (!Array.isArray(scopeWarehouseIds)) return row
  const visible = id => id != null && scopeWarehouseIds.includes(Number(id))
  const hidePrinter = row.printer_id != null && !visible(row.printer_warehouse_id)
  const hideSource = row.source_print_job_id != null && !visible(row.source_warehouse_id)
  if (!hidePrinter && !hideSource) return row
  return {
    ...row,
    ...(hidePrinter ? { printer_id: null, printer_code: null, printer_name: null, error_message: null, dispatch_reason: null } : {}),
    ...(hideSource ? { source_print_job_id: null } : {}),
  }
}

async function findAll({ printerId, status, page = 1, pageSize = 50, scopeWarehouseIds = null } = {}) {
  const paging = normalizePrintPagination({ page, pageSize })
  page = paging.page; pageSize = paging.pageSize
  const conds = ['1=1']
  const params = []
  if (printerId) {
    conds.push('j.printer_id=?')
    params.push(printerId)
    const device = scopeFilter(scopeWarehouseIds, 'target.warehouse_id')
    if (device.sql) {
      conds.push(`EXISTS (SELECT 1 FROM printers target WHERE target.id=j.printer_id${device.sql})`)
      params.push(...device.params)
    }
  }
  if (status !== undefined && status !== null) { conds.push('j.status=?'); params.push(status) }
  // Metadata and detail both carry warehouse permissions. Content is fetched only
  // for one detail or the small authenticated claim batch, never 500 list rows.
  if (Array.isArray(scopeWarehouseIds)) {
    if (scopeWarehouseIds.length) { conds.push('j.warehouse_id IN (?)'); params.push(scopeWarehouseIds) }
    else conds.push('1=0')
  }
  const where = 'WHERE ' + conds.join(' AND ')
  const { offset } = paging
  const [rows] = await pool.query(
    `SELECT j.id, j.printer_id, j.template_id, j.title, j.content_type, j.copies,
            j.priority, j.job_type, j.warehouse_id, j.status, j.retry_count, j.error_message,
            j.expires_at, j.acknowledged_at, j.job_unique_key, j.dispatch_reason, j.package_label_invalidated_at,
            j.ref_type, j.ref_id, j.ref_code, j.dispatched_at, j.created_by, j.created_at,
            j.request_purpose, j.reprint_reason, j.created_by_name, j.source_print_job_id,
            p.code AS printer_code, p.name AS printer_name,
            p.warehouse_id AS printer_warehouse_id, src.warehouse_id AS source_warehouse_id
     FROM print_jobs j
     LEFT JOIN printers p ON p.id = j.printer_id
     LEFT JOIN print_jobs src ON src.id=j.source_print_job_id
     ${where} ORDER BY j.priority DESC, j.id DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, offset],
  )
  const [[{ total }]] = await pool.query(`SELECT COUNT(*) AS total FROM print_jobs j ${where}`, params)
  return {
    list: rows.map((row) => fmt(visibleJobRow(row, scopeWarehouseIds), {
      includeContent: false,
      statusKey: statusKey(row.status),
      printStateLabel: printStateLabel(row.status),
    })),
    pagination: { page, pageSize, total },
  }
}

// `exec` 可选：默认 pool（旧调用不变）。**调用方在同一事务内读刚写入的打印任务时必须传 conn** ——
// 否则 pool 的另一条连接看不到未提交行，`findByIdWithExecutor` 会直接抛 `PRINT_JOB_NOT_FOUND` 404。
async function findById(id, scopeWarehouseIds = null, exec = pool) {
  const job = await findByIdWithExecutor(exec, id, scopeWarehouseIds)
  assertBoundWarehouseInScope(scopeWarehouseIds, job.warehouseId, '打印任务')
  return job
}

async function findByIdWithExecutor(exec, id, scopeWarehouseIds = null) {
  const [[row]] = await exec.query(
    `SELECT j.*, p.code AS printer_code, p.name AS printer_name,
            p.warehouse_id AS printer_warehouse_id, src.warehouse_id AS source_warehouse_id
     FROM print_jobs j LEFT JOIN printers p ON p.id = j.printer_id
     LEFT JOIN print_jobs src ON src.id=j.source_print_job_id
     WHERE j.id=?`,
    [id],
  )
  if (!row) throw new AppError('打印任务不存在', 404, 'PRINT_JOB_NOT_FOUND')
  return fmt(visibleJobRow(row, scopeWarehouseIds), {
    statusKey: statusKey(row.status),
    printStateLabel: printStateLabel(row.status),
  })
}

async function getStatsCounts(scopeWarehouseIds = null) {
  const scope = scopeFilter(scopeWarehouseIds, 'warehouse_id')
  const [[p]] = await pool.query(`SELECT COUNT(*) AS c FROM print_jobs WHERE status=? ${scope.sql}`, [STATUS.PENDING, ...scope.params])
  const [[f]] = await pool.query(`SELECT COUNT(*) AS c FROM print_jobs WHERE status=? ${scope.sql}`, [STATUS.FAILED, ...scope.params])
  return { pending: Number(p.c), failed: Number(f.c) }
}

async function listPrinterHealth(scopeWarehouseIds = null) {
  const scope = scopeFilter(scopeWarehouseIds, 'p.warehouse_id')
  const [rows] = await pool.query(
    `SELECT h.printer_id, h.error_rate, h.avg_latency_ms, h.sample_count, h.updated_at,
            p.code AS printer_code, p.name AS printer_name
     FROM printer_health_stats h
     LEFT JOIN printers p ON p.id = h.printer_id
     WHERE 1=1 ${scope.sql}
     ORDER BY h.printer_id ASC`,
    scope.params,
  )
  return rows.map((r) => ({
    printerId: Number(r.printer_id),
    printerCode: r.printer_code,
    printerName: r.printer_name,
    errorRate: Number(r.error_rate),
    avgLatencyMs: Number(r.avg_latency_ms),
    sampleCount: Number(r.sample_count),
    updatedAt: r.updated_at,
  }))
}

async function findBarcodeRecords({ category, keyword = '', status, page = 1, pageSize = 20, inboundTaskId = null, inboundTaskItemId = null, scopeWarehouseIds = null, recovery = false } = {}) {
  const paging = normalizePrintPagination({ page, pageSize })
  page = paging.page; pageSize = paging.pageSize
  const type = String(category || '').trim().toLowerCase()
  if (!['inbound', 'outbound', 'logistics'].includes(type)) {
    throw new AppError('条码分类无效', 400, 'PRINT_BARCODE_CATEGORY_INVALID')
  }
  const normalizedStatus = normalizeBarcodeRecordStatus(status)
  // 仓库范围必须透传到三个子查询（2026-09-18 审计 P2）：条码补打中心会列出容器/箱贴条码、
  // 商品、供应商与库位，此前无范围过滤，限仓用户可跨仓读取。
  if (type === 'inbound') return findInboundBarcodeRecords({ keyword, status: normalizedStatus, page, pageSize, inboundTaskId, inboundTaskItemId, scopeWarehouseIds, recovery })
  if (type === 'outbound') return findOutboundBarcodeRecords({ keyword, status: normalizedStatus, page, pageSize, scopeWarehouseIds })
  return findLogisticsBarcodeRecords({ keyword, status: normalizedStatus, page, pageSize, scopeWarehouseIds })
}

/**
 * 补打中心 = 打印记录（2026-09-14 用户决定）。
 *
 * 列表只列**唯一对象**且**真的生成过打印任务**的记录：入库条码按容器、出库条码按箱贴，
 * 各自要求最近一条 `print_jobs` 存在（物流条码本来就取自 print_jobs）。从未打印过的容器/箱子
 * 不出现在这里——它们的打印入口在业务单据本身（如收货订单详情的「整单 / 明细 / 条码补打」）。
 *
 * 「唯一」的含义（2026-09-14 用户规则）：条码指向一个唯一对象才值得留打印记录，丢了能按记录补打。
 * 因此排除可复用的固定码——散件盒自身的码（`source_ref_type='plastic_box_create'`，同一个盒子
 * 反复装不同货）不进本页，它在「散件盒」功能里随时重复打印；货架/库位标签同理（本就不在本页取数）。
 * 拆分产生的散货容器（`container_split` / `sale_order_adjustment_return`）虽然也是 `B` 码，
 * 但每次新建、指向唯一一批货，**照常记录**。
 *
 * 这样「补打」才真的等于重打：点下去为该对象新建一条任务，而不是给一个从没打过标签的
 * 对象凭空造任务（2026-09-14 生产误操作：从未打印过的散件盒 B000001 被从补打中心打了出去）。
 */
/**
 * 作废容器（撤回收货等）在列表里单独成「已作废」一类，**不能混进任何一种打印状态筛选**：
 * 该容器的 print_jobs 仍是 DONE，只按打印状态筛就会把显示为「已作废」的行收进「已打印」。
 * 业务边界（2026-09-27）：**只收紧 VOID**；EMPTY / 待上架 / 待质检 / 拒收仍有实物，照旧参与筛选。
 */
const INBOUND_NON_VOID_SQL = `IFNULL(c.status, 1) <> ${CONTAINER_STATUS.VOID}`

function inboundStatusClause(status, thresholdMinutes) {
  if (!status) return { sql: '', params: [] }
  if (status === 'voided') {
    return { sql: `AND c.status = ${CONTAINER_STATUS.VOID}`, params: [] }
  }
  const nv = `AND ${INBOUND_NON_VOID_SQL}`
  if (status === 'cancelled') {
    return { sql: `AND (t.status = 5 OR pj.status = ?) ${nv}`, params: [STATUS.CANCELLED] }
  }
  if (status === 'no_job') {
    return { sql: `${nv} AND IFNULL(t.status, 0) <> 5 AND pj.id IS NULL`, params: [] }
  }
  if (status === 'awaiting_print') {
    return { sql: `${nv} AND IFNULL(t.status, 0) <> 5 AND pj.status = ?`, params: [STATUS.AWAITING_PRINT] }
  }
  if (status === 'unassigned') {
    return { sql: `${nv} AND IFNULL(t.status, 0) <> 5 AND pj.status = ? AND pj.printer_id IS NULL AND IFNULL(pj.error_message, '') = ?`, params: [STATUS.FAILED, EXPIRE_MESSAGE] }
  }
  if (status === 'timeout') {
    return {
      sql: `${nv}
            AND IFNULL(t.status, 0) <> 5
            AND (
              (pj.status IN (?, ?) AND pj.updated_at IS NOT NULL AND pj.updated_at <= DATE_SUB(NOW(), INTERVAL ? MINUTE))
              OR (pj.status = ? AND ((pj.printer_id IS NOT NULL AND IFNULL(pj.error_message, '') = ?) OR IFNULL(pj.error_message, '') = ?))
            )`,
      params: [STATUS.PENDING, STATUS.PRINTING, thresholdMinutes, STATUS.FAILED, EXPIRE_MESSAGE, CLIENT_OFFLINE_MESSAGE],
    }
  }
  if (status === 'success') return { sql: `${nv} AND IFNULL(t.status, 0) <> 5 AND pj.status = ?`, params: [STATUS.DONE] }
  if (status === 'failed') {
    return {
      sql: `${nv} AND IFNULL(t.status, 0) <> 5 AND pj.status = ? AND IFNULL(pj.error_message, '') NOT IN (?, ?)`,
      params: [STATUS.FAILED, EXPIRE_MESSAGE, CLIENT_OFFLINE_MESSAGE],
    }
  }
  if (status === 'printing') {
    return {
      sql: `${nv}
            AND IFNULL(t.status, 0) <> 5
            AND pj.status = ?
            AND (pj.updated_at IS NULL OR pj.updated_at > DATE_SUB(NOW(), INTERVAL ? MINUTE))`,
      params: [STATUS.PRINTING, thresholdMinutes],
    }
  }
  if (status === 'queued') {
    return {
      sql: `${nv}
            AND IFNULL(t.status, 0) <> 5
            AND pj.id IS NOT NULL
            AND pj.status = ?
            AND (pj.updated_at IS NULL OR pj.updated_at > DATE_SUB(NOW(), INTERVAL ? MINUTE))`,
      params: [STATUS.PENDING, thresholdMinutes],
    }
  }
  return { sql: '', params: [] }
}

function genericStatusClause(status, alias = 'j') {
  if (!status) return { sql: '', params: [] }
  if (status === 'no_job') return { sql: `AND ${alias}.id IS NULL`, params: [] }
  if (status === 'awaiting_print') return { sql: `AND ${alias}.status = ?`, params: [STATUS.AWAITING_PRINT] }
  if (status === 'unassigned') return { sql: `AND ${alias}.status = ? AND ${alias}.printer_id IS NULL AND IFNULL(${alias}.error_message, '') = ?`, params: [STATUS.FAILED, EXPIRE_MESSAGE] }
  if (status === 'timeout') return { sql: `AND ${alias}.status = ? AND ((${alias}.printer_id IS NOT NULL AND IFNULL(${alias}.error_message, '') = ?) OR IFNULL(${alias}.error_message, '') = ?)`, params: [STATUS.FAILED, EXPIRE_MESSAGE, CLIENT_OFFLINE_MESSAGE] }
  if (status === 'success') return { sql: `AND ${alias}.status = ?`, params: [STATUS.DONE] }
  if (status === 'failed') return { sql: `AND ${alias}.status = ? AND IFNULL(${alias}.error_message, '') NOT IN (?, ?)`, params: [STATUS.FAILED, EXPIRE_MESSAGE, CLIENT_OFFLINE_MESSAGE] }
  if (status === 'printing') return { sql: `AND ${alias}.status = ?`, params: [STATUS.PRINTING] }
  if (status === 'queued') return { sql: `AND ${alias}.id IS NOT NULL AND ${alias}.status = ?`, params: [STATUS.PENDING] }
  if (status === 'cancelled') return { sql: `AND ${alias}.status = ?`, params: [STATUS.CANCELLED] }
  return { sql: '', params: [] }
}

/**
 * 仓库范围 → SQL 谓词与参数（2026-09-18 审计 P2）。
 * 返回的 sql 是不含 AND 的完整谓词；调用方决定拼成 `AND <sql>` 还是 `<sql> AND `。
 * 调用方必须把 params 插到与 sql 在语句中相同的相对位置，否则会静默绑错值。
 */
function warehouseScopePredicate(scopeWarehouseIds, column) {
  if (!Array.isArray(scopeWarehouseIds)) return { sql: '', params: [] }
  if (!scopeWarehouseIds.length) return { sql: '1=0', params: [] }
  return { sql: `${column} IN (?)`, params: [scopeWarehouseIds] }
}

async function findInboundBarcodeRecords({ keyword = '', status, page = 1, pageSize = 20, inboundTaskId = null, inboundTaskItemId = null, scopeWarehouseIds = null, recovery = false } = {}) {
  if (recovery && !normalizeBarcodeQueryKeyword(keyword) && !inboundTaskId && !inboundTaskItemId) throw new AppError('请输入库存条码、商品或收货单号后恢复标签', 400, 'PRINT_RECOVERY_SEARCH_REQUIRED')
  const thresholds = await getInboundClosureThresholds()
  const timeoutMinutes = Number(thresholds.printTimeoutMinutes || 30)
  const like = `%${normalizeBarcodeQueryKeyword(keyword)}%`
  const inboundTaskIdNum = Number(inboundTaskId)
  const inboundTaskItemIdNum = Number(inboundTaskItemId)
  const inboundFilterSql = []
  const inboundFilterParams = []
  if (Number.isFinite(inboundTaskIdNum) && inboundTaskIdNum > 0) {
    inboundFilterSql.push('AND c.inbound_task_id = ?')
    inboundFilterParams.push(inboundTaskIdNum)
  }
  if (Number.isFinite(inboundTaskItemIdNum) && inboundTaskItemIdNum > 0) {
    inboundFilterSql.push('AND EXISTS (SELECT 1 FROM inbound_task_items iti WHERE iti.task_id = c.inbound_task_id AND iti.id = ? AND iti.product_id = c.product_id)')
    inboundFilterParams.push(inboundTaskItemIdNum)
  }
  // 仓库范围：片段追加在 inboundFilterSql 末尾、参数追加在 inboundFilterParams 末尾，
  // 两者在 SQL 与 params 中的相对位置一致，因此主查询与计数查询都能直接复用
  const inboundScope = warehouseScopePredicate(scopeWarehouseIds, 'c.warehouse_id')
  if (inboundScope.sql) {
    inboundFilterSql.push('AND ' + inboundScope.sql)
    inboundFilterParams.push(...inboundScope.params)
  }

  const headScope = warehouseScopePredicate(scopeWarehouseIds, 't.warehouse_id')
  if (headScope.sql) { inboundFilterSql.push('AND (c.inbound_task_id IS NULL OR (' + headScope.sql + '))'); inboundFilterParams.push(...headScope.params) }
  const validOriginSql = `(c.inbound_task_id IS NULL AND IFNULL(c.source_ref_type,'') <> 'inbound_task' OR
    t.id IS NOT NULL AND t.deleted_at IS NULL
    AND (IFNULL(c.source_ref_type,'') <> 'inbound_task' OR c.source_ref_id = c.inbound_task_id)
    AND (SELECT COUNT(*) FROM inbound_task_items i WHERE i.task_id=c.inbound_task_id AND i.product_id=c.product_id
      AND (c.inbound_task_item_id IS NULL OR i.id=c.inbound_task_item_id)) = 1)`
  // 普通查询先限仓再取最新。恢复必须确认全系统从未登记过任务，避免把看不到的任务当作未打印。
  const jobScope = scopeFilter(recovery ? null : scopeWarehouseIds, 'warehouse_id')
  const historySql = recovery
    ? `AND pj.id IS NULL AND c.source_ref_type='inbound_task' AND c.status <> ${CONTAINER_STATUS.VOID} AND ${validOriginSql}`
    : 'AND pj.id IS NOT NULL'
  const offset = (page - 1) * pageSize
  const statusClause = inboundStatusClause(status, timeoutMinutes)
  const [rows] = await pool.query(
    `SELECT
        c.id AS record_id,
        ${validOriginSql} AS valid_origin,
        c.barcode,
        CASE WHEN c.container_type = 2 OR c.barcode LIKE 'B%' THEN 'plastic_box' ELSE 'inventory' END AS container_kind,
        c.status AS container_status,
        c.remaining_qty,
        /* 作废原因：目前只有撤回收货写 move_type=11 的库存流水（销售退货/调拨置 VOID 不写），
           取不到就不猜原因。inventory_logs.container_id 有单列索引，标量子查询成本可控。 */
        EXISTS(SELECT 1 FROM inventory_logs l WHERE l.container_id = c.id AND l.move_type = ${MOVE_TYPE.RECEIPT_VOID}) AS void_by_receipt_void,
        c.created_at AS barcode_created_at,
        p.id AS product_id,
        p.code AS product_code,
        p.name AS product_name,
        p.unit,
        t.id AS inbound_task_id,
        t.task_no AS inbound_task_no,
        t.status AS inbound_task_status,
        t.supplier_name,
        (
          SELECT CASE WHEN COUNT(*) = 1 THEN MAX(iti.id) ELSE NULL END
          FROM inbound_task_items iti
          WHERE iti.task_id = c.inbound_task_id AND iti.product_id = c.product_id
        ) AS inbound_task_item_id,
        w.id AS warehouse_id,
        w.name AS warehouse_name,
        loc.code AS location_code,
        pj.id AS print_job_id,
        pj.status AS print_status,
        pj.error_message,
        pj.printer_id,
        pj.created_at AS print_created_at,
        pj.updated_at AS print_updated_at,
        pj.dispatch_reason,
        pj.request_purpose, pj.reprint_reason, pj.created_by, pj.created_by_name, pj.copies,
        pj.acknowledged_at, pj.source_print_job_id, pj.ref_type, pj.ref_id, pj.ref_code,
        pj.printer_warehouse_id, pj.source_warehouse_id,
        pj.printer_code,
        pj.printer_name
     FROM inventory_containers c
     LEFT JOIN product_items p ON p.id = c.product_id
     LEFT JOIN inbound_tasks t ON t.id = c.inbound_task_id
     LEFT JOIN inventory_warehouses w ON w.id = c.warehouse_id
     LEFT JOIN warehouse_locations loc ON loc.id = c.location_id AND loc.warehouse_id = c.warehouse_id AND loc.deleted_at IS NULL
     LEFT JOIN (
       SELECT j.id, j.ref_id, j.status, j.error_message, j.printer_id,
              j.created_at, j.updated_at, j.dispatch_reason,
              j.request_purpose, j.reprint_reason, j.created_by, j.created_by_name, j.copies,
              j.acknowledged_at, j.source_print_job_id, j.ref_type, j.ref_code,
              pr.code AS printer_code, pr.name AS printer_name,
              pr.warehouse_id AS printer_warehouse_id, src.warehouse_id AS source_warehouse_id
       FROM print_jobs j
       LEFT JOIN printers pr ON pr.id = j.printer_id
       LEFT JOIN print_jobs src ON src.id=j.source_print_job_id
       INNER JOIN (
         SELECT ref_id, MAX(id) AS max_id
         FROM print_jobs
         WHERE ref_type = 'inventory_container'${jobScope.sql}
         GROUP BY ref_id
       ) latest ON latest.max_id = j.id
     ) pj ON pj.ref_id = c.id
     WHERE c.deleted_at IS NULL
       AND (c.is_legacy = 0 OR c.is_legacy IS NULL)
       ${inboundFilterSql.join(' ')}
       AND (
         c.barcode LIKE ?
         OR IFNULL(p.code, '') LIKE ?
         OR IFNULL(p.name, '') LIKE ?
         OR IFNULL(t.task_no, '') LIKE ?
       )
       ${historySql}
       AND IFNULL(c.source_ref_type, '') <> 'plastic_box_create'
       ${statusClause.sql}
     ORDER BY c.id DESC
     LIMIT ? OFFSET ?`,
    [...jobScope.params, ...inboundFilterParams, like, like, like, like, ...statusClause.params, pageSize, offset],
  )

  const mapped = rows.map((raw) => {
    const row = visibleJobRow(raw, scopeWarehouseIds)
    const derived = deriveInboundBarcodeStatus(raw, thresholds)    // 行级业务状态（作废/取消/正常）
    const jobResult = deriveInboundPrintJobResult(raw, thresholds) // 最近打印任务**自身**的结果
    return {
      category: 'inbound',
      recordId: Number(row.record_id),
      inboundTaskId: row.inbound_task_id != null ? Number(row.inbound_task_id) : null,
      inboundTaskItemId: row.inbound_task_item_id != null ? Number(row.inbound_task_item_id) : null,
      barcode: row.barcode,
      barcodeLabel: '入库条码',
      barcodeKind: row.container_kind === 'plastic_box' ? '散件盒条码' : '库存条码',
      bizNo: row.inbound_task_no || null,
      title: row.product_name || row.barcode,
      subtitle: row.product_code ? `${row.product_code}${row.unit ? ` / ${row.unit}` : ''}` : (row.unit || null),
      extraInfo: row.supplier_name || null,
      warehouseName: row.warehouse_name || null,
      locationCode: row.location_code || null,
      qty: Number(row.remaining_qty),
      createdAt: row.barcode_created_at,
      latestJob: row.print_job_id
        ? {
            id: Number(row.print_job_id),
            status: Number(row.print_status),
            // 任务**自身**的结果。这里刻意不用 derived.statusKey：作废会把行级状态变成 voided，
            // 若共用一个字段，「最近任务：已打印」就没了（2026-09-27 GUI 验收发现）。
            statusKey: jobResult.statusKey,
            printStateLabel: jobResult.printStateLabel,
            printerId: row.printer_id != null ? Number(row.printer_id) : null,
            printerCode: row.printer_code ?? null,
            printerName: row.printer_name ?? null,
            errorMessage: row.error_message ?? null,
            dispatchReason: row.dispatch_reason ?? null,
            ...requestMetadata(row),
            createdAt: row.print_created_at,
            updatedAt: row.print_updated_at,
          }
        : null,
      // 行级业务状态：与上面的「最近任务结果」并存，两列各说清一件事
      barcodeStatusKey: derived.statusKey,
      barcodeStatusLabel: derived.printStateLabel,
      // 作废原因（取不到为 null）：保留打印历史的同时说明为什么不能再打。
      voidReason: derived.voidReasonLabel ?? null,
      // 作废容器不能再补打（业务边界 2026-09-27：只收紧 VOID）。前端按钮读这个字段禁用，
      // 但**后端接口另有独立校验**——UI 禁用挡不住直接调接口。
      canReprint: !!Number(row.valid_origin) && Number(row.container_status) !== CONTAINER_STATUS.VOID,
      canRecover: recovery && !!Number(row.valid_origin),
    }
  })
  const [[{ total }]] = await pool.query(
    `SELECT COUNT(*) AS total
     FROM inventory_containers c
     LEFT JOIN product_items p ON p.id = c.product_id
     LEFT JOIN inbound_tasks t ON t.id = c.inbound_task_id
     LEFT JOIN (
       SELECT j.id, j.ref_id, j.status, j.error_message, j.printer_id, j.updated_at
       FROM print_jobs j
       INNER JOIN (
         SELECT ref_id, MAX(id) AS max_id
         FROM print_jobs
         WHERE ref_type = 'inventory_container'${jobScope.sql}
         GROUP BY ref_id
       ) latest ON latest.max_id = j.id
     ) pj ON pj.ref_id = c.id
     WHERE c.deleted_at IS NULL
       AND (c.is_legacy = 0 OR c.is_legacy IS NULL)
       ${inboundFilterSql.join(' ')}
       AND (
         c.barcode LIKE ?
         OR IFNULL(p.code, '') LIKE ?
         OR IFNULL(p.name, '') LIKE ?
         OR IFNULL(t.task_no, '') LIKE ?
       )
       ${historySql}
       AND IFNULL(c.source_ref_type, '') <> 'plastic_box_create'
       ${statusClause.sql}`,
    [...jobScope.params, ...inboundFilterParams, like, like, like, like, ...statusClause.params],
  )
  return {
    list: mapped,
    pagination: { page, pageSize, total: Number(total) },
  }
}

async function findOutboundBarcodeRecords({ keyword = '', status, page = 1, pageSize = 20, scopeWarehouseIds = null } = {}) {
  const outboundScope = warehouseScopePredicate(scopeWarehouseIds, 'wt.warehouse_id')
  const jobScope = scopeFilter(scopeWarehouseIds, 'warehouse_id')
  const like = `%${normalizeBarcodeQueryKeyword(keyword)}%`
  const offset = (page - 1) * pageSize
  const statusClause = status === 'voided'
    ? { sql: 'AND (p.status <> 2 OR pj.package_label_invalidated_at IS NOT NULL)', params: [] }
    : genericStatusClause(status, 'pj')

  const [rows] = await pool.query(
    `SELECT
        p.id AS record_id,
        p.barcode,
        p.status AS package_status,
        p.created_at AS barcode_created_at,
        wt.id AS warehouse_task_id,
        wt.task_no,
        wt.customer_name,
        wt.warehouse_name,
        pw.id AS wave_id,
        pw.wave_no,
        (
          SELECT COUNT(*) FROM package_items pi WHERE pi.package_id = p.id
        ) AS line_count,
        (
          SELECT COALESCE(SUM(pi.qty), 0) FROM package_items pi WHERE pi.package_id = p.id
        ) AS total_qty,
        pj.id AS print_job_id,
        pj.status AS print_status,
        pj.error_message,
        pj.package_label_invalidated_at,
        pj.printer_id,
        pj.created_at AS print_created_at,
        pj.updated_at AS print_updated_at,
        pj.dispatch_reason,
        pj.request_purpose, pj.reprint_reason, pj.created_by, pj.created_by_name, pj.copies,
        pj.acknowledged_at, pj.source_print_job_id, pj.ref_type, pj.ref_id, pj.ref_code,
        pj.printer_warehouse_id, pj.source_warehouse_id,
        pj.printer_code,
        pj.printer_name
     FROM packages p
     INNER JOIN warehouse_tasks wt ON wt.id = p.warehouse_task_id AND wt.deleted_at IS NULL
     LEFT JOIN (
       SELECT pwt_in.task_id, MAX(pwt_in.wave_id) AS wave_id
       FROM picking_wave_tasks pwt_in
       INNER JOIN picking_waves pw_in ON pw_in.id = pwt_in.wave_id AND pw_in.status <> 5
       GROUP BY pwt_in.task_id
     ) pwt ON pwt.task_id = wt.id
     LEFT JOIN picking_waves pw ON pw.id = pwt.wave_id
     LEFT JOIN (
       SELECT j.id, j.ref_id, j.status, j.error_message, j.printer_id, j.package_label_invalidated_at,
              j.created_at, j.updated_at, j.dispatch_reason,
              j.request_purpose, j.reprint_reason, j.created_by, j.created_by_name, j.copies,
              j.acknowledged_at, j.source_print_job_id, j.ref_type, j.ref_code,
              pr.code AS printer_code, pr.name AS printer_name,
              pr.warehouse_id AS printer_warehouse_id, src.warehouse_id AS source_warehouse_id
       FROM print_jobs j
       LEFT JOIN printers pr ON pr.id = j.printer_id
       LEFT JOIN print_jobs src ON src.id=j.source_print_job_id
       INNER JOIN (
         SELECT ref_id, MAX(id) AS max_id
         FROM print_jobs
         WHERE ${PACKAGE_LABEL_SQL}${jobScope.sql}
         GROUP BY ref_id
       ) latest ON latest.max_id = j.id
     ) pj ON pj.ref_id = p.id
     WHERE ${outboundScope.sql ? outboundScope.sql + ' AND ' : ''}(
          p.barcode LIKE ?
          OR IFNULL(wt.task_no, '') LIKE ?
          OR IFNULL(wt.customer_name, '') LIKE ?
       )
       AND pj.id IS NOT NULL
       ${statusClause.sql}
     ORDER BY p.id DESC
     LIMIT ? OFFSET ?`,
    [...jobScope.params, ...outboundScope.params, like, like, like, ...statusClause.params, pageSize, offset],
  )
  const mapped = rows.map((raw) => {
    const row = visibleJobRow(raw, scopeWarehouseIds)
    const derived = deriveGenericBarcodeStatus(raw)
    const packageStatus = Number(row.package_status)
    const voidReason = packageLabelBlockReason(packageStatus, row.package_label_invalidated_at)
    return {
      category: 'outbound',
      recordId: Number(row.record_id),
      warehouseTaskId: row.warehouse_task_id != null ? Number(row.warehouse_task_id) : null,
      waveId: row.wave_id != null ? Number(row.wave_id) : null,
      waveNo: row.wave_no ?? null,
      barcode: row.barcode,
      barcodeLabel: '出库条码',
      barcodeKind: '箱贴条码',
      bizNo: row.task_no || null,
      title: row.customer_name || row.barcode,
      subtitle: `${Number(row.line_count)} 行 / ${Number(row.total_qty)} 件`,
      extraInfo: row.task_no || null,
      warehouseName: row.warehouse_name || null,
      locationCode: null,
      qty: Number(row.total_qty),
      createdAt: row.barcode_created_at,
      latestJob: row.print_job_id
        ? {
            id: Number(row.print_job_id),
            status: Number(row.print_status),
            statusKey: derived.statusKey,
            printStateLabel: derived.printStateLabel,
            printerId: row.printer_id != null ? Number(row.printer_id) : null,
            printerCode: row.printer_code ?? null,
            printerName: row.printer_name ?? null,
            errorMessage: row.error_message ?? null,
            dispatchReason: row.dispatch_reason ?? null,
            ...requestMetadata(row),
            createdAt: row.print_created_at,
            updatedAt: row.print_updated_at,
          }
        : null,
      packageStatus,
      canReprint: !voidReason,
      barcodeStatusKey: voidReason ? 'voided' : 'sealed',
      barcodeStatusLabel: !voidReason ? '已封箱' : packageStatus === 3 ? '箱子已作废' : '箱贴已失效',
      voidReason,
    }
  })

  const [[{ total: totalRaw }]] = await pool.query(
    `SELECT COUNT(*) AS total
     FROM packages p
     INNER JOIN warehouse_tasks wt ON wt.id = p.warehouse_task_id AND wt.deleted_at IS NULL
     LEFT JOIN (
       SELECT j.id, j.ref_id, j.status, j.error_message, j.printer_id, j.package_label_invalidated_at, j.updated_at
       FROM print_jobs j
       INNER JOIN (
         SELECT ref_id, MAX(id) AS max_id
         FROM print_jobs
         WHERE ${PACKAGE_LABEL_SQL}${jobScope.sql}
         GROUP BY ref_id
       ) latest ON latest.max_id = j.id
     ) pj ON pj.ref_id = p.id
     WHERE ${outboundScope.sql ? outboundScope.sql + ' AND ' : ''}(
          p.barcode LIKE ?
          OR IFNULL(wt.task_no, '') LIKE ?
          OR IFNULL(wt.customer_name, '') LIKE ?
       )
       AND pj.id IS NOT NULL
       ${statusClause.sql}`,
    [...jobScope.params, ...outboundScope.params, like, like, like, ...statusClause.params],
  )

  return {
    list: mapped,
    pagination: { page, pageSize, total: Number(totalRaw) },
  }
}

async function findLogisticsBarcodeRecords({ keyword = '', status, page = 1, pageSize = 20, scopeWarehouseIds = null } = {}) {
  const logisticsScope = warehouseScopePredicate(scopeWarehouseIds, 'j.warehouse_id')
  const like = `%${normalizeBarcodeQueryKeyword(keyword)}%`
  const offset = (page - 1) * pageSize
  const statusClause = genericStatusClause(status, 'j')
  const [rows] = await pool.query(
    `SELECT j.id, j.printer_id, j.status, j.error_message, j.dispatch_reason,
            j.created_at, j.updated_at, j.ref_type, j.ref_id, j.ref_code, j.title, j.copies,
            j.request_purpose, j.reprint_reason, j.created_by, j.created_by_name, j.acknowledged_at, j.source_print_job_id,
            p.code AS printer_code, p.name AS printer_name,
            p.warehouse_id AS printer_warehouse_id, src.warehouse_id AS source_warehouse_id
     FROM print_jobs j
     LEFT JOIN printers p ON p.id = j.printer_id
     LEFT JOIN print_jobs src ON src.id=j.source_print_job_id
     WHERE ${logisticsScope.sql ? logisticsScope.sql + ' AND ' : ''}(j.ref_type = 'waybill' OR j.job_type = 'waybill')
       AND (
         IFNULL(j.ref_code, '') LIKE ?
         OR IFNULL(j.title, '') LIKE ?
       )
       ${statusClause.sql}
     ORDER BY j.id DESC
     LIMIT ? OFFSET ?`,
    [...logisticsScope.params, like, like, ...statusClause.params, pageSize, offset],
  )
  const mapped = rows.map((raw) => {
    const row = visibleJobRow(raw, scopeWarehouseIds)
    const derived = deriveGenericBarcodeStatus(raw)
    return {
      category: 'logistics',
      recordId: Number(row.id),
      barcode: row.ref_code || row.title,
      barcodeLabel: '物流条码',
      barcodeKind: '物流标签',
      bizNo: row.ref_code || null,
      title: row.title,
      subtitle: row.ref_code || null,
      extraInfo: null,
      warehouseName: null,
      locationCode: null,
      qty: row.copies != null ? Number(row.copies) : 1,
      createdAt: row.created_at,
      latestJob: {
        id: Number(row.id),
        status: Number(row.status),
        statusKey: derived.statusKey,
        printStateLabel: derived.printStateLabel,
        printerId: row.printer_id != null ? Number(row.printer_id) : null,
        printerCode: row.printer_code ?? null,
        printerName: row.printer_name ?? null,
        errorMessage: row.error_message ?? null,
        dispatchReason: row.dispatch_reason ?? null,
        ...requestMetadata(row),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      },
      canReprint: true,
    }
  })
  const [[{ total: totalRaw }]] = await pool.query(
    `SELECT COUNT(*) AS total
     FROM print_jobs j
     WHERE ${logisticsScope.sql ? logisticsScope.sql + ' AND ' : ''}(j.ref_type = 'waybill' OR j.job_type = 'waybill')
       AND (
         IFNULL(j.ref_code, '') LIKE ?
         OR IFNULL(j.title, '') LIKE ?
       )
       ${statusClause.sql}`,
    [...logisticsScope.params, like, like, ...statusClause.params],
  )

  return {
    list: mapped,
    pagination: { page, pageSize, total: Number(totalRaw) },
  }
}

module.exports = {
  listJobsByIds,
  findAll,
  findById,
  getStatsCounts,
  listPrinterHealth,
  findBarcodeRecords,
  findByIdWithExecutor,
  // 导出仅为契约测试能逐一断言「每个状态筛选都排除作废容器」（tests/print-barcode-void-guard.test.js）。
  inboundStatusClause,
}
