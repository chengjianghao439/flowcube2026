import { useEffect, useState, useSyncExternalStore } from 'react'
import { useOperatorReadScope } from '@/hooks/useOperatorReadScope'
import { useAuthStore } from '@/store/authStore'
import { visibleAccountIdentity } from '@/lib/visibleAccountIdentity'
import { fetchSharedAvatarUrl, getCachedAvatarUrl, getAvatarRevision, subscribeAvatarRevision } from '@/lib/userAvatarCache'
import { cn } from '@/lib/utils'

const SIZE_CLASSES = {
  xs: 'size-6 text-xs',
  sm: 'size-7 text-xs',
  base: 'size-8 text-xs',
  md: 'size-9 text-sm',
  lg: 'size-12 text-base',
  xl: 'size-16 text-lg',
} as const

const ROUNDED_CLASSES = {
  full: 'rounded-full',
  lg: 'rounded-lg',
  xl: 'rounded-xl',
} as const

export interface UserAvatarProps {
  size?: keyof typeof SIZE_CLASSES
  rounded?: keyof typeof ROUNDED_CLASSES
  className?: string
  /** 可选覆盖展示姓名（例如个人资料编辑时实时预览） */
  nameOverride?: string
  /** 显式覆盖头像存在标记与版本号（默认读 authStore） */
  hasAvatarOverride?: boolean
  avatarUpdatedAtOverride?: string | null
}

/**
 * 共享当前用户头像组件：
 * - 复用在顶栏 UserMenu、个人资料弹窗、小满对话右侧本人气泡；
 * - 走受鉴权 Blob 拉取 + 模块级共享 ObjectURL，兼顾内网权限保护与 Electron 跨源兼容；
 * - 无头像或加载失败自动回退品牌色姓名首字母；开发账号保留中性身份。
 */
export function UserAvatar({
  size = 'sm',
  rounded = 'full',
  className,
  nameOverride,
  hasAvatarOverride,
  avatarUpdatedAtOverride,
}: UserAvatarProps) {
  const user = useAuthStore(s => s.user)
  const isAuthenticated = useAuthStore(s => s.isAuthenticated)
  const owner = useOperatorReadScope()
  const revision = useSyncExternalStore(subscribeAvatarRevision, getAvatarRevision)
  const identity = visibleAccountIdentity(user ?? {})
  const isDevMasked = identity.account === '—' && Boolean(user?.username)
  const displayName = nameOverride?.trim() || identity.name || '当前用户'
  const initials = displayName.slice(0, 2).toUpperCase()

  const userId = user?.id ?? 0
  const hasAvatar = !isDevMasked && (hasAvatarOverride ?? Boolean(user?.hasAvatar))
  const version = avatarUpdatedAtOverride !== undefined ? avatarUpdatedAtOverride : (user?.avatarUpdatedAt ?? null)
  const cacheKey = isAuthenticated && userId > 0 && hasAvatar
    ? JSON.stringify([owner.key, revision, version])
    : ''

  const [loaded, setLoaded] = useState(() => ({ key: cacheKey, url: getCachedAvatarUrl(cacheKey) }))
  const [failedKey, setFailedKey] = useState('')
  const avatarUrl = loaded.key === cacheKey ? loaded.url : getCachedAvatarUrl(cacheKey)

  useEffect(() => {
    if (!cacheKey) return
    let cancelled = false
    void fetchSharedAvatarUrl(cacheKey, version, owner.config).then((url) => {
      if (!cancelled && owner.isCurrent()) setLoaded({ key: cacheKey, url })
    })
    return () => { cancelled = true }
  }, [cacheKey, version, owner])

  const showImg = Boolean(hasAvatar && avatarUrl && failedKey !== cacheKey)

  return (
    <span
      className={cn(
        'relative inline-flex shrink-0 select-none items-center justify-center overflow-hidden bg-primary font-bold text-primary-foreground',
        SIZE_CLASSES[size],
        ROUNDED_CLASSES[rounded],
        className,
      )}
    >
      {showImg ? (
        <img
          src={avatarUrl!}
          alt=""
          aria-hidden="true"
          className="h-full w-full object-cover"
          onError={() => setFailedKey(cacheKey)}
        />
      ) : (
        <span aria-hidden="true">{initials}</span>
      )}
    </span>
  )
}
