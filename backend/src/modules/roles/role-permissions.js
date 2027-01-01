'use strict'

const { createHash } = require('node:crypto')
const { PERMISSIONS } = require('../../constants/permissions')
const { allowsWarehouseDuty, effectiveRolePermissions } = require('../../constants/warehouseDuties')
const AppError = require('../../utils/AppError')

// 与 ERP 可分配目录核对。旧记录、管理专用和调试权限只能原样保留。
const reserved = new Set([
  PERMISSIONS.ROLE_ASSIGN, PERMISSIONS.AUDIT_LOG_CLEAR,
  PERMISSIONS.WAREHOUSE_TASK_DEBUG, PERMISSIONS.SALE_CREDIT_OVERRIDE,
])
const assignable = new Set(Object.values(PERMISSIONS).filter(code => !reserved.has(code)))
const isAssignable = code => assignable.has(code)

function permissionReview(role, raw, userId) {
  const roleId = Number(role.id)
  const permissions = effectiveRolePermissions(roleId, role.code, raw)
  // 包含由分岗规则过滤的旧记录，防止后台修正被旧草稿覆盖。版本不替代授权。
  const reviewVersion = createHash('sha256').update(JSON.stringify([
    'role-permissions-v1', Number(userId), roleId, role.code, [...raw].sort(),
  ])).digest('hex')
  return { roleId, permissions, reviewVersion }
}

function checkReplacement(role, permissions, reviewVersion, current) {
  if (Number(role.id) === 1) throw new AppError('管理员权限不可修改', 400)
  if (!Array.isArray(permissions) || permissions.some(code => typeof code !== 'string' || !code.trim() || code.length > 100)
    || new Set(permissions).size !== permissions.length) {
    throw new AppError('请检查重复或无效的权限码', 400, 'ROLE_PERMISSION_INVALID')
  }
  if (permissions.some(code => !allowsWarehouseDuty(role.code, code))) {
    throw new AppError('复核和装箱仅限复核员，复核员不可拣货或管理拣货批次', 400, 'WAREHOUSE_DUTY_CONFLICT')
  }
  if (!reviewVersion) {
    throw new AppError('缺少原权限版本，请更新客户端并重新打开角色权限', 409, 'ROLE_PERMISSION_REVIEW_REQUIRED')
  }
  if (reviewVersion !== current.reviewVersion) {
    throw new AppError('角色权限已更新，请保留修改内容，重新核对后再保存', 409, 'ROLE_PERMISSIONS_CHANGED')
  }
  const retained = new Set(current.permissions.filter(code => !isAssignable(code)))
  for (const code of permissions) {
    if (!isAssignable(code) && !retained.delete(code)) {
      throw new AppError('包含未列入可分配目录的权限', 400, 'ROLE_PERMISSION_NOT_ASSIGNABLE')
    }
  }
  if (retained.size) throw new AppError('请保留角色已有的只读权限码', 400, 'ROLE_PERMISSION_RETAINED')
}

module.exports = { permissionReview, checkReplacement, isAssignable }
