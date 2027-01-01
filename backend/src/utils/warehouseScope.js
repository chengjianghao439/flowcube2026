/**
 * 用户-仓库数据权限（user_warehouse_scope，迁移 122）
 *
 * 语义：表中无该用户任何行 = 不限仓（返回 null）；有行 = 只能访问 scope 内仓库。
 * 超管（roleId 1）恒不限仓。每次读取已提交范围，不使用无法跨进程失效的缓存。
 */
const AppError = require('./AppError')

/** @returns {Promise<number[]|null>} null=不限仓 */
async function loadUserWarehouseScope(userId, roleId) {
  if (roleId === 1) return null
  // 其他函数只计算范围或校验参数，不应因为加载模块就初始化连接池。
  const { pool } = require('../config/db')
  const key = Number(userId)
  const [rows] = await pool.query(
    'SELECT warehouse_id FROM user_warehouse_scope WHERE user_id = ?',
    [key],
  )
  const scope = rows.length ? rows.map(r => Number(r.warehouse_id)) : null
  return scope
}

// 兼容既有授权写入调用方；范围已不跨请求缓存。
function clearScopeCache() {}

/**
 * 生成列表查询的 scope 过滤片段。
 * @param {number[]|null|undefined} warehouseIds - req.user.warehouseIds
 * @param {string} column - 仓库列（含表别名），如 'so.warehouse_id'
 * @returns {{ sql: string, params: number[] }} sql 为空串表示不限
 */
function scopeFilter(warehouseIds, column) {
  if (!Array.isArray(warehouseIds)) return { sql: '', params: [] }
  if (!warehouseIds.length) return { sql: ' AND 1=0', params: [] } // 空 scope 极端情况：什么都看不到
  return { sql: ` AND ${column} IN (?)`, params: [warehouseIds] }
}

/**
 * 单据级 scope 断言：列表靠 scopeFilter 过滤，但「知道 id 就直接查详情/改状态」
 * 是绕开列表的另一条路，必须在拿到单据后再验一次它属于哪个仓。
 *
 * 两种情况刻意放行：
 * - warehouseIds 不是数组 → 该用户不限仓（超管，或没配 user_warehouse_scope）
 * - 单据自身没有仓库归属（null）→ 例如混单收货单的头字段为空，此时按明细行判定，
 *   由调用方自行决定是否逐行校验，这里不武断拦截
 *
 * @param {number[]|null|undefined} warehouseIds - req.user.warehouseIds
 * @param {number|null} targetWarehouseId - 单据所属仓库
 * @param {string} entityName - 报错文案里的单据名
 */
function assertInScope(warehouseIds, targetWarehouseId, entityName = '该单据') {
  if (!Array.isArray(warehouseIds)) return
  if (targetWarehouseId == null) return
  if (!warehouseIds.map(Number).includes(Number(targetWarehouseId))) {
    throw new AppError(`无权访问其他仓库的${entityName}`, 403, 'WAREHOUSE_SCOPE_DENIED')
  }
}

/** 全局设备/打印任务没有混单明细兜底：无仓资源只允许不限仓用户。 */
function assertBoundWarehouseInScope(warehouseIds, targetWarehouseId, entityName) {
  if (Array.isArray(warehouseIds) && targetWarehouseId == null) {
    throw new AppError(`无权访问不限仓的${entityName}`, 403, 'WAREHOUSE_SCOPE_DENIED')
  }
  assertInScope(warehouseIds, targetWarehouseId, entityName)
}

/**
 * 调拨的 scope 判定：源仓或目标仓任一在范围内即可见。
 * 调拨天然跨仓，若要求两端都在 scope 内，发货方就看不见自己发出的单子。
 */
function transferScopeFilter(warehouseIds, fromColumn, toColumn) {
  if (!Array.isArray(warehouseIds)) return { sql: '', params: [] }
  if (!warehouseIds.length) return { sql: ' AND 1=0', params: [] }
  return {
    sql: ` AND (${fromColumn} IN (?) OR ${toColumn} IN (?))`,
    params: [warehouseIds, warehouseIds],
  }
}

function assertTransferInScope(warehouseIds, fromWarehouseId, toWarehouseId) {
  if (!Array.isArray(warehouseIds)) return
  const ids = warehouseIds.map(Number)
  const from = fromWarehouseId != null ? Number(fromWarehouseId) : null
  const to = toWarehouseId != null ? Number(toWarehouseId) : null
  if ((from != null && ids.includes(from)) || (to != null && ids.includes(to))) return
  throw new AppError('无权访问其他仓库的调拨单', 403, 'WAREHOUSE_SCOPE_DENIED')
}

/**
 * 计算有效仓库范围：当请求携带已认证的 PDA 设备绑定仓库（pdaWarehouseId）时，
 * 将用户仓库范围与设备仓求交集；不限仓用户缩小到 [pdaWarehouseId]，
 * 限仓用户若不包含该设备仓则返回空数组 []。非 PDA 请求原样返回 scopeWarehouseIds。
 *
 * @param {number[]|null|undefined} scopeWarehouseIds - req.user.warehouseIds
 * @param {number|null|undefined} pdaWarehouseId - req.pda.warehouseId
 * @returns {number[]|null}
 */
function effectiveWarehouseScope(scopeWarehouseIds, pdaWarehouseId) {
  if (pdaWarehouseId == null) return scopeWarehouseIds ?? null
  const pdaWh = Number(pdaWarehouseId)
  if (!Number.isFinite(pdaWh) || pdaWh <= 0) return []
  if (Array.isArray(scopeWarehouseIds)) {
    return scopeWarehouseIds.map(Number).includes(pdaWh) ? [pdaWh] : []
  }
  return [pdaWh]
}

/** 报表、库存和仓库资料共用。authMiddleware 明确给出 null 才表示账号不限仓。 */
function requestWarehouseScope(req) {
  const scope = req.user?.warehouseIds
  if (scope !== null && !Array.isArray(scope)) return []
  if (!req.pda) return scope
  const warehouseId = req.pda.warehouseId
  if (!Number.isSafeInteger(warehouseId) || warehouseId <= 0) return []
  return effectiveWarehouseScope(scope, warehouseId)
}

module.exports = {
  loadUserWarehouseScope,
  clearScopeCache,
  scopeFilter,
  assertInScope,
  assertBoundWarehouseInScope,
  transferScopeFilter,
  assertTransferInScope,
  effectiveWarehouseScope,
  requestWarehouseScope,
}
