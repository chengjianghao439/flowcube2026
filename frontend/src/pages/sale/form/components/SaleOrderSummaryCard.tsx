import { money } from '@/lib/format'
import { useId } from 'react'
import { AlertTriangle } from 'lucide-react'
import { Input } from '@/components/ui/input'
import { OrderFieldError } from '@/components/shared/OrderFieldError'
import { SectionCard } from '@/components/shared/SectionCard'
import { cn } from '@/lib/utils'
import { baseQtyOf, type DraftItem } from '../validate'
import { summarizeSaleQuantities } from '@/lib/salePresentation'

export function SaleOrderSummaryCard({
  items, total, discount, discountedTotal, discountAmount, onDiscountChange,
  editableDiscount = true, warningText, compact = false, discountError,
}: {
  compact?: boolean
  discountError?: string
  items: DraftItem[]
  total: number
  discount: number
  discountedTotal: number
  discountAmount: string
  onDiscountChange?: (value: string) => void
  editableDiscount?: boolean
  warningText?: string
}) {
  const discountId = useId()
  const errorId = `${discountId}-error`
  const filled = items.filter(item => item.productId > 0)
  const quantities = summarizeSaleQuantities(filled.map(item => ({ ...item, quantity: baseQtyOf(item) })))
  const belowCost = filled.some(item => item.costPrice != null && item.unitPrice < Number(item.costPrice))

  if (compact) return (
    <SectionCard compact contentClassName="px-4 py-3">
      <div role="group" aria-label="金额汇总" className="flex flex-wrap items-start gap-x-6 gap-y-3 text-sm">
        <div className="flex min-h-9 flex-wrap items-center gap-x-6 gap-y-2">
          <p className="flex items-baseline gap-2"><span className="text-muted-foreground">明细</span><span className="tabular-nums">{filled.length} 行</span></p>
          <p className="flex items-baseline gap-2"><span className="text-muted-foreground">基本数量</span><span className="tabular-nums">{quantities.map(q => `${q.ordered} ${q.unit}`).join(' / ') || '—'}</span></p>
        </div>
        <div className="ml-auto flex flex-wrap items-start justify-end gap-x-6 gap-y-2">
          <div data-entry-field="discount">
            <div className="flex items-center gap-2">
              <label className="text-muted-foreground" htmlFor={discountId}>折扣金额</label>
              {editableDiscount ? <Input data-entry-field="discount" id={discountId} aria-invalid={!!discountError} aria-describedby={discountError ? errorId : undefined} type="number" min={0} step={0.01} value={discountAmount}
                onChange={event => onDiscountChange?.(event.target.value)} placeholder="0.00" className="h-9 w-28 text-right text-sm tabular-nums" />
                : <span data-entry-field="discount" tabIndex={-1} className="py-2 tabular-nums text-foreground focus:outline-none focus:ring-2 focus:ring-ring" title="改单保留原折扣；明细金额不能低于该折扣">{discount > 0 ? money(-discount) : money(0)}</span>}
            </div>
            <OrderFieldError id={errorId} className="mt-1 leading-5">{discountError}</OrderFieldError>
          </div>
          <p className="flex items-baseline gap-3 pt-1.5"><span className="font-medium">订单金额</span><strong className="text-lg tabular-nums">{money(discountedTotal)}</strong></p>
        </div>
      </div>
      {belowCost && warningText && <div role="status" className="mt-3 flex gap-2 rounded-md border border-destructive/20 bg-destructive/[0.04] px-3 py-2 text-xs leading-5 text-destructive-ink">
        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" /><span>{warningText}</span>
      </div>}
    </SectionCard>
  )

  return (
    <SectionCard compact className="overflow-hidden" contentClassName="px-5 py-4">
      <div className="grid grid-cols-1 items-center gap-8 md:grid-cols-[1.2fr_1fr_.8fr]">
        <div className="flex items-center gap-3">
          <div className="grid flex-1 grid-cols-2 gap-3 text-sm">
            <div><p className="text-xs text-muted-foreground">商品明细</p><p className="mt-0.5 font-semibold tabular-nums">{filled.length} 行</p></div>
            <div><p className="text-xs text-muted-foreground">基本单位数量</p><p className="mt-0.5 font-semibold tabular-nums">{quantities.map(q => `${q.ordered} ${q.unit}`).join(' / ') || '—'}</p></div>
          </div>
        </div>

        <div className="space-y-2 border-border text-sm md:border-l md:pl-5">
          <div className="flex items-center justify-between gap-3 text-muted-foreground">
            <span>商品金额</span><span className="tabular-nums text-foreground">{money(total)}</span>
          </div>
          <div className="flex items-center justify-between gap-3">
            <label className="text-muted-foreground" htmlFor={discountId}>折扣金额</label>
            {editableDiscount ? (
              <Input data-entry-field="discount" id={discountId} aria-invalid={!!discountError} aria-describedby={discountError ? errorId : undefined} type="number" min={0} step={0.01} value={discountAmount}
                onChange={event => onDiscountChange?.(event.target.value)} placeholder="0.00" className="h-8 w-28 text-right text-sm tabular-nums" />
            ) : <span data-entry-field="discount" tabIndex={-1} className="tabular-nums text-foreground focus:outline-none focus:ring-2 focus:ring-ring" title="改单保留原折扣；明细金额不能低于该折扣">{discount > 0 ? money(-discount) : money(0)}</span>}
          </div>
          <OrderFieldError id={errorId} className="mt-1 leading-5">{discountError}</OrderFieldError>
        </div>

        <div className="border-t border-border pt-4 md:border-l md:border-t-0 md:pl-5 md:pt-0">
          <div className="text-xs font-medium text-muted-foreground">订单金额</div>
          <p className="mt-1 text-2xl font-semibold tracking-tight text-foreground tabular-nums">{money(discountedTotal)}</p>
        </div>

        {belowCost && warningText && (
          <div role="status" className={cn('flex gap-2 rounded-lg border border-destructive/20 bg-destructive/[0.04] px-3 py-2.5 text-xs leading-5 text-destructive-ink md:col-span-3')}>
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>{warningText}</span>
          </div>
        )}
      </div>
    </SectionCard>
  )
}
