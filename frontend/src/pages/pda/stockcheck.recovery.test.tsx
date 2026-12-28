// @vitest-environment jsdom
import { webcrypto } from 'node:crypto'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { useAuthStore } from '@/store/authStore'
import { payloadClient } from '@/api/client'
import { clearDeviceBinding, clearDeviceSession, saveDeviceCredential, saveDeviceSession } from '@/lib/pdaDeviceBinding'
import { currentApiEndpoint } from '@/lib/apiEndpoint'
import { readOwnedCriticalPending, saveOwnedCriticalPending } from '@/lib/pendingRequestStorage'
import { bodyFingerprint, requestIdentity, useCriticalPdaAction } from '@/hooks/useCriticalPdaAction'
import type { PendingRequestRecord } from '@/hooks/usePendingRequests'
import type { User } from '@/types'
import PdaStockcheckPage from './stockcheck'
import PdaPendingRequestsPage from './pending-requests'

const api = vi.hoisted(() => ({
  ok: vi.fn(), warn: vi.fn(), error: vi.fn(), detail: vi.fn(), receipt: vi.fn(), item: vi.fn(), location: vi.fn(), approve: vi.fn(), submit: vi.fn(), surplus: vi.fn(),
  policies: vi.fn(), network: vi.fn(), refresh: vi.fn(), cancel: vi.fn(), confirm: vi.fn(), reject: vi.fn(), pending: vi.fn(),
  rescan: vi.fn(), lookupLocation: vi.fn(),
}))
vi.mock('@/api/stockcheck', () => ({
  getScanCheckItemsApi: api.detail, saveCheckItemScansApi: api.item, saveCheckLocationScansApi: api.location,
  approveCheckDiffApi: api.confirm, rejectCheckDiffApi: api.reject, cancelCheckApi: api.cancel, refreshCheckItemApi: api.refresh,
  getPendingScanChecksApi: api.pending, requestCheckApprovalApi: api.approve, submitCheckApi: api.submit, registerCheckSurplusApi: api.surplus,
  confirmCheckSurplusBarcodeApi: api.rescan,
}))
vi.mock('@/components/pda/PdaManualPrintButton', () => ({
  default: ({ jobIds, label }: { jobIds: number[]; label: string }) => <button data-print-ids={jobIds.join(',')}>{label}</button>,
}))
vi.mock('@/api/locations', () => ({ getLocationByCodeApi: api.lookupLocation }))
vi.mock('@/api/operation-requests', () => ({ getOperationRequestStatusApi: api.receipt }))
vi.mock('@/hooks/useNetworkStatus', () => ({ useNetworkStatus: api.network }))
vi.mock('@/api/products', () => ({ getProductQtyPoliciesApi: api.policies }))
vi.mock('@/hooks/usePdaFeedback', () => ({ usePdaFeedback: () => ({ flash: null, ok: api.ok, err: api.error, warn: api.warn }) }))

const detail = (status = 1) => ({
  id: 11, checkNo: 'PD011', warehouseId: 1, warehouseName: '主仓', status, reviewVersion: status === 4 ? 'review-v1' : undefined,
  supportsSurplusReceipts: true,
  scopeLocations: [{ id: 10, code: 'A01', formalVersion: 'location-v1', expectedContainers: [] }],
  items: [{
    id: 7, productId: 3, productCode: 'P003', productName: '测试商品', unit: '个',
    bookQty: 7, actualQty: 4, bookContainerCount: 1, scannedContainerCount: 1, formalVersion: 'item-v1',
    scans: [{ containerId: 12, barcode: 'I0012', countedQty: 4, containerBookQty: 7, scannedLocationId: 10, formalVersion: 'box-v1' }],
  }],
})
const locationSuccess = { locationId: 10, locationCode: 'A01', savedCount: 1, mismatchCount: 0 }
const approved = { status: 'success', resourceType: 'stockcheck', resourceId: 11, data: locationSuccess, message: '已核实' }
const saved = () => readOwnedCriticalPending(1) as PendingRequestRecord[]
const deviceSession = (warehouseId: number) =>
  saveDeviceSession({ token: crypto.randomUUID(), warehouseId, scopes: [], expiresAt: null }, true)

let root: Root
let host: HTMLDivElement
let client: QueryClient
const previousLocks = Object.getOwnPropertyDescriptor(navigator, 'locks')
beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('crypto', webcrypto)
  Object.defineProperty(navigator, 'locks', { configurable: true, value: {
    request: async (_name: string, options: unknown, fn?: (lock: object) => unknown) =>
      (typeof options === 'function' ? options : fn!)({}),
  } })
  localStorage.clear()
  useAuthStore.getState().login(crypto.randomUUID(), null, { id: 1, roleId: 1 } as User)
  await saveDeviceCredential('PDA-A', crypto.randomUUID())
  await deviceSession(1)
  api.ok.mockReset()
  api.warn.mockReset()
  api.error.mockReset()
  api.network.mockReset().mockReturnValue('online')
  api.detail.mockReset().mockResolvedValue(detail())
  api.receipt.mockReset().mockResolvedValue({ status: 'pending', message: '待核对' })
  api.item.mockReset()
  api.location.mockReset()
  api.approve.mockReset()
  api.submit.mockReset()
  for (const fn of [api.confirm, api.reject, api.cancel, api.refresh]) fn.mockReset().mockResolvedValue(null)
  api.pending.mockReset().mockResolvedValue([])
  api.surplus.mockReset()
  api.rescan.mockReset().mockResolvedValue({ confirmed: true })
  api.lookupLocation.mockReset()
  api.policies.mockReset().mockImplementation(async (ids: number[]) => ids.map(id => ({ id, allowDecimal: id === 4 })))
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => { root.unmount(); client.clear() })
  host.remove()
  await clearDeviceBinding()
  useAuthStore.getState().logout()
  localStorage.clear()
  if (previousLocks) Object.defineProperty(navigator, 'locks', previousLocks)
  else Reflect.deleteProperty(navigator, 'locks')
  vi.unstubAllGlobals()
})

async function mount(allowSwitch = false, path = '/pda/stockcheck/11') {
  await act(async () => { root.render(<QueryClientProvider client={client}>
    <MemoryRouter initialEntries={[path]}>
      {allowSwitch && <Link to="/pda/stockcheck/12">切换盘点单</Link>}
      <Routes><Route path="/pda/stockcheck" element={<PdaStockcheckPage />} /><Route path="/pda/stockcheck/:id" element={<PdaStockcheckPage />} /></Routes>
    </MemoryRouter>
  </QueryClientProvider>) })
}

async function until(check: () => void) {
  await vi.waitFor(async () => {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    check()
  }, { interval: 10 })
}

function button(label: string) {
  const result = [...host.querySelectorAll('button')].find(b => b.textContent?.includes(label))
  expect(result, label).toBeDefined()
  return result!
}
async function click(label: string) {
  await act(async () => { button(label).click() })
}

const surplusResult = { checkId: 11, itemId: 7, locationId: 10, locationCode: 'A01', qty: 1, surplusId: 1, containerId: 301, barcode: 'I0301', printJobId: 901, actualQty: 5 }

test.each([4, 5])('审批阶段 %s 的商品与库位只读，只有已批准时保留落账', async status => {
  api.detail.mockResolvedValue(detail(status))
  await mount()
  await until(() => expect(host.textContent).toContain('测试商品'))
  expect(host.textContent).not.toMatch(/等待 ERP|重扫|提交审批/)
  for (const mode of ['商品', '库位']) {
    if (mode === '库位') await click('按库位')
    expect(host.textContent?.includes('可点下方商品查看盘点记录')).toBe(mode === '商品')
    await click(mode === '商品' ? '测试商品' : 'A01')
    expect(host.textContent).toContain('只读')
    expect(host.textContent).not.toMatch(/手动输入|登记盘盈建标|提交库位|提交本商品|核对零实盘/)
    expect(host.querySelector('[aria-label="移除 I0012"]')).toBeNull()
    const field = host.querySelector<HTMLInputElement>('[aria-label$="实盘数量"]')!
    expect(field.value).toBe('4')
    expect(field.disabled).toBe(true)
    await click(mode + '列表')
    expect(document.body.textContent).not.toContain('放弃并返回')
  }
  if (status === 5) {
    expect(button('执行盘点落账').disabled).toBe(false)
  } else {
    expect(host.textContent).not.toContain('执行盘点落账')
  }
  expect(api.location).not.toHaveBeenCalled()
  expect(api.item).not.toHaveBeenCalled()
})

test('审批阶段没有落账权时，即使有盘点录入权也只能查看', async () => {
  useAuthStore.getState().updateUser({ roleId: 4, permissions: ['stockcheck.view', 'stockcheck.update', 'pda.warehouse.execute'] })
  api.detail.mockResolvedValue(detail(5))
  await mount()
  await until(() => expect(host.textContent).toContain('测试商品'))
  expect(host.textContent).not.toMatch(/执行盘点落账|重扫|提交审批/)
  await click('测试商品')
  expect(host.textContent).toContain('只读')
})

test.each(['商品', '库位'])('异机送审后停止%s盘零，重新查看仅显示正式记录，驳回后从最新实盘继续', async mode => {
  const empty = detail()
  api.detail.mockResolvedValue({
    ...empty, items: [{ ...empty.items[0], scans: [], actualQty: null, scannedContainerCount: 0 }],
    scopeLocations: [{ ...empty.scopeLocations[0], expectedContainers: [{
      containerId: 12, barcode: 'I0012', productName: '测试商品', remainingQty: 7, unit: '个',
    }] }],
  })
  await mount()
  await until(() => expect(host.textContent).toContain('测试商品'))
  const open = async () => {
    if (mode === '库位') await click('按库位')
    await click(mode === '商品' ? '测试商品' : 'A01')
  }
  await open()
  await click(mode === '商品' ? '核对零实盘' : '提交库位')
  expect(document.body.textContent).toMatch(/确认按 0 实盘提交|确认空位提交/)
  const remote = detail(4)
  remote.items[0].actualQty = remote.items[0].scans[0].countedQty = 7
  api.detail.mockResolvedValue(remote)
  await act(async () => { await client.invalidateQueries() })
  await until(() => expect(document.body.textContent).not.toMatch(/手动输入|确认按 0 实盘提交|确认空位提交|提交库位/))
  await open()
  const field = () => host.querySelector<HTMLInputElement>('[aria-label$="实盘数量"]')!
  expect(field().disabled).toBe(true)
  expect(field().value).toBe('7')
  api.detail.mockResolvedValue({ ...remote, status: 1 })
  await act(async () => { await client.invalidateQueries() })
  await until(() => expect(host.textContent).toContain('提交审批'))
  await open()
  expect(field().disabled).toBe(false)
  expect(field().value).toBe('7')
  expect(api.item).not.toHaveBeenCalled()
  expect(api.location).not.toHaveBeenCalled()
})

test('异机送审时关闭未提交的盘盈表单', async () => {
  await mount()
  await until(() => expect(host.textContent).toContain('测试商品'))
  await click('测试商品')
  const confirm = await enterSurplus()
  expect(confirm.disabled).toBe(false)
  api.detail.mockResolvedValue(detail(4))
  await act(async () => { await client.invalidateQueries() })
  await until(() => expect(confirm.isConnected).toBe(false))
  expect(api.surplus).not.toHaveBeenCalled()
})

async function submitCurrent(mode: '商品' | '库位' | '盘盈', allowSwitch = false) {
  await mount(allowSwitch)
  await until(() => expect(host.textContent).toContain('测试商品'))
  if (mode === '库位') await click('按库位')
  await click(mode === '库位' ? 'A01' : '测试商品')
  if (mode === '盘盈') {
    const confirm = await enterSurplus()
    await act(async () => { confirm.click() })
  } else {
    await click(mode === '商品' ? '提交本商品' : '提交库位')
  }
}

for (const mode of ['商品', '库位', '盘盈'] as const) {
  test.each([400, 503])(mode + '首发响应 %i 晚于异机送审与批准，只有明确拒绝才解除落账阻断', async status => {
    let rejectPost!: (error: unknown) => void
    const post = mode === '商品' ? api.item : mode === '库位' ? api.location : api.surplus
    post.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectPost = reject }))
    api.receipt.mockResolvedValue({ status: 'not_found', data: null })
    await submitCurrent(mode)
    await until(() => expect(post).toHaveBeenCalledOnce())
    const [record] = saved()
    expect(record.requestKey).toBeTruthy()
    api.detail.mockResolvedValue(detail(4))
    await act(async () => { await client.invalidateQueries() })
    await until(() => {
      expect(host.textContent).toContain('可点下方商品查看盘点记录')
      expect(document.body.textContent).not.toMatch(/确认建标|手动输入|按原内容重试|执行盘点落账/)
    })
    api.detail.mockResolvedValue(detail(5))
    await act(async () => { await client.invalidateQueries() })
    await until(() => expect(button('执行盘点落账').disabled).toBe(true))
    expect(saved()).toEqual([record])
    await act(async () => rejectPost(Object.assign(Error('提交未完成'), { status })))
    if (status === 400) {
      await until(() => expect(button('执行盘点落账').disabled).toBe(false))
      expect(saved()).toHaveLength(0)
      expect(host.textContent).toContain('本次提交失败')
      expect(host.textContent).toContain('提交未完成')
      expect(host.textContent).not.toMatch(/是否重试|可重新提交/)
      await click('我已知晓')
      expect(host.textContent).not.toContain('本次提交失败')
    } else {
      await until(() => expect(button('确认上次结果').disabled).toBe(false))
      await click('确认上次结果')
      await until(() => expect(api.receipt).toHaveBeenCalledWith(record.requestKey, record.requestAction, expect.anything()))
      expect(button('执行盘点落账').disabled).toBe(true)
      expect(saved()).toEqual([record])
    }
    expect(host.textContent).not.toMatch(/按原内容重试|可重新提交/)
    expect(post).toHaveBeenCalledOnce()
    expect(api.submit).not.toHaveBeenCalled()
  })

  test.each(['异机送审', '仅撤录入权'])(mode + '首发仍在等本机锁时%s，不再发送也不留下未决记录', async change => {
    const retained = ['stockcheck.view', 'stockcheck.submit', 'pda.warehouse.execute']
    useAuthStore.getState().updateUser({ roleId: 4, permissions: [...retained, 'stockcheck.update'] })
    const request = navigator.locks.request
    let release!: () => void
    const paused = new Promise<void>(resolve => { release = resolve })
    let waiting = false, settled = false
    Object.defineProperty(navigator, 'locks', { configurable: true, value: {
      request: async (name: string, ...args: unknown[]) => {
        if (!name.startsWith('flowcube-pda:')) return Reflect.apply(request, navigator.locks, [name, ...args])
        waiting = true
        await paused
        try { return await Reflect.apply(request, navigator.locks, [name, ...args]) }
        finally { settled = true }
      },
    } })
    try {
      await submitCurrent(mode)
      await until(() => expect(waiting).toBe(true))
      if (change === '仅撤录入权') {
        await act(async () => useAuthStore.getState().updateUser({ permissions: retained }))
        await until(() => expect(host.textContent).toContain('可点下方商品查看盘点记录'))
      } else {
        api.detail.mockResolvedValue(detail(5))
        await act(async () => { await client.invalidateQueries() })
        await until(() => expect(button('执行盘点落账')).toBeDefined())
      }
    } finally {
      await act(async () => { release() })
    }
    await until(() => expect(settled).toBe(true))
    expect(api.item).not.toHaveBeenCalled()
    expect(api.location).not.toHaveBeenCalled()
    expect(api.surplus).not.toHaveBeenCalled()
    expect(saved()).toHaveLength(0)
    if (change === '异机送审') expect(button('执行盘点落账').disabled).toBe(false)
    else expect(host.textContent).not.toMatch(/提交审批|手动输入|重新提交/)
  })

  test(mode + '重试查回执期间异机送审，查无结果仍保留原键且不重发', async () => {
    const post = mode === '商品' ? api.item : mode === '库位' ? api.location : api.surplus
    post.mockRejectedValueOnce(Object.assign(Error('中断'), { status: 503 }))
    const missing = { status: 'not_found', data: null }
    api.receipt.mockResolvedValue(missing)
    await submitCurrent(mode)
    await until(() => expect(button('按原内容重试').disabled).toBe(false))
    const [record] = saved()
    let finish!: () => void
    api.receipt.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(missing) }))
    await click('按原内容重试')
    await until(() => expect(finish).toBeDefined())
    api.detail.mockResolvedValue(detail(5))
    await act(async () => { await client.invalidateQueries() })
    await until(() => expect(button('执行盘点落账').disabled).toBe(true))
    await act(async () => { finish() })
    await until(() => expect(button('确认上次结果').disabled).toBe(false))
    expect(post).toHaveBeenCalledOnce()
    expect(button('执行盘点落账').disabled).toBe(true)
    expect(saved()).toEqual([record])
  })
}

test('进行中盘点的明确拒绝仍提示可核对后重新提交', async () => {
  api.item.mockRejectedValueOnce(Object.assign(Error('提交未完成'), { status: 400 }))
  await submitCurrent('商品')
  await until(() => expect(host.textContent).toContain('本次提交失败'))
  expect(host.textContent).toContain('再决定是否重试')
  await click('我已知晓，可重新提交')
  expect(button('提交本商品').disabled).toBe(false)
})

test.each([1, 4, 5])('状态 %i 断网时保留阻断原因，仅进行中提示联网后重新提交', async status => {
  api.network.mockReturnValue('offline')
  api.detail.mockResolvedValue(detail(status))
  await mount()
  await until(() => expect(host.textContent).toContain('测试商品'))
  expect(host.textContent).toContain('网络已断开')
  if (status === 1) {
    expect(host.textContent).toContain('请恢复网络后再提交')
    expect(host.textContent).toContain('恢复网络后需重新提交')
  } else expect(host.textContent).not.toMatch(/再提交|重新提交/)
  if (status === 5) expect(button('执行盘点落账').disabled).toBe(true)
})

test.each([4, 5])('状态 %i 断网时显示待确认记录，联网后只核对原键', async status => {
  api.network.mockReturnValue('offline')
  api.detail.mockResolvedValue(detail(status))
  api.receipt.mockResolvedValue({ status: 'not_found', data: null })
  const record = await savePending('商品')
  await mount()
  await until(() => expect(host.textContent).toContain('测试商品'))
  expect(host.textContent).toContain('网络已断开')
  expect(host.textContent).toContain('结果待确认')
  expect(host.textContent).toContain('确认上次结果')
  expect(host.textContent).not.toMatch(/再提交|重新提交|按原内容重试/)
  expect(api.receipt).not.toHaveBeenCalled()
  api.network.mockReturnValue('online')
  await act(async () => { await client.invalidateQueries() })
  await until(() => expect(api.receipt).toHaveBeenCalledWith(record.requestKey, record.requestAction, expect.anything()))
  expect(saved()).toEqual([record])
  expect(api.item).not.toHaveBeenCalled()
  if (status === 5) expect(button('执行盘点落账').disabled).toBe(true)
})

test.each([
  ['商品', '', '未执行'],
  ['商品', '已确认原操作未执行，可核对原输入后重新提交。', '已确认原操作未执行'],
  ['商品', '同事刚刚更新了本商品的正式盘点结果，请先刷新核对后再提交', '同事刚刚更新了本商品的正式盘点结果，请先刷新核对'],
  ['库位', '同事刚刚更新了本库位的正式盘点结果，请先刷新核对后再提交', '同事刚刚更新了本库位的正式盘点结果，请先刷新核对'],
  ['库位', '缺少盘点记录版本，请更新 PDA 并重新打开盘点单', '缺少盘点记录版本，请更新 PDA 并重新打开盘点单'],
] as const)('只读盘点查明%s失败保留结果，不建议重新提交 %s', async (mode, message, expected) => {
  api.detail.mockResolvedValue(detail(5))
  api.receipt.mockResolvedValue({ status: 'failed', data: null, message })
  await savePending(mode)
  await mount()
  await until(() => expect(host.textContent).toContain(expected))
  expect(host.textContent).not.toMatch(/重试|再提交|重新提交/)
  expect(button('执行盘点落账').disabled).toBe(false)
  expect(saved()).toHaveLength(0)
})

test.each(['换单', '换人', '换仓', '撤回录入权限', '撤回查看权限'])('%s后才返回的拒绝不能替原作业清除记录或更改新页面', async change => {
  let rejectPost!: (error: unknown) => void
  api.item.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectPost = reject }))
  api.receipt.mockResolvedValue({ status: 'not_found', data: null })
  await submitCurrent('商品', change === '换单')
  await until(() => expect(api.item).toHaveBeenCalledOnce())
  const [record] = saved()
  const denied = change === '撤回查看权限'
  if (denied) api.detail.mockRejectedValueOnce(Object.assign(Error('不可查看'), { status: 403 }))
  else api.detail.mockResolvedValue({
    ...detail(5), id: change === '换单' ? 12 : 11, warehouseId: change === '换仓' ? 2 : 1, checkNo: '刷新后单据',
  })
  await act(async () => {
    if (change === '换单') host.querySelector('a')!.click()
    if (change === '换人') useAuthStore.getState().login(crypto.randomUUID(), null, { id: 2, roleId: 1 } as User)
    if (change === '换仓') await deviceSession(2)
    if (change === '撤回录入权限') useAuthStore.getState().updateUser({ roleId: 4, permissions: ['stockcheck.view', 'pda.warehouse.execute'] })
    if (denied) await client.invalidateQueries()
  })
  await until(() => expect(host.textContent).toContain(denied ? '加载失败' : '刷新后单据'))
  await act(async () => rejectPost(Object.assign(Error('上一笔拒绝'), { status: 400 })))
  expect(saved()).toEqual([record])
  expect(host.textContent).not.toMatch(/上一笔拒绝|按原内容重试|手动输入/)
  expect(api.item).toHaveBeenCalledOnce()
})

test('异机送审后仍按原键查询库位回执，不能重试，查明结果后才可落账', async () => {
  api.location.mockRejectedValueOnce(Object.assign(Error('响应中断'), { status: 503 }))
  api.receipt.mockResolvedValue({ status: 'not_found', data: null })
  await mount()
  await until(() => expect(host.textContent).toContain('测试商品'))
  await click('按库位')
  await click('A01')
  await click('提交库位')
  await until(() => expect(button('按原内容重试').disabled).toBe(false))
  const [record] = saved()
  api.detail.mockResolvedValue(detail(5))
  await act(async () => { await client.invalidateQueries() })
  await until(() => expect(button('执行盘点落账').disabled).toBe(true))
  expect(host.textContent).not.toContain('按原内容重试')
  expect(saved()).toEqual([record])
  await until(() => expect(button('确认上次结果').disabled).toBe(false))
  api.receipt.mockResolvedValue(approved)
  await click('确认上次结果')
  await until(() => expect(button('执行盘点落账').disabled).toBe(false))
  expect(api.receipt).toHaveBeenCalledWith(record.requestKey, record.requestAction, expect.anything())
  expect(saved()).toHaveLength(0)
  expect(api.location).toHaveBeenCalledOnce()
})

test('异机已送审时盘盈原样重试的明细复查不再发出写请求', async () => {
  api.surplus.mockRejectedValueOnce(Object.assign(Error('响应中断'), { status: 503 })).mockResolvedValue(surplusResult)
  api.receipt.mockResolvedValue({ status: 'not_found', data: null })
  await mount()
  await until(() => expect(host.textContent).toContain('测试商品'))
  await click('测试商品')
  const confirm = await enterSurplus()
  await act(async () => { confirm.click() })
  await until(() => expect(button('按原内容重试').disabled).toBe(false))
  const [record] = saved()
  api.detail.mockResolvedValue(detail(4))
  await click('按原内容重试')
  await until(() => expect(api.detail.mock.calls.length).toBeGreaterThan(1))
  expect(api.surplus).toHaveBeenCalledOnce()
  expect(saved()).toEqual([record])
})

test('盘盈 API 发送 PDA 标记和原键，保留会话绑定和禁用自动重发的设置', async () => {
  const { registerCheckSurplusApi } = await vi.importActual<typeof import('@/api/stockcheck')>('@/api/stockcheck')
  const post = vi.spyOn(payloadClient, 'post').mockResolvedValue(surplusResult)
  try {
    const body = { locationId: 10, qty: 1.5 }
    const config = { automaticReplay: false as const, _pdaBindingGeneration: 4 }
    await registerCheckSurplusApi(11, 7, body, 'surplus-test', config)
    expect(post).toHaveBeenCalledWith('/stockcheck/11/items/7/surplus', { surplusRequestVersion: 1, payload: body }, expect.objectContaining({
      ...config, headers: { 'X-Client': 'pda', 'X-Request-Key': 'surplus-test' },
    }))
  } finally {
    post.mockRestore()
  }
})

async function fillSurplusField(name: 'loc' | 'qty' | 'remark', value: string) {
  const field = document.querySelector<HTMLInputElement>('#pda-surplus-' + name)!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

async function enterSurplus(qty = '1', remark = ' 散件 ') {
  await click('登记盘盈建标')
  await fillSurplusField('qty', qty)
  await fillSurplusField('remark', remark)
  return [...document.querySelectorAll('button')].find(btn => btn.textContent === '确认建标')!
}

const registeredSurplus = {
  id: 1, barcode: 'I0301', locationId: 10, locationCode: 'A01', qty: 1, printJobId: 901, labelConfirmedAt: null,
}

test.each(['商品', '库位'])('盘盈按%s只显示允许放行打印任务的入口，录入权限不等于打印权限', async mode => {
  const base = detail()
  api.detail.mockResolvedValue({ ...base, items: [{ ...base.items[0], surplusEntries: [registeredSurplus] }] })
  const permissions = ['stockcheck.view', 'stockcheck.update', 'pda.warehouse.execute']
  useAuthStore.getState().updateUser({ roleId: 4, permissions })
  await mount()
  await until(() => expect(host.textContent).toContain('测试商品'))
  if (mode === '库位') await click('按库位')
  await click(mode === '商品' ? '测试商品' : 'A01')
  expect(host.textContent).toContain('I0301')
  expect(button('登记盘盈建标').disabled).toBe(false)
  expect(host.querySelector('[data-print-ids]')).toBeNull()
  await act(async () => { useAuthStore.getState().updateUser({ permissions: [...permissions, 'print.job.reprint'] }) })
  expect(host.querySelector<HTMLElement>('[data-print-ids]')?.dataset.printIds).toBe('901')
})

test.each([1, 4, 5])('盘盈只读商品在状态 %i 展示正式记录，打印权限独立判断', async status => {
  const base = detail(status)
  api.detail.mockResolvedValue({ ...base, items: [{ ...base.items[0], surplusEntries: [registeredSurplus] }] })
  const permissions = ['stockcheck.view', 'pda.warehouse.execute']
  useAuthStore.getState().updateUser({ roleId: 4, permissions })
  await mount()
  await until(() => expect(host.textContent).toContain('测试商品'))
  await click('测试商品')
  expect(host.textContent).toContain('I0301')
  expect([...host.querySelectorAll('button')].some(b => /登记盘盈建标|手动输入/.test(b.textContent ?? ''))).toBe(false)
  expect(host.querySelector('[data-print-ids]')).toBeNull()
  await act(async () => { useAuthStore.getState().updateUser({ permissions: [...permissions, 'print.job.create'] }) })
  expect(button('打印盘盈新条码标签').dataset.printIds).toBe('901')
  expect([...host.querySelectorAll('button')].some(b => /登记盘盈建标|手动输入/.test(b.textContent ?? ''))).toBe(false)
})

test.each([1, 4, 5])('盘盈只读库位在状态 %i 仅允许放行本位已有任务，撤权后隐藏', async status => {
  const base = detail(status)
  const here = { ...registeredSurplus, labelConfirmedAt: status === 1 ? null : '2026-12-13' }
  const elsewhere = { ...here, id: 2, barcode: 'I0302', locationId: 11, locationCode: 'B02', printJobId: 902 }
  api.detail.mockResolvedValue({
    ...base, supportsSurplusReceipts: false,
    items: [{ ...base.items[0], surplusEntries: [here, elsewhere] }],
  })
  const permissions = ['stockcheck.view', 'pda.warehouse.execute']
  useAuthStore.getState().updateUser({ roleId: 4, permissions: [...permissions, 'print.job.reprint'] })
  await mount()
  await until(() => expect(host.textContent).toContain('测试商品'))
  await click('按库位')
  await click('A01')
  expect(button('打印本库位盘盈条码标签').dataset.printIds).toBe('901')
  expect(host.textContent).toContain('I0301')
  expect(host.textContent).not.toMatch(/I0302|登记盘盈建标|请先升级系统|若本库位发现|手动输入|提交库位/)
  await act(async () => { useAuthStore.getState().updateUser({ permissions }) })
  expect(host.querySelector('[data-print-ids]')).toBeNull()
  expect(api.surplus).not.toHaveBeenCalled()
})

test('盘盈只读库位没有有效任务号时，不显示其他库位标签或登记引导', async () => {
  const base = detail()
  const invalid = [null, 0, -1, 2.5].map((printJobId, index) => ({ ...registeredSurplus, id: index + 2, printJobId }))
  const elsewhere = { ...registeredSurplus, locationId: 11, locationCode: 'B02' }
  api.detail.mockResolvedValue({ ...base, items: [{ ...base.items[0], surplusEntries: [elsewhere, ...invalid] }] })
  useAuthStore.getState().updateUser({ roleId: 4, permissions: ['stockcheck.view', 'pda.warehouse.execute', 'print.job.create'] })
  await mount()
  await until(() => expect(host.textContent).toContain('测试商品'))
  await click('按库位')
  await click('A01')
  expect(host.querySelector('[data-print-ids]')).toBeNull()
  expect(host.textContent).not.toMatch(/本库位盘盈建标|登记盘盈建标|若本库位发现/)
})

test.each([0, 2, 3])('盘盈状态 %i 在商品与库位均禁止放行历史任务', async status => {
  const base = detail(status)
  api.detail.mockResolvedValue({ ...base, items: [{ ...base.items[0], surplusEntries: [registeredSurplus] }] })
  await mount()
  await until(() => expect(host.textContent).toContain('测试商品'))
  await click('测试商品')
  expect(host.textContent).toContain('I0301')
  expect(host.querySelector('[data-print-ids]')).toBeNull()
  await click('商品列表')
  await click('按库位')
  await click('A01')
  expect(host.querySelector('[data-print-ids]')).toBeNull()
  expect(host.textContent).not.toMatch(/登记盘盈建标|提交库位|手动输入/)
})

test.each(['商品', '库位'])('首笔盘盈按%s登记，尚无扫码且明细晚到时不提交零实盘，新条码能先复扫', async mode => {
  const base = detail()
  const emptyItem = { ...base.items[0], actualQty: null, scans: [], scannedContainerCount: 0 }
  api.detail.mockResolvedValue({ ...base, items: [emptyItem] })
  api.surplus.mockResolvedValueOnce({ ...surplusResult, actualQty: null })
  await mount()
  await until(() => expect(host.textContent).toContain('测试商品'))
  if (mode === '库位') await click('按库位')
  await click(mode === '商品' ? '测试商品' : 'A01')
  if (mode === '商品') expect(host.textContent).toContain('核对零实盘')
  const confirm = await enterSurplus()
  await act(async () => { confirm.click() })
  await until(() => expect(confirm.isConnected).toBe(false))
  expect(api.surplus).toHaveBeenCalledOnce()
  expect(host.textContent).not.toMatch(/核对零实盘|按 0 提交|实盘 \(个\)0|提交库位 A01/)
  expect(host.querySelector<HTMLElement>('[data-print-ids]')?.dataset.printIds).toBe('901')
  expect(host.textContent).toContain('刷新盘盈明细')
  await act(async () => {
    for (const key of [...registeredSurplus.barcode, 'Enter']) {
      document.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
    }
  })
  await until(() => expect(api.rescan).toHaveBeenCalledWith(11, 1, 'I0301'))
  expect(api.rescan).toHaveBeenCalledOnce()
  expect(api.item).not.toHaveBeenCalled()
  expect(api.location).not.toHaveBeenCalled()

  api.detail.mockResolvedValue({ ...base, items: [{ ...emptyItem, surplusEntries: [
    { ...registeredSurplus, labelConfirmedAt: '2026-12-13 07:00:00' },
  ] }] })
  await click('刷新盘盈明细')
  await until(() => expect(host.textContent).toContain('已复扫'))
  expect(host.textContent).not.toContain('刷新盘盈明细')
  expect(host.querySelector<HTMLElement>('[data-print-ids]')?.dataset.printIds).toBe('901')
  if (mode === '商品') expect(host.textContent).toContain('提交本商品（0 个条码 / 实盘 1）')
  else expect(host.textContent).toContain('提交库位 A01')
})

test('盘盈首笔回执核实后，商品明细未更新也可打印，刷新后同号只出现一次', async () => {
  api.surplus.mockRejectedValueOnce(Error('响应中断'))
  api.receipt.mockResolvedValue({ ...approved, data: { ...surplusResult, itemId: 9 } })
  await submitCurrent('盘盈')
  await until(() => expect(host.textContent).toContain('不一致'))
  expect(host.querySelector('[data-print-ids]')).toBeNull()
  api.receipt.mockResolvedValue({ ...approved, data: surplusResult })
  await click('确认上次结果')
  await until(() => expect(api.detail).toHaveBeenCalledTimes(2))
  expect(saved()).toHaveLength(0)
  expect(api.surplus).toHaveBeenCalledOnce()
  expect(button('打印盘盈新条码标签').dataset.printIds).toBe('901')
  expect(host.textContent).not.toContain('已登记盘盈建标（0）')
  expect(host.textContent).toContain('刷新盘盈明细')
  expect(host.textContent).not.toContain('提交本商品（1 个条码 / 实盘 4）')
  const base = detail()
  api.detail.mockResolvedValue({ ...base, items: [{ ...base.items[0], surplusEntries: [registeredSurplus] }] })
  await act(async () => { await client.invalidateQueries() })
  await until(() => expect(host.textContent).toContain('I0301'))
  expect(host.querySelectorAll('[data-print-ids]')).toHaveLength(1)
  expect(button('打印盘盈新条码标签').dataset.printIds).toBe('901')
})

test.each([
  { canPrint: true, printJobId: 901, expectedJob: '901' },
  { canPrint: false, printJobId: 901, expectedJob: undefined },
  { canPrint: true, printJobId: null, expectedJob: undefined },
  { canPrint: true, printJobId: 2.5, expectedJob: undefined },
])('盘盈库位首笔回执已核实，明细刷新前不显示空记录或推测数量，打印权 $canPrint、任务 $printJobId', async ({ canPrint, printJobId, expectedJob }) => {
  if (!canPrint) useAuthStore.getState().updateUser({ roleId: 4, permissions: ['stockcheck.view', 'stockcheck.update', 'pda.warehouse.execute'] })
  api.surplus.mockResolvedValueOnce({ ...surplusResult, printJobId })
  await mount()
  await until(() => expect(host.textContent).toContain('测试商品'))
  await click('按库位')
  await click('A01')
  expect(host.textContent).toContain('本库位盘盈建标（0）')
  expect(host.textContent).toContain('若本库位发现')
  const confirm = await enterSurplus()
  await act(async () => { confirm.click() })
  await until(() => expect(confirm.isConnected).toBe(false))
  expect(host.querySelector<HTMLElement>('[data-print-ids]')?.dataset.printIds).toBe(expectedJob)
  expect(button('登记盘盈建标').disabled).toBe(false)
  expect(host.textContent).not.toMatch(/本库位盘盈建标（|若本库位发现/)
  if (printJobId === 901) {
    expect(api.ok).toHaveBeenCalledWith(expect.stringContaining('复扫确认'))
  } else {
    expect(api.ok).toHaveBeenCalledWith(expect.stringMatching(/已登记盘盈新条码 I0301.*未返回有效打印任务号/))
    expect(api.ok).not.toHaveBeenCalledWith(expect.stringContaining('请打印'))
  }
  const base = detail()
  api.detail.mockResolvedValue({ ...base, items: [{ ...base.items[0], surplusEntries: [{ ...registeredSurplus, printJobId }] }] })
  await act(async () => { await client.invalidateQueries() })
  await until(() => expect(host.textContent).toContain('本库位盘盈建标（1）'))
  expect(host.querySelector<HTMLElement>('[data-print-ids]')?.dataset.printIds).toBe(expectedJob)
  expect(api.surplus).toHaveBeenCalledOnce()
})

test('盘盈库位无打印号的回执恢复后只影响原库位，换单清除且不重复登记', async () => {
  const base = detail()
  api.detail.mockResolvedValue({
    ...base, scopeLocations: [...base.scopeLocations, { ...base.scopeLocations[0], id: 11, code: 'B02' }],
    items: [{ ...base.items[0], scans: [], scannedContainerCount: 0, actualQty: null }],
  })
  api.surplus.mockRejectedValueOnce(Error('响应中断'))
  await mount(true)
  await until(() => expect(host.textContent).toContain('测试商品'))
  await click('按库位')
  await click('A01')
  const confirm = await enterSurplus()
  await act(async () => { confirm.click() })
  await until(() => expect(button('确认上次结果').disabled).toBe(false))
  api.receipt.mockResolvedValue({ ...approved, data: { ...surplusResult, printJobId: null } })
  await click('确认上次结果')
  await until(() => expect(saved()).toHaveLength(0))
  expect(host.textContent).not.toMatch(/本库位盘盈建标（|若本库位发现/)
  expect(host.querySelector('[data-print-ids]')).toBeNull()
  await click('库位列表')
  await click('B02')
  expect(host.textContent).toContain('若本库位发现')
  await click('库位列表')
  await click('按商品')
  await click('测试商品')
  expect(host.querySelector('[data-print-ids]')).toBeNull()
  api.detail.mockResolvedValue({ ...detail(), id: 12, checkNo: 'PD012' })
  await act(async () => { host.querySelector('a')!.click() })
  await until(() => expect(host.textContent).toContain('PD012'))
  await click('按库位')
  await click('A01')
  expect(host.textContent).toContain('本库位盘盈建标（0）')
  expect(host.textContent).toContain('若本库位发现')
  expect(api.surplus).toHaveBeenCalledOnce()
})

test.each(['商品', '库位'])('盘盈按%s登记时暂停复扫，返回关闭弹窗后一次扫码只确认一次', async mode => {
  const base = detail()
  api.detail.mockResolvedValue({ ...base, items: [{ ...base.items[0], surplusEntries: [registeredSurplus] }] })
  await mount()
  await until(() => expect(host.textContent).toContain('测试商品'))
  expect(button('未复扫确认').disabled).toBe(true)
  if (mode === '库位') await click('按库位')
  await click(mode === '商品' ? '测试商品' : 'A01')
  const confirm = await enterSurplus()
  const location = document.querySelector<HTMLInputElement>('#pda-surplus-loc')!
  expect(location.value).toBe('A01')
  expect(location.disabled).toBe(mode === '库位')
  const scan = () => act(async () => {
    for (const key of [...registeredSurplus.barcode, 'Enter']) {
      document.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
    }
  })
  await scan()
  expect(api.rescan).not.toHaveBeenCalled()
  await act(async () => { window.dispatchEvent(new Event('pda:hardware-back', { cancelable: true })) })
  expect(confirm.isConnected).toBe(false)
  expect(host.querySelectorAll('button[aria-label="移除 I0012"]')).toHaveLength(1)
  await scan()
  expect(api.rescan).toHaveBeenCalledOnce()
  expect(api.rescan).toHaveBeenCalledWith(11, registeredSurplus.id, registeredSurplus.barcode)
  expect(api.surplus).not.toHaveBeenCalled()
})

test('盘盈输入在同仓换票和临时读取失败后恢复，换单清空且不自动提交', async () => {
  await mount(true)
  await until(() => expect(host.textContent).toContain('测试商品'))
  await click('测试商品')
  await enterSurplus('3', '货架底层')
  const value = (field: string) => document.querySelector<HTMLInputElement>('#pda-surplus-' + field)?.value
  expect(value('loc')).toBe('A01')
  await act(async () => { await saveDeviceSession({ token: crypto.randomUUID(), warehouseId: 1, scopes: [], expiresAt: null }) })
  expect(value('qty')).toBe('3')
  api.detail.mockRejectedValueOnce(Object.assign(Error('读取中断'), { status: 503 }))
  await act(async () => { await client.invalidateQueries({ queryKey: ['pda-stockcheck'] }) })
  await until(() => expect(host.textContent).toContain('加载失败'))
  expect(value('qty')).toBeUndefined()
  const back = new CustomEvent('pda:hardware-back', { cancelable: true })
  await act(async () => { window.dispatchEvent(back) })
  expect(back.defaultPrevented).toBe(true)
  expect(host.textContent).toContain('加载失败')
  await click('重试')
  await until(() => expect(host.textContent).toContain('提交本商品'))
  expect(value('qty')).toBe('3')
  expect(value('remark')).toBe('货架底层')
  api.detail.mockResolvedValue({ ...detail(), id: 12, checkNo: 'PD012' })
  await act(async () => { host.querySelector('a')!.click() })
  await until(() => expect(host.textContent).toContain('PD012'))
  expect(value('qty')).toBeUndefined()
  await click('测试商品')
  await click('登记盘盈建标')
  expect(value('qty')).toBe('')
  expect(value('remark')).toBe('')
  expect(api.surplus).not.toHaveBeenCalled()
  expect(saved()).toHaveLength(0)
})

test.each(['切仓', '撤权', '顶栏返回'])('盘盈输入在读取错误页遇到%s，不得显示旧输入或自动提交', async change => {
  await mount()
  await until(() => expect(host.textContent).toContain('测试商品'))
  await click('按库位')
  await click('A01')
  await enterSurplus('3', '货架底层')
  api.detail.mockRejectedValueOnce(Object.assign(Error('读取中断'), { status: 503 }))
  await act(async () => { await client.invalidateQueries({ queryKey: ['pda-stockcheck'] }) })
  await until(() => expect(host.textContent).toContain('加载失败'))
  expect(button('返回').disabled).toBe(false)
  if (change === '顶栏返回') {
    await click('返回')
    await until(() => expect(host.textContent).toContain('暂无进行中的盘点单'))
    expect(document.querySelector('#pda-surplus-qty')).toBeNull()
    expect(api.surplus).not.toHaveBeenCalled()
    return
  }
  if (change === '切仓') {
    await act(async () => { await deviceSession(2) })
  } else {
    api.detail.mockRejectedValueOnce(Object.assign(Error('权限已撤回'), { status: 403 }))
    await click('重试')
  }
  await until(() => {
    expect(api.detail).toHaveBeenCalledTimes(3)
    expect(host.textContent).toContain('加载失败')
  })
  expect(document.body.textContent).not.toMatch(/测试商品|PD011|I0012|货架底层|确认建标/)
  expect(document.querySelector('#pda-surplus-qty')).toBeNull()
  if (change === '切仓') await act(async () => { await deviceSession(1) })
  else await click('重试')
  await until(() => expect(host.textContent).toContain('测试商品'))
  expect(document.querySelector('#pda-surplus-qty')).toBeNull()
  await click('测试商品')
  await click('登记盘盈建标')
  expect(document.querySelector<HTMLInputElement>('#pda-surplus-qty')?.value).toBe('')
  expect(document.querySelector<HTMLInputElement>('#pda-surplus-remark')?.value).toBe('')
  expect(api.surplus).not.toHaveBeenCalled()
})

test('盘盈修改预填库位后重新核对仓库，错误保留原稿，更正后只提交新库位', async () => {
  api.lookupLocation.mockResolvedValueOnce({ id: 20, code: 'X01', warehouseId: 2 })
    .mockResolvedValueOnce({ id: 11, code: 'B02', warehouseId: 1 })
  api.surplus.mockResolvedValueOnce({ ...surplusResult, locationId: 11, locationCode: 'B02' })
  await mount()
  await until(() => expect(host.textContent).toContain('测试商品'))
  await click('测试商品')
  const confirm = await enterSurplus()
  expect(document.querySelector<HTMLInputElement>('#pda-surplus-loc')?.value).toBe('A01')
  await fillSurplusField('loc', 'X01')
  await act(async () => { confirm.click() })
  expect(document.body.textContent).toContain('库位 X01 不属于当前盘点仓库')
  expect(api.surplus).not.toHaveBeenCalled()
  expect(saved()).toHaveLength(0)
  await fillSurplusField('loc', ' B02 ')
  expect(document.body.textContent).not.toContain('库位 X01 不属于当前盘点仓库')
  await act(async () => { confirm.click() })
  await until(() => expect(confirm.isConnected).toBe(false))
  expect(api.surplus).toHaveBeenCalledOnce()
  expect(api.surplus.mock.calls[0][2]).toEqual({ locationId: 11, qty: 1, remark: '散件' })
})

test('盘盈查询库位期间撤回录入权，迟到的库位结果不能发起建标', async () => {
  let finish!: () => void
  api.lookupLocation.mockImplementationOnce(() => new Promise(resolve => {
    finish = () => resolve({ id: 11, code: 'B02', warehouseId: 1 })
  }))
  await mount()
  await until(() => expect(host.textContent).toContain('测试商品'))
  await click('测试商品')
  const confirm = await enterSurplus()
  await fillSurplusField('loc', 'B02')
  await act(async () => { confirm.click() })
  expect(confirm.disabled).toBe(true)
  await act(async () => { useAuthStore.getState().updateUser({ roleId: 4, permissions: ['stockcheck.view', 'pda.warehouse.execute'] }) })
  await until(() => expect(host.textContent).toContain('查看进度'))
  expect(confirm.isConnected).toBe(false)
  await act(async () => { finish() })
  expect(api.surplus).not.toHaveBeenCalled()
  expect(saved()).toHaveLength(0)
})

test('按库位未扫码先登记盘盈，切换商品遵循各自数量规则，超长备注不发送', async () => {
  const base = detail()
  const whole = { ...base.items[0], scans: [], scannedContainerCount: 0, actualQty: null }
  const weight = { ...whole, id: 8, productId: 4, productCode: 'P004', productName: '称重商品' }
  api.detail.mockResolvedValue({ ...base, items: [whole, weight] })
  await mount()
  await until(() => expect(host.textContent).toContain('测试商品'))
  await click('按库位')
  await click('A01')
  const confirm = await enterSurplus('1', '长'.repeat(301))
  const quantity = document.querySelector<HTMLInputElement>('#pda-surplus-qty')!
  const select = document.querySelector<HTMLSelectElement>('#pda-surplus-item')!
  expect(api.policies).toHaveBeenCalledWith(expect.arrayContaining([3]), undefined)
  await until(() => expect(quantity.step).toBe('1'))
  expect(document.querySelector<HTMLInputElement>('#pda-surplus-remark')!.maxLength).toBe(300)
  await act(async () => { confirm.click() })
  expect(document.body.textContent).toContain('300')
  expect(api.surplus).not.toHaveBeenCalled()
  await act(async () => { select.value = '8'; select.dispatchEvent(new Event('change', { bubbles: true })) })
  await until(() => expect(quantity.step).toBe('0.01'))
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(quantity, '1.5')
    quantity.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => { select.value = '7'; select.dispatchEvent(new Event('change', { bubbles: true })) })
  await until(() => expect(quantity.step).toBe('1'))
  await act(async () => { confirm.click() })
  expect(document.body.textContent).toContain('整数')
  expect(api.surplus).not.toHaveBeenCalled()
  expect(saved()).toHaveLength(0)
})

test('盘盈数量超过单箱上限不发送，改为最大两位小数时发送完整备注', async () => {
  const base = detail()
  api.detail.mockResolvedValue({ ...base, items: [{ ...base.items[0], productId: 4 }] })
  api.surplus.mockResolvedValue({ ...surplusResult, qty: 9999999999.99 })
  await mount()
  await until(() => expect(host.textContent).toContain('测试商品'))
  await click('按库位')
  await click('A01')
  const remark = '箱'.repeat(300)
  const confirm = await enterSurplus('10000000000', remark)
  await act(async () => { confirm.click() })
  expect(document.body.textContent).toContain('9999999999.99')
  expect(api.surplus).not.toHaveBeenCalled()
  expect(saved()).toHaveLength(0)
  const quantity = document.querySelector<HTMLInputElement>('#pda-surplus-qty')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(quantity, '9999999999.99')
    quantity.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => { confirm.click() })
  await until(() => expect(api.surplus).toHaveBeenCalledTimes(1))
  expect(api.surplus.mock.calls[0][2]).toEqual({ locationId: 10, qty: 9999999999.99, remark })
})

test('盘盈数量策略过期，断网后原样重试被拒，只有查到失败回执才允许换键改正', async () => {
  api.policies.mockResolvedValue([])
  let rejected = false
  api.surplus.mockRejectedValueOnce(Error('响应丢失')).mockImplementationOnce(async () => {
    rejected = true
    throw Object.assign(Error('只能填整数'), { status: 400, code: 'QTY_INTEGER_REQUIRED' })
  }).mockResolvedValue(surplusResult)
  api.receipt.mockImplementation(async () => rejected
    ? { status: 'failed', message: '只能填整数', data: null }
    : { status: 'not_found', data: null })
  await mount()
  await until(() => expect(host.textContent).toContain('测试商品'))
  await click('按库位')
  await click('A01')
  const confirm = await enterSurplus('1.5')
  await act(async () => { confirm.click() })
  await until(() => expect(button('按原内容重试').disabled).toBe(false))
  const [original] = saved()
  await click('按原内容重试')
  await until(() => expect(api.surplus).toHaveBeenCalledTimes(2))
  expect(api.surplus.mock.calls[1][3]).toBe(original.requestKey)
  await until(() => expect(button('登记盘盈建标').disabled).toBe(false))
  expect(saved()).toHaveLength(0)
  expect(host.textContent).toContain('只能填整数')
  const corrected = await enterSurplus()
  await act(async () => { corrected.click() })
  await until(() => expect(api.surplus).toHaveBeenCalledTimes(3))
  expect(api.surplus.mock.calls[2][2].qty).toBe(1)
  expect(api.surplus.mock.calls[2][3]).not.toBe(original.requestKey)
})

test.each([
  [400, 'QTY_INTEGER_REQUIRED'], [403, 'WAREHOUSE_SCOPE_DENIED'], [403, 'PDA_WAREHOUSE_MISMATCH'],
  [409, 'STOCKCHECK_SURPLUS_REQUEST_CONFLICT'], [503, 'SERVER_ERROR'],
] as const)('原样重试返回 %s %s 且无终态回执，保留盘盈原键', async (status, code) => {
  api.surplus.mockRejectedValueOnce(Error('响应丢失')).mockRejectedValueOnce(Object.assign(Error('重试失败'), { status, code }))
  api.receipt.mockResolvedValue({ status: 'not_found', data: null })
  await mount()
  await until(() => expect(host.textContent).toContain('测试商品'))
  await click('测试商品')
  const confirm = await enterSurplus()
  await act(async () => { confirm.click() })
  await until(() => expect(button('按原内容重试').disabled).toBe(false))
  const [original] = saved()
  await click('按原内容重试')
  await until(() => expect(api.surplus).toHaveBeenCalledTimes(2))
  await until(() => expect(button('确认上次结果').disabled).toBe(false))
  expect(saved()).toEqual([original])
  expect(button('登记盘盈建标').disabled).toBe(true)
})

test.each(['商品', '库位'])('旧服务端未声明回执支持时，按%s只暂停新的盘盈建标，仍可提交扫码', async mode => {
  api.detail.mockResolvedValue({ ...detail(), supportsSurplusReceipts: undefined })
  await mount()
  await until(() => expect(host.textContent).toContain('测试商品'))
  if (mode === '库位') await click('按库位')
  await click(mode === '商品' ? '测试商品' : 'A01')
  expect(button('登记盘盈建标').disabled).toBe(true)
  expect(host.textContent).toContain('请先升级系统，才能安全登记盘盈')
  expect(button(mode === '商品' ? '提交本商品' : '提交库位').disabled).toBe(false)
})

test('旧平铺盘盈未决，升级后查无回执也不能重发，原成功回执仍可核对', async () => {
  const action = 'stockcheck.surplus.11'
  const body = { locationId: 10, qty: 1 }
  const record = await savePending('商品', {
    action, requestAction: action, metadata: { checkId: 11, itemId: 7, requestBody: body },
    requestFingerprint: await bodyFingerprint({ action, requestAction: action, taskId: null, checkId: 11, itemId: 7, body }),
  })
  api.receipt.mockResolvedValue({ status: 'not_found', data: null })
  await mount()
  await until(() => expect(api.receipt).toHaveBeenCalledWith(record.requestKey, action, expect.anything()))
  await until(() => expect(button('确认上次结果').disabled).toBe(false))
  expect(host.textContent).not.toContain('按原内容重试')
  expect(button('测试商品').disabled).toBe(true)
  expect(saved()).toEqual([record])
  api.receipt.mockResolvedValue({ ...approved, data: surplusResult })
  await click('确认上次结果')
  await until(() => expect(saved()).toHaveLength(0))
  expect(api.surplus).not.toHaveBeenCalled()
})

test('盘盈连点只发一次，丢失响应后刷新按原键和原内容重试，下一次登记改用新键', async () => {
  api.surplus.mockRejectedValueOnce(Object.assign(Error('响应中断'), { status: 503 })).mockResolvedValue(surplusResult)
  api.receipt.mockResolvedValue({ status: 'not_found', data: null })
  await mount()
  await until(() => expect(host.textContent).toContain('测试商品'))
  await click('测试商品')
  const confirm = await enterSurplus()
  await act(async () => { confirm.click(); confirm.click() })
  await until(() => expect(api.surplus).toHaveBeenCalledOnce())
  expect(saved()).toHaveLength(1)
  const [record] = saved()
  const body = { locationId: 10, qty: 1, remark: '散件' }
  expect(record).toMatchObject({
    action: 'stockcheck.surplus.11', requestAction: 'stockcheck.surplus.11',
    metadata: { checkId: 11, itemId: 7, requestBody: body, surplusRequestVersion: 1 },
  })
  const legacy = { ...record, metadata: { ...record.metadata, surplusRequestVersion: undefined } }
  expect(await bodyFingerprint(requestIdentity(legacy))).not.toBe(record.requestFingerprint)
  expect(button('登记盘盈建标').disabled).toBe(true)
  expect(button('提交本商品').disabled).toBe(true)
  await act(async () => { root.render(null); client.clear() })
  api.detail.mockResolvedValue({ ...detail(), supportsSurplusReceipts: undefined })
  await mount()
  await until(() => expect(button('确认上次结果').disabled).toBe(false))
  expect(host.textContent).not.toContain('按原内容重试')
  expect(host.textContent).toContain('请保留原记录，升级系统后再核对')
  expect(saved()).toEqual([record])
  api.detail.mockResolvedValue(detail())
  await act(async () => { await client.invalidateQueries() })
  await until(() => expect(button('按原内容重试').disabled).toBe(false))
  expect(host.textContent).toContain('原盘盈登记')
  expect(host.textContent).toContain('测试商品 · A01 · 数量 1')
  expect(button('测试商品').disabled).toBe(true)
  expect(button('提交审批').disabled).toBe(true)
  expect(api.surplus).toHaveBeenCalledOnce()
  api.detail.mockResolvedValueOnce({ ...detail(), supportsSurplusReceipts: false })
  await click('按原内容重试')
  await until(() => expect(button('确认上次结果').disabled).toBe(false))
  expect(api.surplus).toHaveBeenCalledOnce()
  expect(saved()).toEqual([record])
  await act(async () => { await client.invalidateQueries() })
  await until(() => expect(button('按原内容重试').disabled).toBe(false))
  await click('按原内容重试')
  await until(() => expect(saved()).toHaveLength(0))
  expect(api.receipt).toHaveBeenCalledWith(record.requestKey, record.action, expect.anything())
  expect(api.surplus).toHaveBeenCalledTimes(2)
  for (const call of api.surplus.mock.calls) {
    expect(call).toEqual([11, 7, body, record.requestKey, expect.objectContaining({ automaticReplay: false })])
  }
  await click('测试商品')
  const next = await enterSurplus()
  await act(async () => { next.click() })
  await until(() => expect(api.surplus).toHaveBeenCalledTimes(3))
  expect(api.surplus.mock.calls[2][3]).not.toBe(record.requestKey)
})

function holdWriteLockAfterCallback() {
  const request = navigator.locks.request
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  let waiting = false
  Object.defineProperty(navigator, 'locks', { configurable: true, value: {
    request: async (name: string, ...args: unknown[]) => {
      const result = await Reflect.apply(request, navigator.locks, [name, ...args])
      if (name.startsWith('flowcube-pda:')) {
        waiting = true
        await held
      }
      return result
    },
  } })
  return { release, waiting: () => waiting }
}

test('本机锁晚于页面刷新释放，换仓时不能取原仓回执，回到原仓后按原键恢复', async () => {
  const lock = holdWriteLockAfterCallback()
  let action!: ReturnType<typeof useCriticalPdaAction>
  function Writer() {
    action = useCriticalPdaAction({ action: 'stockcheck.surplus.11', label: '盘盈', requireBoundWarehouse: true })
    return null
  }
  await act(async () => { root.render(<Writer />) })
  const post = vi.fn().mockRejectedValueOnce(Error('响应中断'))
  let result!: ReturnType<typeof action.run>
  await act(async () => {
    result = action.run(post, { checkId: 11, itemId: 7, requestBody: { locationId: 10, qty: 1 }, surplusRequestVersion: 1 })
  })
  try {
    await until(() => expect(lock.waiting()).toBe(true))
    await act(async () => { await deviceSession(2); root.render(<Writer />) })
    expect(action.pendingRecord).toBeNull()
  } finally {
    await act(async () => { lock.release(); await result })
  }
  expect(api.receipt).not.toHaveBeenCalled()
  const [record] = saved()
  expect(record.deviceWarehouseId).toBe(1)
  await act(async () => { await deviceSession(1); root.render(<Writer />) })
  await until(() => expect(api.receipt).toHaveBeenCalledWith(record.requestKey, record.requestAction, expect.anything()))
  expect(api.receipt).toHaveBeenCalledOnce()
  expect(post).toHaveBeenCalledOnce()
  expect(saved()).toEqual([record])
})

test('盘盈响应中断时本机锁晚于页面刷新释放，仍自动核对一次原回执且不重复写入', async () => {
  const { waiting, release } = holdWriteLockAfterCallback()
  api.surplus.mockRejectedValueOnce(Error('响应中断'))
  api.receipt.mockResolvedValue({ ...approved, data: { ...surplusResult, itemId: 8 } })
  await mount()
  await until(() => expect(host.textContent).toContain('测试商品'))
  await click('按库位')
  await click('A01')
  const confirm = await enterSurplus()
  await act(async () => { confirm.click() })
  try {
    await until(() => expect(waiting()).toBe(true))
    expect(api.receipt).not.toHaveBeenCalled()
    expect(saved()).toHaveLength(1)
  } finally {
    await act(async () => { release() })
  }
  await until(() => expect(host.textContent).toContain('不一致'))
  expect(api.receipt).toHaveBeenCalledOnce()
  expect(api.receipt).toHaveBeenCalledWith(saved()[0].requestKey, 'stockcheck.surplus.11', expect.anything())
  expect(api.surplus).toHaveBeenCalledOnce()
  expect(button('提交库位').disabled).toBe(true)
})

test('盘盈回执的明细、库位或数量不符时保留原记录，核对成功后沿用原打印任务', async () => {
  api.surplus.mockRejectedValueOnce(Error('响应中断'))
  api.receipt.mockResolvedValue({ ...approved, data: { ...surplusResult, itemId: 8 } })
  await mount()
  await until(() => expect(host.textContent).toContain('测试商品'))
  await click('按库位')
  await click('A01')
  const confirm = await enterSurplus()
  await act(async () => { confirm.click() })
  await until(() => expect(host.textContent).toContain('不一致'))
  for (const change of [{ locationId: 9 }, { qty: 2 }, { checkId: 12 }, { surplusId: 0 }, { surplusId: 1.5 }]) {
    api.receipt.mockResolvedValue({ ...approved, data: { ...surplusResult, ...change } })
    await click('确认上次结果')
    await until(() => expect(button('确认上次结果').disabled).toBe(false))
    expect(saved()).toHaveLength(1)
    expect(button('提交库位').disabled).toBe(true)
  }
  api.receipt.mockResolvedValue({ ...approved, data: surplusResult })
  await click('确认上次结果')
  await until(() => expect(saved()).toHaveLength(0))
  expect(api.surplus).toHaveBeenCalledOnce()
  expect(button('打印本库位盘盈条码标签').dataset.printIds).toBe('901')
})

test('按库位打印只带本库位的盘盈任务，按商品仍汇总同一商品的所有库位', async () => {
  const base = detail()
  const a = registeredSurplus
  const b = { ...a, id: 2, barcode: 'I0302', locationId: 11, locationCode: 'B02', printJobId: 902 }
  const batch = (surplusEntries: typeof a[]) => ({
    ...base, scopeLocations: [...base.scopeLocations, { ...base.scopeLocations[0], id: b.locationId, code: b.locationCode }],
    items: [{ ...base.items[0], scans: [], scannedContainerCount: 0, actualQty: null, surplusEntries }],
  })
  api.detail.mockResolvedValue(batch([b]))
  api.surplus.mockResolvedValue({ ...surplusResult, ...a, surplusId: a.id })
  await mount()
  await until(() => expect(host.textContent).toContain('测试商品'))
  await click('按库位')
  await click('A01')
  await click('登记盘盈建标')
  const field = document.querySelector<HTMLInputElement>('#pda-surplus-qty')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, '1')
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
  api.detail.mockResolvedValue(batch([a, b]))
  const confirm = [...document.querySelectorAll('button')].find(btn => btn.textContent === '确认建标')!
  await act(async () => { confirm.click() })
  await until(() => expect(api.surplus).toHaveBeenCalledWith(11, 7, expect.objectContaining({ locationId: 10, qty: 1 }), expect.any(String), expect.anything()))
  const localJobs = () => button('打印本库位盘盈条码标签').dataset.printIds
  await until(() => expect(localJobs()).toBe('901'))
  await click('库位列表')
  await click('B02')
  expect(localJobs()).toBe('902')
  await click('库位列表')
  await click('按商品')
  await click('测试商品')
  expect(button('打印盘盈新条码标签').dataset.printIds).toBe('901,902')
})

async function savePending(mode: '商品' | '库位', overrides: Partial<PendingRequestRecord> = {}) {
  const action = mode === '商品' ? 'stockcheck.scan' : 'stockcheck.loc-scan'
  const record: PendingRequestRecord = {
    requestKey: crypto.randomUUID(), action: `${action}.11`, requestAction: action,
    endpoint: currentApiEndpoint(), deviceCode: 'PDA-A', deviceWarehouseId: 1,
    createdAt: new Date().toISOString(), label: '原仓盘点单',
    metadata: {
      checkId: 11, ...(mode === '商品' ? { itemId: 7 } : { locationId: 10 }),
      requestBody: { scans: [{ barcode: 'I9999', countedQty: 5 }] },
    },
    ...overrides,
  }
  return saveDevicePending(record)
}

async function saveDevicePending(record: PendingRequestRecord) {
  saveOwnedCriticalPending(1, record)
  await act(async () => { window.dispatchEvent(new StorageEvent('storage', { key: null })) })
  return record
}

test.each(['商品', '库位'] as const)('%s回执待确认时两种编辑、送审和落账都不可用', async mode => {
  await savePending(mode)
  await mount()
  await until(() => expect(host.textContent).toContain('测试商品'))
  expect(button('测试商品').disabled).toBe(true)
  expect(button('提交审批').disabled).toBe(true)
  await click('按库位')
  expect(button('A01').disabled).toBe(true)
  api.detail.mockResolvedValue(detail(5))
  await act(async () => { await client.invalidateQueries() })
  await until(() => expect(button('执行盘点落账').disabled).toBe(true))
  expect(api.approve).not.toHaveBeenCalled()
  expect(api.submit).not.toHaveBeenCalled()
})

test('另一窗口的库位回执到达时阻断写入，确认成功只刷新正式值，不丢弃本机商品草稿', async () => {
  await mount()
  await until(() => expect(host.textContent).toContain('测试商品'))
  await click('测试商品')
  const field = () => host.querySelector<HTMLInputElement>('[aria-label="I0012 实盘数量"]')
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field(), '5')
    field()!.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await savePending('库位')
  await until(() => expect(api.receipt).toHaveBeenCalledOnce())
  expect(button('提交本商品').disabled).toBe(true)
  api.receipt.mockResolvedValue(approved)
  await click('确认上次结果')
  await until(() => expect(saved()).toHaveLength(0))
  expect(field()?.value).toBe('5')
  expect(button('提交本商品').disabled).toBe(false)
  expect(api.item).not.toHaveBeenCalled()
})

test.each(['切仓', '换设备'] as const)('%s后同号单据读取中和失败时不显示或查询原回执，返回原设备原仓后可恢复', async change => {
  const record = await savePending('库位')
  if (change === '换设备') await saveDeviceCredential('PDA-B', crypto.randomUUID())
  await deviceSession(change === '切仓' ? 2 : 1)
  let fail!: () => void
  api.detail.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = () => reject(Error('读取失败')) }))
  await mount()
  expect(host.textContent).not.toMatch(/原仓盘点单|I9999|确认上次结果/)
  await act(async () => { fail() })
  await until(() => expect(host.textContent).toContain('加载失败'))
  expect(host.textContent).not.toMatch(/原仓盘点单|I9999|确认上次结果/)
  expect(api.receipt).not.toHaveBeenCalled()
  expect(saved()).toEqual([record])
  await act(async () => {
    await saveDeviceCredential('PDA-A', crypto.randomUUID())
    await deviceSession(1)
  })
  await until(() => expect(host.textContent).toContain('I9999'))
  expect(api.receipt).toHaveBeenCalledWith(record.requestKey, 'stockcheck.loc-scan', expect.anything())
})

test.each([
  ['错单', { ...approved, resourceId: 12 }],
  ['错库位', { ...approved, data: { ...locationSuccess, locationId: 99 } }],
] as const)('库位盘点的%s回执不能清理原请求', async (_name, result) => {
  const record = await savePending('库位')
  api.receipt.mockResolvedValue(result)
  await mount()
  await until(() => expect(host.textContent).toContain('不一致'))
  expect(saved()).toEqual([record])
  expect(button('测试商品').disabled).toBe(true)
  api.receipt.mockResolvedValue(approved)
  await click('确认上次结果')
  await until(() => expect(saved()).toHaveLength(0))
})

test.each([{ checkId: 17, locationId: 10 }, { checkId: 11, locationId: 0 }])('重挂时拒绝定位错误的库位记录 %j', async metadata => {
  await savePending('库位', { metadata })
  await mount()
  await until(() => expect(host.textContent).toContain('测试商品'))
  expect(api.receipt).not.toHaveBeenCalled()
  expect(button('测试商品').disabled).toBe(true)
  expect(host.textContent).not.toContain('原仓盘点单')
})

test('库位提交丢失响应后按原键查无回执，手动重试保持逐箱版本、正文和库位版本', async () => {
  api.location.mockRejectedValueOnce(Object.assign(Error('响应中断'), { status: 503 })).mockResolvedValueOnce(locationSuccess)
  api.receipt.mockResolvedValue({ status: 'not_found', data: null })
  await mount()
  await until(() => expect(host.textContent).toContain('测试商品'))
  await click('按库位')
  await click('A01')
  await click('提交库位')
  await until(() => expect(saved()).toHaveLength(1))
  const [record] = saved()
  expect(record.metadata).toMatchObject({
    checkId: 11, locationId: 10, expectedFormalVersion: 'location-v1',
    requestBody: { scans: [{ barcode: 'I0012', countedQty: 4, expectedScanVersion: 'box-v1' }] },
  })
  expect(JSON.stringify(record)).not.toMatch(/deviceSecret|token|authorization/i)
  await act(async () => { root.render(null); client.clear() })
  api.detail.mockRejectedValueOnce(Error('读取失败'))
  await mount()
  await until(() => {
    expect(host.textContent).toContain('加载失败')
    expect(button('按原内容重试').disabled).toBe(false)
  })
  await click('按原内容重试')
  await until(() => expect(saved()).toHaveLength(0))
  expect(api.location).toHaveBeenCalledTimes(2)
  const { scans } = record.metadata!.requestBody as { scans: unknown }
  for (const call of api.location.mock.calls) {
    expect(call).toEqual([11, 10, scans, record.requestKey, expect.anything(), 'location-v1'])
  }
})

test.each(['商品', '库位'] as const)('%s录入时出现另一模式的未决结果，不能登记盘盈或继续复扫', async mode => {
  await mount()
  await until(() => expect(host.textContent).toContain('测试商品'))
  if (mode === '库位') await click('按库位')
  await click(mode === '商品' ? '测试商品' : 'A01')
  await savePending(mode === '商品' ? '库位' : '商品')
  await until(() => expect(api.receipt).toHaveBeenCalledOnce())
  expect(button('登记盘盈建标').disabled).toBe(true)
  expect(button('手动输入').disabled).toBe(true)
  expect(button('确认上次结果').disabled).toBe(false)
})

test('已打开建标时收到未决记录，不能确认建标', async () => {
  await mount()
  await until(() => expect(host.textContent).toContain('测试商品'))
  await click('测试商品')
  await click('登记盘盈建标')
  await savePending('库位')
  await until(() => expect(api.receipt).toHaveBeenCalledOnce())
  const confirm = [...document.body.querySelectorAll('button')].find(b => b.textContent === '确认建标')
  expect(confirm?.disabled).toBe(true)
})

test('只读账号仍可查看同仓正式进度，不提供原内容重试', async () => {
  useAuthStore.getState().updateUser({ roleId: 4, permissions: ['stockcheck.view', 'pda.warehouse.execute'] })
  await savePending('库位')
  await mount()
  await until(() => expect(host.textContent).toContain('测试商品'))
  await click('测试商品')
  expect(host.textContent).toContain('只读')
  expect(host.textContent).toContain('I0012')
  expect(host.textContent).not.toMatch(/登记盘盈建标|按原内容重试|提交本商品/)
})

test('同一事件里提交商品、库位和盘盈时，同单只能发出一次，未核对前不重复发出', async () => {
  let item!: ReturnType<typeof useCriticalPdaAction>
  let location!: ReturnType<typeof useCriticalPdaAction>
  let surplus!: ReturnType<typeof useCriticalPdaAction>
  function ConcurrentWriters() {
    item = useCriticalPdaAction({ action: 'stockcheck.scan.11', requestAction: 'stockcheck.scan', label: '商品', requireBoundWarehouse: true })
    location = useCriticalPdaAction({ action: 'stockcheck.loc-scan.11', requestAction: 'stockcheck.loc-scan', label: '库位', requireBoundWarehouse: true })
    surplus = useCriticalPdaAction({ action: 'stockcheck.surplus.11', label: '盘盈', requireBoundWarehouse: true })
    return null
  }
  await act(async () => { root.render(<ConcurrentWriters />) })
  const post = vi.fn().mockRejectedValue(Object.assign(Error('响应中断'), { status: 503 }))
  const body = { checkId: 11, requestBody: { scans: [] } }
  await act(async () => {
    await Promise.allSettled([
      item.run(post, { ...body, itemId: 7 }),
      location.run(post, { ...body, locationId: 10 }),
      surplus.run(post, { checkId: 11, itemId: 7, requestBody: { locationId: 10, qty: 1.5 } }),
    ])
  })
  expect(post).toHaveBeenCalledTimes(1)
  expect(saved()).toHaveLength(1)
  const other = saved()[0].action === 'stockcheck.scan.11' ? location : item
  await act(async () => { await expect(other.run(post, { ...body, locationId: 10, itemId: 7 })).rejects.toThrow('结果待确认') })
  expect(post).toHaveBeenCalledTimes(1)
})

test.each(['提交前', '预留后'])('%s票据失效时不留下无归属记录，同仓恢复保留草稿，可手动提交', async timing => {
  await mount()
  await until(() => expect(host.textContent).toContain('测试商品'))
  await click('测试商品')
  if (timing === '提交前') await clearDeviceSession()
  else {
    const request = navigator.locks.request
    let expired = false
    Object.defineProperty(navigator, 'locks', { configurable: true, value: {
      request: async (name: string, ...args: unknown[]) => {
        const result = await Reflect.apply(request, navigator.locks, [name, ...args])
        if (!expired && name === 'flowcube-critical-terminal-v2') {
          expired = true
          await clearDeviceSession()
        }
        return result
      },
    } })
  }
  await click('提交本商品')
  await until(() => expect(api.error).toHaveBeenCalled())
  expect(api.item).not.toHaveBeenCalled()
  expect(saved()).toHaveLength(0)
  expect(Object.keys(localStorage).some(key => key.startsWith('pda_owned_terminal_v3:'))).toBe(false)
  await act(async () => {
    await saveDeviceSession({ token: crypto.randomUUID(), warehouseId: 1, scopes: [], expiresAt: null })
  })
  api.item.mockResolvedValue({ itemId: 7, actualQty: 4, scannedContainers: 1, bookQty: 7, diffQty: -3 })
  await click('提交本商品')
  await until(() => expect(host.textContent).toContain('按商品'))
  expect(api.item).toHaveBeenCalledTimes(1)
})

test.each(['商品', '库位'] as const)('只读账号有同模式%s未决回执时，顶栏和硬件返回都能退出查看且保留原记录', async mode => {
  useAuthStore.getState().updateUser({ roleId: 4, permissions: ['stockcheck.view', 'pda.warehouse.execute'] })
  const original = await savePending(mode)
  await mount()
  await until(() => expect(host.textContent).toContain('测试商品'))
  if (mode === '库位') await click('按库位')
  for (const back of ['顶栏', '硬件']) {
    await click(mode === '商品' ? '测试商品' : 'A01')
    expect(host.textContent).toContain('I0012')
    if (back === '顶栏') await click(`${mode}列表`)
    else await act(async () => { window.dispatchEvent(new Event('pda:hardware-back', { cancelable: true })) })
    expect(host.textContent).toContain('按商品')
    expect(document.body.textContent).not.toContain('放弃并返回')
    expect(saved()).toEqual([original])
  }
})

async function openPendingPage() {
  await act(async () => { root.render(<QueryClientProvider client={client}>
    <MemoryRouter><PdaPendingRequestsPage /></MemoryRouter>
  </QueryClientProvider>) })
}

test.each(['商品', '库位'] as const)('统一待确认页对非本机或非本仓的%s记录隐藏单号和所有操作，回到原仓仍可核对', async mode => {
  const record = await savePending(mode)
  await openPendingPage()
  expect(host.textContent).toContain(record.label)
  for (const switchOwner of [async () => deviceSession(2), async () => {
    await saveDeviceCredential('PDA-B', crypto.randomUUID())
    await deviceSession(1)
  }]) {
    await act(async () => { await switchOwner() })
    expect(host.textContent).not.toContain(record.requestKey.slice(-12))
    expect(host.textContent).not.toMatch(/原仓盘点单|查询原结果|前往原页面|清除历史记录|当前没有待确认操作/)
    expect(saved()).toEqual([record])
  }
  expect(api.receipt).not.toHaveBeenCalled()
  await act(async () => { await saveDeviceCredential('PDA-A', crypto.randomUUID()); await deviceSession(1) })
  expect(host.textContent).toContain(record.label)
  await click('查询原结果')
  expect(api.receipt).toHaveBeenCalledWith(record.requestKey, record.requestAction, expect.anything())
})

test.each([
  ['package.print-label', { queued: false, job: null }, 'warn', '未进入打印队列'],
  ['package.print-label', { queued: false, renderFailed: true, job: null }, 'warn', '箱贴生成失败'],
  ['package.print-label', { queued: true, job: { id: 10, refType: 'package', refId: 8 } }, 'ok', '原箱贴打印记录'],
  ['package.finish', { id: 8, warehouseTaskId: 11, printJobStatus: 3, printJobId: 10 }, 'warn', '未进入打印队列'],
  ['package.finish', { id: 8, warehouseTaskId: 11, printJobStatus: 4, printJobId: 10 }, 'ok', '原封箱记录'],
] as const)('统一待确认页按真实箱贴结果反馈，不能把收到回执当出纸 %s %j', async (action, data, level, text) => {
  await saveDevicePending({
    action, requestAction: action, requestKey: crypto.randomUUID(), label: '打包',
    endpoint: currentApiEndpoint(), deviceCode: 'PDA-A', deviceWarehouseId: 1,
    createdAt: new Date().toISOString(), metadata: { taskId: 11, packageId: 8 },
  })
  api.receipt.mockResolvedValueOnce({ status: 'success', resourceType: 'package', resourceId: 8, data })
  await openPendingPage()
  await click('查询原结果')
  await vi.waitFor(() => expect(api.ok.mock.calls.length + api.warn.mock.calls.length + api.error.mock.calls.length).toBe(1))
  expect(api.error).not.toHaveBeenCalled()
  expect(api[level].mock.calls.at(-1)?.[0]).toContain(text)
  expect(api[level === 'ok' ? 'warn' : 'ok']).not.toHaveBeenCalled()
  expect(saved()).toHaveLength(0)
})

test('统一待确认页切仓后不暴露原仓箱贴，保留记录供原仓核对', async () => {
  const record = await saveDevicePending({
    action: 'package.print-label', requestAction: 'package.print-label', requestKey: crypto.randomUUID(),
    label: '原仓箱贴', endpoint: currentApiEndpoint(), deviceCode: 'PDA-A', deviceWarehouseId: 1,
    createdAt: new Date().toISOString(), metadata: { taskId: 11, packageId: 8, packageBarcode: 'L000008' },
  })
  await openPendingPage()
  expect(host.textContent).toContain(record.label)
  await act(async () => { await deviceSession(2) })
  expect(host.textContent).not.toMatch(/原仓箱贴|L000008|查询原结果|前往原页面|清除历史记录/)
  expect(host.textContent).toContain('原仓库')
  expect(saved()).toEqual([record])
  await act(async () => { await deviceSession(1) })
  expect(host.textContent).toContain(record.label)
  expect(button('查询原结果').disabled).toBe(false)
})

test('统一待确认页查询库位回执途中换仓，迟到成功不可清除原操作', async () => {
  const record = await savePending('库位')
  let finish!: () => void
  api.receipt.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(approved) }))
  await openPendingPage()
  await click('查询原结果')
  await act(async () => { await deviceSession(2); finish() })
  expect(saved()).toEqual([record])
  expect(host.textContent).not.toContain(record.label)
})

test('在当前盘点页临时失票后隐藏原记录，同仓重新换票可继续核对', async () => {
  const record = await savePending('商品')
  await mount()
  await until(() => expect(host.textContent).toContain('I9999'))
  await act(async () => { await clearDeviceSession() })
  expect(host.textContent).not.toMatch(/I9999|确认上次结果/)
  expect(saved()).toEqual([record])
  await act(async () => { await saveDeviceSession({ token: crypto.randomUUID(), warehouseId: 1, scopes: [], expiresAt: null }) })
  expect(host.textContent).toContain('I9999')
  expect(button('确认上次结果').disabled).toBe(false)
})

test('统一待确认页撤回盘点查看权限后不再显示原盘点详情和查询入口', async () => {
  const record = await savePending('商品')
  await openPendingPage()
  expect(host.textContent).toContain(record.label)
  await act(async () => { useAuthStore.getState().updateUser({ roleId: 4, permissions: ['pda.warehouse.execute'] }) })
  expect(host.textContent).not.toMatch(/原仓盘点单|查询原结果|前往原页面|清除历史记录/)
  expect(saved()).toEqual([record])
})

const legacyStorage = 'pda_pending_request_confirmations'
const isolatedStorage = 'pda_unclaimed_request_confirmations'
const oldCount = (action: string, requestKey: string) => ({
  action, requestKey, label: '原仓单号 PD-SECRET', createdAt: '2026-01-01T00:00:00Z',
  metadata: { checkId: 11, productName: '旧商品', requestBody: { scans: [{ barcode: 'I9988', countedQty: 27 }] } },
})
const reloadRecords = async () => {
  await act(async () => { window.dispatchEvent(new StorageEvent('storage', { key: null })) })
}

test.each(['旧数组', '本人 v2'])('%s无设备仓归属的盘点操作仅可人工核实后逐条清除，重挂时解除阻断', async source => {
  const original = oldCount(source === '旧数组' ? 'stockcheck.scan.11' : 'stockcheck.loc-scan.11', 'original-key')
  const other = oldCount(original.action.replace(/\.11$/, '.22'), 'other-key')
  const records = [other, original]
  localStorage.setItem(legacyStorage, JSON.stringify(source === '旧数组' ? records : { version: 2, userId: 1, records }))
  await reloadRecords()
  await mount()
  await until(() => expect(button('测试商品').disabled).toBe(true))
  expect(host.textContent).not.toMatch(/原仓单号|PD-SECRET|旧商品|I9988|确认上次结果|按原内容重试/)
  expect(host.textContent).toContain('待确认操作')
  const code = host.textContent!.match(/核对码 [A-Z0-9]{8}/)?.[0]
  expect(code).toBeDefined()
  await act(async () => { root.render(null) })
  await openPendingPage()
  expect(host.textContent).not.toMatch(/原仓单号|PD-SECRET|旧商品|I9988|查询原结果|前往原页面|other-key|original-key|stockcheck\./)
  expect(host.querySelector('a')).toBeNull()
  const buttons = [...host.querySelectorAll('button')].filter(b => b.textContent === '结果未生效，清除历史记录')
  expect(buttons).toHaveLength(2)
  expect(buttons[0].parentElement!.textContent).not.toContain(code)
  expect(buttons[1].parentElement!.textContent).toContain(code)
  await act(async () => { buttons[1].click() })
  await reloadRecords()
  const left = source === '旧数组' ? JSON.parse(localStorage.getItem(isolatedStorage)!) : JSON.parse(localStorage.getItem(legacyStorage)!).records
  expect(left).toEqual([source === '旧数组' ? { action: other.action, requestKey: other.requestKey } : other])
  expect(host.textContent).toContain('共 1 条待确认')
  await act(async () => { root.render(null) })
  await mount()
  await until(() => expect(button('测试商品').disabled).toBe(false))
  expect(api.receipt).not.toHaveBeenCalled()
  expect(api.item).not.toHaveBeenCalled()
  expect(api.location).not.toHaveBeenCalled()
})

test('隔离记录清除时保留同键已归属回执和其他账号 v2 记录', async () => {
  const original = oldCount('stockcheck.scan.11', 'same-key')
  const other = { version: 2, userId: 2, records: [original] }
  localStorage.setItem(isolatedStorage, JSON.stringify([{ action: original.action, requestKey: original.requestKey }]))
  localStorage.setItem(legacyStorage, JSON.stringify(other))
  const owned = await savePending('商品', { requestKey: original.requestKey, deviceWarehouseId: 2 })
  await openPendingPage()
  await click('结果未生效，清除历史记录')
  expect(JSON.parse(localStorage.getItem(legacyStorage)!)).toEqual(other)
  expect(saved()).toEqual([owned])
  expect(host.textContent).not.toMatch(/清除历史记录|查询原结果|前往原页面/)
  expect(api.receipt).not.toHaveBeenCalled()
})

test('本人 v2 清除时重新核对存储，不覆盖其他窗口追加的同一动作原键', async () => {
  const original = oldCount('stockcheck.scan.11', 'original-key')
  const other = oldCount(original.action, 'another-key')
  const v2 = { version: 2, userId: 1, records: [original] }
  localStorage.setItem(legacyStorage, JSON.stringify(v2))
  await reloadRecords()
  await openPendingPage()
  localStorage.setItem(legacyStorage, JSON.stringify({ ...v2, records: [original, other] }))
  await click('结果未生效，清除历史记录')
  expect(JSON.parse(localStorage.getItem(legacyStorage)!)).toEqual({ ...v2, records: [other] })
  expect(api.receipt).not.toHaveBeenCalled()
})

test('仅存隔离区的历史盘点记录在本机存储写满后仍阻断，恢复存储后可重试清除', async () => {
  const original = { action: 'stockcheck.scan.11', requestKey: 'isolated-key' }
  localStorage.setItem(isolatedStorage, JSON.stringify([original]))
  await reloadRecords()
  await openPendingPage()
  const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw Error('quota') })
  try {
    await click('结果未生效，清除历史记录')
    expect(JSON.parse(localStorage.getItem(isolatedStorage)!)).toEqual([original])
    expect(host.textContent).toContain('清除历史记录')
  } finally { write.mockRestore() }
  await reloadRecords()
  expect(host.textContent).toContain('清除历史记录')
  await click('结果未生效，清除历史记录')
  expect(host.textContent).toContain('当前没有待确认操作')
  expect(JSON.parse(localStorage.getItem(isolatedStorage)!)).toEqual([])
  expect(api.receipt).not.toHaveBeenCalled()
})

test('失票或撤销盘点权限时不能清除旧版或新版本机记录', async () => {
  const original = oldCount('stockcheck.scan.11', 'original-key')
  localStorage.setItem(legacyStorage, JSON.stringify([original]))
  const owned = await savePending('库位')
  await openPendingPage()
  expect(host.textContent).toContain('清除历史记录')
  await act(async () => { await clearDeviceSession() })
  expect(host.textContent).not.toMatch(/清除历史记录|查询原结果|前往原页面/)
  await act(async () => {
    useAuthStore.getState().updateUser({ roleId: 4, permissions: ['pda.warehouse.execute'] })
    await deviceSession(1)
  })
  expect(host.textContent).not.toMatch(/清除历史记录|查询原结果|前往原页面/)
  expect(localStorage.getItem(isolatedStorage)).toContain(original.requestKey)
  expect(saved()).toEqual([owned])
})

test.each(['商品', '库位'] as const)('%s提交申请锁期间冻结数量、移除和返回，冲突核对保留提交时的数量', async mode => {
  await mount()
  await until(() => expect(host.textContent).toContain('测试商品'))
  if (mode === '库位') await click('按库位')
  await click(mode === '商品' ? '测试商品' : 'A01')
  const field = () => host.querySelector<HTMLInputElement>('[aria-label$="实盘数量"]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field(), '5')
    field().dispatchEvent(new Event('input', { bubbles: true }))
  })
  const request = navigator.locks.request
  let release!: () => void
  const paused = new Promise<void>(resolve => { release = resolve })
  Object.defineProperty(navigator, 'locks', { configurable: true, value: {
    request: async (name: string, ...args: unknown[]) => {
      if (name.startsWith('flowcube-pda:')) await paused
      return Reflect.apply(request, navigator.locks, [name, ...args])
    },
  } })
  const post = mode === '商品' ? api.item : api.location
  post.mockRejectedValueOnce(Object.assign(Error('已被修改'), { status: 409, code: 'FORMAL_SCANS_CHANGED' }))
  const remote = detail()
  remote.items[0].scans[0].countedQty = 6
  api.detail.mockResolvedValue(remote)
  try {
    await click(mode === '商品' ? '提交本商品' : '提交库位')
    expect(post).not.toHaveBeenCalled()
    expect(field().disabled).toBe(true)
    expect(host.querySelector<HTMLButtonElement>('[aria-label="移除 I0012"]')?.disabled).toBe(true)
    expect(button('手动输入').disabled).toBe(true)
    await click(`${mode}列表`)
    expect(document.body.textContent).not.toContain('放弃并返回')
    await act(async () => { window.dispatchEvent(new Event('pda:hardware-back', { cancelable: true })) })
    expect(document.body.textContent).not.toContain('放弃并返回')
  } finally {
    await act(async () => { release() })
  }
  await until(() => expect(host.textContent).toContain('继续本机'))
  expect(host.textContent).toContain('本机 5')
  expect(host.textContent).toContain('已提交 6')
  await click('继续本机')
  expect(field().disabled).toBe(false)
  expect(field().value).toBe('5')
  expect(post).toHaveBeenCalledOnce()
})

async function confirmAction(label: string) {
  const confirm = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(b => b.textContent === label)
  expect(confirm, label).toBeDefined()
  await act(async () => confirm!.click())
}

test('待审批盘点在 PDA 列表直接可见，不落入待提交或待执行组', async () => {
  useAuthStore.getState().updateUser({ roleId: 8, permissions: ['stockcheck.view', 'stockcheck.approve'] })
  api.pending.mockResolvedValue([{ ...detail(4), itemCount: 1, pendingCount: 0, createdAt: '2026-12-13' }])
  await mount(false, '/pda/stockcheck')
  await until(() => expect(host.textContent).toContain('PD011'))
  expect(host.textContent).toContain('待审批')
  expect(host.textContent).toContain('去审批')
  expect(host.textContent).not.toMatch(/待提交|ERP|去盘点|执行落账/)
})

test.each(['确认盘点结果', '驳回重盘'])('库存专员在 PDA 可%s，但不能改数、取消或落账', async label => {
  useAuthStore.getState().updateUser({ roleId: 8, permissions: ['stockcheck.view', 'stockcheck.approve'] })
  api.detail.mockResolvedValue(detail(4))
  await mount()
  await until(() => expect(host.textContent).toContain('测试商品'))
  expect(host.textContent).not.toMatch(/执行盘点落账|重扫|提交审批|取消盘点|刷新账面|ERP/)
  await click(label)
  expect(api.confirm).not.toHaveBeenCalled()
  expect(api.reject).not.toHaveBeenCalled()
  await confirmAction(label === '确认盘点结果' ? '确认通过' : '确认驳回')
  const expected = label === '确认盘点结果' ? api.confirm : api.reject
  expect(expected).toHaveBeenCalledTimes(1)
  expect(expected.mock.calls[0][0]).toBe(11)
  expect(expected.mock.calls[0]).toContain('review-v1')
  expect(api.submit).not.toHaveBeenCalled()
})

test('普通作业员不能审核，锁定后不能刷新账面或录数', async () => {
  useAuthStore.getState().updateUser({ roleId: 4, permissions: ['stockcheck.view', 'stockcheck.update', 'pda.warehouse.execute'] })
  api.detail.mockResolvedValue(detail(4))
  await mount()
  await until(() => expect(host.textContent).toContain('测试商品'))
  expect(host.textContent).not.toMatch(/确认盘点结果|驳回重盘|提交审批|取消盘点|落账/)
  await click('测试商品')
  expect(host.textContent).not.toMatch(/刷新账面|手动输入|登记盘盈建标/)
})

test('审核确认框打开后如他人已批准，不得继续驳回旧结果', async () => {
  api.detail.mockResolvedValue(detail(4))
  await mount()
  await until(() => expect(host.textContent).toContain('测试商品'))
  await click('驳回重盘')
  expect(document.body.textContent).toContain('确认驳回')
  api.detail.mockResolvedValue(detail(5))
  await act(async () => { await client.invalidateQueries({ queryKey: ['pda-stockcheck', 11] }) })
  await until(() => expect(host.textContent).toContain('执行盘点落账'))
  expect(document.body.textContent).not.toContain('确认驳回')
  expect(api.reject).not.toHaveBeenCalled()
})

test('在 PDA 确认后才能取消已经下发的盘点任务', async () => {
  await mount()
  await until(() => expect(host.textContent).toContain('测试商品'))
  await click('取消盘点')
  expect(api.cancel).not.toHaveBeenCalled()
  await confirmAction('确认取消')
  expect(api.cancel.mock.calls[0][0]).toBe(11)
  expect(api.submit).not.toHaveBeenCalled()
})

test('在 PDA 重盘前需确认，并沿用打开商品时的正式版本，不能覆盖另一台的结果', async () => {
  await mount()
  await until(() => expect(host.textContent).toContain('测试商品'))
  await click('测试商品')
  await click('刷新账面并重盘')
  expect(api.refresh).not.toHaveBeenCalled()
  expect(document.body.textContent).toContain('清除')
  const changed = detail()
  changed.items[0].formalVersion = 'item-v2'
  api.detail.mockResolvedValue(changed)
  await act(async () => { await client.invalidateQueries({ queryKey: ['pda-stockcheck', 11] }) })
  await confirmAction('确认重盘')
  expect(api.refresh).toHaveBeenCalledWith(11, 7, 'item-v1', expect.any(String))
  expect(api.item).not.toHaveBeenCalled()
  expect(api.submit).not.toHaveBeenCalled()
})

test('审批页停留期间驳回重盘并再次送审，即使状态仍为待审批也关闭原来的确认框', async () => {
  api.detail.mockResolvedValue(detail(4))
  await mount()
  await until(() => expect(host.textContent).toContain('测试商品'))
  await click('确认盘点结果')
  expect(document.body.textContent).toContain('确认通过')
  api.detail.mockResolvedValue({ ...detail(4), reviewVersion: 'review-v2' })
  await act(async () => { await client.invalidateQueries({ queryKey: ['pda-stockcheck', 11] }) })
  await until(() => expect(document.body.textContent).not.toContain('确认通过'))
  expect(api.confirm).not.toHaveBeenCalled()
  await click('确认盘点结果')
  await confirmAction('确认通过')
  expect(api.confirm.mock.calls[0]).toContain('review-v2')
})
