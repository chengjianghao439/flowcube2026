import { useEffect, useMemo, useRef, useState } from 'react'
import { Inbox, PackageMinus, Search, X } from 'lucide-react'
import { AppDialog } from '@/components/shared/AppDialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { ResizableTable } from '@/components/shared/ResizableTable'
import { ProductIdentityCells } from '@/components/shared/ProductIdentityCells'
import { productIdentityColumns } from '@/components/shared/productIdentityColumns'
import { OrderFieldError } from '@/components/shared/OrderFieldError'
import { useProductQtyPolicies } from '@/hooks/useProductQtyPolicies'
import { qty as formatQty, money } from '@/lib/format'
import { qtyStep } from '@/lib/qtyStep'
import { summarizeSaleQuantities } from '@/lib/salePresentation'
import { cn } from '@/lib/utils'
import type { ReturnSourceOrderItem, SaleReturnSourceOrder } from '@/api/returns'

export interface SaleReturnSourceItemSelection {
  item: ReturnSourceOrderItem
  quantity: number
}

export interface SaleReturnSourceItemDialogProps {
  open: boolean
  source: SaleReturnSourceOrder | null
  warehouseId?: number | null
  warehouseName?: string
  initialQuantities: Record<number, number>
  onConfirm: (rows: SaleReturnSourceItemSelection[]) => void
  onClose: () => void
}

function validateQty(raw: string, remainingQty: number, allowDecimal: boolean): { qty: number; error: string | null } {
  const text = raw.trim()
  if (!text) return { qty: 0, error: null }
  const qty = Number(text)
  if (!Number.isFinite(qty) || qty < 0) return { qty: 0, error: '请输入有效数量' }
  if (qty === 0) return { qty: 0, error: null }
  if (!allowDecimal && !Number.isInteger(qty)) return { qty, error: '该商品数量只能是整数' }
  if (!/^\d+(?:\.\d{1,2})?$/.test(text)) return { qty, error: '最多两位小数' }
  if (qty > remainingQty) return { qty, error: `不能超过剩余可退 ${formatQty(remainingQty)}` }
  return { qty, error: null }
}

export function SaleReturnSourceItemDialog({
  open,
  source,
  warehouseId = null,
  warehouseName,
  initialQuantities,
  onConfirm,
  onClose,
}: SaleReturnSourceItemDialogProps) {
  const [keyword, setKeyword] = useState('')
  const [inputs, setInputs] = useState<Record<number, string>>({})
  const [inlineErrors, setInlineErrors] = useState<Record<number, string>>({})
  const [validationAttempted, setValidationAttempted] = useState(false)

  const multiWarehouse = (source?.candidateWarehouses?.length ?? 0) > 1
  const scopedItems = useMemo(() => {
    const items = source?.items ?? []
    if (!multiWarehouse || !warehouseId) return items
    return items.filter(item => (item.warehouseId ?? source?.warehouseId) === warehouseId)
  }, [source, multiWarehouse, warehouseId])

  const productIds = useMemo(
    () => (open && scopedItems.length ? scopedItems.map(i => i.productId) : []),
    [open, scopedItems],
  )
  const allowDecimalOf = useProductQtyPolicies(productIds)

  const initialQuantitiesRef = useRef(initialQuantities)
  initialQuantitiesRef.current = initialQuantities

  useEffect(() => {
    if (!open || !source) return
    setKeyword('')
    setInlineErrors({})
    setValidationAttempted(false)
    const next: Record<number, string> = {}
    for (const item of scopedItems) {
      const q = initialQuantitiesRef.current[item.sourceItemId]
      if (q != null && q > 0) next[item.sourceItemId] = String(q)
    }
    setInputs(next)
  }, [open, source, scopedItems])

  const filteredItems = useMemo(() => {
    const q = keyword.trim().toLowerCase()
    if (!q) return scopedItems
    return scopedItems.filter(item =>
      item.productCode.toLowerCase().includes(q)
      || item.productName.toLowerCase().includes(q)
      || (item.articleNumber ?? '').toLowerCase().includes(q)
      || (item.spec ?? '').toLowerCase().includes(q)
      || (item.color ?? '').toLowerCase().includes(q),
    )
  }, [scopedItems, keyword])

  const checked = useMemo(() => {
    return scopedItems.map(item => {
      const raw = inputs[item.sourceItemId] ?? ''
      const allowDecimal = item.allowDecimalQty != null ? item.allowDecimalQty : allowDecimalOf(item.productId)
      const check = validateQty(raw, item.remainingQty, allowDecimal)
      return { item, raw, allowDecimal, ...check }
    })
  }, [scopedItems, inputs, allowDecimalOf])

  const errorById = useMemo(() => {
    const map = new Map<number, string>()
    for (const entry of checked) {
      if (entry.error) map.set(entry.item.sourceItemId, entry.error)
      else if (inlineErrors[entry.item.sourceItemId]) map.set(entry.item.sourceItemId, inlineErrors[entry.item.sourceItemId])
    }
    return map
  }, [checked, inlineErrors])

  const selectedEntries = checked.filter(entry => !entry.error && entry.qty > 0)
  const hasVisibleReturnable = filteredItems.some(item => item.remainingQty > 0)
  const isOrdinaryNet = source?.moneyModel === 'ordinary-net-v1'
  const selectedQtyText = selectedEntries.length > 0
    ? summarizeSaleQuantities(selectedEntries.map(entry => ({ unit: entry.item.unit || '未标注单位', quantity: entry.qty })))
      .map(q => `${formatQty(q.ordered)} ${q.unit}`)
      .join(' / ')
    : ''

  function setRowInput(sourceItemId: number, value: string) {
    setInlineErrors(prev => {
      if (!prev[sourceItemId]) return prev
      const next = { ...prev }
      delete next[sourceItemId]
      return next
    })
    setInputs(prev => ({ ...prev, [sourceItemId]: value }))
  }

  function fillSingle(item: ReturnSourceOrderItem) {
    if (!(item.remainingQty > 0)) return
    setRowInput(item.sourceItemId, String(item.remainingQty))
  }

  function fillAllVisible() {
    setInlineErrors({})
    setInputs(prev => {
      const next = { ...prev }
      for (const item of filteredItems) {
        if (!(item.remainingQty > 0)) continue
        next[item.sourceItemId] = String(item.remainingQty)
      }
      return next
    })
  }

  function clearAll() {
    setInputs({})
    setInlineErrors({})
    setValidationAttempted(false)
  }

  function handleConfirm() {
    setValidationAttempted(true)
    if (checked.some(entry => entry.error)) return
    onConfirm(selectedEntries.map(({ item, qty }) => ({ item, quantity: qty })))
    onClose()
  }

  const columns = [
    ...productIdentityColumns({ compact: true }).map(col => ({ ...col, width: 380 })),
    { key: 'returnQty', title: '本次退货', width: 152, align: 'right' as const },
    { key: 'remainingQty', title: '剩余可退', width: 164, align: 'right' as const },
    { key: 'unitPrice', title: isOrdinaryNet ? '原单价参考' : '原成交价', width: 112, align: 'right' as const },
  ]

  return (
    <AppDialog
      open={open && !!source}
      onOpenChange={v => { if (!v) onClose() }}
      captureFocusOnOpen
      dialogId="sale-return-source-item-picker"
      title={<span className="flex items-center gap-2"><PackageMinus aria-hidden="true" className="h-4 w-4 text-primary" />选择退货商品</span>}
      descriptionInHeader
      description={source ? `原销售单 ${source.orderNo} · ${source.customerName} · ${warehouseName || source.warehouseName}；填写本次退货数量，点击「剩余可退」可快速填满单行。` : undefined}
      defaultWidth={960}
      defaultHeight={560}
      minWidth={680}
      minHeight={420}
      footer={
        <div className="flex w-full items-center justify-between gap-4">
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-sm tabular-nums text-muted-foreground">
            <span>
              已选 <strong className="font-semibold text-foreground">{selectedEntries.length}</strong> 项
              {selectedQtyText ? <span className="ml-2 text-xs text-muted-foreground">· 合计 {selectedQtyText}</span> : null}
            </span>
            {selectedEntries.length > 0 && (
              <Button type="button" variant="ghost" size="sm" className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground" onClick={clearAll}>
                清空已选
              </Button>
            )}
          </div>
          <div className="flex shrink-0 gap-2">
            <Button type="button" variant="outline" onClick={onClose}>取消</Button>
            <Button type="button" disabled={checked.some(entry => entry.error)} onClick={handleConfirm}>确定</Button>
          </div>
        </div>
      }
    >
      <div className="flex h-full flex-col overflow-hidden">
        <div className="flex shrink-0 items-center justify-between gap-3 border-b bg-muted/20 px-5 py-3">
          <div className="relative max-w-md flex-1">
            <Search aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={keyword}
              onChange={e => setKeyword(e.target.value)}
              placeholder="搜索商品编码、名称、型号或颜色…"
              aria-label="搜索原销售单商品"
              className="h-9 bg-background pl-9 pr-9 text-sm"
            />
            {keyword && (
              <button
                type="button"
                aria-label="清空搜索"
                onClick={() => setKeyword('')}
                className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <X aria-hidden="true" className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
          <Button type="button" variant="outline" size="sm" onClick={fillAllVisible} disabled={!hasVisibleReturnable}>
            一键填满可退
          </Button>
        </div>

        <div data-table-scroll className="min-h-0 flex-1 overflow-auto">
          {filteredItems.length === 0 ? (
            <div className="flex h-48 flex-col items-center justify-center gap-2 text-sm text-muted-foreground">
              <Inbox aria-hidden="true" className="h-7 w-7 opacity-30" />
              <p>{keyword.trim() ? '没有匹配的原销售明细' : '该仓库下暂无可退明细'}</p>
            </div>
          ) : (
            <ResizableTable columns={columns} columnStorageKey="sale-return-source-item-picker" stickyHeader minWidth={720}>
              <tbody>
                {filteredItems.map(item => {
                  const raw = inputs[item.sourceItemId] ?? ''
                  const rowError = (validationAttempted || raw.trim() !== '' || !!inlineErrors[item.sourceItemId])
                    ? errorById.get(item.sourceItemId) ?? null
                    : null
                  const parsedQty = Number(raw.trim())
                  const isPicked = !rowError && Number.isFinite(parsedQty) && parsedQty > 0
                  const exhausted = !(item.remainingQty > 0)
                  const allowDecimal = item.allowDecimalQty != null ? item.allowDecimalQty : allowDecimalOf(item.productId)
                  return (
                    <tr
                      key={item.sourceItemId}
                      className={cn(
                        'border-b border-border/50 text-sm transition-colors',
                        exhausted ? 'bg-muted/15 opacity-60' : isPicked ? 'bg-primary/[0.05]' : 'hover:bg-muted/40',
                      )}
                    >
                      <ProductIdentityCells compact product={item} />
                      <td className="px-3 py-2.5 text-right">
                        {exhausted ? (
                          <span className="text-xs text-muted-foreground">已退完</span>
                        ) : (
                          <div className="inline-flex flex-col items-end">
                            <div
                              className="fc-inline-qty w-28"
                              data-invalid={rowError ? 'true' : undefined}
                              data-modified={isPicked ? 'true' : undefined}
                            >
                              <Input
                                quantity
                                type="number"
                                min="0"
                                max={item.remainingQty}
                                step={qtyStep(allowDecimal)}
                                value={raw}
                                placeholder="0"
                                aria-label={`${item.productName}退货数量`}
                                aria-invalid={!!rowError}
                                onQuantityError={message => {
                                  if (!message) return
                                  setInlineErrors(prev => ({ ...prev, [item.sourceItemId]: message }))
                                }}
                                onChange={e => setRowInput(item.sourceItemId, e.target.value)}
                                className="fc-composite-input text-right text-sm tabular-nums"
                              />
                              <span className="fc-inline-qty-unit">{item.unit}</span>
                            </div>
                            <OrderFieldError className="mt-1 text-right">{rowError}</OrderFieldError>
                          </div>
                        )}
                      </td>
                      <td className="px-3 py-2.5 text-right tabular-nums">
                        {exhausted ? (
                          <span className="text-xs text-muted-foreground">0 {item.unit}</span>
                        ) : (
                          <button
                            type="button"
                            onClick={() => fillSingle(item)}
                            title="点击填入本行全部剩余可退数量"
                            className="inline-flex flex-col items-end rounded px-1.5 py-0.5 text-right transition-colors hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          >
                            <span className="font-medium text-primary">{formatQty(item.remainingQty)} {item.unit}</span>
                            <span className="text-xs text-muted-foreground">
                              {item.shippedQty != null
                                ? `已出 ${formatQty(item.shippedQty)} · 已退 ${formatQty(item.returnedQty)}`
                                : `原单 ${formatQty(item.quantity)} · 已退 ${formatQty(item.returnedQty)}`}
                            </span>
                          </button>
                        )}
                      </td>
                      <td className="px-4 py-2.5 text-right tabular-nums text-muted-foreground">{money(item.unitPrice)}</td>
                    </tr>
                  )
                })}
              </tbody>
            </ResizableTable>
          )}
        </div>
      </div>
    </AppDialog>
  )
}
