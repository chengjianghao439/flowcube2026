import { expect, test } from 'vitest'
import { isAccountingQuery } from './companyScope'

test('切账套清理发票跟踪、工资费率及含发票的详情，不影响销售列表和共用出纳账户', () => {
  expect(isAccountingQuery(['acct-invoice-order-tracking', 1, {}])).toBe(true)
  expect(isAccountingQuery(['hr-social-rates', 1, '2026'])).toBe(true)
  expect(isAccountingQuery(['hr-payroll-detail', 1, 6])).toBe(true)
  expect(isAccountingQuery(['sale', 6, 'company', 1, true])).toBe(true)
  expect(isAccountingQuery(['sale', { page: 1 }, false])).toBe(false)
  expect(isAccountingQuery(['sale', 6])).toBe(true)
  expect(isAccountingQuery(['sale', 6, 'packing-list'])).toBe(false)
  expect(isAccountingQuery(['sale', 'commercial-detail', 6])).toBe(false)
  expect(isAccountingQuery(['finance-accounts-active'])).toBe(false)
})
