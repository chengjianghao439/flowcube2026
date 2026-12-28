// @vitest-environment jsdom
// Real query observers, purchase hooks and paginated client. Only the local adapter answers requests.
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { AxiosError, type InternalAxiosRequestConfig } from 'axios'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { SectionVisibilityContext } from '@/components/layout/SectionVisibilityContext'
import api from '@/api/client'
import { useConfirmPurchase, usePurchaseList } from './usePurchase'

const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }))
vi.mock('@/lib/toast', () => ({ toast }))
vi.mock('@/lib/apiOrigin', () => ({ applyErpApiBaseFromStorage: vi.fn() }))
vi.mock('@/lib/pdaRuntime', () => ({ syncPdaLabelPrinterBinding: vi.fn() }))
vi.mock('@/api/pda-session', () => ({ ensureDeviceSession: vi.fn(), renewDeviceSession: vi.fn() }))

function pause() {
  let release!: () => void
  const promise = new Promise<void>(resolve => { release = resolve })
  return { promise, release }
}
const params = (keyword = '') => ({ page: 1, pageSize: 200, keyword })
const key = (keyword = '') => ['purchase', params(keyword)]
const original = api.defaults.adapter
const reads: { keyword: string; page: number; signal: InternalAxiosRequestConfig['signal'] }[] = []
const gates: ReturnType<typeof pause>[] = []
let host: HTMLDivElement, root: Root, client: QueryClient, confirm: () => Promise<unknown>
let revision: number, total: number, rejectSubmit: boolean, failRead: boolean
function List({ keyword = '' }: { keyword?: string }) {
  const { data, isError } = usePurchaseList(params(keyword))
  return <output>{data ? data.list[0]?.status + '/' + data.list.length : isError ? '失败' : '读取中'}</output>
}
function Detail() {
  const mutation = useConfirmPurchase()
  confirm = () => mutation.mutateAsync(1)
  return null
}
type Mode = 'visible' | 'hidden' | 'closed' | 'changed'
async function draw(mode: Mode, peer = false) {
  await act(async () => root.render(<QueryClientProvider client={client}>
    <Detail />
    {mode !== 'closed' && <SectionVisibilityContext.Provider value={mode !== 'hidden'}>
      <List keyword={mode === 'changed' ? 'B' : ''} />
    </SectionVisibilityContext.Provider>}
    {peer && <List />}
  </QueryClientProvider>))
}
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 12)) })
const current = () => client.getQueryState<{ list: { status: number }[] }>(key())
const visibleRows = () => [...host.querySelectorAll('output')].map(x => x.textContent)
const hold = () => { const gate = pause(); gates.push(gate); return gate.release }
function invalidate() { return client.invalidateQueries({ queryKey: ['purchase'] }) }

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('离线用例禁止联网'))))
  toast.error.mockClear()
  revision = 1; total = 1; rejectSubmit = false; failRead = false
  reads.length = 0; gates.length = 0
  host = document.createElement('div')
  root = createRoot(host)
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 300_000 } } })
  api.defaults.adapter = async config => {
    const ok = (data: unknown) => ({ config, status: 200, statusText: 'OK', headers: {}, data: { success: true, data } })
    const fail = () => new AxiosError('合成拒绝', 'ERR_BAD_REQUEST', config, undefined,
      { config, status: 409, statusText: 'Conflict', headers: {}, data: { success: false, message: '请重读' } })
    if (config.method === 'post' && config.url === '/purchase/1/confirm') {
      if (rejectSubmit) throw fail()
      revision = 2
      return ok({ needApproval: false })
    }
    if (config.method !== 'get' || config.url !== '/purchase') throw new Error('非采购读取')
    const { page, pageSize, keyword } = config.params
    const status = revision, reject = failRead, gate = gates.shift()
    reads.push({ keyword, page, signal: config.signal })
    // A delayed adapter can still resolve after cancellation. The result must not become current.
    if (gate) await gate.promise
    if (reject) throw fail()
    const start = (page - 1) * pageSize
    const list = Array.from({ length: Math.min(total - start, pageSize) }, (_, i) => ({ id: start + i + 1, status }))
    return ok({ list, pagination: { total, page, pageSize } })
  }
})
afterEach(async () => {
  await act(async () => root.unmount())
  client.clear()
  api.defaults.adapter = original
  vi.unstubAllGlobals()
  expect(client.getQueryCache().hasListeners()).toBe(false)
})

test.each(['postFirst', 'readFirst', 'overlap'])('提交和首次读取的先后顺序 %s，重开只见新状态', async mode => {
  await draw('closed')
  if (mode === 'postFirst') await act(async () => { await confirm() })
  const release = hold()
  await draw('visible', true)
  expect(reads).toHaveLength(1)
  if (mode === 'readFirst') { release(); await settle(); expect(visibleRows()).toEqual(['1/1', '1/1']) }
  if (mode !== 'postFirst') await act(async () => { await confirm() })
  release(); await settle()
  expect(visibleRows()).toEqual(['2/1', '2/1'])
  await draw('closed'); await draw('visible'); await settle()
  expect(host.textContent).toBe('2/1')
  expect(reads).toHaveLength(mode === 'postFirst' ? 1 : 2)
  expect(current()).toMatchObject({ isInvalidated: false, fetchStatus: 'idle', status: 'success' })
  expect(client.getQueryCache().hasListeners()).toBe(false)
  expect(toast.error).not.toHaveBeenCalled()
})

test.each(['hidden', 'closed', 'changed'] as const)('%s 后旧词的独占请求不发后续批次，回来能完整读取', async mode => {
  total = 401
  const release = hold()
  await draw('visible')
  await draw(mode)
  release(); await settle()
  expect(reads.filter(r => !r.keyword).map(r => r.page)).toEqual([1])
  expect(reads[0].signal?.aborted).toBe(true)
  expect(client.getQueryData(key())).toBeUndefined()
  if (mode === 'changed') expect(reads.filter(r => r.keyword === 'B').map(r => r.page)).toEqual([1, 2, 3])
  await draw('visible'); await settle()
  expect(host.textContent).toBe('1/401')
  expect(reads.filter(r => !r.keyword).map(r => r.page)).toEqual([1, 1, 2, 3])
  expect(toast.error).not.toHaveBeenCalled()
})

test('同一查询仍有可见订阅者时续批不中断，另一窗口恢复时不重复读取', async () => {
  total = 401
  const release = hold()
  await draw('visible', true); await draw('hidden', true)
  expect(client.getQueryCache().find({ queryKey: key() })?.getObserversCount()).toBe(1)
  expect(reads[0].signal?.aborted).toBe(false)
  release(); await settle(); await draw('visible', true); await settle()
  expect(visibleRows()).toEqual(['1/401', '1/401'])
  expect(reads.map(r => r.page)).toEqual([1, 2, 3])
})

test('隐藏时空缓存先被标记，显示后连续两次直接失效，只有最新请求可入缓存', async () => {
  await draw('hidden')
  await act(async () => { await invalidate() })
  expect(reads).toHaveLength(0)
  const old = hold(), middle = hold()
  await draw('visible', true)
  revision = 2
  await act(async () => { void invalidate() })
  revision = 3
  await act(async () => { void invalidate() })
  middle(); old(); await settle()
  expect(reads).toHaveLength(3)
  expect(visibleRows()).toEqual(['3/1', '3/1'])
  expect(client.getQueryCache().hasListeners()).toBe(false)
})

test('提交被拒、无关详情失效时，尚可用的首读不会被替换', async () => {
  const release = hold()
  await draw('visible')
  rejectSubmit = true
  await act(async () => {
    await expect(confirm()).rejects.toBeDefined()
    await client.invalidateQueries({ queryKey: ['purchase', 9] })
  })
  release(); await settle()
  expect(reads).toHaveLength(1)
  expect(host.textContent).toBe('1/1')
})

test('首读失败后能重新核对，重读中再失效不会恢复迟到结果', async () => {
  failRead = true
  await draw('visible'); await settle()
  expect(host.textContent).toBe('失败')
  expect(client.getQueryCache().hasListeners()).toBe(false)
  failRead = false
  const release = hold()
  await act(async () => { void invalidate() })
  revision = 2
  await act(async () => { void invalidate() })
  release(); await settle()
  expect(host.textContent).toBe('2/1')
  expect(reads).toHaveLength(3)
  expect(client.getQueryCache().hasListeners()).toBe(false)
})

test('已有结果刷新失败时保留原列表和失败状态，主动重读仅一次', async () => {
  await draw('visible'); await settle()
  failRead = true
  await act(async () => { await invalidate() })
  expect(current()).toMatchObject({ status: 'error', fetchStatus: 'idle', data: { list: [{ status: 1 }] } })
  failRead = false; revision = 2
  await act(async () => { await invalidate() }); await settle()
  expect(host.textContent).toBe('2/1')
  expect(reads).toHaveLength(3)
})

test('已退出读取的适配器仍未返回时及时释放缓存订阅，迟到结果不建缓存', async () => {
  const release = hold()
  await draw('visible'); await draw('closed')
  expect(client.getQueryCache().hasListeners()).toBe(false)
  client.clear()
  release(); await settle()
  expect(client.getQueryData(key())).toBeUndefined()
  expect(reads).toHaveLength(1)
})

test.each([false, true])('首读从回包到入缓存期间失效，新读失败为 %s 时也只保留有效结果', async failed => {
  const unexpected: number[] = []
  // Cross the promise chain on both sides of cache commit without assuming a single precise turn.
  for (let turns = 0; turns <= 24; turns++) {
    failRead = false
    revision = 1
    const release = hold()
    await draw('visible')
    const first = reads.length
    let prior: unknown
    await act(async () => {
      release()
      for (let i = 0; i < turns; i++) await Promise.resolve()
      prior = current()?.data
      revision = 2
      failRead = failed
      await invalidate()
    })
    const final = current()
    const correct = failed ? final?.status === 'error' && final.data === prior
      : final?.status === 'success' && final.data?.list[0]?.status === 2
    if (!correct || reads.length !== first + 1) unexpected.push(turns)
    await draw('closed')
    client.clear()
  }
  expect(unexpected).toEqual([])
})

test('请求失败沿用客户端原始重试预算，两次失败后停止并解除订阅', async () => {
  client.setDefaultOptions({ queries: { retry: 1, retryDelay: 0 } })
  failRead = true
  await draw('visible')
  await settle(); await settle()
  expect(current()).toMatchObject({ status: 'error', fetchStatus: 'idle' })
  expect(reads).toHaveLength(2)
  expect(client.getQueryCache().hasListeners()).toBe(false)
  failRead = false
  revision = 2
  await act(async () => { await invalidate() }); await settle()
  expect(reads).toHaveLength(3)
  expect(visibleRows()).toEqual(['2/1'])
})

test('失效重读尚未完成时旧读先回来，不展示过时状态，也不丢失共享观察者', async () => {
  const old = hold(), latest = hold()
  await draw('visible', true)
  revision = 2
  await act(async () => { void invalidate() })
  old(); await settle()
  expect(current()?.data).toBeUndefined()
  expect(client.getQueryCache().find({ queryKey: key() })?.getObserversCount()).toBe(2)
  expect(visibleRows()).toEqual(['读取中', '读取中'])
  latest(); await settle()
  expect(visibleRows()).toEqual(['2/1', '2/1'])
  expect(reads).toHaveLength(2)
})

test('隐藏时取消独占的新读，恢复后只读新版本，旧读迟到不影响新请求', async () => {
  const old = hold(), interrupted = hold(), latest = hold()
  await draw('visible')
  revision = 2
  await act(async () => { void invalidate() })
  await draw('hidden')
  expect(client.getQueryCache().hasListeners()).toBe(false)
  revision = 3
  await draw('visible')
  old(); interrupted(); await settle()
  expect(current()?.data).toBeUndefined()
  expect(visibleRows()).toEqual(['读取中'])
  latest(); await settle()
  expect(visibleRows()).toEqual(['3/1'])
  expect(reads).toHaveLength(3)
  expect(toast.error).not.toHaveBeenCalled()
})
