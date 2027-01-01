// @vitest-environment jsdom
import { act, useState } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createRoot } from 'react-dom/client'
import { expect, test, vi } from 'vitest'
import { PERMISSIONS, PERMISSION_GROUPS } from '@/lib/permission-codes'
import PermissionsPage from './index'

const fixtures = vi.hoisted(() => ({
  query: { data: undefined as string[] | undefined, isLoading: true, isError: false },
  save: vi.fn(),
  preview: vi.fn(async (_path: string, data: { permissions: string[] }) => ({
    items: [{
      name: 'inventory.inspect', label: '按仓核对', description: '读取当前授权仓库存',
      allowed: data.permissions.includes('inventory.view'),
      missingPermissions: data.permissions.includes('inventory.view') ? [] : ['inventory.view'],
    }],
  })),
  roleCode: 'warehouse',
}))
vi.mock('@/api/client', () => ({ payloadClient: { post: fixtures.preview } }))
vi.mock('@/hooks/usePermission', () => ({ usePermission: () => ({ can: () => true, roleId: 1 }) }))
vi.mock('@/hooks/usePermissions', () => ({
  useRoles: () => ({ data: [{ id: 2, code: fixtures.roleCode, name: '合成仓管角色', is_system: 0 }] }),
  useRolePermissions: () => ({ ...fixtures.query, reviewVersion: fixtures.query.data ? '1'.repeat(64) : undefined }),
  useSaveRolePermissions: () => ({ mutate: fixtures.save }),
  useCreateRole: () => ({}), useDeleteRole: () => ({}), useDuplicateRole: () => ({}),
}))

function PermissionsHarness() {
  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { gcTime: 0 } } }))
  return <QueryClientProvider client={client}><PermissionsPage /></QueryClientProvider>
}

test('加载或失败不能编辑，撤销后重读可编辑，后台变更不能覆盖草稿或直接提交', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const render = () => act(async () => root.render(<PermissionsHarness />))
  const button = (name: string) => [...host.querySelectorAll('button')].find(b => b.textContent === name)!
  try {
    await render()
    expect(button('编辑').disabled).toBe(true)
    fixtures.query = { data: [], isLoading: false, isError: true }
    await render()
    expect(button('编辑').disabled).toBe(true)
    fixtures.query = { data: [], isLoading: false, isError: false }
    await render()
    await act(async () => button('编辑').click())
    expect(button('保存修改').disabled).toBe(false)
    fixtures.query = { data: ['sale.order.view'], isLoading: false, isError: false }
    await render()
    expect(button('保存修改').disabled).toBe(true)
    await act(async () => button('保存修改').click())
    expect(fixtures.save).not.toHaveBeenCalled()
    await act(async () => button('取消编辑').click())
    expect(button('编辑').disabled).toBe(false)
  } finally {
    await act(async () => root.unmount())
    host.remove()
  }
})

test('保存期间继续勾选后，以已保存的权限核对回流数据并保留后续草稿', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const host = document.createElement('div')
  const root = createRoot(host)
  const render = () => act(async () => root.render(<PermissionsHarness />))
  const button = (name: string) => [...host.querySelectorAll('button')].find(b => b.textContent === name)!
  fixtures.query = { data: [], isLoading: false, isError: false }
  fixtures.save.mockClear()
  try {
    await render()
    await act(async () => button('编辑').click())
    const [first, second] = host.querySelectorAll<HTMLButtonElement>('section button[aria-pressed]')
    await act(async () => first.click())
    await act(async () => button('保存修改').click())
    const [submitted, options] = fixtures.save.mock.calls[0]
    await act(async () => second.click())
    await act(async () => options.onSuccess({}, submitted))
    fixtures.query = { ...fixtures.query, data: submitted.permissions }
    await render()
    expect(host.querySelector('[role="alert"]')).toBeNull()
    expect(button('保存修改').disabled).toBe(false)
    expect(second.getAttribute('aria-pressed')).toBe('true')
    await act(async () => button('保存修改').click())
    expect(fixtures.save.mock.lastCall?.[0].permissions).toHaveLength(2)
  } finally {
    await act(async () => root.unmount())
  }
})

test.each(['warehouse', 'preset_warehouse_reviewer'])('编辑 %s 的权限时单选和全选都遵守分岗', async roleCode => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  fixtures.roleCode = roleCode
  fixtures.query = { data: [], isLoading: false, isError: false }
  const host = document.createElement('div')
  const root = createRoot(host)
  const buttons = () => [...host.querySelectorAll('button')]
  const button = (name: string) => buttons().find(b => b.textContent === name)!
  try {
    await act(async () => root.render(<PermissionsHarness />))
    await act(async () => button('编辑').click())
    const reviewer = roleCode === 'preset_warehouse_reviewer'
    const review = ['执行复核', '复核完成', '执行打包', '打包完成']
    const pick = ['执行拣货', '管理批次']
    for (const name of reviewer ? pick : review) expect(button(name).disabled).toBe(true)
    await act(async () => { for (const b of buttons()) if (b.textContent === '全选本组') b.click() })
    for (const name of reviewer ? pick : review) expect(button(name).getAttribute('aria-pressed')).toBe('false')
    for (const name of reviewer ? review : pick) expect(button(name).getAttribute('aria-pressed')).toBe('true')
  } finally {
    await act(async () => root.unmount())
    fixtures.roleCode = 'warehouse'
  }
})

test('按实际操作检索授权，标清未授予项，筛选内批选不改动隐藏权限', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  fixtures.roleCode = 'warehouse'
  fixtures.query = { data: ['inventory.view', 'payment.confirm'], isLoading: false, isError: false }
  fixtures.save.mockClear()
  const host = document.createElement('div')
  const root = createRoot(host)
  const button = (name: string) => [...host.querySelectorAll('button')].find(b => b.textContent === name)!
  const search = (text: string) => act(async () => {
    const field = host.querySelector('input')!
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, text)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
  try {
    await act(async () => root.render(<PermissionsHarness />))
    await search('反核销')
    expect(host.textContent).toContain('应付结算确认')
    expect(host.textContent).toContain('作废手工账款')
    expect(host.textContent).toContain('解锁对账单')
    await search('校正账面')
    expect(host.textContent).toContain('未授予')
    expect(host.textContent).toContain('其他出库申请')
    expect(host.textContent).toContain('补货策略')
    await act(async () => button('编辑').click())
    await act(async () => button('全选匹配项').click())
    await search(' INVENTORY.ADJUST ')
    expect(host.querySelector('section button[aria-pressed]')?.getAttribute('aria-pressed')).toBe('true')
    await search('预收预付退款')
    expect(host.querySelector('section button[aria-pressed]')?.textContent).toContain('登记收付款')
    await search('下发盘点')
    expect(host.querySelector('section button[aria-pressed]')?.textContent).toContain('新建')
    await search('多箱合并')
    expect(host.querySelector('section button[aria-pressed]')?.textContent).toContain('拆分')
    await search('仓库范围')
    expect(host.querySelector('section button[aria-pressed]')?.textContent).toContain('编辑用户')
    await search('调账')
    await act(async () => button('清空匹配项').click())
    await act(async () => button('保存修改').click())
    expect(fixtures.save.mock.lastCall?.[0].permissions.sort()).toEqual(['inventory.adjust', 'inventory.view'])
  } finally {
    await act(async () => root.unmount())
  }
})

test('每个可选权限只出现一次，按组授予不会跨到资金、退款、工资或用户管理', () => {
  const codes = PERMISSION_GROUPS.flatMap(g => g.items.map(item => item.code))
  const hidden = new Set<string>([
    PERMISSIONS.ROLE_ASSIGN, PERMISSIONS.WAREHOUSE_TASK_DEBUG, PERMISSIONS.AUDIT_LOG_CLEAR, PERMISSIONS.SALE_CREDIT_OVERRIDE,
  ])
  expect(codes.sort()).toEqual(Object.values(PERMISSIONS).filter(code => !hidden.has(code)).sort())
  const groupOf = (key: string) => PERMISSION_GROUPS.find(g => g.items.some(item => item.code === key))!.items.map(item => item.code)
  expect(groupOf(PERMISSIONS.PAYMENT_EXECUTE)).toEqual(['payment.view', 'payment.create', 'payment.execute', 'payment.confirm'])
  expect(groupOf(PERMISSIONS.INVENTORY_ADJUST)).not.toContain(PERMISSIONS.SALE_ORDER_CANCEL)
  expect(groupOf(PERMISSIONS.REFUND_ORDER_EXECUTE)).not.toContain(PERMISSIONS.LOGISTICS_FREIGHT_RECONCILE)
  expect(groupOf(PERMISSIONS.FINANCE_EXPENSE_PAY)).not.toContain(PERMISSIONS.HR_PAYROLL_MANAGE)
  expect(groupOf(PERMISSIONS.PRINT_JOB_VIEW)).not.toContain(PERMISSIONS.USER_UPDATE)
  expect(groupOf(PERMISSIONS.PDA_DEVICE_MANAGE)).not.toContain(PERMISSIONS.USER_UPDATE)
})

test('空角色不重复展示未授权分组，历史权限码只读且随保存原样保留', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  fixtures.query = { data: [], isLoading: false, isError: false }
  fixtures.save.mockClear()
  const host = document.createElement('div')
  const root = createRoot(host)
  const render = () => act(async () => root.render(<PermissionsHarness />))
  const buttons = () => [...host.querySelectorAll('button')]
  const button = (name: string) => buttons().find(b => b.textContent === name)!
  try {
    await render()
    expect(host.textContent).toContain('尚未授予权限')
    expect(host.textContent).not.toContain('未授予未授予')
    fixtures.query = { ...fixtures.query, data: ['legacy.read', 'inventory.view'] }
    await render()
    expect(host.textContent).toContain('查看库存')
    expect(host.textContent).not.toContain('费用报销')
    expect(host.textContent).toContain('保留权限码（只读）')
    await act(async () => button('编辑').click())
    expect(buttons().some(b => b.textContent?.includes('legacy.read'))).toBe(false)
    await act(async () => button('查看库存').click())
    await act(async () => button('保存修改').click())
    expect(fixtures.save.mock.lastCall?.[0].permissions).toEqual(['legacy.read'])
  } finally {
    await act(async () => root.unmount())
  }
})

test('小满按权限草稿重新读取能力预览，未就绪时不发送请求，撤权后不沿用旧结果', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const host = document.createElement('div')
  const root = createRoot(host)
  fixtures.preview.mockClear()
  fixtures.query = { data: undefined, isLoading: true, isError: false }
  const render = () => act(async () => root.render(<PermissionsHarness />))
  const checkCount = async (enabled: number) => vi.waitFor(async () => {
    await act(async () => { await Promise.resolve() })
    expect(host.textContent).toContain('已开通 ' + enabled + '/1 项能力')
  })
  try {
    await render()
    expect(fixtures.preview).not.toHaveBeenCalled()
    fixtures.query = { data: ['inventory.view','assistant.use'], isLoading: false, isError: false }
    await render()
    await checkCount(1)
    expect(fixtures.preview).toHaveBeenCalledWith('/roles/assistant-preview',
      { permissions: ['assistant.use', 'inventory.view'], isSuper: false },
      expect.objectContaining({ signal: expect.anything(), _erpApiFallbackTried: true }))
    fixtures.query = { data: ['assistant.use'], isLoading: false, isError: false }
    await render()
    await checkCount(0)
    expect(fixtures.preview.mock.calls.at(-1)?.[1].permissions).toEqual(['assistant.use'])
    expect(host.textContent).not.toContain('已开通 1/1')
  } finally {
    await act(async () => root.unmount())
  }
})
