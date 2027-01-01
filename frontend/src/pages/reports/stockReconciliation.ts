import type { StockCorrectionReceipt } from '@/api/inventory'
import type { AvgCostResult } from '@/hooks/useAvgCostReconciliation'
import { money } from '@/lib/format'

export function stockReview(data?: AvgCostResult | null) {
  const stock = data?.allDriftedCount ?? data?.driftedCount ?? 0
  const reserved = data?.reservedDriftedCount ?? 0
  const checkedReserved = Array.isArray(data?.reservedList)
  const changed = stock > 0 || reserved > 0
  const validVersion = typeof data?.reviewVersion === 'string' && /^[a-f0-9]{64}$/.test(data.reviewVersion)
  const showRange = data?.truncated && typeof data.matchedRows === 'number' && data.matchedRows > data.totalRows
  const allValue = data?.allDiffValue
  const range = showRange
    ? `当前显示 ${data.totalRows} / ${data.matchedRows} 行${typeof allValue === 'number' ? '。' : '，价值差合计为已显示范围。'}` : ''
  const value = showRange && typeof allValue === 'number'
    ? `已显示价值差 ${money(data.totalDiffValue)}，全部价值差 ${money(allValue)}。`
    : `价值差合计 ${money(data?.totalDiffValue)}。`
  const quantity = stock ? `检测到 ${stock} 项账面差异，${value}` : ''
  const description = !data ? '核对账面数量与在库条码余量。'
    : stock ? quantity
    : reserved ? '实际库存与账面相符，预占数量仍有差异。'
    : !data.totalRows ? (checkedReserved ? '当前范围内没有在库记录或预占差异。' : '当前范围内没有在库记录。')
    : (checkedReserved ? '已核对在库条码余量和有效预占记录。' : '已核对账面数量与在库条码余量。')
  const differences = checkedReserved ? `库存数量 ${stock} 项，预占数量 ${reserved} 项` : `库存数量 ${stock} 项，预占数量未展示`
  const confirmDescription = `将校正当前权限范围内的全部差异（${differences}）。按在库条码余量和有效预占记录重新计算，实物和成本保持不变。`
  return { stock, reserved, checkedReserved, changed, validVersion, range, description, confirmDescription }
}

export function correctionFeedback(result?: StockCorrectionReceipt | null) {
  const validCount = (count: number) => Number.isSafeInteger(count) && count >= 0
  if (!result?.ok || !validCount(result.fixed) || !validCount(result.reservedFixed)
    || !validCount(result.affectedDimensions) || result.fixed !== result.total
    || result.rows?.length !== result.fixed || result.reservedRows?.length !== result.reservedFixed
    || result.affectedDimensions < Math.max(result.fixed, result.reservedFixed)
    || result.affectedDimensions > result.fixed + result.reservedFixed) {
    throw Error('校正结果不完整，请重新核对库存与预占')
  }
  return result.affectedDimensions
    ? `已校正库存数量 ${result.fixed} 项，预占数量 ${result.reservedFixed} 项`
    : '库存与预占均相符，无需校正'
}
