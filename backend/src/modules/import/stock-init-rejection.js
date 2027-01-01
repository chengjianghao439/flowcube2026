'use strict'

const AppError = require('../../utils/AppError')

// 只有声明支持原键拒绝回查的客户端才能留下失败终态。既有调用仍按原约定整笔回滚。
async function beginInitRejection(conn, version, state, batchId, itemId = null) {
  if (version == null) return null
  if (version !== 1) throw new AppError('不支持当前期初操作结果的版本，请更新客户端', 400, 'STOCK_INIT_RECEIPT_VERSION')
  const action = itemId == null ? 'stock_init.complete.' + batchId : 'stock_init.verify.' + itemId
  if (!state.enabled || state.replay || state.action !== action || !state.id || !state.userId) {
    throw new AppError('期初原操作身份无法确认，请核对后重试', 500)
  }
  await conn.query('SAVEPOINT before_init_work')
  return { state, batchId, itemId }
}

async function rollbackInitWork(conn, guard, error) {
  if (!guard || !(error instanceof AppError) || ![400, 409].includes(error.statusCode)) {
    await conn.rollback()
    return
  }
  const { batchId, itemId, state } = guard
  try {
    await conn.query('ROLLBACK TO SAVEPOINT before_init_work')
    if (itemId != null) {
      // 明细不存在、跨批或跨仓时不能以错误的批次替这条明细写失败回执。
      const [[item]] = await conn.query('SELECT id FROM stock_init_items WHERE batch_id=? AND id=? FOR SHARE', [batchId, itemId])
      if (!item) { await conn.rollback(); return }
    }
    // 保留 beginResourceOperationRequest 已核定的原内容摘要。回执文案不保存箱码和现场说明。
    const [updated] = await conn.query(
      `UPDATE operation_requests SET status=2, error_message=?, resource_type=?, resource_id=?
        WHERE id=? AND user_id=? AND action=? AND status=0 AND request_fingerprint IS NOT NULL`,
      [itemId == null ? '期初落账未执行，请重新核对批次和审批依据' : '期初核实未保存，请加载最新明细后重新核实',
        itemId == null ? 'stock_init_batch' : 'stock_init_item', itemId ?? batchId, state.id, state.userId, state.action],
    )
    if (updated.affectedRows !== 1) throw new AppError('期初原操作结果暂时无法确认，请继续查询', 500)
    await conn.commit()
  } catch (failure) {
    await conn.rollback()
    throw failure
  }
}

module.exports = { beginInitRejection, rollbackInitWork }
