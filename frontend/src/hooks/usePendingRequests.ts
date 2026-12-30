import { useCallback, useMemo, useSyncExternalStore } from 'react'
import { useAuthStore } from '@/store/authStore'
import { getApiClientBaseRevision, subscribeApiClientBaseURL } from '@/api/client'
import { currentApiEndpoint } from '@/lib/apiEndpoint'
import { isInitAction, readInitWork } from '@/lib/pdaStockInitRecovery'
import { outboundTarget, readOutboundBody } from '@/lib/pdaMiscOutboundRecovery'
import { isShortageAction, readShortageBody } from '@/lib/pdaShortageRecovery'

import { clearPendingSessionStorage, discardUnclaimedRequest, memoryUnclaimedRequests, readPendingStorage, saveOwnedPending, readOwnedCriticalPending, saveOwnedCriticalPending, removeOwnedCriticalPending, retainCriticalTerminal, readCriticalTerminal } from '@/lib/pendingRequestStorage'

export interface PendingRequestRecord {
  requestKey: string
  action: string
  requestAction?: string
  label: string
  createdAt: string
  metadata?: Record<string, unknown>
  unverifiedOwner?: boolean
  endpoint?: string
  deviceCode?: string | null
  deviceWarehouseId?: number | null
  requestFingerprint?: string
}

// 一个页面进程只维护一份回执；组件卸载不清内存，存储不可用时仍保留阻断。
const EMPTY: PendingRequestRecord[] = []
let records = EMPTY
let loaded = false
let staleStorage = false
let storageError: string | null = null
const invalidEndpoints = new Set<string>()
const belongsToEndpoint = (record: PendingRequestRecord, endpoint: string) => !record.endpoint || record.endpoint === endpoint
const invalidBindingMessage = '原作业记录内容或单据定位不一致，请保留记录并核对'
const listeners = new Set<() => void>()
const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
const emit = () => listeners.forEach(listener => listener())
if (typeof window !== 'undefined') window.addEventListener('storage', event => {
  if (event.key == null || event.key.startsWith('pda_owned_request_v3:') || event.key.startsWith('pda_owned_terminal_v3:')) { loaded = false; emit() }
})

// 盘盈建标和两种扫码都更新同一单的实盘数。本地互斥，持久化和服务端仍用各自原 action。
export function pendingClaimAction(action: string) {
  return action.replace(/^stockcheck\.(?:loc-scan|surplus)\.([1-9]\d*)$/, 'stockcheck.scan.$1')
}

export function isLegacyStockcheck(record: PendingRequestRecord) {
  // v3 记录必须有 endpoint。换仓、换设备、失票都不能把它降级成可人工清除的旧记录。
  return !record.endpoint && /^stockcheck\.(scan|loc-scan)\.[1-9]\d*$/.test(record.action)
}

// 同一条历史记录跨页面共用短码，避免按列表顺序认错。仅供人眼比对，清除仍严格核对原记录。
export function legacyStockcheckCode(record: PendingRequestRecord) {
  const identity = JSON.stringify([record.unverifiedOwner, record.action, record.requestKey])
  let hash = 0x811c9dc5
  for (let i = 0; i < identity.length; i++) hash = Math.imul(hash ^ identity.charCodeAt(i), 0x01000193)
  return (hash >>> 0).toString(16).toUpperCase().padStart(8, '0')
}

function isRecord(value: unknown): value is PendingRequestRecord {
  if (!value || typeof value !== 'object') return false
  const item = value as Partial<PendingRequestRecord>
  return typeof item.action === 'string' && typeof item.requestKey === 'string'
    && typeof item.label === 'string' && typeof item.createdAt === 'string'
}
function validOwnedBinding(item: PendingRequestRecord) {
  if (!item.endpoint || typeof item.requestAction !== 'string') return false
  if (isShortageAction(item.action)) return !!readShortageBody(item)
  if (isInitAction(item.action)) return !!readInitWork(item)
  if (outboundTarget(item.action)) return !!readOutboundBody(item)
  const receive = /^inbound\.receive\.([1-9]\d*)$/.exec(item.action)
  if (receive) return item.metadata?.taskId === Number(receive[1]) && [item.action, 'inbound.receive'].includes(item.requestAction)
  const count = /^stockcheck\.(scan|loc-scan|surplus)\.([1-9]\d*)$/.exec(item.action)
  if (count) {
    const targetId = count[1] === 'loc-scan' ? item.metadata?.locationId : item.metadata?.itemId
    if (count[1] === 'surplus') {
      const body = item.metadata?.requestBody as { locationId?: unknown; qty?: unknown } | undefined
      if (item.requestAction !== item.action || !item.requestFingerprint || !Number.isSafeInteger(body?.locationId)
        || Number(body?.locationId) <= 0 || !Number.isFinite(body?.qty) || Number(body?.qty) <= 0) return false
    }
    return item.metadata?.checkId === Number(count[2]) && Number.isSafeInteger(targetId) && Number(targetId) > 0
      && [item.action, `stockcheck.${count[1]}`].includes(item.requestAction)
  }
  return true
}

function unclaimedRecords(): PendingRequestRecord[] {
  return memoryUnclaimedRequests().map(item => ({ ...item, label: '历史操作', createdAt: '', unverifiedOwner: true }))
}
function savePendingRequests() {
  const { user, token } = useAuthStore.getState()
  if (!user || !token) return
  try {
    saveOwnedPending(user.id, records.filter(item => !item.unverifiedOwner && !item.endpoint))
    staleStorage = false
  } catch { /* 持久化失败不撤销内存回执，仍须确认业务结果。 */ }
}
function getSnapshot(): PendingRequestRecord[] {
  if (loaded) return records
  const { user, token } = useAuthStore.getState()
  loaded = true
  records = EMPTY
  storageError = null
  invalidEndpoints.clear()
  if (!user || !token) return records
  try {
    const { stored } = readPendingStorage()
    const doc = stored as { version?: number; userId?: number; records?: unknown } | null
    if (!staleStorage && doc?.version === 2 && doc.userId === user.id && Array.isArray(doc.records)) {
      records = doc.records.filter(isRecord).filter(item => !item.unverifiedOwner)
    }
    const persistent = readOwnedCriticalPending(user.id)
    records = [...records]
    for (const record of persistent) {
      if (isRecord(record) && validOwnedBinding(record)) records.push(record)
      else if (record && typeof record === 'object' && 'endpoint' in record && typeof record.endpoint === 'string' && record.endpoint) invalidEndpoints.add(record.endpoint)
      else throw Error(invalidBindingMessage)
    }
  } catch (e) { storageError = e instanceof Error ? e.message : '原作业记录读取失败，请稍后核对' }
  records = [...unclaimedRecords(), ...records]
  return records
}

useAuthStore.subscribe((next, previous) => {
  if (next.sessionGeneration === previous.sessionGeneration && next.user?.id === previous.user?.id) return
  records = EMPTY
  loaded = false
  // 清理上一会话。首次登录仍允许恢复当前用户的持久化记录。
  if (previous.user || !next.user) {
    staleStorage = !clearPendingSessionStorage()
  }
  emit()
})

export function usePendingRequests() {
  const generation = useAuthStore(state => state.sessionGeneration)
  const userId = useAuthStore(state => state.user?.id)
  const allRecords = useSyncExternalStore(subscribe, getSnapshot, () => EMPTY)
  const endpointRevision = useSyncExternalStore(subscribeApiClientBaseURL, getApiClientBaseRevision, getApiClientBaseRevision)
  const endpoint = currentApiEndpoint()
  const currentRecords = useMemo(() => allRecords.filter(record => belongsToEndpoint(record, endpoint)), [allRecords, endpoint])
  const activeStorageError = storageError || (invalidEndpoints.has(endpoint) ? invalidBindingMessage : null)
  const update = useCallback((transform: (current: PendingRequestRecord[]) => PendingRequestRecord[]) => {
    const auth = useAuthStore.getState()
    // 退出前发起的异步请求不能污染下一次登录。
    if (!auth.token || !auth.user || auth.sessionGeneration !== generation || auth.user.id !== userId || getApiClientBaseRevision() !== endpointRevision) return false
    const current = getSnapshot()
    const next = transform(current)
    if (next === current) return false
    records = next
    savePendingRequests()
    emit()
    return true
  }, [endpointRevision, generation, userId])
  // 检查与插入在共享快照上同步完成，防止同 tick 的两个 hook 都执行关键写入。
  const claimPending = useCallback((record: PendingRequestRecord): boolean => {
    if (!belongsToEndpoint(record, endpoint) || getApiClientBaseRevision() !== endpointRevision) return false
    const claimAction = pendingClaimAction(record.action)
    const sameAction = (item: PendingRequestRecord) => pendingClaimAction(item.action) === claimAction && belongsToEndpoint(item, endpoint)
    if (record.endpoint) {
      const auth = useAuthStore.getState()
      if (!auth.user || auth.sessionGeneration !== generation || auth.user.id !== userId) return false
      if (getSnapshot().some(sameAction)) return false
      if (storageError || invalidEndpoints.has(endpoint)) throw Error(storageError || invalidBindingMessage)
      const stored = readOwnedCriticalPending(auth.user.id)
      if (stored.some(r => isRecord(r) && (r.requestKey === record.requestKey || sameAction(r)))) return false
      saveOwnedCriticalPending(auth.user.id, record)
      const claimed = update(current => current.some(sameAction) ? current : [...current, record])
      if (!claimed) {
        try { removeOwnedCriticalPending(auth.user.id, record.requestKey) } catch { /* ignore */ }
      }
      return claimed
    }
    return update(current => current.some(sameAction) ? current : [...current, record])
  }, [endpoint, endpointRevision, generation, update, userId])
  const addPending = useCallback((record: PendingRequestRecord) => {
    if (!belongsToEndpoint(record, endpoint)) return
    update(current => current.some(item => item.action === record.action && item.unverifiedOwner)
      ? current : [...current.filter(item => item.action !== record.action || !belongsToEndpoint(item, endpoint)), record])
  }, [endpoint, update])
  const isPendingCurrent = useCallback((record: PendingRequestRecord) => {
    const auth = useAuthStore.getState()
    if (!auth.user || auth.user.id !== userId || auth.sessionGeneration !== generation) return false
    if (!belongsToEndpoint(record, endpoint) || getApiClientBaseRevision() !== endpointRevision) return false
    if (!record.endpoint) return getSnapshot().some(item => item.action === record.action && item.requestKey === record.requestKey)
    try {
      const stored = readOwnedCriticalPending(auth.user.id)
      const sameKey = stored.filter(item => isRecord(item) && item.requestKey === record.requestKey)
      if (sameKey.length) return sameKey.length === 1 && JSON.stringify(sameKey[0]) === JSON.stringify(record)
      // A missing old tab copy can only be used for GET; the hook checks the marker's immutable hash.
      return !!readCriticalTerminal(auth.user.id, record)
    } catch { return false }
  }, [endpoint, endpointRevision, generation, userId])
  const removePending = useCallback(async (action: string, requestKey?: string, outcome?: 'success' | 'failed', data?: unknown, original?: PendingRequestRecord) => {
    const sameSession = () => { const auth = useAuthStore.getState(); return auth.user?.id === userId && auth.sessionGeneration === generation && !!auth.token && getApiClientBaseRevision() === endpointRevision }
    if (!sameSession()) return false
    const removed = getSnapshot().filter(item => item.action === action && belongsToEndpoint(item, endpoint) && !item.unverifiedOwner && (!requestKey || item.requestKey === requestKey))
    if (!removed.length && original?.endpoint && original.action === action && original.requestKey === requestKey && isPendingCurrent(original)) removed.push(original)
    for (const r of removed) if (r.endpoint && userId) {
      if (!outcome) throw Error('原作业结果尚未确认，请保留原记录')
      await retainCriticalTerminal(userId, r, outcome, data)
      if (!sameSession() || !isPendingCurrent(r)) return false
      removeOwnedCriticalPending(userId, r.requestKey)
    }
    if (!sameSession()) return false
    update(current => current.filter(item => !removed.some(r => JSON.stringify(r) === JSON.stringify(item))))
    return true
  }, [endpoint, endpointRevision, generation, isPendingCurrent, update, userId])
  const clearAll = useCallback(() => update(current => current.filter(item => item.unverifiedOwner || item.endpoint)), [update])
  const discardUnclaimed = useCallback((action: string, requestKey: string) => {
    update(current => {
      discardUnclaimedRequest(action, requestKey)
      return current.filter(item => !item.unverifiedOwner || item.action !== action || item.requestKey !== requestKey)
    })
  }, [update])
  const discardLegacyStockcheck = useCallback((record: PendingRequestRecord) => {
    const auth = useAuthStore.getState()
    if (!auth.token || !auth.user || auth.sessionGeneration !== generation || auth.user.id !== userId
      || getApiClientBaseRevision() !== endpointRevision || !isLegacyStockcheck(record) || !getSnapshot().includes(record)) return false
    // 只改原存储中选中的一条。不用共享快照整体回写，避免覆盖另一窗口或另一账号的 v2 记录。
    try {
      const { stored, unclaimed, migrated } = readPendingStorage()
      if (!migrated) return false
      if (record.unverifiedOwner) {
        const matches = (item: { action: string; requestKey: string }) => item.action === record.action && item.requestKey === record.requestKey
        if (!unclaimed.some(matches)) return false
        if (!discardUnclaimedRequest(record.action, record.requestKey)) return false
        const next = readPendingStorage()
        if (!next.migrated || next.unclaimed.some(matches)) return false
      } else {
        const doc = stored as { version?: number; userId?: number; records?: unknown } | null
        if (doc?.version !== 2 || doc.userId !== userId || !Array.isArray(doc.records)) return false
        const index = doc.records.findIndex(item => JSON.stringify(item) === JSON.stringify(record))
        if (index < 0) return false
        saveOwnedPending(userId, doc.records.filter((_, i) => i !== index))
      }
      loaded = false
      emit()
      return true
    } catch { return false }
  }, [endpointRevision, generation, userId])
  const refreshEmptyRead = () => {
    // 持久化失败时可能仅内存有回执，不以磁盘内容覆盖任何已知记录。
    if (records.length || useAuthStore.getState().sessionGeneration !== generation
      || getApiClientBaseRevision() !== endpointRevision) return
    loaded = false
    emit()
  }
  return { records: currentRecords, refreshEmptyRead, addPending, claimPending, removePending, discardUnclaimed, discardLegacyStockcheck, clearAll, pendingCount: currentRecords.length, storageError: activeStorageError, isPendingCurrent }
}
