import { cashCents } from '@/components/shared/payments/cashCent'
import { formatDisplayDate } from '@/lib/dateTime'
import { money, unitPrice } from '@/lib/format'
import type { RefundOrder } from '@/types/refund'

// 历史异常金额保留原来四位，避免把非整分显示成可以执行的两位金额。
export function refundMoney(amount: number) {
  return cashCents(amount) == null ? unitPrice(amount) : money(amount)
}

type Check = {
  date?: string
  paid?: boolean
  warning?: string
  version?: string
  allowCancel?: boolean
  allowSubmit?: boolean
}

const validId = (id: number | null) => id != null && Number.isSafeInteger(id) && id > 0
const validDay = (day: string) => /^\d{4}-\d{2}-\d{2}$/.test(day) && formatDisplayDate(day) === day
const incomplete = '出账信息不完整，请刷新核对。如仍无法确认，请核对原单和资金流水。'
const conflict = '退款状态与资金流水不一致，请先核对原单和出账记录。'

/** 只控制可见操作，资金、权限和原单版本最终由执行事务复核。 */
export function refundExecution(refund?: RefundOrder): Check {
  if (!refund) return {}
  const { trace, status, refundDate } = refund
  const specified = refundDate == null ? undefined : formatDisplayDate(refundDate)
  if (!trace || !Array.isArray(trace.outgoing) || !Array.isArray(trace.fundTransactions)) {
    return { date: specified, warning: incomplete }
  }
  const { fundState, outgoing, fundTransactions, effectiveDate, confirmationVersion } = trace
  if (trace.fundConflict !== false || fundState === 'fund_conflict') return { date: specified, warning: conflict }
  const amount = cashCents(refund.amount)
  const validAmount = amount != null && amount > 0n
  if (status === 3 || fundState === 'issued' || outgoing.length || fundTransactions.length) {
    const entry = fundTransactions[0]
    if (status === 3 && fundState === 'issued' && outgoing.length === 1 && fundTransactions.length === 1
      && validAmount && cashCents(outgoing[0]) === amount && entry && validId(entry.id)
      && validDay(entry.businessDate) && (!specified || specified === entry.businessDate)) {
      return { date: entry.businessDate, paid: true }
    }
    return { date: specified, warning: conflict }
  }
  if (status === 4) return { date: specified }
  if ((status !== 1 && status !== 2) || !validDay(effectiveDate) || (specified && specified !== effectiveDate)) {
    return { date: specified, warning: incomplete }
  }
  const cleared = { date: effectiveDate, allowCancel: true }
  if (fundState === 'invalid_amount') return { ...cleared, warning: '退款金额须为正数且精确到分，请核对原始金额。' }
  if (fundState === 'source_missing') return { ...cleared, warning: '未关联原应收账款，请先核对销售单和收款记录。' }
  if (fundState === 'account_unavailable') return { ...cleared, warning: '退款账户未指定或已停用，请核对账户。需要更换时，请取消后重新创建。' }
  if (validAmount && validId(refund.id) && validId(refund.saleOrderId) && validId(refund.paymentRecordId)
    && validId(refund.accountId) && refund.accountName?.trim()) {
    if (status === 1 && fundState === 'idle') return { ...cleared, allowSubmit: true }
    if (status === 2 && fundState === 'ready' && typeof confirmationVersion === 'string' && /^[a-f0-9]{64}$/.test(confirmationVersion)) {
      return { ...cleared, version: confirmationVersion }
    }
  }
  return { date: specified, warning: incomplete }
}
