// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { useAuthStore } from '@/store/authStore'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import PdaInventoryQueryPage from './inventory-query'

const scanner = vi.hoisted(() => ({
  getStatus: vi.fn(),
  setEnabled: vi.fn(),
}))
const query = vi.hoisted(() => vi.fn())
const scanHook = vi.hoisted(() => ({ onScan: null as null | ((code: string) => void) }))

vi.mock('@capacitor/core', async (importOriginal) => ({
  ...await importOriginal<typeof import('@capacitor/core')>(),
  Capacitor: { isNativePlatform: () => true },
}))
vi.mock('@/lib/pdaScanBridge', () => ({ PdaScanBridge: scanner }))
vi.mock('@/api/inventory', () => ({ queryInventoryByBarcodeApi: query }))
vi.mock('@/hooks/usePdaScanner', () => ({ usePdaScanner: ({ onScan }: { onScan: (code: string) => void }) => { scanHook.onScan = onScan } }))
vi.mock('@/hooks/usePdaFeedback', () => ({
  usePdaFeedback: () => ({ flash: null, err: vi.fn(), ok: vi.fn(), clear: vi.fn() }),
}))

const previousUser = useAuthStore.getState().user
let host: HTMLDivElement
let root: Root

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  useAuthStore.setState({ user: {
    id: 81, roleId: 4, username: 'lookup-81', realName: '查货员', roleName: '拣货员', permissions: ['inventory.view'],
  } })
  scanner.getStatus.mockReset().mockResolvedValue({ enabled: true, available: true })
  scanner.setEnabled.mockReset().mockImplementation(async ({ enabled }) => ({ enabled }))
  query.mockReset().mockResolvedValue([])
  scanHook.onScan = null
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => { root.unmount() })
  host.remove()
  useAuthStore.setState({ user: previousUser })
})

test('库存查询不显示设备扫码开关，仍可直接接收原生扫码和手动输入', async () => {
  await act(async () => { root.render(<MemoryRouter><PdaInventoryQueryPage /></MemoryRouter>) })
  expect(host.textContent).not.toContain('无焦点扫码')
  expect(host.querySelector<HTMLInputElement>('[data-scanner-manual="true"]')).toBeNull()
  const button = [...host.querySelectorAll('button')].find(item => item.textContent === '手动输入')
  expect(button).not.toBeUndefined()
  await act(async () => { button!.click() })
  const input = host.querySelector<HTMLInputElement>('[data-scanner-manual="true"]')!
  expect(input).not.toBeNull()
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'I000916')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
  expect(query).toHaveBeenCalledWith('I000916', expect.any(AbortSignal))
  expect(scanner.getStatus).not.toHaveBeenCalled()
  expect(scanner.setEnabled).not.toHaveBeenCalled()
  await act(async () => { scanHook.onScan?.('I000917'); await Promise.resolve() })
  expect(query).toHaveBeenCalledWith('I000917', expect.any(AbortSignal))
})

test('用户退出后保留在原生桥里的旧回调和当前页均不能再查箱码', async () => {
  await act(async () => root.render(<MemoryRouter><PdaInventoryQueryPage /></MemoryRouter>))
  const previous = scanHook.onScan
  expect(previous).toBeTypeOf('function')
  await act(async () => useAuthStore.setState({ user: null }))
  await act(async () => {
    previous?.('I000916')
    scanHook.onScan?.('I000917')
    await Promise.resolve()
  })
  expect(query).not.toHaveBeenCalled()
  expect([...host.querySelectorAll('button')].find(item => item.textContent === '手动输入')?.disabled).toBe(true)
})

test('库存条码手输草稿不能在按商品找货模式继续提交', async () => {
  await act(async () => root.render(<MemoryRouter><PdaInventoryQueryPage /></MemoryRouter>))
  const click = (label: string) => [...host.querySelectorAll('button')].find(el => el.textContent === label)!.click()
  await act(async () => click('手动输入'))
  const input = host.querySelector<HTMLInputElement>('[data-scanner-manual="true"]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'I000918')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  expect(input.value).toBe('I000918')
  await act(async () => click('按商品找货'))
  expect(host.querySelector('[data-scanner-manual="true"]')).toBeNull()
  expect(host.querySelector<HTMLInputElement>('input[type=search]')?.value).toBe('')
  expect(query).not.toHaveBeenCalled()
})
