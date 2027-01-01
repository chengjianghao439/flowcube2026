import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { ApiClientError, getApiClientBaseRevision } from '@/api/client'
import { getOperationRequestStatusApi, type OperationRequestStatus } from '@/api/operation-requests'
import { useAuthStore } from '@/store/authStore'
import { hasPermission } from '@/lib/permissions'
import { PERMISSIONS as P } from '@/lib/permission-codes'
import { saleEntryEpoch, subscribeSaleEntry } from '@/lib/saleEntryOwner'
import { currentApiEndpoint } from '@/lib/apiEndpoint'
import { financeListLock } from '@/lib/financeWindowLock'
import { OPERATION_CLOCK_MARGIN_MS, OPERATION_RETENTION_MS } from '@/lib/criticalTerminalStorage'
import { createRequestKey } from '@/lib/requestKey'
import { toast } from '@/lib/toast'
import { getRefundListApi, getRefundDetailApi, createRefundApi, submitRefundApi, executeRefundApi, cancelRefundApi } from '@/api/refund'
import type { CreateRefundParams } from '@/types/refund'

const QK = 'refund-orders'

export const useRefundList = (params: object) =>
  useQuery({ queryKey: [QK, 'list', params, useRefundEpoch()], queryFn: () => getRefundListApi(params) })

export const useRefundDetail = (id: number) =>
  useQuery({ queryKey: [QK, id, useRefundEpoch()], queryFn: () => getRefundDetailApi(id), enabled: !!id })

function invalidate(qc: ReturnType<typeof useQueryClient>) {
  qc.invalidateQueries({ queryKey: [QK] })
}

// 退款执行（execute）会写 payment_records 并刷新对账单投影（后端同事务 refreshSettlement），
// 财务页收款核销/对账/资金账户/看板须同步失效（审计 2026-08-30：此前只刷退款列表）。
// 退出「未确认」状态查回执确认成功时，调用点也要用它刷新（见 RefundDetailDialog）。
export function invalidateFinance(qc: ReturnType<typeof useQueryClient>) {
  qc.invalidateQueries({ queryKey: [QK] })
  qc.invalidateQueries({ queryKey: ['payments'] })
  qc.invalidateQueries({ queryKey: ['reconciliation'] })
  qc.invalidateQueries({ queryKey: ['payment-statements'] })
  qc.invalidateQueries({ queryKey: ['payment-statement-detail'] })
  qc.invalidateQueries({ queryKey: ['party-ledger'] })
  qc.invalidateQueries({ queryKey: ['finance-accounts'] })
  qc.invalidateQueries({ queryKey: ['finance-accounts-active'] })
  qc.invalidateQueries({ queryKey: ['finance-account-transactions'] })
  qc.invalidateQueries({ queryKey: ['finance-dashboard'] })
  qc.invalidateQueries({ queryKey: ['dash-finance'] })
}

// 销售退款沿用销售录入的身份边界。登录、权限、服务切换时撤销旧确认，令牌续期不丢失表单。
export function useRefundEpoch() {
  return useSyncExternalStore(subscribeSaleEntry, saleEntryEpoch)
}

type Action = 'refund.order.create' | 'refund.execute'
type Pending = { target: string; fingerprint: string; requestKey: string; createdAt: number }
type Result = { id: number; refundNo: string }
class RefundGuardError extends Error {}
const listeners = new Set<() => void>()
const inFlight = new Set<string>()
function subscribe(listener: () => void) {
  listeners.add(listener)
  window.addEventListener('storage', listener)
  return () => { listeners.delete(listener); window.removeEventListener('storage', listener) }
}
function read(slot: string) {
  try { return localStorage.getItem(slot) } catch { return 'unavailable' }
}
function validVersion(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
}
function parse(raw: string | null, action: Action): Pending[] | null {
  if (raw == null) return []
  try {
    const rows: Pending[] = JSON.parse(raw)
    if (!Array.isArray(rows) || new Set(rows.map(r => r.target)).size !== rows.length) return null
    for (const r of rows) {
      if (typeof r.target !== 'string' || typeof r.requestKey !== 'string'
        || !Number.isSafeInteger(r.createdAt) || r.createdAt <= 0 || !Number.isFinite(new Date(r.createdAt).getTime())) return null
      if (action === 'refund.order.create') {
        if (!/^refund-create-\d+-[a-z0-9]+$/.test(r.requestKey) || !/^[a-f0-9]{64}$/.test(r.target)
          || typeof r.fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(r.fingerprint)) return null
      } else if (!/^refund-execute-\d+-[a-z0-9]+$/.test(r.requestKey) || !/^[1-9]\d*$/.test(r.target)
        || !Number.isSafeInteger(Number(r.target)) || (r.fingerprint !== r.target && !validVersion(r.fingerprint))) return null
    }
    if (action === 'refund.order.create' && new Set(rows.map(r => r.requestKey)).size !== rows.length) return null
    return rows
  } catch { return null }
}
async function digest(value: unknown) {
  if (!crypto.subtle) throw new RefundGuardError('当前连接不能安全核对退款草稿，请使用安全连接。')
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value)))
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('')
}
function assertAccess(epoch: number, action: Action, creating = false) {
  const user = useAuthStore.getState().user
  const permission = action === 'refund.execute' ? P.REFUND_ORDER_EXECUTE : P.REFUND_ORDER_CREATE
  if (!user?.id || saleEntryEpoch() !== epoch || !hasPermission(user.permissions, permission, user.roleId)
    || creating && !hasPermission(user.permissions, P.FINANCE_ACCOUNT_VIEW, user.roleId)) {
    throw new RefundGuardError('登录、权限或服务已变化，请重新打开退款单核对。')
  }
}
export function refundRejected(e: unknown) {
  if (!(e instanceof ApiClientError) || e.data?.uncertain === true) return false
  return e.status === 404 && e.code === 'REFUND_SALE_NOT_FOUND'
    || (e.status === 400 || e.status === 409) &&
      [
        'REFUND_EXCEED_PAID', 'REFUND_ACCOUNT_REQUIRED', 'REFUND_ACCOUNT_INVALID', 'VALIDATION_ERROR',
        'REFUND_CONFIRMATION_CHANGED', 'REFUND_FUND_CONFLICT', 'REFUND_AMOUNT_REVIEW_REQUIRED',
        'REFUND_SOURCE_MISMATCH', 'PAYMENT_PARTY_CONFLICT', 'PAYMENT_BALANCE_REVIEW_REQUIRED',
        'CASH_LEGACY_PRECISION_REVIEW_REQUIRED', 'PAYMENT_STATEMENT_CHANGED',
      ].includes(e.code ?? '')
}

function useRefundOperation<T extends number | CreateRefundParams>(
  action: Action, isCurrent: () => boolean, onResolvedElsewhere?: (target: string) => void, expectedVersion?: string,
) {
  const qc = useQueryClient()
  const epoch = useRefundEpoch()
  const isCreate = action === 'refund.order.create'
  const userId = useAuthStore(s => s.user?.id)
  const generation = useAuthStore(s => s.sessionGeneration)
  const baseRevision = getApiClientBaseRevision()
  const slot = 'flowcube-refund-v1:' + JSON.stringify([currentApiEndpoint(), userId, action])
  const raw = useSyncExternalStore(subscribe, () => read(slot))
  const records = parse(raw, action)
  const [bound, setBound] = useState('')
  const [retryTarget, setRetryTarget] = useState('')
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const dismiss = () => { setBound(''); setRetryTarget('') }
  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key !== slot) return
      const before = parse(event.oldValue, action)
      const after = parse(event.newValue, action)
      if (!before || !after) return
      for (const row of before) {
        if (after.some(r => r.target === row.target && r.requestKey === row.requestKey)) continue
        if (!isCreate || row.requestKey === bound || row.target === retryTarget) {
          setBound('')
          setRetryTarget('')
          onResolvedElsewhere?.(row.target)
        }
      }
    }
    window.addEventListener('storage', sync)
    return () => window.removeEventListener('storage', sync)
  }, [action, slot, isCreate, bound, retryTarget, onResolvedElsewhere])

  async function perform(body?: T, check?: Pending) {
    if (!records) throw new RefundGuardError('本地退款核对记录不可读，请先核对退款单和资金流水。')
    const rows = records
    const lock = financeListLock(slot, '其他窗口正在处理退款，请稍后核对。', RefundGuardError)
    let expected = raw
    function guard() {
      lock.check()
      assertAccess(epoch, action, isCreate && !!body)
      if (!mounted.current || !isCurrent() || read(slot) !== expected) {
        throw new RefundGuardError('退款操作已变化，请核对原单和上次结果。')
      }
    }
    function save(next: Pending[]) {
      guard()
      expected = next.length ? JSON.stringify(next) : null
      try {
        lock.write(expected)
      } catch { throw new RefundGuardError('不能保存退款核对记录，请检查本地存储并核对原单。') }
      listeners.forEach(notify => notify())
    }
    const config = { automaticReplay: false as const, skipGlobalError: true, _authSessionGeneration: generation, _apiBaseRevision: baseRevision }
    async function run(): Promise<Result> {
      guard()
      let target = check?.target ?? '', fingerprint = ''
      if (typeof body === 'number') {
        if (!validVersion(expectedVersion)) throw new RefundGuardError('请先刷新退款单，核对出账信息。')
        target = String(body)
        fingerprint = expectedVersion
      } else if (body) {
        // 仅保存摘要，不保存原单号、账户、金额、客户或备注。
        const source = body.saleOrderId ?? body.saleOrderNo?.trim().normalize('NFKC').toUpperCase()
        ;[target, fingerprint] = await Promise.all([digest(source), digest(body)])
        guard()
      }
      const old = rows.find(r => r.target === target)
      if (isCreate && body && ((bound && bound !== old?.requestKey) || (retryTarget && retryTarget !== target))) {
        throw new RefundGuardError('原退款创建结果未确认，请先核对。另建其他销售单的退款请重新打开窗口。')
      }
      if (check && check.requestKey !== old?.requestKey) throw new RefundGuardError('本次退款记录已变化，请重新核对。')
      if (old) {
        if (body && old.fingerprint !== fingerprint) throw new RefundGuardError('该单还有待核对的退款，请核对上次结果或恢复原内容。')
        setRetryTarget('')
        const lookup = isCreate ? action : `${action}.${target}`
        const receipt: OperationRequestStatus & { refundRequestVersion?: number } =
          await getOperationRequestStatusApi(old.requestKey, lookup, config)
        guard()
        if (receipt.status === 'success' && (receipt.refundRequestVersion === 1 || !isCreate && receipt.refundRequestVersion == null)) {
          const result = receipt.data as Result | null
          if (receipt.resourceType !== 'refund_order' || !result || !Number.isSafeInteger(result.id) || result.id <= 0
            || typeof result.refundNo !== 'string' || !result.refundNo.trim()
            || receipt.resourceId !== result.id || !isCreate && String(result.id) !== target) {
            throw new RefundGuardError('退款结果与原单不符，请核对原单和流水。')
          }
          save(rows.filter(r => r !== old))
          return result
        }
        if (receipt.refundRequestVersion !== 1) throw new RefundGuardError('当前服务不能确认该笔退款，请核对退款单和资金流水。')
        if (receipt.status === 'failed') {
          save(rows.filter(r => r !== old))
          if (isCreate && bound === old.requestKey) dismiss()
          throw new RefundGuardError('上次退款提交已确认失败，可以修正后重新提交。')
        }
        if (receipt.status !== 'not_found') throw new RefundGuardError('退款仍在处理中，请稍后核对。')
        const age = Date.now() - old.createdAt
        if (age < 0 || age >= OPERATION_RETENTION_MS - OPERATION_CLOCK_MARGIN_MS) {
          throw new RefundGuardError('已超出安全重试时限，请核对原退款单和资金流水。')
        }
        // 旧版只有单据 ID，或当前单据已变化。原回执仍可查，不能用旧请求执行新内容。
        if (!isCreate && old.fingerprint !== expectedVersion) {
          throw new RefundGuardError('未查到原退款结果，当前内容与原确认不符。请核对原单和资金流水。')
        }
        if (!body || retryTarget !== target) {
          setRetryTarget(target)
          throw new RefundGuardError('暂未查到退款结果。请稍后核对，也可确认原内容后重试同一笔退款。')
        }
      }
      if (!body) throw new RefundGuardError('未找到待核对的退款。')
      // 执行回执依动作与单据 ID 分区，保持原跨单同键兼容，每张单独立核对。
      const record = old ?? {
        target, fingerprint, createdAt: Date.now(),
        requestKey: isCreate ? createRequestKey('refund-create') : rows.at(-1)?.requestKey ?? createRequestKey('refund-execute'),
      }
      if (!old) save([...rows, record])
      if (isCreate) setBound(record.requestKey)
      guard()
      let result: Result
      try {
        result = typeof body === 'number' ? await executeRefundApi(body, record.requestKey, config, record.fingerprint)
          : await createRefundApi(body, record.requestKey, config)
        if (!Number.isSafeInteger(result?.id) || result.id <= 0 || typeof result.refundNo !== 'string' || !result.refundNo.trim()
          || !isCreate && String(result.id) !== target) {
          throw new RefundGuardError('退款响应不完整，请先核对上次结果。')
        }
      } catch (e) {
        guard()
        // 仅首次明确业务拒绝可释放。再次提交被拒不能证明原请求已失败。
        if (!old && refundRejected(e)) { save(rows); dismiss() }
        throw e
      }
      save(rows.filter(r => r !== old))
      return result
    }
    if (inFlight.has(slot)) throw new RefundGuardError('正在处理退款，请稍后核对。')
    inFlight.add(slot)
    try {
      return await lock.run(run)
    } finally { inFlight.delete(slot) }
  }
  const options = {
    retry: false, networkMode: 'always' as const,
    onSuccess: () => isCreate ? invalidate(qc) : invalidateFinance(qc),
    onError: (e: Error) => {
      if (mounted.current && isCurrent() && saleEntryEpoch() === epoch) toast.error(e.message || '退款结果待确认，请先核对上次结果。')
    },
  }
  const submit = useMutation({ ...options, mutationFn: (body: T) => perform(body) })
  const check = useMutation({ ...options, mutationFn: (record: Pending) => perform(undefined, record) })
  return { ...submit, check, records, retryTarget, bound, dismiss }
}

export const useCreateRefund = (isCurrent: () => boolean, onResolvedElsewhere?: () => void) =>
  useRefundOperation<CreateRefundParams>('refund.order.create', isCurrent, onResolvedElsewhere)
export const useExecuteRefund = (isCurrent: () => boolean, expectedVersion?: string, onResolvedElsewhere?: (target: string) => void) =>
  useRefundOperation<number>('refund.execute', isCurrent, onResolvedElsewhere, expectedVersion)
export function useSubmitRefund() {
  const qc = useQueryClient()
  const epoch = useRefundEpoch()
  return useMutation({ mutationFn: (id: number) => { assertAccess(epoch, 'refund.order.create'); return submitRefundApi(id) }, onSuccess: () => invalidate(qc) })
}
export function useCancelRefund() {
  const qc = useQueryClient()
  const epoch = useRefundEpoch()
  return useMutation({ mutationFn: (id: number) => { assertAccess(epoch, 'refund.order.create'); return cancelRefundApi(id) }, onSuccess: () => invalidate(qc) })
}
