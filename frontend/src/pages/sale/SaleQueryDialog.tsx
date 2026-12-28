import { useEffect, useId, useState } from 'react'
import { QueryDialog } from '@/components/shared/QueryDialog'
import OperatorSelectField from '@/components/shared/OperatorSelectField'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { CustomerFinder, ProductFinder } from '@/components/finder'
import { DatePicker } from '@/components/shared/DatePicker'
import { PickerField } from '@/components/shared/PickerField'
import { WarehouseSelect } from '@/components/shared/WarehouseSelect'
import { todayYmd } from '@/lib/dateTime'
import { isReversedDateRange } from '@/lib/dateRange'
import { SALE_STATUS, SALE_STATUS_NAME } from '@/generated/status'
import { usePermission } from '@/hooks/usePermission'
import { captureKitReadOwner } from '@/hooks/useKits'
import { PERMISSIONS } from '@/lib/permission-codes'
import { hasPermission } from '@/lib/permissions'
import { useAuthStore } from '@/store/authStore'

/** 查询弹窗的状态顺序（与列表快捷筛选一致，名字取自生成物） */
const SALE_STATUS_QUERY_ORDER = [SALE_STATUS.DRAFT, SALE_STATUS.PARTIAL_RESERVED, SALE_STATUS.RESERVED, SALE_STATUS.PICKING, SALE_STATUS.SHIPPED, SALE_STATUS.CANCELLED]

/** 销售查询弹窗对外的筛选值（与 URL 参数一一对应） */
export interface SaleQueryValues {
  keyword: string
  remark: string
  operatorId: number | null
  operatorName: string
  status: string
  productId: number | null
  productCode: string
  productName: string
  customerId: number | null
  customerName: string
  warehouseId: number | null
  warehouseName: string
  startDate: string
  endDate: string
}

const EMPTY: SaleQueryValues = {
  keyword: '', remark: '', operatorId: null, operatorName: '', status: '',
  productId: null, productCode: '', productName: '',
  customerId: null, customerName: '',
  warehouseId: null, warehouseName: '',
  startDate: todayYmd(), endDate: '',
}

interface Props {
  open: boolean
  initial: SaleQueryValues
  /** 「重置」回到的值；页面用它把日期重置回该页面的默认窗口（不传则用弹窗空值） */
  resetValues?: Partial<SaleQueryValues>
  onClose: () => void
  onApply: (values: SaleQueryValues) => void
}

export default function SaleQueryDialog({ open, initial, resetValues, onClose, onApply }: Props) {
  const { can } = usePermission()
  const canFindCustomer = can(PERMISSIONS.CUSTOMER_VIEW)
  const [draft, setDraft] = useState<SaleQueryValues>(EMPTY)
  const resetDraft = () => ({ ...EMPTY, ...resetValues })
  const [customerReadOwner, setCustomerReadOwner] = useState<ReturnType<typeof captureKitReadOwner> | null>(null)
  const [productOpen, setProductOpen] = useState(false)
  const dateErrorId = useId()
  const dateInvalid = isReversedDateRange(draft.startDate, draft.endDate)
  const apply = () => { if (!dateInvalid) onApply(draft) }

  useEffect(() => { if (open) setDraft(initial); else setProductOpen(false) }, [open, initial])
  useEffect(() => { if (!open || !canFindCustomer) setCustomerReadOwner(null) }, [open, canFindCustomer])

  function set<K extends keyof SaleQueryValues>(key: K, value: SaleQueryValues[K]) {
    setDraft(d => ({ ...d, [key]: value }))
  }

  return (
    <>
      <QueryDialog
        open={open}
        dialogId="sale-query"
        title="查询销售订单"
        width={680}
        onClose={onClose}
        onReset={() => setDraft(resetDraft())}
        applyDisabled={dateInvalid}
        onApply={apply}
      >
        <div className="grid content-start grid-cols-1 gap-x-5 gap-y-3 overflow-y-auto px-5 py-4 sm:grid-cols-2">
          <p className="col-span-full text-sm font-semibold">订单条件</p>
          <label className="flex flex-col gap-1">
            <span className="text-xs font-medium text-muted-foreground">单号或客户名称</span>
            <Input
              placeholder="输入单号或客户名称"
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
                {/* 与列表页同一份文案（生成物），不再手写——手写过一次就漂了（审计 [30]） */}
                {SALE_STATUS_QUERY_ORDER.map(v => (
                  <SelectItem key={v} value={String(v)}>{SALE_STATUS_NAME[String(v) as keyof typeof SALE_STATUS_NAME]}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </label>

          <PickerField className="h-9"
            label="客户"
            placeholder="选择客户"
            value={draft.customerName ? `${draft.customerName}` : ''}
            onOpen={canFindCustomer ? () => setCustomerReadOwner(captureKitReadOwner()) : undefined}
            onClear={() => setDraft(d => ({ ...d, customerId: null, customerName: '' }))}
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

          <p className="col-span-full border-t pt-4 text-sm font-semibold">日期与备注</p>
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

          <label className="flex flex-col gap-1 sm:col-span-2">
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

      {open && canFindCustomer && customerReadOwner && <CustomerFinder compact open
        readOwner={customerReadOwner}
        readGuard={{ epoch: customerReadOwner.sessionGeneration, isCurrent: () => {
          const { user } = useAuthStore.getState()
          return hasPermission(user?.permissions, PERMISSIONS.CUSTOMER_VIEW, user?.roleId)
        } }}
        onClose={() => setCustomerReadOwner(null)}
        onConfirm={r => setDraft(d => ({ ...d, customerId: r.id, customerName: r.name }))}
      />}
      <ProductFinder compact
        open={open && productOpen}
        onClose={() => setProductOpen(false)}
        onConfirm={r => setDraft(d => ({ ...d, productId: r.id, productCode: r.code ?? '', productName: r.name }))}
      />
    </>
  )
}
