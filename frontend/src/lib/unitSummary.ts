import { qty as formatQty } from '@/lib/format'
import { roundQuantity } from '@/lib/qtyStep'

export interface UnitTotal {
  unit: string
  qty: number
}

/** 单品数量与单位拼接：有单位沿用原单位，无单位仅展示数字，绝不硬拼「件」。 */
export function formatQtyWithUnit(value: number, unit?: string | null): string {
  const numText = formatQty(value)
  const trimmed = typeof unit === 'string' ? unit.trim() : ''
  return trimmed ? `${numText} ${trimmed}` : numText
}

/** 将多条明细按计量单位分组求和，保持首次出现顺序，避免跨单位数量混淆相加。 */
export function aggregateUnitTotals(
  items: ReadonlyArray<{ qty: number; unit?: string | null }>,
): UnitTotal[] {
  const byUnit = new Map<string, number>()
  for (const item of items) {
    const q = Number(item.qty)
    if (!Number.isFinite(q) || q <= 0) continue
    const unit = typeof item.unit === 'string' ? item.unit.trim() : ''
    byUnit.set(unit, roundQuantity((byUnit.get(unit) ?? 0) + q))
  }
  return [...byUnit.entries()].map(([unit, qty]) => ({ unit, qty }))
}

/** 紧凑展示多单位汇总（不含「共」前缀），例如 `12.5 米` 或 `12.5 米 + 3 个`。 */
export function formatUnitTotalsCompact(
  unitTotals?: ReadonlyArray<UnitTotal> | null,
  fallbackTotalQty?: number,
  maxUnits = 3,
): string {
  const valid = (unitTotals ?? []).filter((u) => Number.isFinite(u.qty) && u.qty > 0)
  if (valid.length > 0) {
    const shown = valid.slice(0, maxUnits).map((u) => formatQtyWithUnit(u.qty, u.unit))
    if (valid.length > maxUnits) {
      return `${shown.join(' + ')} 等 ${valid.length} 种单位`
    }
    return shown.join(' + ')
  }
  if (typeof fallbackTotalQty === 'number' && Number.isFinite(fallbackTotalQty) && fallbackTotalQty > 0) {
    return formatQty(fallbackTotalQty)
  }
  return ''
}

/** 带「共」前缀的多单位汇总，例如 `共 12.5 米` 或 `12.5 米 + 3 个`。 */
export function formatUnitTotalsSummary(
  unitTotals?: ReadonlyArray<UnitTotal> | null,
  fallbackTotalQty?: number,
  maxUnits = 3,
): string {
  const valid = (unitTotals ?? []).filter((u) => Number.isFinite(u.qty) && u.qty > 0)
  if (valid.length === 1) {
    return `共 ${formatQtyWithUnit(valid[0].qty, valid[0].unit)}`
  }
  if (valid.length > 1) {
    return formatUnitTotalsCompact(valid, undefined, maxUnits)
  }
  if (typeof fallbackTotalQty === 'number' && Number.isFinite(fallbackTotalQty) && fallbackTotalQty > 0) {
    return `共 ${formatQty(fallbackTotalQty)}`
  }
  return ''
}
