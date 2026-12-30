// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { getApiClientBaseURL, setApiClientBaseURL } from '@/api/clientBase'
import PdaInventoryQueryPage from './inventory-query'

const h = vi.hoisted(() => ({
  get: vi.fn(), err: vi.fn(), ok: vi.fn(),
  scan: null as unknown as (code: string) => Promise<unknown>,
}))
vi.mock('@/api/client', async importOriginal => ({
  ...await importOriginal<typeof import('@/api/client')>(), payloadClient: { get: h.get },
}))
vi.mock('@/store/authStore', () => ({
  useAuthStore: (select: (s: unknown) => unknown) => select({ user: { id: 1, roleId: 1, permissions: [] } }),
}))
vi.mock('@/lib/pdaDeviceBinding', async importOriginal => ({
  ...await importOriginal<typeof import('@/lib/pdaDeviceBinding')>(), getDeviceSession: () => ({ warehouseId: 1 }),
}))
vi.mock('@/hooks/usePdaFeedback', () => ({ usePdaFeedback: () => ({ flash: null, ok: h.ok, err: h.err, clear: vi.fn() }) }))
vi.mock('@/components/pda/PdaScanner', () => ({
  default: ({ onScan }: { onScan: typeof h.scan }) => { h.scan = onScan; return null },
}))

const wh = { warehouseId: 1, warehouseName: '一仓' }
const identity = (id: number) => ({ productId: id, productCode: 'G-' + id, productName: '导轨' + id, unit: '根' })
const box = (id: number, productId = 1) => ({
  ...wh, ...identity(productId), containerId: id, barcode: 'I' + (100000 + id), remainingQty: 1,
  containerKind: 'inventory', containerStatus: 'stored', locationCode: 'A-01', locationId: 8, locked: id === 1,
})
const pageRows = (page: number, total: number, productId = 1) => ({
  containerPage: { page, pageSize: 10, total },
  containers: Array.from({ length: Math.max(0, Math.min(10, total - 10 * (page - 1))) },
    (_, i) => box(10 * (page - 1) + i + 1, productId)),
})
function group(productId: number, page: number, total: number) {
  const lockedQty = total > 0 ? 1 : 0
  const rows = pageRows(page, total, productId)
  return {
    ...identity(productId), totalQty: total, lockedQty, availableQty: total - lockedQty, bindings: [], ...rows,
    containers: rows.containers.map(c => ({ ...c, containerId: c.containerId + productId * 1000, barcode: c.barcode + '-' + productId })),
  }
}
function place(page: number, total = 205) {
  return {
    location: { ...wh, id: 8, code: 'A-01', barcode: 'R000008', status: 1 },
    summary: { containerCount: total, skuCount: total ? 1 : 0, totalQty: total,
      unitTotals: total ? [{ unit: '根', skuCount: 1, containerCount: total, totalQty: total }] : [] },
    ...pageRows(page, total),
  }
}
function rack(page: number) {
  const { summary, containers, containerPage } = place(page)
  return {
    rack: { ...wh, id: 13, code: 'A', name: '五金', barcode: 'H000013', zone: '北' },
    summary: { ...summary, bindingCount: 0 }, bindings: [], containers, containerPage,
  }
}
let host: HTMLDivElement
let root: ReturnType<typeof createRoot>
beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  vi.resetAllMocks()
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await act(async () => root.render(<MemoryRouter><PdaInventoryQueryPage /></MemoryRouter>))
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
})
function scan(code: string) {
  return act(async () => { expect(await h.scan(code)).toBe('accepted') })
}
function button(name: string) {
  const b = [...host.querySelectorAll('button')].find(el => (el.ariaLabel || el.textContent) === name)
  expect(b, name).toBeTruthy()
  return b!
}
const click = (name: string) => act(async () => button(name).click())

test.each([[place, 'R000008'], [rack, 'H000013']] as const)('位置明细只呈现本页，保留原码并能直达末页和首页 %#', async (make, code) => {
  h.get.mockResolvedValueOnce(make(1)).mockResolvedValueOnce(make(21)).mockResolvedValueOnce(make(1))
  await scan(code)
  expect(host.textContent).toContain('205 根')
  expect(host.textContent).toContain('已锁定')
  expect(host.textContent).toContain('I100010')
  expect(button('上一页').disabled).toBe(true)
  await click('末页')
  expect(h.get.mock.calls[1][1].params).toEqual({ code, page: 21, pageSize: 10 })
  expect(host.textContent).toContain('I100205')
  expect(host.textContent).not.toContain('I100010')
  expect(button('下一页').disabled).toBe(true)
  await click('首页')
  expect(host.textContent).toContain('I100010')
  expect(host.textContent).not.toContain('I100205')
})

test('混合基本单位只分列数量，不给错误合计，缺单位标明箱数', async () => {
  h.get.mockResolvedValueOnce({
    ...place(1, 3), containers: [box(1), { ...box(2, 2), remainingQty: 0.05, unit: '米' }, { ...box(3, 3), remainingQty: 44, unit: null }],
    summary: { containerCount: 3, skuCount: 3, totalQty: null, unitTotals: [
      { unit: '根', totalQty: 1, containerCount: 1, skuCount: 1 }, { unit: '米', totalQty: 0.05, containerCount: 1, skuCount: 1 },
      { unit: null, totalQty: null, containerCount: 1, skuCount: 1 },
    ] },
  })
  await scan('R000008')
  expect(host.textContent).toContain('0.05 米')
  expect(host.textContent).toContain('1 根')
  expect(host.textContent).toContain('1 箱单位待核')
  expect(host.textContent).not.toContain('合计数量')
})

test('同名多规格只刷新选择的商品和它的数量，保留搜索截断提示与其余商品', async () => {
  h.get.mockResolvedValueOnce([{ ...group(7, 1, 11), hasMoreProducts: true }, group(8, 1, 1)])
    .mockResolvedValueOnce(group(7, 2, 13))
  await scan('P000007')
  expect(host.textContent).toContain('缩小搜索范围')
  expect(host.textContent).toContain('未锁定')
  await click('下一页')
  expect(h.get.mock.calls[1][1].params).toEqual({ productId: 7, page: 2, pageSize: 10 })
  expect(host.textContent).toContain('13 根')
  expect(host.textContent).toContain('I100013-7')
  expect(host.textContent).not.toContain('I100001-7')
  expect(host.textContent).toContain('I100001-8')
  expect(host.textContent).toContain('缩小搜索范围')
})

test('翻页遇网络错误保留本页并可同页重试，重试后数量减少时引导回首页', async () => {
  h.get.mockResolvedValueOnce(place(1)).mockRejectedValueOnce({ status: 503, message: '网络中断' })
    .mockResolvedValueOnce(place(2, 8)).mockResolvedValueOnce(place(1, 8))
  await scan('R000008')
  await click('下一页')
  expect(host.textContent).toContain('仍显示第 1 页')
  expect(host.textContent).toContain('I100010')
  await click('重试翻页')
  expect(h.get.mock.calls[2][1].params).toEqual(h.get.mock.calls[1][1].params)
  expect(host.textContent).not.toContain('I100010')
  expect(host.textContent).not.toContain('无在库货物')
  expect(host.textContent).toContain('本页已无明细')
  await click('返回首页')
  expect(host.textContent).toContain('I100008')
  expect(host.textContent).not.toContain('本页已无明细')
})

test('同帧翻页只请求一次，清除后旧回包不能覆盖新查询', async () => {
  let done!: (data: unknown) => void
  h.get.mockResolvedValueOnce(place(1)).mockReturnValueOnce(new Promise(resolve => { done = resolve }))
    .mockResolvedValueOnce([group(21, 1, 2)])
  await scan('R000008')
  await act(async () => { const next = button('下一页'); next.click(); next.click() })
  expect(h.get).toHaveBeenCalledTimes(2)
  expect(host.textContent).toContain('正在读取第 2 页')
  await click('清除结果')
  expect(h.get.mock.calls[1][1].signal.aborted).toBe(true)
  await scan('P000021')
  await act(async () => done(place(2)))
  expect(host.textContent).toContain('导轨21')
  expect(host.textContent).not.toContain('I100020')
  expect(h.err).not.toHaveBeenCalled()
})

test.each([
  [group(8, 2, 11)], [group(7, 1, 11)], [{ ...group(7, 2, 11), containers: [] }],
  [{ ...group(7, 2, 11), containerPage: undefined }], [[]],
  [{ ...group(7, 2, 11), totalQty: 999 }], [{ ...group(7, 2, 11), containers: [box(1, 8)] }],
  [{ ...group(7, 2, 11), containers: [{ ...box(1, 7), warehouseId: 2 }] }],
])('商品编号、仓、汇总或分页依据不符时拒绝显示错页 %#', async data => {
  h.get.mockResolvedValueOnce([group(7, 1, 11)]).mockResolvedValueOnce(data)
  await scan('P000007')
  await click('下一页')
  expect(h.err).toHaveBeenCalledOnce()
  expect(host.textContent).not.toContain('I100011')
  expect(host.textContent).not.toContain('I100001')
  expect(host.textContent).not.toContain('无在库现货')
})

test.each(['权限', '位置', '错页', '重复箱', '数量', '单位', '仓库'])('位置翻页发现%s变化应清空过期内容', async kind => {
  const response = place(2)
  if (kind === '位置') response.location.id++
  if (kind === '错页') response.containerPage.page++
  if (kind === '重复箱') response.containers[2].containerId = response.containers[0].containerId
  if (kind === '数量') response.summary.containerCount++
  if (kind === '单位') response.summary.unitTotals[0].containerCount--
  if (kind === '仓库') response.location.warehouseId++
  h.get.mockResolvedValueOnce(place(1))
  if (kind === '权限') h.get.mockRejectedValueOnce({ status: 403, message: '无仓库权限' })
  else h.get.mockResolvedValueOnce(response)
  await scan('R000008')
  await click('下一页')
  expect(h.err).toHaveBeenCalledOnce()
  expect(host.textContent).not.toContain('I100001')
  expect(host.textContent).not.toContain('I100011')
  expect(host.textContent).not.toContain('无在库货物')
})

test('旧版商品明细达到 200 箱后不能把未返回的商品显示为零，长清单本地翻页', async () => {
  const rows = Array.from({ length: 200 }, (_, i) => box(i + 1))
  h.get.mockResolvedValueOnce([
    { ...group(1, 1, 200), containers: rows, containerPage: undefined },
    { ...group(2, 1, 0), containerPage: undefined },
  ])
  await scan('P000001')
  expect(host.textContent).toContain('结果可能不完整')
  expect(host.textContent).not.toContain('当前无在库现货')
  expect(host.textContent).not.toContain('I100200')
  await click('末页')
  expect(host.textContent).toContain('I100200')
  expect(h.get).toHaveBeenCalledTimes(1)
})

test('旧版库位没有分组数据时按明细基本单位分别展示，不沿用混合合计', async () => {
  h.get.mockResolvedValueOnce({
    ...place(1, 2), containerPage: undefined, summary: { skuCount: 2, containerCount: 2, totalQty: 55 },
    containers: [{ ...box(1), remainingQty: 50 }, { ...box(2, 2), unit: '套', remainingQty: 5 }],
  })
  await scan('R000008')
  expect(host.textContent).toContain('50 根')
  expect(host.textContent).toContain('5 套')
  expect(host.textContent).not.toContain('55')
})

test('旧货架达到 200 箱，成功提示也不应把当前页当作全架合计', async () => {
  const rows = Array.from({ length: 200 }, (_, i) => box(i + 1))
  h.get.mockResolvedValueOnce({
    ...rack(1), containers: rows, containerPage: undefined,
    summary: { containerCount: 200, skuCount: 1, totalQty: 200, bindingCount: 0 },
  })
  await scan('H000013')
  expect(h.ok).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('结果可能不完整'))
  expect(host.textContent).toContain('仅统计已返回的箱码')
})

test('新旧服务均不能把权限错误当作可重试的传输故障', async () => {
  h.get.mockResolvedValueOnce(place(1)).mockRejectedValueOnce({ status: 403, code: 'NETWORK_ERROR' })
  await scan('R000008')
  await click('下一页')
  expect(host.textContent).not.toContain('I100001')
  expect(host.textContent).not.toContain('重试翻页')
})

test('多种商品初次仅显示汇总，展开后只渲染目标箱码，保留锁定提示', async () => {
  h.get.mockResolvedValueOnce(Array.from({ length: 20 }, (_, i) => group(i + 1, 1, 10)))
  await scan('P000001')
  expect(host.querySelectorAll('button[aria-expanded="false"]')).toHaveLength(20)
  expect(host.textContent).not.toContain('I10000')
  await act(async () => host.querySelectorAll<HTMLButtonElement>('button[aria-expanded="false"]')[1].click())
  expect(host.textContent).toContain('I100001-2')
  expect(host.textContent).not.toContain('I100001-1')
  expect(host.textContent).toContain('已锁定，任务待核')
})

test('服务器切换后清除旧查询，不能将原编号带到新地址翻页', async () => {
  const original = getApiClientBaseURL()
  h.get.mockResolvedValue(place(1))
  await scan('R000008')
  const turn = button('下一页')
  try {
    await act(async () => setApiClientBaseURL('/test-api'))
    expect(host.textContent).not.toContain('I100001')
    await act(async () => turn.click())
    expect(h.get).toHaveBeenCalledTimes(1)
  } finally {
    await act(async () => setApiClientBaseURL(original))
  }
})
