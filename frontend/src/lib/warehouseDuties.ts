import { PERMISSIONS as P } from './permission-codes'

export const REVIEWER_ROLE = 'preset_warehouse_reviewer'
const reviewPermissions = new Set<string>([
  P.WAREHOUSE_TASK_CHECK, P.WAREHOUSE_TASK_CHECK_DONE, P.WAREHOUSE_TASK_PACK, P.WAREHOUSE_TASK_PACK_DONE,
])
const pickingPermissions = new Set<string>([P.WAREHOUSE_TASK_PICK, P.PICKING_WAVE_MANAGE])

// 与后端岗位限制保持一致。管理员例外由调用方按 roleId 判定。
export function allowsWarehouseDuty(roleCode: string | undefined, permission: string) {
  return roleCode === REVIEWER_ROLE ? !pickingPermissions.has(permission) : !reviewPermissions.has(permission)
}
