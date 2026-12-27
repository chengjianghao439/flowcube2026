import { hasQuantityPrecision, roundQuantity } from '@/lib/qtyStep'

/** UI projection only: draft quantity is entry quantity; saved quantity is base quantity. */
interface PurchaseQuantityItem {
  _key?: number | string
  id?: number | string
  productId: number
  productName?: string
  unit: string
  entryUnit?: string | null
  quantity: number
  allowDecimal?: boolean
  entryQty?: number | null
  /** An explicitly supplied snapshot takes precedence over current unit metadata. */
  conversionRate?: number | null
  units?: readonly { unitName: string; conversionRate: number }[]
}

export interface PurchaseDraftSummaryItem extends PurchaseQuantityItem {
  unitPrice: number
}

export interface PurchaseQuantityGroup {
  key: string
  productId: number
  productName: string
  entryUnit: string
  baseUnit: string
  conversionRate: number | null
  /** null means the saved auxiliary entry quantity is unavailable, never zero. */
  quantity: number | null
  lineCount: number
}

interface PurchaseDraftSummary {
  /** null denotes an unsafe numeric aggregate, never an invented zero amount. */
  amount: number | null
  validLineCount: number
  invalidLineCount: number
  quantityGroups: PurchaseQuantityGroup[]
}

interface PurchaseSavedPriceInput {
  unit: string
  entryUnit?: string | null
  unitPrice: number
  quantity: number
  entryQty?: number | null
  conversionRate?: number | null
  amount?: number | null
}

interface PurchaseEntryPriceRestoration {
  entryUnitPrice: number | null
  /** Checks stored four-place quote evidence; it does not authorize a save or current units. */
  verified: boolean
  warning: string | null
}

const round4 = (value: number) => Math.round(value * 10_000) / 10_000
const round8 = (value: number) => Math.round(value * 100_000_000) / 100_000_000
const validProduct = (productId: number) => Number.isSafeInteger(productId) && productId > 0
const validRate = (rate: number | null | undefined): rate is number => typeof rate === 'number' && Number.isFinite(rate) && rate > 0

function displayRate(item: PurchaseQuantityItem, entryUnit: string, baseUnit: string, mode: 'draft' | 'saved'): number | null {
  if (entryUnit === baseUnit) return 1
  if (item.conversionRate !== undefined) return validRate(item.conversionRate) ? item.conversionRate : null
  if (mode === 'saved') return null
  const rate = item.units?.find(unit => unit.unitName === entryUnit)?.conversionRate
  return validRate(rate) ? rate : null
}

/**
 * Conservatively group only the same product and known unit relationship.
 * Product units have no global packaging identity, so even same-name units on
 * different products remain separate. Unknown auxiliary relationships retain
 * stable line identity and never fall back to a 1:1 conversion.
 */
export function groupPurchaseQuantities(items: readonly PurchaseQuantityItem[], mode: 'draft' | 'saved' = 'draft'): PurchaseQuantityGroup[] {
  const groups = new Map<string, PurchaseQuantityGroup>()
  items.forEach((item, index) => {
    if (!validProduct(item.productId)) return
    const baseUnit = item.unit.trim()
    const entryUnit = item.entryUnit?.trim() || baseUnit
    if (!baseUnit || !entryUnit) return
    const rawQty = mode === 'draft'
      ? item.quantity
      : item.entryQty ?? (entryUnit === baseUnit ? item.quantity : null)
    if (rawQty != null && (!Number.isFinite(rawQty) || rawQty <= 0 || !hasQuantityPrecision(rawQty))) return
    if (mode === 'draft' && !validDraftQuantity(rawQty, item.allowDecimal)) return
    const rate = displayRate(item, entryUnit, baseUnit, mode)
    const relationship = rate ?? `unknown:${item._key ?? item.id ?? index}`
    const key = JSON.stringify([item.productId, entryUnit, baseUnit, relationship])
    const existing = groups.get(key)
    if (existing) {
      existing.quantity = existing.quantity == null || rawQty == null ? null : roundQuantity(existing.quantity + rawQty)
      existing.lineCount += 1
      return
    }
    groups.set(key, {
      key,
      productId: item.productId,
      productName: item.productName || '',
      entryUnit,
      baseUnit,
      conversionRate: rate,
      quantity: rawQty,
      lineCount: 1,
    })
  })
  return [...groups.values()]
}

function validDraftQuantity(value: number | null, allowDecimal = false): value is number {
  return value != null && value > 0 && (allowDecimal || Number.isSafeInteger(value))
    && hasQuantityPrecision(value) && Number.isSafeInteger(Math.round(value * 100))
}

/** 只解析已折算的非负数。按十进制原值取整数，避免二进制乘法吞掉半分。 */
export function decimalUnits(value: number, scale: 2 | 4 | 8): bigint | null {
  if (!Number.isFinite(value) || value < 0) return null
  const [mantissa, exponent = '0'] = String(value).split('e')
  const [whole, fraction = ''] = mantissa.split('.')
  const zeros = scale + Number(exponent) - fraction.length
  return zeros < 0 ? null : BigInt(whole + fraction + '0'.repeat(zeros))
}

/** 已录入四位以内的有效单价换单位，按有理数直接半入到四位，避免先求浮点换算比。 */
export function convertPurchaseEntryPrice(price: number, from: number, to: number): number {
  const ticks = decimalUnits(price, 4)
  if (ticks != null && Number.isSafeInteger(from) && from > 0 && Number.isSafeInteger(to) && to > 0) {
    const divisor = BigInt(from)
    const rounded = (ticks * BigInt(to) + divisor / 2n) / divisor
    if (rounded <= BigInt(Number.MAX_SAFE_INTEGER)) {
      const value = Number(rounded) / 10000
      if (decimalUnits(value, 4) === rounded) return value
    }
  }
  // 不改变旧异常输入的兼容行为，也不改变后续单价校验。
  return Math.round(price * (to / from) * 10000) / 10000
}

function amountFromCents(cents: bigint): number | null {
  if (cents > BigInt(Number.MAX_SAFE_INTEGER)) return null
  const value = Number(cents) / 100
  return decimalUnits(value, 2) === cents ? value : null
}

/** 对照 preparePurchaseItems 的最终金额，折成基本单位后按两位数量、八位单价逐行取分。 */
function foldedCents(entryQty: number, quote: number, rate: number, allowDecimal: boolean): bigint | null {
  if (!validDraftQuantity(entryQty, allowDecimal) || !Number.isFinite(quote) || quote < 0) return null
  const baseQty = entryQty * rate
  if (!validDraftQuantity(baseQty, allowDecimal)) return null
  const quantity = decimalUnits(roundQuantity(baseQty), 2)
  const price = decimalUnits(round8(quote / rate), 8)
  if (quantity == null || price == null) return null
  return (quantity * price + 50_000_000n) / 100_000_000n
}

function draftLineCents(quantity: number, unitPrice: number, item?: PurchaseQuantityItem): bigint | null {
  let rate = 1
  if (item?.entryUnit && item.entryUnit !== item.unit) {
    // 新建与修改都按当前换算保存。尚无当前资料时仅使用明确的原单快照。
    const current = item.units?.find(unit => unit.unitName === item.entryUnit)
    const resolved = current ? current.conversionRate : item.conversionRate
    if (!validRate(resolved)) return null
    rate = resolved
  }
  return foldedCents(quantity, unitPrice, rate, item?.allowDecimal === true)
}

export function purchaseDraftLineAmount(quantity: number, unitPrice: number, item?: PurchaseQuantityItem): number | null {
  const cents = draftLineCents(quantity, unitPrice, item)
  return cents == null ? null : amountFromCents(cents)
}

/** Always receives the complete draft, independent of the virtual table's mounted rows. */
export function summarizePurchaseDraft(items: readonly PurchaseDraftSummaryItem[]): PurchaseDraftSummary {
  const validItems: PurchaseDraftSummaryItem[] = []
  let totalCents = 0n
  items.forEach(item => {
    const cents = draftLineCents(item.quantity, item.unitPrice, item)
    if (!validProduct(item.productId) || !item.unit.trim() || cents == null || amountFromCents(cents) == null) return
    validItems.push(item)
    totalCents += cents
  })
  return {
    amount: amountFromCents(totalCents),
    validLineCount: validItems.length,
    invalidLineCount: items.length - validItems.length,
    quantityGroups: groupPurchaseQuantities(validItems),
  }
}

/**
 * Recover a four-place entry-price candidate from stored basic price and the
 * original conversion snapshot. Never reverse the two-place amount into a
 * quote. Verify both the saved amount and the eight-place basic-price evidence;
 * high conversion rates can leave multiple valid four-place quotes, so matching
 * the amount alone is insufficient. No current master-data or save rule changes.
 */
export function restorePurchaseEntryPrice(item: PurchaseSavedPriceInput): PurchaseEntryPriceRestoration {
  const fail = (entryUnitPrice: number | null, warning: string): PurchaseEntryPriceRestoration => ({ entryUnitPrice, verified: false, warning })
  if (!Number.isFinite(item.unitPrice) || item.unitPrice < 0) return fail(null, '原单单价无效，请核对录入单价')
  const baseUnit = item.unit.trim()
  const auxiliary = !!item.entryUnit && item.entryUnit.trim() !== baseUnit
  const rate = auxiliary ? item.conversionRate : 1
  if (!validRate(rate)) return fail(null, '原单辅助单位换算信息不完整，请核对录入单价')
  const candidate = round4(item.unitPrice * rate)
  if (!Number.isFinite(candidate) || !Number.isSafeInteger(Math.round(candidate * 10_000))) return fail(null, '原单单价超出可可靠回显范围，请核对录入单价')
  const entryQty = item.entryQty ?? (auxiliary ? null : item.quantity)
  if (entryQty == null || !Number.isFinite(entryQty) || entryQty <= 0) return fail(candidate, '原单录入数量不完整，请核对录入单价')
  const cents = foldedCents(entryQty, candidate, rate, true)
  if (item.amount == null || cents == null || roundQuantity(entryQty * rate) !== item.quantity || amountFromCents(cents) !== item.amount) {
    return fail(candidate, '录入单价候选与原单金额无法核对，请核对后再保存')
  }
  if (!auxiliary && candidate !== item.unitPrice) return fail(candidate, '原单报价超出四位精度，请核对录入单价')
  if (auxiliary) {
    const matches = (quote: number) => quote >= 0 && round8(quote / rate) === item.unitPrice
    if (!matches(candidate)) return fail(candidate, '原单基本单价无法还原四位录入报价，请核对后再保存')
    if (matches(round4(candidate + 0.0001)) || (candidate >= 0.0001 && matches(round4(candidate - 0.0001)))) {
      return fail(candidate, '原单换算信息无法唯一还原录入报价，请核对后再保存')
    }
  }
  return { entryUnitPrice: candidate, verified: true, warning: null }
}
