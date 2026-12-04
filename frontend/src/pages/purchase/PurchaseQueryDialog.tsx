import { useEffect, useId, useState } from 'react'
import { QueryDialog } from '@/components/shared/QueryDialog'
import OperatorSelectField from '@/components/shared/OperatorSelectField'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { SupplierFinder, ProductFinder } from '@/components/finder'
import { DatePicker } from '@/components/shared/DatePicker'
import { WarehouseSelect } from '@/components/shared/WarehouseSelect'
import { PickerField } from '@/components/shared/PickerField'
import { todayYmd } from '@/lib/dateTime'
import { isReversedDateRange } from '@/lib/dateRange'
import { PURCHASE_STATUS_OPTIONS } from '@/generated/status'

/** 采购查询弹窗对外的筛选值（与 URL 参数一一对应） */
export interface PurchaseQueryValues {
  keyword: string
  remark: string
  operatorId: number | null
  operatorName: string
  status: string
  productId: number | null
  productCode: string
  productName: string
  supplierId: number | null
  supplierName: string
  warehouseId: number | null
  warehouseName: string
  startDate: string
  endDate: string
}

const EMPTY: PurchaseQueryValues = {
  keyword: '', remark: '', operatorId: null, operatorName: '', status: '',
  productId: null, productCode: '', productName: '',
  supplierId: null, supplierName: '',
  warehouseId: null, warehouseName: '',
  startDate: todayYmd(), endDate: '',
}

interface Props {
  open: boolean
  initial: PurchaseQueryValues
  /** 「重置」回到的值；页面用它把日期重置回该页面的默认窗口（不传则用弹窗空值） */
  resetValues?: Partial<PurchaseQueryValues>
  onClose: () => void
  onApply: (values: PurchaseQueryValues) => void
}

export default function PurchaseQueryDialog({ open, initial, resetValues, onClose, onApply }: Props) {
  const [draft, setDraft] = useState<PurchaseQueryValues>(EMPTY)
  const resetDraft = () => ({ ...EMPTY, ...resetValues })
  const [supplierOpen, setSupplierOpen] = useState(false)
  const [productOpen, setProductOpen] = useState(false)
  const dateErrorId = useId()
  const dateInvalid = isReversedDateRange(draft.startDate, draft.endDate)
  const apply = () => { if (!dateInvalid) onApply(draft) }

  useEffect(() => { if (open) setDraft(initial); else { setSupplierOpen(false); setProductOpen(false) } }, [open, initial])

  function set<K extends keyof PurchaseQueryValues>(key: K, value: PurchaseQueryValues[K]) {
    setDraft(d => ({ ...d, [key]: value }))
  }

  return (
    <>
      <QueryDialog
        open={open}
        dialogId="purchase-query"
        title="查询采购单"
        width={680}
        onClose={onClose}
        onReset={() => setDraft(resetDraft())}
        applyDisabled={dateInvalid}
        onApply={apply}
      >
        <div className="grid content-start grid-cols-1 gap-x-5 gap-y-3 overflow-y-auto px-5 py-4 sm:grid-cols-2 [&>*]:min-w-0">
          <p className="col-span-full text-sm font-semibold">订单条件</p>
          <label className="flex flex-col gap-1">
            <span className="text-xs font-medium text-muted-foreground">单号</span>
            <Input
              placeholder="采购单号…"
              value={draft.keyword}
              onChange={(e: React.ChangeEvent<HTMLInputElement>) => set('keyword', e.target.value)}
              onKeyDown={(e: React.KeyboardEvent) => { if (e.key === 'Enter') apply() }}
              className="h-9"
            />
          </label>

          <label className="flex flex-col gap-1">
            <span className="text-xs font-medium text-muted-foreground">状态</span>
            <Select value={draft.status || '__all__'} onValueChange={v => set('status', v === '__all__' ? '' : v)}>
              <SelectTrigger className="h-9" aria-label="状态"><SelectValue placeholder="全部状态" /></SelectTrigger>
              <SelectContent>
                {PURCHASE_STATUS_OPTIONS.map(s => <SelectItem key={s.value} value={s.value || '__all__'}>{s.label}</SelectItem>)}
              </SelectContent>
            </Select>
          </label>

          <PickerField className="h-9"
            label="供应商"
            placeholder="选择供应商"
            value={draft.supplierName ? `${draft.supplierName}` : ''}
            onOpen={() => setSupplierOpen(true)}
            onClear={() => setDraft(d => ({ ...d, supplierId: null, supplierName: '' }))}
          />

          <label className="flex flex-col gap-1">
            <span className="text-xs font-medium text-muted-foreground">仓库</span>
            <WarehouseSelect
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

          <label className="flex flex-col gap-1">
            <span className="text-xs font-medium text-muted-foreground">经办人</span>
            <OperatorSelectField
              value={draft.operatorId}
              onChange={id => set('operatorId', id)}
              onChangeName={name => set('operatorName', name)}
              enabled={open}
              placeholder="全部经办人"
              className="h-9"
            />
          </label>

          <p className="col-span-full border-t border-border pt-3 text-sm font-semibold">创建与备注</p>
          <label className="fc-query-date-start flex flex-col gap-1">
            <span className="text-xs font-medium text-muted-foreground">创建日期（起）</span>
            <DatePicker aria-label="创建日期（起）" value={draft.startDate} max={draft.endDate || undefined}
              aria-invalid={dateInvalid} aria-describedby={dateInvalid ? dateErrorId : undefined}
              onChange={v => set('startDate', v)} className="h-9" />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-xs font-medium text-muted-foreground">创建日期（止）</span>
            <DatePicker aria-label="创建日期（止）" value={draft.endDate} min={draft.startDate || undefined}
              aria-invalid={dateInvalid} aria-describedby={dateInvalid ? dateErrorId : undefined}
              onChange={v => set('endDate', v)} className="h-9" />
          </label>
          {dateInvalid && <p id={dateErrorId} role="alert" className="col-span-full text-xs text-destructive-ink">创建日期的起始日期不能晚于结束日期。</p>}

          <label className="col-span-full flex flex-col gap-1">
            <span className="text-xs font-medium text-muted-foreground">备注</span>
            <Input
              placeholder="按订单备注内容查询…"
              value={draft.remark}
              onChange={(e: React.ChangeEvent<HTMLInputElement>) => set('remark', e.target.value)}
              onKeyDown={(e: React.KeyboardEvent) => { if (e.key === 'Enter') apply() }}
              className="h-9"
            />
          </label>
        </div>
      </QueryDialog>

      <SupplierFinder
        compact context="purchase" dialogId="purchase-query-supplier-finder"
        open={open && supplierOpen}
        onClose={() => setSupplierOpen(false)}
        onConfirm={r => setDraft(d => ({ ...d, supplierId: r.id, supplierName: r.name }))}
      />
      <ProductFinder
        compact context="purchase" mode="purchase" dialogId="purchase-query-product-finder"
        open={open && productOpen}
        onClose={() => setProductOpen(false)}
        onConfirm={r => setDraft(d => ({ ...d, productId: r.id, productCode: r.code ?? '', productName: r.name }))}
      />
    </>
  )
}
