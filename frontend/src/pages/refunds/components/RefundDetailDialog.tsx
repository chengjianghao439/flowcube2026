import { OrderFact, OrderFacts } from '@/components/shared/OrderFacts'
import { refundExecution, refundMoney } from './refundExecution'
import { OrderDetailSections } from '@/components/shared/OrderDetailSections'
import { useEffect, useRef, useState } from 'react'
import { useWorkspaceStore } from '@/store/workspaceStore'
import { toast } from '@/lib/toast'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { useSectionActive } from '@/components/layout/SectionVisibilityContext'
import type { StatusTone } from '@/lib/statusTone'
import { refundRejected, useRefundDetail, useSubmitRefund, useExecuteRefund, useCancelRefund, useRefundEpoch } from '@/hooks/useRefund'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import { formatDisplayDateTime } from '@/lib/dateTime'
import { UncertainSubmitNotice } from '@/components/shared/payments/UncertainSubmitNotice'

interface Props { open: boolean; onClose: () => void; id: number | null }

const STATUS_TONE: Record<number, StatusTone> = {
  1: 'draft', 2: 'active', 3: 'success', 4: 'danger',
}


export default function RefundDetailDialog(props: Props) {
  const epoch = useRefundEpoch()
  const { can } = usePermission()
  if (!can(PERMISSIONS.REFUND_ORDER_VIEW)) return null
  return <RefundDetail key={epoch} {...props} />
}

function RefundDetail({ open, onClose, id }: Props) {
  const addTab = useWorkspaceStore(s => s.addTab)
  const { data: refund, isLoading, isFetching, isError, isPaused, error, refetch, dataUpdatedAt } = useRefundDetail(id || 0)
  const sectionActive = useSectionActive()
  const readReady = open && sectionActive && refund?.id === id && !isFetching && !isError && !isPaused
  // 确认框和补录框保存的是旧回调。读失败、刷新、切单、隐藏后，即使又回到同一单也须重新确认。
  const readRef = useRef({ id, open, sectionActive, refund, dataUpdatedAt, isFetching, isError, isPaused, ready: readReady, generation: 0 })
  const previousRead = readRef.current
  if (previousRead.id !== id || previousRead.refund !== refund || previousRead.open !== open || previousRead.sectionActive !== sectionActive
    || previousRead.dataUpdatedAt !== dataUpdatedAt || previousRead.isFetching !== isFetching
    || previousRead.isError !== isError || previousRead.isPaused !== isPaused) {
    readRef.current = { id, open, sectionActive, refund, dataUpdatedAt, isFetching, isError, isPaused, ready: readReady, generation: previousRead.generation + 1 }
  } else {
    readRef.current.ready = readReady
  }
  const readGeneration = readRef.current.generation
  const mountedRef = useRef(true)
  const isCurrentRead = () => mountedRef.current && readRef.current.ready && readRef.current.generation === readGeneration
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false } }, [])
  const submit = useSubmitRefund()
  const proof = refundExecution(refund)
  const [rejection, setRejection] = useState<{ generation: number; message: string }>()
  const rejected = rejection?.generation === readGeneration ? rejection.message : undefined
  const execute = useExecuteRefund(isCurrentRead, proof.version, target => {
    if (open && target === String(id)) {
      onClose()
      toast.warning('其他窗口已处理这张退款单，请重新打开核对。')
    }
  })
  const cancel = useCancelRefund()
  const { can } = usePermission()
  const [actionLocked, setActionLocked] = useState(false)
  const [pendingConfirm, setPendingConfirm] = useState<{ kind: 'cancel' | 'submit' | 'execute'; generation: number } | null>(null)
  useEffect(() => { setPendingConfirm(null) }, [readGeneration])
  // state 只负责把按钮置灰；「能不能再提交」用 ref 判定——补录弹窗确认回调是旧渲染里存下的
  // 函数，读 state 闭包会看到过期的 false，同一笔退款可能被提交两次。
  const lockRef = useRef(false)
  const lock = () => { lockRef.current = true; setActionLocked(true) }
  const unlock = () => { lockRef.current = false; setActionLocked(false) }
  const mayExecute = can(PERMISSIONS.REFUND_ORDER_EXECUTE)
  const unresolved = execute.records?.find(row => row.target === String(id))
  const pending = unresolved ?? execute.records?.at(-1)
  const canRetry = !!unresolved && execute.retryTarget === unresolved.target && unresolved.fingerprint === proof.version
  const known = readReady && !!execute.records && !rejected
  const canPrepare = known && !unresolved && can(PERMISSIONS.REFUND_ORDER_CREATE)
  const canSubmit = canPrepare && proof.allowSubmit
  const canExecute = known && mayExecute && !!proof.version && (!unresolved || canRetry)
  const canCancel = canPrepare && proof.allowCancel
  const allowed = { cancel: canCancel, submit: canSubmit, execute: canExecute }
  const activeConfirm = pendingConfirm && allowed[pendingConfirm.kind] && pendingConfirm.generation === readGeneration ? pendingConfirm.kind : null
  const warning = rejected || proof.warning || (unresolved && proof.version && unresolved.fingerprint !== proof.version
    ? '当前内容与上次确认不符，请查询原结果并核对资金流水。' : undefined)
  const currentTarget = useRef(id)
  currentTarget.current = open && sectionActive ? id : null

  /** 确认/取消这类动作：错误提示交给全局拦截器，这里吞掉异常以免留下未处理的 rejection */
  async function run(fn: () => Promise<unknown>, successMsg: string) {
    if (lockRef.current || !isCurrentRead()) return
    try {
      lock()
      await fn()
      if (!mountedRef.current || currentTarget.current !== id) return
      toast.success(successMsg)
      setPendingConfirm(null)
      onClose()
    } catch {
      // 全局拦截器已提示
    } finally {
      unlock()
    }
  }

  async function runExecute() {
    if (lockRef.current || !refund || !isCurrentRead() || !canExecute) return
    try {
      lock()
      setPendingConfirm(null)
      await execute.mutateAsync(refund.id)
      if (!mountedRef.current || currentTarget.current !== refund.id) return
      toast.success('退款已完成')
      onClose()
    } catch (e) {
      // 明确拒绝需要刷新原单。网络异常或原请求仍未确认时保留查询入口。
      if (isCurrentRead() && refundRejected(e)) {
        setRejection({ generation: readGeneration, message: e instanceof Error ? e.message : '退款未执行，请重新核对。' })
      }
    } finally {
      unlock()
    }
  }

  const account = refund?.accountName || (refund?.accountId ? `账户 #${refund.accountId}` : '未指定')
  const amount = refund ? refundMoney(refund.amount) : '—'

  return (
    <>
    <Dialog open={open && sectionActive} onOpenChange={(next) => { if (!next && !actionLocked) onClose() }}>
      <DialogContent className="fc-form-dialog max-w-4xl">
        <DialogHeader>
          <DialogTitle className="flex flex-wrap items-center gap-3">
            退款单详情
            {refund && !isError && <>
              <span className="text-doc-code-strong">{refund.refundNo}</span>
              <SoftStatusLabel label={refund.statusName} tone={STATUS_TONE[refund.status] ?? 'draft'} />
            </>}
          </DialogTitle>
        </DialogHeader>
        <div className="fc-form-dialog-body space-y-4">
          {!execute.records && <p role="alert">无法读取本地核对记录，请先核对退款单和资金流水。</p>}
          {readReady && mayExecute && pending && !execute.isPending && (
            <UncertainSubmitNotice
              visible
              pending={execute.check.isPending}
              what={unresolved ? refund?.refundNo : `退款单 ID ${pending.target}`}
              onCheck={() => execute.check.mutate(pending, {
                onSuccess: result => {
                  if (!mountedRef.current) return
                  const label = result.refundNo
                  toast.success(`上次提交的退款已执行成功，无需重复执行（${label}）`)
                  if (result.id === currentTarget.current) onClose()
                },
              })}
            />
          )}
          <OrderDetailSections type="refund" id={id || 0}>

          {isError ? <QueryErrorState compact error={error} onRetry={() => void refetch()} /> : <>
          {isLoading && <p role="status" className="text-center py-8 text-muted-foreground">加载中…</p>}
          {isFetching && !isLoading && <p role="status" className="text-sm text-muted-foreground">正在刷新退款单，请等待核验后操作。</p>}
          {isPaused && <p role="status" className="text-sm text-muted-foreground">网络连接已暂停，请恢复连接后再操作。</p>}
          {refund && (
            <div className="space-y-4 text-sm">
              {readReady && warning && (
                <div className="flex flex-wrap items-center gap-3 rounded-md border border-warning/30 bg-warning/5 px-3 py-2">
                  <span role="alert" className="min-w-0 flex-1 text-warning-ink">{warning}</span>
                  <Button type="button" size="sm" variant="outline" disabled={actionLocked || execute.check.isPending} onClick={() => void refetch()}>刷新核对</Button>
                </div>
              )}
              <div className="grid grid-cols-1 gap-x-6 gap-y-3 rounded-lg border border-border bg-muted/20 p-4 sm:grid-cols-2 [&>div]:min-w-0 [&>div]:[overflow-wrap:anywhere]">
                <div>
                  <div className="text-muted-foreground">客户</div>
                  <div className="mt-1 text-base font-semibold">{refund.customerName}</div>
                </div>
                <div>
                  <div className="text-muted-foreground">退款金额</div>
                  <div className="mt-0.5 text-xl font-semibold tabular-nums">{amount}</div>
                </div>
                <OrderFact label="退款账户">{account}</OrderFact>
                <OrderFact label={proof.paid ? '实际出账日' : '退款日期'}>
                  <span className="tabular-nums">{proof.date || '—'}</span>
                  {proof.paid ? <span className="ml-2 text-success-ink">流水已核对</span>
                    : !refund.refundDate && proof.date && <span className="ml-2 text-muted-foreground">按执行日</span>}
                </OrderFact>
              </div>
              <OrderFacts>
                <OrderFact label="销售单" className="xl:col-span-3">
                  {can(PERMISSIONS.SALE_ORDER_VIEW) && refund.saleOrderId ? (
                    <Button
                      size="sm"
                      variant="link"
                      className="h-auto max-w-full whitespace-normal break-all p-0 text-doc-code"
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
                </OrderFact>
                <OrderFact label="经办人" className="xl:col-span-3">{refund.operatorName || '—'}</OrderFact>
                {refund.confirmedByName && <OrderFact label="确认人" className="xl:col-span-3">{refund.confirmedByName}</OrderFact>}
                {refund.refundedAt && <OrderFact label="退款完成" className="xl:col-span-3"><span className="tabular-nums">{formatDisplayDateTime(refund.refundedAt)}</span></OrderFact>}
                {refund.remark && <OrderFact label="备注" className="col-span-full whitespace-pre-wrap">{refund.remark}</OrderFact>}
              </OrderFacts>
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
              <span role="alert" className="mr-auto min-w-0 flex-1 text-sm leading-5 text-destructive-ink tabular-nums [overflow-wrap:anywhere]">
                将从「{account}」向「{refund?.customerName}」退回 <strong>{amount}</strong>，同时冲减销售单已收金额。此操作不可撤销。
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
                <Button type="button" variant="destructive" onClick={() => setPendingConfirm({ kind: 'execute', generation: readGeneration })} disabled={execute.isPending || execute.check.isPending || actionLocked}>
                  {execute.isPending ? '执行中…' : canRetry ? '按原请求重试' : '执行退款'}
                </Button>
              )}
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
    </>
  )
}
