import { ReportTable } from '@/components/shared/ReportTable'
import OrdinarySaleRecoveryNotice from './OrdinarySaleRecoveryNotice'
import { ProductIdentitySummary } from '@/components/shared/ProductIdentitySummary'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Warehouse, PackageOpen } from 'lucide-react'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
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
 * 按产品取消占库弹窗：展示订单/已占进度、单价货值、释后保留与实时汇总。
 * 提交只把「勾选且 qty>0」的行传给后端 release。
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
  const someChecked = reservedItems.some(i => rows[i.id]?.checked)

  const releaseQtyText = summarizeSaleQuantities(
    selected.map(i => ({ ...i, quantity: rows[i.id]?.qty ?? 0 })),
  ).map(q => `${q.ordered} ${q.unit}`).join(' / ')

  const remainAfterList = reservedItems
    .map(i => {
      const st = rows[i.id]
      const releaseQty = st?.checked && isAllocationQtyValid(st.qty, i.reservedQty ?? 0, i.allowDecimalQty !== false) ? st.qty : 0
      return { ...i, quantity: Math.max(0, roundQuantity((i.reservedQty ?? 0) - releaseQty)) }
    })
    .filter(i => i.quantity > 0)

  const remainAfterText = remainAfterList.length > 0
    ? summarizeSaleQuantities(remainAfterList).map(q => `${q.ordered} ${q.unit}`).join(' / ')
    : '0（全部释放）'

  const totalReservedValue = reservedItems.reduce((sum, i) => sum + Number(i.unitPrice || 0) * Number(i.reservedQty || 0), 0)
  const releaseValue = selected.reduce((sum, i) => sum + Number(i.unitPrice || 0) * Number(rows[i.id]?.qty || 0), 0)
  const willReleaseAll = reservedItems.length > 0 && remainAfterList.length === 0 && invalid.length === 0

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

  function clearSelection() {
    if (submitting.current || frozen) return
    setRows(Object.fromEntries(
      reservedItems.map(i => [i.id, { checked: false, qty: rows[i.id]?.qty ?? (i.reservedQty ?? 0) }]),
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
        className="fc-form-dialog max-h-[90dvh] w-[min(96vw,1200px)] max-w-none"
      >
        <DialogHeader description="勾选需要释放的商品并填写释放数量；未勾选或仅部分释放的明细将继续保留预占库存。">
          <div className="flex flex-wrap items-center gap-2.5 pr-8">
            <DialogTitle>取消占库</DialogTitle>
            {orderNo && (
              <span className="rounded-md border border-border bg-muted/50 px-2 py-0.5 font-mono text-xs font-medium text-foreground">
                {orderNo}
              </span>
            )}
            {customerName && (
              <span className="text-xs text-muted-foreground">
                客户：{customerName}
              </span>
            )}
          </div>
        </DialogHeader>

        <div className="fc-form-dialog-body space-y-4">
          <OrdinarySaleRecoveryNotice recovery={release.recovery} onConfirmed={onClose} />

          {/* 顶部紧凑概览带：单层中性底 + 清晰分割线 */}
          {reservedItems.length > 0 && (
            <div className="grid grid-cols-2 gap-3 rounded-xl border border-border bg-muted/30 px-4 py-3 sm:grid-cols-4">
              <div className="space-y-0.5">
                <div className="text-xs text-muted-foreground">本次释放</div>
                <div className="text-base font-semibold tabular-nums text-foreground">
                  {releaseQtyText || '0'}
                </div>
                <div className="text-xs tabular-nums text-muted-foreground">
                  已选 {selected.length} / {reservedItems.length} 项
                </div>
              </div>
              <div className="space-y-0.5 sm:border-l sm:border-border sm:pl-4">
                <div className="text-xs text-muted-foreground">释放后保留占库</div>
                <div className={cn('text-base font-semibold tabular-nums', willReleaseAll ? 'text-warning-ink' : 'text-foreground')}>
                  {remainAfterText}
                </div>
                <div className="text-xs text-muted-foreground">
                  {willReleaseAll ? '整单释放后回到草稿态' : '未释放部分继续占用库存'}
                </div>
              </div>
              <div className="space-y-0.5 sm:border-l sm:border-border sm:pl-4">
                <div className="text-xs text-muted-foreground">释放涉及货值</div>
                <div className="text-base font-semibold tabular-nums text-foreground">
                  {money(releaseValue)}
                </div>
                <div className="text-xs tabular-nums text-muted-foreground">
                  已占总货值 {money(totalReservedValue)}
                </div>
              </div>
              <div className="flex flex-wrap items-center justify-start gap-2 sm:justify-end sm:border-l sm:border-border sm:pl-4">
                <Button type="button" size="sm" variant="outline" onClick={releaseAll} disabled={frozen}>
                  选中全部已占数量
                </Button>
                <Button type="button" size="sm" variant="ghost" onClick={clearSelection} disabled={frozen || !someChecked}>
                  清空选择
                </Button>
              </div>
            </div>
          )}

          <div className="overflow-x-auto rounded-xl border border-border">
            <ReportTable className="w-full min-w-[960px] text-sm">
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
                  <th className="min-w-60 px-3 py-2.5 text-left">商品信息</th>
                  <th className="w-40 px-3 py-2.5 text-left">占库仓库</th>
                  <th className="w-40 px-3 py-2.5 text-right">订单 / 已占进度</th>
                  <th className="w-32 px-3 py-2.5 text-right">单价 / 释值</th>
                  <th className="w-44 px-3 py-2.5 text-right">本次释放数量</th>
                  <th className="w-32 px-3 py-2.5 text-right">释后保留</th>
                </tr>
              </thead>
              <tbody>
                {reservedItems.map(item => {
                  const reserved = item.reservedQty ?? 0
                  const ordered = item.quantity ?? reserved
                  const shipped = item.shippedQty ?? 0
                  const st = rows[item.id] ?? { checked: false, qty: reserved }
                  const validQty = isAllocationQtyValid(st.qty, reserved, item.allowDecimalQty !== false)
                  const isRowInvalid = st.checked && !validQty
                  const effectiveRelease = st.checked && validQty ? st.qty : 0
                  const remainAfter = Math.max(0, roundQuantity(reserved - effectiveRelease))
                  const reserveRatio = ordered > 0 ? Math.min(100, Math.round((reserved / ordered) * 100)) : 100
                  const rowReleaseValue = Number(item.unitPrice || 0) * effectiveRelease

                  return (
                    <tr
                      key={item.id}
                      className={cn(
                        'border-t align-top transition-colors hover:bg-muted/20',
                        st.checked ? 'bg-primary/[0.02]' : 'bg-muted/[0.08] opacity-70',
                      )}
                    >
                      <td className="px-3.5 py-3.5 text-center">
                        <input
                          type="checkbox"
                          checked={!!st.checked}
                          disabled={frozen}
                          onChange={e => setRow(item.id, { checked: e.target.checked })}
                          aria-label={`选择 ${item.productName}`}
                        />
                      </td>
                      <td className="px-3 py-3">
                        <ProductIdentitySummary product={item} />
                        <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                          <span>单位：{item.unit || '—'}</span>
                          {item.entryUnit && item.entryUnit !== item.unit && item.conversionRate && (
                            <span>· 换算 1 {item.entryUnit} = {item.conversionRate} {item.unit}</span>
                          )}
                          {item.allowDecimalQty === false && (
                            <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">仅整数</span>
                          )}
                        </div>
                      </td>
                      <td className="px-3 py-3">
                        <div className="inline-flex items-center gap-1.5 text-sm text-foreground">
                          <Warehouse className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                          <span className="whitespace-nowrap">{item.warehouseName || '—'}</span>
                        </div>
                      </td>
                      <td className="px-3 py-3 text-right tabular-nums">
                        <div className="font-medium text-foreground">
                          已占 {reserved} <span className="text-muted-foreground font-normal">/ {ordered} {item.unit}</span>
                        </div>
                        <div className="mt-1.5 ml-auto h-1.5 w-24 overflow-hidden rounded-full bg-muted">
                          <div className="h-full rounded-full bg-primary/75" style={{ width: `${reserveRatio}%` }} />
                        </div>
                        {shipped > 0 && (
                          <div className="mt-1 text-xs text-muted-foreground">已发 {shipped} {item.unit}</div>
                        )}
                      </td>
                      <td className="px-3 py-3 text-right tabular-nums">
                        <div className="font-medium text-foreground">{money(rowReleaseValue)}</div>
                        <div className="mt-0.5 text-xs text-muted-foreground">
                          {money(Number(item.unitPrice || 0))} / {item.unit}
                        </div>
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
                        {isRowInvalid && (
                          <p className="mt-1 text-right text-xs text-destructive-ink">
                            须在 0 ~ {reserved} 之间{item.allowDecimalQty === false ? '且为整数' : ''}
                          </p>
                        )}
                      </td>
                      <td className="px-3 py-3 text-right tabular-nums">
                        <div className="font-medium text-foreground">{remainAfter} {item.unit}</div>
                        <div className="mt-1 flex justify-end">
                          {!st.checked ? (
                            <SoftStatusLabel tone="draft" label="保持原占" />
                          ) : remainAfter === 0 ? (
                            <SoftStatusLabel tone="warning" label="全部释放" />
                          ) : (
                            <SoftStatusLabel tone="info" label="部分保留" />
                          )}
                        </div>
                      </td>
                    </tr>
                  )
                })}
                {!reservedItems.length && (
                  <tr>
                    <td colSpan={7} className="px-4 py-12 text-center text-muted-foreground">
                      <PackageOpen className="mx-auto mb-2 h-8 w-8 opacity-35" />
                      当前订单没有可释放的已占库存明细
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
          <div className="mr-auto text-sm tabular-nums text-muted-foreground">
            {invalid.length > 0 ? (
              <span className="text-destructive-ink">请修正高亮行的释放数量</span>
            ) : selected.length > 0 ? (
              <>
                将释放 <strong className="text-foreground">{releaseQtyText}</strong>
                <span> · 货值 </span>
                <strong className="text-foreground">{money(releaseValue)}</strong>
              </>
            ) : (
              '请勾选至少一项已占明细'
            )}
          </div>
          <div className="flex gap-2">
            <Button type="button" variant="outline" disabled={release.isPending} onClick={requestClose}>取消</Button>
            <Button type="button" disabled={frozen || !selected.length || invalid.length > 0} onClick={() => handleConfirm(true)}>
              {release.isPending ? '释放中…' : `释放选中 ${selected.length} 项`}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
