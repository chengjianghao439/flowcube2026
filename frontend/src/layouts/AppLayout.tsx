import { Component, lazy, Suspense, useEffect, type ErrorInfo, type ReactNode } from 'react'
import { KeepAliveOutlet } from '@/components/layout/KeepAliveOutlet'
import { TopNav } from '@/components/layout/TopNav'
import { WorkspaceTabs } from '@/components/layout/WorkspaceTabs'
import TabErrorBoundary from '@/components/shared/TabErrorBoundary'
import { DirtyGuardDialog } from '@/components/shared/DirtyGuardDialog'
import { AppToast } from '@/components/shared/AppToast'
import { GlobalConfirmDialog } from '@/components/shared/GlobalConfirmDialog'
import NotificationBell from '@/components/shared/NotificationBell'
import GlobalSearch from '@/components/shared/GlobalSearch'
import UserMenu from '@/components/shared/UserMenu'
import SystemBrand from '@/components/shared/SystemBrand'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import { reportReactRenderError } from '@/lib/errorReporting'
import { preloadRouteComponent, resolveRoutePermission } from '@/router/routeRegistry'
import '@/styles/desktop-page-samples.css'

const XiaomanDesktopPet = lazy(() => import('@/components/shared/XiaomanDesktopPet'))

class AssistantPetErrorBoundary extends Component<{ children: ReactNode }, { hasError: boolean }> {
  state = { hasError: false }

  static getDerivedStateFromError() {
    return { hasError: true }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[AssistantPetErrorBoundary]', error?.message ?? String(error))
    reportReactRenderError(error, info, { boundary: 'tab', label: 'assistant-pet' })
  }

  render() {
    return this.state.hasError ? null : this.props.children
  }
}

const IDLE_WARMUP_PATHS = ['/dashboard', '/sale', '/purchase', '/inventory'] as const

export default function AppLayout() {
  const { can } = usePermission()
  const canUseGlobalTools = can(PERMISSIONS.DASHBOARD_VIEW)
  const canUseAssistant = can(PERMISSIONS.ASSISTANT_USE)

  useEffect(() => {
    const subscribe = window.flowcubeDesktop?.subscribeWorkAreaInset
    if (typeof subscribe !== 'function') return
    const root = document.documentElement
    const apply = (inset: { top?: number; right?: number; bottom?: number; left?: number }) => {
      const toPx = (v: unknown) => `${Number.isFinite(v) && Number(v) > 0 ? Math.ceil(Number(v)) : 0}px`
      root.style.setProperty('--desktop-workarea-inset-top', toPx(inset?.top))
      root.style.setProperty('--desktop-workarea-inset-right', toPx(inset?.right))
      root.style.setProperty('--desktop-workarea-inset-bottom', toPx(inset?.bottom))
      root.style.setProperty('--desktop-workarea-inset-left', toPx(inset?.left))
      window.dispatchEvent(new CustomEvent('flowcube-workarea-inset-change'))
    }
    const unsubscribe = subscribe(apply)
    return () => {
      unsubscribe()
      root.style.removeProperty('--desktop-workarea-inset-top')
      root.style.removeProperty('--desktop-workarea-inset-right')
      root.style.removeProperty('--desktop-workarea-inset-bottom')
      root.style.removeProperty('--desktop-workarea-inset-left')
    }
  }, [])

  useEffect(() => {
    const conn = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection
    if (conn?.saveData) return
    const paths = IDLE_WARMUP_PATHS.filter((path) => {
      const perm = resolveRoutePermission(path)
      return !perm || can(perm)
    })
    if (!paths.length) return
    const warmup = () => {
      for (const path of paths) void preloadRouteComponent(path)
    }
    if (typeof window.requestIdleCallback === 'function') {
      const handle = window.requestIdleCallback(warmup, { timeout: 2500 })
      return () => window.cancelIdleCallback(handle)
    }
    const timer = window.setTimeout(warmup, 1500)
    return () => window.clearTimeout(timer)
  }, [can])

  return (
    <div className="desktop-shell-sample flex h-screen flex-col overflow-hidden overscroll-none bg-background">
      <a
        href="#erp-main-workspace"
        className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-2 focus:z-[70] focus:rounded-md focus:bg-primary focus:px-3 focus:py-1.5 focus:text-sm focus:font-medium focus:text-primary-foreground focus:shadow-lg focus:outline-none focus:ring-2 focus:ring-ring"
      >
        跳到工作区内容
      </a>
      {/*
        电脑常用窗口首行排列 Logo、菜单和工具。较窄窗口允许菜单换行。工作区标签独占末行。
      */}
      <header className="flex shrink-0 flex-col border-b border-border bg-background">
        <div className="desktop-topbar flex min-h-12 shrink-0 flex-wrap items-center gap-2 px-3 py-1">
          <div className="flex shrink-0 items-center gap-2 pr-1">
            {/* ERP 顶栏左上角固定显示极序双翼图标与字标，不受上传的公司 Logo 替换 */}
            <SystemBrand variant="lockup" boxClassName="size-7 rounded-[7px]" wordmarkClassName="h-[18px]" />
          </div>

          <div className="desktop-nav order-last w-full min-w-0 lg:order-none lg:w-auto lg:flex-1">
            <TopNav />
          </div>

          <div className="desktop-tools ml-auto flex shrink-0 items-center gap-2 border-l border-border pl-3">
            {canUseGlobalTools ? <div className="desktop-search"><GlobalSearch /></div> : null}
            {canUseGlobalTools ? <NotificationBell /> : null}
            <UserMenu />
          </div>
        </div>

        <div className="desktop-tabs flex min-h-9 w-full min-w-0 items-center border-t border-border/60 bg-muted/20 px-2 py-0.5">
          <WorkspaceTabs />
        </div>
      </header>

      <div className="relative h-0 w-full shrink-0">
        <AppToast />
      </div>

      <main id="erp-main-workspace" tabIndex={-1} className="desktop-workspace min-h-0 min-w-0 flex-1 overflow-hidden focus:outline-none">
        <TabErrorBoundary scope="workspace">
          <KeepAliveOutlet />
        </TabErrorBoundary>
      </main>

      <DirtyGuardDialog />
      <GlobalConfirmDialog />
      {canUseAssistant ? (
        <AssistantPetErrorBoundary>
          <Suspense fallback={null}>
            <XiaomanDesktopPet />
          </Suspense>
        </AssistantPetErrorBoundary>
      ) : null}
    </div>
  )
}
