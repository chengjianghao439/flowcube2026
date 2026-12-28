/**
 * KeepAliveOutlet — 多标签 keep-alive 渲染引擎
 *
 * 核心原理：
 * - 所有已打开标签页的组件同时挂载到 DOM
 * - 非激活标签用 CSS display:none 隐藏，保留组件实例和内存状态
 * - 激活标签正常显示，切换时无重新挂载、无重复请求
 * - URL 变化时自动同步到 workspace store（支持浏览器前进/后退）
 * - 懒激活：Tab 首次成为 active 时才渲染，之后持续保留
 *
 * 动态路由支持：
 * - PATH_PATTERNS 中注册的正则模式可匹配动态路径（如 /sale/new、/sale/:id）
 * - 每个 TabPanel 通过 TabPathContext 把自己的路径传给页面组件
 *   （页面组件用 useContext(TabPathContext) 读取，无需依赖 useLocation）
 *
 * Dirty Guard（Layer 2 兜底）：
 * - 监听 popstate，浏览器前进/后退若离开有未保存内容的激活 tab 会确认
 * - 工作区切换标签、顶栏导航不拦截（KeepAlive 保留草稿）
 */

import { Suspense, useEffect, useLayoutEffect, useRef } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { useWorkspaceStore, HOME_TAB } from '@/store/workspaceStore'
import { initializeWorkspaceHistoryGuard } from '@/router/workspaceHistoryGuard'
import { usePermission } from '@/hooks/usePermission'
import {
  normalizeWorkspacePath as normalizePath,
  getWorkspaceFullPath as getFullPath,
  buildWorkspaceTabRegistration,
} from '@/router/workspaceRouteMeta'
import {
  isRegisteredErpRoute,
  resolveRouteComponent,
  resolveRoutePermission,
  resolveRouteTitle,
} from '@/router/routeRegistry'
import { TabPathContext } from './TabPathContext'
import { useCompanyStore } from '@/store/companyStore'
import { SectionVisibilityContext } from './SectionVisibilityContext'
import { PageHeaderContext } from '@/components/shared/PageHeaderContext'
import TabErrorBoundary from '@/components/shared/TabErrorBoundary'

// ── 加载占位 ──────────────────────────────────────────────────────────────────
function PageLoader() {
  return (
    <div className="space-y-4" role="status" aria-label="页面加载中">
      <div className="flex items-center justify-between gap-4">
        <div className="h-7 w-40 rounded-md bg-muted motion-safe:animate-pulse" />
        <div className="h-9 w-24 rounded-md bg-muted motion-safe:animate-pulse" />
      </div>
      <div className="h-12 w-full rounded-lg border border-border bg-card p-3">
        <div className="h-full w-2/3 rounded bg-muted/70 motion-safe:animate-pulse" />
      </div>
      <div className="rounded-lg border border-border bg-card p-4 space-y-3">
        {Array.from({ length: 5 }).map((_, idx) => (
          <div key={idx} className="h-8 w-full rounded bg-muted/60 motion-safe:animate-pulse" />
        ))}
      </div>
      <span className="sr-only">加载中…</span>
    </div>
  )
}

// ── 单个标签面板 ──────────────────────────────────────────────────────────────
interface TabPanelProps {
  tabKey: string
  path: string
  title: string
  isActive: boolean
}

function TabPanel({ tabKey, path, title, isActive }: TabPanelProps) {
  // 首次激活前不渲染，激活后永久保留（keep-alive 核心）
  const { companyId, companyName } = useCompanyStore()
  const normalizedPath = normalizePath(path)
  const isAccounting = normalizedPath.startsWith('/accounting/') || normalizedPath.startsWith('/hr/')
  const isConversation = normalizedPath === '/assistant'
  const mountedRef = useRef(false)
  if (isActive) mountedRef.current = true
  if (!mountedRef.current) return null

  const Comp = resolveRouteComponent(normalizePath(path))

  return (
    // TabPathContext 向下传递该 Tab 自己的路径，供动态路由页面读取
    <TabPathContext.Provider value={path}>
      <SectionVisibilityContext.Provider value={isActive}>
        <div
          key={tabKey}
          style={{ display: isActive ? 'block' : 'none' }}
          className={isConversation ? 'h-full overflow-hidden overscroll-none' : 'h-full overflow-y-auto overscroll-contain'}
          data-workspace-scroll
        >
          <div className={isConversation ? 'h-full p-4' : 'p-6'}>
            {Comp ? (
              <div key={isAccounting ? companyId : 'shared'} className={isConversation ? 'h-full min-h-0' : undefined}>
                <TabErrorBoundary tabName={title} resetKey={normalizePath(path)}>
                  <Suspense fallback={<PageLoader />}>
                    <PageHeaderContext.Provider value={isAccounting ? {
                      parentTitle: `当前账套：${companyName || (companyId === 1 ? '主账套' : `账套 ${companyId}`)}`,
                    } : null}>
                      <Comp />
                    </PageHeaderContext.Provider>
                  </Suspense>
                </TabErrorBoundary>
              </div>
            ) : (
              <div className="flex h-32 items-center justify-center text-sm text-muted-foreground">
                页面「{path}」不存在或已下线
              </div>
            )}
          </div>
        </div>
      </SectionVisibilityContext.Provider>
    </TabPathContext.Provider>
  )
}

// ── 主渲染器 ──────────────────────────────────────────────────────────────────
export function KeepAliveOutlet() {
  const location = useLocation()
  const navigate = useNavigate()
  const { tabs, syncFromLocation } = useWorkspaceStore()
  const { can } = usePermission()
  const locationRegistration = buildWorkspaceTabRegistration(location.pathname, location.search)
  const normalizedCurrentPath = normalizePath(getFullPath(location.pathname, location.search))
  const currentPermission = resolveRoutePermission(normalizedCurrentPath === '/' ? HOME_TAB.path : normalizedCurrentPath)
  const accessDenied = Boolean(currentPermission && !can(currentPermission))
  // 新地址必须先通过容量登记，不能临时挂载第31页后再删掉原草稿。
  const activeKey = tabs.some(tab => tab.key === locationRegistration.key) ? locationRegistration.key : ''

  useLayoutEffect(() => {
    initializeWorkspaceHistoryGuard().update({
      url: window.location.href,
      state: window.history.state,
      path: getFullPath(location.pathname, location.search),
    })
  }, [location.pathname, location.search, location.key])
  useLayoutEffect(() => () => initializeWorkspaceHistoryGuard().deactivate(), [])

  /**
   * URL → workspace 同步 + 权限拦截
   * 触发场景：浏览器前进/后退、侧边栏 href 导航、外部 navigate() 调用
   */
  useEffect(() => {
    const path = getFullPath(location.pathname, location.search)
    const normalizedPath = normalizePath(path)
    const tabRegistration = buildWorkspaceTabRegistration(location.pathname, location.search)

    if (path !== tabRegistration.path) {
      navigate(tabRegistration.path + location.hash, { replace: true })
      return
    }

    // 固定首页标签也必须过权限门；渲染阶段同样阻止无权组件先挂载发请求。
    if (accessDenied) {
      navigate('/403', { replace: true })
      return
    }

    if (normalizedPath === '/' || normalizedPath === '/dashboard') {
      syncFromLocation(HOME_TAB.path, HOME_TAB.title)
      return
    }

    if (!isRegisteredErpRoute(normalizedPath)) return

    // 如果 tab 已存在（由导航发起方提前 addTab），则只激活；
    // 否则用 PATH_TITLES 或动态默认标题注册新 tab。
    const title = resolveRouteTitle(normalizedPath) ?? normalizedPath
    if (!syncFromLocation(tabRegistration.path, title)) {
      const workspace = useWorkspaceStore.getState()
      navigate(workspace.tabs.find(tab => tab.key === workspace.activeKey)?.path ?? HOME_TAB.path, { replace: true })
    }
  }, [location.pathname, location.search, location.hash, navigate, syncFromLocation, accessDenied])

  if (accessDenied) return null
  if (normalizedCurrentPath !== '/' && normalizedCurrentPath !== '/dashboard' && !isRegisteredErpRoute(normalizedCurrentPath)) {
    return (
      <div className="flex h-full items-center justify-center p-6">
        <div className="card-base w-full max-w-xl p-6 text-center">
          <h2 className="text-lg font-semibold text-foreground">页面不存在</h2>
          <p className="mt-2 text-sm text-muted-foreground">这个地址没有对应的页面，请从顶部导航进入。</p>
          <button
            type="button"
            onClick={() => navigate(HOME_TAB.path, { replace: true })}
            className="mt-4 inline-flex h-9 items-center justify-center rounded-md border border-border bg-card px-4 text-sm font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            返回首页
          </button>
        </div>
      </div>
    )
  }

  return (
    <div className="relative h-full w-full">
      {tabs.map(tab => (
        <TabPanel
          key={tab.key}
          tabKey={tab.key}
          path={tab.path}
          title={tab.title}
          isActive={activeKey === tab.key}
        />
      ))}
    </div>
  )
}
