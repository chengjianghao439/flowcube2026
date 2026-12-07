import { ReportTable } from '@/components/shared/ReportTable'
import OrdinarySaleRecoveryNotice from './OrdinarySaleRecoveryNotice'
import { ProductIdentitySummary } from '@/components/shared/ProductIdentitySummary'
import { useEffect, useMemo, useRef, useState } from 'react'
import { PackageOpen } from 'lucide-react'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'
import { money } from '@/lib/format'
import { summarizeSaleQuantities } from '@/lib/salePresentation'
import { useReleaseSale } from '@/hooks/useSale'
import type { SaleOrderItem, ReserveItemOverride } from '@/types/sale'
import { isAllocationQtyValid } from './saleAllocation'
import { qtyStep, roundQuantity } from '@/lib/qtyStep'

interface Props {
  open: boolean
  orderId: number | null
  orderNo?: string
  customerName?: string
  items: SaleOrderItem[]
  onClose: () => void
}

type RowState = { checked: boolean; qty: number }

/**
 * 按产品取消占库弹窗：宽敞清晰，直出已占/释后保留与释放货值，无冗余卡片堆砌。
 */
export default function ReleaseAllocationDialog({ open, orderId, orderNo, customerName, items, onClose }: Props) {
  const release = useReleaseSale(orderId)
  const frozen = release.isPending || !!release.recovery?.blocked
  const submitting = useRef(false)
  const [rows, setRows] = useState<Record<number, RowState>>({})

  const reservedItems = useMemo(() => items.filter(i => (i.reservedQty ?? 0) > 0), [items])

  // 依赖刻意只认 open：reservedItems 随父组件重渲染新建，入依赖会冲掉用户已勾选与已填数量。
  useEffect(() => {
    if (!open || submitting.current || release.recovery?.pending) return
    setRows(Object.fromEntries(
      reservedItems.map(i => [i.id, { checked: true, qty: i.reservedQty ?? 0 }]),
    ))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  if (!orderId) return null

  const selected = reservedItems.filter(i => rows[i.id]?.checked && (rows[i.id]?.qty ?? 0) > 0)
  const invalid = reservedItems.filter(i => rows[i.id]?.checked && !isAllocationQtyValid(rows[i.id]?.qty ?? 0, i.reservedQty ?? 0, i.allowDecimalQty !== false))
  const allChecked = reservedItems.length > 0 && reservedItems.every(i => rows[i.id]?.checked)

  const releaseQtyText = summarizeSaleQuantities(
    selected.map(i => ({ ...i, quantity: rows[i.id]?.qty ?? 0 })),
  ).map(q => `${q.ordered} ${q.unit}`).join(' / ')

  const releaseValue = selected.reduce((sum, i) => sum + Number(i.unitPrice || 0) * Number(rows[i.id]?.qty || 0), 0)

  function setRow(id: number, patch: Partial<RowState>) {
    if (submitting.current || frozen) return
    setRows(prev => ({ ...prev, [id]: { ...prev[id], ...patch } }))
  }

  function releaseAll() {
    if (submitting.current || frozen) return
    setRows(Object.fromEntries(
      reservedItems.map(i => [i.id, { checked: true, qty: i.reservedQty ?? 0 }]),
    ))
  }

  function handleConfirm(partial: boolean) {
    if (!orderId || submitting.current || frozen || (partial && (!selected.length || invalid.length > 0))) return
    submitting.current = true
    if (partial) {
      const payload: ReserveItemOverride[] = selected.map(i => ({
        id: i.id,
        warehouseId: i.warehouseId ?? 0,
        warehouseName: i.warehouseName ?? '',
        qty: rows[i.id].qty,
      }))
      release.mutate({ id: orderId, items: payload }, { onSuccess: onClose, onSettled: () => { submitting.current = false } })
    } else {
      release.mutate({ id: orderId }, { onSuccess: onClose, onSettled: () => { submitting.current = false } })
    }
  }

  function requestClose() {
    if (!submitting.current && !release.isPending) onClose()
  }

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) requestClose() }}>
      <DialogContent
        aria-busy={release.isPending}
        onEscapeKeyDown={e => { if (submitting.current || frozen) e.preventDefault() }}
        className="fc-form-dialog max-h-[90dvh] w-[min(95vw,1120px)] max-w-none"
      >
        <DialogHeader description="勾选需要释放的商品并填写数量，未勾选或未释完部分继续保留占库。">
          <div className="flex flex-wrap items-center gap-2.5 pr-8">
            <DialogTitle>取消占库</DialogTitle>
            {orderNo && (
              <span className="rounded bg-muted px-2 py-0.5 font-mono text-xs text-foreground">{orderNo}</span>
            )}
            {customerName && (
              <span className="text-xs text-muted-foreground">{customerName}</span>
            )}
          </div>
        </DialogHeader>

        <div className="fc-form-dialog-body space-y-3">
          <OrdinarySaleRecoveryNotice recovery={release.recovery} onConfirmed={onClose} />

          <div className="overflow-x-auto rounded-lg border border-border">
            <ReportTable className="w-full min-w-[860px] text-sm">
              <thead data-selection-column className="sticky top-0 data-table-header text-xs text-muted-foreground">
                <tr>
                  <th className="w-11 px-3.5 py-2.5 text-center">
                    <input
                      type="checkbox"
                      checked={allChecked}
                      disabled={frozen || !reservedItems.length}
                      onChange={e => {
                        if (!submitting.current && !frozen) {
                          setRows(Object.fromEntries(reservedItems.map(i => [i.id, { checked: e.target.checked, qty: rows[i.id]?.qty ?? (i.reservedQty ?? 0) }])))
                        }
                      }}
                      aria-label="全选"
                    />
                  </th>
                  <th className="min-w-60 px-3 py-2.5 text-left">商品</th>
                  <th className="w-40 px-3 py-2.5 text-left">仓库</th>
                  <th className="w-32 px-3 py-2.5 text-right">已占 / 订单</th>
                  <th className="w-40 px-3 py-2.5 text-right">释放数量</th>
                  <th className="w-28 px-3 py-2.5 text-right">释后保留</th>
                  <th className="w-28 px-3 py-2.5 text-right">释放货值</th>
                </tr>
              </thead>
              <tbody>
                {reservedItems.map(item => {
                  const reserved = item.reservedQty ?? 0
                  const ordered = item.quantity ?? reserved
                  const st = rows[item.id] ?? { checked: false, qty: reserved }
                  const validQty = isAllocationQtyValid(st.qty, reserved, item.allowDecimalQty !== false)
                  const isRowInvalid = st.checked && !validQty
                  const effectiveRelease = st.checked && validQty ? st.qty : 0
                  const remainAfter = Math.max(0, roundQuantity(reserved - effectiveRelease))
                  const rowReleaseValue = Number(item.unitPrice || 0) * effectiveRelease

                  return (
                    <tr
                      key={item.id}
                      className={cn(
                        'border-t align-middle transition-colors hover:bg-muted/20',
                        !st.checked && 'bg-muted/[0.08] opacity-65',
                      )}
                    >
                      <td className="px-3.5 py-3 text-center">
                        <input
                          type="checkbox"
                          checked={!!st.checked}
                          disabled={frozen}
                          onChange={e => setRow(item.id, { checked: e.target.checked })}
                          aria-label={`选择 ${item.productName}`}
                        />
                      </td>
                      <td className="px-3 py-3"><ProductIdentitySummary product={item} /></td>
                      <td className="px-3 py-3 whitespace-nowrap text-muted-foreground">{item.warehouseName || '—'}</td>
                      <td className="px-3 py-3 text-right tabular-nums">
                        <span className="font-medium text-foreground">{reserved}</span>
                        <span className="text-muted-foreground"> / {ordered} {item.unit}</span>
                      </td>
                      <td className="px-3 py-3">
                        <div className="flex items-center justify-end gap-1.5">
                          <Input
                            quantity
                            type="number"
                            step={qtyStep(item.allowDecimalQty !== false)}
                            aria-label={`${item.productName}释放数量`}
                            aria-invalid={isRowInvalid}
                            min={0}
                            max={reserved}
                            value={st.qty ?? 0}
                            disabled={frozen || !st.checked}
                            onChange={e => setRow(item.id, { qty: Number(e.target.value) })}
                            className={cn(
                              'h-9 w-28 text-right text-sm font-semibold tabular-nums',
                              isRowInvalid && 'border-destructive focus-visible:ring-destructive',
                            )}
                          />
                          {st.checked && st.qty !== reserved && (
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              disabled={frozen}
                              className="h-8 px-2 text-xs text-primary"
                              onClick={() => setRow(item.id, { qty: reserved })}
                            >
                              全释
                            </Button>
                          )}
                        </div>
                      </td>
                      <td className={cn('px-3 py-3 text-right tabular-nums', remainAfter === 0 && st.checked ? 'text-warning-ink font-medium' : 'text-foreground')}>
                        {remainAfter} {item.unit}
                      </td>
                      <td className="px-3 py-3 text-right tabular-nums text-muted-foreground">
                        {money(rowReleaseValue)}
                      </td>
                    </tr>
                  )
                })}
                {!reservedItems.length && (
                  <tr>
                    <td colSpan={7} className="px-4 py-10 text-center text-muted-foreground">
                      <PackageOpen className="mx-auto mb-2 h-7 w-7 opacity-35" />
                      没有已占库存的明细
                    </td>
                  </tr>
                )}
              </tbody>
            </ReportTable>
          </div>

          {invalid.length > 0 && (
            <p role="alert" className="text-sm text-destructive-ink">
              释放数量须大于 0、不超过已占数量，最多保留 2 位小数。
            </p>
          )}
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" className="mr-auto" onClick={releaseAll} disabled={frozen || !reservedItems.length}>
            选中全部已占数量
          </Button>
          {selected.length > 0 && invalid.length === 0 && (
            <div className="mr-3 text-sm tabular-nums text-muted-foreground">
              将释放 <strong className="text-foreground">{releaseQtyText}</strong> · {money(releaseValue)}
            </div>
          )}
          <Button type="button" variant="outline" disabled={release.isPending} onClick={requestClose}>取消</Button>
          <Button type="button" disabled={frozen || !selected.length || invalid.length > 0} onClick={() => handleConfirm(true)}>
            {release.isPending ? '释放中…' : `释放选中 ${selected.length} 项`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
