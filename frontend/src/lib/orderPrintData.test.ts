import { expect, test } from 'vitest'
import { mapSaleOrderToPrint, mapPurchaseOrderToPrint } from './orderPrintData'
import type { SaleOrder } from '@/types/sale'
import type { PurchaseOrder } from '@/types/purchase'

test('sales print keeps gross field compatible and supplies discount and net for the same order', () => {
  const order = { totalAmount: 226.3, discountAmount: 1.2345, items: [{ productCode: 'P1', productName: '商品', unit: '个', quantity: 1, unitPrice: 23.1234, amount: 23.12 }] } as SaleOrder
  const result = mapSaleOrderToPrint(order)
  expect(result.data.totalAmount).toBe('¥226.30')
  expect(result.data.discountAmount).toBe('¥1.23')
  expect(result.data.netAmount).toBe('¥225.07')
  expect(result.items[0].priceText).toBe('¥23.1234')
  expect(mapSaleOrderToPrint({ ...order, discountAmount: 0 }).data.netAmount).toBe('¥226.30')
  const purchase = mapPurchaseOrderToPrint({ totalAmount: 226.3, items: [] } as unknown as PurchaseOrder)
  expect(purchase.data.totalAmount).toBe('¥226.30')
  expect(purchase.data.netAmount).toBeUndefined()
})

test('普通销售打印保留商品原值和原折扣，成交净额使用冻结依据且零额不会回退', () => {
  const order = { totalAmount: 180, discountAmount: 3, frozenNetAmount: 177.30,
    shippedNetAmount: 118.20, unshippedNetAmount: 59.10, items: [] } as unknown as SaleOrder
  const before = { ...order }
  expect(mapSaleOrderToPrint(order).data).toMatchObject({
    totalAmount: '¥180.00', discountAmount: '¥3.00', netAmount: '¥177.30'
  })
  expect(order).toEqual(before)
  const zero = { ...order, frozenNetAmount: 0, shippedNetAmount: 0, unshippedNetAmount: 0 }
  expect(mapSaleOrderToPrint(zero).data.netAmount).toBe('¥0.00')
  for (const value of [Number.NaN, -1, null, undefined, '']) {
    const malformed = { ...order, frozenNetAmount: value } as SaleOrder
    expect(mapSaleOrderToPrint(malformed).data.netAmount).toBe('¥177.00')
  }
  expect(mapSaleOrderToPrint({ ...order, commercialModel: 'kit-v1' }).data.netAmount).toBe('¥177.00')
})
