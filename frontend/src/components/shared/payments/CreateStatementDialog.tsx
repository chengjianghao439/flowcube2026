import { useEffect, useId, useMemo, useState } from 'react'
import { money } from '@/lib/format'
import { useQuery, useMutation } from '@tanstack/react-query'
import { useActiveWorkspaceTab } from '@/hooks/useActiveWorkspaceTab'
import { useFinderReadContext } from '@/hooks/useFinderReadContext'
import { AppDialog } from '@/components/shared/AppDialog'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { SupplierFinder } from '@/components/finder/SupplierFinder'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { DatePicker } from '@/components/shared/DatePicker'
import { createStatementApi, getStatementCandidatesApi } from '@/api/payments'
import { getRelativeDateRange } from '@/lib/dateRange'
import { toast } from '@/lib/toast'
import { formatDisplayDate } from '@/lib/dateTime'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'


interface Props {
  open: boolean
  onClose: () => void
  /** 1=供应商对账（应付）2=客户对账（应收） */
  type: 1 | 2
  /** 生成成功后由调用方刷新列表并关闭 */
  onCreated: () => void
}

/**
 * 新建对账单：选往来方 + 期间 → 勾选待对账的月结账款 → 生成对账单。
 *
 * 候选账款可能几十笔，故用可拖拽的 AppDialog 工作区弹窗，候选区占满剩余高度自行滚动
 * （2026-09-18 弹窗重构，原先内联在 StatementPanel.tsx 里）。
 */
export function CreateStatementDialog({ open, onClose, type, onCreated }: Props) {
  const partyInputId = useId()
  const { can } = usePermission()
  const canExecute = can(PERMISSIONS.PAYMENT_EXECUTE)
  const canFindSupplier = type === 1 && canExecute && can(PERMISSIONS.SUPPLIER_VIEW)
  const active = useActiveWorkspaceTab()
  const partyLabel = type === 1 ? '供应商' : '客户'
  const recent30d = getRelativeDateRange(30)
  const [partyId, setPartyId] = useState<number>()
  const [partyName, setPartyName] = useState('')
  const [finderOpen, setFinderOpen] = useState(false)
  const supplierRead = useFinderReadContext(canFindSupplier, open && active && finderOpen, PERMISSIONS.SUPPLIER_VIEW, 'statement-supplier')
  const [startDate, setStartDate] = useState(recent30d.startDate)
  const [endDate, setEndDate] = useState(recent30d.endDate)
  const [applied, setApplied] = useState<{ partyId?:number; partyName:string; startDate:string; endDate:string } | null>(null)
  const [picked, setPicked] = useState<Set<number>>(new Set())
  const [remark, setRemark] = useState('')

  // 依赖刻意只认 open：recent30d 是 getRelativeDateRange(30) 每次渲染新建的对象，
  // 整体入依赖会在用户选好往来单位/日期后于填写途中被反复重置。
  useEffect(() => {
    setFinderOpen(false)
    if (!open) return
    setPartyId(undefined); setPartyName(''); setStartDate(recent30d.startDate); setEndDate(recent30d.endDate)
    setApplied(null); setPicked(new Set()); setRemark('')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  const { data: candidates, isFetching, isError, error, refetch } = useQuery({
    queryKey: ['statement-candidates', type, applied],
    queryFn: () => getStatementCandidatesApi({ type, ...(applied!.partyId && { partyId: applied!.partyId }), partyName: applied!.partyName, startDate: applied!.startDate, endDate: applied!.endDate }),
    enabled: active && open && !!applied,
  })

  // 必须 useMemo：`candidates ?? []` 每次渲染都是新数组引用，会让下面依赖 list 的
  // useMemo 每次都重算（等于没缓存）
  const list = useMemo(() => candidates ?? [], [candidates])
  const pickedTotal = useMemo(
    () => list.filter(x => picked.has(x.id)).reduce((s, x) => s + x.totalAmount, 0),
    [list, picked],
  )

  const validPicked = useMemo(() =>
    [...picked].filter(id => Number.isSafeInteger(id) && id > 0 && list.some(item => item.id === id)),
    [picked, list],
  )

  const mut = useMutation({
    mutationFn: () => {
      if (!can(PERMISSIONS.PAYMENT_EXECUTE)) throw new Error('没有创建对账单权限')
      return createStatementApi({
        type, ...(applied!.partyId && { partyId: applied!.partyId }), partyName: applied!.partyName, periodStart: applied!.startDate, periodEnd: applied!.endDate,
        recordIds: validPicked, remark: remark || undefined,
      })
    },
    onSuccess: (res) => { toast.success(`对账单 ${res.statementNo} 已生成`); onCreated() },
  })

  function updatePartyName(name: string, id?: number) {
    setPartyId(id)
    if (name.trim() !== partyName.trim() || partyId !== id) {
      setApplied(null)
      setPicked(new Set())
    }
    setPartyName(name)
  }

  return (
    <>
    <AppDialog formDialog descriptionInHeader
      description={!applied ? <>填写{partyLabel}与期间后点「查待对账账款」</> : isError ? '请重新读取待对账账款。' : isFetching ? <span role="status">加载中…</span> : !list.length ? '该期间内没有未对账的月结账款' : '选择往来方、账期与本次对账的账款。'}
      open={open}
      onOpenChange={v => { if (!v) onClose() }}
      dialogId="payment-statement-create"
      title="新建对账单"
      defaultWidth={1120}
      defaultHeight={700}
      minWidth={880}
      minHeight={520}
      footer={
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={onClose}>取消</Button>
          {canExecute && <Button disabled={!validPicked.length || isError || isFetching || mut.isPending} onClick={() => mut.mutate()}>
            {mut.isPending ? '生成中…' : `生成对账单（${validPicked.length} 笔 / ${money(pickedTotal)}）`}
          </Button>}
        </div>
      }
    >
      <div className="flex h-full flex-col gap-4">
        <div className="grid grid-cols-1 items-start gap-4 sm:grid-cols-[minmax(0,2fr)_repeat(2,minmax(160px,1fr))]">
          <div className="space-y-1">
            <Label htmlFor={partyInputId}>{partyLabel} *</Label>
            <div className="flex items-center gap-2">
              <Input id={partyInputId} className="min-w-0 flex-1" aria-describedby={`${partyInputId}-hint`} value={partyName}
                onChange={e => updatePartyName(e.target.value)} placeholder={`输入${partyLabel}名称`} />
              {!canFindSupplier && <Input type="number" min={1} aria-label={partyLabel + '编号'} className="w-28" value={partyId || ''}
                placeholder="编号（选填）" onChange={e => updatePartyName(partyName, Number(e.target.value) || undefined)} />}
              {canFindSupplier && <Button type="button" variant="outline" onClick={() => setFinderOpen(true)}>选择供应商</Button>}
            </div>
            <p id={`${partyInputId}-hint`} className="text-helper">按账款记录上的完整名称匹配。重名时请逐笔核对单号。</p>
          </div>
          <div className="space-y-1"><Label htmlFor={`${partyInputId}-start`}>期间起</Label><DatePicker id={`${partyInputId}-start`} value={startDate} onChange={setStartDate} max={endDate} /></div>
          <div className="space-y-1"><Label htmlFor={`${partyInputId}-end`}>期间止</Label><DatePicker id={`${partyInputId}-end`} value={endDate} onChange={setEndDate} min={startDate} /></div>
        </div>
        <Button
          size="sm"
          className="w-32"
          disabled={!partyName.trim()}
          onClick={() => { setPicked(new Set()); setApplied({ partyId, partyName: partyName.trim(), startDate, endDate }) }}
        >
          查待对账账款
        </Button>

        <div className="flex min-h-0 flex-1 flex-col rounded-lg border border-border">
          <div className="flex items-center justify-between border-b bg-muted/40 px-3 py-2 text-sm">
            <span className="font-medium">待对账账款{applied && !isError && !isFetching ? `（${list.length} 笔）` : ''}</span>
            <div className="flex items-center gap-3 text-xs">
              <span className="text-muted-foreground">已选 {validPicked.length} 笔 · 合计 <span className="tabular-nums font-medium text-foreground">{money(pickedTotal)}</span></span>
              <Button size="sm" variant="outline" disabled={!list.length || isError || isFetching}
                onClick={() => setPicked(validPicked.length === list.length ? new Set() : new Set(list.map(x => x.id)))}>
                {validPicked.length === list.length && list.length > 0 ? '取消全选' : '全选'}
              </Button>
            </div>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto">
            {isError ? <QueryErrorState error={error} title="候选账款读取失败" compact onRetry={() => void refetch()} /> : list.map(it => (
              <label key={it.id} className="flex cursor-pointer items-center gap-3 border-b px-3 py-2 last:border-b-0 hover:bg-muted/30">
                <input
                  type="checkbox" className="accent-primary"
                  disabled={isFetching}
                  checked={picked.has(it.id)}
                  onChange={e => setPicked(prev => {
                    const next = new Set(prev)
                    if (e.target.checked) next.add(it.id); else next.delete(it.id)
                    return next
                  })}
                />
                <span className="text-doc-code flex-1">{it.orderNo}
                  {it.partyId === null && <span className="ml-2 text-warning-ink">历史归属待核</span>}
                  {it.partyName && it.partyName !== applied?.partyName && <span className="ml-2 text-muted-foreground">原名 {it.partyName}</span>}
                </span>
                <span className="text-xs text-muted-foreground">
                  {it.dueDate ? `到期 ${formatDisplayDate(it.dueDate)}` : ''}
                </span>
                <span className="tabular-nums text-sm font-medium">{money(it.totalAmount)}</span>
                {it.paidAmount > 0 && <span className="text-xs text-success-ink">已{type === 1 ? '付' : '收'} {money(it.paidAmount)}</span>}
              </label>
            ))}
          </div>
        </div>

        <div className="space-y-1">
          <Label htmlFor={`${partyInputId}-remark`}>备注</Label>
          <Input id={`${partyInputId}-remark`} value={remark} onChange={(e: React.ChangeEvent<HTMLInputElement>) => setRemark(e.target.value)} placeholder="选填" />
        </div>
      </div>
    </AppDialog>
    {canFindSupplier && open && active && finderOpen && <SupplierFinder open compact context={supplierRead}
      dialogId="statement-supplier-finder"
      onClose={() => { supplierRead?.cancel(); setFinderOpen(false) }}
      onConfirm={supplier => { updatePartyName(supplier.name, supplier.id); setFinderOpen(false) }} />}
    </>
  )
}
