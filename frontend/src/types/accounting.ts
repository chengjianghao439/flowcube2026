/** 轻量发票跟踪类型（原会计总账/凭证/结账/税务/补录已退役） */

export interface InvoiceAllocation {
  id?: number
  sourceType?: 'purchase_order' | 'sale_order' | 'expense' | 'freight'
  sourceId?: number | null
  sourceNo?: string | null
  allocatedAmount: number
}

export interface Invoice {
  id: number
  invoiceType: number       // 1进项 2销项
  invoiceTypeName: string
  invoiceCode: string | null
  invoiceNo: string | null
  partyName: string
  partyTaxNo: string | null
  amountNoTax: number
  taxRate: number
  taxAmount: number
  amountWithTax: number
  invoiceDate: string
  status: number
  statusName: string
  sourceType: string | null
  sourceId: number | null
  sourceNo: string | null
  allocations?: InvoiceAllocation[]
  remark: string | null
  operatorName: string | null
  createdAt: string
  revision: number
}

export interface CreateInvoiceParams {
  invoiceType: number
  invoiceCode?: string | null
  invoiceNo?: string | null
  partyName: string
  partyTaxNo?: string | null
  amountNoTax: number
  taxRate: number
  taxAmount: number
  amountWithTax: number
  invoiceDate: string
  sourceType?: string | null
  sourceId?: number | null
  sourceNo?: string | null
  allocations?: InvoiceAllocation[]
  remark?: string | null
  revision?: number | null
}

export type OrderInvoiceStatus = 'unbilled' | 'partial' | 'billed' | 'exempt'

export interface OrderInvoiceTrackingAccount {
  id: number
  code: string
  name: string
  type: number
  accountNo: string | null
}

export interface OrderInvoiceTrackingRow {
  orderId: number
  orderNo: string
  direction: 'sale' | 'purchase'
  sourceType: 'sale_order' | 'purchase_order'
  partyId: number | null
  partyName: string
  warehouseId: number | null
  warehouseName: string
  orderDate: string | null
  lastPayDate: string | null
  orderTotal: number
  paidTotal: number
  designatedPaid: number
  accountNames: string
  targetAmount: number
  invoicedAmount: number
  remainingAmount: number
  invoiceCount: number
  invoiceNos: string[]
  invoiceStatus: OrderInvoiceStatus
  invoiceExempt: boolean
  taxIncluded: boolean
  taxRate: number
}

export interface OrderInvoiceTrackingSummary {
  targetTotal: number
  invoicedTotal: number
  remainingTotal: number
  unbilledCount: number
  partialCount: number
  billedCount: number
  exemptCount: number
  totalCount: number
}

export interface OrderInvoiceTrackingResponse {
  direction: 'sale' | 'purchase'
  invoiceAccounts: OrderInvoiceTrackingAccount[]
  summary: OrderInvoiceTrackingSummary
  list: OrderInvoiceTrackingRow[]
  pagination: { page: number; pageSize: number; total: number }
}

export const INVOICE_STATUS_LABELS: Record<number, Record<number, string>> = {
  1: { 1: '待认证', 2: '已认证', 3: '已抵扣', 4: '已红冲' },
  2: { 1: '已开具', 2: '已红冲' },
}
