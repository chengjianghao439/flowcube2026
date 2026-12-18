import { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { ApiClientError } from '@/api/client'
import { getOperationRequestStatusApi, type OperationRequestStatus } from '@/api/operation-requests'
import { convertExcessToAdvanceApi, createPaymentAdjustmentApi, type PaymentRecord } from '@/api/payments'
import { usePermission } from '@/hooks/usePermission'
import { currentApiEndpoint } from '@/lib/apiEndpoint'
import { OPERATION_CLOCK_MARGIN_MS, OPERATION_RETENTION_MS } from '@/lib/criticalTerminalStorage'
import { money } from '@/lib/format'
import { PERMISSIONS } from '@/lib/permission-codes'
import { createRequestKey } from '@/lib/requestKey'
import { subscribeSaleEntry } from '@/lib/saleEntryOwner'
import { toast } from '@/lib/toast'
import { useAuthStore } from '@/store/authStore'
import { useCompanyStore } from '@/store/companyStore'
import { cashCents } from './cashCent'
import { receiptDecision, retainPaymentAttempt } from './useIdempotentSubmit'

type Kind = 'adjust' | 'convert'
type Form = { amount: string; note: string; adjustType: 'bad_debt' | 'discount' | 'rounding' }
type Target = { slot: string; id: number; kind: Kind; raw: string | null }
type Editor = Target & { form: Form; row: PaymentRecord; epoch: number; opened: number; checkedMissing?: boolean }
type Pending = { slot: string; requestKey: string; createdAt: number; fingerprint: string }

const prefix = 'flowcube-payment-record-v1:'
const validId = (id: number) => Number.isSafeInteger(id) && id > 0
const action = (kind: Kind, id: number) => 'payment.record.' + (kind === 'adjust' ? 'adjust.' : 'convertExcess.') + id
const keyPrefix = (kind: Kind) => kind === 'adjust' ? 'pay-adjust' : 'convert-excess'
const unsafe = (createdAt: number) => Date.now() < createdAt || Date.now() - createdAt >= OPERATION_RETENTION_MS - OPERATION_CLOCK_MARGIN_MS

// 应收应付按原账款和动作区分，不以账套切换为创建新操作的理由。明文只在本次登录的内存保留。
const forms = new Map<string, { key: string; company: number; form: Form }>()
const running = new Set<string>()
const changes = new EventTarget()
let revision = 0, epoch = 0, listeners = 0
function notify() { revision++; changes.dispatchEvent(new Event('change')) }
function onStorage(e: StorageEvent) { if (!e.key || e.key.startsWith(prefix)) notify() }
function subscribe(fn: () => void) {
  changes.addEventListener('change', fn)
  if (++listeners === 1) window.addEventListener('storage', onStorage)
  return () => {
    changes.removeEventListener('change', fn)
    if (--listeners === 0) window.removeEventListener('storage', onStorage)
  }
}
function owner() {
  const auth = useAuthStore.getState()
  return JSON.stringify([currentApiEndpoint(), auth.user?.id, auth.sessionGeneration])
}
let identity = owner()
function reset() {
  const next = owner()
  if (next !== identity) { identity = next; forms.clear() }
  epoch++
  notify()
}
subscribeSaleEntry(reset)
useCompanyStore.subscribe((state, prev) => { if (state.companyId !== prev.companyId) reset() })

async function digest(value: unknown) {
  if (!crypto.subtle) throw Error('请使用安全连接后再操作账款')
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value)))
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('')
}
function read(slot: string) {
  try { return localStorage.getItem(slot) } catch { return 'unavailable' }
}
function parse(target: Target): Pending | null | 'damaged' {
  if (target.raw === null || /^done-\d+-[a-z0-9]+$/.test(target.raw)) return null
  try {
    const p: Pending = JSON.parse(target.raw)
    if (p.slot === target.slot && typeof p.requestKey === 'string' && p.requestKey.startsWith(keyPrefix(target.kind) + '-')
      && /^(pay-adjust|convert-excess)-\d+-[a-z0-9]+$/.test(p.requestKey)
      && validId(p.createdAt) && typeof p.fingerprint === 'string' && /^[0-9a-f]{64}$/.test(p.fingerprint)) return p
  } catch { /* 无法还原的记录不能以新请求覆盖。 */ }
  return 'damaged'
}
function pendingTargets(scope: string): Target[] {
  const result: Target[] = []
  if (!scope) return result
  try {
    for (const slot of Object.keys(localStorage)) {
      if (!slot.startsWith(scope)) continue
      const match = /^payment\.record\.(adjust|convertExcess)\.([1-9]\d*)$/.exec(slot.slice(scope.length))
      if (!match || !validId(Number(match[2]))) continue
      const target: Target = { slot, kind: match[1] === 'adjust' ? 'adjust' : 'convert', id: Number(match[2]), raw: read(slot) }
      if (parse(target)) result.push(target)
    }
  } catch { /* 打开对应原单时再检查存储可用性。 */ }
  return result
}

// 调整动作后缀是原账款编号，回执资源却是调整单，不能混用这两个编号。
function validResult(target: Target, result: unknown, receipt?: OperationRequestStatus) {
  const data = result as {recordId?: number; id: number; adjustNo: string; receiptId: number; receiptNo: string; amount: number}
  if (!data || typeof data.amount !== 'number' || !(data.amount > 0) || cashCents(data.amount) == null) return false
  if ((receipt || data.recordId != null) && data.recordId !== target.id) return false
  if (target.kind === 'adjust') return !!(validId(data.id) && typeof data.adjustNo === 'string' && data.adjustNo
    && (!receipt || (receipt.resourceType === 'payment_adjustment' && receipt.resourceId === data.id)))
  return !!(validId(data.receiptId) && typeof data.receiptNo === 'string' && data.receiptNo
    && (!receipt || (receipt.resourceType === 'payment_record' && receipt.resourceId === target.id)))
}
function rejected(error: unknown) {
  if (!(error instanceof ApiClientError) || error.data?.uncertain) return false
  return [400, 403, 404, 409, 422].includes(error.status ?? 0)
    && (['CASH_PRECISION_INVALID', 'CASH_AMOUNT_OUT_OF_RANGE', 'CASH_LEGACY_PRECISION_REVIEW_REQUIRED',
      'NO_EXCESS_CREDIT', 'VALIDATION_ERROR', 'PERMISSION_DENIED'].includes(error.code ?? '')
    || (error.status === 400 && !error.code || error.status === 404 && error.code === 'NOT_FOUND')
      && error.response?.success === false && !error.response.code && error.response.data == null)
}

export function usePaymentRecordRecovery(type: 1 | 2, invalidate: () => void) {
  useSyncExternalStore(subscribe, () => revision)
  const { can } = usePermission()
  const allowed = (kind: Kind) => can(kind === 'adjust' ? PERMISSIONS.PAYMENT_CONFIRM : PERMISSIONS.PAYMENT_EXECUTE)
  const canCheck = (kind: Kind) => allowed(kind) || can(PERMISSIONS.PAYMENT_VIEW)
  const generation = epoch
  const userId = useAuthStore(s => s.user?.id)
  const company = useCompanyStore(s => s.companyId)
  const [area, setArea] = useState<{ epoch: number; type: number; scope: string }>()
  const [selection, setSelection] = useState<Editor | null>(null)
  const mountedType = useRef<number | null>(null)
  const session = useRef(0)
  useLayoutEffect(() => {
    mountedType.current = type
    session.current++
    let alive = true
    if (userId) void digest([currentApiEndpoint(), userId, type]).then(hash => {
      if (!alive || generation !== epoch) return
      const scope = prefix + hash + ':'
      setArea({ epoch: generation, type, scope })
      // 完成标记使其他窗口的原稿失效。过保留期的旧窗口本身也须重新打开。
      try {
        for (const slot of Object.keys(localStorage)) {
          if (!slot.startsWith(scope)) continue
          const stamp = /^done-(\d+)-[a-z0-9]+$/.exec(read(slot) ?? '')
          if (stamp && Date.now() - Number(stamp[1]) > OPERATION_RETENTION_MS && navigator.locks?.request) {
            // 清理和发送共用一把锁，不能误删另一个窗口刚写入的待核记录。
            void navigator.locks.request(slot, { ifAvailable: true }, lock => {
              if (lock && read(slot) === stamp[0]) localStorage.removeItem(slot)
            }).catch(() => { /* 下次进入时再清理。 */ })
          }
        }
      } catch { /* 创建时重新检查存储是否可写。 */ }
    }, () => { /* 用户操作时提示，不阻断只读账款页。 */ })
    return () => { alive = false; mountedType.current = null }
  }, [generation, userId, type])
  const scope = area?.epoch === generation && area.type === type ? area.scope : ''
  const current = () => mountedType.current === type && generation === epoch
  const editor = selection && selection.epoch === generation && selection.row.type === type && allowed(selection.kind)
    && selection.raw === read(selection.slot) ? selection : null
  const pending = editor && parse(editor)
  const frozen = !!(editor && pending && pending !== 'damaged' && forms.get(editor.slot)?.key === pending.requestKey
    && forms.get(editor.slot)?.company === company)
  const busy = !!editor && running.has(editor.slot)
  const changed = editor?.kind === 'convert' && Number(editor.form.amount) !== editor.row.excessPaidAmount
  // 未命中不等于未执行。新增退货使可转余额增加时，也只能复用原键和原确认额。
  const originalFits = changed && frozen && editor.checkedMissing && Number(editor.form.amount) <= (editor.row.excessPaidAmount ?? 0)
  const blockedChange = changed && !originalFits
  const locked = busy || frozen
  function open(kind: Kind, row: PaymentRecord) {
    if (!current() || !validId(row.id) || row.type !== type || !allowed(kind)) return
    if (!scope) return toast.error('无法安全核对原请求，请检查登录状态和安全连接')
    const slot = scope + action(kind, row.id)
    const target = { slot, kind, id: row.id, raw: read(slot) }
    const p = parse(target)
    if (p === 'damaged') return toast.error('原请求记录不可用，请联系财务核对原单')
    const saved = forms.get(slot)
    const form: Form = p && saved?.key === p.requestKey && saved.company === company ? saved.form
      : { amount: String(kind === 'adjust' ? row.balance : row.excessPaidAmount), note: '', adjustType: 'discount' }
    setSelection({ ...target, row, form, epoch: generation, opened: Date.now() })
  }
  function edit(patch: Partial<Form>) {
    if (editor && !locked && current()) setSelection({ ...editor, form: { ...editor.form, ...patch } })
  }

  async function run(target: Target, submit?: Editor) {
    const { slot, kind, id } = target
    const record = parse(target)
    const ticket = session.current
    const active = () => ticket === session.current && current()
    if (!active() || !scope || slot !== scope + action(kind, id) || running.has(slot)
      || record === 'damaged' || (submit ? !allowed(kind) || blockedChange : !canCheck(kind) || !record)) return
    const previous = record
    let expected = target.raw
    const key = previous?.requestKey ?? createRequestKey(keyPrefix(kind))
    const guard = () => {
      if (!active() || read(slot) !== expected) throw Error('其他窗口已更新原单，请重新核对')
    }
    function write(next: string, close = false) {
      guard()
      localStorage.setItem(slot, next)
      const old = expected
      expected = next
      guard()
      setSelection(value => value?.slot === slot && value.raw === old ? (close ? null : { ...value, raw: next }) : value)
      notify()
    }
    function finish(success: boolean, message: string) {
      // 不删除后立即回到“从未提交”状态，避免另一窗口拿着旧原稿获取新键。
      write(createRequestKey('done'), success || changed)
      forms.delete(slot)
      if (success) { invalidate(); toast.success(message) }
      else toast.error(message)
    }
    async function perform() {
      guard()
      if (!submit) {
        const receipt = await getOperationRequestStatusApi(key, action(kind, id), { automaticReplay: false })
        guard()
        if (!receiptDecision(receipt.status).rotateKey) {
          if (changed) setSelection(value => value?.slot === slot && value.raw === expected
            ? { ...value, checkedMissing: receipt.status === 'not_found' } : value)
          toast.warning(receipt.status === 'pending' ? '上次提交仍在处理中，请稍后查询' : '暂未查到记录，请核对原单和资金流水')
        } else if (receipt.status === 'success') {
          const saved = forms.get(slot)
          if (!validResult(target, receipt.data, receipt) || (saved?.key === key
            && cashCents((receipt.data as { amount: number }).amount) !== cashCents(saved.form.amount))) {
            throw Error('查询结果与原账款不符，请核对原单')
          }
          finish(true, kind === 'adjust' ? '上次账款调整已生效，无需重复调整' : '上次余额转换已完成，无需重复转换')
        } else {
          finish(false, '已确认上次提交失败，请核对后重新提交')
        }
        return
      }

      const { amount, note, adjustType } = submit.form
      const units = cashCents(amount)
      if (units == null || units <= 0n) throw Error('请输入大于零且精确到分的金额')
      const adjustment = { adjustType, amount: Number(amount), reason: note.trim() }
      const conversion = { amount: Number(amount), remark: note.trim() || undefined }
      if (kind === 'adjust' && !adjustment.reason) throw Error('请填写调整原因')
      const createdAt = previous?.createdAt ?? Date.now()
      const fingerprint = await digest([slot, key, createdAt, kind === 'adjust' ? adjustment : conversion])
      guard()
      if (unsafe(createdAt) || unsafe(submit.opened)) throw Error('已超出安全重试期限，请先核对原单')
      if (previous && previous.fingerprint !== fingerprint) throw Error('内容与上次提交不一致，请先核对结果或恢复原内容')
      if (!previous) write(JSON.stringify({ slot, requestKey: key, createdAt, fingerprint }))
      forms.set(slot, { key, company, form: submit.form })
      guard()
      // 立即执行本次确认，不让离线队列在复联、离开页面或换人后自动发送。
      const result = await (kind === 'adjust' ? createPaymentAdjustmentApi(id, adjustment, key)
        : convertExcessToAdvanceApi(id, conversion, key))
      guard()
      if (!validResult(target, result) || cashCents(result.amount) !== units) throw Error('结果与原账款不符，请核对原单')
      finish(true, 'adjustNo' in result ? '账款调整单 ' + result.adjustNo + ' 已生效'
        : '已转为' + (type === 1 ? '供应商预付' : '客户预收') + '余额 ' + result.receiptNo + '（' + money(result.amount) + '）')
    }

    running.add(slot)
    notify()
    try {
      if (!navigator.locks?.request) await perform()
      else await navigator.locks.request(slot, { ifAvailable: true }, async lock => {
        if (!lock) throw Error('另一窗口正在处理这笔账款，请稍后再试')
        await perform()
      })
    } catch (error) {
      if (!active()) return
      const message = error instanceof Error && !(error instanceof DOMException) ? error.message : '无法安全保存原请求，请核对原单'
      if (submit && !retainPaymentAttempt(!!previous, error) && rejected(error) && read(slot) === expected) {
        try { finish(false, message) } catch { toast.error('记录不可用，请核对原单') }
      } else toast.error(message)
    } finally {
      running.delete(slot)
      notify()
    }
  }

  const notices = (editor ? [editor] : pendingTargets(scope)).flatMap(target => {
    const p = parse(target)
    if (!p || p === 'damaged' || !canCheck(target.kind)) return []
    const kind = target.kind === 'adjust' ? '账款调整' : '余额转换'
    const hint = unsafe(p.createdAt) ? '已超出安全重试期限，请联系财务核对。'
      : originalFits ? '可转余额已变化，重试只转换原确认金额。'
        : changed ? '可转余额已变化，请先核对上次结果。'
        : '请先查询上次结果，确认前不要重新录入。'
    return [{ slot: target.slot, pending: running.has(target.slot),
      message: kind + '尚未确认（账款编号 ' + target.id + '）。' + hint, onCheck: () => void run(target) }]
  })
  return {
    editor, open, edit, locked, busy, notices,
    disabled: busy || blockedChange || pending === 'damaged' || !!(pending && unsafe(pending.createdAt)),
    close: () => { if (!busy) setSelection(null) },
    submit: () => { if (editor) void run(editor, editor) },
  }
}
