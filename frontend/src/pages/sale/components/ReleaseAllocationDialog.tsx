import { ReportTable } from '@/components/shared/ReportTable'
import OrdinarySaleRecoveryNotice from './OrdinarySaleRecoveryNotice'
import { ProductIdentitySummary } from '@/components/shared/ProductIdentitySummary'
import { useEffect, useRef, useState } from 'react'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'
import { useReleaseSale } from '@/hooks/useSale'
import type { SaleOrderItem, ReserveItemOverride } from '@/types/sale'
import { isAllocationQtyValid } from './saleAllocation'
import { qtyStep } from '@/lib/qtyStep'

interface Props {
  open: boolean
  orderId: number | null
  items: SaleOrderItem[]
  onClose: () => void
}

type RowState = { checked: boolean; qty: number }

/**
 * 按产品取消占库弹窗：列出已占库存的行，每行可填释放数量（默认全释放）。
 * 提供「整单释放」快捷按钮（一次性释放全部已占）。提交只把「勾选且 qty>0」的行传给后端 release。
 */
export default function ReleaseAllocationDialog({ open, orderId, items, onClose }: Props) {
  const release = useReleaseSale(orderId)
  const frozen = release.isPending || !!release.recovery?.blocked
  const submitting = useRef(false)
  const [rows, setRows] = useState<Record<number, RowState>>({})

  const reservedItems = items.filter(i => (i.reservedQty ?? 0) > 0)
  // 使用当前商品数量规则，开关关闭前会检查未释放的小数预占。

  // 依赖刻意只认 open：reservedItems 是 items.filter(...) 每次渲染新建的数组，
  // 入依赖会在用户每改一次数量（父组件重渲染）时重建 rows，冲掉已勾选与已填数量。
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
      <DialogContent aria-busy={release.isPending} onEscapeKeyDown={e => { if (submitting.current || frozen) e.preventDefault() }} className="fc-form-dialog max-h-[90dvh] w-[calc(100%-2rem)] max-w-4xl">
        <DialogHeader description="选择需要释放的商品并填写数量。未勾选的明细继续保留占库。"><DialogTitle>取消占库</DialogTitle></DialogHeader>

        <div className="fc-form-dialog-body space-y-4">
          <OrdinarySaleRecoveryNotice recovery={release.recovery} onConfirmed={onClose} />
          <div className="overflow-x-auto rounded-lg border border-border">
            <ReportTable className="w-full min-w-[740px] text-sm">
              <thead data-selection-column className="sticky top-0 data-table-header text-xs text-muted-foreground">
                <tr>
                  <th className="w-10 px-3 py-2">
                    <input
                      type="checkbox"
                      checked={reservedItems.length > 0 && reservedItems.every(i => rows[i.id]?.checked)}
                      disabled={frozen}
                      onChange={e => { if (!submitting.current && !frozen) setRows(Object.fromEntries(reservedItems.map(i => [i.id, { checked: e.target.checked, qty: i.reservedQty ?? 0 }]))) }}
                      aria-label="全选"
                    />
                  </th>
                  <th className="min-w-48 px-3 py-2 text-left">商品</th><th className="min-w-20 px-3 py-2 text-left">单位</th>
                  <th className="w-28 px-2 py-2 text-left">仓库</th>
                  <th className="w-24 px-2 py-2 text-right">已占数量</th>
                  <th className="w-28 px-2 py-2 text-right">释放数量</th>
                </tr>
              </thead>
              <tbody>
                {reservedItems.map(item => {
                  const st = rows[item.id] ?? { checked: false, qty: item.reservedQty ?? 0 }
                  return (
                    <tr key={item.id} className="border-t transition-colors hover:bg-muted/20">
                      <td className="px-3 py-2">
                        <input
                          type="checkbox"
                          checked={!!st.checked}
                          disabled={frozen}
                          onChange={e => setRow(item.id, { checked: e.target.checked })}
                          aria-label={`选择 ${item.productName}`}
                        />
                      </td>
                      <td className="px-3 py-3 align-top"><ProductIdentitySummary product={item} /></td><td className="px-3 py-3">{item.unit || '—'}</td>
                      <td className="px-2 py-2 text-muted-foreground">{item.warehouseName || '—'}</td>
                      <td className="px-2 py-2 text-right tabular-nums">{item.reservedQty} {item.unit}</td>
                      <td className="px-2 py-2">
                        <Input quantity
                          type="number"
                          step={qtyStep(item.allowDecimalQty !== false)}
                          aria-label={`${item.productName}释放数量`}
                          aria-invalid={st.checked && !isAllocationQtyValid(st.qty, item.reservedQty ?? 0, item.allowDecimalQty !== false)}
                          min={0}
                          max={item.reservedQty ?? 0}
                          value={st.qty ?? 0}
                          disabled={frozen || !st.checked}
                          onChange={e => setRow(item.id, { qty: Number(e.target.value) })}
                          className={cn('h-9 text-right text-sm tabular-nums', !isAllocationQtyValid(st.qty, item.reservedQty ?? 0, item.allowDecimalQty !== false) && st.checked && 'border-destructive')}
                        />
                      </td>
                    </tr>
                  )
                })}
                {!reservedItems.length && (
                  <tr><td colSpan={6} className="px-2 py-6 text-center text-muted-foreground">没有已占库存的明细</td></tr>
                )}
              </tbody>
            </ReportTable>
          </div>

          {invalid.length > 0 && <p role="alert" className="text-sm text-destructive-ink">释放数量须大于 0、不超过已占数量，最多保留 2 位小数。</p>}
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" className="mr-auto" onClick={releaseAll} disabled={frozen}>选中全部已占数量</Button>
          <Button type="button" variant="outline" disabled={release.isPending} onClick={requestClose}>取消</Button>
          <Button type="button" disabled={frozen || !selected.length || invalid.length > 0} onClick={() => handleConfirm(true)}>
            {release.isPending ? '释放中…' : `释放选中 ${selected.length} 项`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
