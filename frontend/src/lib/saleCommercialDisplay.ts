import { unitPrice as formatUnitPrice } from '@/lib/format'
import type { SaleOrder } from '@/types/sale'
import type { CommercialGroup, CommercialPrintItem } from '@/types/sale-commercial'

type SaleAmounts = Pick<SaleOrder, 'commercialModel' | 'totalAmount' | 'discountAmount'
  | 'frozenNetAmount' | 'shippedNetAmount' | 'unshippedNetAmount'>

const validAmount = (amount: unknown): amount is number =>
  typeof amount === 'number' && Number.isFinite(amount) && amount >= 0

/** 历史单和成套单仍按原单头展示。冻结净额有效时，即使为零也以服务端为准。 */
export function hasFrozenSaleAmount(order: SaleAmounts): order is SaleAmounts & { frozenNetAmount: number } {
  return order.commercialModel !== 'kit-v1' && validAmount(order.frozenNetAmount)
}

export function saleOrderNetAmount(order: SaleAmounts): number {
  return hasFrozenSaleAmount(order) ? order.frozenNetAmount : Math.max(0, order.totalAmount - (order.discountAmount ?? 0))
}

/** 只展示完整且能闭合的已发、未发数据。退货与回款会改变应收，不能从应收反推。 */
export function saleOrderShipmentAmounts(order: SaleAmounts) {
  const { shippedNetAmount: shipped, unshippedNetAmount: unshipped } = order
  if (!hasFrozenSaleAmount(order) || !validAmount(shipped) || !validAmount(unshipped)) return null
  if (Math.round(shipped * 100) + Math.round(unshipped * 100) !== Math.round(saleOrderNetAmount(order) * 100)) return null
  return { shipped, unshipped }
}

export function commercialUnit(group?: CommercialGroup): string {
  return group?.kind === 'kit' ? (group.metadata.kitUnit || '套') : (group?.components[0]?.unit ?? '')
}

export function commercialPrintRows(groups: CommercialGroup[]): CommercialPrintItem[] {
  return groups
    .filter((g) => g.targetQty > 0)
    .map((g) => {
      const c = g.components[0],
        entry = g.metadata.entry
      const wholeOriginal = g.targetQty === g.originalQty
      const packaging = g.kind === 'ordinary' && entry && wholeOriginal
      const unitPrice = g.kind === 'kit' ? g.unitPrice : packaging ? entry.entryUnitPrice : g.unitPrice
      return {
        productCode: g.kind === 'kit' ? (g.kitCode ?? '') : (c?.productCode ?? ''),
        productName: g.kind === 'kit' ? (g.kitName ?? '') : (c?.productName ?? ''),
        unit: g.kind === 'kit' ? commercialUnit(g) : packaging ? entry.entryUnit : (c?.unit ?? ''),
        quantity: packaging ? entry.entryQty : g.targetQty,
        unitPrice,
        priceText: formatUnitPrice(unitPrice, g.kind === 'ordinary' && !packaging ? 8 : 4),
        amount: g.amount,
        articleNumber: g.kind === 'ordinary' ? (c?.articleNumber ?? '') : (g.metadata.kitIdentity?.articleNumber ?? ''),
        spec: g.kind === 'ordinary' ? (c?.spec ?? '') : (g.metadata.kitIdentity?.spec ?? ''),
        color: g.kind === 'ordinary' ? (c?.color ?? '') : (g.metadata.kitIdentity?.color ?? ''),
        remark:
          g.kind === 'ordinary' && entry && !wholeOriginal
            ? `原成交依据 ${entry.entryQty}${entry.entryUnit} × ${Number(entry.entryUnitPrice).toFixed(4)}/${entry.entryUnit}；1${entry.entryUnit}=${entry.conversionRate}${c?.unit ?? ''}；本行显示当前基本量与已存基本单价`
            : ''
      }
    })
}
