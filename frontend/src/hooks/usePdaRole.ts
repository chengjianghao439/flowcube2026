/** 角色名称只用于展示。仓库执行资格、岗位编码与动作权限由服务端返回。 */
import { allowsWarehouseDuty, REVIEWER_ROLE } from '@/lib/warehouseDuties'
import { useAuthStore } from '@/store/authStore'
import { hasPermission } from '@/lib/permissions'
import { PERMISSIONS, type PermissionCode } from '@/lib/permission-codes'
import { visibleAccountIdentity } from '@/lib/visibleAccountIdentity'

type PdaRole = 'supervisor' | 'picker' | 'packer' | 'receiver' | 'other'

export type PdaPerm = PermissionCode

// ── roleId → PDA 角色映射 ──────────────────────────────────────────────────
function toPdaRole(roleId: number): PdaRole {
  if (roleId === 1 || roleId === 2) return 'supervisor'
  if (roleId === 3)                 return 'receiver'
  if (roleId === 4)                 return 'picker'
  return 'other'
}

// ── 角色显示配置 ───────────────────────────────────────────────────────────
const PDA_ROLE_LABEL: Record<PdaRole, string> = {
  supervisor: '主管',
  picker:     '拣货员',
  packer:     '复核员',
  receiver:   '收货员',
  other:      '操作员',
}

const PDA_ROLE_COLOR: Record<PdaRole, string> = {
  supervisor: 'bg-primary/10 text-primary border-primary/25',
  picker:     'bg-info/10 text-info-ink border-info/25',
  packer:     'bg-warning/10 text-warning-ink border-warning/25',
  receiver:   'bg-success/10 text-success-ink border-success/25',
  other:      'bg-muted text-muted-foreground border-border',
}

// ── Hook ──────────────────────────────────────────────────────────────────
export function usePdaRole() {
  const user   = useAuthStore(s => s.user)
  const roleId = user?.roleId ?? 4
  const role = user?.roleCode === REVIEWER_ROLE ? 'packer' : toPdaRole(roleId)
  const permissions = Array.isArray(user?.permissions) ? user.permissions : []
  const permissionsLoaded = Array.isArray(user?.permissions)
  const permissionsMissing = !!user && !permissionsLoaded
  const visibleIdentity = user ? visibleAccountIdentity(user) : null
  // 系统管理员（roleId=1）在 ERP 与 PDA 均拥有最大权限；其他岗位须显式授予 pda.warehouse.execute
  const isSuperAdmin = roleId === 1
  const hasWarehouseQualification = isSuperAdmin || permissions.includes(PERMISSIONS.PDA_WAREHOUSE_EXECUTE)
  const checkPdaPerm = (p: PdaPerm): boolean => {
    if (isSuperAdmin) return true
    if (!allowsWarehouseDuty(user?.roleCode, p)) return false
    // 盘点审核不接触实物。未获现场资格的审批人只能看单、确认或驳回。
    if (p === PERMISSIONS.STOCKCHECK_APPROVE || (p === PERMISSIONS.STOCKCHECK_VIEW && !hasWarehouseQualification)) {
      return permissions.includes(PERMISSIONS.STOCKCHECK_VIEW) && permissions.includes(PERMISSIONS.STOCKCHECK_APPROVE)
    }
    if (p === PERMISSIONS.INVENTORY_VIEW) {
      return hasPermission(permissions, p, roleId)
    }
    return hasWarehouseQualification && permissions.includes(p)
  }

  return {
    role,
    roleLabel: visibleIdentity?.role !== '—' && visibleIdentity?.role
      ? visibleIdentity.role
      : visibleIdentity?.account !== '—' && visibleIdentity?.account
        ? PDA_ROLE_LABEL[role]
        : PDA_ROLE_LABEL.other,
    roleColor: PDA_ROLE_COLOR[role],
    permissions,
    permissionsLoaded,
    permissionsMissing,
    hasWarehouseQualification,
    can: (p: PdaPerm) => checkPdaPerm(p),
    canAll: (perms: PdaPerm[]) => perms.every((perm) => checkPdaPerm(perm)),
    canAny: (perms: PdaPerm[]) => perms.some((perm) => checkPdaPerm(perm)),
    isSupervisor: role === 'supervisor',
  }
}
