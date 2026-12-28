'use strict'

const AppError = require('../../utils/AppError')
const { scopeFilter } = require('../../utils/warehouseScope')

const isDocumentAction = action => /^procurement\.plan\.generate(?:\.[a-f0-9]{16})?$/.test(String(action ?? ''))
const invalid = () => new AppError('采购计划生成结果与原计划不一致，请核对原操作', 409, 'PROCUREMENT_GENERATE_RECEIPT_INVALID')

async function assertDocumentReceipt(db, receipt, scopeIds, { matchedAction } = {}) {
  if (!isDocumentAction(matchedAction)) return
  if (receipt.status !== 'success') {
    if (receipt.data != null) throw invalid()
    return
  }
  const { resourceId: id, data } = receipt
  if (receipt.resourceType !== 'procurement_plan' || !Number.isSafeInteger(id) || id <= 0 || data?.id !== id
    || typeof data.code !== 'string' || !data.code || !Number.isSafeInteger(data.itemCount) || data.itemCount <= 0) throw invalid()

  // 计划头可以跨仓。与计划列表相同，受限账号必须至少能看见一条原计划行。
  if (Array.isArray(scopeIds)) {
    const scope = scopeFilter(scopeIds, 'warehouse_id')
    const [visible] = await db.query(
      'SELECT warehouse_id FROM procurement_plan_items WHERE plan_id = ?' + scope.sql + ' LIMIT 1', [id, ...scope.params],
    )
    if (!visible.some(row => scopeIds.map(Number).includes(Number(row.warehouse_id)))) {
      throw new AppError('无权查看该采购计划', 403, 'WAREHOUSE_SCOPE_DENIED')
    }
  }
  const [[plan]] = await db.query('SELECT id, code, item_count FROM procurement_plans WHERE id = ? AND deleted_at IS NULL', [id])
  if (!plan || Number(plan.id) !== id || plan.code !== data.code || Number(plan.item_count) !== data.itemCount) throw invalid()
}

async function assertGenerateReplay(db, state, scopeIds) {
  // 调用方已取得原有规划锁。只按本人和已命中的请求主键查明资源，兼容旧固定键。
  const [[row]] = await db.query(
    'SELECT action,resource_type,resource_id,status,response_json FROM operation_requests WHERE id=? AND user_id <=> ? FOR SHARE',
    [state.id, state.userId],
  )
  if (!row || row.action !== state.action || !isDocumentAction(row.action) || Number(row.status) !== 1) throw invalid()
  let data
  try { data = JSON.parse(row.response_json) } catch { throw invalid() }
  if (JSON.stringify(data) !== JSON.stringify(state.responseData)) throw invalid()
  await assertDocumentReceipt(db, {
    status: 'success', resourceType: row.resource_type, resourceId: Number(row.resource_id), data,
  }, scopeIds, { matchedAction: row.action })
}

module.exports = { isDocumentAction, assertDocumentReceipt, assertGenerateReplay }
