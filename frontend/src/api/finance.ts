import { payloadClient as client } from './client'
import { withRequestKeyHeaders } from '@/lib/requestKey'
import type { Pagination } from '@/types'

/** 资金账户。currentBalance 是流水投影，服务端重算，前端只读 */
export interface FinanceAccount {
  id: number
  code: string
  name: string
  type: 1 | 2 | 3 | 4 | 5
  typeName: string
  accountNo?: string | null
  bankName?: string | null
  holder?: string | null
  openingBalance: number
  currentBalance: number
  companyId?: number
  isActive: boolean
  requireInvoice?: boolean
  sortOrder: number
  remark?: string | null
  createdAt: string
}

export interface AccountTransaction {
  id: number
  accountId: number
  accountName?: string
  direction: 1 | 2
  directionName: string
  amount: number
  /** 1收款 2付款 3费用报销 4余额调整 5退货退款 6供应商退款 7账户互转 8工资发放 9固资处置 10其他收支 */
  bizType: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10
  bizTypeName: string
  counterpartAccountCode?: string | null
  bizId?: number | null
  bizNo?: string | null
  partyName?: string | null
  balanceAfter: number
  happenedAt: string
  remark?: string | null
  operatorName?: string | null
  createdAt: string
}

export const getAccountsApi = (p: object = {}) =>
  client.get<{ list: FinanceAccount[]; summary: { totalBalance:number; accountCount:number }; pagination: unknown; fundRequestVersion?: number }>(
    '/finance/accounts', { params: p })

/** 收付款弹窗的账户下拉：只返回启用的 */
export const getActiveAccountsApi = (config: import('axios').AxiosRequestConfig = {}) => client.get<FinanceAccount[]>('/finance/accounts/active', config)

export const getFinanceAccountApi = (id: number, config: import('axios').AxiosRequestConfig = {}) =>
  client.get<FinanceAccount>(`/finance/accounts/${id}`, config)

const fundConfig = (requestKey: string) => ({
  headers: withRequestKeyHeaders(requestKey), automaticReplay: false as const, skipGlobalError: true,
})
// 外层不含任何旧表单必填字段，旧版服务会在写入前拒绝。
const fundBody = (payload: object) => ({ fundRequestVersion: 1, payload })
export const createAccountApi = (d: object, requestKey: string) =>
  client.post<{ id:number; code:string }>('/finance/accounts', fundBody(d), fundConfig(requestKey))
export const updateAccountApi = (id: number, d: object) => client.put<unknown>(`/finance/accounts/${id}`, d)
export const deleteAccountApi = (id: number) => client.delete<unknown>(`/finance/accounts/${id}`)

/** 按用户核对的当前余额和目标余额补一笔差额流水。 */
export const adjustAccountApi = (id: number, d: { expectedBalance: number; targetBalance: number; happenedAt?: string; remark?: string }, requestKey: string) =>
  client.post<{ id:number; balance:number; diff:number }>(`/finance/accounts/${id}/adjust`, d, {
    headers: withRequestKeyHeaders(requestKey),
    automaticReplay: false,
  })

export interface AccountConsistency {
  checked: number
  mismatchCount: number
  mismatches: Array<{ id: number; code: string; name: string; recorded: number; expected: number }>
}

export const checkAccountsConsistencyApi = (signal?: AbortSignal) =>
  client.get<AccountConsistency>('/finance/accounts/consistency', {
    params: { resultFormat: 'counts' }, signal, automaticReplay: false, skipGlobalError: true,
  })

export const createFundTransferApi = (d: { fromAccountId: number; toAccountId: number; amount: number; happenedAt?: string; remark?: string }, requestKey: string) =>
  client.post<{ transferNo: string; amount: number; outTransactionId: number; inTransactionId: number }>('/finance/transfers', fundBody(d), fundConfig(requestKey))

export const createOtherFundTransactionApi = (d: { accountId: number; direction: 1 | 2; amount: number; counterpartAccountCode?: string; happenedAt?: string; partyName?: string; remark?: string }, requestKey: string) =>
  client.post<{ id: number; bizNo: string; balanceAfter: number }>('/finance/other-transactions', fundBody(d), fundConfig(requestKey))

/** 账户流水。不传 accountId = 查全部账户（资金流水页的默认形态） */
export const getAccountTransactionsApi = (p: { accountId?: number; bizType?: string; direction?: string; startDate?: string; endDate?: string; keyword?: string; page?: number; pageSize?: number }, config: import('axios').AxiosRequestConfig = {}) =>
  client.get<{ list: AccountTransaction[]; summary: { inAmount:number; outAmount:number }; pagination: Pagination }>(
    '/finance/accounts/transactions', { ...config, params: p })

// ── 费用报销 ──────────────────────────────────────────────────────────────────

export interface ExpenseCategory {
  id: number
  code: string
  name: string
  isActive: boolean
  sortOrder: number
  remark?: string | null
}

export interface ExpenseClaimItem {
  id?: number
  categoryId: number
  categoryName?: string
  amount: number
  happenedAt: string
  description?: string | null
}

export interface ExpenseClaim {
  id: number
  claimNo: string
  title?: string | null
  applicantId: number
  applicantName: string
  totalAmount: number
  /** 1草稿 2待审批 3已批准 4已付款 5已驳回 6已取消 */
  status: 1 | 2 | 3 | 4 | 5 | 6
  statusName: string
  statusTone: string
  approvalAllowed?: boolean
  itemCount?: number
  submittedAt?: string | null
  approvedByName?: string | null
  approvedAt?: string | null
  rejectReason?: string | null
  paidAccountId?: number | null
  paidAccountName?: string | null
  paidAt?: string | null
  paidByName?: string | null
  remark?: string | null
  createdAt: string
}

export const getExpenseCategoriesApi = (activeOnly = false) =>
  client.get<ExpenseCategory[]>('/finance/expense-categories', { params: activeOnly ? { activeOnly: '1' } : {} })
export const createExpenseCategoryApi = (d: { name: string; sortOrder?: number; remark?: string }) =>
  client.post<{ id:number; code:string }>('/finance/expense-categories', d)
export const updateExpenseCategoryApi = (id: number, d: { name: string; isActive: boolean; sortOrder?: number; remark?: string }) =>
  client.put<unknown>(`/finance/expense-categories/${id}`, d)
export const deleteExpenseCategoryApi = (id: number) =>
  client.delete<unknown>(`/finance/expense-categories/${id}`)

export const getExpenseClaimsApi = (p: object) =>
  client.get<{ list: ExpenseClaim[]; summary: { totalAmount:number; pendingAmount:number; paidAmount:number }; pagination: Pagination }>(
    '/finance/expense-claims', { params: p })
export const getExpenseClaimApi = (id: number) =>
  client.get<ExpenseClaim & { items: ExpenseClaimItem[] }>(`/finance/expense-claims/${id}`)
export const createExpenseClaimApi = (d: { title?: string; items: ExpenseClaimItem[]; remark?: string }, requestKey?: string, config?: Parameters<typeof client.post>[2]) =>
  client.post<{ id:number; claimNo:string; totalAmount:number }>('/finance/expense-claims', d, {
    ...config,
    ...(requestKey ? { headers: { ...config?.headers, ...withRequestKeyHeaders(requestKey) } } : {}),
  })
export const updateExpenseClaimApi = (id: number, d: { title?: string; items?: ExpenseClaimItem[]; remark?: string }) =>
  client.put<unknown>(`/finance/expense-claims/${id}`, d)

export const submitExpenseClaimApi   = (id: number) => client.post<unknown>(`/finance/expense-claims/${id}/submit`)
export const withdrawExpenseClaimApi = (id: number) => client.post<unknown>(`/finance/expense-claims/${id}/withdraw`)
export const cancelExpenseClaimApi   = (id: number) => client.post<unknown>(`/finance/expense-claims/${id}/cancel`)
export const approveExpenseClaimApi  = (id: number) => client.post<unknown>(`/finance/expense-claims/${id}/approve`)
export const rejectExpenseClaimApi   = (id: number, reason: string) =>
  client.post<unknown>(`/finance/expense-claims/${id}/reject`, { reason })
/**
 * 报销付款。带 requestKey 幂等（后端 beginResourceOperationRequest，action=expense.pay.<id>）：
 * 连点/断网重试不会重复出账；缺请求键时后端放行老客户端。
 */
export const payExpenseClaimApi = (
  id: number,
  d: { accountId: number; happenedAt?: string; remark?: string },
  requestKey?: string,
  config?: { skipGlobalError?: boolean },
) =>
  client.post<{ id: number; status: number; amount: number }>(
    `/finance/expense-claims/${id}/pay`,
    d,
    requestKey ? { ...config, headers: withRequestKeyHeaders(requestKey) } : config,
  )

// ── 资金看板 ──────────────────────────────────────────────────────────────────

interface FinanceDashboard {
  range: { startDate: string; endDate: string }
  summary: {
    totalBalance: number; accountCount: number
    inAmount: number; outAmount: number; netAmount: number; expenseTotal: number
  }
  accounts: Array<{ id:number; code:string; name:string; typeName:string; balance:number; share:number }>
  monthly: Array<{ month:string; inAmount:number; outAmount:number; netAmount:number }>
  byBizType: Array<{ bizType:number; bizTypeName:string; inAmount:number; outAmount:number; txCount:number }>
  expenseByCategory: Array<{ categoryName:string; amount:number; claimCount:number; share:number }>
  pending: { approveAmount:number; approveCount:number; payAmount:number; payCount:number }
}

export const getFinanceDashboardApi = (p: { startDate?: string; endDate?: string } = {}) =>
  client.get<FinanceDashboard>('/finance/dashboard', { params: p })

/** 资金流水的准确供应商退款来源，仅只读追溯。 */
interface SupplierRefundTrace {
  id: number; refund_no: string; status: number; amount: string; refund_date: string
  fund_transaction_id: number | null; voucher_id: number | null; voucher_generate_error: string | null
}
export const getSupplierRefundTraceApi = (id: number, config: import('axios').AxiosRequestConfig) =>
  client.get<SupplierRefundTrace>(`/supplier-refunds/${id}`, config)
