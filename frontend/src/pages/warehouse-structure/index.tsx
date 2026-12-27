import { useContext, useEffect, useState } from 'react'
import { useLocation } from 'react-router-dom'
import { usePermission } from '@/hooks/usePermission'
import { resolveRoutePermission, resolveRouteTitle } from '@/router/routeDefinitions'
import { TabPathContext } from '@/components/layout/TabPathContext'
import { SectionVisibilityContext, useSectionActive } from '@/components/layout/SectionVisibilityContext'
import { PageViewNavigation } from '@/components/shared/PageViewNavigation'
import { PageHeaderContext } from '@/components/shared/PageHeaderContext'
import WarehousesPage from '@/pages/warehouses'
import LocationsPage from '@/pages/locations'
import RacksPage from '@/pages/racks'
import SortingBinsPage from '@/pages/sorting-bins'

const views = [
  { path: '/warehouses', Component: WarehousesPage },
  { path: '/locations', Component: LocationsPage },
  { path: '/racks', Component: RacksPage },
  { path: '/sorting-bins', Component: SortingBinsPage },
]

export default function WarehouseStructurePage() {
  const tabPath = useContext(TabPathContext)
  const parentActive = useSectionActive()
  const location = useLocation()
  const { can } = usePermission()
  // 自身工作区路径（保留外部直达如 /sorting-bins?taskId=... 的交接参数）
  const ownPath = tabPath || location.pathname + location.search
  const pathname = ownPath.split(/[?#]/)[0]
  const visibleViews = views.filter(({ path }) => {
    const permission = resolveRoutePermission(path)
    return permission && can(permission)
  })

  const [selectedPath, setSelectedPath] = useState(pathname)
  const [mountedPaths, setMountedPaths] = useState<string[]>(() => [pathname])

  useEffect(() => {
    setSelectedPath(pathname)
    setMountedPaths((prev) => (prev.includes(pathname) ? prev : [...prev, pathname]))
  }, [pathname])

  const activeView = visibleViews.find(view => view.path === selectedPath)
    ?? visibleViews.find(view => view.path === pathname)
    ?? visibleViews[0]
  if (!activeView) return null

  const activePath = activeView.path
  const renderedViews = visibleViews.filter(
    (v) => v.path === activePath || mountedPaths.includes(v.path),
  )

  function handleSelect(nextPath: string) {
    setSelectedPath(nextPath)
    setMountedPaths((prev) => (prev.includes(nextPath) ? prev : [...prev, nextPath]))
  }

  const navigation = visibleViews.length > 1 && (
    <PageViewNavigation
      inPlace
      label="仓库结构视图"
      activePath={activePath}
      onSelect={handleSelect}
      views={visibleViews.map(({ path }) => ({
        path,
        label: resolveRouteTitle(path)?.replace(/管理$/, '') ?? path,
      }))}
    />
  )

  return (
    <PageHeaderContext.Provider value={navigation ? { navigation } : null}>
      {renderedViews.map(({ path, Component }) => {
        const isCurrent = path === activePath
        return (
          <div key={path} hidden={!isCurrent} className={isCurrent ? undefined : 'hidden'}>
            <SectionVisibilityContext.Provider value={parentActive && isCurrent}>
              <TabPathContext.Provider value={path === pathname ? ownPath : path}>
                <Component />
              </TabPathContext.Provider>
            </SectionVisibilityContext.Provider>
          </div>
        )
      })}
    </PageHeaderContext.Provider>
  )
}
