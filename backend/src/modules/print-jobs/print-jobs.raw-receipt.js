'use strict'

const AppError = require('../../utils/AppError')
const { assertBoundWarehouseInScope, effectiveWarehouseScope } = require('../../utils/warehouseScope')
const { positiveId, assertWarehouse, invalid } = require('../warehouse-tasks/warehouse-work-receipt')

const isWorkAction = action => action === 'print.raw.create'
async function assertWorkReceipt(db, receipt, scopeIds, context = {}) {
  if (!isWorkAction(context.matchedAction)) return
  const { data } = receipt
  if (receipt.status !== 'success') {
    if (data != null) throw invalid()
    return
  }
  const id = positiveId(receipt.resourceId)
  const actor = positiveId(context.requestedUserId)
  const key = String(context.requestedKey ?? '').trim()
  if (receipt.resourceType !== 'print_job' || positiveId(data?.jobId) !== id
    || !/^raw:[a-f0-9]{64}$/.test(key) || !/^[a-f0-9]{64}$/.test(data.payloadHash)
    || data.jobUniqueKey !== 'raw:' + actor + ':' + key.slice(4) + ':' + data.payloadHash) throw invalid()

  // 仅复核原始打印创建时的绑定，不读取文档内容，也不触发补打或派发。
  const [[job]] = await db.query(
    'SELECT warehouse_id, created_by, job_unique_key, ref_type, ref_id FROM print_jobs WHERE id = ?', [id],
  )
  if (!job || Number(job.created_by) !== actor || job.job_unique_key !== data.jobUniqueKey
    || job.ref_type != null || job.ref_id != null) throw invalid()
  if (job.warehouse_id == null) {
    if (context.isPda && context.pdaWarehouseId == null) {
      throw new AppError('当前作业设备未绑定仓库', 403, 'PDA_WAREHOUSE_MISMATCH')
    }
    assertBoundWarehouseInScope(effectiveWarehouseScope(scopeIds, context.pdaWarehouseId), null, '打印任务')
  } else {
    assertWarehouse(job.warehouse_id, data, scopeIds, context)
  }
}

module.exports = { isWorkAction, assertWorkReceipt }
