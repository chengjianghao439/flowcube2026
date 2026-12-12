import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { ApiClientError, getApiClientBaseRevision } from '@/api/client'
import { getOperationRequestStatusApi, type OperationRequestStatus } from '@/api/operation-requests'
import { cashCents } from '@/components/shared/payments/cashCent'
import { currentApiEndpoint } from '@/lib/apiEndpoint'
import { OPERATION_CLOCK_MARGIN_MS, OPERATION_RETENTION_MS } from '@/lib/criticalTerminalStorage'
import { PERMISSIONS } from '@/lib/permission-codes'
import { hasPermission } from '@/lib/permissions'
import { createRequestKey } from '@/lib/requestKey'
import { useAuthStore } from '@/store/authStore'

const actions = {
  'finance.account.create': { type: 'finance_account', number: 'code', permission: PERMISSIONS.FINANCE_ACCOUNT_CREATE },
  'finance.transfer.create': { type: 'finance_transfer', number: 'transferNo', permission: PERMISSIONS.FINANCE_ACCOUNT_ADJUST },
  'finance.other.create': { type: 'finance_transaction', number: 'bizNo', permission: PERMISSIONS.FINANCE_ACCOUNT_ADJUST },
} as const
type Action = keyof typeof actions
type Pending = { requestKey: string; fingerprint: string; createdAt: number }
const storageChanged = new EventTarget()
const noLockMessage = '当前浏览器不能安全协调多个窗口，请使用支持的浏览器提交。已有操作仍可核对结果。'
function subscribe(listener: () => void) {
  window.addEventListener('storage', listener)
  storageChanged.addEventListener('change', listener)
  return () => {
    window.removeEventListener('storage', listener)
    storageChanged.removeEventListener('change', listener)
  }
}
function read(slot: string) {
  try { return localStorage.getItem(slot) } catch { return 'unavailable' }
}
function parse(raw: string | null): Pending | null {
  if (raw == null) return null
  try {
    const value: Pending = JSON.parse(raw)
    if (typeof value.requestKey === 'string' && /^fund-\d+-[a-z0-9]+$/.test(value.requestKey)
      && typeof value.fingerprint === 'string' && /^[a-f0-9]{64}$/.test(value.fingerprint)
      && Number.isSafeInteger(value.createdAt) && value.createdAt > 0) return value
  } catch { /* 损坏的未决记录不能被新操作替换。 */ }
  return null
}
async function fingerprint(body: object) {
  if (!crypto.subtle) throw Error('无法安全核对资金操作，请使用安全连接')
  // 三个接口都使用平铺字段，键排序与服务端 stableStringify 一致。不持久化正文。
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(body, Object.keys(body).sort())))
  return Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, '0')).join('')
}
export function fundAmountError(value: string) {
  const cents = cashCents(value)
  if (cents == null) return '金额最多支持两位小数，请核对实际金额'
  if (cents <= -100000000000000n || cents >= 100000000000000n) return '金额绝对值不能超过 999999999999.99 元'
  return ''
}

/** 每个账号、服务和动作只保留一个原键。未知结果不因关窗、页面重载或换账号而解除。 */
export function useFundRequest(action: Action, supported: boolean, onFinish: (number?: string) => void) {
  const spec = actions[action]
  const { user, sessionGeneration } = useAuthStore.getState()
  const baseRevision = getApiClientBaseRevision()
  const slot = 'flowcube-fund-v1:' + JSON.stringify([user?.id, currentApiEndpoint(), action])
  const raw = useSyncExternalStore(subscribe, () => read(slot))
  const pending = parse(raw)
  const damaged = raw != null && !pending
  const canLock = typeof navigator.locks?.request === 'function'
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const running = useRef(false), mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  // 另一窗口核对并清键后，旧表单不能在下一帧变为一笔新的普通提交。
  const formRequest = useRef(pending?.requestKey)
  useLayoutEffect(() => {
    if (formRequest.current && !damaged && formRequest.current !== pending?.requestKey) {
      formRequest.current = undefined
      onFinish()
    }
  }, [damaged, pending?.requestKey, onFinish])

  async function perform(send?: { body: object; post: (key: string) => Promise<unknown> }) {
    if (running.current || damaged || (send && !supported)) return
    // 先关联核对或重试的原键。即使持锁窗口尚未释放，也能在它清键时关闭旧表单。
    if (pending) formRequest.current = pending.requestKey
    running.current = true
    setBusy(true)
    setError('')
    let expected = raw
    function guard() {
      const auth = useAuthStore.getState()
      if (!mounted.current || !auth.token || !auth.user || auth.user.id !== user?.id
        || auth.sessionGeneration !== sessionGeneration || getApiClientBaseRevision() !== baseRevision
        || !hasPermission(auth.user.permissions, spec.permission, auth.user.roleId)) throw Error('请回原账号和服务器核对结果')
      if (read(slot) !== expected) throw Error('原请求已变化，请重新核对')
    }
    function clear() {
      guard()
      localStorage.removeItem(slot)
      if (read(slot) !== null) throw Error('已确认结果，清理记录失败，请再次核对')
      formRequest.current = undefined
      storageChanged.dispatchEvent(new Event('change'))
    }
    function confirm(record: Pending, data: unknown, receipt?: OperationRequestStatus) {
      const value = data as Record<string, unknown> | null
      const number = value?.[spec.number]
      const id = value?.[action === 'finance.transfer.create' ? 'outTransactionId' : 'id']
      if (typeof number !== 'string' || !number || typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0
        || ((receipt || value?.requestFingerprint != null) && value?.requestFingerprint !== record.fingerprint)
        || (receipt && (receipt.resourceType !== spec.type || receipt.resourceId !== id))) throw Error('资金操作结果与提交内容不符，请核对原记录')
      clear()
      onFinish(number)
    }
    async function run() {
      guard()
      if (pending) {
        const receipt: OperationRequestStatus & { fundRequestVersion?: number } = await getOperationRequestStatusApi(pending.requestKey, action, {
          automaticReplay: false, params: { requestFingerprint: pending.fingerprint },
        })
        guard()
        if (receipt.status === 'success') return confirm(pending, receipt.data, receipt)
        if (receipt.fundRequestVersion !== 1) throw Error('暂不能证明上次操作的结果，请核对账户和流水')
        if (receipt.status === 'failed') {
          clear()
          return setError(receipt.message || '原操作未执行，请核对后重新提交')
        }
        if (receipt.status !== 'not_found') throw Error('服务器仍在处理，请稍后核对')
        if (!send) throw Error('暂未查到结果。请按原内容填写后重试，不要另录一笔')
      }
      if (!send) return
      const hash = await fingerprint(send.body)
      guard()
      const record = pending ?? { requestKey: createRequestKey('fund'), fingerprint: hash, createdAt: Date.now() }
      if (hash !== record.fingerprint) throw Error('填写内容已变化，请恢复原内容或核对结果')
      const elapsed = Date.now() - record.createdAt
      if (elapsed < 0 || elapsed >= OPERATION_RETENTION_MS - OPERATION_CLOCK_MARGIN_MS) throw Error('已超出安全重试时限，请仅核对原结果')
      if (!pending) {
        expected = JSON.stringify(record)
        localStorage.setItem(slot, expected)
        guard()
        formRequest.current = record.requestKey
        storageChanged.dispatchEvent(new Event('change'))
      }
      let data: unknown
      try {
        data = await send.post(record.requestKey)
      } catch (e) {
        guard()
        if (e instanceof ApiClientError && (
          ([400, 404, 409].includes(e.status ?? 0) && e.data?.fundNotExecuted === true)
          || (!pending && e.status === 400 && ['VALIDATION_ERROR', 'CASH_PRECISION_INVALID', 'CASH_AMOUNT_OUT_OF_RANGE'].includes(e.code ?? ''))
        )) clear()
        throw e
      }
      confirm(record, data)
    }
    try {
      if (typeof navigator.locks?.request === 'function') {
        await navigator.locks.request(slot, { ifAvailable: true }, lock => {
          if (!lock) throw Error('另一窗口正在处理这笔操作，请稍后核对')
          return run()
        })
      } else {
        if (send) throw Error(noLockMessage)
        await run()
      }
    } catch (e) {
      if (mounted.current) setError(e instanceof Error ? e.message : '资金操作结果待确认')
    } finally {
      running.current = false
      if (mounted.current) setBusy(false)
    }
  }

  return {
    pending: !!pending, busy, blocked: damaged || !supported || !canLock,
    open: () => { formRequest.current = pending?.requestKey; setError('') },
    error: damaged ? '无法读取原操作，请保留浏览器记录并核对账户和流水'
      : !supported ? '暂时无法安全提交资金操作，请刷新账户列表或升级系统后再试' : error || (canLock ? '' : noLockMessage),
    check: () => perform(),
    submit<T extends object>(body: T, post: (data: T, key: string) => Promise<unknown>) {
      return perform({ body, post: key => post(body, key) })
    },
    setError,
  }
}
