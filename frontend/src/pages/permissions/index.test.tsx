// @vitest-environment jsdom
import { act, useState } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createRoot } from 'react-dom/client'
import { expect, test, vi } from 'vitest'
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
vi.mock('@/hooks/usePermission', () => ({ usePermission: () => ({ can: () => true }) }))
vi.mock('@/hooks/usePermissions', () => ({
  useRoles: () => ({ data: [{ id: 2, code: fixtures.roleCode, name: '合成仓管角色', is_system: 0 }] }),
  useRolePermissions: () => fixtures.query,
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
      { permissions: ['assistant.use', 'inventory.view'], isSuper: false }, { signal: expect.anything() })
    fixtures.query = { data: ['assistant.use'], isLoading: false, isError: false }
    await render()
    await checkCount(0)
    expect(fixtures.preview.mock.calls.at(-1)?.[1].permissions).toEqual(['assistant.use'])
    expect(host.textContent).not.toContain('已开通 1/1')
  } finally {
    await act(async () => root.unmount())
  }
})
