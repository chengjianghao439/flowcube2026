import { money } from '@/lib/format'
import { useCallback, useEffect, useId, useState } from 'react'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import { useVisibleQuery } from '@/hooks/useVisibleQuery'
import { AppDialog } from '@/components/shared/AppDialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { DatePicker } from '@/components/shared/DatePicker'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { payApi } from '@/api/payments'
import type { PaymentRecord } from '@/api/payments'
import { getActiveAccountsApi } from '@/api/finance'
import { todayYmd } from '@/lib/dateTime'
import { toast } from '@/lib/toast'
import { confirmAction } from '@/lib/confirm'
import { usePaymentViewInvalidation } from './usePaymentViewInvalidation'
import { UncertainSubmitNotice } from './UncertainSubmitNotice'
import { usePaymentSubmission } from './useIdempotentSubmit'
import { submissionConfig, useSubmissionWindow } from './paymentSubmissionStorage'

import { cashCents } from './cashCent'

interface Props {
  open: boolean
  onClose: () => void
  /** 1=付款（应付）2=收款（应收） */
  type: 1 | 2
  /** 本次要登记的账款；弹窗打开期间由调用方保持为选中的那一笔 */
  record: PaymentRecord | null
}

/**
 * 登记付款 / 登记收款——账款页与对账页共用的写操作弹窗。
 *
 * 应付从账户出账、应收进账户，两者字段一致，只有文案与「余额不足二次确认」方向不同，
 * 因此仍是一份实现 + type 分支，只是从 usePaymentActions 的内联弹窗拆成独立组件，
 * 外壳换成可拖拽、带尺寸记忆的 AppDialog 工作区弹窗（2026-09-18 弹窗重构）。
 */
export function RegisterPaymentDialog(props: Props) {
  const session = useSubmissionWindow(props.open, props.onClose)
  return <RegisterPaymentForm key={session.key + ':' + props.type} {...props} open={session.open}
    record={session.open ? props.record : null} />
}

function RegisterPaymentForm({ open, onClose, type, record }: Props) {
  const idPrefix = useId(), formId = idPrefix + '-payment-register-form'
  const { can } = usePermission()
  const canExecute = can(PERMISSIONS.PAYMENT_EXECUTE)
  const canCheck = canExecute || can(PERMISSIONS.PAYMENT_VIEW)
  const canViewAccounts = can(PERMISSIONS.FINANCE_ACCOUNT_VIEW)
  const isPayable = type === 1
  const actionLabel = isPayable ? '登记付款' : '登记收款'
  const partyLabel = isPayable ? '供应商' : '客户'
  const invalidatePaymentViews = usePaymentViewInvalidation()

  const balanceCents = record ? cashCents(record.balance) : null
  const legacyBalance = !!record && balanceCents == null

  const [payAmount, setPayAmount] = useState('')
  const [payDate, setPayDate] = useState(todayYmd())
  const [payMethod, setPayMethod] = useState('转账')
  const [payRemark, setPayRemark] = useState('')
  const [payAccountId, setPayAccountId] = useState('')

  // 切换目标或本单已确认成功后清空。查到另一单的成功不能改写当前草稿。
  const resetPayment = useCallback(() => {
    setPayAmount('')
    setPayDate(todayYmd())
    setPayMethod('转账')
    setPayRemark('')
    setPayAccountId('')
  }, [])
  useEffect(resetPayment, [record?.id, type, resetPayment])

  // 收/付款账户下拉：仅在弹窗打开时拉取启用账户
  const { data: accountRows, isPending: accountsPending, isError: accountsError, refetch: refetchAccounts } = useVisibleQuery({
    queryKey: ['finance-accounts', 'active'],
    queryFn: () => getActiveAccountsApi().then(r => r || []),
    enabled: open && canCheck && canViewAccounts,
  })
  const activeAccounts = canViewAccounts && !accountsError ? accountRows ?? [] : []
  const selected = activeAccounts.find(a => String(a.id) === payAccountId)
  const guard = usePaymentSubmission({
    action: `payment.record.pay.${record?.id}`,
    prefix: 'payment-pay',
    content: JSON.stringify([payAmount, payDate, payMethod, payAccountId, payRemark]),
    open, type, allowed: open && canExecute && canViewAccounts, canCheck,
    onSuccess: (_, sameTarget, label) => {
      invalidatePaymentViews()
      toast.success(sameTarget ? `${actionLabel}成功` : `已登记（${label}）`)
      if (!sameTarget) return
      resetPayment()
      onClose()
    },
    onRecovered: (sameTarget, label) => {
      invalidatePaymentViews()
      toast.success(`上次提交已成功，无需重复登记（${label}）`)
      if (!sameTarget) return
      resetPayment()
      onClose()
    },
  })

  const restore = guard.restore
  useEffect(() => {
    if (!open || !canExecute) return
    const saved = restore()
    if (saved === null) { resetPayment(); return }
    if (!saved) return
    const body = JSON.parse(saved)
    setPayAmount(String(body.amount))
    setPayAccountId(String(body.accountId))
    setPayDate(body.paymentDate)
    setPayMethod(body.method)
    setPayRemark(body.remark ?? '')
  }, [canExecute, open, restore, resetPayment])

  const buildBody = () => ({
    amount: +payAmount, paymentDate: payDate, method: payMethod,
    accountId: +payAccountId, remark: payRemark || undefined,
  })

  const handlePay = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!canExecute || !record || !payAmount) return
    const cents = cashCents(payAmount)
    if (cents == null || cents <= 0n) { toast.error('金额须大于零且最多两位小数'); return }
    if (!guard.retrying && (balanceCents == null || cents > balanceCents)) { toast.error(legacyBalance ? '历史余额含不足一分的尾差，请先核对' : '登记金额不能超过本笔余额'); return }
    if (!selected) { toast.error('请选择资金账户'); return }
    const body = buildBody()
    const doPay = guard.prepare(
      body, `${actionLabel} ${money(body.amount)} · ${payDate} · ${record.orderNo ?? ''}`,
      key => payApi(record.id, body, key, submissionConfig),
    )
    if (!doPay) return
    // 付款(应付)从账户支出，透支前二次确认——后端仍允许「先记账后到账」，此处只做软性提示
    if (isPayable && +payAmount > selected.currentBalance + 1e-6) {
      confirmAction({
        title: '账户余额不足',
        description: `账户「${selected.name}」当前余额 ${money(selected.currentBalance)}，本次付款 ${money(Number(payAmount))} 将形成负余额。确认继续？`,
        variant: 'destructive',
        confirmText: '仍然付款',
        onConfirm: doPay,
      })
      return
    }
    doPay()
  }

  return (
    <>
    {!open && guard.notices.length > 0 && (
        <div className="max-h-36 shrink-0 space-y-1 overflow-y-auto">
          {guard.notices.map(({ slot, ...notice }) => <UncertainSubmitNotice key={slot} {...notice} />)}
        </div>
      )}
    <AppDialog formDialog descriptionInHeader
      description={legacyBalance ? <span className="text-warning-ink">历史余额含不足一分的尾差，请先核对</span> : "核对原账款、资金账户、实际日期与金额。"}
      open={open && canCheck}
      onOpenChange={v => { if (!v) onClose() }}
      dialogId="payment-register"
      title={actionLabel}
      defaultWidth={640}
      defaultHeight={560}
      minWidth={520}
      minHeight={420}
      footer={
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={onClose}>取消</Button>
          {canExecute && <Button type="submit" form={formId} disabled={!canViewAccounts || accountsError || !!guard.blocked || guard.isPending || (legacyBalance && !guard.retrying)}>{guard.isPending ? '提交中…' : '确认登记'}</Button>}
        </div>
      }
    >
      <form id={formId} onSubmit={handlePay} className="min-h-full">
        {guard.blocked && <p role="alert" className="mb-3 text-sm text-warning-ink">{guard.blocked}</p>}
        {guard.notice && <div className="mb-4"><UncertainSubmitNotice {...guard.notice} /></div>}
        {record && (
          <div className="mb-4 space-y-1 text-sm text-muted-foreground">
            <p>关联单号：<span className="text-doc-code-strong">{record.orderNo}</span> &nbsp;·&nbsp; {partyLabel}：{record.partyName}</p>
            <p>余额：<span className="font-medium text-destructive-ink">{legacyBalance && record.balance != null && Number.isFinite(Number(record.balance)) ? `¥${String(record.balance)}` : money(record.balance)}</span></p>
          </div>
        )}
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div className="space-y-1 sm:col-span-2"><Label htmlFor={`${idPrefix}-account`}>资金账户 *</Label>
            <Select value={selected ? payAccountId : ''} onValueChange={setPayAccountId} disabled={!activeAccounts.length}>
              <SelectTrigger id={`${idPrefix}-account`} className="h-9 w-full"><SelectValue placeholder={accountsPending ? '正在加载资金账户…' : `选择${isPayable ? '付款' : '收款'}账户`} /></SelectTrigger>
              <SelectContent>
                {activeAccounts.map(a => (
                  <SelectItem key={a.id} value={String(a.id)}>{a.name}（{money(a.currentBalance)}）</SelectItem>
                ))}
              </SelectContent>
            </Select>
            {!canViewAccounts ? <p role="alert" className="text-helper">当前账号无账户查看权限，请联系管理员。</p> : accountsError && (
              <div className="flex flex-wrap items-center gap-2">
                <p role="alert" className="text-xs text-destructive-ink">资金账户读取失败，请重试。</p>
                <Button type="button" size="sm" variant="outline" onClick={() => void refetchAccounts()}>重读账户</Button>
              </div>
            )}
          </div>
          <div className="space-y-1"><Label htmlFor={`${idPrefix}-amount`}>金额 *</Label><Input id={`${idPrefix}-amount`} type="number" min="0.01" step="0.01" value={payAmount} onChange={(e: React.ChangeEvent<HTMLInputElement>) => setPayAmount(e.target.value)} required /></div>
          <div className="space-y-1"><Label htmlFor={`${idPrefix}-date`}>日期 *</Label><DatePicker id={`${idPrefix}-date`} value={payDate} onChange={setPayDate} /></div>
          <div className="space-y-1"><Label htmlFor={`${idPrefix}-method`}>方式</Label>
            <Select value={payMethod} onValueChange={setPayMethod}>
              <SelectTrigger id={`${idPrefix}-method`} className="h-9 w-full"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="转账">转账</SelectItem>
                <SelectItem value="现金">现金</SelectItem>
                <SelectItem value="支票">支票</SelectItem>
                <SelectItem value="网银">网银</SelectItem>
                <SelectItem value="其他">其他</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1"><Label htmlFor={`${idPrefix}-remark`}>备注</Label><Input id={`${idPrefix}-remark`} value={payRemark} onChange={(e: React.ChangeEvent<HTMLInputElement>) => setPayRemark(e.target.value)} /></div>
        </div>
      </form>
    </AppDialog>
    </>
  )
}
