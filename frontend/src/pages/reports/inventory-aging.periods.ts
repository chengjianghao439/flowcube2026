import type { AgingBucket } from '@/api/inventory'
import { qty } from '@/lib/format'

export const agingPeriods = {
  '0-30': '0–29 天',
  '30-60': '30–59 天',
  '60-90': '60–89 天',
  '90+': '90 天及以上',
} as const

// 同一分档内每个商品恰好归于一个基本单位，不能拿已加载的部分明细补全汇总。
export function agingQuantities(bucket: AgingBucket): string[] | null {
  const totals = bucket.unitTotals
  if (!totals?.length) return null
  const units = new Set<string>()
  const parts: string[] = []
  let covered = 0
  for (const { unit, skuCount, totalQty } of totals) {
    const label = unit?.trim() || ''
    if (!Number.isSafeInteger(skuCount) || skuCount <= 0 || units.has(label)) return null
    if (label && !Number.isFinite(totalQty)) return null
    units.add(label)
    covered += skuCount
    parts.push(label ? qty(totalQty) + ' ' + label : qty(skuCount) + ' 个 SKU 单位待核')
  }
  return covered === bucket.skuCount ? parts : null
}
