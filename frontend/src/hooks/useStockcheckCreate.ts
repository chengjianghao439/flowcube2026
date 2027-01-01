import { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { getOperationRequestStatusApi } from '@/api/operation-requests'
import { createCheckApi } from '@/api/stockcheck'
import { useAuthStore } from '@/store/authStore'
import { hasPermission } from '@/lib/permissions'
import { PERMISSIONS } from '@/lib/permission-codes'
import { createRequestKey } from '@/lib/requestKey'
import {
  assertTerminalReadyForPost, cancelUnsentTerminalSlot, compactTerminalAt, completeTerminalSlot, matchingCompactTerminal, reserveTerminalSlot,
  type TerminalReservation,
} from '@/lib/criticalTerminalStorage'
import {
  CHECK_REQUEST_PREFIX, checkFingerprint, confirmedCheck, definitiveRejection, pendingKey, readCheck, stockcheckChanged,
  terminalKey, withinRetryWindow, type PendingCheck,
} from '@/lib/stockcheckCreate'
import type { CreateCheckParams, CreatedStockcheck } from '@/types/stockcheck'
import { useInvalidate } from './useInvalidate'
import {
  captureInboundEditOwner, inboundEditConfig, inboundEditOwnerCurrent, inboundEditRevision, subscribeInboundEdit,
} from './useInboundTaskEditRecovery'

const listeners = new Set<() => void>()
let revision = 0
function notify() { revision++; listeners.forEach(fn => fn()) }
function subscribe(fn: () => void) {
  listeners.add(fn)
  const unsubscribe = subscribeInboundEdit(fn)
  const changed = (e: StorageEvent) => { if (e.key === null || e.key.startsWith(CHECK_REQUEST_PREFIX)) notify() }
  window.addEventListener('storage', changed)
  return () => { listeners.delete(fn); unsubscribe(); window.removeEventListener('storage', changed) }
}
const snapshot = () => revision + ':' + inboundEditRevision()
function permitted(write: boolean) {
  const { token, user } = useAuthStore.getState()
  return !!token && hasPermission(user?.permissions, write ? PERMISSIONS.STOCKCHECK_CREATE
    : [PERMISSIONS.STOCKCHECK_VIEW, PERMISSIONS.STOCKCHECK_CREATE], user?.roleId)
}
const unknown = () => Error('下发结果待确认，请先查询原单，暂勿另发任务')
const identity = (r: PendingCheck) => JSON.stringify(r)
type Warehouse = { id: number }
type Probe = { record: string; epoch: number; message: string; retry: boolean }

export function useStockcheckCreate(requestKey: { current: string }, warehouses: readonly Warehouse[] = []) {
  const version = useSyncExternalStore(subscribe, snapshot)
  const owner = useMemo(() => ({ ...captureInboundEditOwner(), version }), [version])
  const invalidate = useInvalidate()
  const visible = useRef(warehouses)
  useLayoutEffect(() => {
    visible.current = warehouses
    return () => { visible.current = [] }
  }, [warehouses])
  const flight = useRef(false)
  const [isPending, setBusy] = useState(false)
  const [receipt, setReceipt] = useState<{ epoch: number; data: CreatedStockcheck } | null>(null)
  const confirmed = receipt?.epoch === owner.epoch && warehouses.some(w => w.id === receipt.data.warehouseId) ? receipt.data : undefined
  const [probe, setProbe] = useState<Probe | null>(null)
  // 仅在会话、仓库或存储变更时读取本机记录，避免每次编辑和列表刷新遍历仓库。
  const stored = useMemo(() => {
    const records: PendingCheck[] = []
    const invalid: number[] = []
    if (owner.userId && permitted(false)) {
      for (const wh of warehouses) {
        try {
          const r = readCheck(owner, wh.id)
          if (r) records.push(r)
        } catch { invalid.push(wh.id) }
      }
    }
    return { records, invalid, keys: new Set(records.map(r => r.requestKey)) }
  }, [owner, warehouses])
  const pending = stored.records
  const unreadable = new Set(stored.invalid)
  const observed = useRef(new Map<string, PendingCheck>())
  useLayoutEffect(() => {
    for (const r of pending) observed.current.set(pendingKey(r, r.body.warehouseId), r)
    for (const [key, prior] of observed.current) {
      if (key !== pendingKey(owner, prior.body.warehouseId) || !permitted(false)) {
        observed.current.delete(key)
      } else if (!stored.keys.has(prior.requestKey)) {
        try {
          const state = compactTerminalAt(terminalKey(prior))?.state
          if (state === 'success' || state === 'failed') observed.current.delete(key)
        } catch { /* 保留原身份，继续阻止另发。 */ }
      }
    }
  }, [owner, pending, stored.keys])
  for (const r of observed.current.values()) {
    if (r.userId !== owner.userId || r.baseURL !== owner.baseURL || stored.keys.has(r.requestKey)) continue
    try {
      const state = compactTerminalAt(terminalKey(r))?.state
      if (state === 'success' || state === 'failed') continue
    } catch { /* 损坏的凭据不能证明原单已经确认。 */ }
    unreadable.add(r.body.warehouseId)
  }

  function current(warehouseId: number, write: boolean) {
    if (!owner.userId || !inboundEditOwnerCurrent(owner) || !permitted(write) || !visible.current.some(w => w.id === warehouseId)) {
      throw Error('账号、服务器或仓库权限已变化，请返回原账号和仓库核对')
    }
    return owner.userId
  }
  function capture(r: PendingCheck, write = false) {
    current(r.body.warehouseId, write)
    if (owner.userId !== r.userId || owner.baseURL !== r.baseURL || JSON.stringify(readCheck(owner, r.body.warehouseId)) !== identity(r)) {
      throw stockcheckChanged()
    }
  }
  async function exclusive<T>(id: number, write: boolean, action: () => Promise<T>) {
    current(id, write)
    if (flight.current) throw Error('正在核对盘点下发，请勿重复操作')
    if (!navigator.locks?.request) throw Error('此客户端无法安全保存盘点下发内容，本次未发送')
    flight.current = true
    setBusy(true)
    setProbe(null)
    setReceipt(null)
    try {
      return await navigator.locks.request(pendingKey(owner, id), { ifAvailable: true }, async lock => {
        if (!lock) throw Error('其他窗口正在下发或核对本仓盘点，请稍候')
        current(id, write)
        return action()
      })
    } finally {
      flight.current = false
      setBusy(false)
      notify()
    }
  }

  async function finish(r: PendingCheck, result: CreatedStockcheck | 'failed') {
    capture(r)
    await completeTerminalSlot(terminalKey(r), r, result === 'failed' ? 'failed' : 'success')
    capture(r)
    localStorage.removeItem(pendingKey(owner, r.body.warehouseId))
    if (requestKey.current === r.requestKey) requestKey.current = createRequestKey('stockcheck.create')
    if (result !== 'failed') {
      setReceipt({ epoch: owner.epoch, data: result })
      invalidate('stockcheck_action')
    }
  }
  async function send(r: PendingCheck, slot: TerminalReservation, first: boolean) {
    capture(r, true)
    assertTerminalReadyForPost(terminalKey(r), r, slot)
    let data
    try {
      data = await createCheckApi(r.body, r.requestKey, inboundEditConfig(owner))
    } catch (err) {
      if (first && definitiveRejection(err)) {
        await finish(r, 'failed')
        throw err
      }
      throw unknown()
    }
    if (!confirmedCheck(data, r)) throw unknown()
    await finish(r, data)
    return data
  }
  function mutateAsync(input: CreateCheckParams) {
    const body: CreateCheckParams = JSON.parse(JSON.stringify(input))
    const { warehouseId } = body
    const key = pendingKey(owner, warehouseId)
    const original = requestKey.current
    return exclusive(warehouseId, true, async () => {
      if (unreadable.has(warehouseId) || readCheck(owner, warehouseId)) throw unknown()
      const fingerprint = await checkFingerprint(body)
      const r = { userId: current(warehouseId, true), baseURL: owner.baseURL, createdAt: Date.now(), requestKey: original, body, fingerprint }
      const slot = await reserveTerminalSlot(terminalKey(r), r)
      try {
        current(warehouseId, true)
        if (readCheck(owner, warehouseId) || requestKey.current !== original) throw stockcheckChanged()
        localStorage.setItem(key, identity(r))
        capture(r, true)
      } catch (err) {
        if (localStorage.getItem(key) === null) await cancelUnsentTerminalSlot(terminalKey(r), r)
        throw err
      }
      requestKey.current = createRequestKey('stockcheck.create')
      return send(r, slot, true)
    })
  }

  const matches = (r: PendingCheck) => probe?.epoch === owner.epoch && probe.record === identity(r)
  const canRetry = (r: PendingCheck) => matches(r) && !!probe?.retry && permitted(true) && withinRetryWindow(r)
  async function check(r: PendingCheck, retry: boolean) {
    if (retry && !canRetry(r)) throw Error('请先查询原下发结果')
    return exclusive(r.body.warehouseId, retry, async () => {
      capture(r)
      const marker = await matchingCompactTerminal(terminalKey(r), r)
      if (await checkFingerprint(r.body) !== r.fingerprint) throw stockcheckChanged()
      capture(r)
      if (marker?.state === 'failed') {
        await finish(r, 'failed')
        throw Error('已确认未下发，可修改后重新下发')
      }
      const result = await getOperationRequestStatusApi(r.requestKey, 'stockcheck.create', {
        ...inboundEditConfig(owner), params: { warehouseId: r.body.warehouseId, requestFingerprint: r.fingerprint },
      })
      capture(r)
      if (result?.status === 'success') {
        if (result.resourceType !== 'stockcheck' || !confirmedCheck(result.data, r) || result.resourceId !== result.data.id) throw unknown()
        await finish(r, result.data)
        return result.data
      }
      const missing = result?.status === 'not_found' && result.stockcheckCreateVersion === 2 && result.data === null
        && result.resourceType == null && result.resourceId == null && marker?.state === 'reserved'
      if (missing && retry) return send(r, await reserveTerminalSlot(terminalKey(r), r, true), false)
      const safe = missing && withinRetryWindow(r) && permitted(true)
      const message = safe ? '尚未查到提交结果。请先核对任务列表，再按原内容重试。'
        : result?.status === 'pending' ? '服务器正在处理，请稍后再查。' : '尚不能确认结果，请核对任务列表或联系管理员，暂勿再次下发。'
      setProbe({ record: identity(r), epoch: owner.epoch, retry: safe, message })
      return null
    })
  }
  return {
    isPending, mutateAsync, pending, confirmed, unreadable, canRetry, ownerVersion: owner.epoch,
    refresh: () => invalidate('stockcheck_action'), messageFor: (r: PendingCheck) => matches(r) ? probe?.message : undefined,
    query: (r: PendingCheck) => check(r, false), retry: (r: PendingCheck) => check(r, true),
  }
}
