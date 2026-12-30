import { getMyAvatarBlobApi } from '@/api/users'

// 模块级单飞缓存：顶栏、个人资料弹窗与小满多条对话气泡共用同一份 ObjectURL，不重复拉流且不依赖 QueryClientProvider
interface AvatarCacheEntry {
  controller: AbortController
  url: string | null
  promise: Promise<string | null> | null
}

const avatarCache = new Map<string, AvatarCacheEntry>()
let revision = 0
const listeners = new Set<() => void>()

export const getAvatarRevision = () => revision
export function subscribeAvatarRevision(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function getCachedAvatarUrl(cacheKey: string): string | null {
  return cacheKey ? (avatarCache.get(cacheKey)?.url ?? null) : null
}

export function clearUserAvatarCache(): void {
  for (const entry of avatarCache.values()) {
    entry.controller.abort()
    if (entry.url && typeof URL !== 'undefined') URL.revokeObjectURL?.(entry.url)
  }
  avatarCache.clear()
  revision++
  listeners.forEach(listener => listener())
}

export function fetchSharedAvatarUrl(
  cacheKey: string,
  version: string | null,
  config?: Parameters<typeof getMyAvatarBlobApi>[2],
): Promise<string | null> {
  const existing = avatarCache.get(cacheKey)
  if (existing?.url) return Promise.resolve(existing.url)
  if (existing?.promise) return existing.promise

  const entry: AvatarCacheEntry = { controller: new AbortController(), url: null, promise: null }
  const promise = getMyAvatarBlobApi(version, entry.controller.signal, config)
    .then((blob) => {
      // 退出、上传或清理后，旧请求没有权利生成新地址或移除同键的新请求。
      if (avatarCache.get(cacheKey) !== entry) return null
      if (!blob || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
        avatarCache.delete(cacheKey)
        return null
      }
      const objectUrl = URL.createObjectURL(blob)
      entry.url = objectUrl
      entry.promise = null
      return objectUrl
    })
    .catch(() => {
      if (avatarCache.get(cacheKey) === entry) avatarCache.delete(cacheKey)
      return null
    })
  entry.promise = promise
  avatarCache.set(cacheKey, entry)
  return promise
}
