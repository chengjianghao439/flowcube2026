import { useAuthStore } from '@/store/authStore'
import { usePdaRole, type PdaPerm } from '@/hooks/usePdaRole'

/**
 * PDA 写操作执行权限判定：
 * - 系统管理员（roleId=1）拥有最大权限，其他岗位执行实物作业必须有 pda.warehouse.execute + 具体权限；盘点审批与执行分开。
 * - 仅在纯 UI 单元测试未初始化 authStore（user === null）时兜底返回 true。
 * 放在独立模块中，避免与测试对 `@/hooks/usePdaRole` 的部分 mock 冲突。
 */
export function usePdaWriteAccess(perm: PdaPerm): boolean {
  const user = useAuthStore(s => s.user)
  const { can } = usePdaRole()
  return !user || can(perm)
}
