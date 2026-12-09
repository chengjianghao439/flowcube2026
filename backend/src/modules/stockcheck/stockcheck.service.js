const { pool } = require('../../config/db')
const AppError = require('../../utils/AppError')
const { MOVE_TYPE, writeInventoryLog } = require('../../engine/inventoryEngine')
const { assertStockcheckLossSupported, adjustContainersForStockcheck, SOURCE_TYPE, CONTAINER_STATUS, lockStockDimension, syncStockFromContainers, isInvalidatedOldContainer } = require('../../engine/containerEngine')
const { generateDailyCode } = require('../../utils/codeGenerator')
const { lockStatusRow, compareAndSetStatus } = require('../../utils/statusTransition')
const { beginCreationOperationRequest, beginResourceOperationRequest, completeOperationRequest } = require('../../utils/operationRequest')
const { assertStatusAction } = require('../../constants/documentStatusRules')
const { scopeFilter, assertInScope } = require('../../utils/warehouseScope')
const { normalizePagination } = require('../../utils/pagination')
const { assertQtyPrecision, assertQtyPrecisionWith, loadQtyPolicies } = require('../../utils/qtyPrecision')  // 商品级数量精度开关（迁移 254）
const { roundQty } = require('../../utils/unitConversion')
const logger = require('../../utils/logger')
const getEnqueueQtyChangedContainerLabels = () => require('../print-jobs/print-jobs.service').enqueueQtyChangedContainerLabels

const STATUS = { 0:'草稿', 1:'进行中', 2:'已完成', 3:'已取消' }
const fmt = r => ({ id:r.id, checkNo:r.check_no, warehouseId:r.warehouse_id, warehouseName:r.warehouse_name, checkType:r.check_type!=null?Number(r.check_type):1, scopeType:r.scope_type||null, scopeValue:r.scope_value||null, sourceType:r.source_type||'manual', status:Number(r.status), statusName:STATUS[Number(r.status)]||'进行中', remark:r.remark, operatorId:r.operator_id, operatorName:r.operator_name, createdAt:r.created_at })

const genNo = conn => generateDailyCode(conn, 'SC', 'inventory_checks', 'check_no')

function assertValidActualQty(actualQty) {
  const normalized = Number(actualQty)
  if (!Number.isFinite(normalized) || normalized < 0) {
    throw new AppError('实盘数量必须为大于或等于 0 的数字', 400)
  }
  return normalized
}

/**
 * 盘点账面口径统一入口：
 * - 只统计 ACTIVE 容器（与主库存事实层一致）
 * - 明确排除待上架/空容器/作废容器，避免生成第二套库存口径
 */
async function listBookStocksFromActiveContainers(conn, warehouseId, productIds = null) {
  const hasFilter = Array.isArray(productIds) && productIds.length > 0
  const [rows] = await conn.query(
    `SELECT
        c.product_id,
        COALESCE(SUM(c.remaining_qty), 0) AS quantity,
        p.code AS product_code,
        p.name AS product_name,
        p.unit,
        p.article_number,
        p.spec,
        p.color
     FROM inventory_containers c
     JOIN product_items p ON c.product_id = p.id
     WHERE c.warehouse_id = ?
       AND c.status = ?
       AND c.deleted_at IS NULL
       AND p.deleted_at IS NULL
       ${hasFilter ? `AND c.product_id IN (${productIds.map(() => '?').join(',')})` : ''}
     GROUP BY c.product_id, p.code, p.name, p.unit
     HAVING COALESCE(SUM(c.remaining_qty), 0) > 0`,
    hasFilter ? [warehouseId, CONTAINER_STATUS.ACTIVE, ...productIds] : [warehouseId, CONTAINER_STATUS.ACTIVE],
  )
  return rows
}

function narrowWarehouseScope(scopeWarehouseIds, requestedWarehouseId) {
  if (requestedWarehouseId == null || requestedWarehouseId === '') return scopeWarehouseIds
  const id = Number(requestedWarehouseId)
  if (!Number.isSafeInteger(id) || id <= 0) return []
  if (scopeWarehouseIds === null || scopeWarehouseIds === undefined) return [id]
  if (Array.isArray(scopeWarehouseIds)) return scopeWarehouseIds.map(Number).includes(id) ? [id] : []
  return []
}

async function findAll({ page=1, pageSize=20, keyword='', status=null, warehouseId=null, scopeWarehouseIds=null }) {
  const { pageSize: ps, offset } = normalizePagination({ page, pageSize }), like=`%${keyword}%`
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
  return { list:rows.map(fmt), pagination:{page,pageSize:ps,total} }
}

function parseScopeLocationIds(raw) {
  if (!raw) return []
  let arr = raw
  if (typeof raw === 'string') {
    try { arr = JSON.parse(raw) } catch { return [] }
  }
  if (!Array.isArray(arr)) return []
  return [...new Set(arr.map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))]
}

function formatLocationScopeValue(codes) {
  if (!codes.length) return null
  if (codes.length <= 3) return codes.join('、').slice(0, 64)
  return `${codes.slice(0, 2).join('、')} 等 ${codes.length} 个库位`.slice(0, 64)
}

async function findById(id, scopeWarehouseIds = null) {
  const [rows] = await pool.query('SELECT * FROM inventory_checks WHERE id=? AND deleted_at IS NULL',[id])
  if(!rows[0]) throw new AppError('盘点单不存在',404)
  assertInScope(scopeWarehouseIds, rows[0].warehouse_id, '盘点单')
  const check = fmt(rows[0])
  const scopeLocationIds = parseScopeLocationIds(rows[0].scope_location_ids_json)
  if (scopeLocationIds.length) {
    const [locRows] = await pool.query(
      `SELECT id, code, name FROM warehouse_locations WHERE id IN (${scopeLocationIds.map(() => '?').join(',')}) AND deleted_at IS NULL ORDER BY code ASC`,
      scopeLocationIds,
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
    // PDA 扫码盘点（文档13 §4.3）：有扫码记录的行实盘数由扫码集派生，ERP 手填锁定
    scanDriven: Number(r.scanned_container_count) > 0,
    scannedContainerCount: Number(r.scanned_container_count),
    mismatchCount: Number(r.mismatch_count || 0),
  }))
  const [mismatchRows] = await pool.query(
    `SELECT s.id, s.check_item_id, s.container_id, s.barcode, s.counted_qty,
            s.scanned_location_id, s.expected_location_id, s.scanned_by_name, s.created_at,
            ici.product_id, ici.product_code, ici.product_name, ici.unit,
            sl.code AS scanned_location_code,
            el.code AS expected_location_code
       FROM inventory_check_item_containers s
       JOIN inventory_check_items ici ON ici.id = s.check_item_id
       LEFT JOIN warehouse_locations sl ON sl.id = s.scanned_location_id
       LEFT JOIN warehouse_locations el ON el.id = s.expected_location_id
      WHERE ici.check_id = ? AND s.location_mismatch = 1
      ORDER BY s.id ASC`,
    [id],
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

/** PDA 扫码盘点任务池：进行中的盘点单 + 各行填写进度（受仓库数据范围约束） */
async function listPendingScanChecks(scopeWarehouseIds = null) {
  const scope = scopeFilter(scopeWarehouseIds, 'ic.warehouse_id')
  // LEFT JOIN（不是 JOIN）：没有明细的空单（历史遗留数据）也必须出现在列表里，
  // 否则 PDA 上永远看不见、ERP 里又卡在「进行中」，无人能收口
  //（2026-09-17 验收 ISSUE-009）。
  // 注意：SQL 文本里不要写 `--` 行内注释——后面若跟全角标点 MySQL 不认为它是注释，
  // 直接 ER_PARSE_ERROR（本轮就踩过一次）。
  const [rows] = await pool.query(
    `SELECT ic.id, ic.check_no, ic.warehouse_id, ic.warehouse_name,
            ic.check_type, ic.scope_type, ic.scope_value, ic.source_type,
            ic.operator_name, ic.remark, ic.created_at,
            COUNT(ici.id) AS itemCount,
            COALESCE(SUM(CASE WHEN ici.id IS NOT NULL AND ici.actual_qty IS NULL THEN 1 ELSE 0 END), 0) AS pendingCount,
            COALESCE(SUM(ici.book_qty), 0) AS totalBookQty,
            MIN(ici.product_name) AS firstProductName
       FROM inventory_checks ic
       LEFT JOIN inventory_check_items ici ON ici.check_id = ic.id
      WHERE ic.status = 1 AND ic.deleted_at IS NULL${scope.sql}
      GROUP BY ic.id, ic.check_no, ic.warehouse_id, ic.warehouse_name,
               ic.check_type, ic.scope_type, ic.scope_value, ic.source_type,
               ic.operator_name, ic.remark, ic.created_at
      ORDER BY ic.created_at ASC`,
    scope.params,
  )
  return rows.map(r => ({
    id: Number(r.id), checkNo: r.check_no,
    warehouseId: Number(r.warehouse_id), warehouseName: r.warehouse_name,
    checkType: Number(r.check_type || 1),
    scopeType: r.scope_type || null,
    scopeValue: r.scope_value || null,
    sourceType: r.source_type || 'manual',
    operatorName: r.operator_name || null,
    remark: r.remark || null,
    createdAt: r.created_at,
    itemCount: Number(r.itemCount),
    pendingCount: Number(r.pendingCount),
    totalBookQty: roundQty(Number(r.totalBookQty || 0)),
    firstProductName: r.firstProductName || null,
  }))
}

/** PDA 扫码盘点作业页：该单明细行 + 各行账面容器数 / 已扫容器数 / 已扫明细（供断点续扫回显） */
async function getScanItems(id, scopeWarehouseIds = null) {
  const [[check]] = await pool.query(
    `SELECT id, check_no, warehouse_id, warehouse_name, status,
            check_type, scope_type, scope_value, scope_location_ids_json, source_type, remark
       FROM inventory_checks WHERE id=? AND deleted_at IS NULL`,
    [id],
  )
  if (!check) throw new AppError('盘点单不存在', 404)
  assertInScope(scopeWarehouseIds, check.warehouse_id, '盘点单')
  const [items] = await pool.query(
    `SELECT ici.id, ici.product_id, ici.product_code, ici.product_name, ici.unit, ici.book_qty, ici.actual_qty,
            p.article_number, p.spec, p.color,
            (SELECT COUNT(*) FROM inventory_containers c
              WHERE c.product_id = ici.product_id AND c.warehouse_id = ? AND c.status = 1 AND c.remaining_qty > 0 AND c.deleted_at IS NULL AND c.locked_by_task_id IS NULL) AS book_container_count,
            (SELECT COUNT(*) FROM inventory_containers c
              WHERE c.product_id = ici.product_id AND c.warehouse_id = ? AND c.status = 1 AND c.remaining_qty > 0 AND c.container_type = 2 AND c.deleted_at IS NULL AND c.locked_by_task_id IS NULL) AS book_loose_box_count,
            (SELECT COUNT(*) FROM inventory_check_item_containers s WHERE s.check_item_id = ici.id) AS scanned_container_count
       FROM inventory_check_items ici
       LEFT JOIN product_items p ON p.id = ici.product_id
      WHERE ici.check_id = ? ORDER BY ici.id ASC`,
    [check.warehouse_id, check.warehouse_id, id],
  )
  const itemIds = items.map(i => i.id)
  const productIds = [...new Set(items.map(i => Number(i.product_id)).filter(n => n > 0))]
  const scansByItem = new Map()
  const locationsByProduct = new Map()
  let mismatchCount = 0
  if (itemIds.length) {
    const [scanRows] = await pool.query(
      `SELECT s.check_item_id, s.container_id, s.barcode, s.counted_qty,
              s.scanned_location_id, s.expected_location_id, s.location_mismatch,
              c.container_type,
              loc.code AS location_code,
              sl.code AS scanned_location_code,
              el.code AS expected_location_code,
              CASE WHEN c.warehouse_id = ? AND c.status = 1 AND c.deleted_at IS NULL AND c.locked_by_task_id IS NULL
                   THEN c.remaining_qty END AS container_book_qty,
              (c.container_type = 1 AND c.initial_qty = 1) AS individual
         FROM inventory_check_item_containers s
         LEFT JOIN inventory_containers c ON c.id = s.container_id
         LEFT JOIN warehouse_locations loc ON loc.id = c.location_id
         LEFT JOIN warehouse_locations sl ON sl.id = s.scanned_location_id
         LEFT JOIN warehouse_locations el ON el.id = s.expected_location_id
        WHERE s.check_item_id IN (?) ORDER BY s.id ASC`,
      [check.warehouse_id, itemIds],
    )
    for (const r of scanRows) {
      const k = Number(r.check_item_id)
      if (!scansByItem.has(k)) scansByItem.set(k, [])
      const isLooseBox = Number(r.container_type) === 2 || /^B/i.test(String(r.barcode || ''))
      const isMismatch = Number(r.location_mismatch) === 1
      if (isMismatch) mismatchCount += 1
      scansByItem.get(k).push({
        containerId: Number(r.container_id),
        barcode: r.barcode,
        containerBookQty: r.container_book_qty == null ? null : Number(r.container_book_qty),
        countedQty: Number(r.counted_qty),
        individual: Number(r.individual) === 1,
        containerKind: isLooseBox ? 'plastic_box' : 'inventory',
        locationCode: r.location_code || null,
        scannedLocationId: r.scanned_location_id != null ? Number(r.scanned_location_id) : null,
        scannedLocationCode: r.scanned_location_code || null,
        expectedLocationId: r.expected_location_id != null ? Number(r.expected_location_id) : null,
        expectedLocationCode: r.expected_location_code || null,
        locationMismatch: isMismatch,
      })
    }
  }
  const explicitLocationIds = parseScopeLocationIds(check.scope_location_ids_json)
  const expectedContainersByLoc = new Map()
  const derivedLocMap = new Map()
  if (productIds.length) {
    const [locRows] = await pool.query(
      `SELECT c.id AS container_id, c.barcode, c.product_id, c.remaining_qty,
              c.container_type, c.initial_qty, c.location_id,
              p.code AS product_code, p.name AS product_name, p.unit,
              loc.code AS location_code, loc.name AS location_name
         FROM inventory_containers c
         INNER JOIN warehouse_locations loc ON loc.id = c.location_id
         INNER JOIN product_items p ON p.id = c.product_id
        WHERE c.product_id IN (?)
          AND c.warehouse_id = ?
          AND c.status = 1
          AND c.deleted_at IS NULL
          AND c.locked_by_task_id IS NULL
          AND c.remaining_qty > 0
        ORDER BY loc.code ASC, c.id ASC`,
      [productIds, check.warehouse_id],
    )
    for (const r of locRows) {
      const pid = Number(r.product_id)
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

  let scopeLocations = []
  if (explicitLocationIds.length) {
    const [locRows] = await pool.query(
      `SELECT id, code, name FROM warehouse_locations WHERE id IN (${explicitLocationIds.map(() => '?').join(',')}) AND deleted_at IS NULL ORDER BY code ASC`,
      explicitLocationIds,
    )
    scopeLocations = locRows.map((l) => ({
      id: Number(l.id),
      code: l.code,
      name: l.name || null,
      expectedContainers: expectedContainersByLoc.get(Number(l.id)) || [],
    }))
  } else {
    scopeLocations = [...derivedLocMap.values()].map((l) => ({
      ...l,
      expectedContainers: expectedContainersByLoc.get(l.id) || [],
    }))
  }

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
    items: items.map(r => ({
      id: Number(r.id), productId: Number(r.product_id), productCode: r.product_code, productName: r.product_name,
      articleNumber: r.article_number || null,
      spec: r.spec || null,
      color: r.color || null,
      unit: r.unit, bookQty: roundQty(Number(r.book_qty)),
      actualQty: r.actual_qty != null ? roundQty(Number(r.actual_qty)) : null,
      bookContainerCount: Number(r.book_container_count),
      bookLooseBoxCount: Number(r.book_loose_box_count || 0),
      scannedContainerCount: Number(r.scanned_container_count),
      locations: locationsByProduct.get(Number(r.product_id)) || [],
      scans: scansByItem.get(Number(r.id)) || [],
    })),
  }
}

/**
 * 保存某明细行的现场扫码容器集（PDA 扫完一次性提交，**整行替换语义**——天然幂等，断网重扫直接覆盖）。
 * 实盘数 = 各容器实盘数之和（派生，非手填）。
 *
 * 校验（宁可当场拒，不让现场扫完整仓才发现）：
 *  - 条码必须是「本行商品 × 本仓 × 在库(ACTIVE)」的容器，否则是别处的货/已失效的码，拒收让现场核实；
 *  - 个体容器（一件一码）实盘恒为 1，不接受填数；
 *  - 数量容器实盘须 ≥0 且不得多于账面剩余——盘盈不是仓库现场能决策的事，走 ERP 手工调整；
 *  - 同一条码本批重复 → 拒。
 */
async function saveItemContainerScans(id, itemId, scans, operator, scopeWarehouseIds = null, requestKey = null, pdaWarehouseId = null) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const checkRow = await lockStatusRow(conn, { table:'inventory_checks', id, columns:'id, warehouse_id, status', entityName:'盘点单' })
    assertInScope(scopeWarehouseIds, checkRow.warehouse_id, '盘点单')
    if (pdaWarehouseId == null) throw new AppError('设备尚未绑定仓库，无法执行盘点扫码', 403, 'PDA_WAREHOUSE_REQUIRED')
    if (Number(pdaWarehouseId) !== Number(checkRow.warehouse_id)) throw new AppError('当前设备绑定仓库与盘点单仓库不一致', 403, 'PDA_WAREHOUSE_MISMATCH')
    // 幂等回执（2026-09-18 审计 [6] 残留）：盘点扫码此前**完全不写 operation_requests**，
    // 而 PDA 页面用 requestAction='stockcheck.scan' 查回执 → 断网重连必然 not_found，只能靠
    // resolveServerState 兜底。这里按 stockcheck.scan.<盘点单ID> 绑定单据（与 submit 同款写法），
    // 前端用基础 action 查时由 getScopedOperationRequestStatus 的 `<base>.%` 分支解析回执。
    const requestState = await beginResourceOperationRequest(conn, {
      requestKey,
      action: 'stockcheck.scan',
      userId: operator?.userId ?? null,
      resourceType: 'stockcheck',
      resourceId: id,
    })
    if (requestState.replay) {
      // 回放仍持有盘点头/回执行锁；归池不结束事务，必须先释放本次锁。
      await conn.rollback()
      return requestState.responseData
    }
    assertStatusAction('stockcheck', 'edit', checkRow.status)

    const [[item]] = await conn.query(
      'SELECT id, product_id, product_name, book_qty FROM inventory_check_items WHERE id=? AND check_id=? FOR UPDATE',
      [itemId, id],
    )
    if (!item) throw new AppError('盘点明细不存在', 404)

    const list = Array.isArray(scans) ? scans : []
    const seen = new Set()
    const normalized = []
    for (const raw of list) {
      const bc = String(raw?.barcode ?? '').trim()
      if (!bc) throw new AppError('存在空条码，请重新扫描', 400)
      if (seen.has(bc.toUpperCase())) throw new AppError(`条码 ${bc} 本批重复扫描`, 400, 'SCAN_DUP_IN_BATCH')
      seen.add(bc.toUpperCase())
      const scannedLocationId = raw?.scannedLocationId != null && Number.isSafeInteger(Number(raw.scannedLocationId)) && Number(raw.scannedLocationId) > 0
        ? Number(raw.scannedLocationId)
        : null
      normalized.push({ barcode: bc, countedQty: raw?.countedQty, scannedLocationId })
    }

    const containerByBarcode = new Map()
    if (normalized.length) {
      const [rows] = await conn.query(
        `SELECT id, barcode, remaining_qty, container_type, initial_qty, product_id, warehouse_id, location_id, status, locked_by_task_id
           FROM inventory_containers
          WHERE barcode IN (${normalized.map(() => '?').join(',')}) AND deleted_at IS NULL ORDER BY id FOR SHARE`,
        normalized.map(n => n.barcode),
      )
      for (const c of rows) containerByBarcode.set(String(c.barcode).toUpperCase(), c)
    }

    const rows = []
    for (const n of normalized) {
      const c = containerByBarcode.get(n.barcode.toUpperCase())
      if (!c || (typeof isInvalidatedOldContainer === 'function' && isInvalidatedOldContainer(c))) {
        throw new AppError(`条码 ${n.barcode} 无法识别（已拆箱、已出库或已作废），请核实实物`, 400, 'BARCODE_UNRECOGNIZED')
      }
      const full = c
      if (Number(full.product_id) !== Number(item.product_id)) {
        throw new AppError(`条码 ${n.barcode} 不是商品「${item.product_name}」的库存条码，请核实实物归属`, 400, 'SCAN_PRODUCT_MISMATCH')
      }
      if (Number(full.warehouse_id) !== Number(checkRow.warehouse_id) || Number(full.status) !== CONTAINER_STATUS.ACTIVE) {
        throw new AppError(`条码 ${n.barcode} 不是本仓在库条码（可能在其他仓库或已出库），请核实`, 400, 'SCAN_CONTAINER_NOT_IN_STOCK')
      }
      if (c.locked_by_task_id != null) throw new AppError('该库存条码正在拣货，不能录入盘点', 409, 'SCAN_CONTAINER_LOCKED')
      const individual = Number(c.container_type) === 1 && Number(c.initial_qty) === 1
      const isLooseBox = Number(c.container_type) === 2 || /^B/i.test(String(c.barcode || ''))
      let counted
      if (individual) {
        counted = 1   // 个体扫到即计 1，不接受填数
      } else {
        if (isLooseBox && (n.countedQty == null || n.countedQty === '')) {
          throw new AppError(`散件盒 ${n.barcode} 必须现场清点并输入实盘数量（空盒请填 0）`, 400, 'LOOSE_BOX_COUNT_REQUIRED')
        }
        counted = Number(n.countedQty)
        if (!Number.isFinite(counted) || counted < 0) {
          throw new AppError(
            isLooseBox
              ? `散件盒 ${n.barcode} 必须现场清点并输入有效的实盘数量`
              : `条码 ${n.barcode} 请填写该库存条码实盘数量`,
            400,
            isLooseBox ? 'LOOSE_BOX_COUNT_REQUIRED' : 'SCAN_COUNT_REQUIRED',
          )
        }
        if (counted > Number(c.remaining_qty) + 1e-9) {
          throw new AppError(`条码 ${n.barcode} 实盘 ${counted} 多于账面 ${Number(c.remaining_qty)}，请核实是否扫错；盘盈请走 ERP 手工调整`, 409, 'SCAN_OVER_COUNT')
        }
      }
      const expectedLocationId = c.location_id != null ? Number(c.location_id) : null
      const locationMismatch = n.scannedLocationId != null && expectedLocationId !== n.scannedLocationId ? 1 : 0
      rows.push({
        containerId: Number(c.id),
        barcode: n.barcode,
        countedQty: counted,
        scannedLocationId: n.scannedLocationId,
        expectedLocationId: n.scannedLocationId != null ? expectedLocationId : null,
        locationMismatch,
      })
    }

    await assertQtyPrecision(conn, rows.map(r => ({ productId: item.product_id, qty: r.countedQty, label: `条码 ${r.barcode} 实盘数量` })))
    await conn.query('DELETE FROM inventory_check_item_containers WHERE check_item_id=?', [itemId])
    if (rows.length) await conn.query(
      'INSERT INTO inventory_check_item_containers (check_item_id, container_id, barcode, counted_qty, scanned_location_id, expected_location_id, location_mismatch, scanned_by, scanned_by_name) VALUES ?',
      [rows.map(r => [itemId, r.containerId, r.barcode, r.countedQty, r.scannedLocationId, r.expectedLocationId, r.locationMismatch, operator?.userId ?? null, operator?.realName ?? null])],
    )
    // 实盘数 = 各容器实盘之和（派生）；一个都没扫 = 0（全行盘亏），与序列号盘点同语义
    const actualQty = rows.reduce((sum, r) => sum + r.countedQty, 0)
    await conn.query(
      'UPDATE inventory_check_items SET actual_qty=?, diff_qty=? WHERE id=?',
      [actualQty, actualQty - Number(item.book_qty), itemId],
    )
    const result = { itemId: Number(itemId), scannedContainers: rows.length, actualQty, bookQty: Number(item.book_qty), diffQty: actualQty - Number(item.book_qty) }
    await completeOperationRequest(conn, requestState, { data: result, message: '扫码结果已记录', resourceType: 'stockcheck', resourceId: id })
    await conn.commit()
    return result
  } catch (e) { await conn.rollback(); throw e }
  finally { conn.release() }
}

/**
 * PDA 按库位扫码盘点：操作员先扫库位码，再连续扫描该货架上的全部条码，系统自动归集到对应盘点商品行，
 * 并比对条码的系统库位与实际扫码库位，识别「串位货」落库供 ERP 展示处理。
 * 按库位替换语义：重扫同一库位会覆盖该库位此前记录，不影响其他库位已扫条码。
 */
async function saveLocationContainerScans(id, locationId, scans, operator, scopeWarehouseIds = null, requestKey = null, pdaWarehouseId = null) {
  const locId = Number(locationId)
  if (!Number.isSafeInteger(locId) || locId <= 0) throw new AppError('库位编号无效', 400)

  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const checkRow = await lockStatusRow(conn, { table: 'inventory_checks', id, columns: 'id, warehouse_id, status', entityName: '盘点单' })
    assertInScope(scopeWarehouseIds, checkRow.warehouse_id, '盘点单')
    if (pdaWarehouseId == null) throw new AppError('设备尚未绑定仓库，无法执行盘点扫码', 403, 'PDA_WAREHOUSE_REQUIRED')
    if (Number(pdaWarehouseId) !== Number(checkRow.warehouse_id)) throw new AppError('当前设备绑定仓库与盘点单仓库不一致', 403, 'PDA_WAREHOUSE_MISMATCH')

    const requestState = await beginResourceOperationRequest(conn, {
      requestKey,
      action: 'stockcheck.loc-scan',
      userId: operator?.userId ?? null,
      resourceType: 'stockcheck',
      resourceId: id,
    })
    if (requestState.replay) {
      await conn.rollback()
      return requestState.responseData
    }
    assertStatusAction('stockcheck', 'edit', checkRow.status)

    const [[loc]] = await conn.query(
      'SELECT id, code, name, warehouse_id FROM warehouse_locations WHERE id=? AND deleted_at IS NULL FOR SHARE',
      [locId],
    )
    if (!loc || Number(loc.warehouse_id) !== Number(checkRow.warehouse_id)) {
      throw new AppError('所选库位不存在或不属于当前盘点仓库', 400, 'STOCKCHECK_LOCATION_INVALID')
    }

    const [checkItems] = await conn.query(
      'SELECT id, product_id, product_code, product_name, unit, book_qty FROM inventory_check_items WHERE check_id=? ORDER BY id ASC FOR UPDATE',
      [id],
    )
    if (!checkItems.length) throw new AppError('该盘点单暂无盘点明细', 400)
    const itemByProductId = new Map(checkItems.map((it) => [Number(it.product_id), it]))
    const itemById = new Map(checkItems.map((it) => [Number(it.id), it]))
    const allItemIds = checkItems.map((it) => Number(it.id))

    const list = Array.isArray(scans) ? scans : []
    const seen = new Set()
    const normalized = []
    for (const raw of list) {
      const bc = String(raw?.barcode ?? '').trim()
      if (!bc) throw new AppError('存在空条码，请重新扫描', 400)
      if (seen.has(bc.toUpperCase())) throw new AppError(`条码 ${bc} 本批重复扫描`, 400, 'SCAN_DUP_IN_BATCH')
      seen.add(bc.toUpperCase())
      normalized.push({ barcode: bc, countedQty: raw?.countedQty })
    }

    const containerByBarcode = new Map()
    if (normalized.length) {
      const [cRows] = await conn.query(
        `SELECT c.id, c.barcode, c.remaining_qty, c.container_type, c.initial_qty,
                c.product_id, c.warehouse_id, c.location_id, c.status, c.locked_by_task_id,
                p.code AS product_code, p.name AS product_name,
                el.code AS expected_location_code
           FROM inventory_containers c
           LEFT JOIN product_items p ON p.id = c.product_id
           LEFT JOIN warehouse_locations el ON el.id = c.location_id
          WHERE c.barcode IN (${normalized.map(() => '?').join(',')}) AND c.deleted_at IS NULL
          ORDER BY c.id FOR SHARE`,
        normalized.map((n) => n.barcode),
      )
      for (const c of cRows) containerByBarcode.set(String(c.barcode).toUpperCase(), c)
    }

    // 查找本库位此前记录过哪些明细行，重扫后需一并重算这些行的实盘数
    const [prevRows] = await conn.query(
      'SELECT DISTINCT check_item_id FROM inventory_check_item_containers WHERE check_item_id IN (?) AND scanned_location_id = ?',
      [allItemIds, locId],
    )
    const affectedItemIds = new Set(prevRows.map((r) => Number(r.check_item_id)))

    const inScopeRows = []
    const mismatches = []
    const outOfScopeContainers = []

    for (const n of normalized) {
      const c = containerByBarcode.get(n.barcode.toUpperCase())
      if (!c || (typeof isInvalidatedOldContainer === 'function' && isInvalidatedOldContainer(c))) {
        throw new AppError(`条码 ${n.barcode} 无法识别（已拆箱、已出库或已作废），请核实实物`, 400, 'BARCODE_UNRECOGNIZED')
      }
      if (Number(c.warehouse_id) !== Number(checkRow.warehouse_id) || Number(c.status) !== CONTAINER_STATUS.ACTIVE) {
        throw new AppError(`条码 ${n.barcode} 不是本仓在库条码（可能在其他仓库或已出库），请核实`, 400, 'SCAN_CONTAINER_NOT_IN_STOCK')
      }
      if (c.locked_by_task_id != null) {
        throw new AppError(`条码 ${n.barcode} 正在拣货占用中，不能录入盘点`, 409, 'SCAN_CONTAINER_LOCKED')
      }

      const expectedLocationId = c.location_id != null ? Number(c.location_id) : null
      const isMismatch = expectedLocationId !== locId
      const targetItem = itemByProductId.get(Number(c.product_id))

      if (!targetItem) {
        outOfScopeContainers.push({
          containerId: Number(c.id),
          barcode: c.barcode,
          productId: Number(c.product_id),
          productCode: c.product_code || '',
          productName: c.product_name || '',
          expectedLocationCode: c.expected_location_code || null,
          locationMismatch: isMismatch,
        })
        continue
      }

      const individual = Number(c.container_type) === 1 && Number(c.initial_qty) === 1
      const isLooseBox = Number(c.container_type) === 2 || /^B/i.test(String(c.barcode || ''))
      let counted
      if (individual) {
        counted = 1
      } else {
        if (isLooseBox && (n.countedQty == null || n.countedQty === '')) {
          throw new AppError(`散件盒 ${n.barcode} 必须现场清点并输入实盘数量（空盒请填 0）`, 400, 'LOOSE_BOX_COUNT_REQUIRED')
        }
        counted = Number(n.countedQty)
        if (!Number.isFinite(counted) || counted < 0) {
          throw new AppError(
            isLooseBox
              ? `散件盒 ${n.barcode} 必须现场清点并输入有效的实盘数量`
              : `条码 ${n.barcode} 请填写有效的实盘数量`,
            400,
            isLooseBox ? 'LOOSE_BOX_COUNT_REQUIRED' : 'SCAN_COUNT_REQUIRED',
          )
        }
        if (counted > Number(c.remaining_qty) + 1e-9) {
          throw new AppError(`条码 ${n.barcode} 实盘 ${counted} 多于账面 ${Number(c.remaining_qty)}，请核实是否扫错；盘盈请走 ERP 手工调整`, 409, 'SCAN_OVER_COUNT')
        }
      }

      affectedItemIds.add(Number(targetItem.id))
      inScopeRows.push({
        checkItemId: Number(targetItem.id),
        productId: Number(targetItem.product_id),
        containerId: Number(c.id),
        barcode: c.barcode,
        countedQty: counted,
        scannedLocationId: locId,
        expectedLocationId,
        locationMismatch: isMismatch ? 1 : 0,
      })
      if (isMismatch) {
        mismatches.push({
          barcode: c.barcode,
          productCode: targetItem.product_code,
          productName: targetItem.product_name,
          expectedLocationCode: c.expected_location_code || null,
          scannedLocationCode: loc.code,
          countedQty: counted,
        })
      }
    }

    if (inScopeRows.length) {
      await assertQtyPrecision(conn, inScopeRows.map((r) => ({
        productId: r.productId,
        qty: r.countedQty,
        label: `条码 ${r.barcode} 实盘数量`,
      })))
    }

    // 1) 清空本库位此前记录的扫码行
    await conn.query(
      'DELETE FROM inventory_check_item_containers WHERE check_item_id IN (?) AND scanned_location_id = ?',
      [allItemIds, locId],
    )
    // 2) 若本次扫到的条码此前在同盘点单其他库位被扫过，先移除旧记录避免同条码重复累计
    if (inScopeRows.length) {
      const containerIds = inScopeRows.map((r) => r.containerId)
      const [movedPrev] = await conn.query(
        'SELECT DISTINCT check_item_id FROM inventory_check_item_containers WHERE check_item_id IN (?) AND container_id IN (?)',
        [allItemIds, containerIds],
      )
      for (const r of movedPrev) affectedItemIds.add(Number(r.check_item_id))
      await conn.query(
        'DELETE FROM inventory_check_item_containers WHERE check_item_id IN (?) AND container_id IN (?)',
        [allItemIds, containerIds],
      )
      await conn.query(
        `INSERT INTO inventory_check_item_containers
           (check_item_id, container_id, barcode, counted_qty, scanned_location_id, expected_location_id, location_mismatch, scanned_by, scanned_by_name)
         VALUES ?`,
        [inScopeRows.map((r) => [
          r.checkItemId,
          r.containerId,
          r.barcode,
          r.countedQty,
          r.scannedLocationId,
          r.expectedLocationId,
          r.locationMismatch,
          operator?.userId ?? null,
          operator?.realName ?? null,
        ])],
      )
    }

    // 3) 重算所有受影响商品行的实盘数与差异（如果本库位空扫且该库位有预期商品，也要把那些商品纳入已盘）
    const [expectedProdsAtLoc] = await conn.query(
      `SELECT DISTINCT product_id FROM inventory_containers
        WHERE warehouse_id = ? AND location_id = ? AND status = 1 AND remaining_qty > 0 AND deleted_at IS NULL AND locked_by_task_id IS NULL`,
      [checkRow.warehouse_id, locId],
    )
    for (const r of expectedProdsAtLoc) {
      const target = itemByProductId.get(Number(r.product_id))
      if (target) affectedItemIds.add(Number(target.id))
    }

    const affectedList = [...affectedItemIds]
    if (affectedList.length) {
      const [sumRows] = await conn.query(
        `SELECT check_item_id, COALESCE(SUM(counted_qty), 0) AS total_qty
           FROM inventory_check_item_containers
          WHERE check_item_id IN (?)
          GROUP BY check_item_id`,
        [affectedList],
      )
      const sumByItemId = new Map(sumRows.map((r) => [Number(r.check_item_id), roundQty(Number(r.total_qty))]))
      for (const itemId of affectedList) {
        const it = itemById.get(itemId)
        if (!it) continue
        const actualQty = sumByItemId.get(itemId) ?? 0
        await conn.query(
          'UPDATE inventory_check_items SET actual_qty=?, diff_qty=? WHERE id=?',
          [actualQty, roundQty(actualQty - Number(it.book_qty)), itemId],
        )
      }
    }

    const result = {
      locationId: locId,
      locationCode: loc.code,
      savedCount: inScopeRows.length,
      affectedItems: affectedList.length,
      mismatchCount: mismatches.length,
      mismatches,
      outOfScopeContainers,
    }
    await completeOperationRequest(conn, requestState, { data: result, message: '库位盘点结果已记录', resourceType: 'stockcheck', resourceId: id })
    await conn.commit()
    return result
  } catch (e) { await conn.rollback(); throw e }
  finally { conn.release() }
}

// 新建盘点单，自动拉取该仓库有库存的商品为盘点明细；异常审查转入时以 status=0（草稿）落库
async function create({ warehouseId, warehouseName, remark, operator, scopeWarehouseIds = null, checkType = 1, scopeType = null, scopeValue = null, productIds = null, locationIds = null, status = 1, sourceType = null, requestKey = null }, borrowedConnection = null) {
  assertInScope(scopeWarehouseIds, warehouseId, '盘点单')
  const type = Number(checkType) === 2 ? 2 : 1
  const initialStatus = Number(status) === 0 ? 0 : 1
  const isLocationScope = type === 2 && scopeType === 'location'
  const uniqueLocationIds = isLocationScope
    ? [...new Set((Array.isArray(locationIds) ? locationIds : []).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))]
    : []
  const resolvedSourceType = sourceType || (type === 2 && scopeType === 'abc' ? 'cycle' : 'manual')
  if (isLocationScope && !uniqueLocationIds.length) {
    throw new AppError('按库位抽盘至少需要选择一个库位', 400, 'STOCKCHECK_LOCATION_SCOPE_REQUIRED')
  }
  if (type === 2 && !isLocationScope && (!Array.isArray(productIds) || !productIds.length)) {
    throw new AppError('循环抽盘须选择有货商品', 400, 'STOCKCHECK_PRODUCT_SCOPE_REQUIRED')
  }
  const conn = borrowedConnection || await pool.getConnection()
  try {
    if (!borrowedConnection) {
      // The stock read after the product policy locks needs the latest committed data.
      await conn.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
      await conn.beginTransaction()
    }
    const requestState = requestKey ? await beginCreationOperationRequest(conn, {
      requestKey,
      action: 'stockcheck.create',
      userId: operator?.userId ?? null,
      payload: {
        warehouseId,
        checkType: type,
        scopeType: type === 2 ? scopeType : null,
        scopeValue: type === 2 ? scopeValue : null,
        productIds: type === 2 && !isLocationScope ? productIds : null,
        locationIds: isLocationScope ? uniqueLocationIds : null,
        status: initialStatus,
        sourceType: resolvedSourceType,
        remark: remark || null,
      },
    }) : null
    if (requestState?.replay) {
      if (!borrowedConnection) await conn.rollback()
      return requestState.responseData
    }

    let effectiveProductIds = productIds
    let effectiveScopeValue = type === 2 ? scopeValue : null
    let scopeLocationIdsJson = null
    if (isLocationScope) {
      const [locRows] = await conn.query(
        `SELECT id, code FROM warehouse_locations
          WHERE id IN (${uniqueLocationIds.map(() => '?').join(',')})
            AND warehouse_id = ? AND deleted_at IS NULL
          ORDER BY code ASC FOR SHARE`,
        [...uniqueLocationIds, warehouseId],
      )
      if (locRows.length !== uniqueLocationIds.length) {
        throw new AppError('存在无效或不属于所选仓库的库位，请重新选择', 400, 'STOCKCHECK_LOCATION_INVALID')
      }
      effectiveScopeValue = formatLocationScopeValue(locRows.map((l) => l.code))
      scopeLocationIdsJson = JSON.stringify(locRows.map((l) => Number(l.id)))
      const [prodOnLocs] = await conn.query(
        `SELECT DISTINCT product_id FROM inventory_containers
          WHERE warehouse_id = ?
            AND location_id IN (${uniqueLocationIds.map(() => '?').join(',')})
            AND status = ?
            AND remaining_qty > 0
            AND deleted_at IS NULL`,
        [warehouseId, ...uniqueLocationIds, CONTAINER_STATUS.ACTIVE],
      )
      effectiveProductIds = prodOnLocs.map((p) => Number(p.product_id))
      if (!effectiveProductIds.length) {
        throw new AppError('所选库位当前没有在库商品，无需创建盘点单', 400, 'STOCKCHECK_LOCATION_EMPTY')
      }
    }

    const checkNo = await genNo(conn)
    const [r] = await conn.query(
      `INSERT INTO inventory_checks (check_no,warehouse_id,warehouse_name,check_type,scope_type,scope_value,scope_location_ids_json,source_type,status,remark,operator_id,operator_name) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      [checkNo, warehouseId, warehouseName, type, type === 2 ? scopeType : null, effectiveScopeValue, scopeLocationIdsJson, resolvedSourceType, initialStatus, remark || null, operator.userId, operator.realName]
    )
    const checkId = r.insertId
    // 盘点账面数必须与主库存事实层一致：只统计 ACTIVE 容器，不信任全容器汇总。
    // 循环抽盘(type=2)只拉命中范围的商品；全盘(type=1)拉全仓（productIds 传 null）。
    const candidates = await listBookStocksFromActiveContainers(conn, warehouseId, type === 2 ? effectiveProductIds : null)
    const candidateIds = candidates.map(s => Number(s.product_id))
    const uniqueRequestedIds = type === 2 ? [...new Set(effectiveProductIds.map(Number).filter(n => n > 0))] : []
    const policyTargetIds = resolvedSourceType === 'shortage_review'
      ? [...new Set([...candidateIds, ...uniqueRequestedIds])]
      : candidateIds
    const policies = await loadQtyPolicies(conn, policyTargetIds)
    // Lock the discovered products in ascending order before reading the book
    // facts used by this check. Restrict the second read to those locked IDs;
    // stock for a newly appearing SKU belongs to a subsequent check.
    let stocks = candidateIds.length ? await listBookStocksFromActiveContainers(conn, warehouseId, candidateIds) : []
    if (resolvedSourceType === 'shortage_review' && uniqueRequestedIds.length) {
      const existingSet = new Set(stocks.map(s => Number(s.product_id)))
      const missingIds = uniqueRequestedIds.filter(pid => !existingSet.has(pid))
      if (missingIds.length) {
        const [prodRows] = await conn.query(
          `SELECT id AS product_id, code AS product_code, name AS product_name, unit
             FROM product_items
            WHERE id IN (${missingIds.map(() => '?').join(',')}) AND deleted_at IS NULL`,
          missingIds,
        )
        stocks = [
          ...stocks,
          ...prodRows.map(p => ({ ...p, quantity: 0 })),
        ]
      }
    }
    if (type === 2 && !stocks.length) throw new AppError('该抽盘范围内没有有货商品，无需盘点', 400)
    // 全盘(1) 同样不能建出 0 明细的空单：PDA 扫码盘点按明细 INNER JOIN 过滤，
    // 空单在 PDA 永远不出现，ERP 打开是空白表格，单据卡在「进行中」无人能收口
    //（2026-09-17 验收 ISSUE-009：开发库 SC20260917005 就是这样卡住的）。
    if (!stocks.length) throw new AppError('该仓库当前没有在库商品，无需创建盘点单', 400)
    for (const s of stocks) assertQtyPrecisionWith(policies.get(Number(s.product_id)), s.quantity, '盘点账面数量')
    if (stocks.length) {
      await conn.query(
        `INSERT INTO inventory_check_items (check_id,product_id,product_code,product_name,unit,book_qty) VALUES ?`,
        [stocks.map(s => [checkId, s.product_id, s.product_code, s.product_name, s.unit, s.quantity])],
      )
    }
    const result = { id: checkId, checkNo, status: initialStatus }
    if (requestState) {
      await completeOperationRequest(conn, requestState, {
        data: result,
        message: initialStatus === 0 ? '盘点草稿已创建' : '创建成功',
        resourceType: 'stockcheck',
        resourceId: checkId,
      })
    }
    if (!borrowedConnection) await conn.commit()
    return result
  } catch (error) {
    if (!borrowedConnection) await conn.rollback()
    throw error
  } finally {
    if (!borrowedConnection) conn.release()
  }
}

// 填写实盘数量
async function updateItems(id, items, scopeWarehouseIds = null) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const checkRow = await lockStatusRow(conn, { table: 'inventory_checks', id, columns: 'id, status, warehouse_id', entityName: '盘点单' })
    assertInScope(scopeWarehouseIds, checkRow.warehouse_id, '盘点单')
    assertStatusAction('stockcheck', 'edit', checkRow.status)
    const [itemRows] = await conn.query('SELECT * FROM inventory_check_items WHERE check_id=? ORDER BY id ASC', [id])
    const [scanRows] = await conn.query(
      `SELECT DISTINCT check_item_id FROM inventory_check_item_containers
        WHERE check_item_id IN (SELECT id FROM inventory_check_items WHERE check_id=?)`, [id])
    const scanDrivenIds = new Set(scanRows.map(r => Number(r.check_item_id)))
    // 「只能整数」的商品不得按小数盘盈/盘亏（迁移 254）；实盘数由用户填写，属录入类
    const qtyPolicies = await loadQtyPolicies(conn, itemRows.map(r => r.product_id))
    for(const item of items) {
      const row = itemRows.find(i => Number(i.id) === Number(item.id))
      // 该行已由 PDA 扫码盘点：实盘数以扫码集为准，手填会与之打架（文档13 §4.3）
      if (row && scanDrivenIds.has(Number(row.id))) {
        throw new AppError(`商品「${row.product_name}」已由 PDA 扫码盘点，实盘数以扫码为准，不能手工填写`, 400, 'SCAN_DRIVEN_ITEM')
      }
      const actualQty = assertValidActualQty(item.actualQty)
      if (row) assertQtyPrecisionWith(qtyPolicies.get(Number(row.product_id)), actualQty, '实盘数量')
      const bookQty = Number(row?.book_qty || 0)
      const diff = actualQty - bookQty
      await conn.query('UPDATE inventory_check_items SET actual_qty=?,diff_qty=? WHERE id=? AND check_id=?',[actualQty,diff,item.id,id])
    }
    await conn.commit()
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

/**
 * 读取单商品当前账面数（ACTIVE 容器合计，加行锁）。
 * 提交盘点前用它逐行核对：盘点单创建后若该商品发生过出入库，book_qty 已过期，
 * 按旧账面算的 diff 会把正常业务变动误记成盘盈/盘亏，必须拦截并要求重盘。
 */
async function getCurrentBookQty(conn, productId, warehouseId) {
  const [[{ qty }]] = await conn.query(
    `SELECT COALESCE(SUM(remaining_qty), 0) AS qty
     FROM inventory_containers
     WHERE product_id=? AND warehouse_id=? AND status=? AND deleted_at IS NULL
     FOR UPDATE`,
    [productId, warehouseId, CONTAINER_STATUS.ACTIVE],
  )
  return Number(qty)
}

/**
 * 批量读账面数（2026-08-22 性能）：盘点提交校验阶段此前逐行调 getCurrentBookQty
 * （每次 SUM ... FOR UPDATE 锁该商品全部 ACTIVE 容器），千级 SKU 全仓盘点 =
 * 千次串行往返。改为一次查询批量取回全部被盘商品的容器合计（FOR UPDATE 一次锁全），
 * 锁顺序不变（维度锁已先取），事务语义与逐行完全等价。
 */
async function getCurrentBookQties(conn, productWhPairs) {
  const pairs = [...new Set(productWhPairs.map(p => `${Number(p.productId)}:${Number(p.warehouseId)}`))]
  if (!pairs.length) return new Map()
  const values = pairs.map(p => p.split(':').map(Number))
  const placeholders = values.map(() => '(?,?)').join(',')
  const params = values.flat()
  const [rows] = await conn.query(
    `SELECT product_id, warehouse_id, COALESCE(SUM(remaining_qty), 0) AS qty
     FROM inventory_containers
     WHERE (product_id, warehouse_id) IN (${placeholders})
       AND status=? AND deleted_at IS NULL
     GROUP BY product_id, warehouse_id
     FOR UPDATE`,
    [...params, CONTAINER_STATUS.ACTIVE],
  )
  const map = new Map()
  for (const r of rows) map.set(`${Number(r.product_id)}:${Number(r.warehouse_id)}`, Number(r.qty))
  return map
}

// 提交盘点，批量调整库存
async function submit(id, operator, scopeWarehouseIds = null, requestKey = null) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const checkRow = await lockStatusRow(conn, { table: 'inventory_checks', id, entityName: '盘点单' })
    assertInScope(scopeWarehouseIds, checkRow.warehouse_id, '盘点单')
    // 幂等（2026-08-22 补）：盘点提交是多表写事务，连点两次/断网重试会重复入账
    const requestState = await beginResourceOperationRequest(conn, {
      requestKey,
      action: 'stockcheck.submit',
      userId: operator?.userId ?? null,
      // 与下方 completeOperationRequest 同一组 resourceType/resourceId，旧行兼容判断才有意义
      resourceType: 'stockcheck',
      resourceId: id,
    })
    if (requestState.replay) {
      await conn.rollback()
      return requestState.responseData
    }
    const rule = assertStatusAction('stockcheck', 'submit', checkRow.status)
    const [itemRows] = await conn.query(
      'SELECT * FROM inventory_check_items WHERE check_id=? ORDER BY id ASC', [id])
    const check = {
      id: Number(checkRow.id),
      checkNo: checkRow.check_no,
      warehouseId: Number(checkRow.warehouse_id),
      items: itemRows.map(r => ({
        id:r.id,
        productId:r.product_id,
        productName:r.product_name,
        unit:r.unit,
        bookQty:Number(r.book_qty),
        actualQty:r.actual_qty!=null?Number(r.actual_qty):null,
        diffQty:r.diff_qty!=null?Number(r.diff_qty):null,
      })),
    }
    const unfilled = check.items.filter(i=>i.actualQty===null)
    if(unfilled.length) throw new AppError(`还有 ${unfilled.length} 条明细未填写实盘数量`,400)
    check.items.forEach(item => { item.actualQty = assertValidActualQty(item.actualQty) })
    await assertQtyPrecision(conn, check.items.flatMap(item => [
      { productId:item.productId, qty:item.bookQty, label:'盘点账面数量' },
      { productId:item.productId, qty:item.actualQty, label:'盘点实盘数量' },
      { productId:item.productId, qty:item.diffQty, label:'盘点差异数量' },
    ]))

    // 统一加锁顺序：先按 product_id 升序对每个被盘商品取 inventory_stock 维度锁，再做账面
    // 漂移校验(getCurrentBookQty 会 FOR UPDATE 锁容器)与调整。否则本事务是「先容器后 stock」，
    // 与出库(moveStock)/上架(lockStockDimension)的「先 stock 后容器」相反，盘点提交与并发
    // 出库/上架会 ABBA 死锁（见 containerEngine.lockStockDimension 注释）。
    const lockProductIds = [...new Set(check.items.map(i => Number(i.productId)))].sort((a, b) => a - b)
    for (const productId of lockProductIds) {
      await lockStockDimension(conn, productId, check.warehouseId)
    }

    // 先整单校验再调整：任何一行账面已漂移都不动库存，把漂移行一次性列全，
    // 避免"调到一半才报错"给现场造成部分行已生效的错觉（事务虽会回滚，但报错要完整）。
    // 批量读账面（性能）：一次 FOR UPDATE 取回全部被盘商品容器合计，替代逐行查询。
    const bookQtyMap = await getCurrentBookQties(
      conn,
      check.items.map(i => ({ productId: i.productId, warehouseId: check.warehouseId })),
    )
    const staleLines = []
    for (const item of check.items) {
      const currentBookQty = bookQtyMap.get(`${item.productId}:${check.warehouseId}`) ?? 0
      if (currentBookQty !== item.bookQty) {
        staleLines.push(`「${item.productName}」账面 ${item.bookQty}→${currentBookQty}`)
      }
    }
    if (staleLines.length) {
      throw new AppError(
        `以下商品在盘点期间发生过出入库，账面数已变化，请刷新账面并重盘后再提交：${staleLines.join('；')}`,
        409,
      )
    }
    const scanLosses = new Map()
    for (const item of check.items) {
      // PDA 扫码盘点行（文档13 §4.3）：按容器精确对账——账面 ACTIVE 而现场没扫到的容器即盘亏
      // （精确扣这些容器，不走 FIFO：FIFO 会扣最早的容器，与"丢的是哪几只"对不上）；扫到但实盘
      // 少于账面剩余的按差额扣；实盘多于账面剩余在扫码时已拒，这里是漂移兜底（重扫后提交）。
      const [scanRows] = await conn.query(
        'SELECT container_id, barcode, counted_qty FROM inventory_check_item_containers WHERE check_item_id=? ORDER BY id ASC',
        [item.id],
      )
      if (scanRows.length) {
        const scannedMap = new Map(scanRows.map(r => [Number(r.container_id), Number(r.counted_qty)]))
        const scannedTotal = scanRows.reduce((sum, r) => sum + Number(r.counted_qty), 0)
        if (Math.abs(scannedTotal - item.actualQty) > 1e-9) {
          throw new AppError(`商品「${item.productName}」的实盘数(${item.actualQty})与扫码集合计(${scannedTotal})不一致，请重新扫描后提交`, 409, 'SCAN_COUNT_MISMATCH')
        }
        // 必须与 deductFromContainers 同口径排除「已被拣货任务锁定」的容器（审计 P0-1）：
        // 这些货物理上已在料箱/分拣区，盘点员在货架上永远扫不到，一旦纳入账面集合就会被
        // 当作「本次未扫到」→ 整只清零并置 EMPTY。后果是双向的：缓存与容器合计被立即下调
        // （syncStockFromContainers），而持锁任务出库时 deductFromTaskLockedContainers 又找不到
        // 可用锁定容器 → 400 永久卡在待出库，货就在料箱里系统却拒绝出库，现场无自解路径。
        // 非扫码（差异）路径走 adjustContainersForStockcheck → deductFromContainers，本身已带
        // 该条件；这里补齐扫码路径，使两条盘亏口径一致。
        const [bookContainers] = await conn.query(
          `SELECT id, barcode, remaining_qty, container_type FROM inventory_containers
            WHERE product_id=? AND warehouse_id=? AND status=? AND deleted_at IS NULL
              AND locked_by_task_id IS NULL
            ORDER BY id ASC FOR UPDATE`,
          [item.productId, check.warehouseId, CONTAINER_STATUS.ACTIVE],
        )
        // 被跳过的锁定容器留痕，便于事后解释「实盘低于账面」时差额去了哪里。
        // 这里只记日志、不写 inventory_logs：本次并未对它们做任何库存变动。
        const [[lockedRow]] = await conn.query(
          `SELECT COUNT(*) AS n, COALESCE(SUM(remaining_qty),0) AS qty FROM inventory_containers
            WHERE product_id=? AND warehouse_id=? AND status=? AND deleted_at IS NULL
              AND locked_by_task_id IS NOT NULL`,
          [item.productId, check.warehouseId, CONTAINER_STATUS.ACTIVE],
        )
        if (Number(lockedRow.n) > 0) {
          logger.warn('盘点扫码跳过已被拣货任务锁定的容器', {
            checkId: check.id,
            checkNo: check.checkNo,
            productId: item.productId,
            warehouseId: check.warehouseId,
            lockedContainers: Number(lockedRow.n),
            lockedQty: Number(lockedRow.qty),
          }, 'StockcheckScanGuard')
        }
        const eligible = new Set(bookContainers.map(c => Number(c.id)))
        if (scanRows.some(scan => !eligible.has(Number(scan.container_id)))) {
          throw new AppError('已扫库存条码归属或拣货状态已变化，请重新盘点', 409, 'SCAN_CONTAINER_CHANGED')
        }
        const losses = []
        for (const bc of bookContainers) {
          const counted = scannedMap.get(Number(bc.id)) ?? 0   // 没扫到 = 这只不在现场 = 全亏
          const remaining = Number(bc.remaining_qty)
          if (counted > remaining + 1e-9) {
            throw new AppError(`条码 ${bc.barcode} 实盘 ${counted} 多于账面 ${remaining}（盘点期间可能发生过移动），请刷新该行重扫`, 409, 'SCAN_OVER_COUNT')
          }
          if (remaining - counted > 1e-9) {
            losses.push({
              id: Number(bc.id),
              barcode: bc.barcode,
              containerType: Number(bc.container_type || 1),
              lose: remaining - counted,
              left: counted,
            })
          }
        }
        scanLosses.set(item.id, losses)
        const lossQty = losses.reduce((sum, loss) => sum + loss.lose, 0)
        if (lossQty > 0) await assertStockcheckLossSupported(conn, {
          productId: item.productId, warehouseId: check.warehouseId, lossQty, productName: item.productName,
        })
      } else if (item.diffQty < 0) {
        await assertStockcheckLossSupported(conn, {
          productId: item.productId, warehouseId: check.warehouseId, lossQty: -item.diffQty, productName: item.productName,
        })
      }
    }
    // 全部行预检通过后才写库存；扫码盘亏以未锁容器实际损失计量，不扣拣货中的货。
    for (const item of check.items) {
      if (scanLosses.has(item.id)) {
        const losses = scanLosses.get(item.id)
        if (!losses.length) continue
        const before = item.bookQty
        // 批量 UPDATE（2026-08-22 性能）：逐容器 UPDATE 改 CASE WHEN 一条语句，
        // 语义等价（remaining_qty 更新 + 0 时置 EMPTY）
        if (losses.length) {
          const states = losses.map(l => l.left === 0 ? CONTAINER_STATUS.EMPTY : CONTAINER_STATUS.ACTIVE)
          const params = []
          let updateSql = 'UPDATE inventory_containers SET remaining_qty = CASE id '
          losses.forEach((l) => { updateSql += 'WHEN ? THEN ? '; params.push(l.id, l.left) })
          updateSql += 'END, status = CASE id '
          losses.forEach((l, i) => { updateSql += 'WHEN ? THEN ? '; params.push(l.id, states[i]) })
          updateSql += 'END WHERE id IN ('
          params.push(...losses.map(l => l.id))
          updateSql += losses.map(() => '?').join(',') + ')'
          await conn.query(updateSql, params)
        }
        const after = await syncStockFromContainers(conn, item.productId, check.warehouseId)
        // 每只亏损容器一条流水：容器时间线能精确看到「这只少了多少」，而不是只有一行商品级总数
        for (const loss of losses) {
          await writeInventoryLog(conn, {
            moveType: MOVE_TYPE.STOCKCHECK,
            type: 2,
            productId: item.productId,
            warehouseId: check.warehouseId,
            quantity: loss.lose,
            beforeQty: before,
            afterQty: after,
            refType: 'stockcheck',
            refId: check.id,
            refNo: check.checkNo,
            containerId: loss.id,
            sourceType: SOURCE_TYPE.STOCKCHECK,
            sourceRefId: check.id,
            remark: `盘点盘亏 ${check.checkNo}：条码 ${loss.barcode} 账面少 ${loss.lose}${loss.left === 0 ? '（未扫到，整只计亏）' : ''}`,
            operatorId: operator.userId,
            operatorName: operator.realName,
          })
        }
        // 规则：散件盒以外的库存条码盘亏后若仍有余量，自动重打最新数量标签。
        await getEnqueueQtyChangedContainerLabels()({
          conn,
          warehouseId: check.warehouseId,
          createdBy: operator?.userId ?? null,
          containers: losses
            .filter((loss) => loss.left > 0)
            .map((loss) => ({
              containerId: loss.id,
              barcode: loss.barcode,
              containerType: loss.containerType,
              qty: loss.left,
              productName: item.productName,
              requestPurpose: 'reprint',
              jobUniqueKey: `stockcheck_loss_${check.id}_${loss.id}`,
            })),
        })
        continue
      }

      if (item.diffQty === 0) continue

      // 容器路径：盘盈创建新容器，盘亏 FIFO 扣减容器，同步刷新缓存
      const { before, after, createdContainerId, createdBarcode, createdQty, primaryDeductContainerId, deducted } = await adjustContainersForStockcheck(conn, {
        productId:    item.productId,
        productName:  item.productName,
        warehouseId:  check.warehouseId,
        diffQty:      item.diffQty,
        unit:         item.unit,
        sourceRefType: 'stockcheck',
        sourceRefId:  check.id,
        sourceRefNo:  check.checkNo,
        remark:       `盘点调整 ${check.checkNo}`,
      })

      // 规则：非散件盒盘盈新建或盘亏后留有余量，一律自动打印新数量标签。
      const labelTargets = []
      if (item.diffQty > 0 && createdContainerId && createdBarcode) {
        labelTargets.push({
          containerId: createdContainerId,
          barcode: createdBarcode,
          containerType: 1,
          qty: createdQty || item.diffQty,
          productName: item.productName,
          requestPurpose: 'initial',
          jobUniqueKey: `stockcheck_gain_${check.id}_${createdContainerId}`,
        })
      } else if (item.diffQty < 0 && Array.isArray(deducted)) {
        for (const d of deducted) {
          if (Number(d.remainingAfter) > 0) {
            labelTargets.push({
              containerId: d.containerId,
              barcode: d.barcode,
              containerType: d.containerType,
              qty: d.remainingAfter,
              productName: item.productName,
              requestPurpose: 'reprint',
              jobUniqueKey: `stockcheck_deduct_${check.id}_${d.containerId}`,
            })
          }
        }
      }
      if (labelTargets.length) {
        await getEnqueueQtyChangedContainerLabels()({
          conn,
          warehouseId: check.warehouseId,
          createdBy: operator?.userId ?? null,
          containers: labelTargets,
        })
      }

      const containerId = item.diffQty > 0 ? createdContainerId : primaryDeductContainerId

      // 写库存变动日志
      await writeInventoryLog(conn, {
        moveType: MOVE_TYPE.STOCKCHECK,
        type: item.diffQty > 0 ? 1 : 2,     // 盘盈=1(入库方向), 盘亏=2(出库方向)
        productId: item.productId,
        warehouseId: check.warehouseId,
        quantity: Math.abs(item.diffQty),
        beforeQty: before,
        afterQty: after,
        refType: 'stockcheck',
        refId: check.id,
        refNo: check.checkNo,
        containerId,
        sourceType: SOURCE_TYPE.STOCKCHECK,
        sourceRefId: check.id,
        remark: `盘点调整 ${check.checkNo}（差异 ${item.diffQty > 0 ? '+' : ''}${item.diffQty}）`,
        operatorId: operator.userId,
        operatorName: operator.realName,
      })
    }
    await compareAndSetStatus(conn, {
      table: 'inventory_checks',
      id,
      fromStatus: rule.from,
      toStatus: rule.to,
      entityName: '盘点单',
    })
    // 提交时刻固化盘点行不含税单位成本快照（供会计盘盈/盘亏凭证读取，防止历史凭证随均价漂移）
    await conn.query(
      `UPDATE inventory_check_items ici
       JOIN product_items p ON p.id = ici.product_id
       SET ici.unit_cost_snapshot = COALESCE(NULLIF(p.avg_cost, 0), NULLIF(p.cost_price, 0), 0)
       WHERE ici.check_id = ? AND ici.unit_cost_snapshot IS NULL`,
      [id],
    )
    // 循环盘覆盖游标：本单涉及商品刷新 last_counted_at（全盘/抽盘都写，统一游标）。同事务、不碰库存。
    for (const pid of lockProductIds) {
      await conn.query(
        `INSERT INTO inventory_count_coverage (warehouse_id,product_id,last_counted_at,last_check_id)
         VALUES (?,?,NOW(),?)
         ON DUPLICATE KEY UPDATE last_counted_at=NOW(), last_check_id=VALUES(last_check_id)`,
        [check.warehouseId, pid, id],
      )
    }
    await completeOperationRequest(conn, requestState, {
      data: { id: Number(id), checkNo: check.checkNo },
      message: '盘点已提交',
      resourceType: 'stockcheck',
      resourceId: Number(id),
    })
    await conn.commit()
    try {
      const { notifyFulfillment } = require('../fulfillment/fulfillment.refresh')
      for (const pid of lockProductIds) {
        notifyFulfillment('stock', `${pid}:${Number(check.warehouseId)}`)
      }
    } catch { /* 事务已提交，履约刷新异常不回滚盘点结果 */ }
  } catch(e){ await conn.rollback(); throw e }
  finally { conn.release() }
}

// 刷新单行账面数：盘点期间该商品发生过出入库时，把 book_qty 重置为当前账面，
// 并清空实盘/差异（实盘数是基于旧库存状态点的实物计数，账面变了必须重数）。
async function refreshItem(id, itemId, scopeWarehouseIds = null) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const checkRow = await lockStatusRow(conn, { table: 'inventory_checks', id, columns: 'id, warehouse_id, status', entityName: '盘点单' })
    assertInScope(scopeWarehouseIds, checkRow.warehouse_id, '盘点单')
    assertStatusAction('stockcheck', 'edit', checkRow.status)
    const [[item]] = await conn.query(
      'SELECT id, product_id, product_name FROM inventory_check_items WHERE id=? AND check_id=?',
      [itemId, id],
    )
    if (!item) throw new AppError('盘点明细不存在', 404)
    const currentBookQty = await getCurrentBookQty(conn, item.product_id, Number(checkRow.warehouse_id))
    await conn.query(
      'UPDATE inventory_check_items SET book_qty=?, actual_qty=NULL, diff_qty=NULL WHERE id=?',
      [currentBookQty, item.id],
    )
    // 账面变了说明期间有出入库，之前扫的那一轮已不可信，必须重扫
    await conn.query('DELETE FROM inventory_check_item_containers WHERE check_item_id=?', [item.id])
    await conn.commit()
    return { itemId: Number(item.id), productName: item.product_name, bookQty: currentBookQty }
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

// 确认下发草稿盘点单（0→1）：下发前按最新在库容器刷新账面数，随后出现在 PDA 扫码盘点池
async function confirmDraft(id, scopeWarehouseIds = null) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const checkRow = await lockStatusRow(conn, { table: 'inventory_checks', id, columns: 'id, status, warehouse_id', entityName: '盘点单' })
    assertInScope(scopeWarehouseIds, checkRow.warehouse_id, '盘点单')
    const rule = assertStatusAction('stockcheck', 'confirm', checkRow.status)
    const [items] = await conn.query(
      'SELECT id, product_id FROM inventory_check_items WHERE check_id=? ORDER BY id ASC FOR UPDATE',
      [id],
    )
    if (!items.length) throw new AppError('草稿盘点单没有商品明细，无法下发', 400)
    const bookMap = await getCurrentBookQties(
      conn,
      items.map(it => ({ productId: Number(it.product_id), warehouseId: Number(checkRow.warehouse_id) })),
    )
    const caseParts = []
    const caseParams = []
    const ids = []
    for (const it of items) {
      const bookQty = bookMap.get(`${Number(it.product_id)}:${Number(checkRow.warehouse_id)}`) ?? 0
      caseParts.push('WHEN ? THEN ?')
      caseParams.push(it.id, bookQty)
      ids.push(it.id)
    }
    if (ids.length) {
      await conn.query(
        `UPDATE inventory_check_items
            SET book_qty = CASE id ${caseParts.join(' ')} END,
                actual_qty = NULL,
                diff_qty = NULL
          WHERE id IN (${ids.map(() => '?').join(',')})`,
        [...caseParams, ...ids],
      )
    }
    await compareAndSetStatus(conn, {
      table: 'inventory_checks',
      id,
      fromStatus: rule.from,
      toStatus: rule.to,
      entityName: '盘点单',
    })
    await conn.commit()
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

// 草稿态移除单行商品
async function removeDraftItem(id, itemId, scopeWarehouseIds = null) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const checkRow = await lockStatusRow(conn, { table: 'inventory_checks', id, columns: 'id, status, warehouse_id', entityName: '盘点单' })
    assertInScope(scopeWarehouseIds, checkRow.warehouse_id, '盘点单')
    assertStatusAction('stockcheck', 'removeDraftItem', checkRow.status)
    const [[item]] = await conn.query(
      'SELECT id FROM inventory_check_items WHERE id=? AND check_id=? FOR UPDATE',
      [itemId, id],
    )
    if (!item) throw new AppError('盘点明细不存在', 404)
    await conn.query('DELETE FROM inventory_check_items WHERE id=?', [itemId])
    await conn.commit()
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

async function cancel(id, scopeWarehouseIds = null) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const checkRow = await lockStatusRow(conn, { table: 'inventory_checks', id, columns: 'id, status, warehouse_id', entityName: '盘点单' })
    assertInScope(scopeWarehouseIds, checkRow.warehouse_id, '盘点单')
    const rule = assertStatusAction('stockcheck', 'cancel', checkRow.status)
    await compareAndSetStatus(conn, {
      table: 'inventory_checks',
      id,
      fromStatus: rule.from,
      toStatus: rule.to,
      entityName: '盘点单',
    })
    await conn.commit()
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

module.exports = { findAll, findById, create, confirmDraft, removeDraftItem, updateItems, submit, refreshItem, cancel, listPendingScanChecks, getScanItems, saveItemContainerScans, saveLocationContainerScans }
