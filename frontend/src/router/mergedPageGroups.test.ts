// @vitest-environment jsdom
import { expect, test } from 'vitest'
import { MERGED_PAGE_GROUPS } from './mergedPageGroups'
import { buildWorkspaceTabRegistrationFromPath } from './workspaceRouteMeta'
import { ROUTE_ALIASES, buildTopNavSections, resolveRoutePermission } from './routeDefinitions'
import { hasPermission } from '@/lib/permissions'
import { PERMISSIONS } from '@/lib/permission-codes'

test('已取消页内合并 Tab，采购计划与补货彻底合并为单一路由 /procurement（/reports/replenishment 兼容跳转）', () => {
  expect(MERGED_PAGE_GROUPS).toHaveLength(0)
  expect(ROUTE_ALIASES['/reports/replenishment']).toBe('/procurement')
  expect(buildWorkspaceTabRegistrationFromPath('/reports/replenishment?warehouseId=3').key).toBe('/procurement')
  expect(buildWorkspaceTabRegistrationFromPath('/procurement?warehouseId=3').key).toBe('/procurement')

  const paths = [
    '/procurement',
    '/payments/receivable', '/reports/reconciliation/receivable',
    '/payments/payable', '/reports/reconciliation/payable',
    '/finance/dashboard', '/finance/accounts', '/finance/transactions',
    '/reports', '/reports/kpi', '/reports/profit-analysis',
    '/reports/warehouse-ops', '/reports/wave-performance', '/reports/pda-anomaly',
  ]
  const keys = paths.map(path => buildWorkspaceTabRegistrationFromPath(`${path}?warehouseId=3`).key)
  expect(new Set(keys).size).toBe(paths.length)
})

test('退役专业会计、固定资产与跨期补录路由，财务菜单保留发票管理与工资管理', () => {
  const sections = buildTopNavSections()
  expect(sections.find(s => s.label === '会计')).toBeUndefined()
  const finance = sections.find(s => s.label === '财务')
  expect(finance?.kind).toBe('menu')
  if (finance?.kind !== 'menu') throw new Error('财务菜单缺失')
  expect(finance.children.some(item => item.path === '/accounting/invoices' && item.label === '发票管理')).toBe(true)
  expect(finance.children.some(item => item.path === '/hr/payroll' && item.label === '工资管理')).toBe(true)
  expect(finance.children.some(item => item.path === '/accounting/backfills')).toBe(false)
  for (const p of ['/accounting/accounts', '/accounting/vouchers', '/accounting/ledger', '/accounting/reports', '/accounting/periods', '/accounting/tax', '/accounting/fixed-assets', '/accounting/consolidation', '/accounting/backfills']) {
    expect(resolveRoutePermission(p)).toBeUndefined()
  }
})

test('持报表权限或采购计划权限均可进入统一的「采购计划与补货」单一入口', () => {
  for (const granted of [[PERMISSIONS.REPORT_VIEW], [PERMISSIONS.PROCUREMENT_PLAN_VIEW], [PERMISSIONS.REPORT_VIEW, PERMISSIONS.PROCUREMENT_PLAN_VIEW]]) {
    const can = (permission: Parameters<typeof hasPermission>[1]) => hasPermission(granted, permission)
    const purchase = buildTopNavSections(can).find(section => section.label === '采购')
    expect(purchase?.kind).toBe('menu')
    if (purchase?.kind !== 'menu') throw new Error('采购菜单缺失')
    expect(purchase.children.map(item => [item.label, item.path])).toEqual([['采购计划与补货', '/procurement']])
  }
  expect(resolveRoutePermission('/procurement')).toEqual([PERMISSIONS.PROCUREMENT_PLAN_VIEW, PERMISSIONS.REPORT_VIEW])
})
