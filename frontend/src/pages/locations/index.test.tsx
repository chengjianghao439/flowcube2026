// @vitest-environment jsdom
import { act, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import LocationsPage from './index'
import type { Location } from '@/types/locations'
import type { TableColumn } from '@/types'
import { PERMISSIONS } from '@/lib/permission-codes'

const mocks = vi.hoisted(() => ({
  editing: null as Location | null, inventory: true, save: vi.fn(), refresh: vi.fn(),
}))
vi.mock('@/hooks/usePermission', () => ({ usePermission: () => ({ can: (code: string) => code !== PERMISSIONS.INVENTORY_VIEW || mocks.inventory }) }))
vi.mock('@/api/locations', () => ({
  getLocationsApi: vi.fn(), createLocationApi: vi.fn(), updateLocationApi: mocks.save, printLocationLabelApi: vi.fn(), deleteLocationApi: vi.fn(),
}))
vi.mock('@tanstack/react-query', async (importOriginal) => ({ ...await importOriginal<typeof import('@tanstack/react-query')>(), useQueryClient: () => ({ invalidateQueries: mocks.refresh }), useQuery: () => ({ data: [] }), useMutation: () => ({}) }))
vi.mock('@/components/shared/BaseCrudPage', () => ({
  default: (props: { onOpen: (row: Location | null) => void; renderForm: (row: Location | null) => ReactNode; canSubmit: () => boolean
    submitForm: (row: Location | null) => Promise<unknown>
    columns: TableColumn<Location>[]
  }) => <>
    <button onClick={() => props.onOpen(mocks.editing)}>打开表单</button>
    {props.renderForm(mocks.editing)}
    <button id="save" disabled={!props.canSubmit()} onClick={() => void props.submitForm(mocks.editing).catch(() => {})}>保存</button>
    {mocks.editing && props.columns.filter(c => ['capacity', 'containerCount'].includes(c.key as string)).map(c =>
      <span key={c.key as string} data-column={c.key}>{c.render?.(mocks.editing?.[c.key as keyof Location], mocks.editing!)}</span>)}
  </>,
}))
vi.mock('./LocationQueryDialog', () => ({ default: () => null }))
let host: HTMLDivElement
let root: ReturnType<typeof createRoot>
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  mocks.editing = null
  mocks.inventory = true
  mocks.save.mockReset().mockResolvedValue(undefined)
  mocks.refresh.mockReset()
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
})
afterEach(async () => { await act(async () => root.unmount()); host.remove() })
async function open() {
  await act(async () => root.render(<LocationsPage />))
  await act(async () => host.querySelector('button')!.click())
}
async function edit(key: string, value: string) {
  const input = host.querySelector<HTMLInputElement>(`#location-${key}`)!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
const code = () => host.querySelector<HTMLInputElement>('#location-code')!.value
const fixture = { id: 1, warehouseId: 1, code: 'A01-02-0304', zone: 'A', aisle: '1', rack: '2', level: '3', position: '4', capacity: 0, status: 1 } as Location

test('新建库位清空任一编码分段时移除过期的自动编码', async () => {
  await open()
  for (const [key, value] of Object.entries({ zone: 'QA', aisle: '1', rack: '2', level: '3', position: '4' })) await edit(key, value)
  expect(code()).toBe('QA01-02-0304')
  await edit('position', '')
  expect(code()).toBe('')
  await edit('position', '5')
  expect(code()).toBe('QA01-02-0305')
})

test('完整分段的存量库位清空分段后不能保存过期编码', async () => {
  mocks.editing = fixture
  await open()
  expect(host.querySelector<HTMLButtonElement>('#save')!.disabled).toBe(false)
  await edit('zone', '')
  expect(code()).toBe('')
  expect(host.querySelector<HTMLButtonElement>('#save')!.disabled).toBe(true)
})

test('历史手写编码分段不全时保持原编码，补齐分段后正常生成', async () => {
  mocks.editing = { ...fixture, code: 'LEGACY-01', zone: '', aisle: '', rack: '', level: '', position: '' }
  await open()
  await edit('zone', 'A')
  expect(code()).toBe('LEGACY-01')
  for (const [key, value] of Object.entries({ aisle: '1', rack: '2', level: '3', position: '4' })) await edit(key, value)
  expect(code()).toBe('A01-02-0304')
})

test('必填分段与缺项提示同步，自动编码不要求用户填写', async () => {
  await open()
  for (const [key, value] of Object.entries({ zone: 'A', aisle: '1', rack: '2', level: '3' })) await edit(key, value)
  expect(host.querySelector('#location-position')?.getAttribute('aria-required')).toBe('true')
  expect(host.querySelector('#location-code')?.hasAttribute('aria-required')).toBe(false)
  expect(host.querySelector('[role="status"]')?.textContent).toContain('选择仓库并填写「位」')
  await edit('position', '4')
  expect(host.querySelector('[role="status"]')?.textContent).toBe('还需选择仓库。')
})

const submit = () => host.querySelector<HTMLButtonElement>('#save')!
const input = (key: string) => host.querySelector<HTMLInputElement>('#location-' + key)!
const column = (key: string) => host.querySelector('[data-column="' + key + '"]')?.textContent

test('编辑保留库位名称和读取的版本，容量清空、非法或过长时不能误存为 0', async () => {
  mocks.editing = { ...fixture, name: '导轨前排', capacity: 24, editVersion: 'a'.repeat(64) }
  await open()
  expect(input('name').value).toBe('导轨前排')
  for (const invalid of ['', '-1', '1.5', '1e2', '4294967296']) {
    await edit('capacity', invalid)
    expect(input('capacity').value).toBe(invalid)
    expect(input('capacity').getAttribute('aria-invalid')).toBe('true')
    expect(submit().disabled).toBe(true)
    await act(async () => submit().click())
  }
  expect(mocks.save).not.toHaveBeenCalled()
  await edit('capacity', '0')
  expect(submit().disabled).toBe(false)
  await act(async () => submit().click())
  expect(mocks.save).toHaveBeenCalledWith(1, expect.objectContaining({
    warehouseId: 1, capacity: 0, name: '导轨前排', expectedVersion: 'a'.repeat(64),
  }), { skipGlobalError: true })
})

test('容量配置为 0 代表不限，在库 0 个条码正常显示 0', async () => {
  mocks.editing = { ...fixture, containerCount: 0 }
  await open()
  expect(column('capacity')).toBe('不限')
  expect(column('containerCount')).toBe('0')
})

test('缺少容量和条码数时显示未返回，保留旧服务端没有回传的容量', async () => {
  mocks.editing = { ...fixture, capacity: undefined }
  await open()
  expect(column('capacity')).toBe('—')
  expect(column('containerCount')).toBe('—')
  expect(input('capacity').disabled).toBe(true)
  await edit('remark', '仅维护备注')
  await act(async () => submit().click())
  expect(mocks.save).toHaveBeenCalledTimes(1)
  expect(mocks.save.mock.calls[0][1]).not.toHaveProperty('capacity')
})

test('缺少库存权限不能显示缓存中的在库数', async () => {
  mocks.inventory = false
  mocks.editing = { ...fixture, containerCount: 7 }
  await open()
  expect(column('containerCount')).toBeUndefined()
})

test('历史地址部分变更和编码过长都不能提交，恢复地址后保留原编码', async () => {
  mocks.editing = { ...fixture, code: 'HIS-1', zone: '', position: '' }
  await open()
  expect(submit().disabled).toBe(false)
  await edit('zone', 'A')
  expect(submit().disabled).toBe(true)
  await edit('zone', '')
  expect(code()).toBe('HIS-1')
  expect(submit().disabled).toBe(false)
  await edit('zone', 'A'.repeat(11))
  await edit('position', '5')
  expect(submit().disabled).toBe(true)
  expect(host.textContent).toContain('20')
  await edit('zone', 'B')
  expect(submit().disabled).toBe(false)
})

test('同时编辑版本冲突保留输入，刷新列表并阻止重提旧版本', async () => {
  mocks.editing = { ...fixture, capacity: 10, editVersion: '4'.repeat(64) }
  mocks.save.mockRejectedValueOnce({ status: 409, code: 'LOCATION_CHANGED' })
  await open()
  await edit('capacity', '36')
  await act(async () => submit().click())
  expect(input('capacity').value).toBe('36')
  expect(host.querySelector('[role=alert]')?.textContent).toContain('重新打开')
  expect(mocks.refresh).toHaveBeenCalledWith({ queryKey: ['locations'] })
  expect(submit().disabled).toBe(true)
  await act(async () => submit().click())
  expect(mocks.save).toHaveBeenCalledTimes(1)
})

test('未回传的名称不写空，编辑时状态、容量缺失与错误值要区分', async () => {
  mocks.editing = { ...fixture, capacity: 0 }
  await open()
  await edit('remark', '新备注')
  await act(async () => submit().click())
  expect(mocks.save.mock.calls[0][1]).not.toHaveProperty('name')
})

test('错误启停值和版本信息不能用默认值覆盖保存', async () => {
  mocks.editing = { ...fixture, status: 9 }
  await open()
  expect(submit().disabled).toBe(true)
  expect(host.querySelector('[role=alert]')?.textContent).toContain('状态')
  mocks.editing = { ...fixture, editVersion: '无效版本' }
  await act(async () => host.querySelector('button')!.click())
  expect(submit().disabled).toBe(true)
  expect(host.querySelector('[role=alert]')?.textContent).toContain('版本')
})
