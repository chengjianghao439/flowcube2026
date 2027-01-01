import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AxiosRequestConfig } from 'axios'
import { useNetworkStatus } from './useNetworkStatus'
import { legacyStockcheckCode, pendingClaimAction, usePendingRequests, type PendingRequestRecord } from './usePendingRequests'
import { createRequestKey } from '@/lib/requestKey'
import { getOperationRequestStatusApi, type OperationRequestStatus } from '@/api/operation-requests'
import { captureInboundEditOwner, inboundEditOwnerCurrent, inboundEditConfig } from './useInboundTaskEditRecovery'
import { getDeviceBindingGeneration, getDeviceCredential, getDeviceSession } from '@/lib/pdaDeviceBinding'
import { isUncertainError } from '@/components/shared/payments/useIdempotentSubmit'
import { reserveTerminalSlot, matchingCompactTerminal, cancelUnsentTerminalSlot, assertTerminalReadyForPost } from '@/lib/criticalTerminalStorage'
import { criticalTerminalKey, readCriticalTerminal } from '@/lib/pendingRequestStorage'
import { assertPackageReceipt, isPackageReceiptRecord, isPackManagedAction, readPackageReceipt } from '@/lib/pdaPackRecovery'
import { SURPLUS_REQUEST_VERSION } from '@/types/stockcheck'
import { assertOutboundReceipt, outboundTarget, readOutboundBody } from '@/lib/pdaMiscOutboundRecovery'
import { assertInitFailure, assertInitReceipt, isInitAction, readInitWork } from '@/lib/pdaStockInitRecovery'
import { assertShortageFailure, assertShortageReceipt, isShortageAction, readShortageBody } from '@/lib/pdaShortageRecovery'

function isUncertain(e: unknown) {
  const error = e as { status?: number; code?: string | null; message?: string } | null
  if (isUncertainError(e)) return true
  // HTTP 408（网关/服务端请求超时）和 409 REQUEST_IN_PROGRESS（同键仍在执行中）均属结果未确定，必须保留原键核对
  if (error?.status === 408) return true
  if (error?.status === 409 && (error.code === 'REQUEST_IN_PROGRESS' || error.code === 'OPERATION_REQUEST_PENDING')) return true
  if (typeof error?.status === 'number' && error.status >= 400 && error.status < 500) return false
  // 原始网络错误和无可证实状态码的异常均保留原身份。
  return true
}
const deviceIdentity = () => ({ deviceCode: getDeviceCredential()?.deviceCode ?? null, deviceWarehouseId: getDeviceSession()?.warehouseId ?? null })
const activeClaims = new Set<string>()
export async function bodyFingerprint(body: unknown) {
  if (!crypto.subtle) throw Error('此客户端无法安全保存原内容，本次不发送')
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(body)))
  return [...new Uint8Array(digest)].map(n => n.toString(16).padStart(2, '0')).join('')
}
export const requestIdentity = (record: PendingRequestRecord) => ({
  action: record.action, requestAction: record.requestAction, taskId: record.metadata?.taskId ?? null,
  checkId: record.metadata?.checkId ?? null, itemId: record.metadata?.itemId ?? null, body: record.metadata?.requestBody,
  // 未设置时 JSON.stringify 省略该字段，保留旧记录的原指纹，仍可查回执。
  surplusRequestVersion: record.metadata?.surplusRequestVersion,
})
const resource = (record: PendingRequestRecord) => {
  const adjustment = /^warehouse\.adjustment-(void|return)\.([1-9]\d*)$/.exec(record.action)
  if (adjustment) {
    const isReturn = adjustment[1] === 'return'
    const id = Number(isReturn ? record.metadata?.returnId : record.metadata?.voidId)
    return { type: isReturn ? 'adjustment_container_return' : 'adjustment_package_void', id, kind: 'adjustment' }
  }
  if (record.action === 'package.create') return { type: 'warehouse_task', id: Number(record.metadata?.taskId), kind: 'packageCreate' }
  const receive = /^inbound\.receive\.([1-9]\d*)$/.exec(record.action)
  const transfer = /^transfer\.scan(?:Out|In)\.([1-9]\d*)$/.exec(record.action)
  if (transfer) return { type: 'transfer_order', id: Number(transfer[1]), kind: 'transfer' }
  const returnTask = /^return\.(?:receive|check|putaway)\.([1-9]\d*)$/.exec(record.action)
  if (returnTask) return { type: 'return_task', id: Number(returnTask[1]), kind: 'returnTask' }
  const count = /^stockcheck\.(scan|loc-scan|surplus)\.([1-9]\d*)$/.exec(record.action)
  if (count?.[1] === 'surplus') return { type: 'stockcheck', id: Number(count[2]), kind: 'stockcheckSurplus' }
  if (count) return { type: 'stockcheck', id: Number(count[2]), kind: count[1] === 'loc-scan' ? 'stockcheckLocation' : 'stockcheck' }
  return receive ? { type: 'inbound_task', id: Number(receive[1]), kind: 'receive' } : null
}
export function assertReceiptIdentity(record: PendingRequestRecord, receipt: OperationRequestStatus, origin: 'response' | 'lookup' = 'response') {
  if (isInitAction(record.action)) return assertInitReceipt(record, receipt, origin === 'lookup')
  if (isShortageAction(record.action)) return assertShortageReceipt(record, receipt, origin === 'lookup')
  if (outboundTarget(record.action)) return assertOutboundReceipt(record, receipt, origin === 'lookup')
  if (isPackageReceiptRecord(record)) return assertPackageReceipt(record, receipt, origin === 'lookup')
  const expected = resource(record)
  if (!expected) return
  if (receipt.resourceType != null && receipt.resourceType !== expected.type || receipt.resourceId != null && receipt.resourceId !== expected.id) throw Error('返回结果与原单据不一致，请保留原记录并核对')
  if (receipt.status === 'success' && expected.kind === 'transfer') {
    const data = receipt.data as { transferId?: unknown; containerBarcode?: unknown; locationId?: unknown } | null
    const barcode = record.metadata?.barcode
    if (data?.transferId !== expected.id || (typeof barcode === 'string' && barcode.trim() &&
      (typeof data.containerBarcode !== 'string' || data.containerBarcode.trim().toUpperCase() !== barcode.trim().toUpperCase()))) {
      throw Error('返回结果与原调拨单或箱码不一致，请保留原记录并核对')
    }
    const body = record.metadata?.requestBody as { locationId?: unknown } | undefined
    if (data.locationId !== undefined && body?.locationId !== undefined && data.locationId !== body.locationId) {
      throw Error('返回结果与原调拨库位不一致，请保留原记录并核对')
    }
  }
  if (receipt.status === 'success' && expected.kind === 'returnTask') {
    const data = receipt.data as { taskId?: unknown } | null
    if (data?.taskId !== expected.id) throw Error('返回结果与原退货任务不一致，请保留原记录并核对')
  }
  if (receipt.status === 'success' && expected.kind === 'stockcheck' && (record.endpoint || record.metadata?.itemId)) {
    const data = receipt.data as { itemId?: unknown } | null
    if (data?.itemId !== record.metadata?.itemId) throw Error('返回结果与原盘点商品不一致，请保留原记录并核对')
  }
  if (receipt.status === 'success' && expected.kind === 'stockcheckLocation' && (record.endpoint || record.metadata?.locationId)) {
    const data = receipt.data as { locationId?: unknown } | null
    if (data?.locationId !== record.metadata?.locationId) throw Error('返回结果与原盘点库位不一致，请保留原记录并核对')
  }
  if (receipt.status === 'success' && expected.kind === 'stockcheckSurplus') {
    const data = receipt.data as { checkId?: unknown; itemId?: unknown; locationId?: unknown; qty?: unknown; barcode?: unknown; surplusId?: unknown } | null
    const body = record.metadata?.requestBody as { locationId?: unknown; qty?: unknown } | undefined
    if (data?.checkId !== expected.id || data.itemId !== record.metadata?.itemId || data.locationId !== body?.locationId
      || !Number.isSafeInteger(data.surplusId) || Number(data.surplusId) <= 0
      || data.qty !== body?.qty || typeof data.barcode !== 'string' || !data.barcode.trim()) {
      throw Error('返回结果与原盘盈登记不一致，请保留原记录并核对')
    }
  }
  if (receipt.status === 'success' && expected.kind === 'packageCreate') {
    const data = receipt.data as { warehouseTaskId?: unknown; id?: unknown; barcode?: unknown } | null
    if (!data || data.warehouseTaskId !== expected.id || !Number.isSafeInteger(data.id) || Number(data.id) <= 0
        || typeof data.barcode !== 'string' || !/^L\d+$/.test(data.barcode)) {
      throw Error('建箱结果与原任务不一致，请保留原记录并核对')
    }
  }
}
export const sameDeviceCode = (record: PendingRequestRecord) => !record.endpoint || record.deviceCode === deviceIdentity().deviceCode
export const sameReceiptDevice = (record: PendingRequestRecord) => sameDeviceCode(record)
  && (!isPackManagedAction(record) || record.deviceWarehouseId == null || record.deviceWarehouseId === deviceIdentity().deviceWarehouseId)
  && (!(isInitAction(record.action) || outboundTarget(record.action) || isShortageAction(record.action)) || sameBoundWarehouse(record))
const sameDevice = (record: PendingRequestRecord) => sameDeviceCode(record) && (!record.endpoint || record.deviceWarehouseId === deviceIdentity().deviceWarehouseId)

export const sameBoundWarehouse = (record: PendingRequestRecord) =>
  Boolean(record.endpoint && record.deviceCode && record.deviceWarehouseId && sameDevice(record))

type ConfirmContext = { recovered: boolean; requestKey: string }
export type CriticalPdaActionPhase = 'idle' | 'submitting' | 'pending' | 'confirming' | 'failed'
type CriticalPdaConfirmResult = OperationRequestStatus | {
  status: 'state_confirmed'; data: unknown; message: string
} | {
  status: 'state_unconfirmed'; data: null; message: string; reason: 'receipt_missing' | 'state_not_advanced'
}
type ServerStateResult<T> = { effective: true; data?: T; message?: string } | { effective: false; message?: string }
type ResolveServerState<T> = (ctx: { record: PendingRequestRecord; operationStatus?: OperationRequestStatus | null; error?: unknown }) => Promise<ServerStateResult<T> | null | undefined>
type RecoveryExecutor<T> = (record: PendingRequestRecord, requestKey: string, config: AxiosRequestConfig) => Promise<T>

function withinRetryWindow(record: PendingRequestRecord) {
  const age = Date.now() - Date.parse(record.createdAt)
  return Number.isFinite(age) && age >= -120000 && age < 7 * 86400000 - 120000
}

export function useCriticalPdaAction<T>({ action, requestAction, label, onConfirmed, onRejected, active = true, retryExecutor, requireBoundWarehouse = isInitAction(action) }: {
  action: string; requestAction?: string; label: string
  onConfirmed?: (data: T, ctx: ConfirmContext) => void | Promise<void>
  onRejected?: (message: string) => void | Promise<void>
  /** 兼容调用点类型；业务当前进度不再用来确认原请求。 */
  resolveServerState?: ResolveServerState<T>
  retryExecutor?: RecoveryExecutor<T>
  active?: boolean
  /** 仅在原设备、原作业仓显示及查询回执。无法核实归属时保留原记录并阻断另一次写入。 */
  requireBoundWarehouse?: boolean
}) {
  const visibility = useRef({ active, epoch: 0 })
  if (visibility.current.active !== active) visibility.current = { active, epoch: visibility.current.epoch + 1 }
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const networkStatus = useNetworkStatus()
  const { records, claimPending, removePending, discardUnclaimed, storageError, isPendingCurrent } = usePendingRequests()
  const matches = useMemo(() => records.filter(item => item.action === action), [records, action])
  const observed = useRef(new Map<string, PendingRequestRecord>())
  const renderOwner = captureInboundEditOwner()
  const ownerKey = JSON.stringify([renderOwner.userId, renderOwner.baseURL, action])
  const candidate = matches[0] ?? observed.current.get(ownerKey)
  const outsideWarehouse = Boolean(candidate && (requireBoundWarehouse
    ? !sameBoundWarehouse(candidate)
    : isPackManagedAction(candidate) && !sameReceiptDevice(candidate)))
  if (!outsideWarehouse && matches[0]?.endpoint) observed.current.set(ownerKey, matches[0])
  const pendingRecord = outsideWarehouse ? null : candidate ?? null
  const lostRecord = matches[0] ? null : pendingRecord
  const [confirming, setConfirming] = useState(false), [phase, setPhase] = useState<CriticalPdaActionPhase>('idle')
  const [phaseMessage, setPhaseMessage] = useState<string | null>(null), [lastErrorMessage, setLastErrorMessage] = useState<string | null>(null)
  // 恢复时由已核实的终态通知等待原键的扫码组件。查无记录、暂时离线和单据进度变化都不能解锁。
  const [recoveryResolution, setRecoveryResolution] = useState<{
    requestKey: string; outcome: 'accepted' | 'rejected'
  } | null>(null)
  // 同步互斥由 view.busy 保证。浏览器可能在待确认界面已渲染后才释放写锁，
  // 所以还需用状态通知自动核对重新判断当前账号、设备、仓库和原记录。
  const [missingInitKey, setMissingInitKey] = useState<string | null>(null)
  const [writeLockPending, setWriteLockPending] = useState(false)
  const activeView = useRef({ ownerKey, epoch: renderOwner.epoch, busy: false, autoConfirmed: '' })
  if (activeView.current.ownerKey !== ownerKey || activeView.current.epoch !== renderOwner.epoch) {
    activeView.current = { ownerKey, epoch: renderOwner.epoch, busy: false, autoConfirmed: '' }
    setRecoveryResolution(null)
    setMissingInitKey(null)
    setWriteLockPending(false)
    setConfirming(false)
    setPhase('idle')
    setPhaseMessage(null)
    setLastErrorMessage(null)
  }
  const view = activeView.current
  const lastUnverifiedQuery = useRef<string | null>(null)
  const statusAction = requestAction || action
  const capture = useCallback((record?: PendingRequestRecord, mode: 'write' | 'query' = 'write') => {
    const owner = captureInboundEditOwner(), visible = visibility.current.epoch
    const bindingGen = getDeviceBindingGeneration()
    if (record?.endpoint) {
      if (record.action !== action || record.requestAction !== statusAction) throw Error('原操作的单据定位不一致，请保留记录并核对')
      if (isInitAction(action) && !readInitWork(record)) throw Error('原期初记录不完整，请保留记录并核对')
      if (isShortageAction(action) && !readShortageBody(record)) throw Error('原报缺记录缺少明细，请保留记录并核对')
      if (outboundTarget(action) && !readOutboundBody(record)) throw Error('原出库记录缺少定位信息，请保留记录并核对')
      const expected = resource(record)
      if (expected?.kind === 'adjustment' && (!Number.isSafeInteger(expected.id) || expected.id <= 0)) throw Error('原改单明细不完整，请人工核对')
      if (expected?.kind === 'receive' && record.metadata?.taskId !== expected.id) throw Error('原收货单定位不一致，请保留记录并核对')
      if (expected?.kind === 'returnTask' && record.metadata?.taskId != null && record.metadata.taskId !== expected.id) throw Error('原退货任务定位不一致，请保留记录并核对')
      if (expected?.kind === 'stockcheck' && (record.metadata?.checkId !== expected.id || !Number.isSafeInteger(record.metadata?.itemId) || Number(record.metadata?.itemId) <= 0)) throw Error('原盘点单或商品定位不一致，请保留记录并核对')
      if (expected?.kind === 'stockcheckLocation' && (record.metadata?.checkId !== expected.id || !Number.isSafeInteger(record.metadata?.locationId) || Number(record.metadata?.locationId) <= 0)) throw Error('原盘点单或库位定位不一致，请保留记录并核对')
    }
    const deviceAllowed = requireBoundWarehouse ? sameBoundWarehouse : mode === 'query' ? sameReceiptDevice : sameDevice
    if (record?.endpoint && (record.endpoint !== owner.baseURL || !deviceAllowed(record))) throw Error('服务器或设备已变化，请回原服务器和设备确认上次结果')
    if (record && isPendingCurrent && !isPendingCurrent(record)) throw Error('原请求记录已变化，请保留全部原内容并核对')
    const current = () => mounted.current && visibility.current.active && visibility.current.epoch === visible && inboundEditOwnerCurrent(owner)
      && (!requireBoundWarehouse || bindingGen === getDeviceBindingGeneration())
      && (!record || deviceAllowed(record) && (!isPendingCurrent || isPendingCurrent(record)))
    return { current, config: { ...inboundEditConfig(owner), _pdaBindingGeneration: bindingGen }, owner }
  }, [action, isPendingCurrent, requireBoundWarehouse, statusAction])
  const receiptAction = useCallback((record: PendingRequestRecord) => {
    const expected = resource(record)
    if (expected?.kind === 'adjustment') return action.replace(/\.\d+$/, '.' + expected.id)
    if (expected?.kind === 'returnTask') return record.action
    if (/^transfer\.scan(?:Out|In)\.[1-9]\d*$/.test(statusAction)) return statusAction
    return (record.unverifiedOwner && requestAction) || record.requestAction || statusAction
  }, [action, requestAction, statusAction])
  const finish = useCallback(async (record: PendingRequestRecord, status: 'success' | 'failed', data?: unknown, message?: string) => {
    if (record.unverifiedOwner) discardUnclaimed(action, record.requestKey)
    assertReceiptIdentity(record, { status, data, message: '' })
    if (await removePending(action, record.requestKey, status, data, record) === false) return
    observed.current.delete(ownerKey)
    setRecoveryResolution({ requestKey: record.requestKey, outcome: status === 'success' ? 'accepted' : 'rejected' })
    setPhase(status === 'success' ? 'idle' : 'failed'); setPhaseMessage(null)
    setLastErrorMessage(status === 'failed' ? message || `${record.label}未执行，可检查原输入后重新提交。` : null)
    if (status === 'success') await onConfirmed?.(data as T, { recovered: true, requestKey: record.requestKey })
    else await onRejected?.(message || '原操作未执行')
  }, [action, discardUnclaimed, onConfirmed, onRejected, ownerKey, removePending])
  const renderUserId = renderOwner.userId
  useEffect(() => {
    if (!lostRecord || !active || renderUserId == null || !sameReceiptDevice(lostRecord)) return
    if (view.busy || phase === 'confirming') return
    try {
      const terminal = readCriticalTerminal(renderUserId, lostRecord)
      if (!terminal) { setPhase('pending'); setPhaseMessage('原记录已变化但结果尚未确认，请保留原内容并人工核对。'); return }
      if (terminal.compact) { setPhase('pending'); setPhaseMessage('原操作已确认，请查询原结果详情；暂勿重新提交。'); return }
      assertReceiptIdentity(lostRecord, { status: terminal.status, data: terminal.data, message: '' })
      observed.current.delete(ownerKey)
      setRecoveryResolution({ requestKey: lostRecord.requestKey, outcome: terminal.status === 'success' ? 'accepted' : 'rejected' })
      setPhase(terminal.status === 'success' ? 'idle' : 'failed'); setPhaseMessage(null)
      if (terminal.status === 'success') void onConfirmed?.(terminal.data as T, { recovered: true, requestKey: lostRecord.requestKey })
      else setLastErrorMessage('已确认原操作未执行，可核对原输入后重新提交。')
    } catch (e) { setPhase('pending'); setPhaseMessage((e as Error).message) }
  }, [active, lostRecord, onConfirmed, ownerKey, phase, renderUserId, view])
  const query = useCallback(async (record: PendingRequestRecord, captured: ReturnType<typeof capture>) => {
    if (isInitAction(record.action)) setMissingInitKey(null)
    if (record.endpoint && captured.owner.userId) await matchingCompactTerminal(criticalTerminalKey(captured.owner.userId, record.requestKey), record)
    if (record.requestFingerprint && await bodyFingerprint(requestIdentity(record)) !== record.requestFingerprint) throw Error('原请求正文或单据定位已变化，请保留记录并人工核对')
    if (!captured.current()) return null
    const isPackage = isPackageReceiptRecord(record)
    const status = isPackage
      ? await readPackageReceipt(record, captured.config)
      : await getOperationRequestStatusApi(record.requestKey, receiptAction(record), captured.config)
    if (!captured.current()) return null
    if (!isPackage) assertReceiptIdentity(record, status, 'lookup')
    if (status.status === 'failed' && isInitAction(record.action)) {
      await assertInitFailure(record, status, bodyFingerprint)
      if (!captured.current()) return null
    }
    if (status.status === 'failed' && isShortageAction(record.action)) {
      await assertShortageFailure(record, status, bodyFingerprint)
      if (!captured.current()) return null
    }
    if (status.status === 'success' || status.status === 'failed') await finish(record, status.status, status.data, status.message)
    else {
      setPhase('pending'); setLastErrorMessage(null)
      if (isInitAction(record.action) && status.status === 'not_found' && status.stockInitReceiptVersion === 1) {
        if (withinRetryWindow(record)) {
          setMissingInitKey(record.requestKey)
          setPhaseMessage('未查到原结果，请核对原批次和实物。系统不会自动重发。')
        } else setPhaseMessage('原操作已超出安全重试时限，请只查询并人工核对。')
      } else setPhaseMessage(status.status === 'pending' ? status.message || '原操作仍在处理中，请稍后查询。' : '暂时查不到原提交，请保留原内容和记录继续核对，暂勿重新扫码。')
    }
    return status
  }, [finish, receiptAction])
  const confirmPending = useCallback(async (): Promise<CriticalPdaConfirmResult | null> => {
    if (!visibility.current.active || !pendingRecord || networkStatus !== 'online' || view.busy || matches.length > 1) return null
    let captured: ReturnType<typeof capture>
    try { captured = capture(pendingRecord, 'query') } catch (e) { setPhaseMessage((e as Error).message); return null }
    view.busy = true; setConfirming(true); setPhase('confirming'); setLastErrorMessage(null)
    setPhaseMessage(`正在确认${pendingRecord.label}的结果，请勿重复提交。`)
    try { return await query(pendingRecord, captured) }
    catch (e) {
      if (captured.current()) { setPhase('pending'); setPhaseMessage(`暂时无法确认${pendingRecord.label}结果。${(e as Error).message || '请稍后再次确认。'}`) }
      return null
    } finally { view.busy = false; if (mounted.current && activeView.current === view) setConfirming(false) }
  }, [capture, matches.length, networkStatus, pendingRecord, query, view])
  useEffect(() => {
    if (networkStatus !== 'online') {
      view.autoConfirmed = ''
      return
    }
    if (!active || !pendingRecord || phase === 'submitting' || writeLockPending || view.busy) return
    if (pendingRecord.unverifiedOwner) {
      if (lastUnverifiedQuery.current === pendingRecord.requestKey) return
      lastUnverifiedQuery.current = pendingRecord.requestKey
    } else if (view.autoConfirmed === pendingRecord.requestKey) return
    view.autoConfirmed = pendingRecord.requestKey
    void confirmPending()
  }, [active, networkStatus, pendingRecord, phase, confirmPending, view, writeLockPending])
  const blockedReason = useMemo(() => {
    if (storageError) return '原作业记录读取失败，请保留记录并核对，暂勿提交。'
    if (outsideWarehouse && candidate?.action.startsWith('stockcheck.') && !candidate.endpoint) return `旧版盘点核对码 ${legacyStockcheckCode(candidate)}，请前往「待确认操作」人工核对。`
    if (outsideWarehouse) return '上次作业尚待核对，请在原设备和原仓库确认结果。'
    if (matches.length > 1) return '存在多笔待核对原操作，请保留全部记录并人工核对。'
    if (networkStatus !== 'online') return '网络已断开，关键操作已强制阻断。请恢复网络后再提交。'
    if (pendingRecord) return `${pendingRecord.label} 结果待确认。请先确认结果，避免重复提交。`
    return null
  }, [candidate, matches.length, networkStatus, outsideWarehouse, pendingRecord, storageError])
  const run = useCallback(async (
    executor: (requestKey: string, config: AxiosRequestConfig, metadata?: Record<string, unknown>) => Promise<T>,
    metadata?: Record<string, unknown>,
  ): Promise<{ kind: 'success'; data: T } | { kind: 'pending'; requestKey: string }> => {
    if (!visibility.current.active) throw Error('请回到原作业页面再提交')
    if (networkStatus !== 'online') throw Error('网络已断开，关键操作不可提交')
    if (outsideWarehouse || pendingRecord || view.busy) throw Error(`${label}结果待确认，请先确认后再重试`)
    const initial = capture()
    const claimAction = requireBoundWarehouse ? pendingClaimAction(action) : action
    const claimId = `${initial.owner.userId}:${initial.owner.baseURL}:${claimAction}`
    if (activeClaims.has(claimId)) throw Error(`${label}结果待确认，请先确认后再重试`)
    if (!navigator.locks?.request) throw Error('此客户端无法安全保存原操作，请使用支持本地恢复的客户端')
    activeClaims.add(claimId); view.busy = true
    setWriteLockPending(true)
    try { return await navigator.locks.request(`flowcube-pda:${claimId}`, { ifAvailable: true }, async lock => {
      if (!lock) throw Error('另一窗口正在提交原操作，请先等待并查询原结果')
      if (!initial.current()) throw Error('登录状态或服务器已变化，请重新核对原操作')
      const requestKey = createRequestKey(action.replace(/[^a-z0-9]+/gi, '-'))
      const record: PendingRequestRecord = { requestKey, action, requestAction: statusAction, label, createdAt: new Date().toISOString(), endpoint: initial.owner.baseURL, ...deviceIdentity(), metadata: metadata ? JSON.parse(JSON.stringify(metadata)) : undefined }
      const checkWarehouse = () => {
        if (requireBoundWarehouse && !sameBoundWarehouse(record)) throw Error('请用原设备进入原作业仓后重新提交')
      }
      checkWarehouse()
      if (record.metadata?.requestBody !== undefined) record.requestFingerprint = await bodyFingerprint(requestIdentity(record))
      if (isInitAction(action) && !readInitWork(record)) throw Error('期初记录不完整或数量异常，请重新核对')
      if (!initial.current()) throw Error('账号或服务器已变化，本次没有发送')
      if (!initial.owner.userId) throw Error('请先登录原账号再提交')
      checkWarehouse()
      const terminalKey = criticalTerminalKey(initial.owner.userId, requestKey)
      const reservation = await reserveTerminalSlot(terminalKey, record)
      try {
        if (!initial.current()) throw Error('账号或服务器已变化，本次没有发送')
        checkWarehouse()
        if (!claimPending(record)) throw Error(`${label}结果待确认，请先确认后再重试`)
      } catch (e) { await cancelUnsentTerminalSlot(terminalKey, record); throw e }
      const captured = capture(record)
      setPhase('submitting'); setPhaseMessage(`${label}提交中，请等待结果。`); setLastErrorMessage(null)
      try {
        if (!captured.current()) return { kind: 'pending' as const, requestKey }
        assertTerminalReadyForPost(terminalKey, record, reservation)
        const data = await executor(requestKey, captured.config, record.metadata)
        if (!captured.current()) return { kind: 'pending' as const, requestKey }
        assertReceiptIdentity(record, { status: 'success', data, message: '' })
        if (await removePending(action, requestKey, 'success', data, record) === false) return { kind: 'pending' as const, requestKey }
        observed.current.delete(ownerKey); setPhase('idle'); setPhaseMessage(null)
        await onConfirmed?.(data, { recovered: false, requestKey })
        return { kind: 'success' as const, data }
      } catch (e) {
        if (!captured.current()) return { kind: 'pending' as const, requestKey }
        if (isUncertain(e)) { setPhase('pending'); setPhaseMessage(`${label}结果待确认，请先确认原结果，暂勿重复提交。`); return { kind: 'pending' as const, requestKey } }
        if (await removePending(action, requestKey, 'failed', undefined, record) === false) return { kind: 'pending' as const, requestKey }
        observed.current.delete(ownerKey); setPhase('failed'); setPhaseMessage(null); setLastErrorMessage((e as Error).message || `${label}未执行，请检查后重试。`)
        throw e
      }
    }) } finally {
      view.busy = false
      activeClaims.delete(claimId)
      if (mounted.current && activeView.current === view) setWriteLockPending(false)
    }
  }, [action, capture, claimPending, label, networkStatus, onConfirmed, outsideWarehouse, ownerKey, pendingRecord, removePending, requireBoundWarehouse, statusAction, view])
  // 旧版平铺登记可能已经由不保存回执的服务执行，升级后查无回执也不能重发。
  const canRetry = !!retryExecutor && !!pendingRecord?.endpoint && !!pendingRecord.requestFingerprint
    && !pendingRecord.unverifiedOwner && sameDevice(pendingRecord)
    && (resource(pendingRecord)?.kind !== 'stockcheckSurplus' || pendingRecord.metadata?.surplusRequestVersion === SURPLUS_REQUEST_VERSION)
  const retryPending = useCallback(async () => {
    if (!canRetry || !pendingRecord || !retryExecutor || view.busy || networkStatus !== 'online' || matches.length > 1) throw Error('原操作尚不能安全重试，请先核对原结果')
    const captured = capture(pendingRecord)
    view.busy = true; setConfirming(true)
    try {
      const receipt = await query(pendingRecord, captured)
      if (receipt?.status !== 'not_found') return receipt
      if (isInitAction(pendingRecord.action) && receipt.stockInitReceiptVersion !== 1) {
        throw Error('当前服务无法确认原期初操作，请保留记录继续查询')
      }
      if (isInitAction(pendingRecord.action)) setMissingInitKey(null)
      if (!withinRetryWindow(pendingRecord)) throw Error('原操作已超出安全重试时限，请只查询并人工核对')
      if (!captured.owner.userId) throw Error('请回原账号核对原结果')
      const terminalKey = criticalTerminalKey(captured.owner.userId, pendingRecord.requestKey)
      const reservation = await reserveTerminalSlot(terminalKey, pendingRecord, true)
      if (!captured.current()) return null
      setPhase('submitting')
      if (isInitAction(pendingRecord.action)) setPhaseMessage(`${pendingRecord.label}正在按原请求提交，请等待结果。`)
      try {
        assertTerminalReadyForPost(terminalKey, pendingRecord, reservation)
        const data = await retryExecutor(pendingRecord, pendingRecord.requestKey, captured.config)
        if (captured.current()) { await finish(pendingRecord, 'success', data); return { status: 'success' as const, data, message: '原操作已确认成功' } }
      } catch (e) {
        if (captured.current()) { setPhase('pending'); setPhaseMessage(`原操作仍待确认。${(e as Error).message || '请继续查询原结果。'}`) }
        // 盘盈预检拒绝会写失败回执。只凭原键查询的终态解除阻断，不能把重发时的错误当作原结果。
        const error = e as { status?: number; code?: string } | null
        if (captured.current() && isInitAction(pendingRecord.action) && [400, 409].includes(error?.status ?? 0)) {
          return await query(pendingRecord, captured)
        }
        if (captured.current() && isShortageAction(pendingRecord.action) &&
          error?.status === 400 && error.code === 'SHORTAGE_QTY_INVALID') {
          return await query(pendingRecord, captured)
        }
        if (captured.current() && resource(pendingRecord)?.kind === 'stockcheckSurplus' &&
          (error?.status === 400 || error?.status === 404 || (error?.status === 409 && error.code?.startsWith('STOCKCHECK_SCOPE_')))) {
          return await query(pendingRecord, captured)
        }
      }
      return null
    } finally { view.busy = false; if (mounted.current && activeView.current === view) setConfirming(false) }
  }, [canRetry, capture, finish, matches.length, networkStatus, pendingRecord, query, retryExecutor, view])
  return { networkStatus, pendingRecord, confirming, phase, phaseMessage, lastErrorMessage, blockedReason, submitBlocked: Boolean(blockedReason), run, confirmPending, retryPending,
    // 期初只有在本次查无且支持原键拒绝回执时才展示重试，点击仍会再查原结果。
    canRetry: canRetry && (!isInitAction(action) || (matches.length === 1 && !confirming && missingInitKey === pendingRecord?.requestKey)),
    recoveryResolution,
    clearPending: () => {
      // 新记录只能由原回执或首发明确拒绝结束；人工猜测未生效不能换键。
      if (pendingRecord?.unverifiedOwner) { discardUnclaimed(action, pendingRecord.requestKey); void removePending(action, pendingRecord.requestKey) }
      else setPhaseMessage('请先查询原结果；结果未确认时保留原记录，暂勿另发提交。')
    },
    clearError: () => { setLastErrorMessage(null); if (phase === 'failed') setPhase('idle') },
  }
}
