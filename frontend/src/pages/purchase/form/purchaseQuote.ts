import type { SupplierPurchasePriceHistoryItem } from '@/api/purchase'
import type { ProductUnit } from '@/types/products'
import { decimalUnits } from './purchaseSummary'

/** 仅属于当前录入行。商品资料、取价依据与提示不进入单据或未保存状态比较。 */
export interface QuoteState {
  readId?: number
  currentBase?: string
  source?: SupplierPurchasePriceHistoryItem
  notice?: string
}

interface QuoteRow {
  unit: string
  entryUnit?: string | null
  units?: ProductUnit[]
  quoteState?: QuoteState
  unitReadFailed?: boolean
}

function cleanUnit(value: string | undefined): value is string {
  return !!value && value.trim() === value
}

/** 先用八位基本价乘整倍换算，再按四位半入。相邻两价能产生同一基本价时不能声称报价唯一。 */
function convertedPrice(base: bigint, rate: number) {
  const factor = BigInt(rate)
  const ticks = (base * factor + 5000n) / 10000n
  if (ticks <= 0n || ticks > BigInt(Number.MAX_SAFE_INTEGER)) return null
  const price = Number(ticks) / 10000
  if (decimalUnits(price, 4) !== ticks) return null
  const matches = (q: bigint) => q > 0n && (q * 10000n + factor / 2n) / factor === base
  // 原单保存仍按 foldEntryItemWithRate 的浮点 round8 处理，临界值与精确半入可能不同。
  // 两种口径中任一种能把相邻四位报价折存为同一基本价，都不得把它作为唯一报价填入。
  const stored = (q: bigint) => q > 0n && decimalUnits(Math.round(Number(q) / 10000 / rate * 1e8) / 1e8, 8) === base
  const saved = stored(ticks)
  const ambiguous = matches(ticks - 1n) || matches(ticks + 1n) || (saved && (stored(ticks - 1n) || stored(ticks + 1n)))
  return { price, exact: matches(ticks) && saved, ambiguous }
}

export function purchaseQuote(row: QuoteRow, history: SupplierPurchasePriceHistoryItem, unit = row.entryUnit || row.unit) {
  const { baseUnit, baseUnitPrice, unit: original, conversionRate: oldRate } = history
  const base = baseUnitPrice != null ? decimalUnits(baseUnitPrice, 8) : null
  const basicReference = base && base > 0n && cleanUnit(baseUnit) ? '基本价 ¥' + baseUnitPrice + '/' + baseUnit : history.orderNo
  const blocked = (reason: string, reference = basicReference) => ({ price: null, notice: reason, reference, derived: false })
  if (history.conversionVerified !== true || !cleanUnit(baseUnit) || !cleanUnit(original) || !base
    || oldRate == null || !Number.isSafeInteger(oldRate) || (original === baseUnit ? oldRate !== 1 : oldRate <= 1)) {
    return blocked('原记录的基本单价或换算无法核实')
  }
  const previous = convertedPrice(base, oldRate)
  if (!previous || previous.price !== history.unitPrice) return blocked('原单报价无法核实')
  const derived = !previous.exact || previous.ambiguous
  const reference = derived ? basicReference : '¥' + previous.price + '/' + original
  if (baseUnit !== row.unit) return blocked('历史与本行的基本单位不同', reference)
  if (row.unitReadFailed || !row.quoteState?.currentBase) return blocked('当前商品单位尚未核实', reference)
  if (row.quoteState.currentBase !== row.unit) return blocked('商品基本单位已变', reference)
  const matches = row.units?.filter(u => u.unitName === unit) ?? []
  const rate = unit === row.unit ? 1 : matches.length === 1 && !matches[0].isBase ? matches[0].conversionRate : undefined
  if (!cleanUnit(unit) || rate == null || !Number.isSafeInteger(rate) || (unit !== row.unit && rate <= 1)) {
    return blocked('当前单位换算无法核实', reference)
  }
  const offer = convertedPrice(base, rate)
  if (!offer || offer.ambiguous) return blocked('无法唯一确定当前单位的四位报价', reference)
  const conversion = unit === row.unit ? '' : '（1 ' + unit + ' = ' + rate + ' ' + row.unit + '）'
  return { price: offer.price, reference, derived, notice: '已按历史基本价折算为 ¥' + offer.price + '/' + unit + conversion + '，请核对' }
}
