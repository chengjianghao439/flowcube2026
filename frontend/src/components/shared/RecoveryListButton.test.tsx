// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { expect, test } from 'vitest'
import { useAuthStore } from '@/store/authStore'
import { useWorkspaceStore } from '@/store/workspaceStore'
import { resolveRoutePermission } from '@/router/routeDefinitions'
import { RecoveryListButton } from './RecoveryListButton'

function Current() {
  const location = useLocation()
  return <output>{location.pathname + location.search}</output>
}

test.each(['/sale', '/disposals', '/supplier-refunds'] as const)('%s 核对页沿用列表筛选，撤权后不提供入口', async path => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const original = useWorkspaceStore.getState()
  const auth = useAuthStore.getState()
  const required = resolveRoutePermission(path)!
  const permissions = typeof required === 'string' ? [required] : [...required]
  const host = document.createElement('div')
  const root = createRoot(host)
  const target = path + '?keyword=ABC'
  try {
    useAuthStore.setState({ user: { id: 25, roleId: 5, realName: '测试', username: 'fixture', roleName: '测试', permissions } })
    useWorkspaceStore.setState({ tabs: [{ key: path, path: target, title: '列表', closable: true }] })
    await act(async () => root.render(<MemoryRouter><RecoveryListButton path={path} /><Current /></MemoryRouter>))
    expect(host.querySelector('button')?.type).toBe('button')
    await act(async () => host.querySelector('button')!.click())
    expect(host.querySelector('output')!.textContent).toBe(target)
    await act(async () => useAuthStore.setState(s => ({ user: { ...s.user!, permissions: [] } })))
    expect(host.querySelector('button')).toBeNull()
  } finally {
    await act(async () => root.unmount())
    useWorkspaceStore.setState(original)
    useAuthStore.setState(auth)
  }
})
