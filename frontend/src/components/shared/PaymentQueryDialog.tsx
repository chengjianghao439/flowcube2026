import { useEffect, useId, useState } from 'react'
import { X } from 'lucide-react'
import { QueryDialog } from '@/components/shared/QueryDialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { DatePicker } from '@/components/shared/DatePicker'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { CustomerFinder, SupplierFinder } from '@/components/finder'
import { QueryChips, type QueryChip } from '@/components/shared/QueryChips'
import { getMonthDateRange, getRelativeDateRange, isReversedDateRange } from '@/lib/dateRange'
import { todayYmd } from '@/lib/dateTime'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import { EMPTY_PAYMENT_QUERY, type PaymentQueryValues } from './paymentQuery'

interface FieldLabels {
  /** 单号字段的名称，如「关联单号」「收款单号」「对账单号」 */
  docLabel: string
  /** 往来方字段的名称，如「供应商」「客户」 */
  partyLabel: string
  statusText: (value: string) => string
  dateLabel: string
  amountLabel: string
}

/**
 * 已生效查询条件的小标签行（账款 / 汇款单 / 对账单共用）。
 *
 * 「查询」按钮已移到各页面右上角，这里只负责把生效条件显示成可逐个移除的小标签。
 * 无生效条件时不渲染任何东西（面板保持干净）。
 */
export function PaymentQueryBar({ query, onChange, labels, clearValue = EMPTY_PAYMENT_QUERY, showDateChip = true }: {
  query: PaymentQueryValues
  onChange: (next: PaymentQueryValues) => void
  labels: FieldLabels
  clearValue?: PaymentQueryValues
  showDateChip?: boolean
}) {
  const chips: QueryChip[] = []
  const drop = (...keys: (keyof PaymentQueryValues)[]) =>
    () => onChange(keys.reduce((acc, k) => ({ ...acc, [k]: '' }), { ...query }))

  if (query.docNo) chips.push({ key: 'docNo', text: `${labels.docLabel}：${query.docNo}`, onClear: drop('docNo') })
  if (query.partyName) chips.push({ key: 'partyName', text: `${labels.partyLabel}：${query.partyName}`, onClear: drop('partyName') })
  if (query.status) chips.push({ key: 'status', text: `状态：${labels.statusText(query.status)}`, onClear: drop('status') })
  if (query.confirmStatus) {
    chips.push({ key: 'confirmStatus', text: `结算确认：${query.confirmStatus === '0' ? '待确认' : '已确认'}`, onClear: drop('confirmStatus') })
  }
  if (showDateChip && (query.startDate || query.endDate)) {
    const sameDay = query.startDate && query.startDate === query.endDate
    const dateRange = query.startDate && query.endDate
      ? (sameDay ? query.startDate : `${query.startDate} 至 ${query.endDate}`)
      : query.startDate ? `自 ${query.startDate} 起` : `截至 ${query.endDate}`
    chips.push({
      key: 'date',
      text: `${labels.dateLabel}：${dateRange}`,
      onClear: drop('startDate', 'endDate'),
    })
  }
  if (query.dueStart || query.dueEnd) {
    chips.push({ key: 'due', text: `到期日：${query.dueStart || '…'} ~ ${query.dueEnd || '…'}`, onClear: drop('dueStart', 'dueEnd') })
  }
  if (query.minAmount || query.maxAmount) {
    chips.push({ key: 'amount', text: `${labels.amountLabel}：${query.minAmount || '0'} ~ ${query.maxAmount || '不限'}`, onClear: drop('minAmount', 'maxAmount') })
  }

  return <QueryChips chips={chips} onClearAll={() => onChange(clearValue)} />
}

interface Props {
  title?: string
  open: boolean
  initial: PaymentQueryValues
  clearValue?: PaymentQueryValues
  onClose: () => void
  onApply: (values: PaymentQueryValues) => void
  labels: FieldLabels
  /** 往来方类型：1=供应商（走 SupplierFinder）2=客户（走 CustomerFinder），与销售/采购查询弹窗一致 */
  partyType: 1 | 2
  /** 状态下拉选项 [值, 文案] */
  statusOptions: ReadonlyArray<readonly [string, string]>
  /** 显示到期日区间（仅账款列表有意义） */
  showDueDate?: boolean
  /** 显示结算确认筛选（仅应付账款有意义） */
  showConfirmStatus?: boolean
  /**
   * 日期条件用单个日期而非区间（现结：当天下单当天到期，按天查就够）。
   * 内部仍写 startDate/endDate 两个字段（取同一天），后端与导出无需区分。
   */
  singleDate?: boolean
  resetLabel?: string
}

/**
 * 账款类列表的查询弹窗——列表页上唯一的查询入口，页面不再放第二套筛选控件。
 *
 * 查询外壳与业务单据共用QueryDialog，财务字段与清空/应用口径由此组件保留。
 */
export function PaymentQueryDialog({
  open, initial, onClose, onApply, labels, partyType, statusOptions, clearValue = EMPTY_PAYMENT_QUERY, title = '查询',
  showDueDate = false, showConfirmStatus = false, singleDate = false, resetLabel = '清空',
}: Props) {
  const [v, setV] = useState<PaymentQueryValues>(initial)
  const [partyFinderOpen, setPartyFinderOpen] = useState(false)
  const fieldId = useId()
  const rangeErrorId = useId()
  const dueErrorId = useId()
  const rangeInvalid = !singleDate && isReversedDateRange(v.startDate, v.endDate)
  const dueRangeInvalid = showDueDate && isReversedDateRange(v.dueStart, v.dueEnd)
  const { can } = usePermission()
  const canFindParty = can(partyType === 1 ? PERMISSIONS.SUPPLIER_VIEW : PERMISSIONS.CUSTOMER_VIEW)
  useEffect(() => { if (open) setV(initial) }, [open, initial])

  function apply() {
    if (rangeInvalid || dueRangeInvalid) return
    onApply(v)
    onClose()
  }

  const set = <K extends keyof PaymentQueryValues>(k: K, val: PaymentQueryValues[K]) =>
    setV(prev => ({ ...prev, [k]: val }))

  return (
    <>
    <QueryDialog open={open} title={title} dialogId={`payment-query-${partyType}`} width={680}
      onClose={onClose} onReset={() => setV(clearValue)} resetLabel={resetLabel}
      applyDisabled={rangeInvalid || dueRangeInvalid}
      onApply={apply}>
        <div className="fc-payment-query space-y-4 px-5 py-5" onKeyDown={event => {
          const input = event.target
          if (event.key === 'Enter' && !event.nativeEvent.isComposing && input instanceof HTMLInputElement &&
            event.currentTarget.contains(input) && !input.closest('.fc-date-picker')) {
            event.preventDefault()
            apply()
          }
        }}>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor={`${fieldId}-doc`} className="text-xs font-medium text-muted-foreground">{labels.docLabel}</Label>
              <Input id={`${fieldId}-doc`} aria-label={labels.docLabel} value={v.docNo} className="h-9" placeholder={`输入${labels.docLabel}`}
                onChange={(e: React.ChangeEvent<HTMLInputElement>) => set('docNo', e.target.value)} />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${fieldId}-party`} className="text-xs font-medium text-muted-foreground">{labels.partyLabel}</Label>
              {/* 从往来方档案里选，而非手打——与销售/采购查询弹窗一致，避免同名/错字导致筛不到 */}
              <div className="flex items-center gap-1">
                <Button id={`${fieldId}-party`} type="button" variant="outline" className="min-h-9 !h-auto flex-1 justify-start whitespace-normal break-words py-1.5 text-left font-normal"
                  disabled={!canFindParty}
                  title={canFindParty ? undefined : `需要${labels.partyLabel}查看权限`}
                  onClick={() => setPartyFinderOpen(true)}>
                  {v.partyName || <span className="text-muted-foreground">选择{labels.partyLabel}</span>}
                </Button>
                {v.partyName && (
                  <Button type="button" variant="ghost" size="icon" className="h-9 w-9 shrink-0"
                    onClick={() => set('partyName', '')} aria-label={`清除${labels.partyLabel}`}>
                    <X aria-hidden="true" className="h-4 w-4" />
                  </Button>
                )}
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor={`${fieldId}-status`} className="text-xs font-medium text-muted-foreground">状态</Label>
              <Select value={v.status || '__all__'} onValueChange={x => set('status', x === '__all__' ? '' : x)}>
                <SelectTrigger id={`${fieldId}-status`} aria-label="状态" className="h-9"><SelectValue placeholder="全部" /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="__all__">全部</SelectItem>
                  {statusOptions.map(([value, label]) => (
                    <SelectItem key={value} value={value}>{label}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {showConfirmStatus && (
              <div className="space-y-1">
                <Label htmlFor={`${fieldId}-confirm`} className="text-xs font-medium text-muted-foreground">结算确认</Label>
                <Select value={v.confirmStatus || '__all__'} onValueChange={x => set('confirmStatus', x === '__all__' ? '' : x)}>
                  <SelectTrigger id={`${fieldId}-confirm`} aria-label="结算确认" className="h-9"><SelectValue placeholder="全部" /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="__all__">全部</SelectItem>
                    <SelectItem value="0">待确认</SelectItem>
                    <SelectItem value="1">已确认</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            )}
          </div>

          <div className="space-y-1">
            <div className="flex items-center justify-between">
              <Label className="text-xs font-medium text-muted-foreground">{labels.dateLabel}</Label>
              <div className="flex gap-1">
                {(singleDate
                  ? ([['今天', () => { const t = todayYmd(); return { startDate: t, endDate: t } }]] as const)
                  : ([
                      ['近 30 天', () => getRelativeDateRange(30)],
                      ['近 90 天', () => getRelativeDateRange(90)],
                      ['本月', () => getMonthDateRange()],
                    ] as const)
                ).map(([label, range]) => (
                  <Button key={label} size="sm" variant="ghost" className="h-6 px-2 text-xs"
                    onClick={() => { const r = range(); setV(prev => ({ ...prev, startDate: r.startDate, endDate: r.endDate })) }}>
                    {label}
                  </Button>
                ))}
              </div>
            </div>
            {singleDate ? (
              /* 单日模式：选中的日期同时写进 start/end，后端仍按区间查，等价于「就这一天」 */
              <DatePicker aria-label={labels.dateLabel} value={v.startDate} className="h-9 w-full"
                onChange={x => setV(prev => ({ ...prev, startDate: x, endDate: x }))} />
            ) : (
              <div className="flex items-center gap-2">
                <DatePicker aria-label={`${labels.dateLabel}（起）`} aria-invalid={rangeInvalid || undefined}
                  aria-describedby={rangeInvalid ? rangeErrorId : undefined} value={v.startDate} onChange={x => set('startDate', x)} max={v.endDate || undefined} className="h-9 flex-1" />
                <span className="text-muted-foreground">至</span>
                <DatePicker aria-label={`${labels.dateLabel}（止）`} aria-invalid={rangeInvalid || undefined}
                  aria-describedby={rangeInvalid ? rangeErrorId : undefined} value={v.endDate} onChange={x => set('endDate', x)} min={v.startDate || undefined} className="h-9 flex-1" />
              </div>
            )}
            {rangeInvalid && <p id={rangeErrorId} role="alert" className="text-sm text-destructive-ink">起始日期不能晚于结束日期。</p>}
          </div>

          {showDueDate && (
            <div className="space-y-1">
              <Label className="text-xs font-medium text-muted-foreground">到期日</Label>
              <div className="flex items-center gap-2">
                <DatePicker aria-label="到期日（起）" aria-invalid={dueRangeInvalid || undefined}
                  aria-describedby={dueRangeInvalid ? dueErrorId : undefined} value={v.dueStart} onChange={x => set('dueStart', x)} max={v.dueEnd || undefined} className="h-9 flex-1" />
                <span className="text-muted-foreground">至</span>
                <DatePicker aria-label="到期日（止）" aria-invalid={dueRangeInvalid || undefined}
                  aria-describedby={dueRangeInvalid ? dueErrorId : undefined} value={v.dueEnd} onChange={x => set('dueEnd', x)} min={v.dueStart || undefined} className="h-9 flex-1" />
              </div>
              {dueRangeInvalid && <p id={dueErrorId} role="alert" className="text-sm text-destructive-ink">到期日的起始日期不能晚于结束日期。</p>}
            </div>
          )}

          <div className="space-y-1">
            <Label className="text-xs font-medium text-muted-foreground">{labels.amountLabel}</Label>
            <div className="flex items-center gap-2">
              <Input type="number" min="0" step="0.01" aria-label={`${labels.amountLabel}（最小值）`} placeholder="最小金额" className="h-9 flex-1"
                value={v.minAmount} onChange={(e: React.ChangeEvent<HTMLInputElement>) => set('minAmount', e.target.value)} />
              <span className="text-muted-foreground">至</span>
              <Input type="number" min="0" step="0.01" aria-label={`${labels.amountLabel}（最大值）`} placeholder="最大金额" className="h-9 flex-1"
                value={v.maxAmount} onChange={(e: React.ChangeEvent<HTMLInputElement>) => set('maxAmount', e.target.value)} />
            </div>
          </div>
        </div>

    </QueryDialog>

    {/* 往来方选择器：选中后把名称写进 partyName（账款按 party_name 快照筛，不需要 id） */}
    {canFindParty && partyFinderOpen && (partyType === 1 ? (
      <SupplierFinder open={partyFinderOpen} onClose={() => setPartyFinderOpen(false)}
        onConfirm={r => set('partyName', r.name)} />
    ) : (
      <CustomerFinder open={partyFinderOpen} onClose={() => setPartyFinderOpen(false)}
        onConfirm={r => set('partyName', r.name)} />
    ))}
    </>
  )
}
