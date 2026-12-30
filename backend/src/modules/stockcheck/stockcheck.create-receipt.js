const AppError = require('../../utils/AppError')
const { assertInScope } = require('../../utils/warehouseScope')

const BASE = 'stockcheck.create'
const ACTION = 'stockcheck.create.v2'
const CREATE_ACTION = /^stockcheck\.create(?:\.(?:[a-f0-9]{16}|v2))?$/
const conflict = () => new AppError('该请求已用于其他盘点内容，请先核对原单', 409, 'REQUEST_BODY_CONFLICT')
const invalid = () => new AppError('原创建结果与盘点单记录不一致，请联系管理员核对', 409, 'STOCKCHECK_CREATE_RECEIPT_INVALID')

function positiveId(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return null
  if (typeof value === 'string' && !/^[1-9]\d*$/.test(value)) return null
  const id = Number(value)
  return Number.isSafeInteger(id) && id > 0 ? id : null
}

// 盘点候选会随作业进度变化。以同一动作抢占唯一键，不能让重新查询的候选变成第二张单。
async function beginStockcheckCreate(conn, { requestKey, userId, payload }) {
  const { beginCreationOperationRequest, beginOperationRequest, stableStringify } = require('../../utils/operationRequest')
  const key = String(requestKey).trim()
  const uid = positiveId(userId)
  if (!uid) throw new AppError('登录身份无效', 401)
  if (!key || key.length > 128) throw new AppError('盘点请求键无效', 400, 'REQUEST_KEY_INVALID')
  const fingerprint = require('node:crypto').createHash('sha256').update(stableStringify(payload)).digest('hex')
  // 旧版按正文拆分动作。升级后的原键必须先查旧行，遇到多笔或内容不符时禁止追加。
  const [legacy] = await conn.query(
    `SELECT action FROM operation_requests
      WHERE request_key=? AND user_id=? AND (action=? OR action LIKE ?) AND action<>?
      ORDER BY id LIMIT 2`,
    [key, uid, BASE, BASE + '.%', ACTION],
  )
  if (legacy.length) {
    if (legacy.length !== 1 || ![BASE, BASE + '.' + fingerprint.slice(0, 16)].includes(legacy[0].action)) throw conflict()
    const state = await beginCreationOperationRequest(conn, { requestKey: key, userId: uid, action: BASE, payload })
    if (!state.replay || state.action !== legacy[0].action) throw invalid()
    return {
      ...state,
      ...(state.action === BASE ? { legacyBody: payload } : {}),
      ...(state.responseData?.requestFingerprint !== undefined ? { fingerprint } : {}),
    }
  }
  const state = await beginOperationRequest(conn, { requestKey: key, userId: uid, action: ACTION })
  return { ...state, fingerprint }
}

function sameIds(left, right) {
  if (!Array.isArray(right) || left.length !== right.length) return false
  const ids = new Set(left.map(Number))
  return ids.size === left.length && new Set(right.map(Number)).size === ids.size && right.every(id => ids.has(Number(id)))
}

// 极早的创建回执没有正文指纹，不能把同一仓库的其他盘点当作原请求。
async function assertLegacyBody(db, doc, body) {
  if (Number(doc.check_type) !== body.checkType || doc.scope_type !== body.scopeType ||
      doc.source_type !== body.sourceType || (doc.remark || null) !== body.remark) throw conflict()
  if (body.checkType === 1) return
  if (body.scopeType === 'location') {
    if (!sameIds(require('./stockcheck.scope').locationScope(doc), body.locationIds)) throw conflict()
    return
  }
  const scope = body.scopeType === 'abc' ? String(body.scopeValue).trim().toUpperCase()
    : body.scopeType === 'zone' ? String(body.scopeValue).trim() : body.scopeValue
  if (scope !== doc.scope_value) throw conflict()
  const [items] = await db.query('SELECT product_id FROM inventory_check_items WHERE check_id=? ORDER BY id FOR SHARE', [doc.id])
  if (!sameIds(items.map(r => r.product_id), body.productIds)) throw conflict()
}

async function assertStockcheckCreateResult(db, receipt, scopeWarehouseIds, {
  lock = false, warehouseId, fingerprint, action, userId, legacyBody,
} = {}) {
  const id = positiveId(receipt?.resourceId)
  if (receipt?.resourceType !== 'stockcheck' || !id || positiveId(receipt?.data?.id) !== id) throw invalid()
  const [[doc]] = await db.query(
    `SELECT id, warehouse_id, check_no, operator_id, check_type, source_type, scope_type, scope_value, scope_location_ids_json, remark
       FROM inventory_checks WHERE id = ?` + (lock ? ' FOR SHARE' : ''),
    [id],
  )
  if (positiveId(doc?.id) !== id || !positiveId(doc?.warehouse_id)) {
    throw invalid()
  }
  assertInScope(scopeWarehouseIds, doc.warehouse_id, '盘点单')
  if (warehouseId !== undefined && positiveId(warehouseId) !== positiveId(doc.warehouse_id)) throw invalid()
  const data = receipt.data
  if (doc.check_no != null && data.checkNo !== doc.check_no) throw invalid()
  if (userId !== undefined && positiveId(doc.operator_id) !== positiveId(userId)) throw invalid()
  if (legacyBody && data.requestFingerprint === undefined) await assertLegacyBody(db, doc, legacyBody)
  if (action === ACTION || data.requestFingerprint !== undefined) {
    if (data.warehouseId !== Number(doc.warehouse_id) || !/^[a-f0-9]{64}$/.test(data.requestFingerprint || '')
      || ![0, 1].includes(data.status) || !data.checkNo) throw invalid()
  }
  if (fingerprint !== undefined && data.requestFingerprint !== fingerprint) throw conflict()
}

async function assertStockcheckCreateReceipt(db, receipt, scopeWarehouseIds, context = {}) {
  const { requestedAction, requestedWarehouseId, requestedFingerprint, matchedAction } = context
  if (CREATE_ACTION.test(String(matchedAction ?? '')) && receipt?.status === 'success') {
    await assertStockcheckCreateResult(db, receipt, scopeWarehouseIds, {
      userId: context.requestedUserId, warehouseId: requestedWarehouseId, fingerprint: requestedFingerprint, action: matchedAction,
    })
  }
  // 旧服务、歧义与未限定原仓及内容的查询都不能证明原键可以重试。
  if (requestedAction !== BASE || (requestedWarehouseId === undefined && requestedFingerprint === undefined)) return
  const warehouseId = positiveId(requestedWarehouseId)
  if (!warehouseId || typeof requestedFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(requestedFingerprint)) {
    throw new AppError('核对盘点下发结果需要原仓库和完整的请求摘要', 400, 'STOCKCHECK_CREATE_QUERY_INVALID')
  }
  assertInScope(scopeWarehouseIds, warehouseId, '盘点单')
  if (context.ambiguous || (matchedAction && !CREATE_ACTION.test(matchedAction))) throw invalid()
  receipt.stockcheckCreateVersion = 2
}

module.exports = { beginStockcheckCreate, assertStockcheckCreateResult, assertStockcheckCreateReceipt }
