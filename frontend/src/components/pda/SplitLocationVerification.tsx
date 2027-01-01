import { MapPin, ScanBarcode } from 'lucide-react'
import { Button } from '@/components/ui/button'
import type { NewBarcodeConfirmState } from '@/hooks/useNewBarcodeConfirm'
import { qty } from '@/lib/format'
import PdaCard from './PdaCard'

export default function SplitLocationVerification({ confirm }: { confirm: NewBarcodeConfirmState }) {
  const { replacement, notice, busy, readingLocation, cancelReplacement } = confirm
  if (!replacement) return null
  const { barcode, item, location } = replacement
  const Icon = location ? ScanBarcode : MapPin
  return (
    <PdaCard className="space-y-3">
      <div role="status" className="space-y-1">
        <h2 className="flex items-center gap-2 text-sm font-semibold">
          <Icon className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
          {location ? '复扫新码确认入库' : '原库位已失效'}
        </h2>
        <p className="text-xs leading-5 text-muted-foreground">
          {location ? '核对下方库位，复扫同一新码后生效。' : '请扫描实物当前所在的库位，核对前不会入库。'}
        </p>
      </div>
      <dl className="divide-y divide-border/60 rounded-xl border border-border bg-background/60 px-3 text-sm [overflow-wrap:anywhere]">
        <div className="flex items-start justify-between gap-3 py-2.5">
          <dt className="shrink-0 text-muted-foreground">新条码</dt>
          <dd className="min-w-0 text-right font-mono font-semibold">{barcode}</dd>
        </div>
        {item && item.qty > 0 && (
          <div className="flex items-start justify-between gap-3 py-2.5">
            <dt className="shrink-0 text-muted-foreground">{item.productName ? '商品' : '数量'}</dt>
            <dd className="min-w-0 text-right tabular-nums">{item.productName} {qty(item.qty)} {item.unit}</dd>
          </div>
        )}
        <div className="flex items-start justify-between gap-3 py-2.5">
          <dt className="shrink-0 text-muted-foreground">目标库位</dt>
          <dd className="min-w-0 text-right font-semibold">{location?.code ?? (readingLocation ? '核对中…' : '待扫描')}</dd>
        </div>
      </dl>
      {notice && <p role="alert" className="text-xs leading-5 text-destructive-ink [overflow-wrap:anywhere]">{notice.text}</p>}
      <Button type="button" variant="outline" size="pda" className="w-full" disabled={busy && !readingLocation} onClick={cancelReplacement}>
        取消核对
      </Button>
    </PdaCard>
  )
}
