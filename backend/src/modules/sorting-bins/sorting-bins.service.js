/**
 * sorting-bins.service.js
 * 分拣格（Put Wall）业务逻辑
 */
const { pool } = require('../../config/db')
const AppError = require('../../utils/AppError')
const { assertSortingBinCode, ASSIGNABLE_CODE_SQL } = require('./sorting-bins.code')
const { beginResourceOperationRequest, completeOperationRequest } = require('../../utils/operationRequest')
const { withTransaction } = require('../../utils/tx')
const { lockWarehouseReferences } = require('../warehouses/warehouse-references')
const { assertInScope, scopeFilter } = require('../../utils/warehouseScope')

const { WT_STATUS, WT_STATUS_NAME } = require('../../constants/warehouseTaskStatus')
const { roundQty } = require('../../utils/unitConversion')

const STATUS = { 1: '空闲', 2: '占用' }

function derivePickStage(status, taskId, taskStatus, totalRequired, totalPicked) {
  if (Number(status) !== 2 || !taskId) return null
  if ((taskStatus != null && Number(taskStatus) >= WT_STATUS.SORTING) || (totalRequired > 0 && totalPicked >= totalRequired)) {
    return 'done'
  }
  if (totalPicked > 0) return 'partial'
  return 'not_started'
}

const fmt = (r, progress = null) => {
  const taskStatus = r.task_status != null ? Number(r.task_status) : null
  const totalRequired = progress ? progress.totalRequired : 0
  const totalPicked = progress ? progress.totalPicked : 0
  const totalSorted = progress ? progress.totalSorted : 0
  return {
    id:            r.id,
    code:          r.code,
    warehouseId:   r.warehouse_id,
    status:        r.status,
    statusName:    STATUS[r.status],
    currentTaskId: r.current_task_id  || null,
    currentTaskNo: r.current_task_no  || null,
    currentTaskPriority: r.task_priority != null ? Number(r.task_priority) : null,
    customerName:  r.customer_name    || null,
    taskStatus,
    totalRequired,
    totalPicked,
    totalSorted,
    pickStage:     derivePickStage(r.status, r.current_task_id, taskStatus, totalRequired, totalPicked),
    remark:        r.remark           || null,
    capacity:      r.capacity != null ? Number(r.capacity) : null,
    createdAt:     r.created_at,
    updatedAt:     r.updated_at,
  }
}

async function fetchTaskProgressMap(rows) {
  const taskIds = [...new Set(rows.map(r => Number(r.current_task_id)).filter(n => Number.isFinite(n) && n > 0))]
  const map = new Map()
  if (!taskIds.length) return map
  const [aggRows] = await pool.query(
    `SELECT task_id,
            COALESCE(SUM(required_qty), 0) AS total_required,
            COALESCE(SUM(picked_qty), 0)   AS total_picked,
            COALESCE(SUM(sorted_qty), 0)   AS total_sorted
     FROM warehouse_task_items
     WHERE task_id IN (?)
     GROUP BY task_id`,
    [taskIds],
  )
  for (const row of aggRows) {
    map.set(Number(row.task_id), {
      totalRequired: roundQty(Number(row.total_required || 0)),
      totalPicked:   roundQty(Number(row.total_picked || 0)),
      totalSorted:   roundQty(Number(row.total_sorted || 0)),
    })
  }
  return map
}

/**
 * 取货码（扫散件盒取货生成的整件 `I` 码）精确解析。
 *
 * 与旧商品码路径**互斥**：一旦命中容器条码就按取货码处理，不合法直接拒绝，
 * **绝不**下落到商品码的精确/模糊匹配——否则一张「本任务取货码」会被错配到
 * 别的 SKU 的最早任务上，工人按提示放错格而不自知。
 *
 * 归属判定绑定**当前任务下的有效取货 PICK 行**（`scan_purpose=1` 且 `source_container_id`
 * 非空）。不能只看容器上的 `source_ref_type='plastic_box_pick'`：容器被取消/归还后可
 * 合法作为普通整件再给下一个任务拣，那时它仍是历史取货来源，但**不是**新任务的取货标签。
 *
 * @returns {Promise<object|null>} 命中容器则返回解析结果；未命中容器返回 null（交回商品码路径）
 */
async function resolvePickCode(code, scopeWarehouseIds = null) {
  const { isInvalidatedOldContainer, UNRECOGNIZED_BARCODE_MESSAGE } = require('../../engine/containerEngine')
  const [[c]] = await pool.query(
    `SELECT id, barcode, status, container_type, product_id, locked_by_task_id, warehouse_id
     FROM inventory_containers WHERE barcode = ? AND deleted_at IS NULL`,
    [code],
  )
  if (!c) return null                    // 未命中容器：交回旧商品码路径
  if (typeof isInvalidatedOldContainer === 'function' && isInvalidatedOldContainer(c)) {
    throw new AppError(UNRECOGNIZED_BARCODE_MESSAGE || '该条码无法识别（已拆箱、已出库或已作废），请核对并扫描最新有效条码', 404, 'BARCODE_UNRECOGNIZED')
  }
  if (Number(c.container_type) !== 1) {
    throw new AppError('该条码是散件盒条码，不是取货码；请扫取货码或商品条码', 400, 'PICK_CODE_NOT_INDIVIDUAL')
  }
  if (c.locked_by_task_id == null) {
    throw new AppError(
      '该取货码未锁定给任何进行中的任务（可能已归还或已出库），请核对实物；如确需分拣请重新拣货',
      409, 'PICK_CODE_NOT_LOCKED',
    )
  }

  // scan_purpose=1 为有效拣货记录：既支持散件盒拆零生成的取货标签（source_container_id 非空），
  // 也支持本任务直接整箱拣走的库存容器（source_container_id 为空），统一允许现场扫 I 码分拣。
  const [picks] = await pool.query(
    `SELECT item_id, COALESCE(SUM(qty), 0) AS pick_qty,
            MAX(CASE WHEN source_container_id IS NOT NULL THEN 1 ELSE 0 END) AS is_pick_label
     FROM scan_logs
     WHERE task_id = ? AND container_id = ?
       AND COALESCE(scan_purpose, 1) = 1
     GROUP BY item_id`,
    [c.locked_by_task_id, c.id],
  )
  if (!picks.length) {
    throw new AppError('该库存条码在本任务下没有有效的拣货记录，无法分拣', 409, 'PICK_CODE_NO_PICK_RECORD')
  }
  if (picks.length > 1) {
    throw new AppError('该库存条码在本任务下对应多条明细，无法确定分拣归属，请联系主管', 409, 'PICK_CODE_AMBIGUOUS')
  }

  const [rows] = await pool.query(
    `SELECT wt.id AS task_id, wt.task_no, wt.customer_name, wt.warehouse_id, wt.status, wt.priority,
            wt.sorting_bin_id, wt.sorting_bin_code,
            wt.cancel_requested_at, wt.adjustment_requested_at,
            wti.id AS item_id, wti.product_id, wti.product_code, wti.product_name, wti.unit,
            wti.required_qty, wti.picked_qty, wti.sorted_qty
     FROM warehouse_tasks wt
     JOIN warehouse_task_items wti ON wti.id = ? AND wti.task_id = wt.id
     WHERE wt.id = ? AND wt.deleted_at IS NULL`,
    [Number(picks[0].item_id), c.locked_by_task_id],
  )
  const row = rows[0]
  if (!row) throw new AppError('该取货码所属的任务明细已不存在', 409, 'PICK_CODE_SOURCE_MISSING')
  if (Number(row.product_id) !== Number(c.product_id)) {
    throw new AppError('取货码上的商品与该任务明细不一致，无法分拣', 409, 'PICK_CODE_PRODUCT_MISMATCH')
  }
  assertInScope(scopeWarehouseIds, row.warehouse_id, '仓库任务')
  if (row.cancel_requested_at) {
    throw new AppError('该取货码所属任务正在拣货退回中，不可继续分拣', 409, 'PICK_CODE_TASK_CANCELLING')
  }
  if (row.adjustment_requested_at) {
    throw new AppError('该取货码所属任务有改单正在等待仓库确认，请先处理完成', 409, 'PICK_CODE_TASK_ADJUSTING')
  }
  if (Number(row.status) !== WT_STATUS.PICKING && Number(row.status) !== WT_STATUS.SORTING) {
    throw new AppError('该取货码所属任务当前不可分拣（仅「拣货中」或「待分拣」任务可扫入分拣格）', 409, 'PICK_CODE_TASK_NOT_SORTING')
  }
  const [sortedDup] = await pool.query(
    'SELECT 1 FROM sorting_bin_items WHERE task_id = ? AND container_id = ? LIMIT 1',
    [row.task_id, c.id],
  )
  if (sortedDup.length) {
    throw new AppError(`条码 ${c.barcode} 已经分拣过，请勿重复扫描`, 409, 'PICK_CODE_ALREADY_SORTED')
  }

  // 普通整箱（无盒取货来源）若已通过旧商品码报完对应份额，禁止再按整箱码重复分拣。
  if (!Number(picks[0].is_pick_label)) {
    const [[labelRow]] = await pool.query(
      `SELECT COALESCE(SUM(sl.qty), 0) AS total
       FROM scan_logs sl
       JOIN warehouse_task_items wti ON wti.id = sl.item_id AND wti.task_id = sl.task_id
       WHERE sl.task_id = ? AND wti.product_id = ?
         AND COALESCE(sl.scan_purpose, 1) = 1 AND sl.source_container_id IS NOT NULL`,
      [row.task_id, row.product_id],
    )
    const [[sbiRow]] = await pool.query(
      `SELECT
         COALESCE(SUM(LEAST(sbi.qty, pc.pick_qty)), 0) AS total_confirmed,
         COALESCE(SUM(CASE WHEN pc.is_pick_label = 0 THEN LEAST(sbi.qty, pc.pick_qty) ELSE 0 END), 0) AS whole_confirmed
       FROM sorting_bin_items sbi
       INNER JOIN (
         SELECT sl.container_id, COALESCE(SUM(sl.qty), 0) AS pick_qty,
                MAX(CASE WHEN sl.source_container_id IS NOT NULL THEN 1 ELSE 0 END) AS is_pick_label
         FROM scan_logs sl
         INNER JOIN warehouse_task_items wti ON wti.id = sl.item_id AND wti.task_id = sl.task_id
         WHERE sl.task_id = ? AND wti.product_id = ? AND COALESCE(sl.scan_purpose, 1) = 1
         GROUP BY sl.container_id
       ) pc ON pc.container_id = sbi.container_id
       WHERE sbi.task_id = ? AND sbi.product_id = ?`,
      [row.task_id, row.product_id, row.task_id, row.product_id],
    )
    const legacyPortion = Math.max(0, Number(row.sorted_qty || 0) - Number(sbiRow?.total_confirmed || 0))
    const wholeCapacity = Math.max(0, Number(row.picked_qty || 0) - Number(labelRow?.total || 0))
    if (legacyPortion + Number(sbiRow?.whole_confirmed || 0) + Number(picks[0].pick_qty) > wholeCapacity + 1e-6) {
      throw new AppError(`整箱 ${c.barcode} 对应的商品份额已通过商品码分拣完成，请勿重复扫描`, 409, 'PICK_CODE_EXCEEDS_PICKED')
    }
  }

  const [[{ itemCount }]] = await pool.query(
    'SELECT COUNT(*) AS itemCount FROM warehouse_task_items WHERE task_id = ?',
    [row.task_id],
  )
  return {
    productCode:    row.product_code,
    productName:    row.product_name,
    unit:           row.unit,
    requiredQty:    row.required_qty,
    pickedQty:      row.picked_qty,
    itemId:         row.item_id,
    taskId:         row.task_id,
    taskNo:         row.task_no,
    priority:       Number(row.priority || 2),
    customerName:   row.customer_name,
    warehouseId:    row.warehouse_id,
    sortingBinId:   row.sorting_bin_id   || null,
    sortingBinCode: row.sorting_bin_code || null,
    taskItemCount:  Number(itemCount),
    // ── 取货码专属 ──
    isPickCode:     true,
    containerId:    Number(c.id),
    qty:            Number(picks[0].pick_qty),   // 该容器在本任务的**有效取货量**
  }
}

/**
 * PDA 扫商品条码 → 查找对应任务的分拣格
 * 逻辑：在备货中（status=2）的任务明细里查找匹配 product_code 的条目
 */
async function scanProduct(code, scopeWarehouseIds = null) {
  // 取货码优先且**互斥**：命中容器就不会再走下面的商品码匹配
  const pickHit = await resolvePickCode(code, scopeWarehouseIds)
  if (pickHit) return pickHit
  const scope = scopeFilter(scopeWarehouseIds, 'wt.warehouse_id')
  // 1. 允许在「拣货中(2)（边拣边入格，仅限已有已拣数量的明细）」与「待分拣(3)」的
  //    未取消/未改单挂起、已配格且尚未分拣完的任务里查找，优先匹配已进入待分拣的任务。
  const [items] = await pool.query(
    `SELECT wti.*, wt.task_no, wt.customer_name, wt.warehouse_id, wt.priority,
            wt.sorting_bin_id, wt.sorting_bin_code,
            wt.id AS task_id
     FROM warehouse_task_items wti
     JOIN warehouse_tasks wt ON wt.id = wti.task_id
     WHERE wt.status IN (${WT_STATUS.PICKING}, ${WT_STATUS.SORTING})
       AND wt.deleted_at IS NULL
       AND wt.cancel_requested_at IS NULL
       AND wt.adjustment_requested_at IS NULL
       AND wt.sorting_bin_id IS NOT NULL
       AND (wt.status = ${WT_STATUS.SORTING} OR COALESCE(wti.picked_qty, 0) > 0)
       AND COALESCE(wti.sorted_qty, 0) < IF(COALESCE(wti.picked_qty, 0) > 0, wti.picked_qty, wti.required_qty)
       AND wti.product_code = ?${scope.sql}
     ORDER BY CASE WHEN wt.status = ${WT_STATUS.SORTING} THEN 0 ELSE 1 END ASC, wt.priority ASC, wt.created_at ASC
     LIMIT 10`,
    [code, ...scope.params],
  )

  if (!items.length) {
    // 精确匹配商品条码或货号（严禁 LIKE '%code%' 模糊匹配导致扫短码串货）
    const [byProduct] = await pool.query(
      `SELECT wti.*, wt.task_no, wt.customer_name, wt.warehouse_id, wt.priority,
              wt.sorting_bin_id, wt.sorting_bin_code,
              wt.id AS task_id
       FROM warehouse_task_items wti
       JOIN warehouse_tasks wt ON wt.id = wti.task_id
       JOIN product_items p ON p.id = wti.product_id
       WHERE wt.status IN (${WT_STATUS.PICKING}, ${WT_STATUS.SORTING})
         AND wt.deleted_at IS NULL
         AND wt.cancel_requested_at IS NULL
         AND wt.adjustment_requested_at IS NULL
         AND wt.sorting_bin_id IS NOT NULL
         AND (wt.status = ${WT_STATUS.SORTING} OR COALESCE(wti.picked_qty, 0) > 0)
         AND COALESCE(wti.sorted_qty, 0) < IF(COALESCE(wti.picked_qty, 0) > 0, wti.picked_qty, wti.required_qty)
         AND (p.barcode = ? OR p.article_number = ?)${scope.sql}
       ORDER BY CASE WHEN wt.status = ${WT_STATUS.SORTING} THEN 0 ELSE 1 END ASC, wt.priority ASC, wt.created_at ASC
       LIMIT 10`,
      [code, code, ...scope.params],
    )
    if (!byProduct.length) return null
    items.push(...byProduct)
  }

  // 一次批量查出所有候选任务的盒取货份额与已扫整箱份额（零 N+1），优先命中仍有商品码可分拣份额的任务；
  // 若全部被盒取货标签/已扫整箱占满，则保留首条返回 sortableQty=0 以提示改扫取货码。
  const candidateTaskIds = [...new Set(items.map(c => Number(c.task_id)).filter(n => Number.isFinite(n) && n > 0))]
  const labelTotalMap = new Map()
  const wholeConfirmedMap = new Map()
  const labelConfirmedMap = new Map()
  if (candidateTaskIds.length) {
    const [labelRows] = await pool.query(
      `SELECT sl.task_id, wti.product_id, COALESCE(SUM(sl.qty), 0) AS labelTotal
       FROM scan_logs sl
       JOIN warehouse_task_items wti ON wti.id = sl.item_id AND wti.task_id = sl.task_id
       WHERE sl.task_id IN (?)
         AND COALESCE(sl.scan_purpose, 1) = 1
         AND sl.source_container_id IS NOT NULL
       GROUP BY sl.task_id, wti.product_id`,
      [candidateTaskIds],
    )
    for (const r of labelRows) {
      if (r.task_id != null && r.product_id != null) {
        labelTotalMap.set(`${Number(r.task_id)}:${Number(r.product_id)}`, Number(r.labelTotal || 0))
      }
    }
    const [wholeRows] = await pool.query(
      `SELECT sbi.task_id, sbi.product_id,
              COALESCE(SUM(CASE WHEN pc.is_pick_label = 0 THEN LEAST(sbi.qty, pc.pick_qty) ELSE 0 END), 0) AS wholeConfirmed,
              COALESCE(SUM(CASE WHEN pc.is_pick_label = 1 THEN LEAST(sbi.qty, pc.pick_qty) ELSE 0 END), 0) AS labelConfirmed
       FROM sorting_bin_items sbi
       INNER JOIN (
         SELECT sl.task_id, sl.container_id, wti.product_id, COALESCE(SUM(sl.qty), 0) AS pick_qty,
                MAX(CASE WHEN sl.source_container_id IS NOT NULL THEN 1 ELSE 0 END) AS is_pick_label
         FROM scan_logs sl
         INNER JOIN warehouse_task_items wti ON wti.id = sl.item_id AND wti.task_id = sl.task_id
         WHERE sl.task_id IN (?) AND COALESCE(sl.scan_purpose, 1) = 1
         GROUP BY sl.task_id, sl.container_id, wti.product_id
       ) pc ON pc.task_id = sbi.task_id AND pc.container_id = sbi.container_id AND pc.product_id = sbi.product_id
       WHERE sbi.task_id IN (?)
       GROUP BY sbi.task_id, sbi.product_id`,
      [candidateTaskIds, candidateTaskIds],
    )
    for (const r of wholeRows) {
      if (r.task_id != null && r.product_id != null) {
        wholeConfirmedMap.set(`${Number(r.task_id)}:${Number(r.product_id)}`, Number(r.wholeConfirmed || 0))
        labelConfirmedMap.set(`${Number(r.task_id)}:${Number(r.product_id)}`, Number(r.labelConfirmed || 0))
      }
    }
  }

  let chosen = null
  let fallback = null
  for (const candidate of items) {
    const pickedQty = Number(candidate.picked_qty)
    const sortedQty = Number(candidate.sorted_qty || 0)
    const mapKey = `${Number(candidate.task_id)}:${Number(candidate.product_id)}`
    const labelTotalQty = labelTotalMap.get(mapKey) ?? 0
    const wholeConfirmedQty = wholeConfirmedMap.get(mapKey) ?? 0
    const labelConfirmedQty = labelConfirmedMap.get(mapKey) ?? 0
    const sortableQty = Math.max(0, pickedQty - labelTotalQty - wholeConfirmedQty)
    const alreadyLegacySorted = Math.max(0, sortedQty - labelConfirmedQty - wholeConfirmedQty)
    const remainingSortableQty = Math.max(0, Math.round((sortableQty - alreadyLegacySorted) * 100) / 100)
    if (!fallback) fallback = { item: candidate, labelTotalQty, sortableQty, remainingSortableQty }
    if (remainingSortableQty > 0) {
      chosen = { item: candidate, labelTotalQty, sortableQty, remainingSortableQty }
      break
    }
  }
  const { item, labelTotalQty, sortableQty, remainingSortableQty } = chosen || fallback

  // 查询该任务的总商品种数
  const [[{ itemCount }]] = await pool.query(
    'SELECT COUNT(*) AS itemCount FROM warehouse_task_items WHERE task_id=?',
    [item.task_id],
  )

  return {
    productCode:    item.product_code,
    productName:    item.product_name,
    unit:           item.unit,
    requiredQty:    item.required_qty,
    pickedQty:      item.picked_qty,
    itemId:         item.id,
    taskId:         item.task_id,
    taskNo:         item.task_no,
    priority:       Number(item.priority || 2),
    customerName:   item.customer_name,
    warehouseId:    item.warehouse_id,
    sortingBinId:   item.sorting_bin_id   || null,
    sortingBinCode: item.sorting_bin_code || null,
    taskItemCount:  Number(itemCount),
    // ── 商品码路径的可报份额（被盒取货标签占走的部分之外）──
    labelTotalQty,
    sortableQty,
    remainingSortableQty,
  }
}

/**
 * 查询仓库的所有分拣格（附当前任务信息）
 */
async function findAll(warehouseId, scopeWarehouseIds = null) {
  assertInScope(scopeWarehouseIds, warehouseId, '分拣格')
  const [rows] = await pool.query(
    `SELECT sb.*,
            wt.task_no  AS current_task_no,
            wt.status   AS task_status,
            wt.priority AS task_priority,
            wt.customer_name
     FROM sorting_bins sb
     LEFT JOIN warehouse_tasks wt ON wt.id = sb.current_task_id AND wt.deleted_at IS NULL
     WHERE sb.warehouse_id = ?
     ORDER BY sb.code ASC`,
    [warehouseId],
  )
  const progressMap = await fetchTaskProgressMap(rows)
  return rows.map(r => fmt(r, r.current_task_id ? progressMap.get(Number(r.current_task_id)) || null : null))
}

/**
 * 查询所有仓库的分拣格（管理页）
 */
async function findAllWarehouses({ keyword = '', status = null, warehouseId = null, scopeWarehouseIds = null, exportLimit = null } = {}) {
  const conds = ['1=1']
  const params = []
  if (keyword) {
    conds.push('(sb.code LIKE ? OR wh.name LIKE ? OR wt.task_no LIKE ? OR wt.customer_name LIKE ?)')
    const like = `%${keyword}%`
    params.push(like, like, like, like)
  }
  if (status) { conds.push('sb.status = ?'); params.push(+status) }
  if (warehouseId) { conds.push('sb.warehouse_id = ?'); params.push(+warehouseId) }
  const scope = scopeFilter(scopeWarehouseIds, 'sb.warehouse_id')
  const where = conds.join(' AND ') + scope.sql
  const whereParams = [...params, ...scope.params]
  const limit = exportLimit == null ? '' : ' LIMIT ?'
  if (exportLimit != null) whereParams.push(Math.max(1, Math.min(10001, Number(exportLimit) || 10001)))

  const [rows] = await pool.query(
    `SELECT sb.*,
            wh.name     AS warehouse_name,
            wt.task_no  AS current_task_no,
            wt.status   AS task_status,
            wt.priority AS task_priority,
            wt.customer_name
     FROM sorting_bins sb
     JOIN inventory_warehouses wh ON wh.id = sb.warehouse_id
     LEFT JOIN warehouse_tasks wt ON wt.id = sb.current_task_id AND wt.deleted_at IS NULL
     WHERE ${where}
     ORDER BY sb.warehouse_id ASC, sb.code ASC${limit}`,
    whereParams,
  )
  const progressMap = await fetchTaskProgressMap(rows)
  return rows.map(r => ({
    ...fmt(r, r.current_task_id ? progressMap.get(Number(r.current_task_id)) || null : null),
    warehouseName: r.warehouse_name,
  }))
}

/**
 * 创建分拣格
 */
async function create({ code, warehouseId, remark }, scopeWarehouseIds = null) {
  assertInScope(scopeWarehouseIds, warehouseId, '分拣格')
  if (!code || !warehouseId) throw new AppError('编号和仓库不能为空', 400)
  assertSortingBinCode(code)
  const [[exist]] = await pool.query(
    'SELECT id FROM sorting_bins WHERE warehouse_id=? AND code=?',
    [warehouseId, code],
  )
  if (exist) throw new AppError(`编号 ${code} 在该仓库已存在`, 400)
  const id = await withTransaction(async conn => {
    await lockWarehouseReferences(conn, [warehouseId])
    const [r] = await conn.query(
      'INSERT INTO sorting_bins (code, warehouse_id, remark) VALUES (?,?,?)',
      [code, warehouseId, remark || null],
    )
    return r.insertId
  }, { pool })
  const { autoAssignAfterCommit } = require('../warehouse-tasks/warehouse-tasks.sorting-bin')
  await autoAssignAfterCommit([warehouseId], 'auto_after_bin_created')
  return { id, code, warehouseId }
}

/**
 * 批量创建（按前缀+序号，如 A01-A10）
 */
async function batchCreate({ warehouseId, prefix, from, to }, scopeWarehouseIds = null) {
  assertInScope(scopeWarehouseIds, warehouseId, '分拣格')
  if (from > to || to - from > 99) throw new AppError('序号范围无效（最多100个）', 400)
  // 首位取决于前缀，末位始终是序号。不要把前缀末尾的中间空格误判为格号尾空格。
  assertSortingBinCode(prefix + String(from).padStart(2, '0'))
  const created = []
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    for (let i = from; i <= to; i++) {
      const code = `${prefix}${String(i).padStart(2, '0')}`
      const [[exist]] = await conn.query(
        'SELECT id FROM sorting_bins WHERE warehouse_id=? AND code=?',
        [warehouseId, code],
      )
      if (!exist) {
        // 仅首次实际新增前锁仓，整批重号仍返回空列表。
        if (!created.length) await lockWarehouseReferences(conn, [warehouseId])
        const [r] = await conn.query(
          'INSERT INTO sorting_bins (code, warehouse_id) VALUES (?,?)',
          [code, warehouseId],
        )
        created.push({ id: r.insertId, code })
      }
    }
    await conn.commit()
  } catch (e) { await conn.rollback(); throw e }
  finally { conn.release() }
  if (created.length > 0) {
    const { autoAssignAfterCommit } = require('../warehouse-tasks/warehouse-tasks.sorting-bin')
    await autoAssignAfterCommit([warehouseId], 'auto_after_bin_created')
  }
  return created
}

/**
 * 更新备注 / 容量阈值
 */
async function update(id, { remark, capacity }, scopeWarehouseIds = null) {
  const [[bin]] = await pool.query('SELECT warehouse_id FROM sorting_bins WHERE id=?', [id])
  if (!bin) throw new AppError('分拣格不存在', 404)
  assertInScope(scopeWarehouseIds, bin.warehouse_id, '分拣格')
  const cap = capacity === undefined ? undefined : (capacity === null || capacity === '' ? null : Number(capacity))
  if (cap !== undefined && cap !== null && (!Number.isFinite(cap) || cap <= 0)) {
    throw new AppError('容量阈值必须为大于 0 的整数', 400)
  }
  if (cap === undefined) {
    await pool.query('UPDATE sorting_bins SET remark=? WHERE id=?', [remark || null, id])
  } else {
    await pool.query('UPDATE sorting_bins SET remark=?, capacity=? WHERE id=?', [remark || null, cap, id])
  }
}

/**
 * 删除（仅空闲格可删）
 */
async function remove(id, scopeWarehouseIds = null) {
  const [[bin]] = await pool.query('SELECT * FROM sorting_bins WHERE id=?', [id])
  if (!bin) throw new AppError('分拣格不存在', 404)
  assertInScope(scopeWarehouseIds, bin.warehouse_id, '分拣格')
  if (bin.status === 2 || bin.current_task_id != null) throw new AppError('占用中的分拣格不能删除', 400)
  const [res] = await pool.query('DELETE FROM sorting_bins WHERE id=? AND status=1 AND current_task_id IS NULL', [id])
  if (!res.affectedRows) throw new AppError('占用中的分拣格不能删除', 409)
}

/**
 * 为任务分配一个空闲分拣格（同仓库，FIFO）
 * 在事务连接中调用
 */
async function assignToTask(conn, { warehouseId, taskId }) {
  const [[bin]] = await conn.query(
    `SELECT id, code FROM sorting_bins WHERE warehouse_id=? AND status=1 AND current_task_id IS NULL
       AND ${ASSIGNABLE_CODE_SQL} ORDER BY id ASC LIMIT 1 FOR UPDATE`,
    [warehouseId],
  )
  if (!bin) return null  // 无空闲格，不强制（允许无分拣格运作）
  const [updated] = await conn.query(
    'UPDATE sorting_bins SET status=2, current_task_id=? WHERE id=? AND status=1 AND current_task_id IS NULL',
    [taskId, bin.id],
  )
  if (updated.affectedRows !== 1) return null
  return { binId: bin.id, binCode: bin.code }
}

/**
 * 查询分拣格当前占用量（按绑定任务 warehouse_task_items.sorted_qty 求和），
 * 若配置了 capacity 且已超出，返回告警信息；否则返回 null。
 * 在事务连接中调用，挂在 sortTaskWithinTransaction 写入 sorted_qty 之后。
 */
async function checkCapacityWarning(conn, binId) {
  if (!binId) return null
  const [[bin]] = await conn.query(
    'SELECT id, code, capacity, current_task_id FROM sorting_bins WHERE id=?',
    [binId],
  )
  if (!bin || bin.capacity == null || !bin.current_task_id) return null

  const [[{ total }]] = await conn.query(
    'SELECT COALESCE(SUM(sorted_qty),0) AS total FROM warehouse_task_items WHERE task_id=?',
    [bin.current_task_id],
  )
  const currentQty = Number(total)
  const capacity = Number(bin.capacity)
  if (currentQty <= capacity) return null

  return {
    binId: Number(bin.id),
    binCode: bin.code,
    capacity,
    currentQty,
    message: `分拣格 ${bin.code} 已超容量：当前 ${currentQty} 件，容量 ${capacity} 件，请注意`,
  }
}

/**
 * 释放任务占用的分拣格
 * 在事务连接中调用
 */
async function releaseByTask(conn, taskId) {
  await conn.query(
    'UPDATE sorting_bins SET status=1, current_task_id=NULL WHERE current_task_id=?',
    [taskId],
  )
}

// 主管手工释放只作用于确认时看到的任务。打包、取消和归还由原事务调用 releaseByTask。
async function forceRelease(id, { expectedTaskId, requestKey, userId, scopeWarehouseIds }) {
  if (!Number.isSafeInteger(expectedTaskId) || expectedTaskId <= 0) {
    throw new AppError('未能核对原占用任务，请刷新后再释放分拣格', 400, 'SORTING_BIN_RELEASE_TARGET_REQUIRED')
  }
  if (!requestKey) throw new AppError('请提供稳定的请求键后重试', 400, 'REQUEST_KEY_REQUIRED')
  const conflict = () => new AppError('分拣格占用任务已变化，请刷新后重新核对', 409, 'SORTING_BIN_RELEASE_CONFLICT')
  return withTransaction(async conn => {
    // 与分拣、补分、取消和打包同序。绝不在重试时改用后来占格的任务。
    const [[task]] = await conn.query(
      'SELECT warehouse_id, status, sorting_bin_id FROM warehouse_tasks WHERE id=? AND deleted_at IS NULL FOR UPDATE',
      [expectedTaskId],
    )
    if (!task) throw conflict()
    assertInScope(scopeWarehouseIds, task.warehouse_id, '仓库任务')
    const [[bin]] = await conn.query(
      'SELECT warehouse_id, status, current_task_id FROM sorting_bins WHERE id=? FOR UPDATE', [id],
    )
    if (bin) {
      assertInScope(scopeWarehouseIds, bin.warehouse_id, '分拣格')
      if (Number(task.warehouse_id) !== Number(bin.warehouse_id)) throw conflict()
    }
    const resource = { resourceType: 'sorting_bin', resourceId: id }
    const state = await beginResourceOperationRequest(conn, {
      ...resource, action: 'warehouse.releaseSortingBin', requestKey, userId, intent: { body: { expectedTaskId } },
    })
    // 已释放的空格可能已删除或重新分配。原任务仍是本次操作的仓库依据。
    if (state.replay) {
      const original = state.responseData
      if (original?.taskId !== expectedTaskId || original.binId !== id) throw conflict()
      return { ...original, replayed: true }
    }
    if (!bin || Number(bin.status) !== 2 || Number(bin.current_task_id) !== expectedTaskId ||
        Number(task.sorting_bin_id) !== id) throw conflict()
    if (![WT_STATUS.SHIPPED, WT_STATUS.CANCELLED].includes(Number(task.status))) {
      const [[progress]] = await conn.query(
        'SELECT EXISTS(SELECT 1 FROM warehouse_task_items WHERE task_id=? AND sorted_qty>0) AS has_sorted,' +
        ' EXISTS(SELECT 1 FROM sorting_bin_items WHERE task_id=?) AS has_records',
        [expectedTaskId, expectedTaskId],
      )
      if (Number(progress.has_sorted) || Number(progress.has_records)) {
        throw new AppError('该任务已有分拣进度，不能手工释放。请核对格内实物，按任务流程处理', 409, 'SORTING_BIN_RELEASE_IN_PROGRESS')
      }
    }
    const [unlinked] = await conn.query(
      'UPDATE warehouse_tasks SET sorting_bin_id=NULL, sorting_bin_code=NULL WHERE id=? AND sorting_bin_id=?',
      [expectedTaskId, id],
    )
    const [released] = await conn.query(
      'UPDATE sorting_bins SET status=1,current_task_id=NULL WHERE id=? AND status=2 AND current_task_id=?',
      [id, expectedTaskId],
    )
    if (unlinked.affectedRows !== 1 || released.affectedRows !== 1) throw conflict()
    const data = { binId: id, taskId: expectedTaskId }
    await completeOperationRequest(conn, state, { ...resource, data, message: '分拣格已释放' })
    return data
  })
}

/**
 * 分拣格详情（PDA 点进分拣格查看）：
 * 返回该格对应的订单明细、已放入分拣格明细，以及已拿货未放入分拣格的明细和拣货人。
 */
async function getBinDetail(binId, scopeWarehouseIds = null) {
  const id = Number(binId)
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new AppError('分拣格编号无效', 400, 'INVALID_ID')
  }
  const [[binRow]] = await pool.query(
    `SELECT sb.*, w.name AS warehouse_name,
            wt.task_no AS current_task_no, wt.customer_name
     FROM sorting_bins sb
     LEFT JOIN inventory_warehouses w ON w.id = sb.warehouse_id
     LEFT JOIN warehouse_tasks wt ON wt.id = sb.current_task_id AND wt.deleted_at IS NULL
     WHERE sb.id = ?`,
    [id],
  )
  if (!binRow) throw new AppError('分拣格不存在', 404)
  assertInScope(scopeWarehouseIds, binRow.warehouse_id, '分拣格')

  const bin = {
    ...fmt(binRow),
    warehouseName: binRow.warehouse_name || null,
  }
  const emptySummary = {
    totalRequired: 0,
    totalPicked: 0,
    totalSorted: 0,
    totalPendingSort: 0,
    totalUnpicked: 0,
  }
  if (Number(binRow.status) !== 2 || !binRow.current_task_id) {
    return { bin, task: null, summary: emptySummary, orderItems: [], sortedRecords: [], pendingSortRecords: [] }
  }

  const taskId = Number(binRow.current_task_id)
  const [[taskRow]] = await pool.query(
    `SELECT id, task_no, task_type, sale_order_id, sale_order_no,
            customer_name, warehouse_id, warehouse_name,
            status, priority, remark, created_at
     FROM warehouse_tasks
     WHERE id = ? AND deleted_at IS NULL`,
    [taskId],
  )
  if (!taskRow) {
    return { bin, task: null, summary: emptySummary, orderItems: [], sortedRecords: [], pendingSortRecords: [] }
  }
  assertInScope(scopeWarehouseIds, taskRow.warehouse_id, '仓库任务')

  const [itemRows] = await pool.query(
    `SELECT id, product_id, product_code, product_name, unit,
            article_number, spec, color,
            required_qty, picked_qty, sorted_qty, checked_qty
     FROM warehouse_task_items
     WHERE task_id = ?
     ORDER BY id ASC`,
    [taskId],
  )

  const [sbiRows] = await pool.query(
    `SELECT
       sbi.id, sbi.container_id, c.barcode,
       sbi.product_id, p.code AS product_code, p.name AS product_name,
       p.unit, p.spec, p.color, p.article_number,
       sbi.qty, sbi.operator_id AS sorter_id, sbi.operator_name AS sorter_name,
       sbi.created_at AS sorted_at,
       pick.picker_name, pick.picked_at, pick.is_pick_label
     FROM sorting_bin_items sbi
     LEFT JOIN inventory_containers c ON c.id = sbi.container_id
     LEFT JOIN product_items p ON p.id = sbi.product_id
     LEFT JOIN (
       SELECT sl.container_id,
              SUBSTRING_INDEX(GROUP_CONCAT(DISTINCT NULLIF(sl.operator_name, '') ORDER BY sl.scanned_at DESC SEPARATOR '、'), '、', 3) AS picker_name,
              MAX(sl.scanned_at) AS picked_at,
              MAX(CASE WHEN sl.source_container_id IS NOT NULL THEN 1 ELSE 0 END) AS is_pick_label
       FROM scan_logs sl
       WHERE sl.task_id = ? AND COALESCE(sl.scan_purpose, 1) = 1
       GROUP BY sl.container_id
     ) pick ON pick.container_id = sbi.container_id
     WHERE sbi.task_id = ? AND sbi.bin_id = ?
     ORDER BY sbi.created_at DESC, sbi.id DESC`,
    [taskId, taskId, id],
  )

  const [pickRows] = await pool.query(
    `SELECT
       sl.item_id,
       sl.container_id,
       COALESCE(MAX(c.barcode), MAX(sl.barcode)) AS barcode,
       wti.product_id, wti.product_code, wti.product_name,
       wti.unit, wti.spec, wti.color, wti.article_number,
       COALESCE(SUM(sl.qty), 0) AS picked_qty,
       MAX(CASE WHEN sl.source_container_id IS NOT NULL THEN 1 ELSE 0 END) AS is_pick_label,
       MAX(sl.location_code) AS location_code,
       SUBSTRING_INDEX(GROUP_CONCAT(DISTINCT NULLIF(sl.operator_name, '') ORDER BY sl.scanned_at DESC SEPARATOR '、'), '、', 3) AS picker_name,
       MAX(sl.operator_id) AS picker_id,
       MAX(sl.scanned_at) AS picked_at
     FROM scan_logs sl
     INNER JOIN warehouse_task_items wti ON wti.id = sl.item_id AND wti.task_id = sl.task_id
     LEFT JOIN inventory_containers c ON c.id = sl.container_id
     WHERE sl.task_id = ?
       AND COALESCE(sl.scan_purpose, 1) = 1
     GROUP BY sl.item_id, sl.container_id,
              wti.product_id, wti.product_code, wti.product_name,
              wti.unit, wti.spec, wti.color, wti.article_number
     ORDER BY MAX(sl.scanned_at) DESC, sl.container_id ASC`,
    [taskId],
  )

  const orderItems = itemRows.map((r) => {
    const requiredQty = roundQty(Number(r.required_qty || 0))
    const pickedQty = roundQty(Number(r.picked_qty || 0))
    const sortedQty = roundQty(Number(r.sorted_qty || 0))
    return {
      itemId: Number(r.id),
      productId: Number(r.product_id),
      productCode: r.product_code,
      productName: r.product_name,
      unit: r.unit || '',
      articleNumber: r.article_number || null,
      spec: r.spec || null,
      color: r.color || null,
      requiredQty,
      pickedQty,
      sortedQty,
      checkedQty: roundQty(Number(r.checked_qty || 0)),
      unpickedQty: roundQty(Math.max(0, requiredQty - pickedQty)),
      pendingSortQty: roundQty(Math.max(0, pickedQty - sortedQty)),
    }
  })

  const sortedByContainer = new Map()
  const sbiSumByProduct = new Map()
  const sortedRecords = sbiRows.map((r) => {
    const containerId = r.container_id != null ? Number(r.container_id) : null
    const productId = Number(r.product_id)
    const qty = roundQty(Number(r.qty || 0))
    if (containerId != null) {
      sortedByContainer.set(containerId, roundQty((sortedByContainer.get(containerId) || 0) + qty))
    }
    sbiSumByProduct.set(productId, roundQty((sbiSumByProduct.get(productId) || 0) + qty))
    return {
      id: Number(r.id),
      containerId,
      barcode: r.barcode || null,
      productId,
      productCode: r.product_code || '',
      productName: r.product_name || '',
      unit: r.unit || '',
      articleNumber: r.article_number || null,
      spec: r.spec || null,
      color: r.color || null,
      qty,
      isPickLabel: Boolean(Number(r.is_pick_label)),
      isLegacyProductSort: false,
      sorterId: r.sorter_id != null ? Number(r.sorter_id) : null,
      sorterName: r.sorter_name || null,
      pickerName: r.picker_name || null,
      sortedAt: r.sorted_at || null,
      pickedAt: r.picked_at || null,
    }
  })

  // 兼容旧商品码分拣路径（未写 sorting_bin_items，但已计入 wti.sorted_qty）
  const legacyRemainingByProduct = new Map()
  for (const item of orderItems) {
    const sbiQty = sbiSumByProduct.get(item.productId) || 0
    const legacyQty = roundQty(Math.max(0, item.sortedQty - sbiQty))
    if (legacyQty > 0) {
      legacyRemainingByProduct.set(item.productId, roundQty((legacyRemainingByProduct.get(item.productId) || 0) + legacyQty))
      sortedRecords.push({
        id: -item.itemId,
        containerId: null,
        barcode: null,
        productId: item.productId,
        productCode: item.productCode,
        productName: item.productName,
        unit: item.unit,
        articleNumber: item.articleNumber,
        spec: item.spec,
        color: item.color,
        qty: legacyQty,
        isPickLabel: false,
        isLegacyProductSort: true,
        sorterId: null,
        sorterName: null,
        pickerName: null,
        sortedAt: null,
        pickedAt: null,
      })
    }
  }

  const pendingSortRecords = []
  for (const r of pickRows) {
    const containerId = r.container_id != null ? Number(r.container_id) : null
    const productId = Number(r.product_id)
    const pickedQty = roundQty(Number(r.picked_qty || 0))
    const isPickLabel = Boolean(Number(r.is_pick_label))
    const containerSorted = containerId != null ? (sortedByContainer.get(containerId) || 0) : 0
    let unsortedQty = roundQty(Math.max(0, pickedQty - containerSorted))
    if (!isPickLabel && unsortedQty > 0) {
      const legacyLeft = legacyRemainingByProduct.get(productId) || 0
      if (legacyLeft > 0) {
        const deduct = Math.min(unsortedQty, legacyLeft)
        unsortedQty = roundQty(unsortedQty - deduct)
        legacyRemainingByProduct.set(productId, roundQty(legacyLeft - deduct))
      }
    }
    if (unsortedQty <= 0) continue
    pendingSortRecords.push({
      itemId: Number(r.item_id),
      containerId,
      barcode: r.barcode || null,
      productId,
      productCode: r.product_code || '',
      productName: r.product_name || '',
      unit: r.unit || '',
      articleNumber: r.article_number || null,
      spec: r.spec || null,
      color: r.color || null,
      qty: unsortedQty,
      isPickLabel,
      locationCode: r.location_code || null,
      pickerId: r.picker_id != null ? Number(r.picker_id) : null,
      pickerName: r.picker_name || '未记录',
      pickedAt: r.picked_at || null,
    })
  }

  const totalRequired = roundQty(orderItems.reduce((s, i) => s + i.requiredQty, 0))
  const totalPicked = roundQty(orderItems.reduce((s, i) => s + i.pickedQty, 0))
  const totalSorted = roundQty(orderItems.reduce((s, i) => s + i.sortedQty, 0))

  return {
    bin,
    task: {
      id: Number(taskRow.id),
      taskNo: taskRow.task_no,
      taskType: taskRow.task_type || 'sale_out',
      saleOrderId: taskRow.sale_order_id != null ? Number(taskRow.sale_order_id) : null,
      saleOrderNo: taskRow.sale_order_no || null,
      customerName: taskRow.customer_name || null,
      warehouseId: Number(taskRow.warehouse_id),
      warehouseName: taskRow.warehouse_name || bin.warehouseName || null,
      status: Number(taskRow.status),
      statusName: WT_STATUS_NAME[taskRow.status] ?? String(taskRow.status),
      priority: Number(taskRow.priority || 2),
      remark: taskRow.remark || null,
      createdAt: taskRow.created_at,
    },
    summary: {
      totalRequired,
      totalPicked,
      totalSorted,
      totalPendingSort: roundQty(Math.max(0, totalPicked - totalSorted)),
      totalUnpicked: roundQty(Math.max(0, totalRequired - totalPicked)),
    },
    orderItems,
    sortedRecords,
    pendingSortRecords,
  }
}

module.exports = {
  scanProduct,
  getBinDetail,
  findAll, findAllWarehouses, create, batchCreate, update, remove,
  assignToTask, releaseByTask, forceRelease, checkCapacityWarning,
}
