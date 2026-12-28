'use strict'

const crypto = require('node:crypto')
const AppError = require('../../utils/AppError')
const { assertBoundWarehouseInScope, effectiveWarehouseScope } = require('../../utils/warehouseScope')

const ONE = 'print.sortingBin'
const BATCH = 'print.sortingBins'
const TEST = 'print.printerTest'
const RETRY = 'print.jobRetry'
const definitions = {
  [ONE]: ['sorting_bin', 'SORTING_BIN_MANAGE'],
  [BATCH]: ['sorting_bin', 'SORTING_BIN_MANAGE'],
  [TEST]: ['printer', 'PRINT_PRINTER_MANAGE'],
  [RETRY]: ['print_job', 'PRINT_JOB_RETRY'],
}
const isWorkAction = action => Object.hasOwn(definitions, action)
const invalid = () => new AppError('原打印请求与当前记录不一致，请核对打印任务和现场纸张', 409, 'PRINT_ISSUE_RECEIPT_INVALID')
const positive = x => Number.isSafeInteger(x) && x > 0

function identity(action, raw) {
  if (!isWorkAction(action) || !Array.isArray(raw) || raw.length < 1 || raw.length > (action === BATCH ? 100 : 1)
      || !raw.every(positive) || new Set(raw).size !== raw.length) throw invalid()
  const ids = [...raw].sort((a, b) => a - b)
  const { stableStringify } = require('../../utils/operationRequest')
  const fingerprint = crypto.createHash('sha256').update(stableStringify({ action, ids })).digest('hex')
  return { fingerprint, resourceId: ids[0], resourceType: definitions[action][0] }
}

// 回执只保留任务、用途来源与原仓。不给通用回执带出 ZPL、设备名、领取凭据或当前业务正文。
function summary(action, members, printMode) {
  const first = members[0]
  const jobs = members.map(m => m.jobId).filter(id => id != null)
  if (action === ONE) return { queued: jobs.length === 1, jobId: first.jobId }
  if (action === BATCH) return { total: members.length, queuedCount: jobs.length, unprintableCount: members.length - jobs.length, jobIds: jobs }
  if (action === TEST) {
    if (!['driver', 'zpl_raw', 'tspl_raw'].includes(printMode)) throw invalid()
    return { jobId: first.jobId, printerId: first.id, printMode }
  }
  return { id: first.id }
}

async function checkedResult(db, data, action, scope, actorId, anchor) {
  if (data?.version !== 1 || data.action !== action || !positive(actorId) || data.actorId !== actorId
      || !Array.isArray(data.members) || data.members.some(m => !m || typeof m !== 'object')) throw invalid()
  const members = data.members
  const ids = members.map(m => m.id)
  const ref = identity(action, ids)
  if (ref.fingerprint !== data.fingerprint || ref.resourceId !== anchor.resourceId || ref.resourceType !== anchor.resourceType) throw invalid()
  const bins = action === ONE || action === BATCH
  for (const m of members) {
    if (!(m.warehouseId === null && !bins) && !positive(m.warehouseId)) throw invalid()
    if (!(m.jobId === null && bins) && !positive(m.jobId)) throw invalid()
    if (action === RETRY && m.jobId !== m.id) throw invalid()
    assertBoundWarehouseInScope(scope, m.warehouseId, '原打印仓库')
  }
  if (bins) {
    const [sources] = await db.query('SELECT id, warehouse_id FROM sorting_bins WHERE id IN (?)', [ids])
    const current = new Map(sources.map(row => [Number(row.id), Number(row.warehouse_id)]))
    for (const m of members) {
      if (!current.has(m.id)) throw invalid()
      assertBoundWarehouseInScope(scope, current.get(m.id), '分拣格')
      if (current.get(m.id) !== m.warehouseId) throw invalid()
    }
  }
  const jobs = members.filter(m => m.jobId != null)
  if (new Set(jobs.map(m => m.jobId)).size !== jobs.length) throw invalid()
  if (jobs.length) {
    const [rows] = await db.query(
      'SELECT j.id, j.warehouse_id, j.printer_id, j.ref_type, j.ref_id, j.created_by, j.dispatch_reason, '
      + 'p.id AS device_id, p.warehouse_id AS device_wh, pc.warehouse_id AS client_wh '
      + 'FROM print_jobs j LEFT JOIN printers p ON p.id=j.printer_id LEFT JOIN print_clients pc ON pc.client_id=p.client_id '
      + 'WHERE j.id IN (?)', [jobs.map(m => m.jobId)])
    const byId = new Map(rows.map(row => [Number(row.id), row]))
    for (const m of jobs) {
      const j = byId.get(m.jobId)
      if (!j || !j.device_id) throw invalid()
      assertBoundWarehouseInScope(scope, j.warehouse_id, '原打印任务')
      assertBoundWarehouseInScope(scope, j.device_wh, '当前打印机')
      if (j.client_wh != null) assertBoundWarehouseInScope(scope, j.client_wh, '当前打印工作站')
      if ((j.warehouse_id == null ? null : Number(j.warehouse_id)) !== m.warehouseId) throw invalid()
      if (m.warehouseId != null && [j.device_wh, j.client_wh].some(wh => wh != null && Number(wh) !== m.warehouseId)) throw invalid()
      if (action !== RETRY && Number(j.created_by) !== actorId) throw invalid()
      if (bins && (j.ref_type !== 'sorting_bin' || Number(j.ref_id) !== m.id)) throw invalid()
      if (action === TEST && (Number(j.printer_id) !== m.id || j.dispatch_reason !== 'test_print'
          || j.ref_type != null || j.ref_id != null)) throw invalid()
    }
    // identity 已限定人工重试恰好对应一个任务。批量格位的来源在上方一次读取。
    if (action === RETRY) {
      const [member] = jobs
      const job = byId.get(member.jobId)
      const sources = {
        sorting_bin: 'SELECT warehouse_id FROM sorting_bins WHERE id=?',
        inventory_container: 'SELECT warehouse_id FROM inventory_containers WHERE id=? AND deleted_at IS NULL',
        package: 'SELECT t.warehouse_id FROM packages p JOIN warehouse_tasks t ON t.id=p.warehouse_task_id AND t.deleted_at IS NULL WHERE p.id=?',
      }
      if (Object.hasOwn(sources, job.ref_type)) {
        const [[row]] = await db.query(sources[job.ref_type], [job.ref_id])
        if (!row) throw invalid()
        assertBoundWarehouseInScope(scope, row.warehouse_id, '当前打印来源')
        if (Number(row.warehouse_id) !== member.warehouseId) throw invalid()
      }
    }
  }
  return summary(action, members, data.printMode)
}

async function beginIssue(db, action, ids, { userId, requestKey, scopeWarehouseIds = null }) {
  if (!requestKey) return { finish: async () => {} }
  const actorId = Number(userId)
  if (!positive(actorId)) throw new AppError('无法确认打印请求人', 401, 'PRINT_REQUEST_ACTOR_REQUIRED')
  if (typeof requestKey !== 'string' || !requestKey.trim() || requestKey.trim().length > 80) {
    throw new AppError('打印请求键无效', 400, 'PRINT_REQUEST_KEY_INVALID')
  }
  const ref = identity(action, ids)
  const { beginOperationRequest, completeOperationRequest } = require('../../utils/operationRequest')
  const op = await beginOperationRequest(db, {
    userId: actorId, requestKey, action,
    binding: { ...ref, fingerprint: ref.fingerprint.slice(0, 16) },
  })
  if (op.replay) {
    if (op.responseData?.fingerprint !== ref.fingerprint) throw invalid()
    return { replay: await checkedResult(db, op.responseData, action, scopeWarehouseIds, actorId, ref) }
  }
  // 旧版无键照常办理。新端有时间戳的意图超过回执保存期时，不得在清理后按原键重建。
  const match = /^reprint-v2-(\d{13})-[\w-]+$/.exec(requestKey.trim())
  if (requestKey.trim().startsWith('reprint-v2-')) {
    const age = match ? Date.now() - Number(match[1]) : Infinity
    if (age < -60000 || age >= 7 * 86400000 - 120000) {
      throw new AppError('原打印意图已过期，请核对任务和现场纸张', 409, 'PRINT_ISSUE_EXPIRED')
    }
  }
  return {
    async finish(members, printMode) {
      if (identity(action, members.map(m => m.id)).fingerprint !== ref.fingerprint) throw invalid()
      const data = { version: 1, action, actorId, fingerprint: ref.fingerprint, members, printMode }
      await completeOperationRequest(db, op, { resourceType: ref.resourceType, resourceId: ref.resourceId, data })
    },
  }
}

async function assertWorkReceipt(db, receipt, scope, context) {
  const { matchedAction: action, requestedUserId, isPda, pdaWarehouseId } = context
  if (!isWorkAction(action)) return
  if (receipt.status !== 'success') {
    if (receipt.data != null) throw invalid()
    return
  }
  if (isPda && pdaWarehouseId == null) throw new AppError('设备未绑定仓库', 403, 'PDA_WAREHOUSE_MISMATCH')
  const effective = effectiveWarehouseScope(scope, pdaWarehouseId)
  if (context.requestedFingerprint && context.requestedFingerprint !== receipt.data?.fingerprint) throw invalid()
  const result = await checkedResult(db, receipt.data, action, effective, Number(requestedUserId), receipt)
  receipt.data = { version: 1, action, fingerprint: receipt.data.fingerprint, result }
}

async function checkProtocol(req, res, context, response) {
  const action = context.matchedAction || context.requestedAction
  if (!isWorkAction(action)) return
  const { requirePermission } = require('../../middleware/auth')
  const { PERMISSIONS } = require('../../constants/permissions')
  await new Promise((resolve, reject) => requirePermission(PERMISSIONS[definitions[action][1]])(req, res, e => e ? reject(e) : resolve()))
  response.printIssueVersion = 1
  if (response.status === 'not_found') response.printIssueTimeMs = Date.now()
}

module.exports = { ONE, BATCH, TEST, RETRY, beginIssue, isWorkAction, assertWorkReceipt, checkProtocol }
