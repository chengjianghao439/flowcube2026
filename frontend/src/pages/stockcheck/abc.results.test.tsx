// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, within } from '@testing-library/dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { chooseSelectOption } from '@/test/chooseSelectOption'
import AbcClassPage from './abc'

const read = vi.hoisted(() => ({ list: vi.fn(), compute: vi.fn(), basis: vi.fn(), download: vi.fn(), manage: true }))
vi.mock('@/hooks/useActiveWorkspaceTab', () => ({ useActiveWorkspaceTab: () => true }))
vi.mock('@/hooks/useWarehouses', () => ({ useWarehousesActive: () => ({ data: [{ id: 7, name: '测试仓' }, { id: 8, name: '二号仓' }] }) }))
vi.mock('@/hooks/usePermission', () => ({ usePermission: () => ({ can: () => read.manage }) }))
vi.mock('@/hooks/useGlobalPolicyWriteCapability', () => ({ useGlobalPolicyWriteCapability: () => ({ allowed: false }) }))
vi.mock('@/hooks/useDirtyGuard', () => ({ useDirtyGuard: vi.fn() }))
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/exportDownload', () => ({ downloadExport: read.download }))
vi.mock('@/api/stockcheck', () => ({
  getAbcListApi: read.list, getAbcBasisApi: read.basis, recomputeAbcApi: read.compute, getCycleRulesApi: async () => ({ rules: [] }),
  getCoverageApi: async () => [], saveCycleRulesApi: vi.fn(),
}))

const row = { id: 12, warehouseId: 7, productId: 11, productCode: 'P001', productName: '缓冲铰链', abcClass: 'B', metricType: 'stock_value', metricValue: 100, cumulativePct: 0.95, windowDays: 90, computedAt: '2026-12-02T10:00:00+08:00' }
const result = { list: [row], pagination: { total: 1 }, snapshotId: '12-1' }
let host: HTMLDivElement
let root: Root
let qc: QueryClient
const view = () => within(host)
const button = (name: string) => view().getByRole('button', { name })
async function click(node: HTMLElement) { await act(async () => { fireEvent.click(node) }) }
async function fill(node: HTMLElement, value: string) { await act(async () => { fireEvent.change(node, { target: { value } }) }) }
async function selectWarehouse() {
  await chooseSelectOption(view().getByRole('combobox', { name: '当前仓库' }), '测试仓')
}
async function render() {
  await act(async () => { root.render(<QueryClientProvider client={qc}><AbcClassPage /></QueryClientProvider>) })
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  read.list.mockReset().mockResolvedValue(result)
  read.compute.mockReset().mockImplementation(async input => ({ ...input, classified: 1 }))
  read.basis.mockReset().mockResolvedValue({ warehouseId: 7, metricType: 'stock_value', windowDays: null, mixed: false, version: '7:1:12' })
  read.download.mockReset().mockResolvedValue(undefined)
  read.manage = true
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
})
afterEach(() => { act(() => root.unmount()); qc.clear(); host.remove(); vi.unstubAllGlobals() })

it('已保存库存口径不随重算表单切换，清空、零、负数或小数不应替换成默认 90 天', async () => {
  await render()
  expect(button('导出 Excel').hasAttribute('disabled')).toBe(true)
  await selectWarehouse()
  await view().findByText('缓冲铰链')
  expect(host.textContent).toContain('库存占用金额')
  expect(host.textContent).not.toContain('90 天')
  await click(button('重算本仓分档'))
  const dialog = within(within(document.body).getByRole('dialog', { name: '重算本仓分档' }))
  await chooseSelectOption(await dialog.findByRole('combobox', { name: '分档统计口径' }), '按出库消耗金额')
  const field = dialog.getByLabelText('统计天数')
  const submit = dialog.getByRole('button', { name: '确认重算' })
  for (const value of ['', '0', '-1', '0.5']) {
    await fill(field, value)
    expect(submit.hasAttribute('disabled')).toBe(true)
    expect(dialog.getByRole('alert').textContent).toContain('正整数')
  }
  expect(host.textContent).toContain('库存占用金额')
  expect(read.compute).not.toHaveBeenCalled()
  await fill(field, '31')
  await click(submit)
  await vi.waitFor(() => expect(read.compute).toHaveBeenCalledWith({ warehouseId: 7, metricType: 'sold_value', windowDays: 31, expectedVersion: '7:1:12' }, expect.objectContaining({ skipGlobalError: true })))
  await vi.waitFor(() => expect(read.list).toHaveBeenCalledTimes(2))
})

it('查询只应用已提交关键词，切到其他页签不导出商品分档，切回保留档位与导出版本', async () => {
  await render()
  await selectWarehouse()
  await view().findByText('缓冲铰链')
  await click(view().getByRole('radio', { name: 'B 类' }))
  await vi.waitFor(() => expect(read.list).toHaveBeenLastCalledWith({ warehouseId: 7, abcClass: 'B' }, expect.any(AbortSignal)))
  await click(button('查询商品'))
  const dialog = within(within(document.body).getByRole('dialog', { name: '查询商品' }))
  await fill(dialog.getByRole('textbox'), ' 缓冲 ')
  expect(read.list).toHaveBeenCalledTimes(2)
  await click(dialog.getByRole('button', { name: '查询' }))
  await vi.waitFor(() => expect(read.list).toHaveBeenLastCalledWith({ warehouseId: 7, keyword: '缓冲', abcClass: 'B' }, expect.any(AbortSignal)))
  await view().findByText('缓冲铰链')
  await click(view().getByRole('tab', { name: '按期盘点率' }))
  expect(view().queryByRole('button', { name: '导出 Excel' })).toBeNull()
  await click(view().getByRole('tab', { name: '商品分档结果' }))
  await vi.waitFor(() => expect(button('导出 Excel').hasAttribute('disabled')).toBe(false))
  await click(button('导出 Excel'))
  expect(read.download).toHaveBeenCalledWith('/export/abc', { warehouseId: '7', abcClass: 'B', keyword: '缓冲', snapshotId: '12-1' })
})

it('只读账号不显示重算，截断结果列明总数，不完整旧版结果也不能冒充全部', async () => {
  read.manage = false
  read.list.mockResolvedValueOnce({ ...result, pagination: { total: 5203 }, truncated: true })
  await render()
  await selectWarehouse()
  await view().findByText(/超过单次加载上限/)
  expect(host.textContent).toContain((5203).toLocaleString())
  expect(view().queryByRole('button', { name: '重算本仓分档' })).toBeNull()
  read.list.mockResolvedValueOnce(Array.from({ length: 1000 }, (_, i) => ({ ...row, productId: i + 1 })))
  await act(async () => { await qc.invalidateQueries({ queryKey: ['abc-classes'] }) })
  await view().findByText(/可能未显示全部/)
  expect(button('导出 Excel').hasAttribute('disabled')).toBe(true)
})

it('过期、无权限或查询失败时不可导出残留数据', async () => {
  await render()
  await selectWarehouse()
  await view().findByText('缓冲铰链')
  read.list.mockRejectedValue(new Error('分档结果已更新'))
  await act(async () => { await qc.invalidateQueries({ queryKey: ['abc-classes'] }) })
  await view().findByText('商品分档结果刷新失败')
  expect(button('导出 Excel').hasAttribute('disabled')).toBe(true)
  expect(view().queryByText('缓冲铰链')).toBeNull()
})

it('导出检测到保存版本变化时刷新列表，绝不自动重导', async () => {
  read.download.mockRejectedValueOnce(Object.assign(new Error('分档结果已更新'), { code: 'ABC_RESULTS_CHANGED' }))
  await render()
  await selectWarehouse()
  await view().findByText('缓冲铰链')
  read.list.mockResolvedValueOnce({ ...result, list: [{ ...row, productName: '新铰链' }], snapshotId: '13-1' })
  await click(button('导出 Excel'))
  await view().findByText('新铰链')
  expect(read.download).toHaveBeenCalledTimes(1)
  await click(button('导出 Excel'))
  expect(read.download).toHaveBeenLastCalledWith('/export/abc', { warehouseId: '7', snapshotId: '13-1' })
})

it('重算默认沿用保存的库存口径，库存口径不传隐藏天数', async () => {
  await render()
  await selectWarehouse()
  await view().findByText('缓冲铰链')
  await click(button('重算本仓分档'))
  const dialog = within(within(document.body).getByRole('dialog', { name: '重算本仓分档' }))
  expect((await dialog.findByRole('combobox')).textContent).toBe('按库存占用金额')
  expect(dialog.queryByLabelText('统计天数')).toBeNull()
  expect(dialog.getByText(/测试仓/).textContent).toContain('全部分档结果')
  await click(dialog.getByRole('button', { name: '确认重算' }))
  await vi.waitFor(() => expect(read.compute).toHaveBeenCalledWith({ warehouseId: 7, metricType: 'stock_value', expectedVersion: '7:1:12' }, expect.objectContaining({ automaticReplay: false })))
})

it('出库消耗、库存占用混合的历史结果逐行显示口径，库存行没有统计窗口', async () => {
  read.list.mockResolvedValue([{ ...row }, { ...row, id: 13, productId: 12, productName: '滑轨', metricType: 'sold_value', windowDays: 60 }])
  await render()
  await selectWarehouse()
  const stock = (await view().findByText('缓冲铰链')).closest('tr')
  const sale = (await view().findByText('滑轨')).closest('tr')
  expect(stock?.textContent).toContain('库存占用金额')
  expect(stock?.textContent).not.toContain('90 天')
  expect(sale?.textContent).toContain('出库消耗金额 · 60 天')
})

it('服务返回其他仓库的行时，不能混入本仓列表和导出', async () => {
  read.list.mockResolvedValueOnce({ ...result, list: [{ ...row, warehouseId: 8 }] })
  await render()
  await selectWarehouse()
  await view().findByText('商品分档结果加载失败')
  expect(host.textContent).not.toContain('缓冲铰链')
  expect(button('导出 Excel').hasAttribute('disabled')).toBe(true)
})

it('切离分档页立即取消未完成的多批读取，重新进入使用新信号', async () => {
  let finish!: (value: typeof result) => void
  read.list.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  await render()
  await selectWarehouse()
  const first = read.list.mock.calls[0][1] as AbortSignal
  await click(view().getByRole('tab', { name: '按期盘点率' }))
  expect(first.aborted).toBe(true)
  await act(async () => { finish({ ...result, list: [{ ...row, productName: '已放弃的旧批次' }] }) })
  await click(view().getByRole('tab', { name: '商品分档结果' }))
  await view().findByText('缓冲铰链')
  expect(host.textContent).not.toContain('已放弃的旧批次')
  expect(read.list.mock.calls[1][1].aborted).toBe(false)
})

async function computeForm() {
  await render()
  await selectWarehouse()
  await vi.waitFor(() => expect(button('重算本仓分档').hasAttribute('disabled')).toBe(false))
  await click(button('重算本仓分档'))
  return within(within(document.body).getByRole('dialog', { name: '重算本仓分档' }))
}
it('列表没有命中时也单独获取整仓口径，不能回退到 90 天', async () => {
  read.list.mockResolvedValue({ list: [], pagination: { total: 0 }, snapshotId: '0-0' })
  read.basis.mockResolvedValue({ warehouseId: 7, metricType: 'sold_value', windowDays: 21, mixed: false, version: '7:1:12' })
  const form = await computeForm()
  expect((await form.findByLabelText<HTMLInputElement>('统计天数')).value).toBe('21')
  expect(read.basis).toHaveBeenCalledExactlyOnceWith(7, expect.any(AbortSignal))
  await click(form.getByRole('button', { name: '取消' }))
  expect(read.compute).not.toHaveBeenCalled()
})

it('重算期间同事提交新口径，保留输入并阻止再次写入，手动重新读取后按新版本确认', async () => {
  read.compute.mockRejectedValueOnce(Object.assign(Error('本仓分档已更新'), { code: 'ABC_RESULTS_CHANGED', status: 409 }))
  const form = await computeForm()
  await chooseSelectOption(await form.findByRole('combobox'), '按出库消耗金额')
  await fill(form.getByLabelText('统计天数'), '31')
  await click(form.getByRole('button', { name: '确认重算' }))
  expect(await form.findByText(/本仓分档已更新/)).toBeTruthy()
  expect(form.getByRole('button', { name: '确认重算' }).hasAttribute('disabled')).toBe(true)
  expect(form.getByLabelText<HTMLInputElement>('统计天数').value).toBe('31')
  expect(read.compute).toHaveBeenCalledTimes(1)
  read.basis.mockResolvedValueOnce({ warehouseId: 7, metricType: 'sold_value', windowDays: 60, mixed: false, version: '7:1:13' })
  await click(form.getByRole('button', { name: '重新读取' }))
  await vi.waitFor(() => expect(form.getByLabelText<HTMLInputElement>('统计天数').value).toBe('60'))
  await click(form.getByRole('button', { name: '确认重算' }))
  await vi.waitFor(() => expect(read.compute).toHaveBeenLastCalledWith({
    warehouseId: 7, metricType: 'sold_value', windowDays: 60, expectedVersion: '7:1:13',
  }, expect.objectContaining({ automaticReplay: false })))
})

it.each([{ warehouseId: 8 }, { version: '' }, { windowDays: 0, metricType: 'sold_value' }, { mixed: 'false' }])(
  '整仓口径无法核实时不可带入其他仓、无效值或默认值 %#', async override => {
    read.basis.mockResolvedValue({ warehouseId: 7, windowDays: null, metricType: 'stock_value', mixed: false, version: '7:1:12', ...override })
    const form = await computeForm()
    expect(await form.findByRole('alert')).toBeTruthy()
    expect(form.queryByRole('button', { name: '确认重算' })).toBeNull()
    expect(read.compute).not.toHaveBeenCalled()
  })

it('混合口径必须先显式选择，不能从当前筛选商品猜测', async () => {
  read.basis.mockResolvedValue({ warehouseId: 7, windowDays: null, metricType: null, mixed: true, version: '7:2:25' })
  const form = await computeForm()
  expect(await form.findByText(/不一致/)).toBeTruthy()
  const submit = form.getByRole('button', { name: '确认重算' })
  expect(submit.hasAttribute('disabled')).toBe(true)
  await chooseSelectOption(form.getByRole('combobox'), '按库存占用金额')
  expect(submit.hasAttribute('disabled')).toBe(false)
})

it.each([{ warehouseId: 8 }, { classified: -1 }, { metricType: 'sold_value' }])('错仓错口径或非法数量不能提示重算成功 %#', async override => {
  read.compute.mockResolvedValue({ warehouseId: 7, metricType: 'stock_value', classified: 12, ...override })
  const form = await computeForm()
  await click(await form.findByRole('button', { name: '确认重算' }))
  expect((await form.findByRole('alert')).textContent).toMatch(/核对|核实/)
  expect(form.getByRole('button', { name: '确认重算' }).hasAttribute('disabled')).toBe(true)
  expect(read.compute).toHaveBeenCalledTimes(1)
})

it('断网后手工重新读取相同版本也能重新核对，不自动再次执行', async () => {
  read.compute.mockRejectedValueOnce(Error('合成网络中断'))
  const form = await computeForm()
  await click(await form.findByRole('button', { name: '确认重算' }))
  await click(await form.findByRole('button', { name: '重新读取' }))
  await vi.waitFor(() => expect(form.getByRole('button', { name: '确认重算' }).hasAttribute('disabled')).toBe(false))
  expect(read.basis).toHaveBeenCalledTimes(2)
  expect(read.compute).toHaveBeenCalledTimes(1)
  expect(form.getByRole('combobox').textContent).toBe('按库存占用金额')
})

it('切换服务器取消原口径读取并关闭旧窗口', async () => {
  const { setApiClientBaseURL } = await import('@/api/client')
  let signal: AbortSignal | undefined
  read.basis.mockImplementationOnce((_warehouseId: number, value: AbortSignal) => {
    signal = value
    return new Promise(() => {})
  })
  const form = await computeForm()
  expect(form.getByText('正在加载本仓统计口径…')).toBeTruthy()
  try {
    await act(async () => { setApiClientBaseURL('http://127.0.0.1:12443/api') })
    expect(signal?.aborted).toBe(true)
    expect(within(document.body).queryByRole('dialog', { name: '重算本仓分档' })).toBeNull()
    expect(read.compute).not.toHaveBeenCalled()
  } finally { await act(async () => { setApiClientBaseURL('/api') }) }
})
