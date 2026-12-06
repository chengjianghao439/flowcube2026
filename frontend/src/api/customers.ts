import { payloadClient as client } from './client'
import type { PaginatedData } from '@/types'
import type { Customer, CustomerPerformance, CreateCustomerParams, UpdateCustomerParams } from '@/types/customers'
export const getCustomersApi = (params: object, config?: Parameters<typeof client.get>[1]) => client.get<PaginatedData<Customer>>('/customers', { ...config, params })
export const getCustomerApi = (id: number, config?: Parameters<typeof client.get>[1]) => client.get<Customer>(`/customers/${id}`, config)
export const getCustomerPerformanceApi = (id: number, config?: Parameters<typeof client.get>[1]) => client.get<CustomerPerformance>(`/customers/${id}/performance`, config)
export const createCustomerApi = (data: CreateCustomerParams, config?: Parameters<typeof client.post>[2]) => client.post<{ id: number }>('/customers', data, config)
export const updateCustomerApi = (id: number, data: UpdateCustomerParams, config?: Parameters<typeof client.put>[2]) => client.put<null>(`/customers/${id}`, data, config)
export const deleteCustomerApi = (id: number, config?: Parameters<typeof client.delete>[1]) => client.delete<null>(`/customers/${id}`, config)
