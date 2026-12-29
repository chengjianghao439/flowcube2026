import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ApiClientError } from '@/api/client'
import { useAuthStore } from '@/store/authStore'
import {
  decode, envelope, expired, readSlot, replaceSlot, storedFor, submissionEpoch, submissionScope,
  submittedDraft, submittedLabel, useSubmissionRevision, validAction, validPaymentResult,
  withSubmissionLock, type PaymentPrefix, type Stored,
} from './paymentSubmissionStorage'
import { createRequestKey } from '@/lib/requestKey'
import { getOperationRequestStatusApi } from '@/api/operation-requests'
import { toast } from '@/lib/toast'

/**
 * 「结果未确认」与「确定失败」必须分开——这是付款/核销/退款这几个入口最容易造成重复提交的一处。
 *
 * 判错的代价是不对称的：把「确定失败」误判成未确认，只是让用户多点一次查询；
 * 把「未确认」误判成确定失败并换掉请求键，就会让**服务器可能已经做成的那一笔**被当成新的一笔
 * 再做一次——重复付款、重复核销。所以下面只在能确定「这次没成功」时才动请求键。
 */
export function isUncertainError(e: unknown) {
  const err = e as { code?: string | null; status?: number | null } | null
  const code = err?.code ?? null
  if (code === 'REQUEST_TIMEOUT' || code === 'NETWORK_ERROR') return true
  // 服务器 5xx（网关/代理中断、上游异常、连接被重置后由网关兜成 502/504 等）：
  // 请求**可能已经到达并执行**，只是响应没能回来。5xx 一律按「未确认」处理——
  // **不区分有没有业务码**（实现上只看状态码区间），因为服务端异常本身就不能证明提交没做成。
  // 若判成「确定失败」就会换掉请求键，把可能已经做成的那一笔当成新的一笔再做一次。
  // 2026-09-29 实测：转采购单在「后端已建单、连接被中断」时前端收到 500 → 被判确定失败
  // → 重试换了新键 → **又建了一张采购单**。宁多查一次回执，也不重复提交。
  const status = err?.status ?? null
  return typeof status === 'number' && status >= 500 && status <= 599
}

type SubmitFailure = 'uncertain' | 'rejected'

/**
 * 「查到的回执」对应的下一步动作，是这段逻辑里唯一允许换请求键的判定点。抽成纯函数以便直接测。
 *
 * 只有 `failed` 能确定「这次没做成」：它是服务端**明确写下的失败行**（failOperationRequest），
 * 能写成这行就说明那次请求的事务已经结束（未结束的事务会挡住这次 UPDATE），所以换键重提不会重复。
 *
 * `not_found` **绝不能**当成「没做成」。幂等记录的 PENDING 行是在业务事务里插入的
 * （backend/src/utils/operationRequest.js 的 beginOperationRequest 用业务事务的连接），
 * 事务提交前**另一个连接读不到**——上次提交超时但服务端仍在处理时，查回执必然得到 not_found。
 * 此时换键重提就是把同一笔付款/核销再做一遍。保持原键则两种情况都安全：
 * 已成功→服务端回放上次结果；真没送到→同键就是第一次提交。
 */
export function receiptDecision(status: 'pending' | 'success' | 'failed' | 'not_found') {
  return status === 'success' || status === 'failed'
    ? { rotateKey: true, keepUncertain: false }
    : { rotateKey: false, keepUncertain: true }
}

// 工资发放沿用原单次提交方式。
export function useIdempotentSubmit({ prefix }: { action: string; prefix: string }) {
  const keyRef = useRef(createRequestKey(prefix))
  // state 管渲染（提示条），ref 供回调判定：补录弹窗的确认回调是旧渲染里存下的函数，读 state 会过期
  const [uncertain, setUncertain] = useState(false)
  const uncertainRef = useRef(false)
  const markUncertain = (v: boolean) => { uncertainRef.current = v; setUncertain(v) }

  /** 这次提交已有确定结果（做成或确定没做），下一次提交用新键 */
  const rotate = () => { keyRef.current = createRequestKey(prefix) }

  /** 在 mutation 的 onSuccess 里调用；返回的键才是这次操作留下的身份 */
  const settle = () => { markUncertain(false); rotate() }

  /** 在 mutation 的 onError 里调用，判定这次失败的性质并据此决定是否换键 */
  const classify = (e: unknown): SubmitFailure => {
    if (isUncertainError(e)) { markUncertain(true); return 'uncertain' }
    markUncertain(false)
    rotate()
    return 'rejected'
  }

  const isUncertain = useCallback(() => uncertainRef.current, [])
  return { keyRef, uncertain, uncertainRef, isUncertain, classify, settle }
}

// 一次重试被拒，只能证明这次没有执行，不能否定原来丢失响应的那笔提交。
export function retainPaymentAttempt(retry: boolean, error: unknown) {
  const code = (error as { code?: string } | null)?.code
  return retry || isUncertainError(error) || code === 'REQUEST_IN_PROGRESS' || code === 'REQUEST_BODY_CONFLICT'
}

// 网关超时、连接关闭或没有拿到 HTTP 应答，都无法证明资金事务未执行。
function interruptedResponse(error: unknown) {
  if (error instanceof ApiClientError && !error.status && !error.code) return true
  const e = error as { status?: number; code?: string; data?: { uncertain?: boolean } } | null
  return e?.status === 408 || e?.status === 499 || e?.code === 'ERR_CANCELED' || !!e?.data?.uncertain
}

type WindowState = { id: symbol; slot: string; raw: string | null; opened: number }

/** 保留同键跨单的旧约定。动作必须精确到原账款、原汇款或本方向的新建入口。 */
export function usePaymentSubmission<T>({ action, prefix, open, type, allowed, canCheck, content, onSuccess, onRecovered }: {
  action: string
  prefix: PaymentPrefix
  open: boolean
  type: 1 | 2
  allowed: boolean
  canCheck: boolean
  content: string
  onSuccess: (result: T, sameTarget: boolean, label: string) => void
  onRecovered: (sameTarget: boolean) => void
}) {
  const revision = useSubmissionRevision()
  const userId = useAuthStore(s => s.user?.id)
  const [scope, setScope] = useState('')
  const [view, setView] = useState<WindowState | null>(null)
  const [isPending, setPending] = useState(false)
  const [checking, setChecking] = useState('')
  const nextKey = useRef('')
  const active = useRef('')
  const confirmation = useRef(0)
  const mounted = useRef(false)
  const epoch = submissionEpoch()
  const current = () => mounted.current && epoch === submissionEpoch()

  useLayoutEffect(() => {
    mounted.current = true
    let alive = true
    if (userId) void submissionScope(userId, type).then(value => {
      if (alive) setScope(value)
    }, () => { /* 确认操作时说明原因，读取账款不受影响。 */ })
    return () => { alive = mounted.current = false }
  }, [userId, type])
  const slot = scope && validAction(action, prefix) ? scope + action : ''
  useLayoutEffect(() => {
    setView(open && slot ? { id: Symbol(), slot, raw: readSlot(slot), opened: Date.now() } : null)
  }, [slot, open])
  // 透支确认时可以查看其他单据，关窗或失权后先前弹出的确认不得继续。
  useLayoutEffect(() => () => { confirmation.current++ }, [allowed])

  const raw = readSlot(slot)
  const parsed = decode(scope, action, prefix, raw)
  const own = parsed && parsed !== 'damaged' ? parsed : null
  const stale = !!view && view.slot === slot && view.raw !== raw && !own
  const latest = useRef({ action, allowed, canCheck, content, view, own })
  latest.current = { action, allowed, canCheck, content, view, own }
  const isUncertain = useCallback(() => !!latest.current.own, [])
  const restore = useCallback(() => {
    const raw = readSlot(slot)
    if (raw?.startsWith('done-')) return null
    const entry = decode(scope, action, prefix, raw)
    if (!entry || entry === 'damaged') return
    return submittedDraft(entry)?.body
  }, [scope, action, prefix, slot])

  function sameWindow(target: string) {
    const now = latest.current
    return current() && open && !!view && now.view?.id === view.id && now.content === content && target === now.action
  }
  function observe(target: string, next: string) {
    setView(v => v && v.id === view?.id && v.slot === target ? { ...v, raw: next } : v)
  }
  function finish(target: string, expected: string, key: string, same: boolean) {
    const done = replaceSlot(target, expected)
    if (nextKey.current === key) nextKey.current = ''
    if (same) observe(target, done)
  }

  // 发送在本次点击中执行。异步算摘要和等待窗口锁之后都要复查当前员工与原请求。
  function prepare(body: object, label: string, send: (key: string) => Promise<T>) {
    if (!allowed || !current() || active.current) return
    if (!view || !slot || view.slot !== slot) {
      toast.error('请检查登录状态和安全连接，再核对原单')
      return
    }
    if (own?.conflict) {
      toast.warning('本次内容与原操作不一致，请先查询上次结果')
      return
    }
    if (parsed === 'damaged' || stale || expired(view.opened) || readSlot(slot) !== raw) {
      toast.warning('原操作状态已变化，请先核对原单')
      return
    }
    const serialized = JSON.stringify(body)
    const known = submittedDraft(own)
    if (known && known.body !== serialized) {
      toast.warning('上次提交尚未确认，请先查询原单结果，或恢复原内容后重试')
      return
    }
    const key = own?.key ?? ((!raw && nextKey.current) || createRequestKey(prefix))
    const ticket = ++confirmation.current
    const guard = () => {
      if (!current() || !latest.current.allowed || expired(view.opened)) throw Error('操作权限或窗口已变化，请重新核对原单')
    }
    async function write(checkLock: () => void) {
      guard()
      const encoded = await envelope(slot, key, serialized, own)
      guard()
      checkLock()
      const expected = replaceSlot(slot, raw, { key, label, body: serialized, raw: encoded })
      observe(slot, expected)
      if (!own) nextKey.current = key
      checkLock()
      let result: T
      try { result = await send(key) }
      catch (error) {
        if (!current() || readSlot(slot) !== expected) return
        checkLock()
        if ((error as { code?: string } | null)?.code === 'REQUEST_BODY_CONFLICT') {
          // 查询到的是此前的另一笔提交。跨窗仍只保存原标识、摘要及冲突标记。
          const updated = JSON.stringify({ ...JSON.parse(encoded), conflict: true })
          observe(slot, replaceSlot(slot, expected, { key, label, body: serialized, raw: updated }))
          return
        }
        if (!retainPaymentAttempt(!!own, error) && !interruptedResponse(error)) {
          finish(slot, expected, key, sameWindow(action))
        }
        if (!isUncertainError(error)) toast.error(error instanceof Error ? error.message : '提交失败，请核对原单')
        return
      }
      if (!current() || readSlot(slot) !== expected) return
      checkLock()
      if (!validPaymentResult(action, result, undefined, serialized)) throw Error('资金操作结果与原单不符，请先查询上次结果')
      const same = sameWindow(action)
      finish(slot, expected, key, same)
      onSuccess(result, same, label)
    }
    return () => {
      if (!current() || ticket !== confirmation.current || active.current || !latest.current.allowed || readSlot(slot) !== raw) return
      confirmation.current++
      active.current = slot
      setPending(true)
      void withSubmissionLock(slot, write).catch(error => {
        if (current()) toast.error(error instanceof Error ? error.message : '请先核对原单')
      }).finally(() => {
        active.current = ''
        if (mounted.current) setPending(false)
      })
    }
  }

  async function check(entry: Stored) {
    if (!current() || !canCheck || checking || active.current === entry.slot || readSlot(entry.slot) !== entry.raw) return
    const fresh = () => current() && latest.current.canCheck && active.current !== entry.slot && readSlot(entry.slot) === entry.raw
    const label = submittedLabel(entry)
    setChecking(entry.slot)
    try {
      const receipt = await getOperationRequestStatusApi(entry.key, entry.action, { automaticReplay: false })
      if (!fresh()) return
      if (!receiptDecision(receipt.status).rotateKey) {
        toast.warning(receipt.status === 'pending' ? '上次提交仍在处理中，请稍后查询'
          : entry.conflict ? '暂未查到原结果，请联系财务核对资金流水，勿重复提交'
            : '暂未查到记录，原请求可能仍在处理中，请稍后查询或按原内容重试')
        return
      }
      if (receipt.status === 'success' && !validPaymentResult(entry.action, receipt.data, receipt, submittedDraft(entry)?.body)) {
        toast.error('查询结果与原单不符，请核对资金流水')
        return
      }
      await withSubmissionLock(entry.slot, async () => {
        if (!fresh()) return
        const same = !entry.conflict && sameWindow(entry.action)
        finish(entry.slot, entry.raw, entry.key, same)
        if (receipt.status === 'success') {
          onRecovered(same)
          if (entry.conflict) toast.warning('已查到原操作的成功回执。本次内容未提交，请核对资金流水后再操作')
          else toast.success(`上次提交已成功，无需重复登记（${label}）`)
        } else toast.success('已确认上次提交失败，可以重新提交')
      })
    } catch {
      if (fresh()) toast.error('查询上次结果失败，请稍后再试。确认前请勿重新录入')
    } finally { if (mounted.current) setChecking('') }
  }

  // 只在记录变动或授权变化时重读其他待核记录，避免每次金额输入扫描全部本地存储。
  const pending = useMemo(() => {
    void revision
    return canCheck ? storedFor(scope, prefix) : []
  }, [revision, canCheck, scope, prefix])
  const entries = canCheck && open && own ? [own] : pending
  const notices = entries.filter(p => active.current !== p.slot).map(entry => ({
    slot: entry.slot, visible: true, pending: !!checking, onCheck: () => void check(entry),
    message: entry.conflict
      ? `本次内容与原操作不一致（${submittedLabel(entry)}）。请核对流水，勿重复提交。`
      : '上次提交没有收到确定答复（' + submittedLabel(entry) + '）。' + (expired(entry.createdAt)
        ? '已超出安全重试期限，请联系财务核对。' : '请先查询上次结果，仅按原内容重试。'),
  }))
  const blocked = parsed === 'damaged' ? '原操作记录不可用，请联系财务核对。'
    : stale ? '其他窗口或上次操作已更新结果，请先核对原单。如需再次登记，请关闭后重新打开。'
      : own && expired(own.createdAt) ? '已超出安全重试期限，请联系财务核对。' : ''
  return { prepare, isUncertain, restore, retrying: !!own, conflict: !!own?.conflict, isPending, blocked, notices, notice: notices[0] }
}
