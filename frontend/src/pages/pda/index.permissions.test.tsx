// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import PdaWorkbench from './index'

const state = vi.hoisted(() => ({
  user: { id: 9, username: 'worker', realName: '小李', roleId: 37, roleName: '仓库作业员', permissions: ['warehouse.task.pick'] },
}))

vi.mock('@/store/authStore', () => ({ useAuthStore: (select: (value: { user: typeof state.user }) => unknown) => select(state) }))
vi.mock('@/hooks/usePdaTodoCounts', () => ({ usePdaTodoCounts: () => ({ data: {} }) }))
vi.mock('@/hooks/usePdaSplitRecovery', () => ({ usePdaSplitRecovery: () => ({ records: [] }) }))
vi.mock('@/lib/pdaSplitRecovery', () => ({ splitEndpoint: () => '/api' }))
vi.mock('@/lib/pdaDeviceBinding', () => ({
  getDeviceCredential: () => ({ deviceCode: 'PDA-TEST' }),
  getDeviceBindingGeneration: () => 0,
  getDeviceSession: () => ({ token: 'test', warehouseName: '预览主仓' }),
}))
vi.mock('@/lib/authSession', () => ({ performSessionLogout: vi.fn() }))
vi.mock('@/components/shared/SystemBrand', () => ({ default: () => <span>极序 Flow</span> }))

let host: HTMLDivElement
let root: ReturnType<typeof createRoot>
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
})

test('工作台只显示路由真正允许进入的作业，并展示当前岗位名称', async () => {
  await act(async () => root.render(<MemoryRouter><PdaWorkbench /></MemoryRouter>))
  expect(host.textContent).not.toContain('拣货任务')
  expect(host.textContent).toContain('仓库作业员')
  expect(host.textContent).not.toContain('拣货员')
})

test('系统设置收纳在更多功能中，工作台外部不再重复展示明暗切换、检查更新、换班退出与已绑定设备条', async () => {
  await act(async () => root.render(<MemoryRouter><PdaWorkbench /></MemoryRouter>))
  const headerBar = host.querySelector('.border-b.border-border.bg-card')
  expect(headerBar?.textContent).not.toContain('设置')
  expect(headerBar?.textContent).not.toContain('换班/退出')
  expect(headerBar?.textContent).not.toContain('检查更新')
  expect(host.textContent).not.toContain('设备绑定：PDA-TEST')
  expect(headerBar?.textContent).toContain('预览主仓')
  expect(host.querySelector('button[aria-label*="深色模式"], button[aria-label*="浅色模式"]')).toBeNull()

  const moreBtn = Array.from(host.querySelectorAll('button')).find(b => b.textContent?.includes('更多功能'))
  expect(moreBtn).toBeTruthy()
  await act(async () => { moreBtn?.click() })
  expect(host.textContent).toContain('系统设置')
})
