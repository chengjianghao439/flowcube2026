// @vitest-environment jsdom
import { act, Suspense, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { createMemoryRouter, createRoutesFromElements, Outlet, RouterProvider } from 'react-router-dom'
import { expect, it, vi } from 'vitest'
import { useAuthStore } from '@/store/authStore'
import { pdaRoutes } from './pdaRoutes'

// 只验证旧复核链接的去向及返回历史，独立于设备初始化与页面取数。
vi.mock('./PdaBindingHydrationGate', () => ({ default: () => <Outlet /> }))
vi.mock('@/layouts/PdaLayout', () => ({ default: () => <Outlet /> }))
vi.mock('@/components/pda/PdaRoutePermission', () => ({ default: ({ children }: { children: ReactNode }) => children }))
vi.mock('@/pages/pda/sort', () => ({ default: () => null }))

it.each([
  ['/pda/check/42', '?mode=check&taskId=42'],
  ['/pda/check', '?mode=check'],
  ['/pda/check/0', '?mode=check'],
  ['/pda/check/9007199254740992', '?mode=check'],
])('旧复核链接 %s 用分拣复核页替换原历史记录', async (entry, search) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const previous = useAuthStore.getState().isAuthenticated
  useAuthStore.setState({ isAuthenticated: true })
  const router = createMemoryRouter(createRoutesFromElements(pdaRoutes()), { initialEntries: [entry] })
  const root = createRoot(document.createElement('div'))
  try {
    await act(async () => { root.render(<Suspense fallback={null}><RouterProvider router={router} /></Suspense>) })
    expect(router.state.location.pathname).toBe('/pda/sort')
    expect(router.state.location.search).toBe(search)
    expect(router.state.historyAction).toBe('REPLACE')
  } finally {
    await act(async () => root.unmount())
    router.dispose()
    useAuthStore.setState({ isAuthenticated: previous })
    vi.unstubAllGlobals()
  }
})
