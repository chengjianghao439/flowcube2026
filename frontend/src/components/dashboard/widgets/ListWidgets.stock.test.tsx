// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { ListLowStock } from './ListWidgets'
import { PERMISSIONS } from '@/lib/permission-codes'

const stock = vi.hoisted(() => ({ replenish: false, error: false, total: 25 }))
vi.mock('@/hooks/useDashboard', () => ({ useLowStock: () => ({
  data: {
    list: Array.from({ length: Math.min(20, stock.total) }, (_, i) => ({
      id: 7, warehouseId: i + 1, warehouseName: `合成${i + 1}仓`, quantity: 1.1, unit: '米', name: '封边条', code: 'B-007',
    })),
    pagination: { total: stock.total, page: 1, pageSize: 20 },
  },
  error: stock.error ? new Error('模拟读取失败') : null,
}) }))
vi.mock('@/hooks/usePermission', () => ({ usePermission: () => ({ can: (p: unknown) => stock.replenish || p === PERMISSIONS.DASHBOARD_VIEW }) }))
vi.mock('./RiskDetails', () => ({ default: ({ kind }: { kind: string }) => <section role="dialog">{kind}</section> }))

let host: HTMLDivElement, root: Root
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  Object.assign(stock, { replenish: false, error: false, total: 25 })
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => { act(() => root.unmount()); host.remove() })
const draw = () => act(async () => root.render(<MemoryRouter><ListLowStock /></MemoryRouter>))

test('同商品跨仓按项计数，超过 20 项可打开全部，不能补货的用户无跳转按钮', async () => {
  await draw()
  expect(host.textContent).toContain('共 25 项')
  expect(host.textContent).toContain('前 20 项')
  expect(host.textContent).toContain('合成20仓')
  expect(host.textContent).not.toContain('合成21仓')
  expect(host.querySelectorAll('button')).toHaveLength(1)
  const open = host.querySelector('button')!
  expect(open.textContent).toContain('查看全部')
  await act(async () => open.click())
  expect(host.querySelector('[role="dialog"]')?.textContent).toBe('stock')
})

test('有补货权限显示跳转，刷新出错隐藏旧计数与旧行', async () => {
  Object.assign(stock, { replenish: true, total: 2 })
  await draw()
  expect(host.querySelectorAll('button')).toHaveLength(2)
  expect(host.textContent).toContain('1.1 米')
  expect(host.textContent).toContain('共 2 项')
  stock.error = true
  await draw()
  expect(host.textContent).not.toContain('共 2 项')
  expect(host.textContent).not.toContain('合成1仓')
})
