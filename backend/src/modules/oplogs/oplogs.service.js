const { cleanupRetentionRows } = require('../../utils/retentionCleanup')
const { pool } = require('../../config/db')
const { normalizePagination } = require('../../utils/pagination')

const findAll = async ({ page, pageSize, keyword, module: mod, startDate = '', endDate = '', hideDevelopment = false, hidePrintPolling = false }) => {
  const { page: currentPage, pageSize: ps, offset } = normalizePagination({ page, pageSize })
  const conds = []
  const params = []
  const cntParams = []
  const cleanKw = String(keyword ?? '').trim()
  if (cleanKw) {
    const like = `%${cleanKw}%`
    conds.push('(user_name LIKE ? OR path LIKE ?)')
    params.push(like, like)
    cntParams.push(like, like)
  }
  if (hideDevelopment) conds.push("(user_name IS NULL OR (user_name NOT REGEXP '^(codex_|smoke_|esc_|pc_)' AND LOWER(user_name) <> 'cua_pda_test'))")
  if (hidePrintPolling) conds.push("NOT (COALESCE(method, '') = 'POST' AND COALESCE(path, '') IN ('/api/printers/client-heartbeat', '/api/print-jobs/claim-client') AND COALESCE(status_code, 0) >= 200 AND COALESCE(status_code, 0) < 300)")
  if (mod) {
    conds.push('module=?')
    params.push(mod)
    cntParams.push(mod)
  }
  if (startDate) {
    conds.push('created_at >= ?')
    const s = `${String(startDate).slice(0, 10)} 00:00:00`
    params.push(s)
    cntParams.push(s)
  }
  if (endDate) {
    conds.push('created_at <= ?')
    const e = `${String(endDate).slice(0, 10)} 23:59:59`
    params.push(e)
    cntParams.push(e)
  }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : ''
  const [rows] = await pool.query(
    `SELECT id,user_id,user_name,method,path,module,request_body,status_code,ip,created_at
     FROM operation_logs
     ${where}
     ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`, [...params, ps, offset])
  const [[{ total }]] = await pool.query(
    `SELECT COUNT(*) AS total FROM operation_logs ${where}`, cntParams)
  const list = rows.map(r => ({
    id: r.id, userId: r.user_id, userName: r.user_name || '未知', method: r.method,
    path: r.path, module: r.module, requestBody: r.request_body,
    statusCode: r.status_code, ip: r.ip, createdAt: r.created_at
  }))
  return { list, pagination: { page: currentPage, pageSize: ps, total } }
}

/**
 * 清理 30 天前的操作日志（2026-08-22 加固）：改分批删除——一次性 DELETE 全量
 * 30 天前记录会在高并发下长事务 + 锁大量行，分批（每批 2000 行）循环直到删完。
 */
const deleteOld = limit => pool.query(
  'DELETE FROM operation_logs WHERE created_at < DATE_SUB(NOW(), INTERVAL 30 DAY) LIMIT ?',
  [limit],
)

const clearOld = async ({ scheduled = false } = {}) => {
  if (scheduled) return cleanupRetentionRows(deleteOld)
  const BATCH = 2000
  let deleted = 0
  for (;;) {
    const [r] = await deleteOld(BATCH)
    deleted += r.affectedRows
    if (r.affectedRows < BATCH) break
  }
  return deleted
}

module.exports = { findAll, clearOld }
