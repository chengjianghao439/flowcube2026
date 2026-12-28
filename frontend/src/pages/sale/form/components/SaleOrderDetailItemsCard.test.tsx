// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, test, vi } from 'vitest'
import type { SaleOrder } from '@/types/sale'
import { SaleOrderDetailItemsCard } from './SaleOrderDetailItemsCard'

vi.mock('@/components/shared/DataTable', () => ({ default: () => null }))

test('共用明细卡保留分批调量的原折扣、冻结净额和出库分段，不以收款余额补数', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const host = document.createElement('div')
  const root = createRoot(host)
  const show = (overrides: Partial<SaleOrder>) => {
    const order = { totalAmount: 180, discountAmount: 3, items: [], receivableBalance: 78.5, ...overrides } as SaleOrder
    act(() => root.render(<SaleOrderDetailItemsCard order={order} />))
    return host.querySelector('.desktop-order-total')?.textContent
  }
  try {
    const frozen = { frozenNetAmount: 177.30, shippedNetAmount: 118.20, unshippedNetAmount: 59.10 }
    const text = show(frozen)
    for (const item of ['商品金额¥180.00', '原折扣¥3.00', '已发净额¥118.20', '未发净额¥59.10', '成交净额¥177.30']) {
      expect(text).toContain(item)
    }
    expect(text).not.toContain('177.00')
    expect(show({ frozenNetAmount: 177.30 })).not.toContain('已发净额')
    expect(show({ ...frozen, unshippedNetAmount: 58.80 })).not.toContain('未发净额')
    expect(show({})).toContain('订单金额¥177.00')
    expect(show({ ...frozen, commercialModel: 'kit-v1', commercialGroups: [] })).toContain('订单金额¥177.00')
  } finally {
    act(() => root.unmount())
  }
})
