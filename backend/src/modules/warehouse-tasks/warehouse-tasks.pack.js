const { autoAssignAfterCommit } = require('./warehouse-tasks.sorting-bin')
const { pool } = require('../../config/db')
const AppError = require('../../utils/AppError')
const { lockStatusRow, compareAndSetStatus } = require('../../utils/statusTransition')
const { isValidTransition, assertWarehouseTaskAction } = require('../../constants/warehouseTaskStatus')
const { WT_EVENT, record: recordEvent } = require('./warehouse-task-events.service')
const { beginResourceOperationRequest, completeOperationRequest } = require('../../utils/operationRequest')
const sortingBinSvc = require('../sorting-bins/sorting-bins.service')
const {
  logSideEffectFailure,
  assertTaskCheckScanClosure,
  assertTaskPackagingClosure,
  assertTaskPackagePrintClosure,
  assertTaskScope,
} = require('./warehouse-tasks.helpers')

/**
 * 打包完成，自动推进到「待出库」（5→6）
 */
async function packDoneWithinTransaction(conn, id, { requestKey, userId, scopeWarehouseIds = null, pdaWarehouseId = null, onRelease } = {}) {
  const taskRow = await lockStatusRow(conn, {
    table: 'warehouse_tasks',
    id,
    columns: 'id, task_no, status, sorting_bin_id, sorting_bin_code, cancel_requested_at, adjustment_requested_at, warehouse_id',
    entityName: '仓库任务',
  })
  assertTaskScope(taskRow, { scopeWarehouseIds, pdaWarehouseId })
  if (taskRow.cancel_requested_at) {
    throw new AppError('该任务正在拣货退回中，不可继续打包', 409)
  }
  if (taskRow.adjustment_requested_at) {
    throw new AppError('该任务有改单正在等待仓库确认，请先处理完成', 409)
  }
  const requestState = await beginResourceOperationRequest(conn, {
    requestKey,
    action: 'warehouse.pack-done',
    userId: userId || null,
    resourceType: 'warehouse_task',
    resourceId: id,
  })
  if (requestState.replay) {
    return requestState.responseData
  }
  // 状态规则必须排在 begin/replay **之后**：状态一旦推进到 6，原 key 重放会被这里挡成 400，
  // 拿不回原回执——现场「网络断了一下再点一次」就永远收不到结果。范围 / 设备仓校验仍在其前
  // （见上），新 key 对旧状态照样走到这里被拒，既有语义不变。
  const rule = assertWarehouseTaskAction('packDone', taskRow.status)
  if (!isValidTransition(taskRow.status, rule.toStatus)) throw new AppError(`非法状态迁移：${taskRow.status} → ${rule.toStatus}`, 400)
  await assertTaskCheckScanClosure(conn, id)
  await assertTaskPackagingClosure(conn, id)
  await assertTaskPackagePrintClosure(conn, id)
  // 清理默认预建但未装任何商品的空草稿箱，避免进入待出库后残留 status=1 空箱
  await conn.query(
    `UPDATE packages p
     SET p.status = 3
     WHERE p.warehouse_task_id = ? AND p.status = 1
       AND NOT EXISTS (SELECT 1 FROM package_items pi WHERE pi.package_id = p.id)`,
    [id],
  )
  await compareAndSetStatus(conn, {
    table: 'warehouse_tasks',
    id,
    fromStatus: taskRow.status,
    toStatus: rule.toStatus,
    entityName: '仓库任务',
  })
  const { createDirectWaybillsForTaskTx } = require('../logistics/logistics.direct-create')
  await createDirectWaybillsForTaskTx(conn, id, userId)

  // 分拣格在这里才真正释放：货物未装箱前一直占用分拣格，打包完成货物才算真正
  // 离开格子（见 warehouse-tasks.sort.js 里对应的说明）。
  if (taskRow.sorting_bin_id) {
    await sortingBinSvc.releaseByTask(conn, id)
    onRelease?.(taskRow.warehouse_id)
    await conn.query('UPDATE warehouse_tasks SET sorting_bin_id=NULL, sorting_bin_code=NULL WHERE id=?', [id])
  }

  try {
    await recordEvent(conn, {
      taskId: id, taskNo: taskRow.task_no,
      eventType: WT_EVENT.PACK_DONE,
      fromStatus: taskRow.status,
      toStatus: rule.toStatus,
    })
    if (taskRow.sorting_bin_id) {
      await recordEvent(conn, {
        taskId: id, taskNo: taskRow.task_no,
        eventType: WT_EVENT.SORTING_BIN_RELEASED,
        detail: { binCode: taskRow.sorting_bin_code },
      })
    }
  } catch (eventErr) {
    logSideEffectFailure('仓库任务事件写入失败：打包完成/分拣格释放事件', eventErr, {
      taskId: id,
      taskNo: taskRow.task_no,
      eventTypes: [WT_EVENT.PACK_DONE, WT_EVENT.SORTING_BIN_RELEASED],
    })
  }
  const payload = { taskId: id, status: rule.toStatus }
  await completeOperationRequest(conn, requestState, {
    data: payload,
    message: '已标记为待出库',
    resourceType: 'warehouse_task',
    resourceId: id,
  })
  return payload
}

async function packDone(id, { requestKey, userId, scopeWarehouseIds = null, pdaWarehouseId = null } = {}) {
  const conn = await pool.getConnection()
  let releasedWarehouseId
  let payload
  try {
    await conn.beginTransaction()
    payload = await packDoneWithinTransaction(conn, id, {
      requestKey, userId, scopeWarehouseIds, pdaWarehouseId,
      onRelease: warehouseId => { releasedWarehouseId = warehouseId },
    })
    await conn.commit()
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
  if (releasedWarehouseId) await autoAssignAfterCommit([releasedWarehouseId], 'auto_after_pack_release')
  return payload
}

module.exports = {
  packDone,
  packDoneWithinTransaction,
}
