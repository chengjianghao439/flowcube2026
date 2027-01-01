import rawApiClient, { payloadClient as apiClient } from './client'
import { parseOwnWarehouses } from '@/lib/userWarehouseReview'
import { collectAllRecords } from './allRecords'
import { useAuthStore } from '@/store/authStore'
import type { PaginatedData, QueryParams } from '@/types'
import type { SysUser, CreateUserParams, UpdateUserParams } from '@/types/users'

export async function getUsersApi(params: QueryParams, mode: 'paged' | 'all' = 'paged', signal?: AbortSignal): Promise<PaginatedData<SysUser>> {
  // 管理列表显式取齐；其它选择器保留原单批读取及后端范围过滤。
  const hideDevelopment = params.hideDevelopment === '0' ? '0' : '1'
  if (mode === 'paged') return apiClient.get<PaginatedData<SysUser>>('/users', { params: { ...params, hideDevelopment }, listMode: 'summary', ...(signal ? { signal } : {}) })
  const auth = useAuthStore.getState()
  const owner = { baseURL: rawApiClient.defaults.baseURL ?? '/api', sessionGeneration: auth.sessionGeneration, userId: auth.user?.id ?? null }
  const fixedParams = { ...params, hideDevelopment }
  const assertOwner = () => {
    const current = useAuthStore.getState()
    if (current.sessionGeneration !== owner.sessionGeneration || (current.user?.id ?? null) !== owner.userId) throw new Error('登录账号或登录状态已变化，请重新读取用户列表')
    if ((rawApiClient.defaults.baseURL ?? '/api') !== owner.baseURL) throw new Error('服务器已切换，请重新读取用户列表')
  }
  return collectAllRecords(async (page, pageSize = 200, snapshotId) => {
    assertOwner()
    const result = await apiClient.get<PaginatedData<SysUser>>('/users', { params: { ...fixedParams, page, pageSize, ...(snapshotId ? { snapshotId } : {}) }, baseURL: owner.baseURL, _authSessionGeneration: owner.sessionGeneration, _erpApiFallbackTried: true, listMode: 'paged', ...(signal ? { signal } : {}) })
    assertOwner()
    return result
  }, signal)
}

export interface UserOption {
  id: number
  realName: string
  isActive: boolean
}

/** 精简用户列表：仅供下拉选择（如采购单"经办人"筛选），不受 user.view 权限限制 */
export async function getUserOptionsApi(): Promise<UserOption[]> {
  const res = await apiClient.get<UserOption[]>('/users/options', { params: { hideDevelopment: '1' } })
  return res
}

export async function createUserApi(data: CreateUserParams): Promise<{ id: number }> {
  const res = await apiClient.post<{ id: number }>('/users', data, { skipGlobalError: true })
  return res
}

type PersonalConfig = Parameters<typeof apiClient.get>[1]
function personalWrite(config: PersonalConfig) {
  return { ...config, skipGlobalError: true, automaticReplay: false as const }
}

export interface MyInfo {
  id: number
  username: string
  realName: string
  roleId: number
  roleName: string
  isActive: boolean
  departmentId: number | null
  departmentName: string | null
  phone: string
  email: string
  jobTitle: string
  bio: string
  hasAvatar: boolean
  avatarUpdatedAt: string | null
  createdAt: string | null
}

export interface UpdateMyProfileParams {
  realName: string
  phone?: string
  email?: string
  jobTitle?: string
  bio?: string
}

/** 当前登录用户信息（UserMenu 头像/姓名与个人资料弹窗用，仅需登录态） */
export async function getMyInfoApi(config?: PersonalConfig): Promise<MyInfo | null> {
  const res = await apiClient.get<MyInfo>('/users/me', { ...config, skipGlobalError: true })
  return res ?? null
}

/** 本人自助更新个人资料（仅限姓名/电话/邮箱/岗位/简介） */
export async function updateMyProfileApi(data: UpdateMyProfileParams, config?: PersonalConfig): Promise<MyInfo> {
  return apiClient.put<MyInfo>('/users/me', data, personalWrite(config))
}

/** 受鉴权拉取本人头像二进制 Blob（兼容浏览器与 Electron file:// 跨源） */
export async function getMyAvatarBlobApi(version?: string | null, signal?: AbortSignal, config?: PersonalConfig): Promise<Blob> {
  const res = await rawApiClient.get<Blob>('/users/me/avatar', {
    ...config,
    params: version ? { v: version } : undefined,
    responseType: 'blob',
    skipGlobalError: true,
    ...(signal ? { signal } : {}),
  })
  return res.data
}

/** 上传或更换本人头像（PNG / JPEG / WebP，≤2MB） */
export async function uploadMyAvatarApi(file: File, config?: PersonalConfig): Promise<{ hasAvatar: boolean; avatarUpdatedAt: string | null }> {
  const form = new FormData()
  form.append('file', file)
  return apiClient.post<{ hasAvatar: boolean; avatarUpdatedAt: string | null }>('/users/me/avatar', form, {
    ...personalWrite(config),
    headers: { 'Content-Type': 'multipart/form-data' },
  })
}

/** 移除本人头像，恢复首字母默认头像 */
export async function removeMyAvatarApi(config?: PersonalConfig): Promise<{ hasAvatar: boolean; avatarUpdatedAt: null }> {
  return apiClient.delete<{ hasAvatar: boolean; avatarUpdatedAt: null }>('/users/me/avatar', personalWrite(config))
}

/** 仅通过本人接口读取，缺失或旧版回包不能按不限仓展示。 */
export async function getMyWarehouseScopeApi(userId: number, config?: PersonalConfig) {
  const result = await apiClient.get('/users/me/warehouse-scope', {
    ...config, params: { review: 1 }, skipGlobalError: true,
  })
  return parseOwnWarehouses(result, userId)
}

export async function updateUserApi(id: number, data: UpdateUserParams): Promise<void> {
  await apiClient.put(`/users/${id}`, data, { skipGlobalError: true })
}

export async function resetPasswordApi(id: number, newPassword: string): Promise<void> {
  await apiClient.put(`/users/${id}/password`, { newPassword }, { skipGlobalError: true })
}

export async function deleteUserApi(id: number): Promise<void> {
  await apiClient.delete(`/users/${id}`)
}

export const getAssignableRolesApi = () => apiClient.get<{ id: number; code: string; name: string }[]>('/users/assignable-roles')
