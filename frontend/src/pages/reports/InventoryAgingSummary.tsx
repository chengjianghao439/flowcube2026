import type { AgingBucket } from '@/api/inventory'
import { SummaryStrip } from '@/components/shared/SummaryStrip'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { money, qty } from '@/lib/format'
import { agingPeriods, agingQuantities } from './inventory-aging.periods'

function UnitBreakdown({ bucket, period }: { bucket: AgingBucket; period: string }) {
  if (!bucket.skuCount) return null
  const parts = agingQuantities(bucket)
  if (!parts) return <span>单位待核</span>
  const text = parts.join(' · ')
  if (parts.length <= 3 && text.length <= 24) return <span>{text}</span>
  return <Popover>
    <PopoverTrigger asChild>
      <Button type="button" variant="ghost" size="sm" className="h-auto p-0 text-xs text-foreground underline decoration-dotted underline-offset-4"
        aria-label={'查看' + period + '的分单位数量'}>分单位查看（{parts.length} 项）</Button>
    </PopoverTrigger>
    <PopoverContent align="start" aria-label={period + '的分单位数量'} className="w-60 space-y-2 p-3 text-sm">
      <p className="font-medium">{period} · 分单位数量</p>
      <ul className="max-h-60 space-y-1 overflow-auto tabular-nums">
        {parts.map(part => <li key={part} className="break-words">{part}</li>)}
      </ul>
    </PopoverContent>
  </Popover>
}

export function InventoryAgingSummary({ buckets }: { buckets: AgingBucket[] }) {
  return <SummaryStrip items={buckets.map(bucket => {
    const label = agingPeriods[bucket.bucket as keyof typeof agingPeriods] ?? bucket.bucket
    return {
      label,
      tone: bucket.bucket === '90+' ? 'text-warning-ink' : undefined,
      value: <>
        {money(bucket.totalValue)}
        <span className="block text-xs font-normal leading-5 text-muted-foreground">
          {qty(bucket.skuCount)} SKU
          {!!bucket.zeroCostSkuCount && <span className="text-warning-ink"> · {qty(bucket.zeroCostSkuCount)} 个按 0 估值</span>}
        </span>
        <span className="block text-xs font-normal leading-5 text-foreground">
          <UnitBreakdown bucket={bucket} period={label} />
        </span>
      </>,
    }
  })} />
}
