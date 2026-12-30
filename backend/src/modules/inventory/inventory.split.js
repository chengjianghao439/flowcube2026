const { pool } = require('../../config/db')
const AppError = require('../../utils/AppError')
const { assertInScope, scopeFilter } = require('../../utils/warehouseScope')
const {
  splitContainer,
  splitContainerToCases,
  mergeContainersToCase,
  confirmSplitContainer,
  lockStockDimension,
  CONTAINER_STATUS,
  SOURCE_TYPE,
} = require('../../engine/containerEngine')
const { beginResourceOperationRequest, completeOperationRequest } = require('../../utils/operationRequest')
const { enqueueContainerLabelJob } = require('../print-jobs/print-jobs.service')
const { assertSplitReceipt, requireSplitDeviceWarehouse } = require('./inventory.split-receipt')
const { splitIntent } = require('./inventory.loose-intent')
const { splitCasesIntent, mergeCasesIntent } = require('./inventory.case-intent')

function isLooseBoxBarcode(barcode) {
  return String(barcode || '').trim().toUpperCase().startsWith('B')
}

function recordLabelJobOutcome(result, job) {
  if (!job?.id) return null
  if (job.unprintable) {
    if (/label render failed/.test(String(job.errorMessage || ''))) result.renderFailedCount += 1
    else result.noPrinterCount += 1
    return null
  }
  const jobId = Number(job.id)
  result.printJobIds.push(jobId)
  return jobId
}

/** 旧电脑无键兼容；PDA 必须稳定键。库存、标签任务、原结果回执同一事务。 */
async function splitContainerOp(containerId, { qty, remark, printLabel, targetContainerId, requestKey, userId, userName = null, isPda = false, pdaWarehouseId = null }, scopeWarehouseIds = null) {
  const shouldPrintNewBox = printLabel === undefined ? Boolean(isPda) : Boolean(printLabel)
  if (isPda && !String(requestKey || '').trim()) throw new AppError('拆分请求缺少原请求键，请重新提交前核对原操作', 400, 'REQUEST_KEY_REQUIRED')
  requireSplitDeviceWarehouse(isPda, pdaWarehouseId)
  const conn = await pool.getConnection()
  let requestState
  try {
    await conn.beginTransaction()
    const [[dim]] = await conn.query('SELECT product_id, warehouse_id FROM inventory_containers WHERE id=? AND deleted_at IS NULL', [containerId])
    if (!dim) throw new AppError('库存条码不存在', 404)
    assertInScope(scopeWarehouseIds, dim.warehouse_id, '库存容器')
    // 维度→容器，按锁后当前读核范围，避免等锁期间调拨改变仓库。
    await lockStockDimension(conn, dim.product_id, dim.warehouse_id)
    const [[source]] = await conn.query('SELECT id, barcode, container_type, product_id, warehouse_id, remaining_qty FROM inventory_containers WHERE id=? AND deleted_at IS NULL FOR UPDATE', [containerId])
    if (!source) throw new AppError('库存条码不存在', 404)
    if (Number(source.product_id) !== Number(dim.product_id) || Number(source.warehouse_id) !== Number(dim.warehouse_id)) throw new AppError('库存条码所属仓库已变，请重新扫码', 409)
    assertInScope(scopeWarehouseIds, source.warehouse_id, '库存容器')
    if (pdaWarehouseId != null && Number(pdaWarehouseId) !== Number(source.warehouse_id)) throw new AppError('该库存条码不属于当前PDA绑定仓库', 403)
    const state = await beginResourceOperationRequest(conn, {
      requestKey, action: 'inventory.container.split', userId, resourceType: 'inventory_container', resourceId: containerId,
      intent: splitIntent({ source, qty, targetContainerId, printLabel: shouldPrintNewBox, remark }),
    })
    requestState = state
    if (state.replay) {
      await assertSplitReceipt(conn, { status: 'success', resourceType: 'inventory_container', resourceId: Number(containerId), data: state.responseData }, scopeWarehouseIds, { matchedAction: state.action || `inventory.container.split.${containerId}`, requestedAction: `inventory.container.split.${containerId}`, isPda, pdaWarehouseId, currentRead: true })
      await conn.commit()
      return state.responseData
    }
    // PDA 保留原部分拆分限制；电脑的合法全量不被此限制改写。
    if (isPda && Number(qty) >= Number(source.remaining_qty)) throw new AppError('拆分数量须小于剩余数量', 400)
    const result = await splitContainer(conn, { containerId, qty, remark, targetContainerId, operatorId: userId ?? null, operatorName: userName })
    Object.assign(result, { printJobId: null, sourcePrintJobId: null, remainderPrintJobId: null, printJobIds: [], noPrinterCount: 0, renderFailedCount: 0 })
    if (shouldPrintNewBox && !targetContainerId) {
      const [[row]] = await conn.query('SELECT c.barcode, c.remaining_qty, p.name AS product_name FROM inventory_containers c JOIN product_items p ON p.id=c.product_id WHERE c.id=?', [result.newContainerId])
      if (!row) throw new AppError('拆分后新库存条码不存在，无法创建标签打印任务', 500)
      const job = await enqueueContainerLabelJob({ conn, containerId: result.newContainerId, warehouseId: result.warehouseId, data: { container_code: row.barcode, product_name: row.product_name, qty: row.remaining_qty }, createdBy: userId ?? null, requestPurpose: 'initial', jobUniqueKey: `split_cnt_${result.newContainerId}`, manualHold: true })
      if (!job?.id) throw new AppError(`库存条码 ${row.barcode} 的打印任务创建失败`, 500)
      const jobId = recordLabelJobOutcome(result, job)
      if (jobId) result.printJobId = jobId
    }
    // 规则：普通整件部分拆分后，原旧条码已清空失效，余量生成了全新的整件 I 码（remainderContainerId），
    // 为余量新码登记待手动打印任务；兼容旧单测（未返回 remainderContainerId 但非散件盒仍有余量）时沿用原箱重打。
    if (result.remainderContainerId && result.remainderBarcode && Number(result.remainderQty) > 0) {
      const remJob = await enqueueContainerLabelJob({
        conn,
        containerId: result.remainderContainerId,
        warehouseId: result.warehouseId,
        data: { container_code: result.remainderBarcode, qty: result.remainderQty },
        createdBy: userId ?? null,
        requestPurpose: 'initial',
        jobUniqueKey: `split_rem_cnt_${result.remainderContainerId}`,
        manualHold: true,
      })
      const remJobId = recordLabelJobOutcome(result, remJob)
      if (remJobId) {
        result.remainderPrintJobId = remJobId
        result.sourcePrintJobId = remJobId
      }
    } else if (!isLooseBoxBarcode(result.sourceBarcode) && Number(result.sourceRemainingAfter) > 0) {
      const sourceJob = await enqueueContainerLabelJob({
        conn,
        containerId: result.sourceContainerId,
        warehouseId: result.warehouseId,
        data: { container_code: result.sourceBarcode, qty: result.sourceRemainingAfter },
        createdBy: userId ?? null,
        requestPurpose: 'reprint',
        jobUniqueKey: `split_src_${state?.id || 'n'}_${result.sourceContainerId}_${result.newContainerId}_${result.sourceRemainingAfter}`,
        manualHold: true,
      })
      const sourceJobId = recordLabelJobOutcome(result, sourceJob)
      if (sourceJobId) result.sourcePrintJobId = sourceJobId
    }
    await completeOperationRequest(conn, state, { data: result, message: '拆分成功', resourceType: 'inventory_container', resourceId: containerId })
    await conn.commit()
    return result
  } catch (error) {
    await conn.rollback()
    // 只证明本事务新建的请求已回滚；重复/待确认/重放冲突不能据此宣布原操作未执行。
    if (requestState?.enabled && requestState.id && !requestState.replay && error.isOperational && error.statusCode >= 400 && error.statusCode < 500) {
      error.data = { ...error.data, containerSplitNotExecuted: true }
    }
    throw error
  } finally { conn.release() }
}
function expandSplitCaseQtys({ perBoxQty, boxCount, items }) {
  if (Array.isArray(items) && items.length) {
    if (items.length > 100) throw new AppError('单次拆箱最多生成 100 个小箱', 400)
    return items.map(Number)
  }
  const per = Number(perBoxQty)
  const cnt = Number(boxCount)
  if (!Number.isFinite(per) || per <= 0 || !Number.isInteger(cnt) || cnt <= 0 || cnt > 100) {
    throw new AppError('请填写有效的每箱数量与箱数，或逐箱数量清单', 400)
  }
  return Array.from({ length: cnt }, () => per)
}

/**
 * 同仓一大箱拆成多个小/中箱（I → 多 I，不依赖散件盒）。
 * 锁序：lockStockDimension → 来源容器 FOR UPDATE → 幂等回执 → 批量建新 I 码与打标入队。
 */
async function splitContainerToCasesOp(
  containerId,
  { perBoxQty, boxCount, items, remark, requestKey, userId, userName = null, isPda = false, pdaWarehouseId = null },
  scopeWarehouseIds = null,
) {
  if (isPda && !String(requestKey || '').trim()) {
    throw new AppError('拆箱请求缺少原请求键，请重新提交前核对原操作', 400, 'REQUEST_KEY_REQUIRED')
  }
  requireSplitDeviceWarehouse(isPda, pdaWarehouseId)
  const qtys = expandSplitCaseQtys({ perBoxQty, boxCount, items })

  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const [[dim]] = await conn.query(
      'SELECT product_id, warehouse_id FROM inventory_containers WHERE id = ? AND deleted_at IS NULL',
      [containerId],
    )
    if (!dim) throw new AppError('库存条码不存在', 404)
    assertInScope(scopeWarehouseIds, dim.warehouse_id, '库存容器')
    await lockStockDimension(conn, dim.product_id, dim.warehouse_id)

    const [[source]] = await conn.query(
      'SELECT id, barcode, product_id, warehouse_id, remaining_qty FROM inventory_containers WHERE id = ? AND deleted_at IS NULL FOR UPDATE',
      [containerId],
    )
    if (!source) throw new AppError('库存条码不存在', 404)
    if (Number(source.product_id) !== Number(dim.product_id) || Number(source.warehouse_id) !== Number(dim.warehouse_id)) {
      throw new AppError('库存条码所属仓库已变，请重新扫码', 409)
    }
    assertInScope(scopeWarehouseIds, source.warehouse_id, '库存容器')
    if (pdaWarehouseId != null && Number(pdaWarehouseId) !== Number(source.warehouse_id)) {
      throw new AppError('该库存条码不属于当前PDA绑定仓库', 403)
    }

    const state = await beginResourceOperationRequest(conn, {
      requestKey,
      action: 'inventory.container.split-cases',
      userId,
      resourceType: 'inventory_container',
      resourceId: containerId,
      intent: splitCasesIntent(source, qtys, remark),
    })
    if (state.replay) {
      await require('./inventory.case-receipt').assertReplay(conn, state, scopeWarehouseIds, {
        requestedAction: 'inventory.container.split-cases.' + containerId, isPda, pdaWarehouseId, qtys,
      })
      await conn.commit()
      return state.responseData
    }

    const result = await splitContainerToCases(conn, {
      containerId,
      qtys,
      remark,
      operatorId: userId ?? null,
      operatorName: userName,
    })
    Object.assign(result, { sourcePrintJobId: null, printJobIds: [], noPrinterCount: 0, renderFailedCount: 0 })

    // 规则：散件盒以外的所有整件/小件条码，新建小箱与留有余量的原箱均登记待手动打印任务（点打印或补打中心出纸）。
    for (const c of result.created) {
      const job = await enqueueContainerLabelJob({
        conn,
        containerId: c.containerId,
        warehouseId: result.warehouseId,
        data: { container_code: c.barcode, qty: c.qty },
        createdBy: userId ?? null,
        requestPurpose: 'initial',
        jobUniqueKey: `split_case_cnt_${c.containerId}`,
        manualHold: true,
      })
      recordLabelJobOutcome(result, job)
    }
    if (!isLooseBoxBarcode(result.sourceBarcode) && Number(result.sourceRemainingAfter) > 0) {
      const sourceJob = await enqueueContainerLabelJob({
        conn,
        containerId: result.sourceContainerId,
        warehouseId: result.warehouseId,
        data: { container_code: result.sourceBarcode, qty: result.sourceRemainingAfter },
        createdBy: userId ?? null,
        requestPurpose: 'reprint',
        jobUniqueKey: `split_cases_src_${state?.id || 'n'}_${result.sourceContainerId}_${result.sourceRemainingAfter}`,
        manualHold: true,
      })
      const sourceJobId = recordLabelJobOutcome(result, sourceJob)
      if (sourceJobId) result.sourcePrintJobId = sourceJobId
    }

    await completeOperationRequest(conn, state, {
      data: result,
      message: '拆箱成功',
      resourceType: 'inventory_container',
      resourceId: containerId,
    })
    await conn.commit()
    return result
  } catch (error) {
    await conn.rollback()
    throw error
  } finally {
    conn.release()
  }
}

/**
 * 同仓多箱合并整件（多个普通整件 I 码 → 1 个新整件 I 码，不依赖散件盒）。
 * 锁序：lockStockDimension → 来源容器按 id 升序 FOR UPDATE → 范围与设备复核 → 幂等回执 → 合并建新 I 码与打标。
 */
async function mergeContainersToCasesOp(
  { sourceContainerIds, locationId = null, remark, requestKey, userId, userName = null, isPda = false, pdaWarehouseId = null },
  scopeWarehouseIds = null,
) {
  if (isPda && !String(requestKey || '').trim()) {
    throw new AppError('合并请求缺少原请求键，请重新提交前核对原操作', 400, 'REQUEST_KEY_REQUIRED')
  }
  requireSplitDeviceWarehouse(isPda, pdaWarehouseId)
  if (!Array.isArray(sourceContainerIds) || sourceContainerIds.length < 2) {
    throw new AppError('请至少扫描 2 个待合并的整件库存条码', 400)
  }
  const orderedIds = sourceContainerIds.map(Number)
  const sortedIds = [...new Set(orderedIds)].sort((a, b) => a - b)
  if (sortedIds.length !== orderedIds.length) {
    throw new AppError('请勿重复扫描同一个库存条码', 400)
  }

  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const [dims] = await conn.query(
      'SELECT id, product_id, warehouse_id FROM inventory_containers WHERE id IN (?) AND deleted_at IS NULL',
      [sortedIds],
    )
    if (dims.length !== sortedIds.length) throw new AppError('存在找不到的库存条码，请重新扫码', 404)
    const productId = Number(dims[0].product_id)
    const warehouseId = Number(dims[0].warehouse_id)
    if (dims.some((d) => Number(d.product_id) !== productId || Number(d.warehouse_id) !== warehouseId)) {
      throw new AppError('合并的库存条码必须属于同一商品且在同一仓库', 400)
    }
    assertInScope(scopeWarehouseIds, warehouseId, '库存条码')
    await lockStockDimension(conn, productId, warehouseId)

    const [locked] = await conn.query(
      'SELECT id, barcode, product_id, warehouse_id FROM inventory_containers WHERE id IN (?) AND deleted_at IS NULL ORDER BY id ASC FOR UPDATE',
      [sortedIds],
    )
    if (locked.length !== sortedIds.length) throw new AppError('库存条码状态已变化，请重新扫码', 409)
    for (const row of locked) {
      if (Number(row.product_id) !== productId || Number(row.warehouse_id) !== warehouseId) {
        throw new AppError('库存条码所属仓库已变，请重新扫码', 409)
      }
      assertInScope(scopeWarehouseIds, row.warehouse_id, '库存条码')
      if (pdaWarehouseId != null && Number(pdaWarehouseId) !== Number(row.warehouse_id)) {
        throw new AppError('该库存条码不属于当前PDA绑定仓库', 403)
      }
    }

    const resourceId = sortedIds[0]
    const state = await beginResourceOperationRequest(conn, {
      requestKey,
      action: 'inventory.container.merge-cases',
      userId,
      resourceType: 'inventory_container',
      resourceId,
      intent: mergeCasesIntent(orderedIds, locked, locationId, remark),
    })
    if (state.replay) {
      await require('./inventory.case-receipt').assertReplay(conn, state, scopeWarehouseIds, {
        requestedAction: 'inventory.container.merge-cases.' + resourceId, isPda, pdaWarehouseId, sourceIds: orderedIds,
      })
      await conn.commit()
      return state.responseData
    }

    const result = await mergeContainersToCase(conn, {
      sourceContainerIds: orderedIds,
      locationId,
      remark,
      operatorId: userId ?? null,
      operatorName: userName,
    })
    Object.assign(result, { printJobIds: [], noPrinterCount: 0, renderFailedCount: 0 })

    // 规则：合并生成的整件 I 码登记待手动打印任务（点击打印按钮或补打中心出纸）。
    const job = await enqueueContainerLabelJob({
      conn,
      containerId: result.newContainerId,
      warehouseId: result.warehouseId,
      data: { container_code: result.newBarcode, qty: result.totalQty },
      createdBy: userId ?? null,
      requestPurpose: 'initial',
      jobUniqueKey: `merge_case_cnt_${result.newContainerId}`,
      manualHold: true,
    })
    recordLabelJobOutcome(result, job)

    await completeOperationRequest(conn, state, {
      data: result,
      message: '合并成功',
      resourceType: 'inventory_container',
      resourceId,
    })
    await conn.commit()
    return result
  } catch (error) {
    await conn.rollback()
    throw error
  } finally {
    conn.release()
  }
}

/**
 * 查询当前仓库范围内所有「待扫码确认」的拆合/还原新条码（status=4 且 source_type='container_split'）。
 * 供 PDA「待确认新条码」页使用：即使操作员中途退出，也能随时打印并逐码扫码确认生效。
 */
const PENDING_CONFIRM_PAGE_SIZE = 100
const PENDING_CONFIRM_PAGE_SIZE_MAX = 200

async function listPendingConfirmContainersOp(
  scopeWarehouseIds = null,
  { pdaWarehouseId = null, page = null, pageSize = null } = {},
) {
  const effectiveScope = pdaWarehouseId != null
    ? (Array.isArray(scopeWarehouseIds)
      ? (scopeWarehouseIds.map(Number).includes(Number(pdaWarehouseId)) ? [Number(pdaWarehouseId)] : [])
      : [Number(pdaWarehouseId)])
    : scopeWarehouseIds
  const scope = scopeFilter(effectiveScope, 'c.warehouse_id')
  const paged = page != null || pageSize != null
  const current = Math.max(Number(page) || 1, 1)
  const size = paged
    ? Math.min(Math.max(Number(pageSize) || PENDING_CONFIRM_PAGE_SIZE, 1), PENDING_CONFIRM_PAGE_SIZE_MAX)
    : PENDING_CONFIRM_PAGE_SIZE_MAX
  const offset = paged ? (current - 1) * size : 0
  const baseWhere = `WHERE c.deleted_at IS NULL
       AND c.status = ?
       AND c.source_type = ?
       AND c.transfer_order_id IS NULL
       ${scope.sql}`
  const baseParams = [CONTAINER_STATUS.PENDING_PUTAWAY, SOURCE_TYPE.CONTAINER_SPLIT, ...scope.params]

  const [rows] = await pool.query(
    `SELECT c.id, c.barcode, c.container_type, c.product_id, c.warehouse_id, loc.id AS location_id,
            c.remaining_qty, c.unit, c.source_ref_type, c.source_ref_id, c.parent_id, c.created_at,
            p.code AS product_code, p.name AS product_name,
            w.name AS warehouse_name,
            loc.code AS location_code,
            parent_c.barcode AS parent_barcode,
            pj.id AS latest_print_job_id,
            pj.status AS latest_print_status
     FROM inventory_containers c
     LEFT JOIN product_items p ON p.id = c.product_id
     LEFT JOIN inventory_warehouses w ON w.id = c.warehouse_id
     LEFT JOIN warehouse_locations loc ON loc.id = c.location_id AND loc.warehouse_id = c.warehouse_id AND loc.deleted_at IS NULL
     LEFT JOIN inventory_containers parent_c ON parent_c.id = c.parent_id
     LEFT JOIN (
       SELECT j.id, j.ref_id, j.status
       FROM print_jobs j
       INNER JOIN (
         SELECT ref_id, MAX(id) AS max_id
         FROM print_jobs
         WHERE ref_type = 'inventory_container'
         GROUP BY ref_id
       ) latest ON latest.max_id = j.id
     ) pj ON pj.ref_id = c.id
     ${baseWhere}
     ORDER BY c.id DESC
     LIMIT ? OFFSET ?`,
    [...baseParams, size, offset],
  )
  const list = rows.map((r) => ({
    containerId: Number(r.id),
    barcode: r.barcode,
    containerKind: Number(r.container_type) === 2 || isLooseBoxBarcode(r.barcode) ? 'plastic_box' : 'inventory',
    productId: Number(r.product_id),
    productCode: r.product_code || null,
    productName: r.product_name || null,
    unit: r.unit || null,
    qty: Number(r.remaining_qty),
    warehouseId: Number(r.warehouse_id),
    warehouseName: r.warehouse_name || null,
    locationId: r.location_id != null ? Number(r.location_id) : null,
    locationCode: r.location_code || null,
    sourceRefType: r.source_ref_type || null,
    parentBarcode: r.parent_barcode || null,
    latestPrintJobId: r.latest_print_job_id != null ? Number(r.latest_print_job_id) : null,
    latestPrintStatus: r.latest_print_status != null ? Number(r.latest_print_status) : null,
    createdAt: r.created_at,
  }))
  if (!paged) return list
  const [[{ total }]] = await pool.query(
    `SELECT COUNT(*) AS total FROM inventory_containers c ${baseWhere}`,
    baseParams,
  )
  const [[{ awaiting_print_total: awaitingPrintTotal }]] = await pool.query(
    `SELECT COUNT(*) AS awaiting_print_total
     FROM inventory_containers c
     INNER JOIN (
       SELECT j.ref_id, j.status
       FROM print_jobs j
       INNER JOIN (
         SELECT ref_id, MAX(id) AS max_id
         FROM print_jobs
         WHERE ref_type = 'inventory_container'
         GROUP BY ref_id
       ) latest ON latest.max_id = j.id
     ) pj ON pj.ref_id = c.id AND pj.status = 4
     ${baseWhere}`,
    baseParams,
  )
  return {
    list,
    total: Number(total || 0),
    awaitingPrintTotal: Number(awaitingPrintTotal || 0),
    page: current,
    pageSize: size,
  }
}

/**
 * 扫码确认拆合/还原生成的新条码（PENDING_PUTAWAY(4) → ACTIVE(1)）。
 */
async function confirmSplitContainerOp(
  { barcode, locationId = null, isPda = false, pdaWarehouseId = null },
  scopeWarehouseIds = null,
) {
  requireSplitDeviceWarehouse(isPda, pdaWarehouseId)
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const result = await confirmSplitContainer(conn, {
      barcode,
      locationId,
      scopeWarehouseIds,
      pdaWarehouseId,
    })
    await conn.commit()
    if (!result.alreadyConfirmed) {
      try {
        require('../fulfillment/fulfillment.refresh').notifyFulfillment('stock', `${result.productId}:${result.warehouseId}`)
      } catch { /* 履约刷新不阻断已确认库存 */ }
    }
    return result
  } catch (error) {
    await conn.rollback()
    throw error
  } finally {
    conn.release()
  }
}

module.exports = {
  splitContainerOp,
  splitContainerToCasesOp,
  mergeContainersToCasesOp,
  listPendingConfirmContainersOp,
  confirmSplitContainerOp,
}
