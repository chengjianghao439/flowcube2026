const { PERMISSIONS } = require('./permissions')

const REVIEWER_ROLE = 'preset_warehouse_reviewer'
const reviewPermissions = new Set([
  PERMISSIONS.WAREHOUSE_TASK_CHECK, PERMISSIONS.WAREHOUSE_TASK_CHECK_DONE,
  PERMISSIONS.WAREHOUSE_TASK_PACK, PERMISSIONS.WAREHOUSE_TASK_PACK_DONE,
])
const pickingPermissions = new Set([PERMISSIONS.WAREHOUSE_TASK_PICK, PERMISSIONS.PICKING_WAVE_MANAGE])

// 只收窄权限，不能以岗位身份替代设备、仓库范围或动作权限校验。
function allowsWarehouseDuty(roleCode, permission) {
  return roleCode === REVIEWER_ROLE ? !pickingPermissions.has(permission) : !reviewPermissions.has(permission)
}

function effectiveRolePermissions(roleId, roleCode, permissions) {
  if (Number(roleId) === 1) return permissions
  return permissions.filter(permission => allowsWarehouseDuty(roleCode, permission))
}

module.exports = { REVIEWER_ROLE, REVIEW_ONLY: [...reviewPermissions], allowsWarehouseDuty, effectiveRolePermissions }
