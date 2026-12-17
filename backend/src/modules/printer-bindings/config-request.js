const crypto = require('node:crypto')
const { extractRequestKey } = require('../../utils/requestKey')
const { beginOperationRequest, completeOperationRequest, stableStringify } = require('../../utils/operationRequest')
const AppError = require('../../utils/AppError')

function configRequest(req) {
  return { requestKey: extractRequestKey(req), userId: req.user.userId, scopeWarehouseIds: req.user.warehouseIds ?? null }
}

// 调用方已锁仓并确认权限。保留原配置仓，供打印机换仓后查回。
async function configIntent(conn, context, action, payload) {
  if (!context?.requestKey) return { finish: async result => result }
  const fingerprint = crypto.createHash('sha256').update(stableStringify(payload)).digest('hex')
  const op = await beginOperationRequest(conn, { ...context, action })
  if (op.replay) {
    if (op.responseData?.fingerprint !== fingerprint) throw new AppError('本次保存内容已变化，请重新核对', 409, 'IDEMPOTENCY_CONFLICT')
    const receipt = { status: 'success', resourceId: op.responseData.result?.id, data: op.responseData }
    // 历史回执无单独的原仓快照。写入重试已核对完整正文指纹，含原仓号。
    const scope = context.scopeWarehouseIds === undefined ? [payload.warehouseId] : context.scopeWarehouseIds
    await require('./config-receipt').assertWorkReceipt(conn, receipt, scope, {
      matchedAction: action, verifiedWarehouseId: payload.warehouseId,
    })
    return { replay: receipt.data.result }
  }
  return {
    finish: async result => {
      await completeOperationRequest(conn, op, { data: { fingerprint, warehouseId: payload.warehouseId, result }, resourceId: result.id })
      return result
    },
  }
}
module.exports = { configRequest, configIntent }
