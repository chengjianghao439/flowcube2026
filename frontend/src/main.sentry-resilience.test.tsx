// @vitest-environment jsdom
// F15: 配置 VITE_SENTRY_DSN 时，遥测分包加载失败或 Sentry.init 异常不得阻断业务根节点挂载
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

let sentryMode: 'ok' | 'load_fail' | 'init_throw' = 'ok'
const renderSpy = vi.fn()
const createRootSpy = vi.fn(() => ({ render: renderSpy }))
const sentryInitSpy = vi.fn()
const unhandledSpy = vi.fn(() => vi.fn())

vi.mock('@/lib/kitRecoveryIdentity', () => ({}))
vi.mock('@/lib/unhandledRejection', () => ({ installUnhandledRejectionReporting: unhandledSpy }))
vi.mock('./index.css', () => ({}))
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => false } }))
vi.mock('@/lib/pdaRuntime', () => ({ applyPdaApiBaseFromStorage: vi.fn(), installPdaGlobals: vi.fn() }))
vi.mock('@/lib/pdaDeviceBinding', () => ({ initDeviceBinding: vi.fn() }))
vi.mock('@/lib/apiOrigin', () => ({ applyErpApiBaseFromStorage: vi.fn() }))
vi.mock('@/lib/erpApiBootstrap', () => ({ bootstrapErpApiConnection: vi.fn(async () => {}) }))
vi.mock(import('@/lib/platform'), async original => ({ ...await original(), IS_CAPACITOR_PDA: false }))
vi.mock('react-dom/client', () => ({ createRoot: createRootSpy }))
vi.mock('@tanstack/react-query', () => ({ QueryClientProvider: ({ children }: { children: unknown }) => children }))
vi.mock('./router', () => ({ default: () => null }))
vi.mock('@/components/GlobalErrorBoundary', () => ({ GlobalErrorBoundary: ({ children }: { children: unknown }) => children }))
vi.mock('@/components/ServiceMaintenanceBanner', () => ({ ServiceMaintenanceBanner: () => null }))
vi.mock('@/lib/queryClient', () => ({ queryClient: {} }))
vi.mock('@/router/workspaceHistoryGuard', () => ({ initializeWorkspaceHistoryGuard: vi.fn() }))

async function bootMainOnce(mode: typeof sentryMode) {
  sentryMode = mode
  vi.resetModules()
  vi.doMock('@sentry/react', () => {
    if (sentryMode === 'load_fail') {
      return Promise.reject(new Error('ChunkLoadError: @sentry/react missing'))
    }
    return {
      init: (...args: unknown[]) => {
        sentryInitSpy(...args)
        if (sentryMode === 'init_throw') throw new Error('Sentry init failed')
      },
      browserTracingIntegration: () => ({}),
      replayIntegration: () => ({}),
    }
  })
  renderSpy.mockClear()
  createRootSpy.mockClear()
  sentryInitSpy.mockClear()
  unhandledSpy.mockClear()
  document.body.innerHTML = '<div id="root"></div>'
  vi.stubEnv('VITE_SENTRY_DSN', 'https://public@sentry.example.com/1')
  await import('./main')
  await vi.waitFor(() => expect(renderSpy).toHaveBeenCalledTimes(1))
  // 等待 detached 异步 Sentry 初始化完成
  await vi.waitFor(() => {
    if (mode === 'ok') expect(sentryInitSpy).toHaveBeenCalledTimes(1)
    else expect(unhandledSpy).toHaveBeenLastCalledWith(false)
  })
}

describe('main.tsx Sentry 启动隔离（F15）', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
  })

  it('正常加载时挂载业务根节点一次并初始化 Sentry', async () => {
    await bootMainOnce('ok')
    expect(createRootSpy).toHaveBeenCalledTimes(1)
    expect(renderSpy).toHaveBeenCalledTimes(1)
    expect(sentryInitSpy).toHaveBeenCalledTimes(1)
  })

  it('可选 Sentry 分包加载失败时业务根节点仍正常挂载并降级错误上报', async () => {
    await bootMainOnce('load_fail')
    expect(createRootSpy).toHaveBeenCalledTimes(1)
    expect(renderSpy).toHaveBeenCalledTimes(1)
    expect(unhandledSpy).toHaveBeenLastCalledWith(false)
  })

  it('Sentry.init 同步抛错时业务根节点仍正常挂载并降级错误上报', async () => {
    await bootMainOnce('init_throw')
    expect(createRootSpy).toHaveBeenCalledTimes(1)
    expect(renderSpy).toHaveBeenCalledTimes(1)
    expect(sentryInitSpy).toHaveBeenCalledTimes(1)
    expect(unhandledSpy).toHaveBeenLastCalledWith(false)
  })
})
