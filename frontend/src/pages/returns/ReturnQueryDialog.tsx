import { RETURN_STATUS_OPTIONS } from './constants'
import { QueryFormLayout } from '@/components/shared/QueryFormLayout'
import { useEffect, useId, useState } from 'react'
import { isReversedDateRange } from '@/lib/dateRange'
import { QueryDialog } from '@/components/shared/QueryDialog'
import OperatorSelectField from '@/components/shared/OperatorSelectField'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { SupplierFinder, CustomerFinder, ProductFinder } from '@/components/finder'
import { DatePicker } from '@/components/shared/DatePicker'
import { PickerField } from '@/components/shared/PickerField'
import { WarehouseSelect } from '@/components/shared/WarehouseSelect'
import { todayYmd } from '@/lib/dateTime'

/** 退货查询弹窗对外的筛选值（与 URL 参数一一对应） */
export interface ReturnQueryValues {
  keyword: string
  remark: string
  operatorId: number | null
  operatorName: string
  status: string
  productId: number | null
  productCode: string
  productName: string
  partyId: number | null
  partyName: string
  warehouseId: number | null
  warehouseName: string
  startDate: string
  endDate: string
}

const EMPTY: ReturnQueryValues = {
  keyword: '', remark: '', operatorId: null, operatorName: '', status: '',
  productId: null, productCode: '', productName: '',
  partyId: null, partyName: '',
  warehouseId: null, warehouseName: '',
  startDate: todayYmd(), endDate: '',
}

interface Props {
  open: boolean
  type: 'purchase' | 'sale'
  initial: ReturnQueryValues
  /** 「重置」回到的值；页面用它把日期重置回该页面的默认窗口（不传则用弹窗空值） */
  resetValues?: Partial<ReturnQueryValues>
  onClose: () => void
  onApply: (values: ReturnQueryValues) => void
}

export default function ReturnQueryDialog({ open, type, initial, resetValues, onClose, onApply }: Props) {
  const [draft, setDraft] = useState<ReturnQueryValues>(EMPTY)
  const resetDraft = () => ({ ...EMPTY, ...resetValues })
  const rangeErrorId = useId()
  const rangeInvalid = isReversedDateRange(draft.startDate, draft.endDate)
  const apply = () => { if (!rangeInvalid) onApply(draft) }
  const [partyOpen, setPartyOpen] = useState(false)
  const [productOpen, setProductOpen] = useState(false)
  const partyLabel = type === 'purchase' ? '供应商' : '客户'



  useEffect(() => {
    if (open) setDraft(initial)
    else { setPartyOpen(false); setProductOpen(false) }
  }, [open, initial])

  function set<K extends keyof ReturnQueryValues>(key: K, value: ReturnQueryValues[K]) {
    setDraft(d => ({ ...d, [key]: value }))
  }

  return (
    <>
      <QueryDialog
        open={open}
        dialogId="return-query"
        title={type === 'purchase' ? '查询采购退货单' : '查询销售退货单'}
        width={type === 'sale' ? 680 : 520}
        onClose={onClose}
        onReset={() => setDraft(resetDraft())}
        onApply={apply}
        applyDisabled={rangeInvalid}
      >
        <QueryFormLayout>
          <label className="flex flex-col gap-1">
            <span className="text-xs font-medium text-muted-foreground">单号</span>
            <Input
              placeholder="退货单号…"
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
                <SelectItem value="__all__">全部状态</SelectItem>
                {RETURN_STATUS_OPTIONS.map(option => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}
              </SelectContent>
            </Select>
          </label>

          <PickerField className="h-9"
            label={partyLabel}
            placeholder={`选择${partyLabel}`}
            value={draft.partyName ? `${draft.partyName}` : ''}
            onOpen={() => setPartyOpen(true)}
            onClear={() => setDraft(d => ({ ...d, partyId: null, partyName: '' }))}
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

          <label className="fc-query-date-start flex flex-col gap-1">
            <span className="text-xs font-medium text-muted-foreground">创建日期（起）</span>
            <DatePicker aria-label="创建日期（起）" aria-invalid={rangeInvalid || undefined} aria-describedby={rangeInvalid ? rangeErrorId : undefined} value={draft.startDate} max={draft.endDate || undefined}
              onChange={v => set('startDate', v)} className="h-9" />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-xs font-medium text-muted-foreground">创建日期（止）</span>
            <DatePicker aria-label="创建日期（止）" aria-invalid={rangeInvalid || undefined} aria-describedby={rangeInvalid ? rangeErrorId : undefined} value={draft.endDate} min={draft.startDate || undefined}
              onChange={v => set('endDate', v)} className="h-9" />
          </label>

          <label className="flex flex-col gap-1 col-span-2">
            <span className="text-xs font-medium text-muted-foreground">备注</span>
            <Input
              placeholder="按退货单备注内容查询…"
              value={draft.remark}
              onChange={(e: React.ChangeEvent<HTMLInputElement>) => set('remark', e.target.value)}
              onKeyDown={(e: React.KeyboardEvent) => { if (e.key === 'Enter') apply() }}
              className="h-9"
            />
          </label>
          {rangeInvalid && <p id={rangeErrorId} role="alert" className="col-span-full text-sm text-destructive-ink">起始日期不能晚于结束日期。</p>}
        </QueryFormLayout>
      </QueryDialog>

      {type === 'purchase' ? (
        <SupplierFinder
          open={open && partyOpen}
          onClose={() => setPartyOpen(false)}
          onConfirm={r => setDraft(d => ({ ...d, partyId: r.id, partyName: r.name }))}
        />
      ) : (
        <CustomerFinder
          open={open && partyOpen}
          onClose={() => setPartyOpen(false)}
          onConfirm={r => setDraft(d => ({ ...d, partyId: r.id, partyName: r.name }))}
        />
      )}
      <ProductFinder
        open={open && productOpen}
        onClose={() => setProductOpen(false)}
        onConfirm={r => setDraft(d => ({ ...d, productId: r.id, productCode: r.code ?? '', productName: r.name }))}
      />
    </>
  )
}
