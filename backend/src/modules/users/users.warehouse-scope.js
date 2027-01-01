'use strict'

const { createHash } = require('node:crypto')
const AppError = require('../../utils/AppError')

function warehouseId(value) {
  return Number.isSafeInteger(value) && value > 0 && value <= 2147483647
}

function validateIds(ids) {
  if (!Array.isArray(ids) || ids.length > 100 || !ids.every(warehouseId) || new Set(ids).size !== ids.length) {
    throw new AppError('请检查仓库编号、重复项与选择数量', 400, 'USER_SCOPE_INVALID')
  }
  return [...ids].sort((a, b) => a - b)
}

// 以范围记录决定有无限制。只过滤仓库资料，不能把所有资料均已失效的范围解释成不限仓。
async function readScope(db, userId, operator, review = false) {
  const [rows] = await db.query(
    `SELECT u.id, u.role_id, u.is_active AS enabled, u.username, u.real_name,
            s.warehouse_id, w.id AS existing_id, w.name, w.is_active
       FROM sys_users u
       LEFT JOIN user_warehouse_scope s ON s.user_id = u.id
       LEFT JOIN inventory_warehouses w ON w.id = s.warehouse_id AND w.deleted_at IS NULL
      WHERE u.id = ? AND u.deleted_at IS NULL
      ORDER BY s.warehouse_id`,
    [userId],
  )
  if (!rows.length) throw new AppError('用户不存在', 404)
  const roleId = Number(rows[0].role_id)
  const scope = roleId === 1 ? [] : rows.filter(row => row.warehouse_id != null).map(row => ({
    warehouseId: Number(row.warehouse_id),
    warehouseName: row.existing_id == null ? `已删除仓库（编号 ${row.warehouse_id}）` : row.name,
    deleted: row.existing_id == null,
    isActive: row.existing_id != null && Number(row.is_active) === 1,
  }))
  const allowed = operator?.warehouseIds
  if (!operator || (allowed !== null && (!Array.isArray(allowed) || !scope.length || scope.some(row => !allowed.includes(row.warehouseId))))) {
    throw new AppError('无法查看超出自身仓库范围的账号授权', 403, 'USER_SCOPE_READ_DENIED')
  }
  if (!scope.every(row => warehouseId(row.warehouseId))) {
    throw new AppError('原仓库范围数据异常，请核对后再操作', 409, 'USER_SCOPE_INCOMPLETE')
  }
  if (!review) return scope

  const account = rows[0]
  const target = Number(account.id)
  const actor = Number(operator.userId)
  // 仅核对经办人看到的同一账号、岗位及原始范围。可见性与授予权限仍各自独立验证。
  const reviewVersion = createHash('sha256').update(JSON.stringify([
    'user-warehouse-scope-v1', actor, Number(operator.roleId),
    allowed === null ? null : [...allowed].sort((a, b) => a - b),
    target, roleId, account.enabled, account.username, account.real_name, scope,
  ])).digest('hex')
  return {
    userId: target, unrestricted: !scope.length, warehouses: scope,
    isAdmin: roleId === 1, canGrantAll: allowed === null, reviewVersion,
  }
}

// 旧调用原样提交已授权仓库不产生任何写入。发生实际变化前必须核对原状态，
// 从部分仓库放开到不限仓还要单独声明意图，不能从空勾选推断。
function checkChange(current, ids, { unrestricted, reviewVersion } = {}) {
  const same = current.warehouses.length === ids.length && current.warehouses.every((row, index) => row.warehouseId === ids[index])
  if (!ids.length && unrestricted !== true) {
    throw new AppError('请明确确认是否允许访问全部仓库', 400, 'USER_SCOPE_ALL_CONFIRM_REQUIRED')
  }
  if (ids.length && unrestricted === true) throw new AppError('不限仓与限定仓库不能同时选择', 400, 'USER_SCOPE_INVALID')
  if (!reviewVersion && same && ids.length) return false
  if (!reviewVersion) throw new AppError('请更新客户端并重新读取账号的仓库范围', 409, 'USER_SCOPE_REVIEW_REQUIRED')
  if (current.reviewVersion !== reviewVersion) {
    throw new AppError('账号或仓库范围已更新，请重新核对后再保存', 409, 'USER_SCOPE_CHANGED')
  }
  return !same
}

// 仓库停用后仍保留历史数据访问范围。删除与新授权用同一仓库行串行，防止检查后删除。
async function lockWarehouses(conn, ids) {
  if (!ids.length) return
  const [rows] = await conn.query(
    'SELECT id FROM inventory_warehouses WHERE id IN (?) AND deleted_at IS NULL ORDER BY id FOR SHARE',
    [ids],
  )
  if (rows.length !== ids.length) {
    throw new AppError('所选仓库已删除或不存在，请刷新后重选', 400, 'USER_SCOPE_WAREHOUSE_MISSING')
  }
}

module.exports = { validateIds, readScope, lockWarehouses, checkChange }
