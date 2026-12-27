const { pool } = require('../../config/db')
const AppError = require('../../utils/AppError')
const { assertInScope, scopeFilter } = require('../../utils/warehouseScope')
const { normalizePagination } = require('../../utils/pagination')
const { lockStatusRow } = require('../../utils/statusTransition')
const { beginResourceOperationRequest, completeOperationRequest } = require('../../utils/operationRequest')
const { WT_STATUS, WT_STATUS_NAME } = require('../../constants/warehouseTaskStatus')
const sortingBins = require('../sorting-bins/sorting-bins.service')
const { ASSIGNABLE_CODE_SQL } = require('../sorting-bins/sorting-bins.code')
const { WT_EVENT, record: recordEvent } = require('./warehouse-task-events.service')
const { logSideEffectFailure } = require('./warehouse-tasks.helpers')

const ASSIGN_ACTION = 'warehouse.assignSortingBin'

async function listAwaitingSortingBin({ page = 1, pageSize = 20, warehouseId = null, taskId = null, scopeWarehouseIds = null } = {}) {
  const pagination = normalizePagination({ page, pageSize })
  const warehouseClause = warehouseId ? ' AND wt.warehouse_id=?' : ''
  const warehouseParams = warehouseId ? [warehouseId] : []
  const taskClause = taskId ? ' AND wt.id=?' : ''
  const taskParams = taskId ? [taskId] : []
  const scope = scopeFilter(scopeWarehouseIds, 'wt.warehouse_id')
  const where = `wt.deleted_at IS NULL AND COALESCE(wt.task_type,'sale_out')='sale_out'
    AND wt.status IN (?,?) AND wt.sorting_bin_id IS NULL
    AND wt.cancel_requested_at IS NULL AND wt.adjustment_requested_at IS NULL${warehouseClause}${taskClause}${scope.sql}`
  const params = [WT_STATUS.PICKING, WT_STATUS.SORTING, ...warehouseParams, ...taskParams, ...scope.params]
  const [rows] = await pool.query(
    `SELECT wt.id,wt.task_no,wt.warehouse_id,wt.warehouse_name,wt.customer_name,wt.status,wt.created_at
     FROM warehouse_tasks wt WHERE ${where}
     ORDER BY wt.status DESC,wt.priority ASC,wt.created_at ASC,wt.id ASC LIMIT ? OFFSET ?`,
    [...params, pagination.pageSize, pagination.offset],
  )
  const [[{ total }]] = await pool.query(`SELECT COUNT(*) AS total FROM warehouse_tasks wt WHERE ${where}`, params)
  return {
    list: rows.map(row => ({
      id: Number(row.id), taskNo: row.task_no, warehouseId: Number(row.warehouse_id),
      warehouseName: row.warehouse_name, customerName: row.customer_name,
      status: Number(row.status), statusName: WT_STATUS_NAME[Number(row.status)], createdAt: row.created_at,
    })),
    pagination: { page: pagination.page, pageSize: pagination.pageSize, total: Number(total) },
  }
}

async function assignSortingBin(taskId, { requestKey, userId, operatorName, scopeWarehouseIds = null } = {}) {
  if (!requestKey) throw new AppError('请提供稳定的请求键后重试', 400, 'REQUEST_KEY_REQUIRED')
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    // 与取消、打包和强制释放统一先锁任务，再锁分拣格。
    const task = await lockStatusRow(conn, {
      table: 'warehouse_tasks', id: taskId,
      columns: 'id,task_no,task_type,warehouse_id,status,sorting_bin_id,cancel_requested_at,adjustment_requested_at',
      entityName: '仓库任务',
    })
    assertInScope(scopeWarehouseIds, task.warehouse_id, '仓库任务')
    const requestState = await beginResourceOperationRequest(conn, {
      requestKey, action: ASSIGN_ACTION, userId,
      resourceType: 'warehouse_task', resourceId: taskId,
    })
    if (requestState.replay) {
      await conn.commit()
      return requestState.responseData
    }
    if (String(task.task_type || 'sale_out') !== 'sale_out'
      || ![WT_STATUS.PICKING, WT_STATUS.SORTING].includes(Number(task.status))
      || task.cancel_requested_at || task.adjustment_requested_at || task.sorting_bin_id != null) {
      throw new AppError('该任务当前不能补分配分拣格，请刷新任务状态', 409, 'SORTING_BIN_ASSIGN_NOT_ALLOWED')
    }
    const [[orphan]] = await conn.query('SELECT id FROM sorting_bins WHERE current_task_id=? LIMIT 1', [taskId])
    if (orphan) throw new AppError('任务与分拣格绑定状态不一致，请主管核查', 409, 'SORTING_BIN_BINDING_CONFLICT')
    const bin = await sortingBins.assignToTask(conn, { warehouseId: task.warehouse_id, taskId })
    if (!bin) throw new AppError('该仓库暂无空闲分拣格，请释放空格后重试', 409, 'SORTING_BIN_NONE_AVAILABLE')
    const [updated] = await conn.query(
      `UPDATE warehouse_tasks SET sorting_bin_id=?,sorting_bin_code=?
       WHERE id=? AND sorting_bin_id IS NULL AND status IN (?,?)
         AND cancel_requested_at IS NULL AND adjustment_requested_at IS NULL`,
      [bin.binId, bin.binCode, taskId, WT_STATUS.PICKING, WT_STATUS.SORTING],
    )
    if (updated.affectedRows !== 1) throw new AppError('任务状态已变化，请刷新后重试', 409)
    await recordEvent(conn, {
      taskId, taskNo: task.task_no, eventType: WT_EVENT.SORTING_BIN_ASSIGNED,
      operatorId: userId ?? null, operatorName: operatorName ?? null,
      detail: { binId: bin.binId, binCode: bin.binCode, source: 'supervisor_recovery' },
    })
    const data = { taskId: Number(taskId), binId: Number(bin.binId), binCode: bin.binCode }
    await completeOperationRequest(conn, requestState, {
      data, message: '分拣格已补分配', resourceType: 'warehouse_task', resourceId: taskId,
    })
    await conn.commit()
    return data
  } catch (error) { await conn.rollback(); throw error }
  finally { conn.release() }
}


// 同仓所有自动入口共用此队列。仅有状态 2、3 入队，先待分拣，再按加急程度和到达顺序。
// 每批至多 100 对（与单次建格上限一致），与手工补分、取消及打包一样，先锁任务再锁格。
async function assignQueuedBins(conn, warehouseId, { source, userId = null, operatorName = null }) {
  const [tasks] = await conn.query(
    `SELECT wt.id, wt.task_no FROM warehouse_tasks wt
      WHERE wt.warehouse_id=? AND wt.deleted_at IS NULL
        AND COALESCE(wt.task_type,'sale_out')='sale_out' AND wt.status IN (?,?)
        AND wt.sorting_bin_id IS NULL AND wt.cancel_requested_at IS NULL AND wt.adjustment_requested_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM sorting_bins sb WHERE sb.current_task_id=wt.id)
      ORDER BY wt.status DESC, wt.priority, wt.created_at, wt.id LIMIT 100 FOR UPDATE`,
    [warehouseId, WT_STATUS.PICKING, WT_STATUS.SORTING],
  )
  if (!tasks.length) return []
  const [bins] = await conn.query(
    `SELECT id,code FROM sorting_bins WHERE warehouse_id=? AND status=1 AND current_task_id IS NULL
       AND ${ASSIGNABLE_CODE_SQL} ORDER BY id LIMIT ? FOR UPDATE`,
    [warehouseId, tasks.length],
  )
  if (!bins.length) return []
  const assigned = bins.map((bin, i) => ({
    taskId: Number(tasks[i].id), taskNo: tasks[i].task_no, warehouseId,
    binId: Number(bin.id), binCode: bin.code,
  }))
  const binIds = assigned.map(a => a.binId)
  const [bound] = await conn.query(
    `UPDATE sorting_bins SET status=2, current_task_id=CASE id ${assigned.map(() => 'WHEN ? THEN ?').join(' ')} END
      WHERE warehouse_id=? AND id IN (?) AND status=1 AND current_task_id IS NULL`,
    [...assigned.flatMap(a => [a.binId, a.taskId]), warehouseId, binIds],
  )
  const [linked] = await conn.query(
    `UPDATE warehouse_tasks wt JOIN sorting_bins sb ON sb.current_task_id=wt.id AND sb.warehouse_id=wt.warehouse_id
        SET wt.sorting_bin_id=sb.id, wt.sorting_bin_code=sb.code
      WHERE sb.id IN (?) AND wt.id IN (?) AND wt.sorting_bin_id IS NULL`,
    [binIds, assigned.map(a => a.taskId)],
  )
  if (bound.affectedRows !== assigned.length || linked.affectedRows !== assigned.length) {
    throw new AppError('分拣格占用已变化，请刷新后重试', 409, 'SORTING_BIN_BINDING_CONFLICT')
  }
  await conn.query(
    'INSERT INTO warehouse_task_events (task_id,task_no,event_type,operator_id,operator_name,detail) VALUES ?',
    [assigned.map(({ taskId, taskNo, binId, binCode }) => [
      taskId, taskNo, WT_EVENT.SORTING_BIN_ASSIGNED, userId, operatorName, JSON.stringify({ binId, binCode, source }),
    ])],
  )
  return assigned
}

async function runAssignment(warehouseId, options) {
  const conn = await pool.getConnection()
  try {
    // 仅本次队列事务使用当前已提交记录，减少锁住不合格任务及间隙的时间。
    await conn.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
    await conn.beginTransaction()
    const resource = { resourceType: 'warehouse', resourceId: warehouseId }
    const state = options.requestKey && await beginResourceOperationRequest(conn, {
      action: 'warehouse.autoAssignSortingBins', requestKey: options.requestKey, userId: options.userId, ...resource,
    })
    if (state?.replay) {
      await conn.commit()
      return state.responseData
    }
    const assigned = await assignQueuedBins(conn, warehouseId, options)
    // 可从通用回执查询结果，任务号与格码只从已校验当前范围的列表读取。
    const data = { assignedCount: assigned.length }
    if (state) await completeOperationRequest(conn, state, { ...resource, data, message: '分拣格补分完成' })
    await conn.commit()
    return data
  } catch (error) {
    await conn.rollback()
    throw error
  } finally {
    conn.release()
  }
}

async function autoAssignWaitingTasks({ warehouseId, scopeWarehouseIds, requestKey, userId, operatorName }) {
  const id = Number(warehouseId)
  assertInScope(scopeWarehouseIds, id, '分拣格')
  if (!requestKey) throw new AppError('请提供稳定的请求键后重试', 400, 'REQUEST_KEY_REQUIRED')
  return runAssignment(id, { requestKey, userId, operatorName, source: 'auto_assign' })
}

// 仅在原事务提交并释放连接后调用。失败由后续业务或 PDA 刷新重试，不影响原业务回执。
async function autoAssignAfterCommit(warehouseIds, source) {
  const ids = [...new Set(warehouseIds.map(Number))].filter(id => Number.isSafeInteger(id) && id > 0)
  if (!ids.length) return
  // 批量预查只用于跳过无空格的仓。每仓仍须在独立事务中先锁任务、再复核并锁定空格。
  let available
  try {
    const [rows] = await pool.query(
      `SELECT DISTINCT warehouse_id FROM sorting_bins WHERE warehouse_id IN (?) AND status=1 AND current_task_id IS NULL
         AND ${ASSIGNABLE_CODE_SQL}`,
      [ids],
    )
    available = new Set(rows.map(row => Number(row.warehouse_id)))
  } catch (error) {
    logSideEffectFailure('分拣格空位预查失败，等待重试', error, { warehouseIds: ids, source })
    return
  }
  for (const warehouseId of ids) {
    if (!available.has(warehouseId)) continue
    try {
      await runAssignment(warehouseId, { source })
    } catch (error) {
      logSideEffectFailure('分拣格自动补分失败，等待重试', error, { warehouseId, source })
    }
  }
}

module.exports = {
  listAwaitingSortingBin,
  assignSortingBin,
  autoAssignWaitingTasks,
  autoAssignAfterCommit,
}
