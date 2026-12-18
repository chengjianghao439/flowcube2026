import { useCallback, useEffect, useRef, useState } from 'react'
import { useMutation } from '@tanstack/react-query'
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

// 工资、转预收付和账款调整沿用原单次提交方式。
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
  return retry || isUncertainError(error) || (error as { code?: string } | null)?.code === 'REQUEST_IN_PROGRESS'
}

type Attempt = {
  action: string
  key: string
  body: string
  label: string
}
type Submission<T> = {
  attempt: Attempt
  send: (key: string) => Promise<T>
  retry: boolean
}

/** 只在当前弹窗组件内保留待核对记录。不同单据可共享裸键，但完整动作名和每次提交的身份独立。 */
export function usePaymentSubmission<T>({ action, prefix, allowed, onSuccess, onRecovered }: {
  action: string
  prefix: string
  allowed: boolean
  onSuccess: (result: T, sameTarget: boolean, label: string) => void
  onRecovered: (sameTarget: boolean, label: string) => void
}) {
  const nextKey = useRef(createRequestKey(prefix))
  const current = useRef({ action, allowed })
  current.current = { action, allowed }
  const active = useRef<Attempt | null>(null)
  const confirmation = useRef(0)
  const [pending, setPending] = useState<Attempt[]>([])
  const pendingRef = useRef(pending)
  const isUncertain = useCallback(() => pendingRef.current.some(p => p.action === current.current.action), [])
  const own = pending.find(p => p.action === action)
  const notice = own ?? pending[0]

  // 关窗、失权或卸载后，已经弹出的透支确认不可因重新打开或重新授权而恢复。
  useEffect(() => () => { confirmation.current++ }, [allowed])

  function finish(attempt: Attempt, retain: boolean) {
    const remaining = pendingRef.current.filter(p => p.action !== attempt.action)
    if (retain) remaining.unshift(attempt)
    else if (attempt.key === nextKey.current) nextKey.current = createRequestKey(prefix)
    pendingRef.current = remaining
    setPending(remaining)
  }

  const write = useMutation({
    // 由本次调用判断服务是否可达。离线时不在切单、换人或重连后自动补发资金请求。
    networkMode: 'always',
    retry: false,
    gcTime: 0,
    mutationFn: ({ attempt, send }: Submission<T>) => {
      if (!current.current.allowed) throw new Error('当前没有登记收付款权限')
      return send(attempt.key)
    },
    onSuccess: (result, { attempt }) => {
      finish(attempt, false)
      onSuccess(result, current.current.action === attempt.action, attempt.label)
    },
    onError: (error, { attempt, retry }) => {
      finish(attempt, retainPaymentAttempt(retry, error))
      if (!isUncertainError(error)) toast.error(error?.message || (retry ? '重试未成功，请核对上次结果' : '提交失败'))
    },
    onSettled: () => { active.current = null },
  })

  // 点击时固定目标、实际请求正文和发送函数，透支确认后不能改用新渲染的表单。
  function prepare(body: object, label: string, send: Submission<T>['send']) {
    if (!allowed || active.current) return
    const original = pendingRef.current.find(p => p.action === action)
    const serialized = JSON.stringify(body)
    if (original && original.body !== serialized) {
      toast.warning('上次提交尚未确认，请先查询原单结果，或恢复原内容后重试')
      return
    }
    const attempt: Attempt = { action, key: original?.key ?? nextKey.current, body: serialized, label: original?.label ?? label }
    const ticket = ++confirmation.current
    return () => {
      if (ticket !== confirmation.current || active.current || !current.current.allowed) return
      if (pendingRef.current.find(p => p.action === action) !== original) return
      confirmation.current++
      active.current = attempt
      write.mutate({ attempt, send, retry: !!original })
    }
  }

  const check = useMutation({
    gcTime: 0,
    mutationFn: (attempt: Attempt) => getOperationRequestStatusApi(attempt.key, attempt.action),
    onSuccess: (r, attempt) => {
      // 每次重试均生成新的 attempt 对象。旧查询只在目标没有新一轮提交时有效。
      if (!pendingRef.current.includes(attempt) || active.current?.action === attempt.action) return
      if (receiptDecision(r.status).rotateKey) {
        finish(attempt, false)
        if (r.status === 'success') onRecovered(current.current.action === attempt.action, attempt.label)
        else toast.success('已确认上次提交失败，可以重新提交')
      } else {
        toast.warning(r.status === 'pending'
          ? '上次提交仍在处理中，请稍后查询'
          : '暂未查到记录，原请求可能仍在处理中，请稍后查询或按原内容重试')
      }
    },
    onError: () => toast.error('查询上次结果失败，请稍后再试。确认前请勿重新录入'),
  })

  return {
    prepare, isUncertain, retrying: !!own, isPending: write.isPending,
    notice: notice && {
      visible: true, pending: check.isPending, onCheck: () => check.mutate(notice),
      message: `上次提交没有收到确定答复（${notice.label}）。请先查询上次结果，仅按原内容重试。刷新或离开页面后请先核对原单和资金流水。`,
    },
  }
}
