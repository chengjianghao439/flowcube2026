import { QueryFormLayout } from '@/components/shared/QueryFormLayout'
import { useEffect, useState } from 'react'
import { QueryDialog } from '@/components/shared/QueryDialog'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { WarehouseSelect } from '@/components/shared/WarehouseSelect'

/** 存放时长与滞销查询弹窗对外的筛选值 */
export interface InventoryAgingQueryValues {
  keyword: string
  warehouseId: number | null
  warehouseName: string
  staleDays: number
}

const EMPTY: InventoryAgingQueryValues = {
  keyword: '', warehouseId: null, warehouseName: '', staleDays: 90,
}

interface Props {
  open: boolean
  initial: InventoryAgingQueryValues
  onClose: () => void
  onApply: (values: InventoryAgingQueryValues) => void
}

export default function InventoryAgingQueryDialog({ open, initial, onClose, onApply }: Props) {
  const [draft, setDraft] = useState<InventoryAgingQueryValues>(EMPTY)

  useEffect(() => { if (open) setDraft(initial) }, [open, initial])

  return (
    <QueryDialog
      open={open}
      dialogId="inventory-aging-query"
      title="查询存放时长与滞销"
      width={520}
      onClose={onClose}
      onReset={() => setDraft(EMPTY)}
      onApply={() => onApply(draft)}
    >
      <QueryFormLayout>
        <label className="flex flex-col gap-1 col-span-2">
          <span className="text-xs font-medium text-muted-foreground">商品编码 / 名称</span>
          <Input
            placeholder="请输入关键字…"
            value={draft.keyword}
            onChange={(e: React.ChangeEvent<HTMLInputElement>) => setDraft(d => ({ ...d, keyword: e.target.value }))}
            onKeyDown={(e: React.KeyboardEvent) => { if (e.key === 'Enter') onApply(draft) }}
            className="h-9"
          />
        </label>

        <label className="flex flex-col gap-1 col-span-2">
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

        <label className="flex flex-col gap-1 col-span-2">
          <span className="text-xs font-medium text-muted-foreground">滞销阈值</span>
          <Select value={String(draft.staleDays)} onValueChange={v => setDraft(d => ({ ...d, staleDays: Number(v) }))}>
            <SelectTrigger className="h-9" aria-label="滞销阈值"><SelectValue /></SelectTrigger>
            <SelectContent>
              {[60, 90, 120].map(d => <SelectItem key={d} value={String(d)}>{d} 天</SelectItem>)}
            </SelectContent>
          </Select>
        </label>
      </QueryFormLayout>
    </QueryDialog>
  )
}
