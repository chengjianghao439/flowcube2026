/**
 * SecureStorage — 设备凭据加密存储（2026-08-21 权衡修复）
 *
 * - 原生（APK）：Android Keystore AES-GCM 加密存 SharedPreferences，明文不落盘。
 * - 生产网页 / 连线上后端的 dev：无 Keystore，回退纯内存态（不持久化），并清除本机调试残留键。
 * - 仅「本机 dev 服务 + 后端也在本机」（__DEV_LOCAL_BACKEND__ === true）的非原生浏览器预览：
 *   与 authStore.ts 的 USE_PERSISTENT_DEV_SESSION 保持同一安全边界，写入独立前缀的
 *   localStorage，避免本地调试刷新或热更新时反复丢失 PDA 设备绑定。
 */
import { Capacitor } from '@capacitor/core'
import { registerPlugin } from '@capacitor/core'

type SecureStoragePlugin = {
  setItem(options: { key: string; value: string }): Promise<void>
  getItem(options: { key: string }): Promise<{ value: string | null }>
  removeItem(options: { key: string }): Promise<void>
  clear(): Promise<void>
}

const NativeSecureStorage = registerPlugin<SecureStoragePlugin>('SecureStorage')

const DEV_STORAGE_PREFIX = 'flowcube-dev-secure:'

function shouldPersistDevStorage(): boolean {
  return (
    !Capacitor.isNativePlatform()
    && typeof __DEV_LOCAL_BACKEND__ !== 'undefined'
    && __DEV_LOCAL_BACKEND__ === true
    && typeof localStorage !== 'undefined'
  )
}

function purgeDevStorage(): void {
  if (typeof localStorage === 'undefined') return
  try {
    const toRemove: string[] = []
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i)
      if (k?.startsWith(DEV_STORAGE_PREFIX)) toRemove.push(k)
    }
    for (const k of toRemove) localStorage.removeItem(k)
  } catch {
    /* ignore */
  }
}

// 非本地开发模式下顺手清掉本机调试可能留下的持久凭据，避免切到生产或连线上后端时残留
if (!shouldPersistDevStorage()) {
  purgeDevStorage()
}

// 非原生默认回退：内存 Map（生产/测试环境不持久化）
const memoryStore = new Map<string, string>()

export const secureStorage = {
  async setItem(key: string, value: string): Promise<void> {
    if (Capacitor.isNativePlatform()) {
      await NativeSecureStorage.setItem({ key, value })
      return
    }
    memoryStore.set(key, value)
    if (shouldPersistDevStorage()) {
      try {
        localStorage.setItem(DEV_STORAGE_PREFIX + key, value)
      } catch {
        /* ignore */
      }
    }
  },
  async getItem(key: string): Promise<string | null> {
    if (Capacitor.isNativePlatform()) {
      const r = await NativeSecureStorage.getItem({ key })
      return r.value
    }
    if (memoryStore.has(key)) return memoryStore.get(key) ?? null
    if (shouldPersistDevStorage()) {
      try {
        const persisted = localStorage.getItem(DEV_STORAGE_PREFIX + key)
        if (persisted !== null) {
          memoryStore.set(key, persisted)
          return persisted
        }
      } catch {
        /* ignore */
      }
    }
    return null
  },
  async removeItem(key: string): Promise<void> {
    if (Capacitor.isNativePlatform()) {
      await NativeSecureStorage.removeItem({ key })
      return
    }
    memoryStore.delete(key)
    if (shouldPersistDevStorage()) {
      try {
        localStorage.removeItem(DEV_STORAGE_PREFIX + key)
      } catch {
        /* ignore */
      }
    }
  },
  async clear(): Promise<void> {
    if (Capacitor.isNativePlatform()) {
      await NativeSecureStorage.clear()
      return
    }
    memoryStore.clear()
    if (shouldPersistDevStorage()) {
      purgeDevStorage()
    }
  },
}
