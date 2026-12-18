import { useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import type { OperationRequestStatus } from '@/api/operation-requests'
import { currentApiEndpoint } from '@/lib/apiEndpoint'
import { OPERATION_CLOCK_MARGIN_MS, OPERATION_RETENTION_MS } from '@/lib/criticalTerminalStorage'
import { createRequestKey } from '@/lib/requestKey'
import { subscribeSaleEntry } from '@/lib/saleEntryOwner'
import { useAuthStore } from '@/store/authStore'
import { useCompanyStore } from '@/store/companyStore'
import { cashCents } from './cashCent'

export type PaymentPrefix = 'payment-pay' | 'receipt'
export type Envelope = { slot: string; key: string; createdAt: number; fingerprint: string; revision: string }
export type Stored = Envelope & { raw: string; action: string }
export type Draft = { body: string; label: string }
const prefix = 'flowcube-payment-submit-v1:'
const drafts = new Map<string, Draft & { key: string; owner: string }>()
const sending = new Set<string>()

// 共享存储只保存核对所需的标识和摘要。正文只属于当前服务、员工和登录。
const version = () => {
  const auth = useAuthStore.getState()
  return JSON.stringify([currentApiEndpoint(), auth.sessionGeneration, auth.user?.id])
}
let identity = version(), epoch = 0, revision = 0, listeners = 0
const owner = () => identity + ':' + useCompanyStore.getState().companyId
const signal = new EventTarget()
function notify() { revision++; signal.dispatchEvent(new Event('change')) }
function contextChanged() {
  const next = version()
  if (identity !== next) { identity = next; drafts.clear() }
  epoch++
  notify()
}
subscribeSaleEntry(contextChanged)
useCompanyStore.subscribe((state, old) => { if (state.companyId !== old.companyId) contextChanged() })
function onStorage(event: StorageEvent) { if (!event.key || event.key.startsWith(prefix)) notify() }
function subscribe(fn: () => void) {
  signal.addEventListener('change', fn)
  if (++listeners === 1) window.addEventListener('storage', onStorage)
  return () => {
    signal.removeEventListener('change', fn)
    if (--listeners === 0) window.removeEventListener('storage', onStorage)
  }
}
// 退出、重登或切服务后，调用方仍可能暂时持有原单对象。关闭旧表单，不把原单传给新会话。
export function useSubmissionWindow(open: boolean, onClose: () => void) {
  const key = useSyncExternalStore(subscribe, owner)
  const actor = useSyncExternalStore(subscribe, () => identity)
  const opening = useRef<{ actor: string; closing: boolean } | null>(null)
  const stale = !!opening.current && (opening.current.closing || opening.current.actor !== actor)
  useLayoutEffect(() => {
    if (!open) opening.current = null
    else if (!opening.current) opening.current = { actor, closing: false }
    else if (opening.current.actor !== actor && !opening.current.closing) {
      opening.current.closing = true
      onClose()
    }
  }, [actor, onClose, open])
  return { key, open: open && !stale }
}
// 财务写入仅按当前服务器和员工的一次明确确认执行，连接变化时由员工核对原键。
export const submissionConfig = { skipGlobalError: true, automaticReplay: false } as const
export const useSubmissionRevision = () => useSyncExternalStore(subscribe, () => revision)
export const submissionEpoch = () => epoch
const positive = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0
export const expired = (createdAt: number) => Date.now() < createdAt || Date.now() - createdAt >= OPERATION_RETENTION_MS - OPERATION_CLOCK_MARGIN_MS

async function digest(value: unknown) {
  if (!crypto.subtle) throw Error('请使用安全连接核对资金操作')
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value)))
  return Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, '0')).join('')
}
export async function submissionScope(userId: number, type: 1 | 2) {
  if (!positive(userId)) throw Error('请重新登录后核对资金操作')
  const scope = prefix + await digest([currentApiEndpoint(), userId, type]) + ':'
  // 完成标记使其他窗口的旧稿失效，过期清理和创建共用同一把锁。
  try {
    for (const slot of Object.keys(localStorage)) {
      if (!slot.startsWith(scope)) continue
      const marker = /^done-(\d+)-[a-z0-9]+$/.exec(readSlot(slot) ?? '')
      if (marker && Date.now() - Number(marker[1]) > OPERATION_RETENTION_MS && navigator.locks?.request) {
        void navigator.locks.request(slot, { ifAvailable: true }, lock => {
          if (lock && readSlot(slot) === marker[0]) localStorage.removeItem(slot)
        }).catch(() => { /* 下次再清理 */ })
      }
    }
  } catch { /* 写入前再次检查本地存储。 */ }
  return scope
}
export function validAction(action: string, family: PaymentPrefix) {
  if (family === 'receipt' && action === 'payment.receipt.create') return true
  const match = (family === 'receipt' ? /^payment\.receipt\.settle\.([1-9]\d*)$/ : /^payment\.record\.pay\.([1-9]\d*)$/).exec(action)
  return !!match && positive(Number(match[1]))
}
export function readSlot(slot: string): string | null {
  if (!slot) return null
  try { return localStorage.getItem(slot) } catch { return 'unavailable' }
}
export function decode(scope: string, action: string, family: PaymentPrefix, raw: string | null): Stored | 'damaged' | null {
  if (!scope || !validAction(action, family) || raw === null || /^done-\d+-[a-z0-9]+$/.test(raw)) return null
  try {
    const p: Envelope = JSON.parse(raw)
    if (p.slot === scope + action && typeof p.key === 'string' && p.key.startsWith(family + '-')
      && /^(payment-pay|receipt)-\d+-[a-z0-9]+$/.test(p.key) && positive(p.createdAt)
      && typeof p.fingerprint === 'string' && /^[0-9a-f]{64}$/.test(p.fingerprint)
      && typeof p.revision === 'string' && /^attempt-\d+-[a-z0-9]+$/.test(p.revision)) return { ...p, action, raw }
  } catch { /* 未知状态不得覆盖。 */ }
  return 'damaged'
}
export function storedFor(scope: string, family: PaymentPrefix) {
  const result: Stored[] = []
  if (!scope) return result
  try {
    for (const slot of Object.keys(localStorage)) {
      if (!slot.startsWith(scope)) continue
      const p = decode(scope, slot.slice(scope.length), family, readSlot(slot))
      if (p && p !== 'damaged') result.push(p)
    }
  } catch { /* 具体单据由读写前检查拦截。 */ }
  return result.sort((a, b) => b.createdAt - a.createdAt)
}
export function submittedDraft(p: Stored | null) {
  const draft = p && drafts.get(p.slot)
  return draft && draft.owner === owner() && draft.key === p?.key ? draft : null
}
export function submittedLabel(p: Stored) {
  const kind = p.action === 'payment.receipt.create' ? '新建汇款'
    : p.action.startsWith('payment.record.pay.') ? '按单登记' : '继续核销'
  return submittedDraft(p)?.label ?? kind + ' · 待核记录 ' + p.key.slice(-6)
}
export async function envelope(slot: string, key: string, body: string, original: Stored | null) {
  const createdAt = original?.createdAt ?? Date.now()
  const fingerprint = await digest([slot, key, createdAt, body])
  if (expired(createdAt)) throw Error('已超出安全重试期限，请联系财务核对原单')
  if (original && original.fingerprint !== fingerprint) throw Error('上次提交尚未确认，请查询原单结果或恢复原内容')
  return JSON.stringify({ slot, key, createdAt, fingerprint, revision: createRequestKey('attempt') })
}
export function replaceSlot(slot: string, expected: string | null, draft?: Draft & { key: string; raw: string }) {
  const next = draft?.raw ?? createRequestKey('done')
  if (expected !== readSlot(slot)) throw Error('其他窗口已更新本次操作，请先核对原单')
  try {
    localStorage.setItem(slot, next)
    if (readSlot(slot) !== next) throw Error()
  } catch { throw Error('本地记录不可用，请联系财务核对原单') }
  if (draft) drafts.set(slot, { key: draft.key, label: draft.label, body: draft.body, owner: owner() })
  else drafts.delete(slot)
  notify()
  return next
}
export async function withSubmissionLock(slot: string, fn: () => Promise<void>) {
  if (sending.has(slot)) throw Error('另一窗口正在处理，请稍后核对原单')
  sending.add(slot)
  try {
    if (!navigator.locks?.request) await fn()
    else await navigator.locks.request(slot, { ifAvailable: true }, async lock => {
      if (!lock) throw Error('另一窗口正在处理，请稍后核对原单')
      await fn()
    })
  } finally { sending.delete(slot) }
}

const nonnegative = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0
export function validPaymentResult(action: string, value: unknown, status?: OperationRequestStatus, body?: string) {
  if (!value || typeof value !== 'object') return false
  const d = value as Record<string, unknown>
  const id = Number(action.split('.').at(-1))
  if (action.startsWith('payment.record.pay.')) {
    // 早期登记结果未保存 entryId，与现有财务结果服务使用相同的兼容边界。
    return (!status || (status.resourceType === 'payment_record' && status.resourceId === id))
      && (d.recordId == null || d.recordId === id) && (!('entryId' in d) || positive(d.entryId))
      && nonnegative(d.newPaid) && nonnegative(d.newBalance) && (d.status === 2 || d.status === 3)
  }
  if (!positive(d.id) || typeof d.receiptNo !== 'string' || !d.receiptNo.trim() || !nonnegative(d.balance)
    || !nonnegative(d.settledAmount) || (status && (status.resourceType !== 'payment_receipt' || status.resourceId !== d.id))) return false
  if (action !== 'payment.receipt.create') return d.id === id
  if (!nonnegative(d.amount) || !d.amount) return false
  const amount = cashCents(d.amount), allocated = cashCents(d.settledAmount), balance = cashCents(d.balance)
  return amount != null && allocated != null && balance != null && amount === allocated + balance
    && (!body || amount === cashCents(JSON.parse(body).amount))
}
