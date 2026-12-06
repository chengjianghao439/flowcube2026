import { payloadClient as client } from './client'

export interface PriceListOption {
  id: number
  name: string
  isActive: boolean
}

export interface CustomerResolvedPrice {
  salePrice: number
  priceLevel: string | null
  priceLevelName: string
  source?: 'price_list' | 'price_level' // 兼容旧响应；缺失时不推断价格表或等级
  priceListId?: number
}

export const getPriceListsApi        = (config?: Parameters<typeof client.get>[1]) => client.get<PriceListOption[]>('/price-lists', config)
export const getCustomerPriceApi     = (customerId:number, productId:number, config?: Parameters<typeof client.get>[1]) => client.get<CustomerResolvedPrice|null>('/price-lists/customer-price', { ...config, params:{customerId,productId} })
export const bindCustomerApi         = (customerId:number, priceLevel:'A'|'B'|'C'|'D', priceListIdOrConfig?: number | null | Parameters<typeof client.put>[2], maybeConfig?: Parameters<typeof client.put>[2]) => {
  const isConfig = typeof priceListIdOrConfig === 'object' && priceListIdOrConfig !== null
  const priceListId = isConfig ? undefined : priceListIdOrConfig
  const config = isConfig ? priceListIdOrConfig : maybeConfig
  return client.put<null>('/price-lists/bind-customer', { customerId, priceLevel, ...(priceListId !== undefined ? { priceListId } : {}) }, config)
}
