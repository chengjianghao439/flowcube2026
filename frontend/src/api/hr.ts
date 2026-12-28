import { payloadClient as client } from './client'
import { withRequestKeyHeaders } from '@/lib/requestKey'
import type { PaginatedData } from '@/types'

export interface HrEmployee {
  id: number
  empNo: string
  name: string
  idCardNo: string | null
  departmentId: number | null
  departmentName: string | null
  hireDate: string | null
  status: number
  isActive: boolean
}

export interface HrPayroll {
  id: number
  period: string
  payrollNo: string
  totalGross: number
  totalSocialCompany: number
  totalTax: number
  totalNet: number
  status: number
  empCount: number
  accruedAt?: string | null
  paidAccountId?: number | null
  createdAt: string
}

export interface HrSocialRateValues {
  year: string
  socialCompanyRate: number
  socialPersonalRate: number
  fundCompanyRate: number
  fundPersonalRate: number
  baseMin: number
  baseMax: number
}

export interface HrSocialRate extends HrSocialRateValues {
  id?: number
  companyId: number
  revision?: string // 旧服务无版本，仍可查看
  baseMinText?: string
  baseMaxText?: string
}

export interface HrSocialRateUpdate {
  values: Omit<HrSocialRateValues, 'baseMin' | 'baseMax'> & { baseMin: number | string; baseMax: number | string }
  expectedRevision: string
}

export interface HrPayrollLine {
  id: number
  employeeId: number
  employeeName: string
  empNo: string
  grossEntered: boolean
  gross: number | null
  socialCompany: number
  socialPersonal: number
  tax: number
  net: number
}

export interface HrPayrollDetail extends HrPayroll {
  lines: HrPayrollLine[]
}

export const getHrEmployeesApi = (params?: { page?: number; pageSize?: number; keyword?: string }) =>
  client.get<PaginatedData<HrEmployee>>('/hr/employees', { params })

export const createHrEmployeeApi = (body: {
  empNo?: string
  name: string
  idCardNo?: string | null
  departmentName?: string | null
  hireDate?: string | null
}) => client.post<{ id: number; empNo: string }>('/hr/employees', body)

export const updateHrEmployeeApi = (id: number, body: Partial<{
  name: string
  idCardNo: string | null
  departmentName: string | null
  hireDate: string | null
  status: number
  isActive: boolean
}>) => client.put<unknown>(`/hr/employees/${id}`, body)

export const getHrSocialRatesApi = (year: string) =>
  client.get<HrSocialRate>('/hr/social-rates', { params: { year }, skipGlobalError: true })
export const upsertHrSocialRateApi = (body: HrSocialRateUpdate) =>
  client.put<HrSocialRate>('/hr/social-rates', body, { skipGlobalError: true })

export const getHrPayrollsApi = (params?: { page?: number; pageSize?: number; period?: string }) =>
  client.get<PaginatedData<HrPayroll>>('/hr/payrolls', { params })

export const createHrPayrollApi = (period: string, requestKey?: string) =>
  client.post<{ id: number; payrollNo: string }>(
    '/hr/payrolls',
    { period },
    requestKey ? { headers: withRequestKeyHeaders(requestKey) } : undefined,
  )

export const getHrPayrollDetailApi = (id: number) =>
  client.get<HrPayrollDetail>(`/hr/payrolls/${id}`)

export const updateHrPayrollLineApi = (id: number, lineId: number, gross: number, requestKey: string) =>
  client.patch<unknown>(`/hr/payrolls/${id}/lines/${lineId}`, { gross }, { headers: withRequestKeyHeaders(requestKey) })

export const batchUpdateHrPayrollLinesApi = (id: number, lines: Array<{ lineId: number; gross: number }>, requestKey?: string) =>
  client.put<{ payrollId: number; updated: number }>(
    `/hr/payrolls/${id}/lines`,
    { lines },
    requestKey ? { headers: withRequestKeyHeaders(requestKey) } : undefined,
  )

export const calculateHrPayrollApi = (id: number) =>
  client.post<unknown>(`/hr/payrolls/${id}/calculate`)

export const accrueHrPayrollApi = (id: number, requestKey?: string) =>
  client.post<{ id: number; accruedAt: string }>(
    `/hr/payrolls/${id}/accrue`,
    undefined,
    requestKey ? { headers: withRequestKeyHeaders(requestKey) } : undefined,
  )

export const payHrPayrollApi = (id: number, body: { accountId: number; paidDate?: string }, requestKey?: string) =>
  client.post<unknown>(
    `/hr/payrolls/${id}/pay`,
    body,
    requestKey ? { headers: withRequestKeyHeaders(requestKey) } : undefined,
  )
