'use strict'

/**
 * 统一事务与锁顺序追踪封装：
 * - 集中处理 getConnection / beginTransaction / commit / rollback / release，防止连接泄漏或吞掉原始异常；
 * - 支持透传既有事务连接 conn（嵌套复用外层事务，不重复 commit/release）；
 * - 事务结束时自动清理该连接上的锁序追踪状态。
 */

const { resetLockOrder } = require('./lockOrder')

function getDefaultPool() {
  return require('../config/db').pool
}

function getOperationRequest() {
  return require('./operationRequest')
}

async function withTransaction(fn, { pool = null, conn = null, onRollback = null } = {}) {
  if (conn) {
    return fn(conn)
  }
  const targetPool = pool || getDefaultPool()
  const c = await targetPool.getConnection()
  let committed = false
  try {
    await c.beginTransaction()
    const result = await fn(c)
    await c.commit()
    committed = true
    return result
  } catch (err) {
    if (!committed) {
      await c.rollback().catch(() => {})
      if (typeof onRollback === 'function') {
        await Promise.resolve(onRollback(err)).catch(() => {})
      }
    }
    throw err
  } finally {
    resetLockOrder(c)
    c.release()
  }
}

async function withIdempotentTransaction(
  {
    action,
    requestKey = null,
    userId = null,
    resourceId = null,
    payload = undefined,
    creation = false,
    pool = null,
    conn = null,
    operationRequest = null,
    getCompletionMeta = null,
  } = {},
  fn,
) {
  const opReq = operationRequest || getOperationRequest()
  return withTransaction(async (txConn) => {
    let op
    if (creation) {
      op = await opReq.beginCreationOperationRequest(txConn, { requestKey, action, userId, payload })
    } else if (resourceId != null && typeof opReq.beginResourceOperationRequest === 'function') {
      op = await opReq.beginResourceOperationRequest(txConn, { requestKey, action, resourceId, userId })
    } else {
      op = await opReq.beginOperationRequest(txConn, { requestKey, action, userId })
    }
    if (op.replay) {
      return op.responseData
    }
    const result = await fn(txConn, op)
    if (op.enabled && op.id) {
      const meta = typeof getCompletionMeta === 'function' ? (getCompletionMeta(result, op) || {}) : {}
      await opReq.completeOperationRequest(txConn, op, {
        data: result,
        message: meta.message ?? null,
        resourceType: meta.resourceType ?? null,
        resourceId: meta.resourceId ?? (resourceId != null ? Number(resourceId) : null),
      })
    }
    return result
  }, { pool, conn })
}

module.exports = {
  withTransaction,
  withIdempotentTransaction,
}
