import { QueryFormLayout } from '@/components/shared/QueryFormLayout'
import { useEffect, useId, useState } from 'react'
import { QueryDialog } from '@/components/shared/QueryDialog'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { isReversedDateRange } from '@/lib/dateRange'
import { DatePicker } from '@/components/shared/DatePicker'
import { WarehouseSelect } from '@/components/shared/WarehouseSelect'
import { DISPOSAL_STATUS_OPTIONS } from './constants'
import { todayYmd } from '@/lib/dateTime'

/** 滞销库存处理查询弹窗对外的筛选值 */
export interface DisposalQueryValues {
  keyword: string
  status: string
  warehouseId: number | null
  warehouseName: string
  startDate: string
  endDate: string
}

const EMPTY: DisposalQueryValues = {
  keyword: '', status: '',
  warehouseId: null, warehouseName: '',
  startDate: todayYmd(), endDate: '',
}

interface Props {
  open: boolean
  initial: DisposalQueryValues
  /** 「重置」回到的值；页面用它把日期重置回该页面的默认窗口（不传则用弹窗空值） */
  resetValues?: Partial<DisposalQueryValues>
  onClose: () => void
  onApply: (values: DisposalQueryValues) => void
}

const STATUS_OPTIONS: Array<{ value: string; label: string }> = DISPOSAL_STATUS_OPTIONS

export default function DisposalQueryDialog({ open, initial, resetValues, onClose, onApply }: Props) {
  const [draft, setDraft] = useState<DisposalQueryValues>(EMPTY)
  const dateErrorId = useId()
  const dateInvalid = isReversedDateRange(draft.startDate, draft.endDate)
  const apply = () => { if (!dateInvalid) onApply(draft) }
  const resetDraft = () => ({ ...EMPTY, ...resetValues })

  useEffect(() => { if (open) setDraft(initial) }, [open, initial])

  return (
    <QueryDialog
      open={open}
      dialogId="disposal-query"
      title="查询处置单"
      width={520}
      onClose={onClose}
      onReset={() => setDraft(resetDraft())}
      applyDisabled={dateInvalid}
      onApply={apply}
    >
      <QueryFormLayout>
        <label className="flex flex-col gap-1 col-span-2">
          <span className="text-xs font-medium text-muted-foreground">单号 / 仓库</span>
          <Input
            placeholder="请输入关键字…"
            value={draft.keyword}
            onChange={(e: React.ChangeEvent<HTMLInputElement>) => setDraft(d => ({ ...d, keyword: e.target.value }))}
            onKeyDown={(e: React.KeyboardEvent) => { if (e.key === 'Enter') apply() }}
            className="h-9"
          />
        </label>

        <label className="flex flex-col gap-1">
          <span className="text-xs font-medium text-muted-foreground">状态</span>
          <Select value={draft.status || '__all__'} onValueChange={v => setDraft(d => ({ ...d, status: v === '__all__' ? '' : v }))}>
            <SelectTrigger aria-label="状态" className="h-9"><SelectValue placeholder="全部状态" /></SelectTrigger>
            <SelectContent>
              <SelectItem value="__all__">全部状态</SelectItem>
              {STATUS_OPTIONS.map(o => <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>)}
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

        <label className="fc-query-date-start flex flex-col gap-1">
          <span className="text-xs font-medium text-muted-foreground">创建日期（起）</span>
          <DatePicker aria-label="创建日期（起）" value={draft.startDate} max={draft.endDate || undefined}
            aria-invalid={dateInvalid} aria-describedby={dateInvalid ? dateErrorId : undefined}
            onChange={v => setDraft(d => ({ ...d, startDate: v }))} className="h-9" />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-xs font-medium text-muted-foreground">创建日期（止）</span>
          <DatePicker aria-label="创建日期（止）" value={draft.endDate} min={draft.startDate || undefined}
            aria-invalid={dateInvalid} aria-describedby={dateInvalid ? dateErrorId : undefined}
            onChange={v => setDraft(d => ({ ...d, endDate: v }))} className="h-9" />
        </label>
        {dateInvalid && <p id={dateErrorId} role="alert" className="col-span-full text-xs text-destructive-ink">
          创建日期的起始日期不能晚于结束日期。
        </p>}
      </QueryFormLayout>
    </QueryDialog>
  )
}
