import type { KitReadOwner } from '@/api/kits'
import type { CustomerAddressGuard } from './useCustomerAddresses'
import { assertKitReadOwner } from './useKits'
import { commercialReadConfig } from '@/api/sale-commercial'
import { useQuery, useMutation, useQueryClient, keepPreviousData } from '@tanstack/react-query'
import { getCustomersApi, createCustomerApi, updateCustomerApi, deleteCustomerApi } from '@/api/customers'
import type { PaginatedData } from '@/types'
import type { CreateCustomerParams, Customer, UpdateCustomerParams } from '@/types/customers'
import { toast } from '@/lib/toast'
export const useCustomers = (params: object, keepPrevious = false, readOwner?: KitReadOwner, guard?: CustomerAddressGuard, enabled = true) => {
  const key = readOwner ? ['customers', params, readOwner.baseURL, readOwner.userId, readOwner.sessionGeneration] : ['customers', params]
  const active = enabled && (!guard || guard.isCurrent())
  return useQuery<PaginatedData<Customer>>({
    queryKey: guard ? [...key, 'finder', guard.epoch] : key,
    enabled: active,
    subscribed: active,
    queryFn: async context => {
      if (guard && !guard.isCurrent()) throw Error('当前读取已暂停')
      if (!readOwner && !guard) return getCustomersApi(params).then(r => r!)
      if (readOwner) assertKitReadOwner(readOwner)
      // 由本次查询提供信号，严格模式重新订阅也不会复用已取消的请求。
      const data = await getCustomersApi(params, {
        ...(readOwner && commercialReadConfig(readOwner)),
        signal: guard ? context.signal : undefined,
      })
      if (readOwner) assertKitReadOwner(readOwner)
      if (guard && !guard.isCurrent()) throw Error('当前读取已暂停')
      return data
    },
    placeholderData: keepPrevious ? keepPreviousData : undefined,
  })
}
export const useCreateCustomer = () => {
  const qc=useQueryClient()
  return useMutation({
    mutationFn:(data:CreateCustomerParams)=>createCustomerApi(data, { skipGlobalError: true }),
    onSuccess:()=>{ qc.invalidateQueries({queryKey:['customers']}); toast.success('客户已创建') },
    onError:(e:unknown)=>toast.error(e instanceof Error ? e.message : '创建失败'),
  })
}
export const useUpdateCustomer = () => {
  const qc=useQueryClient()
  return useMutation({
    mutationFn:({id,data}:{id:number;data:UpdateCustomerParams})=>updateCustomerApi(id,data, { skipGlobalError: true }),
    onSuccess:()=>{ qc.invalidateQueries({queryKey:['customers']}); toast.success('客户已更新') },
    onError:(e:unknown)=>toast.error(e instanceof Error ? e.message : '更新失败'),
  })
}
export const useDeleteCustomer = () => {
  const qc=useQueryClient()
  return useMutation({
    mutationFn:(id:number)=>deleteCustomerApi(id, { skipGlobalError: true }),
    onSuccess:()=>{ qc.invalidateQueries({queryKey:['customers']}); toast.success('客户已删除') },
    onError:(e:unknown)=>toast.error(e instanceof Error ? e.message : '删除失败'),
  })
}
