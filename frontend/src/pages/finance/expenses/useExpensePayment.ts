import { useMutation, useQuery } from '@tanstack/react-query'
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { ApiClientError, getApiClientBaseRevision } from '@/api/client'
import { getActiveAccountsApi, getExpenseClaimApi, payExpenseClaimApi, type ExpenseClaim } from '@/api/finance'
import { getOperationRequestStatusApi, type OperationRequestStatus } from '@/api/operation-requests'
import { usePermission } from '@/hooks/usePermission'
import { currentApiEndpoint } from '@/lib/apiEndpoint'
import { financeWindowLock } from '@/lib/financeWindowLock'
import { OPERATION_CLOCK_MARGIN_MS, OPERATION_RETENTION_MS } from '@/lib/criticalTerminalStorage'
import { PERMISSIONS as P } from '@/lib/permission-codes'
import { createRequestKey } from '@/lib/requestKey'
import { saleEntryEpoch, subscribeSaleEntry } from '@/lib/saleEntryOwner'
import { toast } from '@/lib/toast'
import { useAuthStore } from '@/store/authStore'

// 仅保存回查必需的内部主键、原键及摘要。原账户由当前有权读取的启用账户重新匹配。
type Pending = {
  target: number
  own: boolean
  requestKey: string
  createdAt: number
  fingerprint: string
  resultHash: string
}
type Draft = { epoch: number; claim: ExpenseClaim; account: string }
type Task = { check: Pending } | { pay: ExpenseClaim }
class PaymentNotice extends Error {}
const listeners = new Set<() => void>()
const inFlight = new Set<string>()

function subscribe(fn: () => void) {
  listeners.add(fn)
  window.addEventListener('storage', fn)
  return () => { listeners.delete(fn); window.removeEventListener('storage', fn) }
}
function read(slot: string) {
  try { return slot ? localStorage.getItem(slot) : null } catch { return 'unavailable' }
}
function decode(raw: string | null): Pending[] | null {
  if (raw == null) return []
  try {
    const rows: Pending[] = JSON.parse(raw)
    const validDigest = (v: string) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)
    if (!Array.isArray(rows) || new Set(rows.map(r => r.target)).size !== rows.length
      || new Set(rows.map(r => r.requestKey)).size !== rows.length) return null
    for (const r of rows) {
      if (!Number.isSafeInteger(r.target) || r.target <= 0 || typeof r.own !== 'boolean'
        || !Number.isSafeInteger(r.createdAt) || r.createdAt <= 0 || !Number.isFinite(new Date(r.createdAt).getTime())
        || typeof r.requestKey !== 'string' || !/^expense-pay-\d+-[a-z0-9]+$/.test(r.requestKey)
        || !validDigest(r.fingerprint) || !validDigest(r.resultHash)) return null
    }
    return rows
  } catch { return null }
}
async function digest(input: unknown) {
  if (!crypto.subtle) throw new PaymentNotice('当前连接不能安全核对付款，请使用安全连接。')
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(input)))
  return Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, '0')).join('')
}
function fingerprint(key: string, claim: ExpenseClaim, accountId: number) {
  return digest([key, claim.id, claim.claimNo, claim.totalAmount, accountId])
}
function validPayment(value: unknown, id: number): value is { id: number; status: 4; amount: number } {
  const data = value as { id?: number; status?: number; amount?: number } | null
  return data?.id === id && data.status === 4 && typeof data.amount === 'number' && Number.isFinite(data.amount) && data.amount > 0
}
function firstRejection(e: unknown) {
  if (!(e instanceof ApiClientError) || e.data?.uncertain === true) return false
  if ([400, 409].includes(e.status ?? 0) && ['CASH_LEGACY_PRECISION_REVIEW_REQUIRED', 'CASH_PRECISION_INVALID',
    'CASH_AMOUNT_OUT_OF_RANGE', 'VALIDATION_ERROR'].includes(e.code ?? '')) return true
  // 部分既有业务拒绝没有单独的 code，只信任后端明确返回的业务响应。
  return (e.status === 400 && !e.code || e.status === 404 && e.code === 'NOT_FOUND')
    && e.response?.success === false && !e.response.code && e.response.data == null
}
function checkRetryTime(record: Pending) {
  const age = Date.now() - record.createdAt
  if (age < 0 || age >= OPERATION_RETENTION_MS - OPERATION_CLOCK_MARGIN_MS) {
    throw new PaymentNotice('已超出安全重试期限，请联系财务核对报销单和资金流水。')
  }
}

export function useExpensePayment(invalidate: () => void, active: boolean) {
  const { can } = usePermission()
  const userId = useAuthStore(s => s.user?.id)
  const generation = useAuthStore(s => s.sessionGeneration)
  const epoch = useSyncExternalStore(subscribeSaleEntry, saleEntryEpoch)
  const revision = getApiClientBaseRevision()
  const endpoint = currentApiEndpoint()
  const view = can(P.FINANCE_EXPENSE_VIEW)
  const all = can(P.FINANCE_EXPENSE_VIEW_ALL)
  const canPay = view && can(P.FINANCE_EXPENSE_PAY) && can(P.FINANCE_ACCOUNT_VIEW)
  const current = useRef(false)
  useEffect(() => { current.current = true; return () => { current.current = false } }, [])
  const isCurrent = () => current.current && epoch === saleEntryEpoch() && revision === getApiClientBaseRevision()
  const [draft, setDraft] = useState<Draft | null>(null)
  const [retry, setRetry] = useState<{ epoch: number; key: string } | null>(null)
  const target = active && canPay && draft?.epoch === epoch && (all || draft.claim.applicantId === userId) ? draft.claim : null
  const storage = useQuery({
    queryKey: ['expense-payment-owner', epoch],
    queryFn: async () => 'flowcube-expense-pay-v1:' + await digest([endpoint, userId]),
    enabled: !!userId && view, retry: false, gcTime: 0, staleTime: Infinity, networkMode: 'always',
  })
  const slot = storage.data ?? ''
  const raw = useSyncExternalStore(subscribe, () => read(slot))
  const records = decode(raw)
  const pending = view && active ? records?.filter(r => r.own || all) ?? [] : []
  const bound = pending.find(r => r.target === target?.id)
  const accountsQuery = useQuery({
    queryKey: ['finance-accounts', 'active', 'expense-pay', epoch, target?.id],
    queryFn: ({ signal }) => getActiveAccountsApi({ signal, skipGlobalError: true }),
    enabled: !!target, staleTime: 0, gcTime: 0, retry: false,
  })
  const ready = !!target && accountsQuery.isSuccess && !accountsQuery.isFetching && !accountsQuery.isPaused
  const accounts = ready ? accountsQuery.data.filter(a => a.isActive !== false) : []
  const original = useQuery({
    queryKey: ['expense-original-account', epoch, bound?.requestKey, target?.id, accountsQuery.dataUpdatedAt],
    enabled: !!target && !!bound && ready, staleTime: 0, gcTime: 0, retry: false, networkMode: 'always',
    queryFn: async () => {
      const options = await Promise.all(accounts.map(async a =>
        await fingerprint(bound!.requestKey, target!, a.id) === bound!.fingerprint ? String(a.id) : null))
      return options.find(Boolean) || ''
    },
  })
  const account = bound ? original.data ?? '' : draft?.account ?? ''
  const selected = accounts.find(a => String(a.id) === account)
  const retryReady = !!bound && retry?.epoch === epoch && retry.key === bound.requestKey

  // 其他窗口已处理原付款时，撤掉同一张单据的旧确认，不干扰另一张正在填写的报销。
  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key !== slot && event.key != null) return
      const before = decode(event.oldValue)
      const after = decode(event.newValue)
      if (!event.key || !after || !before || before.some(row => row.target === target?.id &&
        !after.some(r => r.target === row.target && r.requestKey === row.requestKey))) {
        setDraft(null)
        setRetry(null)
        invalidate()
      }
    }
    window.addEventListener('storage', sync)
    return () => window.removeEventListener('storage', sync)
  }, [slot, target?.id, invalidate])

  async function perform(task: Task) {
    if (!slot || !records) throw new PaymentNotice('本地付款核对记录不可读，请先核对报销单和账户流水。')
    const id = 'pay' in task ? task.pay.id : task.check.target
    const lockKey = slot + ':' + id
    const busy = '其他窗口正在处理付款，请稍后核对。'
    const lock = financeWindowLock(lockKey, busy, PaymentNotice)
    const old = records.find(r => r.target === id)
    let expected = old
    function guard() {
      lock.check()
      const latest = decode(read(slot))
      if (!isCurrent() || !latest || JSON.stringify(latest.find(r => r.target === id)) !== JSON.stringify(expected) || !view
        || ('pay' in task && (!canPay || target?.id !== id))
        || ('check' in task && (!old || (!all && !old.own) || old.requestKey !== task.check.requestKey))) {
        throw new PaymentNotice('付款信息或权限有变化，请重新核对。')
      }
      return latest
    }
    // 查询或支付仅锁本单，更新列表时短暂串行，避免覆盖另一张单的未确认结果。
    async function save(record?: Pending) {
      const write = () => {
        const next = guard().filter(r => r.target !== id)
        if (record) next.push(record)
        const value = next.length ? JSON.stringify(next) : null
        try {
          if (value) localStorage.setItem(slot, value)
          else localStorage.removeItem(slot)
          if (read(slot) !== value) throw Error()
          expected = record
        } catch {
          throw new PaymentNotice('无法保存付款核对记录，请检查本地存储并核对原单。')
        } finally { listeners.forEach(notify => notify()) }
      }
      if (navigator.locks?.request) return navigator.locks.request(slot, write)
      return financeWindowLock(slot, busy, PaymentNotice).run(async () => write())
    }
    const config = { skipGlobalError: true, automaticReplay: false as const, _authSessionGeneration: generation, _apiBaseRevision: revision }
    async function run() {
      guard()
      if (old) {
        setRetry(null)
        const receipt: OperationRequestStatus & { expenseRequestVersion?: number } =
          await getOperationRequestStatusApi(old.requestKey, `expense.pay.${id}`, config)
        guard()
        if (receipt.status === 'success' && (receipt.expenseRequestVersion === 1 || receipt.expenseRequestVersion == null)) {
          if (receipt.resourceType !== 'expense_claim' || receipt.resourceId !== id || !validPayment(receipt.data, id)
            || await digest([old.requestKey, id, receipt.data.amount]) !== old.resultHash) {
            throw new PaymentNotice('付款结果与原报销单不符，请核对原单和资金流水。')
          }
          await save()
          return { id, message: '上次提交的报销付款已成功，无需重复付款' }
        }
        if (receipt.expenseRequestVersion !== 1) throw new PaymentNotice('当前服务不能确认原付款，请先核对报销单和账户流水。')
        if (receipt.status === 'failed') {
          await save()
          throw new PaymentNotice('已确认原付款失败，可以核对后重新提交。')
        }
        if (receipt.status !== 'not_found') throw new PaymentNotice('付款仍待确认，请稍后核对。')
        checkRetryTime(old)
        if (!('pay' in task) || !retryReady || retry.key !== old.requestKey) {
          setRetry({ epoch, key: old.requestKey })
          throw new PaymentNotice('暂未查到付款结果，请稍后核对，或确认原账户后按原请求重试。')
        }
      }
      if (!('pay' in task) || !selected) throw new PaymentNotice('请重新核对原报销单和付款账户。')
      const claim = task.pay
      const requestKey = old?.requestKey ?? createRequestKey('expense-pay')
      const proof = await fingerprint(requestKey, claim, selected.id)
      guard()
      if (old && proof !== old.fingerprint) throw new PaymentNotice('原付款账户或报销信息不符，请核对原单。')
      const detail = await getExpenseClaimApi(id)
      guard()
      if (detail.id !== id || detail.claimNo !== claim.claimNo || detail.status !== 3 || detail.totalAmount !== claim.totalAmount
        || detail.applicantId !== claim.applicantId || (!all && detail.applicantId !== userId)) {
        invalidate()
        throw new PaymentNotice('报销单已变化，请重新查看原单。')
      }
      const latest = await accountsQuery.refetch()
      guard()
      const account = latest.isSuccess && !latest.isPaused && latest.data.find(a => a.id === selected.id && a.isActive !== false)
      if (!account || account.currentBalance !== selected.currentBalance || account.name !== selected.name) {
        throw new PaymentNotice('付款账户或余额已变化，请重新核对。')
      }
      const record: Pending = old ?? {
        target: id, own: claim.applicantId === userId, requestKey, createdAt: Date.now(),
        fingerprint: proof, resultHash: await digest([requestKey, id, claim.totalAmount]),
      }
      if (!old) await save(record)
      else checkRetryTime(old)
      guard()
      try {
        const result = await payExpenseClaimApi(id, { accountId: selected.id }, requestKey, config)
        if (!validPayment(result, id) || result.amount !== claim.totalAmount) {
          throw new PaymentNotice('付款响应与原报销单不符，请先核对上次结果。')
        }
      } catch (e) {
        guard()
        // 先前有断线时，本次 4xx 不能证明上次没有出款。
        if (!old && firstRejection(e)) {
          await save()
          throw new PaymentNotice(e instanceof Error ? e.message : '付款被拒绝，请核对报销单及付款账户。')
        }
        throw new PaymentNotice('暂不能确认是否已付款，请查询上次结果。')
      }
      await save()
      return { id, message: '付款完成，已记入账户流水' }
    }

    if (inFlight.has(lockKey)) throw new PaymentNotice('正在处理付款，请稍后核对。')
    inFlight.add(lockKey)
    try {
      return await lock.run(run)
    } finally { inFlight.delete(lockKey) }
  }

  const op = useMutation({
    mutationFn: perform,
    networkMode: 'always',
    retry: false,
    onSuccess: result => {
      if (!isCurrent()) return
      setDraft(previous => previous?.claim.id === result.id ? null : previous)
      setRetry(null)
      invalidate()
      toast.success(result.message)
    },
    onError: error => {
      if (isCurrent()) toast.error(error instanceof PaymentNotice ? error.message : '请求未能确认，请重新核对报销单和付款记录。')
    },
  })
  return {
    target, accounts, selected, bound, pending, retryReady,
    storageError: storage.isError || !records, loading: accountsQuery.isFetching, accountError: accountsQuery.isError,
    paying: op.isPending && 'pay' in op.variables, checking: op.isPending && 'check' in op.variables,
    canSubmit: !!slot && !!records && !!selected && (!bound || retryReady)
      && !(op.isPending && ('pay' in op.variables || op.variables.check.target === target?.id)),
    open: (claim: ExpenseClaim) => {
      if (!isCurrent() || !canPay || (!all && claim.applicantId !== userId)) return
      setDraft({ claim, epoch, account: '' })
    },
    close: () => setDraft(null),
    select: (account: string) => { if (!bound) setDraft(prev => prev ? { ...prev, account } : null) },
    pay: () => { if (target) op.mutate({ pay: target }) },
    check: (check: Pending) => op.mutate({ check }),
  }
}
