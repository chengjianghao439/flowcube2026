import type { CustomerSalePriceHistoryItem } from '@/api/sale'

export interface PriceHistoryHintItem extends CustomerSalePriceHistoryItem {
  baseUnitPrice?: number
  baseUnit?: string
  conversionRate?: number
}

interface CustomerPriceHistoryHintProps {
  history?: PriceHistoryHintItem[]
  currentUnit?: string
  disabled?: boolean
  showUnit?: boolean
  onSelect: (unitPrice: number, item: PriceHistoryHintItem) => void
}

/**
 * 在明细「历史价」独立列中展示最近一次成交价，点击一键填入单价。
 */
export function CustomerPriceHistoryHint({ history, currentUnit, disabled = false, showUnit = false, onSelect }: CustomerPriceHistoryHintProps) {
  const latest = history?.[0]
  // 采购另有按包装单位换算的回填逻辑，销售必须在当前行同单位下使用。
  if (!latest || (currentUnit !== undefined && (!currentUnit.trim() || currentUnit.trim() !== latest.unit?.trim()))) {
    return <span className="text-muted-foreground">—</span>
  }
  return (
    <button
      type="button"
      disabled={disabled}
      title={`${latest.orderNo} · ${latest.orderDate} · ${latest.quantity}${latest.unit}（点击填入单价）`}
      onClick={() => onSelect(latest.unitPrice, latest)}
      className="text-sm text-muted-foreground tabular-nums transition-colors hover:text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
    >
      ¥{latest.unitPrice}{showUnit && latest.unit ? `/${latest.unit}` : ''}
    </button>
  )
}
