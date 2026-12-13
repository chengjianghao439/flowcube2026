const crypto = require('node:crypto')
const { extractRequestKey } = require('../../utils/requestKey')
const { beginOperationRequest, completeOperationRequest, stableStringify } = require('../../utils/operationRequest')
const AppError = require('../../utils/AppError')

function configRequest(req) {
  return { requestKey: extractRequestKey(req), userId: req.user.userId }
}

// 调用方在持有仓库锁、确认当前权限之后开始。回执只保存配置结果和摘要。
async function configIntent(conn, context, action, payload) {
  if (!context?.requestKey) return { finish: async result => result }
  const fingerprint = crypto.createHash('sha256').update(stableStringify(payload)).digest('hex')
  const op = await beginOperationRequest(conn, { ...context, action })
  if (op.replay) {
    if (op.responseData?.fingerprint !== fingerprint) throw new AppError('本次保存内容已变化，请重新核对', 409, 'IDEMPOTENCY_CONFLICT')
    return { replay: op.responseData.result }
  }
  return {
    finish: async result => {
      await completeOperationRequest(conn, op, { data: { fingerprint, result }, resourceId: result.id })
      return result
    },
  }
}
module.exports = { configRequest, configIntent }
