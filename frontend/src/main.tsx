import '@/lib/kitRecoveryIdentity'
import { initTheme } from '@/store/themeStore'
import { StrictMode } from 'react'
import { installUnhandledRejectionReporting } from '@/lib/unhandledRejection'
import './index.css'

initTheme()
import { Capacitor } from '@capacitor/core'
import { applyPdaApiBaseFromStorage, installPdaGlobals } from '@/lib/pdaRuntime'
import { initDeviceBinding } from '@/lib/pdaDeviceBinding'
import { applyErpApiBaseFromStorage } from '@/lib/apiOrigin'
import { bootstrapErpApiConnection } from '@/lib/erpApiBootstrap'
import { IS_CAPACITOR_PDA } from '@/lib/platform'

// ── Capacitor PDA：API 基址（bundled）、ZPL 打印桥、路由入口 ─────────────────
async function boot(): Promise<void> {
  // PDA 判据：真机（Capacitor 原生 WebView）或 dev:pda / build:pda（VITE_CAPACITOR=1）。
  // 仅靠 Capacitor.isNativePlatform() 会漏掉浏览器里的 dev:pda——Vite 在浏览器跑时
  // 该函数返回 false，导致启动停在 ERP 首页（#/）而不是 #/pda，也就是「点启动 PDA 打开的是系统前端」。
  const isPdaBuild = IS_CAPACITOR_PDA
  const isNative = Capacitor.isNativePlatform()
  if (isNative) {
    await applyPdaApiBaseFromStorage()
    installPdaGlobals()
  }
  if (isPdaBuild || isNative) {
    // 原生读取加密存储，浏览器 PDA 初始化内存存储；两者都必须完成水合，
    // 否则 getter 一直返回 null，浏览器绑定页保存凭据后也无法发起换票。
    await initDeviceBinding()
    const inHash = (window.location.hash.replace(/^#/, '').split('?')[0] || '/').trim()
    if (!inHash.startsWith('/pda')) {
      const prefix = window.location.href.split('#')[0]
      window.location.replace(`${prefix}#/pda`)
    }
    return
  }
  applyErpApiBaseFromStorage()
  await bootstrapErpApiConnection()
}

// ── 全局未捕获 Promise 错误监听 ──────────────────────────────────────────────
const cleanupUnhandledReporting = installUnhandledRejectionReporting(Boolean(import.meta.env.VITE_SENTRY_DSN))

async function initOptionalSentry(dsn: string): Promise<void> {
  if (!dsn) return
  try {
    const Sentry = await import('@/lib/sentrySdk')
    Sentry.init({
      dsn,
      environment: import.meta.env.PROD ? 'production' : 'development',
      release: (import.meta.env.VITE_APP_VERSION as string | undefined) || undefined,
      integrations: [
        Sentry.browserTracingIntegration(),
      ],
      tracesSampleRate: 0.1,
      // 不上报用户输入（避免敏感数据进 Sentry）
      beforeSend: (event) => {
        if (event.request?.data) event.request.data = undefined
        return event
      },
    })
  } catch (err) {
    console.warn('[sentry] 可选遥测初始化失败，已降级为常规错误上报:', err)
    cleanupUnhandledReporting()
    installUnhandledRejectionReporting(false)
  }
}

// ── 渲染入口（PDA 先加载 polyfill；ERP 先静默探测 API，再挂载）──────────────
const rootEl = document.getElementById('root')!
void (async () => {
  const [
    reactDom,
    reactQuery,
    routerModule,
    errorBoundaryModule,
    maintenanceBannerModule,
  ] = await Promise.all([
    import('react-dom/client'),
    import('@tanstack/react-query'),
    import.meta.env.VITE_CAPACITOR === '1' ? import('./router/pda') : import('./router'),
    import('@/components/GlobalErrorBoundary'),
    import('@/components/ServiceMaintenanceBanner'),
    // 仅桌面/网页端加载内置 Noto Sans SC 字体；PDA 构建（VITE_CAPACITOR=1）由 Vite 静态裁剪掉，避免 4.4MB woff2 打入 APK，
    // 同时放在 main.tsx 而非 router/index.tsx 以免 esbuild 浏览器烟雾夹具尝试解析 Vite 根路径 /src/assets/fonts/*。
    import.meta.env.VITE_CAPACITOR === '1' ? Promise.resolve() : import('./styles/fonts.css'),
  ])

  const { createRoot } = reactDom
  const { QueryClientProvider } = reactQuery
  const AppRouter = routerModule.default
  const { GlobalErrorBoundary } = errorBoundaryModule
  const { ServiceMaintenanceBanner } = maintenanceBannerModule
  // 单例 queryClient（lib/queryClient.ts）：登出时 performSessionLogout 需要 clear()
  // 清掉上一账号的查询缓存（2026-08-21 审计 C.1 修复）
  const { queryClient } = await import('@/lib/queryClient')

  await boot()

  if (!IS_CAPACITOR_PDA) {
    const { initializeWorkspaceHistoryGuard } = await import('@/router/workspaceHistoryGuard')
    initializeWorkspaceHistoryGuard()
  }
  createRoot(rootEl).render(
    <StrictMode>
      <GlobalErrorBoundary>
        <QueryClientProvider client={queryClient}>
          <ServiceMaintenanceBanner />
          <AppRouter />
        </QueryClientProvider>
      </GlobalErrorBoundary>
    </StrictMode>,
  )

  // 错误追踪初始化（P2-12）：异步非阻塞挂载，确保遥测分包丢失或初始化异常绝不阻断业务启动（F15）
  const sentryDsn = (import.meta.env.VITE_SENTRY_DSN as string | undefined) || ''
  if (sentryDsn) {
    void initOptionalSentry(sentryDsn)
  }
})()
