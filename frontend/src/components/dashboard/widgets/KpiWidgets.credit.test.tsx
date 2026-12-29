import { renderToStaticMarkup } from 'react-dom/server'
import { expect, test, vi } from 'vitest'
import type { CreditWarning } from '@/types/dashboard'
import { KpiCreditWarning } from './KpiWidgets'

const warning = vi.hoisted(() => ({ data: undefined as CreditWarning | undefined }))
vi.mock('@/hooks/useDashboard', () => ({ useCreditWarning: () => warning }))

test('授信预警显示实际超额，零额度不会出现无意义的百分比', () => {
  for (const creditLimit of [0, 100]) {
    warning.data = {
      totalCustomers: 1, overCount: 1, highRiskCount: 0,
      top: [{
        customerId: 1, customerName: '合成客户', creditLimit, used: creditLimit + 0.0001, over: true,
        usageRate: creditLimit ? 1 : null, usageRatePct: creditLimit ? 100 : null, overAmount: 0.0001,
      }],
    }
    const html = renderToStaticMarkup(<KpiCreditWarning />)
    expect(html).toContain('1 家超限')
    expect(html).toContain('合成客户 超出 ¥0.0001')
    expect(html).not.toMatch(/(null|Infinity|100)%/)
  }
})

test('接近额度显示预警，旧接口没有超额字段时也能显示差额', () => {
  const row = { customerId: 7, customerName: '合成客户', creditLimit: 100, used: 90, over: false, usageRate: 0.9, usageRatePct: 90 }
  warning.data = { totalCustomers: 1, overCount: 0, highRiskCount: 1, top: [row] }
  expect(renderToStaticMarkup(<KpiCreditWarning />)).toContain('1 家接近额度')
  warning.data = { totalCustomers: 1, overCount: 1, highRiskCount: 0, top: [{ ...row, over: true, used: 100.0001 }] }
  expect(renderToStaticMarkup(<KpiCreditWarning />)).toContain('合成客户 超出 ¥0.0001')
})
