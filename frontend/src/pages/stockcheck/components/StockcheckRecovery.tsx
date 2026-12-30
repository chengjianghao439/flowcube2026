import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { OrderFact, OrderFacts } from '@/components/shared/OrderFacts'
import { formatDisplayDateTime } from '@/lib/dateTime'
import type { useCreateCheck } from '@/hooks/useStockCheck'
import type { PendingCheck } from '@/lib/stockcheckCreate'
import { formatErrorMessage } from '@/utils/displayFormatters'

export type IssueAction = ReturnType<typeof useCreateCheck>
interface Props {
  create: IssueAction
  record: PendingCheck
  warehouse: string
  onClose?: () => void
}

function label({ body }: PendingCheck) {
  if (body.scopeType === 'abc') return `${body.scopeValue} 类 · ${body.productIds!.length} 个商品`
  if (body.scopeType === 'location') return `按库位 · ${body.locationIds!.length} 个库位`
  return '全盘'
}

export function StockcheckRecovery({ create, record, warehouse, onClose }: Props) {
  const [checking, setChecking] = useState<'query' | 'retry' | null>(null)
  const [error, setError] = useState('')
  const time = formatDisplayDateTime(new Date(record.createdAt).toISOString())
  async function handle(action: 'query' | 'retry') {
    if (checking || create.isPending) return
    setChecking(action)
    setError('')
    try {
      const result = await create[action](record)
      if (result) onClose?.()
    } catch (e) {
      setError(formatErrorMessage(e instanceof Error ? e.message : e, '暂时无法确认下发结果，请稍后再查'))
    } finally { setChecking(null) }
  }
  const retry = create.canRetry(record) || checking === 'retry'
  const actions = <>
    <Button type="button" size="sm" variant={retry || !onClose ? 'outline' : 'default'} disabled={create.isPending} onClick={() => void handle('query')}>
      {checking === 'query' ? '正在查询…' : '查询下发结果'}
    </Button>
    {retry && <Button type="button" size="sm" disabled={create.isPending} onClick={() => void handle('retry')}>
      {checking === 'retry' ? '正在核对…' : '按原内容重试'}
    </Button>}
  </>
  const message = error || create.messageFor(record)
  if (!onClose) return <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-sm">
    <div className="min-w-0 space-y-1">
      <p className="font-medium text-warning-ink">{warehouse} · 下发结果待确认</p>
      <p className="text-xs text-muted-foreground">{label(record)} · {time}</p>
      {message && <p role="status" className="text-xs">{message}</p>}
    </div>
    <div className="flex flex-wrap gap-2">{actions}</div>
  </div>
  return <>
    <DialogHeader description="请先查询原单，避免重复下发。关闭后仍可在盘点列表核对。">
      <DialogTitle>下发结果待确认</DialogTitle>
    </DialogHeader>
    <div className="fc-form-dialog-body space-y-3">
      <OrderFacts>
        <OrderFact label="仓库" className="xl:col-span-3">{warehouse}</OrderFact>
        <OrderFact label="盘点方式" className="xl:col-span-3">{label(record)}</OrderFact>
        <OrderFact label="下发时间" className="sm:col-span-2 xl:col-span-6">{time}</OrderFact>
        {record.body.remark && <OrderFact label="备注" className="sm:col-span-2 xl:col-span-6">{record.body.remark}</OrderFact>}
      </OrderFacts>
      {message && <p role="status" className="text-sm text-warning-ink">{message}</p>}
    </div>
    <DialogFooter>
      <Button type="button" size="sm" variant="outline" disabled={create.isPending} onClick={onClose}>稍后核对</Button>
      {actions}
    </DialogFooter>
  </>
}
