import { useEffect } from 'react'
import { onlineManager, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  getMyInfoApi, updateMyProfileApi, uploadMyAvatarApi, removeMyAvatarApi,
  type MyInfo, type UpdateMyProfileParams,
} from '@/api/users'
import { clearUserAvatarCache } from '@/lib/userAvatarCache'
import { toast } from '@/lib/toast'
import { useAuthStore } from '@/store/authStore'
import type { User } from '@/types'
import type { OperatorReadScope } from './useOperatorReadScope'

export const personalMutationOptions = { networkMode: 'always', retry: false, gcTime: 0 } as const

export function assertPersonalWrite(owner: OperatorReadScope) {
  if (!owner.isCurrent()) throw Error('登录信息有变，请重新打开。')
  if (!onlineManager.isOnline()) throw Error('网络不可用，请恢复连接后再提交。')
}

function checkedProfile(account: User | null, data: MyInfo | null) {
  if (!account || !data || data.id !== account.id || data.username !== account.username
    || data.roleId !== account.roleId || data.isActive !== true || typeof data.hasAvatar !== 'boolean'
    || (data.avatarUpdatedAt !== null && typeof data.avatarUpdatedAt !== 'string')
    || [data.realName, data.bio, data.phone, data.email, data.jobTitle].some(value => typeof value !== 'string')) {
    throw Error('当前账号资料不完整或已有变更，请重新读取。')
  }
  return data
}

export function sameProfile(a: UpdateMyProfileParams, b: UpdateMyProfileParams) {
  return a.realName === b.realName && a.jobTitle === b.jobTitle && a.phone === b.phone
    && a.email === b.email && a.bio === b.bio
}

function syncIdentity(data: Pick<MyInfo, 'realName' | 'hasAvatar' | 'avatarUpdatedAt'>) {
  const { user, updateUser } = useAuthStore.getState()
  const { realName, hasAvatar, avatarUpdatedAt } = data
  if (user && (user.realName !== realName || user.hasAvatar !== hasAvatar || user.avatarUpdatedAt !== avatarUpdatedAt)) {
    updateUser({ realName, hasAvatar, avatarUpdatedAt })
  }
}

export function usePersonalProfile(owner: OperatorReadScope, enabled: boolean, onSaved: () => void, onRemoved: () => void) {
  const qc = useQueryClient()
  const user = useAuthStore(s => s.user)
  const key = ['my-info', user?.id, owner.key] as const
  const profile = useQuery({
    queryKey: key,
    queryFn: async ({ signal }) => checkedProfile(user, await getMyInfoApi({ ...owner.config, signal })),
    enabled: enabled && !!user?.id,
    staleTime: 0, retry: false, gcTime: 0,
  })

  const ready = enabled && profile.isSuccess && profile.fetchStatus === 'idle'
  useEffect(() => {
    if (ready && profile.data && owner.isCurrent()) syncIdentity(profile.data)
  }, [ready, profile.data, owner])

  function beforeWrite() {
    assertPersonalWrite(owner)
    const source = qc.getQueryState<MyInfo>(key)
    if (!ready || !profile.data || source?.data !== profile.data
      || source.status !== 'success' || source.fetchStatus !== 'idle') {
      throw Error('资料正在更新，请重新核对后再操作。')
    }
  }
  const onError = (error: Error) => {
    if (owner.isCurrent()) toast.error(error.message || '资料修改失败，请重新核对。')
  }
  const saveProfile = useMutation({
    ...personalMutationOptions,
    mutationFn: async (payload: Required<UpdateMyProfileParams>) => {
      beforeWrite()
      const saved = checkedProfile(user, await updateMyProfileApi(payload, owner.config))
      return { updated: saved, matched: sameProfile(saved, payload) }
    },
    onSuccess: ({ updated, matched }) => {
      if (!owner.isCurrent()) return
      void qc.cancelQueries({ queryKey: key, exact: true })
      qc.setQueryData(key, updated)
      syncIdentity(updated)
      void qc.invalidateQueries({ queryKey: ['user-options'] })
      void qc.invalidateQueries({ queryKey: ['users'] })
      if (matched) {
        onSaved()
        toast.success('个人资料已保存')
      }
    },
    onError,
  })

  function avatarChanged(data: Pick<MyInfo, 'hasAvatar' | 'avatarUpdatedAt'>) {
    if (!owner.isCurrent()) return
    void qc.cancelQueries({ queryKey: key, exact: true })
    qc.setQueryData<MyInfo>(key, old => old ? { ...old, ...data } : old)
    useAuthStore.getState().updateUser(data)
    clearUserAvatarCache()
    void qc.invalidateQueries({ queryKey: key, exact: true })
    if (!data.hasAvatar) onRemoved()
    toast.success(data.hasAvatar ? '头像已更新' : '已恢复默认头像')
  }
  const uploadAvatar = useMutation({
    ...personalMutationOptions,
    mutationFn: async (file: File) => {
      beforeWrite()
      const result = await uploadMyAvatarApi(file, owner.config)
      if (result?.hasAvatar !== true || typeof result.avatarUpdatedAt !== 'string' || !result.avatarUpdatedAt) {
        throw Error('头像上传结果不完整，请重新核对。')
      }
      return { hasAvatar: true, avatarUpdatedAt: result.avatarUpdatedAt }
    },
    onSuccess: avatarChanged,
    onError,
  })
  const removeAvatar = useMutation({
    ...personalMutationOptions,
    mutationFn: async () => {
      beforeWrite()
      const result = await removeMyAvatarApi(owner.config)
      if (result?.hasAvatar !== false || result.avatarUpdatedAt !== null) throw Error('头像移除结果不完整，请重新核对。')
      return { hasAvatar: false, avatarUpdatedAt: null }
    },
    onSuccess: avatarChanged,
    onError,
  })
  return { profile, ready, saveProfile, uploadAvatar, removeAvatar }
}
