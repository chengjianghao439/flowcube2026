/** 已收款退货退款单（P2-6） */

export interface RefundTrace {
  effectiveDate: string
  fundState: 'ready' | 'issued' | 'fund_conflict' | 'invalid_amount' | 'source_missing' | 'account_unavailable' | 'idle'
  confirmationVersion?: string
  fundConflict: boolean
  outgoing: number[]
  fundTransactions: Array<{ id: number; businessDate: string; postingDate: string; backfillId: number | null }>
}

export interface RefundOrder {
  id: number
  refundNo: string
  saleOrderId: number
  saleOrderNo: string
  customerName: string
  amount: number
  status: 1 | 2 | 3 | 4
  statusName: string
  paymentRecordId: number | null
  accountId: number | null
  accountName?: string | null
  refundDate: string | null
  remark: string | null
  operatorId: number | null
  operatorName: string | null
  confirmedByName: string | null
  confirmedAt: string | null
  refundedAt: string | null
  createdAt: string
  trace?: RefundTrace
}

export interface CreateRefundParams {
  saleOrderId?: number | null
  saleOrderNo?: string
  amount: number
  accountId?: number | null
  refundDate?: string
  remark?: string
}
