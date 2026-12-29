import type { PriceLookup } from '@/hooks/useLatestPriceHistory'
import type { CustomerSalePriceHistoryItem } from '@/api/sale'

export interface PriceHistoryHintItem extends CustomerSalePriceHistoryItem {
  baseUnitPrice?: number
  baseUnit?: string
  conversionRate?: number
}

interface CustomerPriceHistoryHintProps {
  history?: PriceHistoryHintItem[]
  lookup?: PriceLookup
  currentUnit?: string
  disabled?: boolean
  showUnit?: boolean
  onSelect: (unitPrice: number, item: PriceHistoryHintItem) => void
}

/**
 * 在明细「历史价」独立列中展示最近一次成交价，点击一键填入单价。
 */
export function CustomerPriceHistoryHint({ history, lookup, currentUnit, disabled = false, showUnit = false, onSelect }: CustomerPriceHistoryHintProps) {
  if (lookup === 'loading') return <span className="text-xs text-muted-foreground" aria-busy="true">查询中</span>
  if (lookup === 'empty') return <span className="text-xs text-muted-foreground">暂无</span>
  if (lookup) return (
    <button type="button" onClick={lookup.retry} disabled={disabled} title="仅重查该商品的历史价，保留手填单价"
      className="min-h-8 whitespace-normal rounded text-xs font-medium text-primary underline-offset-2 hover:underline focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50">
      <span className="inline-block text-warning-ink">查价失败</span> <span className="inline-block">重试</span>
    </button>
  )
  const latest = history?.[0]
  // 采购另有按包装单位换算的回填逻辑，销售必须在当前行同单位下使用。
  if (!latest) return <span className="text-muted-foreground">—</span>
  if (currentUnit !== undefined && (!currentUnit.trim() || currentUnit.trim() !== latest.unit?.trim())) {
    return <span className="whitespace-normal text-xs text-warning-ink" title="请核对计价单位，手工输入单价">单位不符</span>
  }
  return (
    <button
      type="button"
      disabled={disabled}
      title={`${latest.orderNo} · ${latest.orderDate} · ${latest.quantity}${latest.unit}（点击填入单价）`}
      onClick={() => onSelect(latest.unitPrice, latest)}
      className="min-h-8 whitespace-normal text-sm font-medium text-primary tabular-nums [overflow-wrap:anywhere] underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
    >
      ¥{latest.unitPrice}{showUnit && latest.unit ? `/${latest.unit}` : ''}
    </button>
  )
}
