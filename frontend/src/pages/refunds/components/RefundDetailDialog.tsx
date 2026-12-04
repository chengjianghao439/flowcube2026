import { money } from '@/lib/format'
import { OrderDetailSections } from '@/components/shared/OrderDetailSections'
import { useEffect, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useWorkspaceStore } from '@/store/workspaceStore'
import { toast } from '@/lib/toast'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { useSectionActive } from '@/components/layout/SectionVisibilityContext'
import type { StatusTone } from '@/lib/statusTone'
import { useRefundDetail, useSubmitRefund, useExecuteRefund, useCancelRefund, invalidateFinance } from '@/hooks/useRefund'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import { formatDisplayDate, formatDisplayDateTime } from '@/lib/dateTime'
import { BackfillRequestDialog } from '@/components/shared/payments/BackfillRequestDialog'
import { UncertainSubmitNotice } from '@/components/shared/payments/UncertainSubmitNotice'
import { useIdempotentSubmit } from '@/components/shared/payments/useIdempotentSubmit'
import { isBackfillApplication, useBackfillPrompt } from '@/components/shared/payments/backfillFlow'

interface Props { open: boolean; onClose: () => void; id: number | null }

const STATUS_TONE: Record<number, StatusTone> = {
  1: 'draft', 2: 'active', 3: 'success', 4: 'danger',
}


export default function RefundDetailDialog({ open, onClose, id }: Props) {
  const addTab = useWorkspaceStore(s => s.addTab)
  const { data: refund, isLoading, isFetching, isError, isPaused, error, refetch, dataUpdatedAt } = useRefundDetail(id || 0)
  const sectionActive = useSectionActive()
  const readReady = open && sectionActive && refund?.id === id && !isFetching && !isError && !isPaused
  // 确认框和补录框保存的是旧回调。读失败、刷新、切单、隐藏后，即使又回到同一单也须重新确认。
  const readRef = useRef({ id, open, sectionActive, dataUpdatedAt, isFetching, isError, isPaused, ready: readReady, generation: 0 })
  const previousRead = readRef.current
  if (previousRead.id !== id || previousRead.open !== open || previousRead.sectionActive !== sectionActive
    || previousRead.dataUpdatedAt !== dataUpdatedAt || previousRead.isFetching !== isFetching
    || previousRead.isError !== isError || previousRead.isPaused !== isPaused) {
    readRef.current = { id, open, sectionActive, dataUpdatedAt, isFetching, isError, isPaused, ready: readReady, generation: previousRead.generation + 1 }
  } else {
    readRef.current.ready = readReady
  }
  const readGeneration = readRef.current.generation
  const mountedRef = useRef(true)
  const isCurrentRead = () => mountedRef.current && readRef.current.ready && readRef.current.generation === readGeneration
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false } }, [])
  const submit = useSubmitRefund()
  const execute = useExecuteRefund()
  const cancel = useCancelRefund()
  const qc = useQueryClient()
  const { can } = usePermission()
  const [actionLocked, setActionLocked] = useState(false)
  const [pendingConfirm, setPendingConfirm] = useState<{ kind: 'cancel' | 'submit' | 'execute'; generation: number } | null>(null)
  const activeConfirm = pendingConfirm && readReady && pendingConfirm.generation === readGeneration ? pendingConfirm.kind : null
  useEffect(() => { setPendingConfirm(null) }, [readGeneration])
  // state 只负责把按钮置灰；「能不能再提交」用 ref 判定——补录弹窗确认回调是旧渲染里存下的
  // 函数，读 state 闭包会看到过期的 false，同一笔退款可能被提交两次。
  const lockRef = useRef(false)
  const lock = () => { lockRef.current = true; setActionLocked(true) }
  const unlock = () => { lockRef.current = false; setActionLocked(false) }
  const { prompt, ask, close: closePrompt } = useBackfillPrompt()
  // 请求键轮换时机交给守卫：成功与明确被拒才换键，超时/断网与期间已结账保留
  const guard = useIdempotentSubmit({ action: 'refund.execute', prefix: 'refund-execute' })

  // 本次提交指向哪一张退款单（切单会换 id）。用来：① 把退款单 id 绑进「查询上次结果」的 action，
  // 使服务端能精确定位本笔（否则同键多条时前缀解析不唯一 ⇒ not_found）；
  // ② 查询完成时判断「提交的那一张」是否仍是「当前正在看的这一张」，避免关掉另一张的详情。
  const submittedTargetIdRef = useRef<number | null>(null)
  const submittedRefundNoRef = useRef<string | null>(null)
  const currentTargetIdRef = useRef<number | null>(null)
  currentTargetIdRef.current = id ?? null

  /** 确认/取消这类动作：错误提示交给全局拦截器，这里吞掉异常以免留下未处理的 rejection */
  async function run(fn: () => Promise<unknown>, successMsg: string) {
    if (lockRef.current || !isCurrentRead()) return
    try {
      lock()
      await fn()
      toast.success(successMsg)
      setPendingConfirm(null)
      onClose()
    } catch {
      // 全局拦截器已提示
    } finally {
      unlock()
    }
  }

  /**
   * 执行退款（专用，不走 run）：退款日期落在已结账期间时不能直接执行——钱动了会计账上没有——
   * 需要把这次请求提交成跨期补录申请。确认后 `useExecuteRefund` 会复用**同一个请求键**重发，
   * 既不会重复退钱，也不会多出一张申请单。
   */
  async function runExecute(backfillReason?: string) {
    if (lockRef.current || !refund || !isCurrentRead()) return
    try {
      lock()
      // 绑本次退款单 id 到查询 action；label 补退款单号（同额同客户的两张单此前无法区分）
      submittedTargetIdRef.current = refund.id
      submittedRefundNoRef.current = refund.refundNo ?? null
      guard.remember(
        `退款 ${money(refund.amount)} · ${formatDisplayDate(refund.refundDate)} · ${refund.customerName} · ${refund.refundNo}`,
        `refund.execute.${refund.id}`,
      )
      const res = await execute.mutateAsync({ id: refund.id, requestKey: guard.keyRef.current, backfillReason })
      guard.settle()
      // 申请单不是「退款已完成」：业务一行未写、钱还没出账，只有审批通过后才会记账。
      // 单号与查看进度的地方必须一起说清楚，否则「已提交」会被当成钱已经退了。
      toast.success(isBackfillApplication(res)
        ? `已提交补录申请 ${res.applicationNo}，审批通过后才会记账；进度见「财务 › 跨期补录审批」`
        : '退款已完成')
      closePrompt()
      setPendingConfirm(null)
      onClose()
    } catch (e) {
      const kind = guard.classify(e)
      if (kind === 'period-closed') {
        ask((e as Error).message, (
          <>
            退款 {money(refund.amount)} · {formatDisplayDate(refund.refundDate)}
            <br />客户：{refund.customerName} · 原销售单 <span className="text-doc-code">{refund.saleOrderNo}</span>
          </>
        ), runExecute)
        return
      }
      // 未确认：提示条已说清「可能已成功、先查回执」，不再弹「执行失败」把人推向重复执行
      if (kind === 'uncertain') return
      toast.error(e instanceof Error ? e.message : '执行退款失败')
    } finally {
      unlock()
    }
  }

  const status = refund?.status
  const isDraft = status === 1
  const isConfirmed = status === 2
  const canSubmit = readReady && isDraft && can(PERMISSIONS.REFUND_ORDER_CREATE)
  const canExecute = readReady && isConfirmed && can(PERMISSIONS.REFUND_ORDER_EXECUTE)
  const canCancel = readReady && (isDraft || isConfirmed) && can(PERMISSIONS.REFUND_ORDER_CREATE)

  return (
    <>
    <Dialog open={open && sectionActive} onOpenChange={(next) => { if (!next && !actionLocked) { onClose(); closePrompt() } }}>
      <DialogContent className="fc-form-dialog max-w-4xl">
        <DialogHeader>
          <DialogTitle className="flex flex-wrap items-center gap-3">
            退款单详情
            {refund && !isError && <SoftStatusLabel label={refund.statusName} tone={STATUS_TONE[refund.status] ?? 'draft'} />}
          </DialogTitle>
        </DialogHeader>
        <div className="fc-form-dialog-body space-y-4">
          <UncertainSubmitNotice
            visible={guard.uncertain}
            pending={guard.checkMut.isPending}
            what={guard.lastLabelRef.current ?? undefined}
            onCheck={() => {
              // 点查询这一刻拍「在确认哪一张」的快照（同核销/付款范式），避免回调里现读被后来的提交覆盖
              const queriedRefundId = submittedTargetIdRef.current
              const queriedRefundNo = submittedRefundNoRef.current
              return guard.checkLastResult(() => {
                invalidateFinance(qc)
                // 点出被确认的是哪一张，避免在另一张的详情里只报「已成功」被误读
                toast.success(`上次提交的退款已执行成功，无需重复执行${queriedRefundNo ? `（${queriedRefundNo}）` : ''}`)
                // 只有「查询指向的那一张」正是「现在打开的这张」时才关详情；已切到另一张则保留
                if (queriedRefundId === currentTargetIdRef.current) onClose()
              })
            }}
          />
          <OrderDetailSections type="refund" id={id || 0}>

          {isError ? <QueryErrorState compact error={error} onRetry={() => void refetch()} /> : <>
          {isLoading && <p role="status" className="text-center py-8 text-muted-foreground">加载中…</p>}
          {isFetching && !isLoading && <p role="status" className="text-sm text-muted-foreground">正在刷新退款单，请等待核验后操作。</p>}
          {isPaused && <p role="status" className="text-sm text-muted-foreground">网络连接已暂停，请恢复连接后再操作。</p>}
          {refund && (
            <div className="grid grid-cols-1 gap-x-8 gap-y-5 rounded-lg border border-border bg-muted/20 p-5 text-sm sm:grid-cols-2 [&>div]:break-words [&>div]:leading-6">
              <div><span className="text-muted-foreground">退款单号：</span><span className="text-doc-code-strong">{refund.refundNo}</span></div>
              <div>
                <span className="text-muted-foreground">销售单：</span>
                {can(PERMISSIONS.SALE_ORDER_VIEW) && refund.saleOrderId ? (
                  <Button
                    size="sm"
                    variant="link"
                    className="h-auto p-0 text-doc-code"
                    onClick={() => {
                      const path = `/sale/${refund.saleOrderId}`
                      addTab({ key: path, path, title: refund.saleOrderNo })
                      onClose()
                      window.location.hash = `#${path}`
                    }}
                  >
                    {refund.saleOrderNo}
                  </Button>
                ) : <span className="text-doc-code">{refund.saleOrderNo}</span>}
              </div>
              <div><span className="text-muted-foreground">客户：</span>{refund.customerName}</div>
              <div><span className="text-muted-foreground">退款金额：</span><span className="tabular-nums text-xl font-semibold">{money(refund.amount)}</span></div>
              <div><span className="text-muted-foreground">退款账户：</span>{refund.accountName || (refund.accountId ? `账户 #${refund.accountId}` : '未指定')}</div>
              <div><span className="text-muted-foreground">退款日期：</span><span className="tabular-nums">{formatDisplayDate(refund.refundDate)}</span></div>
              <div><span className="text-muted-foreground">经办人：</span>{refund.operatorName || '—'}</div>
              {refund.confirmedByName && <div><span className="text-muted-foreground">确认人：</span>{refund.confirmedByName}</div>}
              {refund.refundedAt && <div><span className="text-muted-foreground">退款完成：</span><span className="tabular-nums">{formatDisplayDateTime(refund.refundedAt)}</span></div>}
              {refund.remark && <div className="sm:col-span-2"><span className="text-muted-foreground">备注：</span>{refund.remark}</div>}
            </div>
          )}
          </>}
          </OrderDetailSections>
        </div>
        <DialogFooter className="flex-wrap items-center gap-2">
          {activeConfirm === 'cancel' ? (
            <>
              <span role="alert" className="mr-auto text-sm text-destructive-ink">确认取消退款单？取消后不可恢复。</span>
              <Button type="button" variant="outline" onClick={() => setPendingConfirm(null)} disabled={actionLocked}>返回</Button>
              <Button type="button" variant="destructive" onClick={() => run(() => cancel.mutateAsync(refund!.id), '退款单已取消')} disabled={cancel.isPending || actionLocked}>
                {cancel.isPending ? '取消中…' : '确认取消'}
              </Button>
            </>
          ) : activeConfirm === 'submit' ? (
            <>
              <span role="status" className="mr-auto text-sm text-foreground">确认退款单？确认后将进入可执行状态。</span>
              <Button type="button" variant="outline" onClick={() => setPendingConfirm(null)} disabled={actionLocked}>返回</Button>
              <Button type="button" onClick={() => run(() => submit.mutateAsync(refund!.id), '退款单已确认')} disabled={submit.isPending || actionLocked}>
                {submit.isPending ? '确认中…' : '确认提交'}
              </Button>
            </>
          ) : activeConfirm === 'execute' ? (
            <>
              <span role="alert" className="mr-auto text-sm text-destructive-ink tabular-nums">
                将从退款账户出账 {money(refund?.amount)} 并冲减该销售单已收金额，此操作不可撤销。
              </span>
              <Button type="button" variant="outline" onClick={() => setPendingConfirm(null)} disabled={actionLocked}>返回</Button>
              <Button type="button" variant="destructive" onClick={() => runExecute()} disabled={execute.isPending || actionLocked}>
                {execute.isPending ? '执行中…' : '确认执行退款'}
              </Button>
            </>
          ) : (
            <>
              {canCancel && (
                <Button type="button" variant="ghost" className="mr-auto text-destructive-ink hover:bg-destructive/10 hover:text-destructive-ink" onClick={() => setPendingConfirm({ kind: 'cancel', generation: readGeneration })} disabled={cancel.isPending || actionLocked}>
                  {cancel.isPending ? '取消中…' : '取消退款单'}
                </Button>
              )}
              <Button type="button" variant="outline" onClick={onClose} disabled={actionLocked}>关闭</Button>
              {canSubmit && (
                <Button type="button" onClick={() => setPendingConfirm({ kind: 'submit', generation: readGeneration })} disabled={submit.isPending || actionLocked}>
                  {submit.isPending ? '确认中…' : '确认退款'}
                </Button>
              )}
              {canExecute && (
                <Button type="button" variant="destructive" onClick={() => setPendingConfirm({ kind: 'execute', generation: readGeneration })} disabled={execute.isPending || actionLocked}>
                  {execute.isPending ? '执行中…' : '执行退款'}
                </Button>
              )}
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
    <BackfillRequestDialog
      open={!!prompt && open && sectionActive}
      onClose={closePrompt}
      message={prompt?.message ?? ''}
      summary={prompt?.summary}
      pending={execute.isPending}
      onConfirm={reason => prompt?.onConfirm(reason)}
    />
    </>
  )
}
