// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

const DEV_KEY = 'flowcube-dev-secure:flowcube-pda-device'

beforeEach(() => {
  localStorage.clear()
  vi.resetModules()
})

afterEach(() => {
  vi.unstubAllGlobals()
  localStorage.clear()
})

test('生产或非本机后端模式下不向 localStorage 落盘，并清理残留调试键', async () => {
  localStorage.setItem(DEV_KEY, '{"deviceCode":"STALE"}')
  vi.stubGlobal('__DEV_LOCAL_BACKEND__', false)

  const { secureStorage } = await import('./secureStorage')
  expect(localStorage.getItem(DEV_KEY)).toBeNull()

  await secureStorage.setItem('flowcube-pda-device', '{"deviceCode":"MEM"}')
  expect(await secureStorage.getItem('flowcube-pda-device')).toBe('{"deviceCode":"MEM"}')
  expect(localStorage.getItem(DEV_KEY)).toBeNull()
})

test('仅本机 dev 连接本机后端时持久化 PDA 绑定凭据并在移除/清空时同步清理', async () => {
  vi.stubGlobal('__DEV_LOCAL_BACKEND__', true)

  const first = await import('./secureStorage')
  await first.secureStorage.setItem('flowcube-pda-device', '{"deviceCode":"PDA-DEV-1"}')
  expect(localStorage.getItem(DEV_KEY)).toBe('{"deviceCode":"PDA-DEV-1"}')

  // 模拟页面刷新（模块内存重建）后仍能读回绑定凭据
  vi.resetModules()
  const reloaded = await import('./secureStorage')
  expect(await reloaded.secureStorage.getItem('flowcube-pda-device')).toBe('{"deviceCode":"PDA-DEV-1"}')

  await reloaded.secureStorage.removeItem('flowcube-pda-device')
  expect(localStorage.getItem(DEV_KEY)).toBeNull()
  expect(await reloaded.secureStorage.getItem('flowcube-pda-device')).toBeNull()
})
