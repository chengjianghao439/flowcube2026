import type { QueryKey } from '@tanstack/react-query'

const ACCOUNTING_QUERY_ROOTS = new Set([
  'acct-vouchers', 'acct-ledger', 'acct-accounts', 'acct-invoices', 'acct-backfills',
  'accounting-periods', 'fixed-assets', 'tax-vat', 'tax-income',
  'tax-adjustments', 'consol-bs', 'consol-inc',
  'hr-employees', 'hr-payrolls', 'hr-payroll-detail', 'hr-social-rates',
  'acct-invoice-order-tracking',
])
export function isAccountingQuery(key: QueryKey): boolean {
  // 销售详情内嵌本账套的销项发票。列表、预占等仍是共用销售业务。
  return ACCOUNTING_QUERY_ROOTS.has(String(key[0])) || (key[0] === 'sale' && typeof key[1] === 'number'
    && (key.length === 2 || key[2] === 'company'))
}
export function isAccountingRequest(url = ''): boolean {
  return /^\/(?:accounting|fixed-assets|hr)(?:\/|$)/.test(url)
    || /^\/export\/(?:fixed-assets|accounting-periods|tax-adjustments)(?:\?|$)/.test(url)
}
