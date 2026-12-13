// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { within } from '@testing-library/dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { useAuthStore } from '@/store/authStore'
import { clearDeviceBinding, clearDeviceSession, saveDeviceCredential, saveDeviceSession } from '@/lib/pdaDeviceBinding'
import { ensureDeviceSession } from '@/api/pda-session'
import PdaRoutePermission from '@/components/pda/PdaRoutePermission'
import PdaWorkbench from './index'
import PdaBindPage from './bind'

const todo = vi.hoisted(() => vi.fn((enabled: boolean) => ({ data: enabled ? {} : undefined })))
vi.mock('@/hooks/usePdaTodoCounts', () => ({ usePdaTodoCounts: todo }))
vi.mock('@/hooks/usePdaSplitRecovery', () => ({ usePdaSplitRecovery: () => ({ records: [] }) }))
vi.mock('@/lib/pdaRuntime', () => ({ syncPdaLabelPrinterBinding: vi.fn(async () => null) }))
vi.mock('@/api/pda-session', () => ({ ensureDeviceSession: vi.fn(), renewDeviceSession: vi.fn() }))

const options = [{ id: 1, name: '甲仓', code: 'A' }, { id: 2, name: '乙仓', code: 'B' }]
let host: HTMLDivElement
let root: Root
beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  useAuthStore.setState({ user: { id: 9, username: 'worker', realName: '合成用户', roleId: 1, roleName: '管理员', permissions: ['*'] } })
  await saveDeviceCredential('fixture', 'synthetic')
  await clearDeviceSession({ choice: { options, message: '请选择作业仓库' } })
  vi.mocked(ensureDeviceSession).mockImplementation(async id => {
    const session = { token: 'fixture', warehouseId: id!, warehouseName: options.find(w => w.id === id)?.name, warehouseOptions: options, scopes: [], expiresAt: null }
    await saveDeviceSession(session, true)
    return session
  })
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(async () => {
  await act(async () => root.unmount())
  await clearDeviceBinding()
  useAuthStore.setState({ user: null })
  host.remove()
  vi.clearAllMocks()
})

async function click(name: string | RegExp) {
  const button = within(document.body).getByRole('button', { name })
  await act(async () => button.click())
}

test('共用设备先选仓再显示作业与待办，切仓后显示新仓', async () => {
  await act(async () => root.render(<MemoryRouter><PdaWorkbench /></MemoryRouter>))
  expect(host.textContent).not.toContain('常用作业')
  expect(todo.mock.lastCall?.[0]).toBe(false)
  await click(/甲仓/)
  expect(host.textContent).toContain('常用作业')
  expect(todo.mock.lastCall?.[0]).toBe(true)
  expect(host.textContent).not.toContain('切换仓库')
  const badge = within(host).getByText('甲仓').closest('button')
  expect(badge?.getAttribute('aria-haspopup')).toBe('dialog')
  const icon = badge!.querySelector('svg')!
  await act(async () => { icon.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  const dialog = within(document.body).getByRole('dialog')
  expect(dialog.textContent).not.toContain('请先完成当前操作')
  await click(/乙仓/)
  expect(ensureDeviceSession).toHaveBeenLastCalledWith(2)
  expect(host.textContent).toContain('乙仓')
  expect(host.textContent).not.toContain('甲仓')
})

test('固定仓和只有一个可用仓的账号只显示仓库图标与名称', async () => {
  for (const warehouseOptions of [undefined, options.slice(0, 1)]) {
    await act(async () => {
      await saveDeviceSession({ token: 'fixture', warehouseId: 1, warehouseName: '甲仓', warehouseOptions, scopes: [], expiresAt: null })
      root.render(<MemoryRouter><PdaWorkbench /></MemoryRouter>)
    })
    expect(within(host).getByText('甲仓').closest('button')).toBeNull()
    expect(host.textContent).not.toContain('切换仓库')
  }
})

test('绑定页能直接选仓，无须再次扫描二维码', async () => {
  await act(async () => root.render(<MemoryRouter><PdaBindPage /></MemoryRouter>))
  await click(/乙仓/)
  expect(host.textContent).toContain('乙仓')
  expect(host.textContent).toContain('有效')
})

test('未选仓时深链不挂载作业页面', async () => {
  await act(async () => root.render(<MemoryRouter><PdaRoutePermission title="测试" required={[]}>实际作业</PdaRoutePermission></MemoryRouter>))
  expect(host.textContent).not.toContain('实际作业')
  expect(host.textContent).toContain('作业仓库')
})
