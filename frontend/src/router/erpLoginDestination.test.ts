import { expect, test } from 'vitest'
import { resolveErpLoginDestination } from './erpLoginDestination'
import { hasPermission } from '@/lib/permissions'
import { resolveRoutePermission } from './routeDefinitions'

const noPermissions = { roleId: 99, permissions: [] }
const paymentOnly = { roleId: 99, permissions: ['payment.view'] }

test.each([undefined, '/assistant', '/dashboard', '/dashboard?range=all', '/reports/role-workbench', '/missing', '/403', '/login', '//outside.invalid', 'https://outside.invalid', '/pda', 42])(
  '零权限账号的来源 %s 不能退回无权仪表盘', requested => {
    const destination = resolveErpLoginDestination(noPermissions, requested)
    expect(destination).not.toBe('/dashboard')
    expect(destination).not.toBe('/assistant')
    expect(destination).toBe('/no-access')
  },
)

test.each([undefined, '/assistant', '/dashboard', '/dashboard?range=all', '/reports/role-workbench', '/missing', '/403', '/login', '//outside.invalid', 'https://outside.invalid', '/pda', 42])(
  '仅 payment.view 的来源 %s 落到供应商往来', requested => {
    expect(resolveErpLoginDestination(paymentOnly, requested)).toBe('/payments/payable')
  },
)

test.each([null, undefined, { roleId: 99 }])('缺少账号或权限集合时不猜测有仪表盘权限：%s', user => {
  expect(resolveErpLoginDestination(user)).toBe('/no-access')
})

test.each([
  { permissions: ['assistant.use', 'report.view', 'dashboard.view', 'payment.view'], expected: '/assistant' },
  { permissions: ['assistant.use'], expected: '/assistant' },
  { permissions: ['report.view', 'dashboard.view', 'payment.view'], expected: '/dashboard' },
  { permissions: ['dashboard.view', 'payment.view'], expected: '/dashboard' },
  { permissions: ['purchase.order.view', 'payment.view'], expected: '/purchase' },
  { permissions: ['sale.order.view', 'payment.view'], expected: '/sale' },
  { permissions: ['location.view'], expected: '/locations' },
  { permissions: ['warehouse.task.assign'], expected: '/sorting-bins' },
])('按小满优先、无权回退仪表盘及既有顺序找首个有权页面：$expected', ({ permissions, expected }) => {
  const user = { roleId: 99, permissions }
  const destination = resolveErpLoginDestination(user)
  expect(destination).toBe(expected)
  expect(hasPermission(permissions, resolveRoutePermission(destination)!, user.roleId)).toBe(true)
})

test('仅有账款查看权时，有权来源优先于默认供应商往来并保留查询条件', () => {
  expect(resolveErpLoginDestination(paymentOnly, '/payments/receivable?keyword=keep')).toBe('/payments/receivable?keyword=keep')
  expect(resolveErpLoginDestination(paymentOnly, '/payments?keyword=keep')).toBe('/payments/payable?keyword=keep')
})

test('管理员默认落地进入小满', () => {
  expect(resolveErpLoginDestination({ roleId: 1, permissions: [] })).toBe('/assistant')
})

test('默认登录落点不会落入新建表单子路由（如 /sale/new-kit 或 /disposals/new）', () => {
  expect(resolveErpLoginDestination({ roleId: 99, permissions: ['sale.order.create'] })).toBe('/no-access')
  expect(resolveErpLoginDestination({ roleId: 99, permissions: ['inventory.disposal.create'] })).toBe('/no-access')
})
