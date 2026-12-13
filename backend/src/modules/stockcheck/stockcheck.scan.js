const { pool } = require('../../config/db')
const AppError = require('../../utils/AppError')
const { CONTAINER_STATUS, isInvalidatedOldContainer } = require('../../engine/containerEngine')
const { lockStatusRow } = require('../../utils/statusTransition')
const { beginResourceOperationRequest, completeOperationRequest, failOperationRequest } = require('../../utils/operationRequest')
const { assertStatusAction } = require('../../constants/documentStatusRules')
const { assertInScope } = require('../../utils/warehouseScope')
const { assertQtyPrecision } = require('../../utils/qtyPrecision')
const { roundQty } = require('../../utils/unitConversion')
const { assertFormalVersion, countedAtLocation, computeFormalScansVersion, itemVersion, locationVersion, locationGeneration } = require('./stockcheck.versions')
const { lockLocationScope, assertLocationInScope, scopeLockedError, readCountBooks, recordCountScope, fullyCounted } = require('./stockcheck.scope')

// 原键重试需要可查询的终态。只保留已明确拒绝的版本冲突回执，任何业务写入都退回保存点。
async function rollbackScan(conn, state, error) {
  if (state?.enabled && !state.replay && ['FORMAL_SCANS_CHANGED', 'FORMAL_VERSION_REQUIRED'].includes(error.code)) {
    try {
      await conn.query('ROLLBACK TO SAVEPOINT before_scan')
      await failOperationRequest({ ...state, errorMessage: error.message, conn })
      await conn.commit()
      return
    } catch (failure) {
      await conn.rollback()
      throw failure
    }
  }
  await conn.rollback()
}

function assertWithinBookQty(barcode, countedQty, remainingQty) {
  // 旧客户端即使带了 confirmOverCount，也不能把额外实物计入原条码。
  if (countedQty > remainingQty + 1e-9) {
    throw new AppError(`条码 ${barcode} 实盘 ${countedQty} 多于账面 ${remainingQty}，请用「登记盘盈建标」记录多出的数量`, 409, 'SCAN_OVER_COUNT')
  }
}

// 库位可能在两次盘点之间改仓。新扫库位须有效，继承的现场证据也不能来自别的仓。
async function assertItemScanLocations(conn, warehouseId, rows, formalByContainer) {
  const inherited = new Set()
  const submitted = new Set()
  for (const row of rows) {
    if (row.scannedLocationId != null) {
      submitted.add(row.scannedLocationId)
    } else {
      const oldId = formalByContainer.get(row.containerId)?.scanned_location_id
      if (oldId != null) inherited.add(Number(oldId))
    }
  }
  const ids = [...new Set([...submitted, ...inherited])].sort((a, b) => a - b)
  if (!ids.length) return
  const [locations] = await conn.query(
    'SELECT id, deleted_at FROM warehouse_locations WHERE warehouse_id=? AND id IN (?) ORDER BY id FOR SHARE',
    [warehouseId, ids],
  )
  if (locations.length !== ids.length || locations.some(loc => loc.deleted_at != null && submitted.has(Number(loc.id)))) {
    throw new AppError('所选库位不存在或不属于当前盘点仓库，请按库位重新核对', 400, 'STOCKCHECK_LOCATION_INVALID')
  }
}

function resolveBoxScanAttribution(formal, countedQty, operator) {
  const formalMatchesQty = Boolean(
    formal && Math.abs(roundQty(Number(formal.counted_qty)) - roundQty(Number(countedQty))) <= 1e-6,
  )
  // 现场库位证据独立于实盘数量：按商品只更正实盘数（未重新扫库位）时，继续继承上一次已确认的现场库位、当时账面库位与串位事实
  const formalLocId = formal && formal.scanned_location_id != null ? Number(formal.scanned_location_id) : null
  const inheritedFormalLocation = formalLocId != null
  const inheritedExpectedLocationId = inheritedFormalLocation && formal.expected_location_id != null
    ? Number(formal.expected_location_id)
    : null
  const inheritedLocationMismatch = inheritedFormalLocation
    ? Number(formal.location_mismatch || 0)
    : null

  if (formalMatchesQty && (formal.scanned_by != null || formal.scanned_by_name)) {
    return {
      scannedBy: formal.scanned_by != null ? Number(formal.scanned_by) : null,
      scannedByName: formal.scanned_by_name || null,
      scannedLocationId: formalLocId,
      inheritedFormalLocation,
      expectedLocationId: inheritedExpectedLocationId,
      locationMismatch: inheritedLocationMismatch,
    }
  }
  return {
    scannedBy: operator?.userId ?? null,
    scannedByName: operator?.realName ?? null,
    scannedLocationId: formalLocId,
    inheritedFormalLocation,
    expectedLocationId: inheritedExpectedLocationId,
    locationMismatch: inheritedLocationMismatch,
  }
}

/**
 * 保存某明细行的现场扫码容器集（PDA 扫完一次性提交，**整行替换语义**，按原键回放，按打开时版本校验新提交）。
 * 实盘数 = 各容器实盘数之和（派生，非手填）。
 *
 * 校验（宁可当场拒，不让现场扫完整仓才发现）：
 *  - 条码必须是「本行商品 × 本仓 × 在库(ACTIVE)」的容器，否则是别处的货/已失效的码，拒收让现场核实；
 *  - 个体容器（一件一码）实盘恒为 1，不接受填数；
 *  - 数量容器实盘须 ≥0 且不得多于账面剩余，额外实物由 PDA 登记盘盈建标，随整单送审；
 *  - 同一条码本批重复 → 拒。
 */
async function saveItemContainerScans(id, itemId, scans, operator, scopeWarehouseIds = null, requestKey = null, pdaWarehouseId = null, expectedFormalVersion = null) {
  const conn = await pool.getConnection()
  let requestState
  try {
    await conn.beginTransaction()
    const checkRow = await lockStatusRow(conn, { table:'inventory_checks', id, entityName:'盘点单' })
    assertInScope(scopeWarehouseIds, checkRow.warehouse_id, '盘点单')
    if (pdaWarehouseId == null) throw new AppError('设备尚未绑定仓库，无法执行盘点扫码', 403, 'PDA_WAREHOUSE_REQUIRED')
    if (Number(pdaWarehouseId) !== Number(checkRow.warehouse_id)) throw new AppError('当前设备绑定仓库与盘点单仓库不一致', 403, 'PDA_WAREHOUSE_MISMATCH')
    // 保存按盘点单绑定请求键，PDA 断网后可按基础动作查回原结果。
    requestState = await beginResourceOperationRequest(conn, {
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
    if (requestState.enabled) await conn.query('SAVEPOINT before_scan')
    assertStatusAction('stockcheck', 'edit', checkRow.status)
    const scope = await lockLocationScope(conn, checkRow)

    const [[item]] = await conn.query(
      'SELECT id, product_id, product_name, book_qty, actual_qty, count_scope_json FROM inventory_check_items WHERE id=? AND check_id=? FOR UPDATE',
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
      const scannedLocationId = raw?.scannedLocationId == null ? null : Number(raw.scannedLocationId)
      if (scannedLocationId != null && (!Number.isSafeInteger(scannedLocationId) || scannedLocationId <= 0)) {
        throw new AppError('现场库位编号无效', 400, 'STOCKCHECK_LOCATION_INVALID')
      }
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
      assertLocationInScope(scope, c.location_id)
      if (n.scannedLocationId != null) assertLocationInScope(scope, n.scannedLocationId)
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
        assertWithinBookQty(n.barcode, counted, Number(c.remaining_qty))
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
    const [existingFormalRows] = await conn.query(
      'SELECT container_id, barcode, counted_qty, scanned_location_id, expected_location_id, location_mismatch, scanned_by, scanned_by_name FROM inventory_check_item_containers WHERE check_item_id = ? ORDER BY container_id ASC FOR UPDATE',
      [itemId],
    )
    assertFormalVersion(itemVersion(item, existingFormalRows), expectedFormalVersion, '商品')
    const formalByContainer = new Map(existingFormalRows.map(row => [Number(row.container_id), row]))
    await assertItemScanLocations(conn, checkRow.warehouse_id, rows, formalByContainer)
    const books = await readCountBooks(conn, checkRow, [item], scope)
    const evidence = recordCountScope(checkRow, item, books.get(Number(item.product_id)), { itemScans: rows, formalByContainer })
    await conn.query('DELETE FROM inventory_check_item_containers WHERE check_item_id=?', [itemId])
    if (rows.length) await conn.query(
      'INSERT INTO inventory_check_item_containers (check_item_id, container_id, barcode, counted_qty, scanned_location_id, expected_location_id, location_mismatch, scanned_by, scanned_by_name) VALUES ?',
      [rows.map(r => {
        const attr = resolveBoxScanAttribution(formalByContainer.get(r.containerId), r.countedQty, operator)
        const finalScannedLocId = r.scannedLocationId ?? attr.scannedLocationId
        const rawContainerLocId = containerByBarcode.get(r.barcode.toUpperCase())?.location_id
        const normalizedContainerLocId = rawContainerLocId != null ? Number(rawContainerLocId) : null
        const useInheritedFormalLoc = r.scannedLocationId == null && attr.inheritedFormalLocation
        const finalExpectedLocId = useInheritedFormalLoc
          ? attr.expectedLocationId
          : (finalScannedLocId != null ? (r.expectedLocationId ?? normalizedContainerLocId) : null)
        if (finalScannedLocId != null) {
          assertLocationInScope(scope, finalScannedLocId)
          assertLocationInScope(scope, finalExpectedLocId)
        }
        const finalMismatch = useInheritedFormalLoc
          ? Number(attr.locationMismatch || 0)
          : (finalScannedLocId != null && finalExpectedLocId !== finalScannedLocId ? 1 : r.locationMismatch)
        return [itemId, r.containerId, r.barcode, r.countedQty, finalScannedLocId, finalExpectedLocId, finalMismatch, attr.scannedBy, attr.scannedByName]
      })],
    )
    // 实盘数 = 各容器实盘之和 + 无码盘盈建标之和
    const [[surplusSumRow]] = await conn.query(
      'SELECT COALESCE(SUM(qty), 0) AS total FROM inventory_check_surplus_entries WHERE check_item_id = ?',
      [itemId],
    )
    const surplusTotal = roundQty(Number(surplusSumRow?.total || 0))
    const actualQty = roundQty(rows.reduce((sum, r) => sum + r.countedQty, 0) + surplusTotal)
    const diffQty = roundQty(actualQty - Number(item.book_qty))
    await conn.query(
      'UPDATE inventory_check_items SET actual_qty=?, diff_qty=?, count_scope_json=? WHERE id=?',
      [actualQty, diffQty, JSON.stringify(evidence), itemId],
    )
    const result = { itemId: Number(itemId), scannedContainers: rows.length, actualQty, bookQty: Number(item.book_qty), diffQty }
    await completeOperationRequest(conn, requestState, { data: result, message: '扫码结果已记录', resourceType: 'stockcheck', resourceId: id })
    await conn.commit()
    return result
  } catch (e) { await rollbackScan(conn, requestState, e); throw e }
  finally { conn.release() }
}

/**
 * PDA 按库位扫码盘点：操作员先扫库位码，再连续扫描该货架上的全部条码，系统自动归集到对应盘点商品行，
 * 并比对条码的系统库位与实际扫码库位，识别「串位货」落库供 ERP 展示处理。
 * 按库位替换语义：重扫同一库位会覆盖该库位此前记录，不影响其他库位已扫条码。
 */
async function saveLocationContainerScans(id, locationId, scans, operator, scopeWarehouseIds = null, requestKey = null, pdaWarehouseId = null, expectedFormalVersion = null) {
  const locId = Number(locationId)
  if (!Number.isSafeInteger(locId) || locId <= 0) throw new AppError('库位编号无效', 400)

  const conn = await pool.getConnection()
  let requestState
  try {
    await conn.beginTransaction()
    const checkRow = await lockStatusRow(conn, { table: 'inventory_checks', id, entityName: '盘点单' })
    assertInScope(scopeWarehouseIds, checkRow.warehouse_id, '盘点单')
    if (pdaWarehouseId == null) throw new AppError('设备尚未绑定仓库，无法执行盘点扫码', 403, 'PDA_WAREHOUSE_REQUIRED')
    if (Number(pdaWarehouseId) !== Number(checkRow.warehouse_id)) throw new AppError('当前设备绑定仓库与盘点单仓库不一致', 403, 'PDA_WAREHOUSE_MISMATCH')

    requestState = await beginResourceOperationRequest(conn, {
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
    if (requestState.enabled) await conn.query('SAVEPOINT before_scan')
    assertStatusAction('stockcheck', 'edit', checkRow.status)
    const scope = await lockLocationScope(conn, checkRow)
    assertLocationInScope(scope, locId)

    const [[loc]] = await conn.query(
      'SELECT id, code, name, warehouse_id FROM warehouse_locations WHERE id=? AND deleted_at IS NULL FOR SHARE',
      [locId],
    )
    if (!loc || Number(loc.warehouse_id) !== Number(checkRow.warehouse_id)) {
      throw new AppError('所选库位不存在或不属于当前盘点仓库', 400, 'STOCKCHECK_LOCATION_INVALID')
    }

    const [checkItems] = await conn.query(
      'SELECT id, product_id, product_code, product_name, unit, book_qty, actual_qty, count_scope_json FROM inventory_check_items WHERE check_id=? ORDER BY id ASC FOR UPDATE',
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
      normalized.push({ barcode: bc, countedQty: raw?.countedQty, expectedScanVersion: raw.expectedScanVersion })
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
           LEFT JOIN warehouse_locations el ON el.id = c.location_id AND el.warehouse_id = c.warehouse_id
          WHERE c.barcode IN (${normalized.map(() => '?').join(',')}) AND c.deleted_at IS NULL
          ORDER BY c.id FOR SHARE`,
        normalized.map((n) => n.barcode),
      )
      for (const c of cRows) containerByBarcode.set(String(c.barcode).toUpperCase(), c)
    }

    const affectedItemIds = new Set()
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
      assertLocationInScope(scope, expectedLocationId)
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
        assertWithinBookQty(n.barcode, counted, Number(c.remaining_qty))
      }

      affectedItemIds.add(Number(targetItem.id))
      inScopeRows.push({
        expectedScanVersion: n.expectedScanVersion,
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
    // 只有锁箱的库位没有可扫码预期商品，空清单也不能当作已经核对。
    const [[locked]] = await conn.query(
      `SELECT id FROM inventory_containers
        WHERE warehouse_id=? AND location_id=? AND product_id IN (?) AND status=1 AND remaining_qty>0
          AND deleted_at IS NULL AND locked_by_task_id IS NOT NULL LIMIT 1 FOR SHARE`,
      [checkRow.warehouse_id, locId, [...itemByProductId.keys()]],
    )
    if (locked) throw scopeLockedError()
    const [expectedProdsAtLoc] = await conn.query(
      `SELECT DISTINCT product_id FROM inventory_containers
        WHERE warehouse_id = ? AND location_id = ? AND status = 1 AND remaining_qty > 0 AND deleted_at IS NULL AND locked_by_task_id IS NULL`,
      [checkRow.warehouse_id, locId],
    )
    for (const r of expectedProdsAtLoc) {
      const target = itemByProductId.get(Number(r.product_id))
      if (target) affectedItemIds.add(Number(target.id))
    }

    const expectedItems = expectedProdsAtLoc.map(r => itemByProductId.get(Number(r.product_id))).filter(Boolean)
    // 除当前库位外，本次扫入的条码也可能覆盖其他库位的扫码记录，须在删除前一起核对。
    const containerIds = inScopeRows.map(r => r.containerId)
    const [previous] = await conn.query(
      `SELECT s.check_item_id, s.container_id, s.counted_qty, c.location_id AS container_location_id,
              s.scanned_location_id, s.expected_location_id, s.location_mismatch, s.scanned_by, s.scanned_by_name
         FROM inventory_check_item_containers s
         LEFT JOIN inventory_containers c ON c.id = s.container_id
        WHERE s.check_item_id IN (?)
          AND (s.scanned_location_id = ? OR (s.scanned_location_id IS NULL AND c.location_id = ?)
               ${containerIds.length ? 'OR s.container_id IN (?)' : ''})
        ORDER BY s.container_id ASC FOR UPDATE`,
      [allItemIds, locId, locId, ...(containerIds.length ? [containerIds] : [])],
    )
    const atLocation = r => Number(r.scanned_location_id ?? r.container_location_id) === locId
    const existingLocFormalRows = previous.filter(atLocation)
    assertFormalVersion(locationVersion(expectedItems, locId, existingLocFormalRows, locationGeneration(checkItems)), expectedFormalVersion, '库位')
    const byBox = new Map(previous.map(r => [Number(r.container_id), r]))
    for (const row of inScopeRows) {
      const old = byBox.get(row.containerId)
      if (old && atLocation(old)) continue
      // 已扫箱按逐箱版本核对。无旧行的异位箱可能已按商品或原位核空。
      const wasZero = !old && row.locationMismatch && countedAtLocation(itemById.get(row.checkItemId), row.expectedLocationId)
      const previousVersion = old ? computeFormalScansVersion([old]) : (wasZero ? 'zero' : undefined)
      if (row.expectedScanVersion !== previousVersion) {
        throw new AppError('该箱在其他库位的盘点记录已变化，请先刷新核对', 409, 'FORMAL_SCANS_CHANGED')
      }
    }

    for (const r of previous) affectedItemIds.add(Number(r.check_item_id))
    const affectedList = [...affectedItemIds]
    const books = await readCountBooks(conn, checkRow, affectedList.map(itemId => itemById.get(itemId)), scope)
    // 只替换上面已锁定并校验过的行。
    if (previous.length) {
      await conn.query(
        'DELETE FROM inventory_check_item_containers WHERE check_item_id IN (?) AND container_id IN (?)',
        [allItemIds, previous.map(r => r.container_id)],
      )
    }
    if (inScopeRows.length) {
      await conn.query(
        `INSERT INTO inventory_check_item_containers
           (check_item_id, container_id, barcode, counted_qty, scanned_location_id, expected_location_id, location_mismatch, scanned_by, scanned_by_name)
         VALUES ?`,
        [inScopeRows.map((r) => {
          const previousBox = byBox.get(r.containerId)
          const attr = resolveBoxScanAttribution(previousBox && atLocation(previousBox) ? previousBox : null, r.countedQty, operator)
          return [
            r.checkItemId,
            r.containerId,
            r.barcode,
            r.countedQty,
            r.scannedLocationId,
            r.expectedLocationId,
            r.locationMismatch,
            attr.scannedBy,
            attr.scannedByName,
          ]
        })],
      )
    }

    // 重算所有受影响的商品，包括本库位空扫的预期商品。
    if (affectedList.length) {
      const [sumRows] = await conn.query(
        `SELECT check_item_id, COALESCE(SUM(counted_qty), 0) AS total_qty, JSON_ARRAYAGG(container_id) AS scanned_ids
           FROM inventory_check_item_containers
          WHERE check_item_id IN (?)
          GROUP BY check_item_id`,
        [affectedList],
      )
      const [surplusRows] = await conn.query(
        `SELECT check_item_id, COALESCE(SUM(qty), 0) AS total_qty
           FROM inventory_check_surplus_entries
          WHERE check_item_id IN (?)
          GROUP BY check_item_id`,
        [affectedList],
      )
      const sums = new Map(sumRows.map(r => [Number(r.check_item_id), r]))
      const surplusByItemId = new Map(surplusRows.map((r) => [Number(r.check_item_id), roundQty(Number(r.total_qty))]))
      const updates = []
      for (const itemId of affectedList) {
        const it = itemById.get(itemId)
        if (!it) continue
        const book = books.get(Number(it.product_id))
        const sum = sums.get(itemId)
        const evidence = recordCountScope(checkRow, it, book, { locationId: locId, locationScans: sum?.scanned_ids })
        const complete = fullyCounted(book, evidence, sum?.scanned_ids ?? [])
        const actualQty = complete ? roundQty(Number(sum?.total_qty ?? 0) + (surplusByItemId.get(itemId) ?? 0)) : null
        updates.push({ itemId, actualQty, diffQty: complete ? roundQty(actualQty - Number(it.book_qty)) : null, evidence })
      }
      // 明细已按 id 升序锁定。只更新本单受影响的行，保留其他商品的未盘状态。
      if (updates.length) await conn.query(
        `UPDATE inventory_check_items AS ici
         JOIN JSON_TABLE(?, '$[*]' COLUMNS (
           item_id BIGINT UNSIGNED PATH '$.itemId' ERROR ON EMPTY ERROR ON ERROR,
           actual_qty DECIMAL(14,2) PATH '$.actualQty' ERROR ON EMPTY ERROR ON ERROR,
           diff_qty DECIMAL(14,2) PATH '$.diffQty' ERROR ON EMPTY ERROR ON ERROR,
           evidence JSON PATH '$.evidence' ERROR ON EMPTY ERROR ON ERROR
         )) AS totals ON totals.item_id = ici.id
         SET ici.actual_qty = totals.actual_qty, ici.diff_qty = totals.diff_qty, ici.count_scope_json = totals.evidence
         WHERE ici.check_id = ?`,
        [JSON.stringify(updates), id],
      )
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
  } catch (e) { await rollbackScan(conn, requestState, e); throw e }
  finally { conn.release() }
}

module.exports = { saveItemContainerScans, saveLocationContainerScans }
