// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, getByRole, queryByRole } from '@testing-library/dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { payloadClient, ApiClientError } from '@/api/client'
import { getApiClientBaseURL, setApiClientBaseURL } from '@/api/clientBase'
import { useAuthStore } from '@/store/authStore'
import KeepAliveSection from '@/components/shared/KeepAliveSection'
import AverageCost from './avg-cost-reconciliation'

const notice = vi.hoisted(() => ({ success: vi.fn(), warning: vi.fn(), error: vi.fn() }))
vi.mock('@/lib/toast', () => ({ toast: notice }))

const base = getApiClientBaseURL()
const permissions = ['report.view', 'inventory.view', 'inventory.adjust']
const login = (allowed = permissions) => useAuthStore.getState().login(crypto.randomUUID(), null, {
  id: 17, username: 'fixture', roleName: '仓管', roleId: 5, realName: '合成人员', permissions: allowed,
})
const row = {
  rowKey: '17-6', productId: 17, warehouseId: 6, productCode: 'SP017', productName: '合成铰链',
  warehouseName: '五金仓', unit: '只', productSpec: '110°',
}
const version = 'a'.repeat(64)
const onlyReserved = {
  ok: true, allConsistent: false, affectedDimensions: 1, reservedDriftedCount: 1, reviewVersion: version,
  totalRows: 0, driftedCount: 0, allDriftedCount: 0, allDiffValue: 0, totalDiffValue: 0, list: [],
  reservedList: [{ ...row, cacheReserved: 0, ledgerReserved: 2.25, diffReserved: -2.25 }],
}
const clean = { ...onlyReserved, reviewVersion: 'f'.repeat(64), allConsistent: true, affectedDimensions: 0,
  reservedDriftedCount: 0, reservedList: [] }
const receipt = { ok: true, fixed: 0, total: 0, rows: [], reservedFixed: 1, affectedDimensions: 1,
  reservedRows: [{ productId: 17, warehouseId: 6, before: 0, after: 2.25 }] }
let host: HTMLDivElement, root: Root, client: QueryClient
const read = () => vi.mocked(payloadClient.get)
const write = () => vi.mocked(payloadClient.post)
const button = (name: string) => getByRole(document.body, 'button', { name }) as HTMLButtonElement
const click = async (name: string) => act(async () => { fireEvent.click(button(name)) })
const draw = async (active = true) => {
  await act(async () => root.render(<QueryClientProvider client={client}>
    <KeepAliveSection active={active}><AverageCost /></KeepAliveSection>
  </QueryClientProvider>))
}
const settle = async () => act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })
const show = async () => { await draw(); await settle() }

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  vi.spyOn(payloadClient, 'get').mockResolvedValue(onlyReserved)
  vi.spyOn(payloadClient, 'post').mockResolvedValue(receipt)
  login()
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 300_000 } } })
})

afterEach(async () => {
  await act(async () => root.unmount())
  client.clear()
  onlineManager.setOnline(true)
  host.remove()
  setApiClientBaseURL(base)
  useAuthStore.getState().logout()
  vi.restoreAllMocks()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

test('没有现货也显示预占差额，只校正一次、只复读一次并正确反馈预占项数', async () => {
  read().mockResolvedValueOnce(onlyReserved).mockResolvedValue(clean)
  await show()
  expect(host.textContent).toContain('合成铰链')
  expect(host.textContent).toContain('五金仓')
  expect(host.textContent).toContain('-2.25')
  expect(host.textContent).not.toContain('一致 · 0 行')
  expect(read().mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal)
  expect(button('校正账面').disabled).toBe(false)
  await click('校正账面')
  const confirm = button('确认校正')
  expect(document.body.textContent).toContain('预占数量 1 项')
  expect(write()).not.toHaveBeenCalled()
  await act(async () => { fireEvent.click(confirm); fireEvent.click(confirm) })
  await settle()
  expect(write()).toHaveBeenCalledExactlyOnceWith('/inventory/resync-stock', { reviewVersion: version }, expect.objectContaining({
    automaticReplay: false, baseURL: base, _operatorAccessRevision: expect.any(Number), _authSessionGeneration: expect.any(Number),
  }))
  expect(read()).toHaveBeenCalledTimes(2)
  expect(host.querySelector('[role="status"]')?.textContent).toContain('预占数量 1 项')
  expect(notice.success).not.toHaveBeenCalled()
  expect(notice.warning).not.toHaveBeenCalled()
  expect(button('校正账面').disabled).toBe(true)
  expect(host.textContent).not.toContain('合成铰链')
})

test('确认告知全部差异和全量价值，不把前 200 行当作完整修复范围', async () => {
  read().mockResolvedValue({ ...onlyReserved, ok: false, truncated: true, allDriftedCount: 205, driftedCount: 200,
    totalDiffValue: 202, allDiffValue: 204.33, totalRows: 200, matchedRows: 226, affectedDimensions: 206,
    list: Array.from({ length: 200 }, (_, i) => ({
      ...row, productId: i + 100, rowKey: String(i + 100) + '-6', drifted: true, unitCost: 1.005,
      diffValue: 1.01, cacheQty: 2, containerQty: 1, diffQty: 1,
    })) })
  await show()
  expect(host.textContent).toContain('205 项账面差异')
  expect(host.textContent).toContain('¥204.33')
  expect(host.textContent).toContain('200 / 226')
  await click('校正账面')
  const dialog = getByRole(document.body, 'dialog')
  expect(dialog.textContent).toContain('库存数量 205 项')
  expect(dialog.textContent).toContain('预占数量 1 项')
  expect(dialog.textContent).toContain('全部')
  await click('取消')
  expect(write()).not.toHaveBeenCalled()
})

test.each(['重登', '服务器', '撤权后恢复', '隐藏重开'])('确认中%s丢弃原确认并重新核对', async reason => {
  await show()
  await click('校正账面')
  const old = button('确认校正')
  if (reason === '隐藏重开') { await draw(false); await draw() }
  else await act(async () => {
    if (reason === '重登') login()
    else if (reason === '服务器') { setApiClientBaseURL('/new/api'); setApiClientBaseURL(base) }
    else {
      useAuthStore.getState().updateUser({ permissions: ['report.view'] })
      useAuthStore.getState().updateUser({ permissions })
    }
  })
  await settle()
  expect(queryByRole(document.body, 'button', { name: '确认校正' })).toBeNull()
  await act(async () => { fireEvent.click(old) })
  expect(write()).not.toHaveBeenCalled()
  expect(read()).toHaveBeenCalledTimes(2)
})

test('刷新失败保留上次成功数据并禁止校正，服务端拒绝后清除旧量', async () => {
  await show()
  read().mockRejectedValueOnce(new Error('模拟断网'))
  await click('立即刷新')
  await settle()
  expect(host.textContent).toContain('合成铰链')
  expect(host.textContent).toContain('上次成功')
  expect(button('校正账面').disabled).toBe(true)
  read().mockRejectedValueOnce(new ApiClientError({ status: 403, message: '无权查看' }))
  await click('重试')
  await settle()
  expect(host.textContent).not.toContain('合成铰链')
  expect(write()).not.toHaveBeenCalled()
})

test('没有调整权限时允许查看差额，缺少服务端对账版本时也不得提交', async () => {
  login(['report.view', 'inventory.view'])
  await show()
  expect(host.textContent).toContain('合成铰链')
  expect(queryByRole(host, 'button', { name: '校正账面' })).toBeNull()
  read().mockResolvedValue({ ...onlyReserved, reviewVersion: undefined })
  await act(async () => login())
  await settle()
  expect(button('校正账面').disabled).toBe(true)
  expect(host.textContent).toContain('对账版本')
})

test('校正遇到版本冲突只重新核对，不能自动重发', async () => {
  write().mockRejectedValueOnce(new ApiClientError({ status: 409, code: 'INVENTORY_REVIEW_CHANGED', message: '对账差异已变更' }))
  read().mockResolvedValueOnce(onlyReserved).mockResolvedValue(clean)
  await show()
  await click('校正账面')
  await click('确认校正')
  await settle()
  expect(write()).toHaveBeenCalledTimes(1)
  expect(getByRole(host, 'alert').textContent).toContain('对账差异已变更')
  expect(notice.error).not.toHaveBeenCalled()
  expect(notice.success).not.toHaveBeenCalled()
  expect(read()).toHaveBeenCalledTimes(2)
  expect(button('校正账面').disabled).toBe(true)
})

test('校正成功响应缺少预占明细不能报成功，自动重读仅一次', async () => {
  write().mockResolvedValueOnce({ ...receipt, reservedRows: [] })
  await show()
  await click('校正账面')
  await click('确认校正')
  await settle()
  expect(write()).toHaveBeenCalledTimes(1)
  expect(read()).toHaveBeenCalledTimes(2)
  expect(getByRole(host, 'alert').textContent).toContain('校正回执不完整')
  expect(notice.success).not.toHaveBeenCalled()
})

test('切换账号后旧校正结果不能出现在新账号，原请求也不能触发新账号重读', async () => {
  let release!: (data: typeof receipt) => void
  write().mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
  await show()
  await click('校正账面')
  await click('确认校正')
  expect(button('校正中…').disabled).toBe(true)
  await act(async () => login())
  await settle()
  await act(async () => release(receipt))
  await settle()
  expect(read()).toHaveBeenCalledTimes(2)
  expect(host.textContent).not.toContain('已校正')
  expect(notice.success).not.toHaveBeenCalled()
})

test('发送后隐藏再打开等原请求结束，确认结果回来仅再次读取一次', async () => {
  let release!: (data: typeof receipt) => void
  write().mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
  await show()
  await click('校正账面')
  await click('确认校正')
  await draw(false)
  await draw()
  await settle()
  expect(button('校正中…').disabled).toBe(true)
  read().mockResolvedValue(clean)
  await act(async () => release(receipt))
  await settle()
  expect(write()).toHaveBeenCalledTimes(1)
  expect(read()).toHaveBeenCalledTimes(3)
  expect(host.textContent).not.toContain('合成铰链')
  expect(button('校正账面').disabled).toBe(true)
})

test('已打开确认框时收到另一版对账，取消原确认且不能自动执行', async () => {
  await show()
  await click('校正账面')
  const stale = button('确认校正')
  read().mockResolvedValue({ ...onlyReserved, reviewVersion: 'c'.repeat(64) })
  await act(async () => { await client.invalidateQueries({ queryKey: ['avg-cost-reconciliation'] }) })
  await settle()
  expect(queryByRole(document.body, 'button', { name: '确认校正' })).toBeNull()
  await act(async () => { fireEvent.click(stale) })
  expect(write()).not.toHaveBeenCalled()
})

test('离线时不得排队校正，恢复网络也仅重新读取', async () => {
  await show()
  await click('校正账面')
  await act(async () => onlineManager.setOnline(false))
  await click('确认校正')
  await settle()
  expect(write()).not.toHaveBeenCalled()
  await act(async () => onlineManager.setOnline(true))
  await settle()
  expect(write()).not.toHaveBeenCalled()
  expect(read().mock.calls.length).toBeGreaterThanOrEqual(2)
})

test('挂起对账页会取消读取，重开后迟到的旧预占量不能覆盖新结果', async () => {
  let release!: (value: typeof onlyReserved) => void
  read().mockImplementationOnce(() => new Promise(resolve => { release = resolve })).mockResolvedValue(clean)
  await show()
  const signal = read().mock.calls[0][1]?.signal
  await draw(false)
  expect(signal?.aborted).toBe(true)
  await show()
  await act(async () => release(onlyReserved))
  await settle()
  expect(host.textContent).not.toContain('合成铰链')
  expect(host.textContent).toContain('库存与预占一致')
  expect(read()).toHaveBeenCalledTimes(2)
})

test('不完整的预占明细不能被当作无差异或授权校正', async () => {
  read().mockResolvedValue({ ...onlyReserved, reservedList: [], reservedDriftedCount: 1 })
  await show()
  expect(host.textContent).toContain('对账结果不完整')
  expect(host.textContent).not.toContain('库存与预占一致')
  expect(button('校正账面').disabled).toBe(true)
  expect(write()).not.toHaveBeenCalled()
})
