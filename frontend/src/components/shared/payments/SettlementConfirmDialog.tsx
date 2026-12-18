import { ReportTable } from '@/components/shared/ReportTable'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { EmptyState } from '@/components/shared/EmptyState'
import { money } from '@/lib/format'
import { useEffect, useRef } from 'react'
import { useSectionActive } from '@/components/layout/SectionVisibilityContext'
import { useVisibleQuery } from '@/hooks/useVisibleQuery'
import { AppDialog } from '@/components/shared/AppDialog'
import { Button } from '@/components/ui/button'
import { confirmPaymentApi, getSettlementDetailApi } from '@/api/payments'
import { usePaymentViewInvalidation } from './usePaymentViewInvalidation'
import { confirmationAmount, confirmationFor, usePaymentConfirmation } from './usePaymentConfirmation'

interface Props {
  open: boolean
  onClose: () => void
  record: Pick<import('@/api/payments').PaymentRecord, 'id' | 'orderNo' | 'totalAmount'> | null
}

/**
 * 应付结算确认：核对「实际上架量 × 采购单价 − 退货冲减」后才允许登记付款。
 *
 * 只有采购上架自动结算生成的应付需要确认。明细行数随收货批次变化，故用可拖拽的
 * AppDialog 承载，表格区自己滚动而不是把整张弹窗撑长（2026-09-18 弹窗重构）。
 */
export function SettlementConfirmDialog({ open, onClose, record }: Props) {
  const invalidatePaymentViews = usePaymentViewInvalidation()
  const active = useSectionActive()
  const action = usePaymentConfirmation(active && open && !!record, String(record?.id))
  const selected = useRef(action.owner)
  if (!open) selected.current = action.owner
  const changed = open && selected.current !== action.owner
  useEffect(() => { if (changed) onClose() }, [changed, onClose])
  const visible = action.allowed && !changed

  const { data, isPending, isFetching, isPaused, isError, error, refetch } = useVisibleQuery({
    queryKey: ['payment-settlement', record?.id, ...action.scope],
    queryFn: () => getSettlementDetailApi(record!.id),
    enabled: visible,
    staleTime: 0,
    refetchOnMount: 'always',
  })
  const settlement = visible && !isError && record && data?.record?.id === record.id && data.record.type === 1
    && data.record.orderNo === record.orderNo && Array.isArray(data.lines) && Array.isArray(data.returns) ? data : undefined
  const preview = settlement && confirmationFor(settlement.record)
  const ready = !!preview && !isFetching && !isPaused && !action.pending
  function confirm() {
    if (!ready || !record || !preview) return
    const id = record.id
    action.confirm({
      submit: async config => {
        const result = await confirmPaymentApi(id, preview, config)
        if (result?.id !== id || result.confirmStatus !== 1) throw new Error('确认结果与原应付不符，请刷新核对')
        return '应付结算已确认'
      },
      completed: () => { invalidatePaymentViews(); onClose() },
      refresh: () => { invalidatePaymentViews(); void refetch() },
    })
  }

  return (
    <AppDialog formDialog descriptionInHeader description={<>{<>
          该应付由收货上架自动结算生成。请核对以下明细（实际上架量 × 采购单价）后确认；确认后才可登记付款。
          若结算金额后续被重算改变（补收货/退货/撤回收货），会自动打回待确认。
        </>}</>}
      open={visible}
      onOpenChange={v => { if (!v) onClose() }}
      dialogId="payment-settlement-confirm"
      title={<>应付结算确认 — <span className="text-doc-code-strong">{record?.orderNo}</span></>}
      defaultWidth={960}
      defaultHeight={640}
      minWidth={720}
      minHeight={480}
      footer={
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={onClose}>取消</Button>
          <Button disabled={!ready} onClick={confirm}>
            {action.pending ? '确认中…' : '确认结算金额'}
          </Button>
        </div>
      }
    >
      <div className="flex h-full flex-col gap-3">
        {isError ? (
          <QueryErrorState compact title="结算明细加载失败" error={error} onRetry={() => void refetch()} />
        ) : (
          <div className="min-h-0 flex-1 overflow-y-auto rounded-md border">
            <ReportTable className="w-full text-sm">
              <thead className="text-xs text-muted-foreground">
                <tr><th className="px-2 py-1.5 text-left">收货单</th><th className="px-2 py-1.5 text-left">商品</th><th className="px-2 py-1.5 text-right">上架量</th><th className="px-2 py-1.5 text-right">采购单价</th><th className="px-2 py-1.5 text-right">金额</th></tr>
              </thead>
              <tbody>
                {isPending ? (
                  <tr><td colSpan={5} className="px-2 py-8 text-center text-muted-foreground">加载中…</td></tr>
                ) : !settlement?.lines.length && !settlement?.returns.length ? (
                  <tr><td colSpan={5} className="p-0"><EmptyState compact title="暂无结算明细" /></td></tr>
                ) : (
                  <>
                    {settlement.lines.map((l, i) => (
                      <tr key={i} className="border-t">
                        <td className="px-2 py-1.5 text-doc-code">{l.taskNo}</td>
                        <td className="px-2 py-1.5">{l.productName}{l.articleNumber ? <span className="text-xs text-muted-foreground"> · {l.articleNumber}</span> : null}</td>
                        <td className="px-2 py-1.5 text-right tabular-nums">{l.putawayQty}</td>
                        <td className="px-2 py-1.5 text-right tabular-nums">{money(l.unitPrice)}</td>
                        <td className="px-2 py-1.5 text-right tabular-nums">{money(l.amount)}</td>
                      </tr>
                    ))}
                    {settlement.returns.map((r, i) => (
                      <tr key={`ret-${i}`} className="border-t text-destructive-ink">
                        <td className="px-2 py-1.5 text-doc-code">{r.returnNo}</td>
                        <td className="px-2 py-1.5">采购退货冲减</td>
                        <td className="px-2 py-1.5" colSpan={2}></td>
                        <td className="px-2 py-1.5 text-right tabular-nums">{money(r.amount)}</td>
                      </tr>
                    ))}
                  </>
                )}
              </tbody>
            </ReportTable>
          </div>
        )}
        {!isError && !isPending && !isFetching && !preview && (
          <p role="alert" className="text-sm text-destructive-ink">
            {settlement?.record.confirmStatus === 1 ? '该笔应付已确认。' : '无法核对当前结算明细，请刷新后重试。若仍无法确认，请联系管理员检查服务版本。'}
          </p>
        )}
        {settlement && <p className="text-right text-sm">应付合计：<span className="font-bold tabular-nums">{confirmationAmount(settlement.record)}</span></p>}
      </div>
    </AppDialog>
  )
}
