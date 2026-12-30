import SplitLocationVerification from './SplitLocationVerification'
import { PdaQuantityBadge } from '@/components/pda/PdaQuantityBadge'
import { AlertTriangle, CircleCheck, MapPin, ScanBarcode } from 'lucide-react'
import PdaBottomBar from '@/components/pda/PdaBottomBar'
import PdaManualPrintButton from '@/components/pda/PdaManualPrintButton'
import PdaScanner from '@/components/pda/PdaScanner'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { Button } from '@/components/ui/button'
import type { NewBarcodeConfirmState } from '@/hooks/useNewBarcodeConfirm'
import { labelCode } from '@/lib/labelCode'
import { qty as formatQty } from '@/lib/format'

export interface PdaNewBarcodeConfirmCardProps {
  title: string
  subtitle?: string
  oldBarcodes?: string[]
  printJobIds: number[]
  printLabel?: string
  printScopeNote?: string
  confirm: NewBarcodeConfirmState
  readOnly?: boolean
}

/**
 * 拆箱/合箱/还原新条码的「手动打印 + 逐码扫码确认生效」内容卡片：
 * 扫码槽统一由配套的 PdaNewBarcodeConfirmBottomBar 固定在屏幕最底部。
 */
export default function PdaNewBarcodeConfirmCard({
  title,
  subtitle,
  oldBarcodes = [],
  printJobIds,
  printLabel = '打印新条码标签',
  printScopeNote,
  confirm,
  readOnly = false,
}: PdaNewBarcodeConfirmCardProps) {
  const { items, totalCount, restrictToLoadedItems, confirmedSet, confirmedCount, allConfirmed, pct, notice } = confirm
  if (!readOnly && confirm.replacement) return <SplitLocationVerification confirm={confirm} />
  if (!items.length && totalCount <= 0) return null
  const displayTotal = totalCount > 0 ? totalCount : items.length
  const progressBadge = restrictToLoadedItems ? `${confirmedCount} / ${displayTotal}` : null

  return (
    <section
      aria-label="新条码打印与扫码确认"
      className={`rounded-2xl border p-3.5 space-y-3 ${
        allConfirmed ? 'border-success/40 bg-success/10' : 'border-primary/35 bg-card'
      }`}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 space-y-0.5">
          <p className={`text-sm font-semibold ${allConfirmed ? 'text-success-ink' : 'text-foreground'}`}>
            {allConfirmed ? '全部新条码已扫码确认生效' : title}
          </p>
          {subtitle && <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{subtitle}</p>}
        </div>
        {progressBadge && <PdaQuantityBadge tone={allConfirmed ? 'success' : 'info'}>{progressBadge}</PdaQuantityBadge>}
      </div>

      {restrictToLoadedItems && (
        <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
          <div className={`h-full transition-all duration-200 ${allConfirmed ? 'bg-success' : 'bg-primary'}`}
            style={{ width: `${pct}%` }} />
        </div>
      )}

      {/* 旧条码失效提示 */}
      {oldBarcodes.length > 0 && (
        <div className="flex items-start gap-1.5 rounded-xl bg-warning/10 px-3 py-2 text-xs text-warning-ink">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>
            旧条码 <span className="font-mono font-semibold">{oldBarcodes.join('、')}</span> 已失效（扫码无识别），请撕掉旧标并贴上新条码。
          </span>
        </div>
      )}

      {/* 第一步：手动打印新条码 */}
      {!readOnly && printJobIds.length > 0 && (
        <div className="space-y-1.5">
          <PdaManualPrintButton jobIds={printJobIds} label={printLabel} />
          {printScopeNote && (
            <p className="text-xs text-muted-foreground tabular-nums">{printScopeNote}</p>
          )}
        </div>
      )}

      {/* 第二步引导（扫码槽固定在页面最底部的 PdaBottomBar） */}
      {!readOnly && restrictToLoadedItems && !allConfirmed && (
        <div className="space-y-1 border-t border-border/60 pt-2.5">
          <p className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
            <ScanBarcode className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
            <span>贴好标签后在下方逐一扫描新条码确认生效</span>
          </p>
          {displayTotal > items.length && (
            <p className="text-xs text-muted-foreground tabular-nums">
              已加载 {items.length} / 共 {displayTotal} 个，也可直接扫描本仓其他待确认新条码
            </p>
          )}
        </div>
      )}

      {/* 扫码即时反馈 */}
      {notice && (
        <p
          role={notice.tone === 'err' ? 'alert' : 'status'}
          className={`rounded-xl px-3 py-2 text-xs leading-5 ${
            notice.tone === 'ok'
              ? 'bg-success/15 text-success-ink'
              : notice.tone === 'warn'
                ? 'bg-warning/15 text-warning-ink'
                : 'bg-destructive/10 text-destructive-ink'
          }`}
        >
          {notice.text}
        </p>
      )}

      {/* 新条码逐箱核对清单 */}
      <ul className="divide-y divide-border/60 rounded-xl border border-border/70 bg-background/60">
        {items.map((item) => {
          const confirmed = confirmedSet.has(labelCode(item.barcode))
          return (
            <li key={`${item.containerId}-${item.barcode}`} className="flex items-center justify-between gap-2 px-3 py-2">
              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-mono text-sm font-bold text-foreground [overflow-wrap:anywhere]">
                    {item.barcode}
                  </span>
                  {item.isRemainder && (
                    <span className="rounded-label bg-warning/15 px-1.5 py-0.5 text-xs font-medium text-warning-ink">
                      原箱余量新码
                    </span>
                  )}
                  {!item.isRemainder && item.label && (
                    <span className="rounded-label bg-muted px-1.5 py-0.5 text-xs font-medium text-muted-foreground">
                      {item.label}
                    </span>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground tabular-nums">
                  {item.productName && <span className="break-words max-w-[160px]">{item.productName}</span>}
                  <span>数量 {formatQty(item.qty)}{item.unit ? ` ${item.unit}` : ''}</span>
                  {item.locationCode && (
                    <span className="inline-flex min-w-0 max-w-full items-center gap-0.5 font-mono [overflow-wrap:anywhere]">
                      <MapPin className="h-3 w-3 shrink-0" aria-hidden="true" />
                      {item.locationCode}
                    </span>
                  )}
                </div>
              </div>
              {confirmed ? (
                <span className="inline-flex shrink-0 items-center gap-1 text-xs font-semibold text-success-ink">
                  <CircleCheck className="h-4 w-4" aria-hidden="true" />
                  <span>已确认</span>
                </span>
              ) : (
                <SoftStatusLabel label="待扫码" tone="warning" />
              )}
            </li>
          )
        })}
      </ul>
    </section>
  )
}

export function PdaNewBarcodeConfirmBottomBar({
  confirm,
  onDismiss,
  dismissLabel = '完成并继续下一笔',
}: {
  confirm: NewBarcodeConfirmState
  onDismiss?: () => void
  dismissLabel?: string
}) {
  if (!confirm.items.length && confirm.totalCount <= 0) return null
  if (confirm.allConfirmed) {
    if (!onDismiss) return null
    return (
      <PdaBottomBar>
        <Button type="button" variant="outline" size="pda" className="w-full" onClick={onDismiss}>
          {dismissLabel}
        </Button>
      </PdaBottomBar>
    )
  }
  const target = confirm.replacement
  const scanTarget = target ? JSON.stringify([target.barcode, target.location?.id]) : 'new-label'
  return (
    <PdaBottomBar>
      <PdaScanner
        key={scanTarget}
        scanTarget={scanTarget}
        onScan={confirm.handleScan}
        placeholder={!target ? '扫描刚贴好的新条码确认' : target.location ? '复扫同一新条码' : '扫描实物所在库位'}
        busy={confirm.busy}
        disabled={confirm.busy || !confirm.active}
      />
    </PdaBottomBar>
  )
}
