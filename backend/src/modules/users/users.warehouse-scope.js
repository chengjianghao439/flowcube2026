'use strict'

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
async function readScope(db, userId, operator) {
  const [rows] = await db.query(
    `SELECT u.id, u.role_id, s.warehouse_id, w.id AS existing_id, w.name, w.is_active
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
  return scope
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

module.exports = { validateIds, readScope, lockWarehouses }
