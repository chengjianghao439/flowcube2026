import { QueryFormLayout } from '@/components/shared/QueryFormLayout'
import { useEffect, useId, useState } from 'react'
import { QueryDialog } from '@/components/shared/QueryDialog'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { ProductFinder } from '@/components/finder'
import { PickerField } from '@/components/shared/PickerField'
import { DatePicker } from '@/components/shared/DatePicker'
import { WarehouseSelect } from '@/components/shared/WarehouseSelect'
import { isReversedDateRange } from '@/lib/dateRange'

/** 出入库记录查询弹窗对外的筛选值（与 URL 参数一一对应） */
export interface InventoryLogsQueryValues {
  type: number | null
  productId: number | null
  productCode: string
  productName: string
  warehouseId: number | null
  warehouseName: string
  startDate: string
  endDate: string
}

const EMPTY: InventoryLogsQueryValues = {
  type: null,
  productId: null, productCode: '', productName: '',
  warehouseId: null, warehouseName: '',
  startDate: '', endDate: '',
}

interface Props {
  open: boolean
  initial: InventoryLogsQueryValues
  /** 「重置」回到的值；页面用它把日期重置回该页面的默认窗口（不传则用弹窗空值） */
  resetValues?: Partial<InventoryLogsQueryValues>
  onClose: () => void
  onApply: (values: InventoryLogsQueryValues) => void
}

export default function InventoryLogsQueryDialog({ open, initial, resetValues, onClose, onApply }: Props) {
  const [draft, setDraft] = useState<InventoryLogsQueryValues>(EMPTY)
  const [productOpen, setProductOpen] = useState(false)
  const dateErrorId = useId()
  const dateInvalid = isReversedDateRange(draft.startDate, draft.endDate)
  const apply = (next: InventoryLogsQueryValues) => {
    if (!isReversedDateRange(next.startDate, next.endDate)) onApply(next)
  }
  const resetDraft = () => ({ ...EMPTY, ...resetValues })

  useEffect(() => { if (open) setDraft(initial) }, [open, initial])

  return (
    <>
      <QueryDialog
        open={open}
        dialogId="inventory-logs-query"
        title="查询出入库记录"
        width={520}
        onClose={onClose}
        onReset={() => setDraft(resetDraft())}
        applyDisabled={dateInvalid}
        onApply={() => apply(draft)}
      >
        <QueryFormLayout>
          <label className="flex flex-col gap-1">
            <span className="text-xs font-medium text-muted-foreground">类型</span>
            <Select value={draft.type == null ? '__all__' : String(draft.type)} onValueChange={v => setDraft(d => ({ ...d, type: v === '__all__' ? null : Number(v) }))}>
              <SelectTrigger aria-label="类型" className="h-9"><SelectValue placeholder="全部类型" /></SelectTrigger>
              <SelectContent>
                <SelectItem value="__all__">全部类型</SelectItem>
                <SelectItem value="1">入库</SelectItem>
                <SelectItem value="2">出库</SelectItem>
                <SelectItem value="3">调整</SelectItem>
              </SelectContent>
            </Select>
          </label>

          <label className="flex flex-col gap-1">
            <span className="text-xs font-medium text-muted-foreground">仓库</span>
            <WarehouseSelect
              aria-label="仓库"
              value={draft.warehouseId}
              onChange={(id, name) => setDraft(d => ({ ...d, warehouseId: id, warehouseName: name }))}
              allowClear
              clearLabel="全部仓库"
              placeholder="全部仓库"
              className="h-9"
            />
          </label>

          <PickerField className="h-9"
            label="商品"
            placeholder="选择商品"
            value={draft.productName ? `${draft.productName}${draft.productCode ? ` (${draft.productCode})` : ''}` : ''}
            onOpen={() => setProductOpen(true)}
            onClear={() => setDraft(d => ({ ...d, productId: null, productCode: '', productName: '' }))}
          />

          <label className="fc-query-date-start flex flex-col gap-1">
            <span className="text-xs font-medium text-muted-foreground">日期（起）</span>
            <DatePicker aria-label="日期（起）" value={draft.startDate} max={draft.endDate || undefined}
              aria-invalid={dateInvalid} aria-describedby={dateInvalid ? dateErrorId : undefined}
              onEnter={v => apply({ ...draft, startDate: v })}
              onChange={v => setDraft(d => ({ ...d, startDate: v }))} className="h-9" />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-xs font-medium text-muted-foreground">日期（止）</span>
            <DatePicker aria-label="日期（止）" value={draft.endDate} min={draft.startDate || undefined}
              aria-invalid={dateInvalid} aria-describedby={dateInvalid ? dateErrorId : undefined}
              onEnter={v => apply({ ...draft, endDate: v })}
              onChange={v => setDraft(d => ({ ...d, endDate: v }))} className="h-9" />
          </label>
          {dateInvalid && <p id={dateErrorId} role="alert" className="col-span-2 text-xs text-destructive-ink">起始日期不能晚于结束日期。</p>}
        </QueryFormLayout>
      </QueryDialog>

      <ProductFinder
        open={productOpen}
        onClose={() => setProductOpen(false)}
        onConfirm={r => setDraft(d => ({ ...d, productId: r.id, productCode: r.code ?? '', productName: r.name }))}
      />
    </>
  )
}
