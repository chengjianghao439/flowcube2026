import { money } from '@/lib/format'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { EmptyState } from './EmptyState'
import { QueryErrorState } from './QueryErrorState'
import { useVisibleQuery } from '@/hooks/useVisibleQuery'
import { formatDisplayDate } from '@/lib/dateTime'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import TableActionsMenu, { type TableActionItem } from '@/components/shared/TableActionsMenu'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { getEntriesApi, convertExcessToAdvanceApi, createPaymentAdjustmentApi, voidManualPaymentApi } from '@/api/payments'
import type { PaymentRecord, PaymentEntry } from '@/api/payments'
import { RegisterPaymentDialog } from '@/components/shared/payments/RegisterPaymentDialog'
import { SettlementConfirmDialog } from '@/components/shared/payments/SettlementConfirmDialog'
import { useIdempotentSubmit } from '@/components/shared/payments/useIdempotentSubmit'
import { queryKeys } from '@/lib/queryKeys'
import { toast } from '@/lib/toast'

/**
 * 账款的三个写操作（登记付款/收款、应付结算确认、查看流水）。
 *
 * 账款页按「即时结算」筛、对账页按「月结」筛，两边看的是同一张 payment_records 的
 * 不同子集，但都需要这整套操作——月结客户同样要收付款。因此抽到这里共用，
 * 不在两个页面各写一遍（写两遍必然漂移，而这几个操作是直接改钱的）。
 *
 * 返回的 `dialogs` 需要页面渲染出来，`renderActions` 挂到表格的操作列。
 *
 * 2026-09-18 弹窗重构：登记收付款与应付结算确认拆成
 * `components/shared/payments/` 下的独立专用弹窗（AppDialog 工作区外壳），
 * 本 hook 只保留选中行、打开状态、操作列与只读的流水小弹窗。
 */
export function usePaymentActions(type: 1 | 2) {
  const { can } = usePermission()
  const qc = useQueryClient()
  const isPayable = type === 1
  const [selected, setSelected] = useState<PaymentRecord | null>(null)
  const [payOpen, setPayOpen] = useState(false)
  const [entriesOpen, setEntriesOpen] = useState(false)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [adjustOpen, setAdjustOpen] = useState(false)
  const [adjustType, setAdjustType] = useState<'bad_debt' | 'discount' | 'rounding'>('discount')
  const [adjustAmount, setAdjustAmount] = useState('')
  const [adjustReason, setAdjustReason] = useState('')
  const [convertOpen, setConvertOpen] = useState(false)
  const [convertRemark, setConvertRemark] = useState('')

  const convertSubmit = useIdempotentSubmit({ action: 'payment.excess.convert', prefix: 'convert-excess' })
  const adjustSubmit = useIdempotentSubmit({ action: 'payment.adjust', prefix: 'pay-adjust' })

  const invalidateAll = () => {
    qc.invalidateQueries({ queryKey: queryKeys.payments.all })
    qc.invalidateQueries({ queryKey: queryKeys.payments.receipts })
    qc.invalidateQueries({ queryKey: ['reconciliation'] })
    qc.invalidateQueries({ queryKey: ['payment-statements'] })
    qc.invalidateQueries({ queryKey: ['payment-statement-detail'] })
    qc.invalidateQueries({ queryKey: ['party-ledger'] })
    qc.invalidateQueries({ queryKey: ['finance-dashboard'] })
    qc.invalidateQueries({ queryKey: ['dash-finance'] })
    qc.invalidateQueries({ queryKey: ['finance-accounts'] })
    qc.invalidateQueries({ queryKey: ['finance-account-transactions'] })
  }
  const convertMut = useMutation({
    mutationFn: () => convertExcessToAdvanceApi(selected!.id, { remark: convertRemark.trim() || undefined }, convertSubmit.keyRef.current),
    onSuccess: (res) => {
      convertSubmit.settle()
      toast.success(`已转为${isPayable ? '供应商预付' : '客户预收'}余额 ${res.receiptNo}（${money(res.amount)}）`)
      setConvertOpen(false)
      setConvertRemark('')
      invalidateAll()
    },
    onError: (e: Error) => {
      const outcome = convertSubmit.classify(e)
      toast.error(outcome === 'uncertain' ? '网络超时或响应异常，原请求键已保留，重试将自动幂等防重' : (e.message || '转换失败'))
    },
  })
  const adjustMut = useMutation({
    mutationFn: () => createPaymentAdjustmentApi(selected!.id, {
      adjustType,
      amount: Number(adjustAmount),
      reason: adjustReason.trim(),
    }, adjustSubmit.keyRef.current),
    onSuccess: (res) => {
      adjustSubmit.settle()
      toast.success(`账款调整单 ${res.adjustNo} 已生效`)
      setAdjustOpen(false)
      setAdjustAmount('')
      setAdjustReason('')
      invalidateAll()
    },
    onError: (e: Error) => {
      const outcome = adjustSubmit.classify(e)
      toast.error(outcome === 'uncertain' ? '网络超时或响应异常，原请求键已保留，重试将自动幂等防重' : (e.message || '调整失败'))
    },
  })
  const voidMut = useMutation({
    mutationFn: (id: number) => voidManualPaymentApi(id),
    onSuccess: () => { toast.success('手工账款已作废'); invalidateAll() },
    onError: (e: Error) => toast.error(e.message || '作废失败'),
  })

  const actionLabel = isPayable ? '登记付款' : '登记收款'

  const { data: entries, isPending, isPaused, isError, error, refetch } = useVisibleQuery({
    queryKey: queryKeys.payments.entries(selected?.id),
    queryFn: () => getEntriesApi(selected!.id).then(r => r || []),
    enabled: !!selected && entriesOpen,
  })

  function extraItems(r: PaymentRecord): TableActionItem[] {
    const list: TableActionItem[] = []
    if ((r.excessPaidAmount ?? 0) > 0 && can(PERMISSIONS.PAYMENT_EXECUTE)) {
      list.push({
        label: isPayable ? '超付转预付余额' : '溢收转预收余额',
        afterMenuClose: true,
        onClick: () => {
          if (selected?.id !== r.id && !convertSubmit.isUncertain()) convertSubmit.settle()
          setSelected(r); setConvertRemark(''); setConvertOpen(true)
        },
      })
    }
    if (r.balance > 0 && can(PERMISSIONS.PAYMENT_CONFIRM)) {
      list.push({
        label: '坏账/折让调整',
        afterMenuClose: true,
        onClick: () => {
          if (selected?.id !== r.id && !adjustSubmit.isUncertain()) adjustSubmit.settle()
          setSelected(r); setAdjustType('discount'); setAdjustAmount(String(r.balance)); setAdjustReason(''); setAdjustOpen(true)
        },
      })
    }
    if (!r.orderId && r.paidAmount === 0 && can(PERMISSIONS.PAYMENT_CONFIRM)) {
      list.push({
        label: '作废手工账款',
        destructive: true,
        afterMenuClose: true,
        onClick: () => voidMut.mutate(r.id),
      })
    }
    return list
  }

  function renderActions(r: PaymentRecord) {
    const needsConfirm = isPayable && r.confirmStatus === 0
    const extras = extraItems(r)
    if (r.status === 3 || (needsConfirm ? !can(PERMISSIONS.PAYMENT_CONFIRM) : !can(PERMISSIONS.PAYMENT_EXECUTE))) {
      return <TableActionsMenu primaryVariant="outline" primaryLabel="流水" items={extras} onPrimaryClick={() => { setSelected(r); setEntriesOpen(true) }} />
    }
    if (needsConfirm) {
      return (
        <TableActionsMenu
          primaryVariant="outline"
          primaryLabel="确认结算"
          onPrimaryClick={() => { setSelected(r); setConfirmOpen(true) }}
          items={[{ label: '流水', afterMenuClose: true, onClick: () => { setSelected(r); setEntriesOpen(true) } }, ...extras]}
        />
      )
    }
    return (
      <TableActionsMenu
        primaryLabel={actionLabel}
        primaryVariant="outline"
        onPrimaryClick={() => { setSelected(r); setPayOpen(true) }}
        items={[{ label: '流水', afterMenuClose: true, onClick: () => { setSelected(r); setEntriesOpen(true) } }, ...extras]}
      />
    )
  }

  const dialogs = (
    <>
      {/* 登记付款 / 收款：专用工作区弹窗 */}
      <RegisterPaymentDialog
        open={payOpen}
        onClose={() => setPayOpen(false)}
        type={type}
        record={selected}
      />

      {/* 应付结算确认：核对「实际上架量 × 采购单价 − 退货冲减」后确认，确认后才能付款 */}
      {isPayable && (
        <SettlementConfirmDialog
          open={confirmOpen}
          onClose={() => setConfirmOpen(false)}
          record={selected}
        />
      )}

      {/* 付款 / 收款流水 */}
      <Dialog open={entriesOpen} onOpenChange={setEntriesOpen}>
        <DialogContent className="fc-form-dialog max-w-lg">
          <DialogHeader><DialogTitle>{isPayable ? '付款流水' : '收款流水'} — <span className="text-doc-code-strong">{selected?.orderNo}</span></DialogTitle></DialogHeader>
          <div className="fc-form-dialog-body space-y-4">
            {isError ? <QueryErrorState error={error} title="流水读取失败" compact onRetry={() => void refetch()} /> :
              isPending ? <p role="status" className="text-sm text-muted-foreground">{isPaused ? '等待网络连接…' : '正在加载流水…'}</p> :
              !entries?.length ? <EmptyState variant="no-data" title="暂无流水记录" compact /> :
            <div className="space-y-2 max-h-96 overflow-y-auto">
              {entries?.map((e: PaymentEntry) => (
                <div key={e.id} className="flex justify-between items-center gap-3 border-b pb-2 text-sm">
                  <div><p className="font-medium tabular-nums">{money(e.amount)}</p><p className="text-xs text-muted-foreground">{formatDisplayDate(e.paymentDate)}{e.method && ` · ${e.method}`}{e.operatorName && ` · ${e.operatorName}`}</p></div>
                  {e.remark && <p className="text-xs text-muted-foreground max-w-44 break-words text-left">{e.remark}</p>}
                </div>
              ))}
            </div>}
          </div>
          <DialogFooter><Button variant="outline" onClick={() => setEntriesOpen(false)}>关闭</Button></DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 退货溢收/超付转预收/预付余额 */}
      <Dialog open={convertOpen && !!selected} onOpenChange={v => { if (!v && !convertMut.isPending) setConvertOpen(false) }}>
        <DialogContent className="fc-form-dialog max-w-md">
          <DialogHeader description="零现金流转换：将退货产生的多收/多付金额转为可用预收/预付单，后续可在核销页抵扣其他订单。">
            <DialogTitle>{isPayable ? '超付转供应商预付余额' : '溢收转客户预收余额'}</DialogTitle>
          </DialogHeader>
          <div className="fc-form-dialog-body space-y-3 py-2 text-sm">
            <div>单号：<span className="font-mono">{selected?.orderNo}</span>（可转信用余额 <span className="font-semibold text-primary tabular-nums">{money(selected?.excessPaidAmount ?? 0)}</span>）</div>
            <div className="space-y-1">
              <Label>备注</Label>
              <Input value={convertRemark} onChange={e => setConvertRemark(e.target.value)} placeholder="选填，如：退货溢收留抵下批货款" />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" disabled={convertMut.isPending} onClick={() => setConvertOpen(false)}>取消</Button>
            <Button disabled={convertMut.isPending} onClick={() => convertMut.mutate()}>{convertMut.isPending ? '转换中…' : '确认转换'}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 坏账核销 / 商业折让 / 尾差清零 */}
      <Dialog open={adjustOpen && !!selected} onOpenChange={v => { if (!v && !adjustMut.isPending) setAdjustOpen(false) }}>
        <DialogContent className="fc-form-dialog max-w-md">
          <DialogHeader description="非现金减免账款余额并自动生成对应总账调整凭证（6701 坏账 / 6603 折让 / 6301 尾差）。">
            <DialogTitle>账款调整 — {selected?.orderNo}</DialogTitle>
          </DialogHeader>
          <div className="fc-form-dialog-body space-y-3 py-2">
            <div className="space-y-1">
              <Label>调整类型 *</Label>
              <Select value={adjustType} onValueChange={v => setAdjustType(v as 'bad_debt' | 'discount' | 'rounding')}>
                <SelectTrigger className="h-9"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="discount">商业折让/抹零（6603）</SelectItem>
                  <SelectItem value="bad_debt">坏账核销（6701）</SelectItem>
                  <SelectItem value="rounding">尾差清零转营业外（6301）</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <Label>调整金额（当前余额 {money(selected?.balance ?? 0)}）*</Label>
              <Input type="number" step="0.01" className="text-right tabular-nums" value={adjustAmount} onChange={e => setAdjustAmount(e.target.value)} />
            </div>
            <div className="space-y-1">
              <Label>调整原因 *</Label>
              <Input value={adjustReason} onChange={e => setAdjustReason(e.target.value)} placeholder="请填写审批依据与原因" />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" disabled={adjustMut.isPending} onClick={() => setAdjustOpen(false)}>取消</Button>
            <Button disabled={adjustMut.isPending || !(Number(adjustAmount) > 0) || !adjustReason.trim()} onClick={() => adjustMut.mutate()}>
              {adjustMut.isPending ? '提交中…' : '确认调整'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )

  return { renderActions, dialogs }
}
