import { useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { ApiClientError } from '@/api/client'
import { currentApiEndpoint } from '@/lib/apiEndpoint'
import { OPERATION_CLOCK_MARGIN_MS, OPERATION_RETENTION_MS } from '@/lib/criticalTerminalStorage'
import { subscribeSaleEntry } from '@/lib/saleEntryOwner'
import { useAuthStore } from '@/store/authStore'
import { useCompanyStore } from '@/store/companyStore'
import { AppDialog } from '@/components/shared/AppDialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { DatePicker } from '@/components/shared/DatePicker'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { createPaymentApi } from '@/api/payments'
import { getOperationRequestStatusApi } from '@/api/operation-requests'
import { cashCents } from './cashCent'
import { isUncertainError } from './useIdempotentSubmit'
import { UncertainSubmitNotice } from './UncertainSubmitNotice'
import { createRequestKey } from '@/lib/requestKey'
import { todayYmd, shiftYmd, beijingYmd } from '@/lib/dateTime'
import { toast } from '@/lib/toast'
import { usePaymentViewInvalidation } from './usePaymentViewInvalidation'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import { SupplierFinder } from '@/components/finder/SupplierFinder'

/** 与后端 payments.service.createManual 的 beginCreationOperationRequest action 一致（回执查询用） */
const CREATE_ACTION = 'payment.record.create'


/** 与后端 constants/settlementType.js 对齐：1现结 2月结 */
const SETTLE_CASH = 1
const SETTLE_MONTHLY = 2
/** 月结默认账期，与后端 normalizeTermsDays 的月结默认值一致 */
const MONTHLY_TERMS_DAYS = 30
// 这里是整笔账款的总额，服务端 createManual 按分核对。
const AMOUNT_STEP = '0.01'

/**
 * 现结当天到期；月结按默认账期 30 天。与后端 buildDueDateSql 的推算口径一致。
 * 日期一律经 lib/dateTime.ts 的北京原语（业务日期唯一时区），不要自己拼 getFullYear——
 * 见 tests/frontend-date-source-contract.test.js 的守卫。
 */
function defaultDueDate(settlementType: number) {
  const today = todayYmd()
  return settlementType === SETTLE_CASH ? today : shiftYmd(today, MONTHLY_TERMS_DAYS)
}

/** 无单据应付的单号：手工录入没有来源单据，给一个人可读、可检索的默认值，允许改 */
function defaultOrderNo() {
  return `AP-${beijingYmd().replace(/-/g, '')}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`
}

// 「未确认」与「确定失败」必须分开（判定见 useIdempotentSubmit 的 isUncertainError）：
// 建账款没有业务唯一约束兜底（手工账款 order_id 恒 NULL，UNIQUE(type, order_id) 对多个 NULL 不生效），
// 防重复**完全**依赖请求键。传输层失败时服务器可能已经建好了，换键再录一次就会落两条同金额应付。

export interface ManualPayableInitialValues {
  orderNo?: string
  partyId?: number | null
  partyName?: string
  totalAmount?: string
  remark?: string
}

interface Props {
  open: boolean
  onClose: () => void
  initialValues?: ManualPayableInitialValues | null
}

// 仅首次明确的业务拒绝允许纠正输入。任何已有待核请求都须保留原键和原文。
function firstRejection(e: unknown): e is ApiClientError {
  if (!(e instanceof ApiClientError) || e.data?.uncertain === true || isUncertainError(e)) return false
  if (e.status === 403 && e.code === 'PERMISSION_DENIED' && e.data?.permission === PERMISSIONS.PAYMENT_CREATE) return true
  if ([400, 422].includes(e.status ?? 0) && ['VALIDATION_ERROR', 'CASH_PRECISION_INVALID', 'CASH_AMOUNT_OUT_OF_RANGE'].includes(e.code ?? '')) return true
  return (e.status === 400 && !e.code || e.status === 404 && e.code === 'NOT_FOUND')
    && e.response?.success === false && !e.response.code && e.response.data == null
}

type Draft = {
  orderNo: string; partyId: number | null; partyName: string; totalAmount: string
  settlementType: number; dueDate: string; dueTouched: boolean; remark: string
}
type Pending = { slot: string; requestKey: string; fingerprint: string; createdAt: number }
type Mode = 'submit' | 'check'
const prefix = 'flowcube-manual-payable-v1:'
const unsafeRetry = '已过安全重试期限或本机时间异常，请联系财务核对应付账款和原单。'
function outsideRetryWindow(record: Pending) {
  const age = Date.now() - record.createdAt
  return age < 0 || age >= OPERATION_RETENTION_MS - OPERATION_CLOCK_MARGIN_MS
}
const unknownResult = '提交结果未确认，请先查询上次结果。如需重试，请沿用原单号、供应商、金额和到期日等全部原内容。'

// 仅本次登录的内存保留正文。账套或权限变化时重置窗口，恢复原上下文后才可重新使用原稿。
const drafts = new Map<string, { key: string; company: number; draft: Draft }>()
const running = new Map<string, Mode>()
const changes = new EventTarget()
const notify = () => changes.dispatchEvent(new Event('change'))
function subscribe(fn: () => void) {
  changes.addEventListener('change', fn)
  window.addEventListener('storage', fn)
  return () => { changes.removeEventListener('change', fn); window.removeEventListener('storage', fn) }
}
function identity() {
  const auth = useAuthStore.getState()
  return JSON.stringify([currentApiEndpoint(), auth.sessionGeneration, auth.user?.id])
}
let owner = identity(), epoch = 0
function ownerChanged() {
  const next = identity()
  if (owner !== next) { owner = next; drafts.clear() }
  epoch++
  notify()
}
subscribeSaleEntry(ownerChanged)
useCompanyStore.subscribe((state, prev) => { if (state.companyId !== prev.companyId) ownerChanged() })

async function digest(value: unknown) {
  if (!crypto.subtle) throw Error('无法安全核对应付请求，请使用安全连接。')
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value)))
  return Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, '0')).join('')
}
function read(slot: string) {
  if (!slot) return null
  try { return localStorage.getItem(slot) } catch { return 'unavailable' }
}
function parse(slot: string, raw: string | null): Pending | null {
  if (!raw) return null
  try {
    const p: Pending = JSON.parse(raw)
    if (p.slot === slot && typeof p.requestKey === 'string' && typeof p.fingerprint === 'string'
      && /^payable-\d+-[a-z0-9]+$/.test(p.requestKey) && /^[a-f0-9]{64}$/.test(p.fingerprint)
      && Number.isSafeInteger(p.createdAt) && p.createdAt > 0) return p
  } catch { /* 损坏或不可读时不以新请求覆盖。 */ }
  return null
}

export function CreateManualPayableDialog(props: Props) {
  const generation = useSyncExternalStore(subscribe, () => epoch)
  if (!props.open) return null
  return <PayableSource key={props.initialValues?.orderNo} {...props} generation={generation} />
}

type SourceProps = Props & { generation: number }
function PayableSource(props: SourceProps) {
  const company = useCompanyStore(s => s.companyId)
  const [opened] = useState(() => ({ owner, company }))
  // 收货页持有运费预填值。切换范围后即使新员工也有创建权，旧窗不能继续带出原任务内容。
  const stale = !!props.initialValues && (owner !== opened.owner || opened.company !== company)
  return <PayableForm key={props.generation} {...props} stale={stale} />
}

function PayableForm({ open, onClose, initialValues, generation, stale }: SourceProps & { stale: boolean }) {
  const idPrefix = useId(), formId = idPrefix + '-manual-payable-create-form'
  const { can } = usePermission()
  const canCreate = !stale && can(PERMISSIONS.PAYMENT_CREATE)
  const canCheck = canCreate || (!stale && can(PERMISSIONS.PAYMENT_VIEW))
  const canPickSupplier = can(PERMISSIONS.SUPPLIER_VIEW)
  const userId = useAuthStore(s => s.user?.id)
  const company = useCompanyStore(s => s.companyId)
  const invalidatePaymentViews = usePaymentViewInvalidation()
  const [supplierFinderOpen, setSupplierFinderOpen] = useState(false)
  const [requestKey, setRequestKey] = useState(() => createRequestKey('payable'))
  const [error, setError] = useState('')
  const [slot, setSlot] = useState('')
  const [draft, setDraft] = useState<Draft>(() => {
    const init = canCreate ? initialValues : null
    return { orderNo: init?.orderNo || defaultOrderNo(), partyId: init?.partyId ?? null, partyName: init?.partyName || '',
      totalAmount: init?.totalAmount || '', settlementType: SETTLE_CASH, dueDate: defaultDueDate(SETTLE_CASH),
      dueTouched: false, remark: init?.remark || '' }
  })
  const source = initialValues?.orderNo ?? null
  const alive = useRef(false)
  const completed = useRef(false)
  const [needsReview, setNeedsReview] = useState(false)
  const current = () => alive.current && !completed.current && generation === epoch
  useLayoutEffect(() => {
    alive.current = true
    // 账款为全局业务。账套切换不能为同一笔旧操作另开一个键。
    if (userId && canCheck) {
      void digest([currentApiEndpoint(), userId, source]).then(hash => {
        if (alive.current && generation === epoch) setSlot(prefix + hash)
      }, () => { if (alive.current) setError('无法安全核对应付请求，请检查客户端和安全连接。') })
    }
    return () => { alive.current = false }
  }, [userId, source, generation, canCheck])
  useLayoutEffect(() => {
    if (!slot) return
    // 另一窗口查明结果后即使已经移除本地记录，也不能把仍打开的旧表单当作一笔新建。
    function retire() {
      completed.current = true
      setNeedsReview(true)
    }
    function otherWindow(e: StorageEvent) {
      if (e.newValue === null && (e.key === slot || e.key === null)) retire()
    }
    function otherForm(e: Event) {
      if ((e as CustomEvent).detail !== completed) retire()
    }
    changes.addEventListener(slot, otherForm)
    window.addEventListener('storage', otherWindow)
    return () => {
      changes.removeEventListener(slot, otherForm)
      window.removeEventListener('storage', otherWindow)
    }
  }, [slot])
  const raw = useSyncExternalStore(subscribe, () => read(slot))
  const busy = useSyncExternalStore(subscribe, () => running.get(slot))
  const pending = parse(slot, raw)
  const expired = pending && outsideRetryWindow(pending)
  const damaged = raw !== null && !pending
  const saved = drafts.get(slot)
  const frozen = canCreate && saved && saved.key === pending?.requestKey && saved.company === company ? saved.draft : null
  const locked = needsReview || !!busy || !!frozen || !canCreate || damaged || !slot
  const displayed = frozen ?? draft
  const { orderNo, partyId, partyName, totalAmount, dueDate, settlementType, dueTouched, remark } = displayed
  function edit(fields: Partial<Draft>) {
    if (!locked && current()) setDraft(value => ({ ...value, ...fields }))
  }

  async function run(mode: Mode) {
    if (!current() || !slot || damaged || running.has(slot) || (mode === 'submit' ? !canCreate : !canCheck || !pending)) return
    const key = pending?.requestKey ?? requestKey
    let expected = raw
    function guard() {
      if (!current() || read(slot) !== expected) throw Error('上次应付状态已变化，请重新核对。')
    }
    function clear() {
      guard()
      localStorage.removeItem(slot)
      if (read(slot) !== null) throw Error('无法清除原请求，请继续核对。')
      drafts.delete(slot)
      if (frozen) setDraft(frozen)
      changes.dispatchEvent(new CustomEvent(slot, { detail: completed }))
      notify()
    }
    function finish(message: string) {
      clear()
      completed.current = true
      invalidatePaymentViews()
      toast.success(message)
      onClose()
    }
    async function perform() {
      guard()
      if (mode === 'check') {
        const receipt = await getOperationRequestStatusApi(key, CREATE_ACTION)
        guard()
        if (receipt.status === 'success') {
          finish('上次提交的应付账款已创建成功，无需重复录入')
        } else if (receipt.status === 'failed') {
          clear()
          setRequestKey(createRequestKey('payable'))
          setError('已确认上次提交失败，可以放心重试。')
        } else {
          setError(receipt.status === 'pending' ? '上次提交仍在服务器处理中，请稍后再点「查询上次结果」。'
            : !canCreate ? '暂未查到上次提交结果，请稍后再查或联系财务核对。'
            : '当前还查不到这次提交，可能仍在处理中或没有送达。请勿改动原内容。按相同内容再次点击「创建」，系统会识别为同一笔，不会重复入账。')
        }
        return
      }

      const payload: Parameters<typeof createPaymentApi>[0] = {
        type: 1, orderNo: orderNo.trim(), ...(partyId ? { partyId } : {}), partyName: partyName.trim(),
        totalAmount: Number(totalAmount), settlementType: settlementType === SETTLE_MONTHLY ? SETTLE_MONTHLY : SETTLE_CASH,
        dueDate: dueDate || undefined, remark: remark || undefined,
      }
      const createdAt = pending?.createdAt ?? Date.now()
      const fingerprint = await digest([slot, key, createdAt, payload])
      guard()
      if (pending) {
        if (outsideRetryWindow(pending)) throw Error(unsafeRetry)
        if (fingerprint !== pending.fingerprint) throw Error('填写内容与原应付不一致。请先核对上次结果，或恢复完整原内容再试。')
      } else {
        expected = JSON.stringify({ slot, requestKey: key, fingerprint, createdAt })
        localStorage.setItem(slot, expected)
        guard()
      }
      drafts.set(slot, { key, company, draft: displayed })
      notify()
      guard()
      try {
        const result = await createPaymentApi(payload, key)
        if (!result || !Number.isSafeInteger(result.id) || result.id <= 0 || result.settlementType !== payload.settlementType)
          throw Error('创建结果与原应付不符。')
      } catch (e) {
        guard()
        // 已有未确认请求时，即使此次重试收到 4xx 也不能证明前一次没有入账。
        if (!pending && firstRejection(e)) {
          clear()
          setError(e.message)
        } else {
          setError(!pending && e instanceof Error && !isUncertainError(e) ? e.message + '。' + unknownResult : unknownResult)
        }
        return
      }
      guard()
      finish(`应付账款 ${payload.orderNo} 已创建`)
    }

    setError('')
    running.set(slot, mode)
    notify()
    try {
      if (!navigator.locks?.request) await perform()
      else await navigator.locks.request(slot, { ifAvailable: true }, async lock => {
        if (!lock) throw Error('另一窗口正在处理这笔应付，请稍后核对。')
        await perform()
      })
    } catch (e) {
      if (current()) setError(mode === 'check' ? '查询上次结果失败，请稍后再试。'
        : e instanceof Error && !(e instanceof DOMException) ? e.message : '本地应付记录不可用，请先核对上次结果。')
    } finally {
      running.delete(slot)
      notify()
    }
  }

  function submit(e: React.FormEvent) {
    e.preventDefault()
    if (!current() || !canCreate || running.has(slot)) return
    if (!orderNo.trim()) { setError('请填写单号'); return }
    if (!partyName.trim()) { setError('请填写供应商名称'); return }
    if (!(Number(totalAmount) > 0)) { setError('金额必须大于 0'); return }
    if (cashCents(totalAmount) === null) { setError('应付金额需精确到分，请核对输入。'); return }
    void run('submit')
  }

  return (
    <>
    <AppDialog formDialog descriptionInHeader description="没有采购单/运费单可挂的应付（零星费用、押金、线下结算的采购）在这里录入。"
      open={open}
      onOpenChange={v => { if (!v) onClose() }}
      dialogId="manual-payable-create"
      title="新建应付账款（无单据）"
      defaultWidth={720}
      defaultHeight={620}
      minWidth={560}
      minHeight={480}
      footer={
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={onClose}>取消</Button>
          {canCreate && <Button type="submit" form={formId} disabled={needsReview || !!busy || !!expired || damaged || !slot}>
            {busy === 'submit' ? '创建中…' : '创建'}
          </Button>}
        </div>
      }
    >
      <form id={formId} onSubmit={submit} className="min-h-full">
        {stale && <p role="alert" className="mb-4 text-sm text-destructive-ink">登录身份或账套已切换，请从当前收货任务重新打开运费应付。</p>}
        {needsReview && <p role="alert" className="mb-4 text-sm text-destructive-ink">另一窗口已更新应付记录。请先核对原单和应付账款，确需新建时再重新打开。</p>}
        {!needsReview && pending && busy !== 'submit' && (
          <div className="mb-4">
            <UncertainSubmitNotice
              visible
              pending={busy === 'check'}
              onCheck={() => void run('check')}
              message={expired ? unsafeRetry : error || (!canCreate ? '提交结果未确认，请先查询上次结果。'
                : frozen ? unknownResult : '提交结果未确认，请先查询上次结果。仅保留了原请求摘要，如需重试请恢复完整原内容。')}
            />
          </div>
        )}

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div className="space-y-1">
            <Label htmlFor={`${idPrefix}-order-no`}>单号 *</Label>
            <Input disabled={locked} id={`${idPrefix}-order-no`} value={orderNo} onChange={(e: React.ChangeEvent<HTMLInputElement>) => edit({ orderNo: e.target.value })} placeholder="如 AP-20260926-0001" />
          </div>
          <div className="space-y-1">
            <Label htmlFor={`${idPrefix}-party`}>供应商 *</Label>
            <div className="flex items-center gap-2">
              <Input
                disabled={locked}
                id={`${idPrefix}-party`}
                value={partyName}
                onChange={(e: React.ChangeEvent<HTMLInputElement>) => edit({ partyName: e.target.value, partyId: null })}
                placeholder="输入供应商名称"
              />
              {canPickSupplier && !locked && (
                <Button type="button" size="sm" variant="outline" onClick={() => setSupplierFinderOpen(true)}>
                  选择供应商
                </Button>
              )}
            </div>
            {partyId ? (
              <p className="text-xs text-muted-foreground">已关联供应商档案（ID #{partyId}），可进入往来明细账与月结对账</p>
            ) : null}
          </div>
          <div className="space-y-1">
            <Label htmlFor={`${idPrefix}-amount`}>金额 *</Label>
            <Input disabled={locked} id={`${idPrefix}-amount`} type="number" min={AMOUNT_STEP} step={AMOUNT_STEP} value={totalAmount} onChange={(e: React.ChangeEvent<HTMLInputElement>) => edit({ totalAmount: e.target.value })} placeholder="本次应付金额" />
          </div>
          <div className="space-y-1">
            <Label htmlFor={`${idPrefix}-settlement`}>结算方式 *</Label>
            <Select
              disabled={locked}
              value={String(settlementType)}
              onValueChange={v => {
                const next = Number(v)
                edit({ settlementType: next })
                // 未手工改过到期日就跟着结算方式走，避免「现结却显示 30 天后到期」的矛盾组合
                if (!dueTouched) edit({ dueDate: defaultDueDate(next) })
              }}
            >
              <SelectTrigger id={`${idPrefix}-settlement`} className="h-9 w-full"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value={String(SETTLE_CASH)}>现结（进「现结供应商账款」页）</SelectItem>
                <SelectItem value={String(SETTLE_MONTHLY)}>月结（进「月结供应商对账」页）</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1">
            <Label htmlFor={`${idPrefix}-due-date`}>到期日</Label>
            <DatePicker disabled={locked} id={`${idPrefix}-due-date`} value={dueDate} onChange={v => edit({ dueDate: v, dueTouched: true })} />
          </div>
          <div className="space-y-1 sm:col-span-2">
            <Label htmlFor={`${idPrefix}-remark`}>备注</Label>
            <Input disabled={locked} id={`${idPrefix}-remark`} value={remark} onChange={(e: React.ChangeEvent<HTMLInputElement>) => edit({ remark: e.target.value })} placeholder="选填：为什么没有单据、对应哪笔业务" />
          </div>
        </div>
        {!needsReview && (damaged || (error && !pending)) && <p role="alert" className="mt-4 text-sm text-destructive-ink">{damaged ? '原应付记录不可用，请联系财务核对，暂不允许创建。' : error}</p>}
      </form>
    </AppDialog>
    {supplierFinderOpen && !locked && (
      <SupplierFinder
        open={supplierFinderOpen}
        onClose={() => setSupplierFinderOpen(false)}
        onConfirm={s => { edit({ partyId: s.id, partyName: s.name }); setSupplierFinderOpen(false) }}
      />
    )}
    </>
  )
}
