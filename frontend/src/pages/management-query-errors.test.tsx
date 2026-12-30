// @vitest-environment jsdom
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, within } from '@testing-library/dom'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { chooseSelectOption } from '@/test/chooseSelectOption'
import PdaDevicesPage from './settings/pda-devices'
import AbcPage from './stockcheck/abc'
import CarrierAccountsPage from './carrier-accounts'

const read = vi.hoisted(() => ({
  devices: vi.fn(), warehouses: vi.fn(),
  createDevice: vi.fn(), editDevice: vi.fn(), deleteDevice: vi.fn(), unrestricted: true, modern: true,
  abc: vi.fn(), rules: vi.fn(), coverage: vi.fn(), carriers: vi.fn(), binding: vi.fn(),
}))
vi.mock('@/api/stockcheck', () => ({ getAbcListApi: read.abc, getCycleRulesApi: read.rules, getCoverageApi: read.coverage }))
vi.mock('@/api/pda-devices', () => ({
  listPdaDevicesApi: read.devices, createPdaDeviceApi: read.createDevice, updatePdaDeviceApi: read.editDevice,
  deletePdaDeviceApi: read.deleteDevice,
}))
vi.mock('@/api/warehouses', () => ({ getWarehousesActiveApi: read.warehouses }))
vi.mock('@/api/carriers', () => ({ getCarriersApi: read.carriers, getCarrierAccountBindingApi: read.binding }))
vi.mock('@/hooks/useActiveWorkspaceTab', () => ({ useActiveWorkspaceTab: () => true }))
vi.mock('@/hooks/usePermission', () => ({ usePermission: () => ({ can: () => true }) }))
vi.mock('@/api/client-capabilities', () => ({
  useClientCapabilities: () => ({ supports: () => read.modern, confirm: async () => read.modern, ownerKey: 'fixture', isCurrent: () => true }),
}))
vi.mock('@/hooks/useGlobalPolicyWriteCapability', () => ({
  useGlobalPolicyWriteCapability: () => ({ allowed: read.unrestricted, isAllowed: () => read.unrestricted, isError: false }),
}))

let host: HTMLDivElement, root: Root, cache: QueryClient
const failure = new Error('合成读取失败')
const carrier = { id: 7, name: '合成快递', code: 'CAR007', platformCode: 'sf', isActive: true }
const carrierList = { list: [carrier], pagination: { page: 1, pageSize: 100, total: 1 } }
const carrierBinding = { carrierId: 7, carrierName: carrier.name, platformCode: 'sf', monthlyAccount: 'M001', revision: 'r1', products: [], shippingProduct: '', shippingDeliveryType: '', enabled: false, active: true }
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  vi.resetAllMocks()
  read.unrestricted = true
  read.modern = true
  read.warehouses.mockResolvedValue([{ id: 7, name: '合成验证仓' }])
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  cache = new QueryClient({ defaultOptions: { queries: { retry: false } } })
})
afterEach(async () => {
  await act(async () => root.unmount())
  cache.clear()
  host.remove()
})
async function render(page: ReactNode, path = '/') {
  await act(async () => root.render(<MemoryRouter initialEntries={[path]}><QueryClientProvider client={cache}>{page}</QueryClientProvider></MemoryRouter>))
}
async function click(element: HTMLElement) { await act(async () => element.click()) }
async function retry(scope: HTMLElement = host) {
  const retryButton = await within(scope).findByRole('button', { name: '重试' })
  await click(retryButton)
}
async function refresh(key: string[]) {
  await act(async () => { await cache.invalidateQueries({ queryKey: key }) })
}

it('设备列表查询保留关键词，首次失败和刷新失败不显示空态或旧设备操作', async () => {
  const device = { id: 7, deviceName: '合成手持机', deviceCode: 'PDA007', status: 'active' }
  read.devices.mockResolvedValueOnce({ list: [], pagination: { total: 0 } })
  await render(<PdaDevicesPage />)
  await within(host).findByText('共 0 台')
  read.devices.mockRejectedValueOnce(failure).mockResolvedValue({ list: [device], pagination: { total: 1 } })
  await click(within(host).getByRole('button', { name: '查询' }))
  const filters = within(within(document.body).getByRole('dialog', { name: '查询 PDA 设备' }))
  await act(async () => { fireEvent.change(filters.getByRole('textbox', { name: '设备名称或设备码' }), { target: { value: 'PDA007' } }) })
  await click(filters.getByRole('button', { name: '查询' }))
  await within(host).findByText('设备列表加载失败')
  expect(host.textContent).not.toContain('暂无数据')
  await retry()
  await within(host).findByText(device.deviceName)
  expect(read.devices.mock.lastCall?.[0]).toMatchObject({ keyword: 'PDA007' })
  read.devices.mockRejectedValueOnce(failure)
  await refresh(['pda-devices'])
  await within(host).findByText('设备列表加载失败')
  expect(within(host).queryByRole('button', { name: '编辑' })).toBeNull()
  expect(host.textContent).not.toContain('共 1 台')
})

it('服务未声明时保留固定仓登记，不提供共用或删除操作', async () => {
  read.modern = false
  read.devices.mockResolvedValue({ list: [{ id: 7, deviceName: '合成手持机', warehouseId: 7, status: 'disabled' }], pagination: { total: 1 } })
  read.createDevice.mockResolvedValue(undefined)
  await render(<PdaDevicesPage />)
  const user = userEvent.setup()
  const menu = await within(host).findByRole('button', { name: '更多操作 合成手持机' })
  await act(async () => user.click(menu))
  expect(within(document.body).queryByRole('menuitem', { name: '删除' })).toBeNull()
  await act(async () => user.keyboard('{Escape}'))
  await click(within(host).getByRole('button', { name: '登记新设备' }))
  const dialog = within(await within(document.body).findByRole('dialog'))
  expect(dialog.queryByText(/不限仓/)).toBeNull()
  await act(async () => fireEvent.change(dialog.getByRole('textbox', { name: '设备名称' }), { target: { value: '手持机' } }))
  const trigger = dialog.getByRole('combobox', { name: '所属仓库' })
  Element.prototype.scrollIntoView ??= () => {}
  await act(async () => { trigger.focus(); await user.keyboard('{ArrowDown}') })
  expect(within(document.body).queryByRole('option', { name: '不限仓作业' })).toBeNull()
  await act(async () => { within(document.body).getByRole('option', { name: '合成验证仓' }).focus(); await user.keyboard('{Enter}') })
  await click(dialog.getByRole('button', { name: '登记并生成密钥' }))
  expect(read.createDevice).toHaveBeenCalledWith({ deviceName: '手持机', warehouseId: 7 })
})

it('已停用设备在更多操作中删除，取消不提交，确认后刷新列表', async () => {
  const user = userEvent.setup()
  const device = { id: 7, deviceName: '合成手持机', deviceCode: 'PDA007', warehouseId: 7, status: 'disabled' }
  read.devices.mockResolvedValue({ list: [device], pagination: { total: 1 } })
  read.deleteDevice.mockResolvedValue({ id: device.id })
  await render(<PdaDevicesPage />)
  const openDelete = async () => {
    const trigger = await within(host).findByRole('button', { name: '更多操作 PDA007' })
    await act(async () => user.click(trigger))
    const remove = within(document.body).getByRole('menuitem', { name: '删除' })
    await act(async () => user.click(remove))
    return within(document.body).findByRole('dialog', { name: /删除 PDA 设备/ })
  }
  const confirm = await openDelete()
  expect(confirm.textContent).toContain(device.deviceCode)
  await click(within(confirm).getByRole('button', { name: '取消' }))
  expect(read.deleteDevice).not.toHaveBeenCalled()
  const again = await openDelete()
  read.devices.mockResolvedValue({ list: [], pagination: { total: 0 } })
  await click(within(again).getByRole('button', { name: '删除' }))
  expect(read.deleteDevice).toHaveBeenCalledWith(device.id, expect.any(String))
  await vi.waitFor(() => expect(within(host).queryByText(device.deviceName)).toBeNull())
})

it.each(['登记新设备', '编辑'])('设备%s时可明确选择不限仓作业', async action => {
  read.devices.mockResolvedValue({ list: [{ id: 1, deviceName: '手持机', deviceCode: 'PDA007', warehouseId: 7, status: 'active' }], pagination: { total: 1 } })
  read.createDevice.mockResolvedValue(undefined)
  read.editDevice.mockResolvedValue(undefined)
  await render(<PdaDevicesPage />)
  await click(await within(host).findByRole('button', { name: action }))
  const dialog = within(await within(document.body).findByRole('dialog'))
  const create = action === '登记新设备'
  const submit = dialog.getByRole<HTMLButtonElement>('button', { name: create ? '登记并生成密钥' : '保存修改' })
  if (create) {
    await act(async () => { fireEvent.change(dialog.getByRole('textbox', { name: '设备名称' }), { target: { value: '手持机' } }) })
    expect(submit.disabled).toBe(true)
  }
  await chooseSelectOption(dialog.getByRole('combobox', { name: '所属仓库' }), '不限仓作业')
  await click(submit)
  const data = { deviceName: '手持机', warehouseId: null }
  if (create) expect(read.createDevice).toHaveBeenCalledWith(data)
  else expect(read.editDevice).toHaveBeenCalledWith(1, { warehouseId: null })
})

it.each(['登记新设备', '编辑'])('设备%s过程中服务撤回共用支持，保留名称、恢复选仓占位并阻止误写', async action => {
  read.devices.mockResolvedValue({ list: [{ id: 1, deviceName: '手持机', deviceCode: 'PDA007', warehouseId: 7, status: 'active' }], pagination: { total: 1 } })
  await render(<PdaDevicesPage />)
  await click(await within(host).findByRole('button', { name: action }))
  const dialog = within(await within(document.body).findByRole('dialog'))
  const input = dialog.getByRole<HTMLInputElement>('textbox', { name: '设备名称' })
  await act(async () => { fireEvent.change(input, { target: { value: '已填写的名称' } }) })
  const warehouse = dialog.getByRole('combobox', { name: '所属仓库' })
  await chooseSelectOption(warehouse, '不限仓作业')
  const submit = dialog.getByRole<HTMLButtonElement>('button', { name: action === '登记新设备' ? '登记并生成密钥' : '保存修改' })
  expect(submit.disabled).toBe(false)
  read.modern = false
  await click(submit)
  await refresh(['pda-devices'])
  await vi.waitFor(() => expect(submit.disabled).toBe(true))
  expect(warehouse.textContent).toContain('请选择所属仓库')
  expect(input.value).toBe('已填写的名称')
  expect(read.createDevice).not.toHaveBeenCalled()
  expect(read.editDevice).not.toHaveBeenCalled()
  await chooseSelectOption(warehouse, '合成验证仓')
  expect(submit.disabled).toBe(false)
})

it.each([7, null])('仅改名时不回写打开弹窗时的仓库 %s，刷新列表不改变编辑基准', async warehouseId => {
  const device = { id: 1, deviceName: '手持机', deviceCode: 'PDA007', warehouseId, status: 'active' }
  read.devices.mockResolvedValue({ list: [device], pagination: { total: 1 } })
  await render(<PdaDevicesPage />)
  await click(await within(host).findByRole('button', { name: '编辑' }))
  const dialog = within(await within(document.body).findByRole('dialog'))
  await act(async () => { fireEvent.change(dialog.getByRole('textbox', { name: '设备名称' }), { target: { value: '一号机' } }) })
  read.devices.mockResolvedValue({ list: [{ ...device, warehouseId: 8 }], pagination: { total: 1 } })
  await refresh(['pda-devices'])
  await click(dialog.getByRole('button', { name: '保存修改' }))
  expect(read.editDevice).toHaveBeenCalledWith(1, { deviceName: '一号机' })
})

it.each(['登记新设备', '编辑'])('设备%s时仓库选项读取失败可在弹窗重试，保留已输入名称', async action => {
  read.unrestricted = false
  read.warehouses.mockRejectedValueOnce(failure).mockResolvedValue([{ id: 7, name: '合成验证仓' }])
  read.devices.mockResolvedValue({ list: [{ id: 1, deviceName: '合成手持机', deviceCode: 'PDA007', warehouseId: null, status: 'active' }], pagination: { total: 1 } })
  await render(<PdaDevicesPage />)
  await click(await within(host).findByRole('button', { name: action }))
  const dialog = await within(document.body).findByRole('dialog')
  await within(dialog).findByText('仓库选项加载失败')
  const name = within(dialog).getByRole<HTMLInputElement>('textbox', { name: '设备名称' })
  await act(async () => { fireEvent.change(name, { target: { value: '待登记的手持机' } }) })
  await retry(dialog)
  await vi.waitFor(() => expect(within(dialog).queryByText('仓库选项加载失败')).toBeNull())
  await chooseSelectOption(within(dialog).getByRole('combobox', { name: '所属仓库' }), '合成验证仓')
  expect(name.value).toBe('待登记的手持机')
})

it('分档仓库选项首次失败可重试，选仓后才读取该仓分档', async () => {
  read.warehouses.mockRejectedValueOnce(failure).mockResolvedValue([{ id: 7, name: '合成验证仓' }])
  read.abc.mockResolvedValue([])
  await render(<AbcPage />)
  await within(host).findByText('仓库选项加载失败')
  expect(host.textContent).not.toContain('先选择仓库')
  expect(read.abc).not.toHaveBeenCalled()
  await retry()
  await within(host).findByText('先选择仓库')
  await chooseSelectOption(within(host).getByRole('combobox', { name: '当前仓库' }), '合成验证仓')
  expect(read.abc).toHaveBeenCalledWith({ warehouseId: 7 }, expect.any(AbortSignal))
})

it.each([
  ['商品分档结果', '商品分档结果加载失败', 'abc'],
  ['分批盘点规则', '分批盘点规则加载失败', 'rules'],
  ['按期盘点率', '按期盘点率加载失败', 'coverage'],
] as const)('%s 失败仅重试本页签、保留选仓，成功后退出错误状态', async (tab, error, source) => {
  const result = source === 'rules' ? { rules: [] } : []
  read[source].mockRejectedValueOnce(failure).mockResolvedValue(result)
  await render(<AbcPage />)
  if (source === 'abc') {
    await chooseSelectOption(within(host).getByRole('combobox', { name: '当前仓库' }), '合成验证仓')
  } else {
    await click(within(host).getByRole('tab', { name: tab }))
  }
  const panel = within(host).getByRole('tabpanel')
  await within(panel).findByText(error)
  expect(panel.textContent).not.toContain('暂无')
  await retry(panel)
  await vi.waitFor(() => expect(within(panel).queryByText(error)).toBeNull())
  expect(read[source]).toHaveBeenCalledTimes(2)
  if (source === 'abc') {
    // 重试使用独立的取消信号，业务参数不变。
    const [first, second] = read.abc.mock.calls
    expect(first).toEqual([{ warehouseId: 7 }, expect.any(AbortSignal)])
    expect(second).toEqual([first[0], expect.any(AbortSignal)])
    expect(second[1]).not.toBe(first[1])
    expect(second[1].aborted).toBe(false)
  } else {
    expect(read[source].mock.calls[1]).toEqual(read[source].mock.calls[0])
  }
  for (const other of ['abc', 'rules', 'coverage'] as const) {
    if (other !== source) expect(read[other]).not.toHaveBeenCalled()
  }
})

it('承运商账号列表读取失败不显示零条，重新加载恢复真实计数', async () => {
  read.carriers.mockRejectedValueOnce(failure).mockResolvedValue(carrierList)
  await render(<CarrierAccountsPage />, '/carrier-accounts')
  const sidebar = within(host).getByRole('complementary', { name: '快递账号列表' })
  await within(sidebar).findByRole('alert')
  expect(sidebar.textContent).not.toContain('0 个承运商')
  await click(within(sidebar).getByRole('button', { name: '重新加载' }))
  await within(sidebar).findByText(carrier.name)
  expect(sidebar.textContent).toContain('1 个承运商')
})

it('分批盘点规则刷新失败后保留编辑草稿，重试成功也不覆盖输入', async () => {
  const rule = { abcClass: 'A', intervalDays: 10, batchLimit: 50, enabled: true, isOverride: false }
  read.rules.mockResolvedValue({ rules: [rule] })
  await render(<AbcPage />)
  await click(within(host).getByRole('tab', { name: '分批盘点规则' }))
  await within(host).findByRole('cell', { name: '10' })
  await click(await within(host).findByRole('button', { name: '编辑规则' }))
  const days = within(host).getByRole<HTMLInputElement>('spinbutton', { name: 'A 类盘点周期（天）' })
  await act(async () => { fireEvent.change(days, { target: { value: '21' } }) })
  read.rules.mockRejectedValueOnce(failure).mockResolvedValue({ rules: [{ ...rule, intervalDays: 30 }] })
  await refresh(['cycle-rules'])
  await within(host).findByText(/分批盘点规则刷新失败/)
  expect(days.value).toBe('21')
  await retry()
  await vi.waitFor(() => expect(within(host).queryByText(/分批盘点规则刷新失败/)).toBeNull())
  expect(within(host).getByRole<HTMLInputElement>('spinbutton', { name: 'A 类盘点周期（天）' }).value).toBe('21')
})

it('首次读取绑定详情失败能从页头重试，保留错误原因和指定承运商', async () => {
  read.carriers.mockResolvedValue(carrierList)
  read.binding.mockRejectedValueOnce(failure).mockResolvedValue(carrierBinding)
  await render(<CarrierAccountsPage />, '/carrier-accounts?carrierId=7')
  const notice = await within(host).findByRole('alert')
  expect(notice.textContent).toContain(failure.message)
  expect(host.textContent).not.toContain('正在检查账号准备状态')
  await click(within(host).getByRole('button', { name: '刷新开通状态' }))
  await within(host).findByText('M001')
  expect(read.binding.mock.calls).toEqual([[7, 'sf'], [7, 'sf']])
})

it('开通状态刷新失败提示旧资料且保留编辑中的月结号，带草稿也能重试', async () => {
  read.carriers.mockResolvedValue(carrierList)
  read.binding.mockResolvedValue(carrierBinding)
  await render(<CarrierAccountsPage />, '/carrier-accounts?carrierId=7')
  await click(await within(host).findByRole('button', { name: '编辑' }))
  const monthly = () => within(host).getByRole<HTMLInputElement>('textbox', { name: '月结账号' })
  await act(async () => { fireEvent.change(monthly(), { target: { value: 'M-DRAFT' } }) })
  read.binding.mockRejectedValueOnce(failure)
  await refresh(['carriers', 'account-binding-detail'])
  const notice = await within(host).findByRole('alert')
  expect(notice.textContent).toContain('刷新失败')
  expect(monthly().value).toBe('M-DRAFT')
  const reload = within(host).getByRole<HTMLButtonElement>('button', { name: '刷新开通状态' })
  expect(reload.disabled).toBe(false)
  await click(reload)
  await vi.waitFor(() => expect(within(host).queryByRole('alert')).toBeNull())
  expect(monthly().value).toBe('M-DRAFT')
})
