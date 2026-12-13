'use strict'

const { createHash } = require('node:crypto')
const AppError = require('../../utils/AppError')
const { withTransaction } = require('../../utils/tx')
const {
  STATUS, beginOperationRequest, completeOperationRequest, failOperationRequest, creationFingerprint, stableStringify,
} = require('../../utils/operationRequest')

const mismatch = () => new AppError('该请求已用于另一笔资金操作，请核对原结果', 409, 'FINANCE_REQUEST_MISMATCH')

// 旧版本把部分字段的指纹拼进 action。只读历史结果，不能因新正文或缺少历史字段而另起一笔。
async function readLegacy(conn, { requestKey, action, userId }, payload, dateOmitted) {
  const legacyAction = input => `${action}.${creationFingerprint(input)}`
  const expected = legacyAction(payload)
  const [[row]] = await conn.query(
    `SELECT action, status, response_json, DATE_FORMAT(created_at, '%Y-%m-%d') AS created_day
       FROM operation_requests WHERE request_key=? AND user_id=? AND action LIKE ?
       ORDER BY (action=?) DESC LIMIT 1`,
    [requestKey, userId, `${action}.%`, expected],
  )
  if (!row) return null
  if (row.action !== expected && !(dateOmitted && row.action === legacyAction({ ...payload, happenedAt: row.created_day }))) throw mismatch()
  if (Number(row.status) !== STATUS.SUCCESS) throw new AppError('原资金操作仍需核对', 409, 'REQUEST_IN_PROGRESS')
  const data = JSON.parse(row.response_json)
  if (!data) throw mismatch()
  return data
}

/** 新请求以用户、固定动作、请求键串行化，完整正文摘要只用来核对同一意图。 */
async function withFundRequest({ requestKey, userId, action, body, legacyPayload, resourceType }, write) {
  const key = requestKey?.trim()
  if (!key) return withTransaction(write)
  if (key.length > 80) throw new AppError('资金请求标识过长', 400, 'REQUEST_KEY_INVALID')
  if (!Number.isSafeInteger(Number(userId)) || Number(userId) <= 0) throw new AppError('请重新登录', 401)
  const identity = { requestKey: key, userId, action }
  const requestFingerprint = createHash('sha256').update(stableStringify(body)).digest('hex')
  const outcome = await withTransaction(async conn => {
    if (legacyPayload) {
      const legacy = await readLegacy(conn, identity, legacyPayload, !body.happenedAt)
      if (legacy) return legacy
    }
    const request = await beginOperationRequest(conn, identity)
    if (request.replay) {
      const previous = request.responseData
      // 升级前的裸动作没有摘要，仍只回放当时的成功回执。
      if (!previous || (previous.requestFingerprint != null && previous.requestFingerprint !== requestFingerprint)) throw mismatch()
      return previous
    }
    await conn.query('SAVEPOINT fund_write')
    let data
    try {
      data = { ...await write(conn), requestFingerprint }
    } catch (error) {
      if (!(error instanceof AppError) || ![400, 404, 409].includes(error.statusCode) || error.code === 'REQUEST_IN_PROGRESS') throw error
      // 仅保留明确拒绝的回执。两侧流水、余额和单号都退回占键之后的保存点。
      await conn.query('ROLLBACK TO SAVEPOINT fund_write')
      await failOperationRequest({ ...identity, conn, errorMessage: error.message })
      return { failure: error }
    }
    await completeOperationRequest(conn, request, { data, resourceType, resourceId: data.outTransactionId ?? data.id })
    return data
  })
  if (outcome.failure) {
    outcome.failure.data = { ...outcome.failure.data, fundNotExecuted: true }
    throw outcome.failure
  }
  return outcome
}

module.exports = { withFundRequest }
