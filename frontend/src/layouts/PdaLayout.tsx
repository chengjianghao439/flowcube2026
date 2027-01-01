/**
 * PdaLayout — PDA 独立子系统布局
 * 继承 极序 Flow 设计系统（bg-background / text-foreground）
 *
 * 浏览器共用路由时锁定：防止「返回」跳出 /pda/* 到 ERP 后台页面。
 * 独立 Android 应用由 PdaHardwareBack 接管实体返回键，不插入占位历史。
 * 逻辑：
 *   1. 进入 PDA 时 pushState 占位，使浏览器回退栈不为空
 *   2. 监听 popstate；若目标路径不在 /pda，强制 replace 到 /pda
 *   3. PDA 内部页面之间的 navigate() 不受影响
 */
import { usePdaWorkResume } from '@/hooks/usePdaWorkResume'
import { Suspense, useEffect, useRef, useState } from 'react'
import { Capacitor } from '@capacitor/core'
import { Outlet, useLocation, useNavigate, useNavigationType } from 'react-router-dom'
import { PdaGlobalFlash } from '@/components/pda/PdaFlash'
import { usePdaUpdate } from '@/hooks/usePdaUpdate'
import PdaUpdateDialog from '@/components/pda/PdaUpdateDialog'
import PdaNetworkBar from '@/components/pda/PdaNetworkBar'
import PdaErrorBoundary from '@/components/pda/PdaErrorBoundary'
import PdaViewportFrame from '@/components/pda/PdaViewportFrame'
import PdaPageTransition from '@/components/pda/PdaPageTransition'
import {
  resolvePdaTransitionDirection,
  type PdaRouteLocationLike,
  type PdaTransitionDirection,
} from '@/lib/pdaTransition'
import { getHashRouterWindowLocation } from '@/router/hashLocation'

export default function PdaLayout() {
  usePdaWorkResume()
  const navigate  = useNavigate()
  const location  = useLocation()
  const navigationType = useNavigationType()
  const mainRef = useRef<HTMLElement>(null)
  const { newVersion, dismiss, checkUpdate } = usePdaUpdate()

  const [routeTransition, setRouteTransition] = useState<{
    prev: PdaRouteLocationLike
    direction: PdaTransitionDirection
  }>(() => ({
    prev: { pathname: location.pathname, search: location.search, state: location.state },
    direction: 'none',
  }))

  if (routeTransition.prev.pathname !== location.pathname) {
    const nextLocation: PdaRouteLocationLike = {
      pathname: location.pathname,
      search: location.search,
      state: location.state,
    }
    setRouteTransition({
      prev: nextLocation,
      direction: resolvePdaTransitionDirection(routeTransition.prev, nextLocation, navigationType),
    })
  }

  // ── viewport meta 动态修正，保留用户放大页面的能力 ────────────
  useEffect(() => {
    const meta = document.querySelector('meta[name="viewport"]') as HTMLMetaElement
      || (() => {
        const m = document.createElement('meta')
        m.name = 'viewport'
        document.head.appendChild(m)
        return m
      })()
    meta.content = [
      'width=device-width',
      'initial-scale=1.0',
      'viewport-fit=cover',   // 覆盖刘海屏 / 打孔屏安全区
    ].join(', ')
  }, [])

  // ── 路由锁定（返回键不跳出 PDA，同时保留 PDA 内部页正常返回）───────────
  useEffect(() => {
    if (Capacitor.isNativePlatform()) return

    const handleBack = () => {
      const target = getHashRouterWindowLocation()
      if (!target.pathname.startsWith('/pda')) {
        navigate('/pda', { replace: true })
      }
    }

    window.addEventListener('popstate', handleBack)
    return () => window.removeEventListener('popstate', handleBack)
  }, [navigate])

  useEffect(() => {
    const onManualCheck = () => { void checkUpdate({ manual: true }) }
    window.addEventListener('pda:check-update', onManualCheck as EventListener)
    return () => window.removeEventListener('pda:check-update', onManualCheck as EventListener)
  }, [checkUpdate])

  return (
    <>
      {/*
        pda-root：
        - 工业 PDA 实测可显示区域 6cm×12cm（严格 1:2，对应 360×720 逻辑视口）：
          真机/手机（<640px）占满全屏；桌面浏览器（>=640px）由 PdaViewportFrame
          以 360×720 等比居中呈现，避免宽/高偏差导致挤压或比例失真
        - pda-min-h-viewport 保持至少一屏高（先 100vh 后 100dvh 渐进回退），内容超出时允许整页下滑
        - overflow-x-clip 防止横向滚动条，同时不破坏内部 sticky Header/BottomBar
        - touch-action: manipulation 加快点击响应，消除 300ms 延迟
      */}
      <PdaViewportFrame>
        <main
          ref={mainRef}
          className="pda-root pda-min-h-viewport flex w-full flex-col overflow-x-clip bg-background text-foreground antialiased sm:h-full sm:min-h-0 sm:overflow-y-auto"
          style={{
            WebkitTapHighlightColor: 'transparent',
            touchAction: 'manipulation',
            paddingLeft: 'env(safe-area-inset-left)',
            paddingRight: 'env(safe-area-inset-right)',
          }}
        >
          <PdaNetworkBar />
          <PdaGlobalFlash />
          <PdaErrorBoundary resetKey={location.pathname}>
            <PdaPageTransition
              transitionKey={location.pathname}
              direction={routeTransition.direction}
              scrollContainerRef={mainRef}
              resetScroll
            >
              <Suspense
                fallback={
                  <div
                    role="status"
                    aria-label="页面加载中"
                    className="flex flex-1 items-center justify-center bg-background py-16 text-xs text-muted-foreground"
                  >
                    加载中…
                  </div>
                }
              >
                <Outlet />
              </Suspense>
            </PdaPageTransition>
          </PdaErrorBoundary>
        </main>
      </PdaViewportFrame>
      {newVersion && <PdaUpdateDialog version={newVersion} onDismiss={dismiss} />}
    </>
  )
}
