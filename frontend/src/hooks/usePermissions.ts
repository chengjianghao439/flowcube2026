import { onlineManager, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { payloadClient as client } from '@/api/client'
import { getRolesApi, createRoleApi, deleteRoleApi } from '@/api/settings'
import { useOperatorReadScope, type OperatorReadScope } from './useOperatorReadScope'

const ROLES_QUERY_KEY = 'roles'
const ROLE_PERMS_QUERY_KEY = 'role-perms'

export interface Role {
  id: number
  code: string
  name: string
  remark: string
  /** 1=系统内置角色（不可删除），0=自定义 */
  is_system: number
}

interface RoleReview { permissions: string[]; reviewVersion?: string }
interface PermissionUpdate { roleId: number; permissions: string[]; reviewVersion: string }

function parseReview(value: unknown, roleId: number): RoleReview {
  const response = value as Partial<RoleReview> & { roleId?: number }
  const legacy = Array.isArray(value)
  const permissions = legacy ? value : response?.permissions
  if (!Array.isArray(permissions)
    || permissions.some(code => typeof code !== 'string' || !code.trim() || code.length > 100)
    || new Set(permissions).size !== permissions.length
    || (!legacy && (response.roleId !== roleId || typeof response.reviewVersion !== 'string'
      || !/^[0-9a-f]{64}$/.test(response.reviewVersion)))) {
    throw new Error('角色权限数据不完整，请重试')
  }
  return { permissions, reviewVersion: legacy ? undefined : response.reviewVersion }
}

function writeConfig(scope: OperatorReadScope) {
  if (!scope.isCurrent()) throw Error('操作账号、权限或服务器已改变，请重新核对')
  if (!onlineManager.isOnline()) throw Error('网络不可用，请恢复连接后重新核对')
  return { ...scope.config, automaticReplay: false as const, skipGlobalError: true }
}

const mutationOptions = { retry: false, gcTime: 0, networkMode: 'always' } as const
const roleKey = (roleId: number, scope: OperatorReadScope) => [ROLE_PERMS_QUERY_KEY, roleId, scope.key]

export function useRoles() {
  const scope = useOperatorReadScope()
  return useQuery({
    queryKey: [ROLES_QUERY_KEY, scope.key], gcTime: 0, retry: false,
    queryFn: async ({ signal }) => {
      const roles = await getRolesApi({ ...scope.config, signal, skipGlobalError: true })
      if (!Array.isArray(roles) || new Set(roles.map(row => row?.id)).size !== roles.length
        || roles.some(row => !Number.isSafeInteger(row?.id) || row.id < 1 || !row.name || !row.code
          || (row.is_system !== 0 && row.is_system !== 1))) throw Error('角色列表不完整，请重试')
      return roles
    },
  })
}

export function useRolePermissions(roleId: number) {
  const scope = useOperatorReadScope()
  const query = useQuery({
    queryKey: roleKey(roleId, scope), enabled: !!roleId, gcTime: 0, retry: false,
    queryFn: async ({ signal }) => parseReview(await client.get<unknown>(`/roles/${roleId}/permissions`, {
      ...scope.config, signal, skipGlobalError: true, params: { review: 1 },
    }), roleId),
  })
  return { ...query, data: query.data?.permissions, reviewVersion: query.data?.reviewVersion }
}

export function useSaveRolePermissions() {
  const qc = useQueryClient()
  const scope = useOperatorReadScope()
  return useMutation({
    ...mutationOptions,
    mutationFn: async ({ roleId, permissions, reviewVersion }: PermissionUpdate) => {
      const key = roleKey(roleId, scope)
      const source = qc.getQueryState<RoleReview>(key)
      if (!reviewVersion || source?.status !== 'success' || source.fetchStatus !== 'idle'
        || source.data?.reviewVersion !== reviewVersion) throw Error('角色权限已更新，请重新核对')
      const config = writeConfig(scope)
      try {
        await client.put(`/roles/${roleId}/permissions`, { permissions, reviewVersion }, config)
      } finally {
        // 即使回执丢失也只重读原角色，不能自动重发覆盖式修改。
        if (scope.isCurrent()) {
          void qc.invalidateQueries({ queryKey: ['assignable-roles'] })
          await qc.invalidateQueries({ queryKey: key, exact: true })
        }
      }
      return qc.getQueryData<RoleReview>(key)
    },
  })
}

function useRoleListChange<T, R>(send: (values: T, config: ReturnType<typeof writeConfig>) => Promise<R>) {
  const qc = useQueryClient()
  const scope = useOperatorReadScope()
  return useMutation({
    ...mutationOptions,
    mutationFn: (values: T) => send(values, writeConfig(scope)),
    onSettled: async () => {
      if (!scope.isCurrent()) return
      await Promise.all([ROLES_QUERY_KEY, 'assignable-roles'].map(key => qc.invalidateQueries({ queryKey: [key] })))
    },
  })
}

/** 复制角色（含权限）。成功后清角色列表缓存，权限页角色栏立即出现新角色 */
export function useDuplicateRole() {
  return useRoleListChange(
    ({ roleId, code, name, remark }: { roleId: number; code: string; name: string; remark?: string }, config) =>
      client.post(`/roles/${roleId}/duplicate`, { code, name, remark }, config),
  )
}

export function useCreateRole() {
  return useRoleListChange(createRoleApi)
}

export function useDeleteRole() {
  return useRoleListChange(deleteRoleApi)
}
