'use strict'

const { pool } = require('../../config/db')
const AppError = require('../../utils/AppError')
const { lockStatusRow } = require('../../utils/statusTransition')
const { scopeFilter, assertInScope } = require('../../utils/warehouseScope')
const { normalizePagination } = require('../../utils/pagination')
const { assertQtyPrecision, hasTooManyDecimals } = require('../../utils/qtyPrecision')
const { roundQty } = require('../../utils/unitConversion')
const { WT_STATUS } = require('../../constants/warehouseTaskStatus')
const {
  STATUS,
  beginCreationOperationRequest,
  beginResourceOperationRequest,
  completeOperationRequest,
  creationFingerprint,
} = require('../../utils/operationRequest')
const stockcheckSvc = require('../stockcheck/stockcheck.service')
const { WT_EVENT, record: recordEvent } = require('./warehouse-task-events.service')
const { assertTaskScope, logSideEffectFailure } = require('./warehouse-tasks.helpers')

const SHORTAGE_STATUS = Object.freeze({
  PENDING: 1,
  CONVERTED: 2,
  DISMISSED: 3,
})

const STATUS_LABEL = Object.freeze({
  1: '待审查',
  2: '已转盘点',
  3: '已关闭',
})

const REASON_LABEL = Object.freeze({
  missing: '实物短缺',
  damaged: '商品破损',
  not_found: '库位无货',
})

const STOCKCHECK_STATUS_LABEL = Object.freeze({
  0: '草稿',
  1: '进行中',
  2: '已完成',
  3: '已取消',
})

function narrowWarehouseScope(scopeWarehouseIds, requestedWarehouseId) {
  if (requestedWarehouseId == null || requestedWarehouseId === '') return scopeWarehouseIds
  const id = Number(requestedWarehouseId)
  if (!Number.isSafeInteger(id) || id <= 0) return []
  if (scopeWarehouseIds === null || scopeWarehouseIds === undefined) return [id]
  if (Array.isArray(scopeWarehouseIds)) return scopeWarehouseIds.map(Number).includes(id) ? [id] : []
  return []
}

function fmtShortage(r) {
  const status = Number(r.status)
  const scStatus = r.stockcheck_status != null ? Number(r.stockcheck_status) : null
  return {
    id: Number(r.id),
    taskId: Number(r.task_id),
    taskNo: r.task_no,
    saleOrderId: r.sale_order_id != null ? Number(r.sale_order_id) : null,
    saleOrderNo: r.sale_order_no || null,
    taskItemId: Number(r.task_item_id),
    warehouseId: Number(r.warehouse_id),
    warehouseName: r.warehouse_name || null,
    productId: Number(r.product_id),
    productCode: r.product_code || null,
    productName: r.product_name || null,
    articleNumber: r.article_number || null,
    spec: r.spec || null,
    color: r.color || null,
    unit: r.unit || null,
    requiredQty: Number(r.required_qty),
    pickedQty: Number(r.picked_qty),
    shortageQty: Number(r.shortage_qty),
    reasonType: r.reason_type || 'missing',
    reasonLabel: REASON_LABEL[r.reason_type] || '实物短缺',
    remark: r.remark || null,
    status,
    statusLabel: STATUS_LABEL[status] || '待审查',
    reportedBy: r.reported_by != null ? Number(r.reported_by) : null,
    reportedByName: r.reported_by_name || null,
    resolvedBy: r.resolved_by != null ? Number(r.resolved_by) : null,
    resolvedByName: r.resolved_by_name || null,
    resolvedAt: r.resolved_at || null,
    resolutionRemark: r.resolution_remark || null,
    stockcheckId: r.stockcheck_id != null ? Number(r.stockcheck_id) : null,
    stockcheckNo: r.stockcheck_no || null,
    stockcheckStatus: scStatus,
    stockcheckStatusName: scStatus != null ? (STOCKCHECK_STATUS_LABEL[scStatus] || null) : null,
    createdAt: r.created_at,
  }
}

const BASE_SELECT = `
  SELECT s.*,
         w.name AS warehouse_name,
         so.order_no AS sale_order_no,
         p.article_number, p.spec, p.color,
         ic.status AS stockcheck_status
    FROM warehouse_task_shortages s
    LEFT JOIN inventory_warehouses w ON w.id = s.warehouse_id
    LEFT JOIN sale_orders so ON so.id = s.sale_order_id
    LEFT JOIN product_items p ON p.id = s.product_id
    LEFT JOIN inventory_checks ic ON ic.id = s.stockcheck_id AND ic.deleted_at IS NULL
`

// 省略数量表示登记当时的未拣余量。上报后仍能继续拣货，不能再用当前进度补算。
function matchesShortageReport(data, task, { itemId, shortageQty, reason, remark, userId }) {
  if (!Number.isSafeInteger(data?.id) || data.id <= 0 || data.taskId !== Number(task.id)
    || data.warehouseId !== Number(task.warehouse_id) || data.reportedBy !== (userId == null ? null : Number(userId))
    || data.taskItemId !== Number(itemId) || data.reasonType !== reason || data.remark !== (remark || null)
    || !Number.isFinite(data.requiredQty) || !Number.isFinite(data.pickedQty)) return false

  const remaining = roundQty(data.requiredQty - data.pickedQty)
  const qty = shortageQty == null ? remaining : Number(shortageQty)
  return qty > 0 && !hasTooManyDecimals(qty) && roundQty(qty) === data.shortageQty && data.shortageQty <= remaining
}

/**
 * PDA 拣货现场登记实物短缺/破损异常：
 * 只落一条待审查记录供仓库负责人核查并转为盘点草稿，不挂起任务、不影响销售单流转。
 */
async function reportShortage(taskId, {
  itemId,
  shortageQty = null,
  reasonType = 'missing',
  remark = null,
  requestKey = null,
  operator = null,
  scopeWarehouseIds = null,
  pdaWarehouseId = null,
} = {}) {
  const conn = await pool.getConnection()
  let refusal
  try {
    await conn.beginTransaction()
    const taskRow = await lockStatusRow(conn, {
      table: 'warehouse_tasks',
      id: Number(taskId),
      columns: 'id, task_no, task_type, sale_order_id, warehouse_id, status, cancel_requested_at, adjustment_requested_at',
      entityName: '仓库任务',
    })
    assertTaskScope(taskRow, { scopeWarehouseIds, pdaWarehouseId })

    const normalizedReason = Object.prototype.hasOwnProperty.call(REASON_LABEL, reasonType) ? reasonType : 'missing'
    const trimmedRemark = remark ? String(remark).trim().slice(0, 200) : null
    const requestState = await beginResourceOperationRequest(conn, {
      requestKey,
      action: 'warehouse.shortage-report',
      userId: operator?.userId ?? null,
      resourceType: 'warehouse_task',
      resourceId: Number(taskId),
    })
    if (requestState.replay) {
      if (!matchesShortageReport(requestState.responseData, taskRow, {
        itemId, shortageQty, reason: normalizedReason, remark: trimmedRemark, userId: operator?.userId,
      })) {
        throw new AppError('无法确认与原拣货异常的明细、数量、原因和备注一致，请查询原上报结果', 409, 'REQUEST_BODY_CONFLICT')
      }
      await conn.rollback()
      return requestState.responseData
    }

    if (taskRow.cancel_requested_at) throw new AppError('该任务正在拣货退回中，不可登记异常', 409)
    if (taskRow.adjustment_requested_at) throw new AppError('该任务有改单正在等待仓库确认，请先处理完成', 409)
    if (Number(taskRow.status) !== WT_STATUS.PICKING) {
      throw new AppError('仅「拣货中」任务支持现场异常上报', 400)
    }

    const [[itemRow]] = await conn.query(
      `SELECT id, product_id, product_code, product_name, unit, required_qty, picked_qty
         FROM warehouse_task_items
        WHERE id = ? AND task_id = ? FOR UPDATE`,
      [Number(itemId), Number(taskRow.id)],
    )
    if (!itemRow) throw new AppError('任务明细不存在', 404)

    // 同事可能在断网期间先拣货。只给本次新占键、已锁定任务和明细的明确数量拒绝留下终态。
    if (requestState.enabled) await conn.query('SAVEPOINT before_shortage')
    const invalidQuantity = message => {
      const error = new AppError(message, 400, 'SHORTAGE_QTY_INVALID')
      if (requestState.enabled) {
        const fingerprint = creationFingerprint([
          'warehouse.shortage-report.v1', Number(taskRow.id), Number(taskRow.warehouse_id),
          Number(itemRow.id), Number(itemRow.product_id), shortageQty, normalizedReason, trimmedRemark || null,
        ])
        refusal = { error, fingerprint, requestId: requestState.id }
      }
      return error
    }
    const remaining = roundQty(Number(itemRow.required_qty) - Number(itemRow.picked_qty))
    if (!(remaining > 0)) {
      throw invalidQuantity('该商品已拣齐，无需登记短缺异常')
    }
    const effectiveQty = shortageQty != null ? Number(shortageQty) : remaining
    await assertQtyPrecision(conn, [{ productId: itemRow.product_id, qty: effectiveQty, label: '未拣数量' }])
    const qty = roundQty(effectiveQty)
    if (!(qty > 0) || qty > remaining + 1e-6) {
      throw invalidQuantity(`异常数量须大于 0 且不超过当前未拣余量 ${remaining}`)
    }

    const [ins] = await conn.query(
      `INSERT INTO warehouse_task_shortages
         (task_id, task_no, sale_order_id, task_item_id, warehouse_id,
          product_id, product_code, product_name, unit,
          required_qty, picked_qty, shortage_qty, reason_type, remark,
          status, reported_by, reported_by_name)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?,?)`,
      [
        Number(taskRow.id), taskRow.task_no, taskRow.sale_order_id ?? null, Number(itemRow.id), Number(taskRow.warehouse_id),
        Number(itemRow.product_id), itemRow.product_code, itemRow.product_name, itemRow.unit,
        Number(itemRow.required_qty), Number(itemRow.picked_qty), qty, normalizedReason, trimmedRemark,
        operator?.userId ?? null, operator?.realName ?? null,
      ],
    )

    try {
      await recordEvent(conn, {
        taskId: Number(taskRow.id),
        taskNo: taskRow.task_no,
        eventType: WT_EVENT.SHORTAGE_REPORTED,
        operatorId: operator?.userId ?? null,
        operatorName: operator?.realName ?? null,
        detail: {
          shortageId: Number(ins.insertId),
          productId: Number(itemRow.product_id),
          productName: itemRow.product_name,
          shortageQty: qty,
          reasonType: normalizedReason,
          remark: trimmedRemark,
        },
      })
    } catch (eventErr) {
      logSideEffectFailure('仓库任务事件写入失败：拣货异常上报事件', eventErr, { taskId: taskRow.id, shortageId: ins.insertId })
    }

    const [[createdRow]] = await conn.query(`${BASE_SELECT} WHERE s.id = ?`, [ins.insertId])
    const payload = fmtShortage(createdRow)
    await completeOperationRequest(conn, requestState, {
      data: payload,
      message: '已登记现场异常，等待负责人审查',
      resourceType: 'warehouse_task',
      resourceId: Number(taskRow.id),
    })

    await conn.commit()
    return payload
  } catch (e) {
    if (refusal && e === refusal.error) {
      try {
        await conn.query('ROLLBACK TO SAVEPOINT before_shortage')
        const [updated] = await conn.query(
          `UPDATE operation_requests SET status=?, error_message=?, resource_type=?, resource_id=?, request_fingerprint=?
           WHERE id=? AND status=?`,
          [STATUS.FAILED, '报缺未登记。' + e.message, 'warehouse_task', Number(taskId),
            refusal.fingerprint, refusal.requestId, STATUS.PENDING],
        )
        if (updated.affectedRows !== 1) throw new AppError('报缺结果暂时无法确认，请查询原请求', 500)
        await conn.commit()
      } catch (failure) {
        await conn.rollback()
        throw failure
      }
    } else await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

async function listShortages({ taskId = null, saleOrderId = null, status = null, scopeWarehouseIds = null } = {}) {
  const conds = []
  const params = []
  if (taskId != null) { conds.push('s.task_id = ?'); params.push(Number(taskId)) }
  if (saleOrderId != null) { conds.push('s.sale_order_id = ?'); params.push(Number(saleOrderId)) }
  if (status != null) { conds.push('s.status = ?'); params.push(Number(status)) }
  const scope = scopeFilter(scopeWarehouseIds, 's.warehouse_id')
  const where = conds.length ? `WHERE ${conds.join(' AND ')}${scope.sql}` : (scope.sql ? `WHERE 1=1${scope.sql}` : '')
  const [rows] = await pool.query(
    `${BASE_SELECT} ${where} ORDER BY s.status ASC, s.created_at DESC, s.id DESC LIMIT 200`,
    [...params, ...scope.params],
  )
  return rows.map(fmtShortage)
}

async function listShortagesPaged({
  page = 1,
  pageSize = 20,
  status = null,
  reasonType = null,
  warehouseId = null,
  keyword = '',
  scopeWarehouseIds = null,
} = {}) {
  const { page: p, pageSize: ps, offset } = normalizePagination({ page, pageSize })
  const effectiveScope = narrowWarehouseScope(scopeWarehouseIds, warehouseId)
  const scope = scopeFilter(effectiveScope, 's.warehouse_id')

  const conds = ['1=1']
  const params = []
  if (scope.sql) {
    conds.push(scope.sql.replace(/^\s*AND\s+/i, ''))
    params.push(...scope.params)
  }
  if (status != null && status !== '' && Number.isFinite(Number(status))) {
    conds.push('s.status = ?')
    params.push(Number(status))
  }
  if (reasonType && Object.prototype.hasOwnProperty.call(REASON_LABEL, reasonType)) {
    conds.push('s.reason_type = ?')
    params.push(reasonType)
  }
  const kw = String(keyword || '').trim()
  if (kw) {
    const like = `%${kw}%`
    conds.push('(s.task_no LIKE ? OR so.order_no LIKE ? OR s.product_code LIKE ? OR s.product_name LIKE ? OR s.remark LIKE ? OR s.reported_by_name LIKE ? OR s.stockcheck_no LIKE ?)')
    params.push(like, like, like, like, like, like, like)
  }
  const whereSql = `WHERE ${conds.join(' AND ')}`

  const [rows] = await pool.query(
    `${BASE_SELECT} ${whereSql} ORDER BY s.status ASC, s.created_at DESC, s.id DESC LIMIT ? OFFSET ?`,
    [...params, ps, offset],
  )
  const [[{ total }]] = await pool.query(
    `SELECT COUNT(*) AS total
       FROM warehouse_task_shortages s
       LEFT JOIN sale_orders so ON so.id = s.sale_order_id
       ${whereSql}`,
    params,
  )

  // 状态分栏统计（只按仓库范围过滤，不受当前 status 页签影响）
  const baseScope = scopeFilter(scopeWarehouseIds, 's.warehouse_id')
  const countWhere = baseScope.sql ? `WHERE 1=1${baseScope.sql}` : ''
  const [countRows] = await pool.query(
    `SELECT s.status, COUNT(*) AS cnt FROM warehouse_task_shortages s ${countWhere} GROUP BY s.status`,
    baseScope.params,
  )
  const counts = { pending: 0, converted: 0, dismissed: 0, total: 0 }
  for (const r of countRows) {
    const c = Number(r.cnt || 0)
    counts.total += c
    if (Number(r.status) === SHORTAGE_STATUS.PENDING) counts.pending = c
    else if (Number(r.status) === SHORTAGE_STATUS.CONVERTED) counts.converted = c
    else if (Number(r.status) === SHORTAGE_STATUS.DISMISSED) counts.dismissed = c
  }

  return {
    list: rows.map(fmtShortage),
    pagination: { page: p, pageSize: ps, total: Number(total || 0) },
    counts,
  }
}

async function getShortageDetail(shortageId, scopeWarehouseIds = null) {
  const [[row]] = await pool.query(`${BASE_SELECT} WHERE s.id = ?`, [Number(shortageId)])
  if (!row) throw new AppError('异常记录不存在', 404)
  assertInScope(scopeWarehouseIds, row.warehouse_id, '拣货异常')

  // 本仓该商品当前在库容器只读快照，辅助负责人判断是否需要发起盘点
  const [containers] = await pool.query(
    `SELECT c.id, c.barcode, c.container_type, c.remaining_qty, c.locked_by_task_id,
            l.code AS location_code, wt.task_no AS locked_task_no
       FROM inventory_containers c
       LEFT JOIN warehouse_locations l ON l.id = c.location_id
       LEFT JOIN warehouse_tasks wt ON wt.id = c.locked_by_task_id
      WHERE c.warehouse_id = ? AND c.product_id = ? AND c.status = 1 AND c.deleted_at IS NULL
      ORDER BY (c.locked_by_task_id IS NOT NULL) ASC, l.code ASC, c.id ASC
      LIMIT 100`,
    [Number(row.warehouse_id), Number(row.product_id)],
  )
  const bookQty = roundQty(containers.reduce((sum, c) => sum + Number(c.remaining_qty || 0), 0))
  const unlockedQty = roundQty(
    containers.filter(c => c.locked_by_task_id == null).reduce((sum, c) => sum + Number(c.remaining_qty || 0), 0),
  )

  return {
    ...fmtShortage(row),
    stockSnapshot: {
      bookQty,
      unlockedQty,
      containerCount: containers.length,
      containers: containers.map(c => ({
        id: Number(c.id),
        barcode: c.barcode,
        containerType: Number(c.container_type || 1),
        remainingQty: Number(c.remaining_qty || 0),
        locationCode: c.location_code || null,
        lockedByTaskId: c.locked_by_task_id != null ? Number(c.locked_by_task_id) : null,
        lockedTaskNo: c.locked_task_no || null,
      })),
    },
  }
}

/**
 * 负责人审查后一键转为盘点任务草稿（支持单条或同仓多条批量合并，按商品去重）。
 * 全程不触碰原销售单与仓库任务。
 */
async function convertShortagesToStockcheckDraft({
  shortageIds,
  remark = null,
  requestKey = null,
  operator = null,
  scopeWarehouseIds = null,
} = {}) {
  const uniqueIds = [...new Set((Array.isArray(shortageIds) ? shortageIds : []).map(Number).filter(n => Number.isSafeInteger(n) && n > 0))].sort((a, b) => a - b)
  if (!uniqueIds.length) throw new AppError('请至少选择一条待审查的异常记录', 400)

  const conn = await pool.getConnection()
  try {
    await conn.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
    await conn.beginTransaction()

    const [rows] = await conn.query(
      `SELECT s.*, w.name AS warehouse_name
         FROM warehouse_task_shortages s
         LEFT JOIN inventory_warehouses w ON w.id = s.warehouse_id
        WHERE s.id IN (${uniqueIds.map(() => '?').join(',')})
        ORDER BY s.id ASC
        FOR UPDATE`,
      uniqueIds,
    )
    if (rows.length !== uniqueIds.length) {
      throw new AppError('部分异常记录不存在，请刷新后重试', 404)
    }

    const warehouseIds = [...new Set(rows.map(r => Number(r.warehouse_id)))]
    if (warehouseIds.length !== 1) {
      throw new AppError('一次只能合并同一仓库的异常记录转为盘点草稿，请按仓库分别操作', 400, 'SHORTAGE_MULTI_WAREHOUSE')
    }
    const warehouseId = warehouseIds[0]
    const warehouseName = rows[0].warehouse_name || ''
    assertInScope(scopeWarehouseIds, warehouseId, '盘点单')

    const requestState = requestKey ? await beginCreationOperationRequest(conn, {
      requestKey,
      action: 'shortage.to-stockcheck-draft',
      userId: operator?.userId ?? null,
      payload: {
        shortageIds: uniqueIds,
        warehouseId,
        remark: remark ? String(remark).trim() : null,
      },
    }) : null
    if (requestState?.replay) {
      const receipt = await require('../../utils/creationReplay').readCreationBinding(conn, requestState)
      await require('./warehouse-shortage-receipt').assertWorkReceipt(
        conn, { ...receipt, status: 'success' }, scopeWarehouseIds,
        { matchedAction: requestState.action, replayWarehouseId: warehouseId },
      )
      // 旧版裸动作不能证明请求里的异常集合。已锁的每条异常都应转到这张单，且没有漏掉其他行。
      if (Number(receipt.data?.shortageCount) !== rows.length || rows.some(r =>
        Number(r.status) !== SHORTAGE_STATUS.CONVERTED || Number(r.stockcheck_id) !== Number(receipt.resourceId))) {
        throw require('./warehouse-work-receipt').invalid()
      }
      await conn.rollback()
      return requestState.responseData
    }

    const nonPending = rows.find(r => Number(r.status) !== SHORTAGE_STATUS.PENDING)
    if (nonPending) {
      throw new AppError(
        nonPending.stockcheck_no
          ? `异常 #${nonPending.id} 已转为盘点单 ${nonPending.stockcheck_no}，请勿重复转单`
          : `异常 #${nonPending.id} 已处理，不能重复转为盘点草稿`,
        409,
        'SHORTAGE_ALREADY_HANDLED',
      )
    }

    const productIds = [...new Set(rows.map(r => Number(r.product_id)).filter(n => n > 0))]
    const trimmedRemark = remark ? String(remark).trim().slice(0, 200) : ''
    const sourceRefs = [...new Set(rows.map(r => r.task_no).filter(Boolean))].slice(0, 5).join('、')
    const draftRemark = trimmedRemark || `拣货异常转入（${rows.length} 条，来源：${sourceRefs || '现场上报'}）`

    const created = await stockcheckSvc.create({
      warehouseId,
      warehouseName,
      remark: draftRemark,
      operator,
      scopeWarehouseIds,
      checkType: 2,
      scopeType: 'manual',
      scopeValue: '异常审查',
      productIds,
      status: 0,
      sourceType: 'shortage_review',
      requestKey: null,
    }, conn)

    const resolutionRemark = trimmedRemark || `已转为盘点草稿 ${created.checkNo}`
    await conn.query(
      `UPDATE warehouse_task_shortages
          SET status = ?,
              stockcheck_id = ?,
              stockcheck_no = ?,
              resolved_by = ?,
              resolved_by_name = ?,
              resolved_at = NOW(),
              resolution_remark = ?
        WHERE id IN (${uniqueIds.map(() => '?').join(',')})`,
      [
        SHORTAGE_STATUS.CONVERTED,
        created.id,
        created.checkNo,
        operator?.userId ?? null,
        operator?.realName ?? null,
        resolutionRemark,
        ...uniqueIds,
      ],
    )

    const result = {
      stockcheckId: created.id,
      checkNo: created.checkNo,
      warehouseId,
      warehouseName,
      shortageCount: rows.length,
      productCount: productIds.length,
    }
    if (requestState) {
      await completeOperationRequest(conn, requestState, {
        data: result,
        message: `已生成盘点任务草稿 ${created.checkNo}`,
        resourceType: 'stockcheck',
        resourceId: created.id,
      })
    }

    await conn.commit()
    return result
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

/**
 * 负责人核实后关闭异常（无需盘点）。不修改任何订单或库存。
 */
async function dismissShortage(shortageId, {
  remark = null,
  requestKey = null,
  operator = null,
  scopeWarehouseIds = null,
} = {}) {
  const conn = await pool.getConnection()
  try {
    const [[peek]] = await conn.query(
      'SELECT id, warehouse_id FROM warehouse_task_shortages WHERE id = ?',
      [Number(shortageId)],
    )
    if (!peek) throw new AppError('异常记录不存在', 404)
    assertInScope(scopeWarehouseIds, peek.warehouse_id, '拣货异常')

    await conn.beginTransaction()
    const [[row]] = await conn.query(
      'SELECT * FROM warehouse_task_shortages WHERE id = ? FOR UPDATE',
      [Number(shortageId)],
    )
    if (!row) throw new AppError('异常记录不存在', 404)
    assertInScope(scopeWarehouseIds, row.warehouse_id, '拣货异常')

    // 保留既有空值处理。纯空格修剪后实际写入空串，缺省或空串则使用默认意见。
    const trimmedRemark = remark ? String(remark).trim().slice(0, 200) : '核实无误，无需盘点'
    const userId = operator?.userId ?? null
    const requestState = await beginResourceOperationRequest(conn, {
      requestKey,
      action: 'warehouse.shortage-dismiss',
      userId,
      resourceType: 'warehouse_task_shortage',
      resourceId: Number(shortageId),
      intent: {
        body: { remark: trimmedRemark },
        matchesLegacy(_conn, { responseData: data }) {
          if (data.id !== Number(shortageId) || data.taskId !== Number(row.task_id)
            || data.warehouseId !== Number(row.warehouse_id) || data.status !== SHORTAGE_STATUS.DISMISSED
            || data.resolvedBy !== (userId == null ? null : Number(userId))) return false
          if (trimmedRemark) return data.resolutionRemark === trimmedRemark
          // fmtShortage 把空串展示为 null。只在原关闭行能证明空串时兼容，不能用缺字段代替。
          return data.resolutionRemark === null && row.resolution_remark === ''
            && Number(row.status) === SHORTAGE_STATUS.DISMISSED && Number(row.resolved_by) === Number(userId)
        },
      },
    })
    if (requestState.replay) {
      await conn.rollback()
      return requestState.responseData
    }

    if (Number(row.status) !== SHORTAGE_STATUS.PENDING) {
      throw new AppError('该异常记录已处理，请勿重复操作', 409, 'SHORTAGE_ALREADY_HANDLED')
    }

    await conn.query(
      `UPDATE warehouse_task_shortages
          SET status = ?,
              resolved_by = ?,
              resolved_by_name = ?,
              resolved_at = NOW(),
              resolution_remark = ?
        WHERE id = ?`,
      [SHORTAGE_STATUS.DISMISSED, operator?.userId ?? null, operator?.realName ?? null, trimmedRemark, row.id],
    )

    const [[updatedRow]] = await conn.query(`${BASE_SELECT} WHERE s.id = ?`, [row.id])
    const payload = fmtShortage(updatedRow)
    await completeOperationRequest(conn, requestState, {
      data: payload,
      message: '已关闭该异常记录',
      resourceType: 'warehouse_task_shortage',
      resourceId: Number(shortageId),
    })

    await conn.commit()
    return payload
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

module.exports = {
  SHORTAGE_STATUS,
  REASON_LABEL,
  reportShortage,
  listShortages,
  listShortagesPaged,
  getShortageDetail,
  convertShortagesToStockcheckDraft,
  dismissShortage,
}
