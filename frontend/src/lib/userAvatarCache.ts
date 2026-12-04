import { getMyAvatarBlobApi } from '@/api/users'

// 模块级单飞缓存：顶栏、个人资料弹窗与小满多条对话气泡共用同一份 ObjectURL，不重复拉流且不依赖 QueryClientProvider
interface AvatarCacheEntry {
  url: string | null
  promise: Promise<string | null> | null
}

const avatarCache = new Map<string, AvatarCacheEntry>()

export function getCachedAvatarUrl(cacheKey: string): string | null {
  return cacheKey ? (avatarCache.get(cacheKey)?.url ?? null) : null
}

export function clearUserAvatarCache(): void {
  if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
    for (const entry of avatarCache.values()) {
      if (entry.url) URL.revokeObjectURL(entry.url)
    }
  }
  avatarCache.clear()
}

export function fetchSharedAvatarUrl(cacheKey: string, version: string | null): Promise<string | null> {
  const existing = avatarCache.get(cacheKey)
  if (existing?.url) return Promise.resolve(existing.url)
  if (existing?.promise) return existing.promise

  const entry: AvatarCacheEntry = { url: null, promise: null }
  const promise = getMyAvatarBlobApi(version)
    .then((blob) => {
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
      avatarCache.delete(cacheKey)
      return null
    })
  entry.promise = promise
  avatarCache.set(cacheKey, entry)
  return promise
}
