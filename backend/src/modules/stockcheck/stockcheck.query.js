const { pool } = require('../../config/db')
const AppError = require('../../utils/AppError')
const { scopeFilter, assertInScope } = require('../../utils/warehouseScope')
const { normalizePagination } = require('../../utils/pagination')
const { roundQty } = require('../../utils/unitConversion')
const { computeFormalScansVersion, itemVersion, locationVersion, locationGeneration, reviewVersion } = require('./stockcheck.versions')
const { locationScope, countEvidence } = require('./stockcheck.scope')

const STATUS = { 0:'草稿', 1:'进行中', 2:'已完成', 3:'已取消', 4:'待审批', 5:'待落账' }
const fmt = r => ({ id:r.id, checkNo:r.check_no, warehouseId:r.warehouse_id, warehouseName:r.warehouse_name, checkType:r.check_type!=null?Number(r.check_type):1, scopeType:r.scope_type||null, scopeValue:r.scope_value||null, sourceType:r.source_type||'manual', status:Number(r.status), statusName:STATUS[Number(r.status)]||'进行中', remark:r.remark, operatorId:r.operator_id, operatorName:r.operator_name, approvalRequestedAt:r.approval_requested_at||null, approvedByName:r.approved_by_name||null, approvedAt:r.approved_at||null, rejectReason:r.reject_reason||null, createdAt:r.created_at })

function narrowWarehouseScope(scopeWarehouseIds, requestedWarehouseId) {
  if (requestedWarehouseId == null || requestedWarehouseId === '') return scopeWarehouseIds
  const id = Number(requestedWarehouseId)
  if (!Number.isSafeInteger(id) || id <= 0) return []
  if (scopeWarehouseIds === null || scopeWarehouseIds === undefined) return [id]
  if (Array.isArray(scopeWarehouseIds)) return scopeWarehouseIds.map(Number).includes(id) ? [id] : []
  return []
}

async function findAll({ page=1, pageSize=20, keyword='', status=null, warehouseId=null, scopeWarehouseIds=null }) {
  const { page: currentPage, pageSize: ps, offset } = normalizePagination({ page, pageSize }), like=`%${keyword}%`
  const hasStatus = status !== null && status !== undefined && status !== '' && Number.isFinite(Number(status))
  let cond=hasStatus?'AND status=?':''
  const effectiveScope = narrowWarehouseScope(scopeWarehouseIds, warehouseId)
  const scope = scopeFilter(effectiveScope, 'warehouse_id')
  const scopeParams = []
  if (scope.sql) { cond += scope.sql; scopeParams.push(...scope.params) }
  const base=hasStatus?[like,like,Number(status),...scopeParams]:[like,like,...scopeParams]
  const extra=[...base,ps,offset]
  const cntExtra=base
  const [rows] = await pool.query(`SELECT * FROM inventory_checks WHERE deleted_at IS NULL AND (check_no LIKE ? OR warehouse_name LIKE ?) ${cond} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,extra)
  const [[{total}]] = await pool.query(`SELECT COUNT(*) AS total FROM inventory_checks WHERE deleted_at IS NULL AND (check_no LIKE ? OR warehouse_name LIKE ?) ${cond}`,cntExtra)
  return { list:rows.map(fmt), pagination: { page: currentPage, pageSize: ps, total } }
}

async function findById(id, scopeWarehouseIds = null) {
  const [rows] = await pool.query('SELECT * FROM inventory_checks WHERE id=? AND deleted_at IS NULL',[id])
  if(!rows[0]) throw new AppError('盘点单不存在',404)
  assertInScope(scopeWarehouseIds, rows[0].warehouse_id, '盘点单')
  const check = fmt(rows[0])
  // 历史坏单仍可查看。作业接口严格拒绝无效清单。
  let scopeLocationIds = []
  try { scopeLocationIds = locationScope(rows[0]) } catch (error) {
    if (error.code !== 'STOCKCHECK_SCOPE_INVALID') throw error
  }
  if (scopeLocationIds.length) {
    const [locRows] = await pool.query(
      `SELECT id, code, name FROM warehouse_locations WHERE warehouse_id=? AND id IN (?) AND deleted_at IS NULL ORDER BY code ASC`,
      [rows[0].warehouse_id, scopeLocationIds],
    )
    check.scopeLocations = locRows.map((l) => ({ id: Number(l.id), code: l.code, name: l.name || null }))
  } else {
    check.scopeLocations = []
  }
  const [items] = await pool.query(
    `SELECT ici.*, p.article_number, p.spec, p.color,
            (SELECT COUNT(*) FROM inventory_check_item_containers s WHERE s.check_item_id = ici.id) AS scanned_container_count,
            (SELECT COUNT(*) FROM inventory_check_item_containers s WHERE s.check_item_id = ici.id AND s.location_mismatch = 1) AS mismatch_count
       FROM inventory_check_items ici
       JOIN product_items p ON p.id = ici.product_id
       WHERE ici.check_id=? ORDER BY ici.id ASC`, [id])
  check.items = items.map(r=>({ id:r.id, productId:r.product_id, productCode:r.product_code, productName:r.product_name, unit:r.unit, articleNumber:r.article_number||null, spec:r.spec||null, color:r.color||null, bookQty:Number(r.book_qty), actualQty:r.actual_qty!=null?Number(r.actual_qty):null, diffQty:r.diff_qty!=null?Number(r.diff_qty):null,
    // 标记是否已有现场盘点依据。所有明细在电脑上均只读。
    scanDriven: Number(r.scanned_container_count) > 0 || (r.count_scope_json != null && !countEvidence(r)?.baseline),
    scannedContainerCount: Number(r.scanned_container_count),
    mismatchCount: Number(r.mismatch_count || 0),
  }))
  const [mismatchRows] = await pool.query(
    `SELECT s.id, s.check_item_id, s.container_id, s.barcode, s.counted_qty,
            sl.id AS scanned_location_id, el.id AS expected_location_id, s.scanned_by_name, s.created_at,
            ici.product_id, ici.product_code, ici.product_name, ici.unit,
            sl.code AS scanned_location_code,
            el.code AS expected_location_code
       FROM inventory_check_item_containers s
       JOIN inventory_check_items ici ON ici.id = s.check_item_id
       LEFT JOIN warehouse_locations sl ON sl.id = s.scanned_location_id AND sl.warehouse_id = ?
       LEFT JOIN warehouse_locations el ON el.id = s.expected_location_id AND el.warehouse_id = ?
      WHERE ici.check_id = ? AND s.location_mismatch = 1
      ORDER BY s.id ASC`,
    [rows[0].warehouse_id, rows[0].warehouse_id, id],
  )
  check.mismatchRecords = mismatchRows.map((m) => ({
    id: Number(m.id),
    checkItemId: Number(m.check_item_id),
    containerId: Number(m.container_id),
    barcode: m.barcode,
    productId: Number(m.product_id),
    productCode: m.product_code,
    productName: m.product_name,
    unit: m.unit || '',
    countedQty: Number(m.counted_qty),
    expectedLocationId: m.expected_location_id != null ? Number(m.expected_location_id) : null,
    expectedLocationCode: m.expected_location_code || null,
    scannedLocationId: m.scanned_location_id != null ? Number(m.scanned_location_id) : null,
    scannedLocationCode: m.scanned_location_code || null,
    scannedByName: m.scanned_by_name || null,
    createdAt: m.created_at,
  }))
  return check
}

/** PDA 扫码盘点任务池：盘点中、待审批和待落账的任务及其扫码进度（受仓库数据范围约束） */
async function listPendingScanChecks(scopeWarehouseIds = null) {
  const scope = scopeFilter(scopeWarehouseIds, 'ic.warehouse_id')
  // LEFT JOIN（不是 JOIN）：没有明细的空单（历史遗留数据）也必须出现在列表里，
  // 否则 PDA 上永远看不见、ERP 里又卡在「进行中」，无人能收口
  //（2026-09-17 验收 ISSUE-009）。
  // 注意：SQL 文本里不要写 `--` 行内注释——后面若跟全角标点 MySQL 不认为它是注释，
  // 直接 ER_PARSE_ERROR（本轮就踩过一次）。
  const [rows] = await pool.query(
    `SELECT ic.id, ic.check_no, ic.warehouse_id, ic.warehouse_name, ic.status,
            ic.check_type, ic.scope_type, ic.scope_value, ic.source_type,
            ic.operator_name, ic.remark, ic.approved_by_name, ic.approved_at, ic.reject_reason, ic.created_at,
            COUNT(ici.id) AS itemCount,
            COALESCE(SUM(CASE WHEN ici.id IS NOT NULL AND ici.actual_qty IS NULL THEN 1 ELSE 0 END), 0) AS pendingCount,
            COALESCE(SUM(ici.book_qty), 0) AS totalBookQty,
            MIN(ici.product_name) AS firstProductName
       FROM inventory_checks ic
       LEFT JOIN inventory_check_items ici ON ici.check_id = ic.id
      WHERE ic.status IN (1, 4, 5) AND ic.deleted_at IS NULL${scope.sql}
      GROUP BY ic.id, ic.check_no, ic.warehouse_id, ic.warehouse_name, ic.status,
               ic.check_type, ic.scope_type, ic.scope_value, ic.source_type,
               ic.operator_name, ic.remark, ic.approved_by_name, ic.approved_at, ic.reject_reason, ic.created_at
      ORDER BY CASE WHEN ic.status = 5 THEN 0 ELSE 1 END ASC, ic.created_at ASC`,
    scope.params,
  )
  return rows.map(r => ({
    id: Number(r.id), checkNo: r.check_no,
    warehouseId: Number(r.warehouse_id), warehouseName: r.warehouse_name,
    status: Number(r.status),
    statusName: STATUS[Number(r.status)] || '进行中',
    checkType: Number(r.check_type || 1),
    scopeType: r.scope_type || null,
    scopeValue: r.scope_value || null,
    sourceType: r.source_type || 'manual',
    operatorName: r.operator_name || null,
    remark: r.remark || null,
    approvedByName: r.approved_by_name || null,
    approvedAt: r.approved_at || null,
    rejectReason: r.reject_reason || null,
    createdAt: r.created_at,
    itemCount: Number(r.itemCount),
    pendingCount: Number(r.pendingCount),
    totalBookQty: roundQty(Number(r.totalBookQty || 0)),
    firstProductName: r.firstProductName || null,
  }))
}

// 原始行只参与正式版本校验。展示时仅使用已与本仓库位匹配的 ID 和编码。
function formatScan(r) {
  const hiddenLocation = r.scanned_location_id != null && r.visible_scanned_id == null
  const isLooseBox = Number(r.container_type) === 2 || /^B/i.test(String(r.barcode || ''))
  return {
    formalVersion: computeFormalScansVersion([r]),
    containerId: Number(r.container_id),
    barcode: r.barcode,
    containerBookQty: r.container_book_qty == null ? null : Number(r.container_book_qty),
    countedQty: Number(r.counted_qty),
    individual: Number(r.individual) === 1,
    containerKind: isLooseBox ? 'plastic_box' : 'inventory',
    containerLocationId: hiddenLocation || r.container_location_id == null ? null : Number(r.container_location_id),
    locationCode: hiddenLocation ? null : (r.location_code || null),
    scannedLocationId: r.visible_scanned_id == null ? null : Number(r.visible_scanned_id),
    scannedLocationCode: r.scanned_location_code || null,
    expectedLocationId: r.visible_expected_id == null ? null : Number(r.visible_expected_id),
    expectedLocationCode: r.expected_location_code || null,
    locationMismatch: Number(r.location_mismatch) === 1,
  }
}

/** PDA 扫码盘点作业页：该单明细行 + 各行账面容器数 / 已扫容器数 / 已扫明细（供断点续扫回显） */
async function getScanItems(id, scopeWarehouseIds = null) {
  // 锁箱状态、账面统计和逐箱清单必须取自同一时刻。隔离级别仅用于这次只读事务。
  const conn = await pool.getConnection()
  let reusable = true
  try {
    await conn.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ')
    await conn.query('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY')
    const detail = await readScanItems(conn, id, scopeWarehouseIds)
    await conn.commit()
    return detail
  } catch (error) {
    try { await conn.rollback() } catch { reusable = false; conn.destroy() }
    throw error
  } finally {
    if (reusable) conn.release()
  }
}

async function readScanItems(conn, id, scopeWarehouseIds) {
  const [[check]] = await conn.query(
    `SELECT id, check_no, warehouse_id, warehouse_name, status,
            check_type, scope_type, scope_value, scope_location_ids_json, source_type, remark, approval_requested_at
       FROM inventory_checks WHERE id=? AND deleted_at IS NULL`,
    [id],
  )
  if (!check) throw new AppError('盘点单不存在', 404)
  assertInScope(scopeWarehouseIds, check.warehouse_id, '盘点单')
  const explicitLocationIds = locationScope(check)
  const locFilter = explicitLocationIds.length ? 'AND c.location_id IN (?)' : ''
  const locArgs = explicitLocationIds.length ? [explicitLocationIds] : []
  const [items] = await conn.query(
    `SELECT ici.id, ici.product_id, ici.product_code, ici.product_name, ici.unit, ici.book_qty, ici.actual_qty, ici.count_scope_json,
            p.article_number, p.spec, p.color,
            (SELECT COUNT(*) FROM inventory_containers c
              WHERE c.product_id = ici.product_id AND c.warehouse_id = ? AND c.status = 1 AND c.remaining_qty > 0 AND c.deleted_at IS NULL AND c.locked_by_task_id IS NULL ${locFilter}) AS book_container_count,
            (SELECT COUNT(*) FROM inventory_containers c
              WHERE c.product_id = ici.product_id AND c.warehouse_id = ? AND c.status = 1 AND c.remaining_qty > 0 AND c.container_type = 2 AND c.deleted_at IS NULL AND c.locked_by_task_id IS NULL ${locFilter}) AS book_loose_box_count,
            EXISTS(SELECT 1 FROM inventory_containers c
              WHERE c.product_id = ici.product_id AND c.warehouse_id = ? AND c.status = 1 AND c.remaining_qty > 0 AND c.deleted_at IS NULL AND c.locked_by_task_id IS NOT NULL ${locFilter}) AS has_locked,
            (SELECT COUNT(*) FROM inventory_check_item_containers s WHERE s.check_item_id = ici.id) AS scanned_container_count
       FROM inventory_check_items ici
       LEFT JOIN product_items p ON p.id = ici.product_id
      WHERE ici.check_id = ? ORDER BY ici.id ASC`,
    [check.warehouse_id, ...locArgs, check.warehouse_id, ...locArgs, check.warehouse_id, ...locArgs, id],
  )
  const itemIds = items.map(i => i.id)
  const productIds = [...new Set(items.map(i => Number(i.product_id)).filter(n => n > 0))]
  const scansByItem = new Map()
  const surplusByItem = new Map()
  const locationsByProduct = new Map()
  let mismatchCount = 0
  if (itemIds.length) {
    const [surplusRows] = await conn.query(
      `SELECT id, check_item_id, product_id, location_id, location_code, qty, container_id, barcode, print_job_id, label_confirmed_at, remark
         FROM inventory_check_surplus_entries
        WHERE check_item_id IN (?) ORDER BY id ASC`,
      [itemIds],
    )
    for (const s of surplusRows) {
      const k = Number(s.check_item_id)
      if (!surplusByItem.has(k)) surplusByItem.set(k, [])
      surplusByItem.get(k).push({
        id: Number(s.id),
        locationId: Number(s.location_id),
        locationCode: s.location_code || '',
        qty: roundQty(Number(s.qty)),
        containerId: Number(s.container_id),
        barcode: s.barcode,
        printJobId: s.print_job_id != null ? Number(s.print_job_id) : null,
        labelConfirmedAt: s.label_confirmed_at || null,
        remark: s.remark || null,
      })
    }
    const [scanRows] = await conn.query(
      `SELECT s.check_item_id, s.container_id, s.barcode, s.counted_qty,
              s.scanned_location_id, s.expected_location_id, s.location_mismatch,
              c.container_type, loc.id AS container_location_id,
              sl.id AS visible_scanned_id, el.id AS visible_expected_id,
              loc.code AS location_code,
              sl.code AS scanned_location_code,
              el.code AS expected_location_code,
              CASE WHEN c.warehouse_id = ? AND c.status = 1 AND c.deleted_at IS NULL AND c.locked_by_task_id IS NULL ${locFilter}
                   THEN c.remaining_qty END AS container_book_qty,
              (c.container_type = 1 AND c.initial_qty = 1) AS individual
         FROM inventory_check_item_containers s
         LEFT JOIN inventory_containers c ON c.id = s.container_id
         LEFT JOIN warehouse_locations loc ON loc.id = c.location_id AND loc.warehouse_id = c.warehouse_id AND loc.warehouse_id = ?
         LEFT JOIN warehouse_locations sl ON sl.id = s.scanned_location_id AND sl.warehouse_id = ?
         LEFT JOIN warehouse_locations el ON el.id = s.expected_location_id AND el.warehouse_id = ?
        WHERE s.check_item_id IN (?) ORDER BY s.id ASC`,
      [check.warehouse_id, ...locArgs, check.warehouse_id, check.warehouse_id, check.warehouse_id, itemIds],
    )
    for (const r of scanRows) {
      const k = Number(r.check_item_id)
      if (!scansByItem.has(k)) scansByItem.set(k, [])
      if (Number(r.location_mismatch) === 1) mismatchCount += 1
      scansByItem.get(k).push(r)
    }
  }
  const expectedContainersByLoc = new Map()
  const derivedLocMap = new Map()
  const locatedCount = new Map()
  const lockedLocations = new Set()
  if (productIds.length) {
    if (items.some(item => Number(item.has_locked))) {
      // 只返回受阻库位，不把锁箱条码和余量放入可盘清单。避免只有锁箱的库位被误认为空位。
      const [blocked] = await conn.query(
        `SELECT DISTINCT c.location_id FROM inventory_containers c
          WHERE c.product_id IN (?) AND c.warehouse_id=? AND c.location_id IS NOT NULL
            AND c.status=1 AND c.remaining_qty>0 AND c.deleted_at IS NULL AND c.locked_by_task_id IS NOT NULL
            ${locFilter}`,
        [productIds, check.warehouse_id, ...locArgs],
      )
      for (const row of blocked) lockedLocations.add(Number(row.location_id))
    }
    const [locRows] = await conn.query(
      `SELECT c.id AS container_id, c.barcode, c.product_id, c.remaining_qty,
              c.container_type, c.initial_qty, c.location_id,
              p.code AS product_code, p.name AS product_name, p.unit,
              loc.code AS location_code, loc.name AS location_name
         FROM inventory_containers c
         INNER JOIN warehouse_locations loc ON loc.id = c.location_id AND loc.warehouse_id = c.warehouse_id
         INNER JOIN product_items p ON p.id = c.product_id
        WHERE c.product_id IN (?)
          AND c.warehouse_id = ?
          AND c.status = 1
          AND c.deleted_at IS NULL
          AND c.locked_by_task_id IS NULL
          AND c.remaining_qty > 0
          ${locFilter}
        ORDER BY loc.code ASC, c.id ASC`,
      [productIds, check.warehouse_id, ...locArgs],
    )
    for (const r of locRows) {
      const pid = Number(r.product_id)
      locatedCount.set(pid, (locatedCount.get(pid) ?? 0) + 1)
      if (!locationsByProduct.has(pid)) locationsByProduct.set(pid, [])
      if (r.location_code && !locationsByProduct.get(pid).includes(r.location_code)) {
        locationsByProduct.get(pid).push(r.location_code)
      }
      const lid = Number(r.location_id)
      if (!derivedLocMap.has(lid)) {
        derivedLocMap.set(lid, { id: lid, code: r.location_code, name: r.location_name || null })
      }
      if (!expectedContainersByLoc.has(lid)) expectedContainersByLoc.set(lid, [])
      const isLooseBox = Number(r.container_type) === 2 || /^B/i.test(String(r.barcode || ''))
      expectedContainersByLoc.get(lid).push({
        containerId: Number(r.container_id),
        barcode: r.barcode,
        productId: pid,
        productCode: r.product_code,
        productName: r.product_name,
        unit: r.unit || '',
        remainingQty: Number(r.remaining_qty),
        individual: Number(r.container_type) === 1 && Number(r.initial_qty) === 1,
        containerKind: isLooseBox ? 'plastic_box' : 'inventory',
      })
    }
  }

  // 原来没有账面箱的库位也可能出现串位实扫，接班时必须能读到它的正式版本。
  const byLocation = new Map()
  const locations = explicitLocationIds.length ? new Map() : derivedLocMap
  for (const scans of scansByItem.values()) {
    for (const scan of scans) {
      const id = Number(scan.scanned_location_id ?? scan.container_location_id)
      if (!id) continue
      if (!byLocation.has(id)) byLocation.set(id, [])
      byLocation.get(id).push(scan)
    }
  }
  const missingIds = explicitLocationIds.length ? explicitLocationIds
    : [...new Set([...byLocation.keys(), ...lockedLocations])].filter(id => !locations.has(id))
  if (missingIds.length) {
    const [locRows] = await conn.query(
      `SELECT id, code, name FROM warehouse_locations WHERE warehouse_id=? AND id IN (?) AND deleted_at IS NULL ${explicitLocationIds.length ? 'AND status=1' : ''} ORDER BY code ASC`,
      [check.warehouse_id, missingIds],
    )
    for (const l of locRows) locations.set(Number(l.id), { id: Number(l.id), code: l.code, name: l.name || null })
    if (explicitLocationIds.length && locations.size !== explicitLocationIds.length) {
      throw new AppError('盘点库位已变更，请在 PDA 取消本单后，由电脑重新下发任务', 409, 'STOCKCHECK_SCOPE_INVALID')
    }
  }
  const byProduct = new Map(items.map(it => [Number(it.product_id), it]))
  const generation = locationGeneration(items)
  const scannedIds = new Set([...scansByItem.values()].flatMap(rows => rows.map(r => Number(r.container_id))))
  const scopeLocations = [...locations.values()].map(l => {
    const expectedContainers = expectedContainersByLoc.get(l.id) || []
    const expectedItems = [...new Set(expectedContainers.map(c => byProduct.get(c.productId)))]
    const hasLockedContainers = lockedLocations.has(l.id) || expectedItems.some(item => Number(item.has_locked))
    const counted = !hasLockedContainers && expectedItems.length
      ? expectedContainers.every(box => scannedIds.has(box.containerId) || countEvidence(byProduct.get(box.productId))?.locations.includes(l.id))
      : undefined
    const formalVersion = hasLockedContainers ? 'locked'
      : locationVersion(expectedItems, l.id, byLocation.get(l.id) || [], generation)
    return { ...l, formalVersion, counted, hasLockedContainers, expectedContainers }
  })

  return {
    id: Number(check.id), checkNo: check.check_no,
    warehouseId: Number(check.warehouse_id), warehouseName: check.warehouse_name, status: Number(check.status),
    checkType: Number(check.check_type || 1),
    scopeType: check.scope_type || null,
    scopeValue: check.scope_value || null,
    sourceType: check.source_type || 'manual',
    remark: check.remark || null,
    mismatchCount,
    scopeLocations,
    supportsSurplusReceipts: true,
    reviewVersion: Number(check.status) === 4 ? reviewVersion(check, items, scansByItem) : undefined,
    emptyLocationVersion: computeFormalScansVersion([], [], generation),
    items: items.map(r => {
      const itemScans = scansByItem.get(Number(r.id)) || []
      return {
        id: Number(r.id), productId: Number(r.product_id), productCode: r.product_code, productName: r.product_name,
        articleNumber: r.article_number || null,
        spec: r.spec || null,
        color: r.color || null,
        unit: r.unit, bookQty: roundQty(Number(r.book_qty)),
        actualQty: r.actual_qty != null ? roundQty(Number(r.actual_qty)) : null,
        bookContainerCount: Number(r.book_container_count),
        bookLooseBoxCount: Number(r.book_loose_box_count || 0),
        scannedContainerCount: Number(r.scanned_container_count),
        hasLockedContainers: Boolean(Number(r.has_locked)),
        hasUnlocatedContainers: Number(r.book_container_count) > (locatedCount.get(Number(r.product_id)) || 0),
        // 只回显本单当前可见的位置，0 表示未登记库位的原箱已按商品核对。
        countedLocationIds: (countEvidence(r)?.locations ?? []).filter(id => id === 0 || locations.has(id)),
        formalVersion: Number(r.has_locked) ? 'locked' : itemVersion(r, itemScans),
        locations: locationsByProduct.get(Number(r.product_id)) || [],
        scans: itemScans.map(formatScan),
        surplusEntries: surplusByItem.get(Number(r.id)) || [],
      }
    }),
  }
}

module.exports = { findAll, findById, listPendingScanChecks, getScanItems }
