// @vitest-environment jsdom
import { act, useRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { webcrypto, createHash } from 'node:crypto'
import { useCreateCheck } from './useStockCheck'
import { useAuthStore } from '@/store/authStore'
import { setApiClientBaseURL } from '@/api/client'
import type { User } from '@/types'
import type { CreateCheckParams } from '@/types/stockcheck'

const api = vi.hoisted(() => ({ post: vi.fn(), receipt: vi.fn(), invalidate: vi.fn() }))
vi.mock('@/api/stockcheck', async original => ({ ...await original<typeof import('@/api/stockcheck')>(), createCheckApi: api.post }))
vi.mock('@/api/operation-requests', () => ({ getOperationRequestStatusApi: api.receipt }))
vi.mock('@/hooks/useInvalidate', () => ({ useInvalidate: () => api.invalidate }))

const prefix = 'flowcube-stockcheck-create-v1:'
const issueKey = 'stockcheck.create-2000000000000-abcdefghij'
const base = { warehouseId: 2, warehouseName: '合成仓', remark: '抽查原批次' }
const abc = { ...base, checkType: 2, scopeType: 'abc', scopeValue: 'B', productIds: [88, 6, 42] } as const
const batch = (): CreateCheckParams => ({ ...abc, productIds: [...abc.productIds] })
const byBin = { ...base, checkType: 2 as const, scopeType: 'location' as const, locationIds: [7, 3] }
function proof(body: CreateCheckParams) {
  const canonical = {
    checkType: body.checkType ?? 1, locationIds: body.locationIds ?? null, productIds: body.productIds ?? null,
    remark: body.remark || null, scopeType: body.scopeType ?? null, scopeValue: body.scopeValue ?? null,
    sourceType: body.scopeType === 'abc' ? 'cycle' : 'manual', status: 1, warehouseId: body.warehouseId,
  }
  return { id: 9, checkNo: 'PD-9', status: 1, warehouseId: body.warehouseId,
    requestFingerprint: createHash('sha256').update(JSON.stringify(canonical)).digest('hex') }
}
function found(body = batch()) {
  return { status: 'success', resourceType: 'stockcheck', resourceId: 9, data: proof(body), stockcheckCreateVersion: 2 }
}
const absent = { status: 'not_found', data: null, stockcheckCreateVersion: 2 }
const login = (id = 1, roleId = 1, permissions: string[] = []) => useAuthStore.getState().login('synthetic', null, { id, roleId, permissions } as User)
let root: Root, host: HTMLDivElement, op: ReturnType<typeof useCreateCheck>, query: QueryClient
const active = [{ id: 2 }, { id: 3 }]
function Probe({ warehouses = active }: { warehouses?: { id: number }[] }) {
  op = useCreateCheck(useRef(issueKey), warehouses)
  return null
}
async function render(warehouses = active) {
  await act(async () => root.render(<QueryClientProvider client={query}><Probe warehouses={warehouses} /></QueryClientProvider>))
}
async function mount() {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await render()
}
async function unmount() { await act(async () => root.unmount()); host.remove() }
beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  vi.stubGlobal('crypto', webcrypto)
  Object.defineProperty(navigator, 'locks', { value: { request: async (_name: string, options: unknown, fn?: (lock: object) => unknown) => (typeof options === 'function' ? options : fn!)({}) }, configurable: true })
  localStorage.clear()
  vi.resetAllMocks()
  setApiClientBaseURL('/api')
  login()
  query = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
  await mount()
})
afterEach(async () => {
  await unmount()
  query.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  useAuthStore.getState().logout()
  setApiClientBaseURL('/api')
})
async function reject(run: () => Promise<unknown>) {
  await act(async () => { await expect(run()).rejects.toBeInstanceOf(Error) })
}
async function first(error: Error = Object.assign(Error('合成中断'), { status: 503 })) {
  api.post.mockRejectedValueOnce(error)
  await reject(() => op.mutateAsync(batch()))
  expect(op.pending).toHaveLength(1)
  return op.pending[0]
}
const requestStorage = () => Object.keys(localStorage).find(k => k.startsWith(prefix + 'request:'))!

test.each([base, batch(), byBin])('全盘、分档和按库位的规范内容均与服务端一致，第 %# 组', async body => {
  const ack = proof(body)
  api.post.mockResolvedValueOnce(ack)
  await act(async () => { expect(await op.mutateAsync(body)).toEqual(ack) })
  expect(api.post).toHaveBeenCalledExactlyOnceWith(body, issueKey, expect.objectContaining({
    automaticReplay: false, _erpApiFallbackTried: true, skipGlobalError: true, _authSessionGeneration: expect.any(Number),
  }))
  expect(api.invalidate).toHaveBeenCalledExactlyOnceWith('stockcheck_action')
  expect(requestStorage()).toBeUndefined()
  expect(op.pending).toEqual([])
})

test('断网刷新保留原键和原候选，改变内容不能发第二笔，只查询即可确认原单', async () => {
  const original = await first()
  expect(original.body).toEqual(batch())
  expect(localStorage.getItem(requestStorage())).not.toContain('synthetic')
  await unmount()
  await mount()
  expect(op.pending).toEqual([original])
  await reject(() => op.mutateAsync(byBin))
  expect(api.receipt).not.toHaveBeenCalled()
  api.receipt.mockResolvedValueOnce(found())
  await act(async () => { expect(await op.query(original)).toEqual(proof(batch())) })
  expect(api.receipt).toHaveBeenCalledExactlyOnceWith(issueKey, 'stockcheck.create', expect.objectContaining({
    automaticReplay: false, params: { warehouseId: 2, requestFingerprint: proof(batch()).requestFingerprint },
  }))
  expect(api.post).toHaveBeenCalledTimes(1)
  expect(op.pending).toEqual([])
  expect(api.invalidate).toHaveBeenCalledTimes(1)
})

test('只有明确核对新版无记录后才允许手动重试，再查一次，原键原文不重新选品', async () => {
  const r = await first()
  await reject(() => op.retry(r))
  api.receipt.mockResolvedValue(absent)
  await act(async () => { expect(await op.query(r)).toBeNull() })
  expect(op.canRetry(r)).toBe(true)
  expect(api.post).toHaveBeenCalledTimes(1)
  api.post.mockResolvedValueOnce(proof(batch()))
  await act(async () => { expect(await op.retry(r)).toEqual(proof(batch())) })
  expect(api.post).toHaveBeenCalledTimes(2)
  expect(api.post.mock.calls[1]).toEqual(api.post.mock.calls[0])
  expect(api.receipt).toHaveBeenCalledTimes(2)
  expect(op.pending).toHaveLength(0)
})

test('第二次查到已落库直接认领，绝不补发', async () => {
  const r = await first()
  api.receipt.mockResolvedValueOnce(absent).mockResolvedValueOnce(found())
  await act(async () => { await op.query(r) })
  await act(async () => { expect(await op.retry(r)).toEqual(proof(batch())) })
  expect(api.post).toHaveBeenCalledTimes(1)
  await reject(() => op.retry(r))
  expect(api.invalidate).toHaveBeenCalledTimes(1)
})

test.each([
  { status: 'not_found', data: null }, { ...absent, data: proof(batch()) }, { ...absent, resourceId: 9 },
  { status: 'pending' }, { status: 'failed' }, { ...found(), resourceType: 'transfer' }, { ...found(), resourceId: 10 },
  { ...found(), data: { ...proof(batch()), status: 0 } }, { ...found(), data: { ...proof(batch()), warehouseId: 3 } },
  { ...found(), data: { ...proof(batch()), checkNo: ' ' } }, { ...found(), data: proof(base) },
])('旧服务、未决或错绑回执 %# 只允许继续核对', async answer => {
  const r = await first()
  api.receipt.mockResolvedValueOnce(absent).mockResolvedValueOnce(answer)
  await act(async () => { await op.query(r) })
  await act(async () => { await op.retry(r).catch(() => {}) })
  expect(op.canRetry(r)).toBe(false)
  expect(op.pending).toEqual([r])
  expect(api.invalidate).not.toHaveBeenCalled()
  expect(api.post).toHaveBeenCalledTimes(1)
})

test.each([undefined, { id: 9 }, proof(byBin)])('创建直接返回不完整或错绑回执 %# 时不当成功', async response => {
  api.post.mockResolvedValueOnce(response)
  await reject(() => op.mutateAsync(batch()))
  expect(api.invalidate).not.toHaveBeenCalled()
  expect(op.pending).toHaveLength(1)
})

test.each([['REQUEST_IN_PROGRESS', 409], ['REQUEST_BODY_CONFLICT', 409], ['STOCKCHECK_CREATE_RECEIPT_INVALID', 409], ['', 408], ['', 429]] as const)(
  '结果不能确定时保留原内容 %s %s', async (code, status) => {
    await first(Object.assign(Error('合成未决'), { status, code }))
    expect(api.invalidate).not.toHaveBeenCalled()
  })

test('首次明确拒绝可以修正，同一表单不能因换内容复用旧键', async () => {
  api.post.mockRejectedValueOnce(Object.assign(Error('候选已变'), { status: 409, code: 'STOCKCHECK_CANDIDATES_CHANGED' }))
  await reject(() => op.mutateAsync(batch()))
  expect(op.pending).toHaveLength(0)
  api.post.mockResolvedValueOnce(proof(base))
  await act(async () => { await op.mutateAsync(base) })
  expect(api.post.mock.calls[1][1]).not.toEqual(issueKey)
})

test('原结果超出保留期只查询，不重试，查到匹配成功仍可收口', async () => {
  const r = await first()
  vi.spyOn(Date, 'now').mockReturnValue(r.createdAt + 7 * 86400000 - 120000)
  api.receipt.mockResolvedValueOnce(absent).mockResolvedValueOnce(found())
  await act(async () => { await op.query(r) })
  expect(op.canRetry(r)).toBe(false)
  await reject(() => op.retry(r))
  await act(async () => { expect(await op.query(r)).toEqual(proof(batch())) })
  expect(api.post).toHaveBeenCalledTimes(1)
})

test('移出本仓、换账号、撤权、换服务器均不允许旧闭包再查再发', async () => {
  const r = await first()
  const previous = op
  await render([{ id: 3 }])
  expect(op.pending).toEqual([])
  await reject(() => previous.query(r))
  await render()
  expect(op.pending).toEqual([r])
  await act(async () => { login(2) })
  expect(op.pending).toEqual([])
  await reject(() => previous.mutateAsync(base))
  await act(async () => { login(1, 20) })
  expect(op.pending).toEqual([])
  await reject(() => op.query(r))
  await act(async () => { login() })
  expect(op.pending).toEqual([r])
  await act(async () => { setApiClientBaseURL('http://127.0.0.1:12355/api') })
  expect(op.pending).toEqual([])
  await reject(() => op.query(r))
  expect(api.post).toHaveBeenCalledTimes(1)
  expect(api.receipt).not.toHaveBeenCalled()
})

test('仅保留查看权限可确认，但查无记录不能补发', async () => {
  const r = await first()
  await act(async () => { login(1, 20, ['stockcheck.view']) })
  expect(op.pending).toHaveLength(1)
  api.receipt.mockResolvedValueOnce(absent)
  await act(async () => { await op.query(r) })
  expect(op.canRetry(r)).toBe(false)
  await reject(() => op.retry(r))
  expect(api.post).toHaveBeenCalledTimes(1)
})

test('核对过程中切换会话，不清除原记录，不提示成功', async () => {
  const r = await first()
  api.receipt.mockImplementationOnce(async () => { login(2); return found() })
  await reject(() => op.query(r))
  expect(api.invalidate).not.toHaveBeenCalled()
  await act(async () => { login() })
  expect(op.pending).toEqual([r])
})

test('本仓未决不拦其他仓，查询前原内容被替换即停止', async () => {
  const r = await first()
  const other = { ...base, warehouseId: 3 }
  api.post.mockResolvedValueOnce(proof(other))
  await act(async () => { expect(await op.mutateAsync(other)).toEqual(proof(other)) })
  const key = requestStorage()
  const altered = { ...r, body: byBin, fingerprint: proof(byBin).requestFingerprint }
  localStorage.setItem(key, JSON.stringify(altered))
  await reject(() => op.query(r))
  await reject(() => op.query(altered))
  expect(api.receipt).not.toHaveBeenCalled()
  expect(api.post).toHaveBeenCalledTimes(2)
})

test('本地保留失败、跨页竞争或缺少互斥能力时不得发出首次下发', async () => {
  const save = Storage.prototype.setItem
  const rejectSave = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function(this: Storage, key, value) {
    if (key.startsWith(prefix + 'request:')) throw Error('空间不足')
    return save.call(this, key, value)
  })
  await reject(() => op.mutateAsync(batch()))
  expect(Object.keys(localStorage).some(k => k.startsWith(prefix))).toBe(false)
  rejectSave.mockRestore()
  Object.defineProperty(navigator, 'locks', { configurable: true, value: { request: (_n: string, _o: unknown, fn: (lock: null) => unknown) => fn(null) } })
  await reject(() => op.mutateAsync(batch()))
  Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined })
  await reject(() => op.mutateAsync(batch()))
  expect(api.post).not.toHaveBeenCalled()
})

test('同一帧重复提交最多发一次，旧副本不能越过已确认记录', async () => {
  const r = await first()
  const key = requestStorage()
  const raw = localStorage.getItem(key)!
  api.receipt.mockResolvedValue(found())
  await act(async () => { await op.query(r) })
  localStorage.setItem(key, raw)
  await reject(() => op.retry(r))
  await act(async () => { await op.query(r) })
  expect(requestStorage()).toBeUndefined()
  api.post.mockResolvedValue(proof(base))
  await act(async () => {
    const attempts = await Promise.allSettled([op.mutateAsync(base), op.mutateAsync(base)])
    expect(attempts.filter(s => s.status === 'fulfilled')).toHaveLength(1)
  })
  expect(api.post).toHaveBeenCalledTimes(2)
})

test('另一窗口只移除未决内容却未确认，原页面不允许另发或把本地丢失解释成已下发', async () => {
  const r = await first()
  const key = requestStorage()
  await act(async () => {
    localStorage.removeItem(key)
    window.dispatchEvent(new StorageEvent('storage', { key, newValue: null }))
  })
  expect(op.unreadable.has(2)).toBe(true)
  await reject(() => op.mutateAsync(base))
  await reject(() => op.retry(r))
  expect(api.post).toHaveBeenCalledTimes(1)
  expect(api.invalidate).not.toHaveBeenCalled()
})

test('查无后再次核对超时或第二次下发被拒绝，无法证明首次未执行，继续保留原键', async () => {
  const r = await first()
  api.receipt.mockResolvedValue(absent)
  await act(async () => { await op.query(r) })
  api.receipt.mockRejectedValueOnce(Error('合成超时'))
  await reject(() => op.retry(r))
  expect(op.canRetry(r)).toBe(false)
  expect(api.post).toHaveBeenCalledTimes(1)
  await act(async () => { await op.query(r) })
  api.post.mockRejectedValueOnce(Object.assign(Error('候选已变'), { status: 409, code: 'STOCKCHECK_CANDIDATES_CHANGED' }))
  await reject(() => op.retry(r))
  expect(api.post).toHaveBeenCalledTimes(2)
  expect(op.pending).toEqual([r])
  expect(op.canRetry(r)).toBe(false)
  expect(api.invalidate).not.toHaveBeenCalled()
})
