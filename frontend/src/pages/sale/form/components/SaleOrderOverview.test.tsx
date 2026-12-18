// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, test } from 'vitest'
import { SaleOrderOverview } from './SaleOrderOverview'
import type { SaleOrder } from '@/types/sale'

test.each([
  { model: 'kit-v1', targets: [1, 1, 1, 2], label: '商品明细', count: 4 },
  { model: 'kit-v1', targets: [1, 1, 1, 2, 0], label: '商品明细', count: 4 },
  { model: undefined, targets: [1, 1, 1, 2], label: '商品明细', count: 2 }
])(
  'overview counts $model current rows while preserving ordinary and amount cards',
  ({ model, targets, label, count }) => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
    const host = document.createElement('div'),
      root = createRoot(host)
    const order = {
      customerName: '测试客户',
      warehouseName: '测试仓',
      totalAmount: 130,
      discountAmount: 6.55,
      commercialModel: model,
      commercialGroups: targets.map((targetQty, i) => ({ id: i + 1, kind: i < 2 ? 'kit' : 'ordinary', targetQty })),
      items: [{ productId: 11 }, { productId: 12 }]
    } as unknown as SaleOrder
    try {
      act(() => root.render(<SaleOrderOverview order={order} />))
      const caption = Array.from(host.querySelectorAll('p')).find((p) => p.textContent === label)
      expect(caption?.nextElementSibling?.textContent).toBe(`${count} 行`)
      expect(host.textContent).toContain('测试客户')
      expect(host.textContent).toContain('测试仓')
      expect(host.textContent).toContain('订单金额¥123.45')
      expect(order.commercialGroups).toHaveLength(targets.length)
    } finally {
      act(() => root.unmount())
    }
  }
)

test('分批调量展示已发与待发净额，回款余额独立且缺少数据时不凭余额推算', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const host = document.createElement('div')
  const root = createRoot(host)
  const order = { totalAmount: 180, discountAmount: 3, frozenNetAmount: 177.3,
    shippedNetAmount: 118.20, unshippedNetAmount: 59.10,
    receivableBalance: 78.50, receivableStatus: 2 } as SaleOrder
  try {
    act(() => root.render(<SaleOrderOverview order={order} />))
    for (const text of ['成交净额¥177.30', '已发¥118.20', '未发¥59.10']) expect(host.textContent).toContain(text)
    expect(host.textContent).not.toContain('¥177.00')
    act(() => root.render(<SaleOrderOverview order={{ ...order, unshippedNetAmount: undefined }} />))
    expect(host.textContent).toContain('成交净额¥177.30')
    expect(host.textContent).not.toContain('未发¥')
    expect(host.textContent).not.toContain('已发¥')
    act(() => root.render(<SaleOrderOverview order={{ ...order, shippedNetAmount: 177.3, unshippedNetAmount: 0 }} />))
    expect(host.textContent).toContain('未发¥0.00')
  } finally {
    act(() => root.unmount())
  }
})
