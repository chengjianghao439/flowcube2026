import { afterEach, expect, test, vi } from 'vitest'
import { getPendingConfirmContainersPagedApi } from './inventory'

const get = vi.hoisted(() => vi.fn())
vi.mock('./client', () => ({ payloadClient: { get } }))
afterEach(() => { get.mockReset() })

const row = (id: number) => ({
  containerId: id, barcode: 'I' + id, warehouseId: 8, productId: 37, qty: 1.2, containerKind: 'inventory',
  latestPrintJobId: 10 + id, latestPrintStatus: 4,
})
const version = 'A'.repeat(64)
const page = { list: [row(8), row(7)], page: 1, pageSize: 2, total: 3, awaitingPrintTotal: 2, revision: version }
const read = (n = 1) => getPendingConfirmContainersPagedApi({ page: n, pageSize: 2 }, {
  _hasPdaWarehouseSnapshot: true, _pdaWarehouseId: 8,
})

test('按当前设备仓读取，要求清单版本，不让通用分页器合并条码', async () => {
  get.mockResolvedValue(page)
  expect(await read()).toEqual(page)
  expect(get).toHaveBeenCalledExactlyOnceWith('/inventory/containers/pending-confirm', expect.objectContaining({
    listMode: 'paged', headers: { 'X-Client': 'pda' }, _pdaWarehouseId: 8,
    params: { page: 1, pageSize: 2, includeRevision: 1 },
  }))
})

test.each([null, undefined, {}, { ...page, page: 2 }, { ...page, pageSize: 4 }, { ...page, total: 1 },
  { ...page, total: 1.5 }, { ...page, total: '3' }, { ...page, list: [] }, { ...page, list: [row(8)] },
  { ...page, awaitingPrintTotal: 1 }, { ...page, awaitingPrintTotal: 4 }, { ...page, awaitingPrintTotal: null },
  { ...page, revision: 'abc' }, { ...page, revision: null }, { ...page, list: [row(8), row(9)] },
  { ...page, list: [row(8), row(8)] },
])('损坏或错页的待确认结果不当成空清单或可作业清单 %#', async bad => {
  get.mockResolvedValue(bad)
  await expect(read()).rejects.toThrow(/不完整|已变化/)
})

test.each([{ warehouseId: 9 }, { qty: 0 }, { qty: -1 }, { qty: 1.234 }, { productId: null },
  { barcode: 'i8' }, { barcode: '' }, { containerId: 0 }, { latestPrintJobId: 18 }, { latestPrintJobId: null },
  { latestPrintStatus: 6 }, { latestPrintStatus: null }, { latestPrintStatus: '4' },
])('不接受混仓、重复码、错误数量或无效打印任务 %#', async bad => {
  get.mockResolvedValue({ ...page, list: [row(8), { ...row(7), ...bad }] })
  await expect(read()).rejects.toThrow(/不完整|已变化|作业仓/)
})

test('旧接口只接第一页数组，200 条上限不能当成全仓总数', async () => {
  get.mockResolvedValue(Array.from({ length: 200 }, (_, i) => row(300 - i)))
  expect(await read()).toMatchObject({ total: 200, legacyLimited: true })
  await expect(read(2)).rejects.toThrow(/已变化|不完整/)
  get.mockResolvedValue([row(4)])
  expect(await read()).toMatchObject({ total: 1 })
  get.mockResolvedValue([])
  expect(await read()).toMatchObject({ total: 0, list: [] })
})

test('没有打印任务和明确空清单可以显示，旧版分页不强制携带新字段', async () => {
  get.mockResolvedValue({ ...page, list: [], total: 0, awaitingPrintTotal: 0 })
  expect((await read()).total).toBe(0)
  get.mockResolvedValue({ page: 1, pageSize: 2, total: 1, list: [{ ...row(5), latestPrintStatus: null, latestPrintJobId: null }] })
  expect((await read()).list[0].latestPrintJobId).toBeNull()
})
