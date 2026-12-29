// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, test, vi } from 'vitest'
import type { DashboardSummary } from '@/types/dashboard'
import { KpiTotalQty, KpiTotalValue } from './KpiWidgets'

const summary = vi.hoisted(() => ({ data: undefined as DashboardSummary | undefined, error: false }))
vi.mock('@/hooks/useDashboard', () => ({ useDashboardSummary: () => summary }))

function supply(totalQty: number, unitTotals?: DashboardSummary['unitTotals']) {
  summary.data = { totalQty, unitTotals, totalSkus: totalQty ? Math.max(2, unitTotals?.length ?? 0) : 0, totalValue: 24.335, pendingPurchaseOrders: 1, pendingSaleOrders: 1 }
  summary.error = false
}

test('小数库存保留两位，空仓显示零，金额按分而非万取整', () => {
  supply(0.3, [{ unit: '米', qty: 0.3 }])
  expect(renderToStaticMarkup(<KpiTotalQty />)).toContain('0.3 米')
  expect(renderToStaticMarkup(<KpiTotalValue />)).toContain('¥24.34')
  supply(0, [])
  expect(renderToStaticMarkup(<KpiTotalQty />)).toContain('>0<')
})

test('混合基本单位分别显示，不加成一个无单位的整数', () => {
  supply(10.25, [{ unit: '米', qty: 2.25 }, { unit: '件', qty: 8 }])
  const html = renderToStaticMarkup(<KpiTotalQty />)
  expect(html).toContain('2.25 米')
  expect(html).toContain('8 件')
  expect(html).not.toContain('>10<')
})

test.each([
  { unitTotals: undefined, message: '单位待核' },
  { unitTotals: [{ unit: null, qty: 1 }], message: '单位待核' },
  { unitTotals: [{ unit: '  ', qty: 1 }], message: '单位待核' },
  { unitTotals: [{ unit: '米', qty: 0.999 }], message: '数量待核' },
  { unitTotals: [{ unit: '米', qty: -1 }], message: '数量待核' },
  { unitTotals: [{ unit: '米', qty: 0.5 }, { unit: '米', qty: 0.5 }], message: '单位待核' },
  { unitTotals: [{ unit: '米', qty: 0.8 }], message: '数量待核' },
  { unitTotals: [], message: '数量待核' },
])('缺失、歧义和异常数据不展示伪总数 $unitTotals', ({ unitTotals, message }) => {
  supply(1, unitTotals)
  const html = renderToStaticMarkup(<KpiTotalQty />)
  expect(html).toContain(message)
  expect(html).not.toContain('>1<')
})

test('多单位明细可从键盘打开和退出，失败时不露出上次数据', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  supply(1222.35, [{ unit: '米', qty: 12.35 }, { unit: '件', qty: 1200 }, { unit: '箱', qty: 10 }])
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  try {
    await act(async () => root.render(<KpiTotalQty />))
    expect(host.textContent).toContain('3 种单位')
    const trigger = host.querySelector('button')!
    expect(trigger.textContent).toContain('查看数量明细')
    await act(async () => { trigger.focus(); trigger.click() })
    const popover = document.querySelector('[role="dialog"]')!
    expect(popover.textContent).toContain('12.35')
    expect(popover.textContent).toContain('1,200')
    expect(popover.textContent).toContain('箱')
    await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    await act(async () => trigger.click())
    summary.error = true
    await act(async () => root.render(<KpiTotalQty />))
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(host.textContent).toContain('数据加载失败')
    expect(host.textContent).not.toContain('3 种单位')
  } finally {
    await act(async () => root.unmount())
    host.remove()
    summary.error = false
  }
})
