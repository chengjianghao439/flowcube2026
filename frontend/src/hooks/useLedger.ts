import { useActiveWorkspaceTab } from '@/hooks/useActiveWorkspaceTab'
import { useCompanyQueryKey } from '@/hooks/useCompanyQueryKey'
import { useQuery } from '@tanstack/react-query'
import {
  getTrialBalanceApi, getAccountLedgerApi, getAuxLedgerApi,
  getIncomeStatementApi, getBalanceSheetApi, getCashFlowApi,
} from '@/api/accounting'

const QK = 'acct-ledger'

export function isLedgerPeriod(period: string): boolean {
  return /^\d{4}(0[1-9]|1[0-2])$/.test(period)
}

export const useTrialBalance = (period: string) =>
  useQuery({ queryKey: useCompanyQueryKey([QK, 'trial', period]), queryFn: () => getTrialBalanceApi(period), enabled: isLedgerPeriod(period) })

export const useAccountLedger = (accountId: number | null, period: string, opts?: { auxId?: number | null; auxName?: string | null }) =>
  useQuery({
    queryKey: useCompanyQueryKey([QK, 'account', accountId, period, opts?.auxId ?? null, opts?.auxName ?? null]),
    queryFn: () => getAccountLedgerApi(accountId as number, period, opts),
    enabled: !!accountId && isLedgerPeriod(period),
  })

export const useAuxLedger = (period: string, accountCode: string, enabled = true) =>
  useQuery({
    queryKey: useCompanyQueryKey([QK, 'aux', period, accountCode]),
    queryFn: () => getAuxLedgerApi(period, accountCode),
    enabled: enabled && isLedgerPeriod(period) && Boolean(accountCode),
  })

export const useIncomeStatement = (period: string) =>
  useQuery({ queryKey: useCompanyQueryKey([QK, 'income', period]), queryFn: () => getIncomeStatementApi(period), enabled: useActiveWorkspaceTab() && /^\d{6}$/.test(period) })

export const useBalanceSheet = (period: string) =>
  useQuery({ queryKey: useCompanyQueryKey([QK, 'balance', period]), queryFn: () => getBalanceSheetApi(period), enabled: useActiveWorkspaceTab() && /^\d{6}$/.test(period) })

export const useCashFlow = (period: string) =>
  useQuery({ queryKey: useCompanyQueryKey([QK, 'cashflow', period]), queryFn: () => getCashFlowApi(period), enabled: useActiveWorkspaceTab() && /^\d{6}$/.test(period) })
