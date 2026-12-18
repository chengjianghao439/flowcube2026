import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { ApiClientError, getApiClientBaseRevision, subscribeApiClientBaseURL } from '@/api/client'
import { getOperationRequestStatusApi, type OperationRequestStatus } from '@/api/operation-requests'
import { currentApiEndpoint } from '@/lib/apiEndpoint'
import { OPERATION_CLOCK_MARGIN_MS, OPERATION_RETENTION_MS } from '@/lib/criticalTerminalStorage'
import { toast } from '@/lib/toast'
import { hasPermission } from '@/lib/permissions'
import { PERMISSIONS } from '@/lib/permission-codes'
import { createRequestKey } from '@/lib/requestKey'
import { useAuthStore } from '@/store/authStore'
import { useCompanyStore } from '@/store/companyStore'
import { useCompanyQueryKey } from '@/hooks/useCompanyQueryKey'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  getInvoicesApi, createInvoiceApi, updateInvoiceApi, changeInvoiceStatusApi, deleteInvoiceApi,
  getOrderInvoiceTrackingApi, setOrderInvoiceExemptApi,
  type InvoiceQuery, type OrderInvoiceTrackingQuery,
} from '@/api/accounting'
import type { CreateInvoiceParams } from '@/types/accounting'

const QK = 'acct-invoices'
const QK_TRACK = 'acct-invoice-order-tracking'

export const useInvoices = (params: InvoiceQuery) =>
  useQuery({ queryKey: useCompanyQueryKey([QK, 'list', params]), queryFn: () => getInvoicesApi(params) })

export const useOrderInvoiceTracking = (params: OrderInvoiceTrackingQuery, enabled = true) =>
  useQuery({
    queryKey: useCompanyQueryKey([QK_TRACK, params]),
    queryFn: () => getOrderInvoiceTrackingApi(params),
    enabled,
  })

function invalidate(qc: ReturnType<typeof useQueryClient>) {
  qc.invalidateQueries({ queryKey: [QK] })
  qc.invalidateQueries({ queryKey: [QK_TRACK] })
  qc.invalidateQueries({ predicate: ({ queryKey }) => queryKey[0] === 'sale' && queryKey[2] === 'company' })
}

type StatusChange = { id: number; action: 'certify' | 'deduct' | 'redFlush'; invoiceType: number }
type InvoiceWrite = CreateInvoiceParams | StatusChange
type Pending = {
  requestKey: string
  intent: string
  fingerprint: string
  createdAt: number
  invoiceId: number | null
  targetStatus: number | null
}
type Action = 'invoice.create' | 'invoice.status'

class InvoiceGuardError extends Error {}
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
function readPending(raw: string | null, action: Action): Pending[] | null {
  if (raw == null) return []
  try {
    const rows: Pending[] = JSON.parse(raw)
    if (!Array.isArray(rows) || new Set(rows.map(r => r.intent)).size !== rows.length ||
        new Set(rows.map(r => r.requestKey)).size !== rows.length) return null
    for (const r of rows) {
      const targetValid = action === 'invoice.create'
        ? r.invoiceId === null && r.targetStatus === null
        : Number.isSafeInteger(r.invoiceId) && Number(r.invoiceId) > 0 && [2, 3, 4].includes(Number(r.targetStatus))
      if (!targetValid || !/^invoice-\d+-[a-z0-9]+$/.test(r.requestKey) || !/^[a-f0-9]{64}$/.test(r.fingerprint) ||
          !/^[a-f0-9]{64}$/.test(r.intent) || !Number.isSafeInteger(r.createdAt) || r.createdAt <= 0) return null
    }
    return rows
  } catch { return null }
}

// 只保存摘要。来源集合决定哪一笔待核，重试还必须核对完整正文和分摊顺序。
async function digest(input: object) {
  if (!crypto.subtle) throw new InvoiceGuardError('当前连接无法安全核对发票，请使用安全连接后重试')
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(input)))
  return Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, '0')).join('')
}
function intentOf(body: InvoiceWrite) {
  if ('action' in body) return [body.id, body.action]
  const source = body.allocations?.length ? body.allocations : body.sourceId || body.sourceNo ? [body] : []
  if (source.length) return [body.invoiceType, 'orders', source.map(row => String(row.sourceId ?? row.sourceNo)).sort()]
  if (body.invoiceNo) return [body.invoiceType, 'number', body.partyName, body.invoiceCode, body.invoiceNo]
  return [body.invoiceType, 'manual', body.partyName, body.invoiceDate, body.amountWithTax]
}
const inputErrors = new Set([
  'VALIDATION_ERROR', 'INVOICE_DUP', 'INVOICE_AMOUNT_MISMATCH', 'INVOICE_OVER_QUOTA',
  'INVOICE_ORDER_CANCELLED', 'INVOICE_PARTY_MISMATCH', 'INVOICE_STATUS_INVALID', 'INVOICE_ACTION_INVALID',
  'INVOICE_SOURCE_NOT_FOUND', 'INVOICE_SOURCE_INCOMPLETE', 'INVOICE_SOURCE_ID_CONFLICT',
  'INVOICE_SOURCE_TYPE_MISMATCH', 'INVOICE_ALLOCATION_SOURCE_CONFLICT', 'INVOICE_ALLOCATION_SUM_MISMATCH',
])

function useInvoiceWrite<T extends InvoiceWrite>(action: Action, onResolvedElsewhere?: () => void) {
  const qc = useQueryClient()
  const userId = useAuthStore(s => s.user?.id)
  const generation = useAuthStore(s => s.sessionGeneration)
  const companyId = useCompanyStore(s => s.companyId)
  const revision = useSyncExternalStore(subscribeApiClientBaseURL, getApiClientBaseRevision)
  const slot = 'flowcube-invoice-v1:' + JSON.stringify([currentApiEndpoint(), userId, companyId, action])
  const raw = useSyncExternalStore(subscribe, () => read(slot))
  const rows = readPending(raw, action)
  const [bound, setBound] = useState<string | null>(null)
  const current = rows?.find(r => r.requestKey === bound)
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  useEffect(() => {
    function onStorage(e: StorageEvent) {
      if (e.key !== slot || !e.oldValue || read(slot) !== e.newValue) return
      if (bound && readPending(e.oldValue, action)?.some(r => r.requestKey === bound)
          && !readPending(e.newValue, action)?.some(r => r.requestKey === bound)) {
        setBound(null)
        onResolvedElsewhere?.()
        toast.warning('另一窗口已处理此笔发票操作，请核对台账')
      }
      invalidate(qc)
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [slot, action, qc, bound, onResolvedElsewhere])

  async function perform(body?: InvoiceWrite, checkKey?: string) {
    let expected = raw
    function guard() {
      const auth = useAuthStore.getState()
      const user = auth.user
      if (!mounted.current || !user || user.id !== userId || auth.sessionGeneration !== generation
          || getApiClientBaseRevision() !== revision || useCompanyStore.getState().companyId !== companyId
          || !hasPermission(user.permissions, PERMISSIONS.INVOICE_VIEW, user.roleId)
          || (body && !hasPermission(user.permissions, PERMISSIONS.INVOICE_MANAGE, user.roleId))) {
        throw new InvoiceGuardError('账号、权限或账套已变化，请回到原账套核对发票')
      }
      if (read(slot) !== expected) throw new InvoiceGuardError('其他窗口已更新发票操作，请重新核对')
    }
    function save(next: Pending[]) {
      guard()
      expected = next.length ? JSON.stringify(next) : null
      try {
        if (expected) localStorage.setItem(slot, expected)
        else localStorage.removeItem(slot)
        if (read(slot) !== expected) throw Error()
      } catch { throw new InvoiceGuardError('无法保存发票核对记录，请检查本地存储并核对原操作') }
      listeners.forEach(notify => notify())
    }
    const config = { automaticReplay: false as const, _companyScopeId: companyId, _apiBaseRevision: revision, _authSessionGeneration: generation }
    async function run() {
      guard()
      if (!rows) throw new InvoiceGuardError('无法读取上次发票操作，请先核对发票台账和本地存储')
      const [intent, fingerprint] = body ? await Promise.all([digest(intentOf(body)), digest(body)]) : [null, null]
      guard()
      const pending = rows.find(r => body ? r.intent === intent : r.requestKey === checkKey)
      if (body && action === 'invoice.create' && current && current !== pending) {
        throw new InvoiceGuardError('当前登记结果尚未确认，请先核对原操作。如需另开，请关闭后选择其他单据')
      }
      if (pending) {
        if (body) setBound(pending.requestKey)
        if (fingerprint && pending.fingerprint !== fingerprint) throw new InvoiceGuardError('上次发票操作尚未确认，请核对原结果或恢复原内容')
        const lookup = pending.invoiceId == null ? action : action + '.' + pending.invoiceId
        const receipt: OperationRequestStatus & { invoiceRequestVersion?: number } =
          await getOperationRequestStatusApi(pending.requestKey, lookup, config)
        guard()
        if (receipt.invoiceRequestVersion !== 1) throw new InvoiceGuardError('当前服务不能确认原发票操作，请核对台账')
        if (receipt.status === 'success') {
          const data = receipt.data as { id?: number; status?: number } | null
          const id = receipt.resourceId
          if (receipt.resourceType !== 'fin_invoice' || !Number.isSafeInteger(id) || Number(id) <= 0 ||
              (pending.invoiceId == null ? data?.id !== id : pending.invoiceId !== id || data?.status !== pending.targetStatus)) {
            throw new InvoiceGuardError('发票处理结果与原操作不符，请核对台账')
          }
          save(rows.filter(r => r !== pending))
          return
        }
        if (receipt.status === 'failed') {
          save(rows.filter(r => r !== pending))
          throw new InvoiceGuardError('原发票操作已确认失败，请核对内容后再提交')
        }
        if (receipt.status !== 'not_found') throw new InvoiceGuardError('发票操作仍在处理中，请稍后核对')
        if (!body || current !== pending) throw new InvoiceGuardError('暂未查到处理结果，请稍后核对或按原内容重试')
        const elapsed = Date.now() - pending.createdAt
        if (elapsed < 0 || elapsed >= OPERATION_RETENTION_MS - OPERATION_CLOCK_MARGIN_MS) {
          throw new InvoiceGuardError('已超出安全重试时限，请核对发票台账')
        }
      }
      if (!body || !fingerprint || !intent) throw new InvoiceGuardError('当前没有这笔待核对的发票操作')
      const status = 'action' in body ? body : null
      const record = pending ?? {
        requestKey: createRequestKey('invoice'), intent, fingerprint, createdAt: Date.now(), invoiceId: status?.id ?? null,
        targetStatus: !status ? null : status.action === 'certify' ? 2 : status.action === 'deduct' ? 3 : status.invoiceType === 1 ? 4 : 2,
      }
      if (!pending) {
        save([...rows, record])
        setBound(record.requestKey)
      }
      guard()
      try {
        if ('action' in body) {
          const result = await changeInvoiceStatusApi(body.id, body.action, record.requestKey, config)
          if (result?.status !== record.targetStatus) throw new InvoiceGuardError('发票状态未确认，请核对结果')
        } else {
          const result = await createInvoiceApi(body, record.requestKey, config)
          if (!Number.isSafeInteger(result?.id) || result.id <= 0) throw new InvoiceGuardError('登记结果未确认，请核对台账')
        }
      } catch (e) {
        guard()
        // 重试被拒不能证明原操作未提交，不能据此换键。
        if (!pending && e instanceof ApiClientError && e.status === 400 && inputErrors.has(e.code ?? '')
            && e.data?.uncertain !== true) save(rows)
        throw e
      }
      save(rows.filter(r => r !== pending))
    }
    if (inFlight.has(slot)) throw new InvoiceGuardError('发票操作正在处理中，请稍后核对')
    inFlight.add(slot)
    try {
      if (!navigator.locks?.request) return await run()
      return await navigator.locks.request(slot, { ifAvailable: true }, lock => {
        if (!lock) throw new InvoiceGuardError('其他窗口正在处理发票，请稍后核对')
        return run()
      })
    } finally { inFlight.delete(slot) }
  }
  const options = { onSuccess: () => invalidate(qc), retry: false, networkMode: 'always' as const }
  const submit = useMutation({
    ...options, mutationFn: (body: T) => perform(body),
    onError: e => { if (mounted.current && e instanceof InvoiceGuardError) toast.error(e.message) },
  })
  const check = useMutation({ ...options, mutationFn: (key: string) => perform(undefined, key) })
  return { ...submit, pending: raw != null, check, current, records: rows, dismiss: () => setBound(null) }
}

export function useCreateInvoice(onResolvedElsewhere?: () => void) {
  return useInvoiceWrite<CreateInvoiceParams>('invoice.create', onResolvedElsewhere)
}
export function useUpdateInvoice() {
  const qc = useQueryClient()
  return useMutation({ mutationFn: ({ id, d }: { id: number; d: Partial<CreateInvoiceParams> }) => updateInvoiceApi(id, d), onSuccess: () => invalidate(qc) })
}
export function useChangeInvoiceStatus(onResolvedElsewhere?: () => void) {
  return useInvoiceWrite<StatusChange>('invoice.status', onResolvedElsewhere)
}
export function useDeleteInvoice() {
  const qc = useQueryClient()
  return useMutation({ mutationFn: (id: number) => deleteInvoiceApi(id), onSuccess: () => invalidate(qc) })
}
export function useSetOrderInvoiceExempt() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (d: { direction: 'sale' | 'purchase'; orderId: number; exempt: boolean }) => setOrderInvoiceExemptApi(d),
    onSuccess: () => invalidate(qc),
  })
}
