import { Textarea } from '@/components/ui/textarea'
/** 采购到货安排及收货、调拨事项跟进。 */
import { explainFulfillmentAction, fulfillmentDocumentPath } from '@/lib/fulfillmentAction'
import { usePermission } from '@/hooks/usePermission'
import { useId, useRef, useState } from 'react'
import { DatePicker } from './DatePicker'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { getFulfillment, runFulfillmentCommand, type FulfillmentType, type FulfillmentCommand, type FulfillmentIssue } from '@/api/fulfillment'
import { createRequestKey } from '@/lib/requestKey'
import { useActiveWorkspaceTab } from '@/hooks/useActiveWorkspaceTab'
import { formatDisplayDate, formatDisplayDateTime } from '@/lib/dateTime'
import { qty } from '@/lib/format'
import { ProductIdentitySummary } from './ProductIdentitySummary'
import { toast } from '@/lib/toast'
import { SectionCard } from './SectionCard'
import { SoftStatusLabel } from './StatusBadge'
import DataTable from './DataTable'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'

import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Label } from '@/components/ui/label'
const statusNames = { open: '待处理', processing: '处理中', resolved: '已处理' }
export function OrderFulfillmentPanel({ type, id, shipDate, orderStatus, saleActions }: {
  type: FulfillmentType; id: number; shipDate?: string | null; orderStatus?: number; saleActions?: React.ReactNode
}) {
  const active = useActiveWorkspaceTab()
  const fieldId = useId()
  const { can } = usePermission()
  const panel = useRef<HTMLDivElement>(null)
  const [locationNote, setLocationNote] = useState('')
  const qc = useQueryClient()
  const query = useQuery({
    queryKey: ['fulfillment', type, id],
    queryFn: ({ signal }) => getFulfillment(type, id, signal),
    enabled: active, staleTime: 0, refetchOnMount: 'always', refetchInterval: active ? 30_000 : false,
  })
  const request = useRef({ signature: '', key: '' })
  const [editing, setEditing] = useState<FulfillmentIssue | null>(null)
  const [operation, setOperation] = useState<'assign' | 'progress' | 'resolve' | 'reopen'>('progress')
  const [owner, setOwner] = useState('')
  const [due, setDue] = useState('')
  const [result, setResult] = useState('')
  const [newIssue, setNewIssue] = useState(false)
  const [title, setTitle] = useState('')
  const [dateEditor, setDateEditor] = useState(false)
  const [date, setDate] = useState('')
  const [reason, setReason] = useState('')
  const [showResolved, setShowResolved] = useState(false)
  const mutation = useMutation({
    mutationFn: async (command: FulfillmentCommand) => {
      const signature = JSON.stringify({ type, id, command })
      if (signature !== request.current.signature) request.current = { signature, key: createRequestKey('fulfillment') }
      return runFulfillmentCommand(type, id, command, request.current.key)
    },
    onSuccess: () => {
      request.current = { signature: '', key: '' }
      setEditing(null); setNewIssue(false); setDateEditor(false)
      for (const key of ['fulfillment', 'document-activity', 'role-workbench', 'sale', 'purchase']) void qc.invalidateQueries({ queryKey: [key] })
      toast.success('已保存')
    },
    onError: (error: Error) => toast.error(error.message),
  })
  if (query.isPending) return <p role="status" className="p-4 text-sm text-muted-foreground">正在加载订单进度和待处理问题…</p>
  if (query.isError) return <div role="alert" className="p-4 text-sm"><p className="text-destructive-ink">{query.error.message}</p><p className="mt-1 text-muted-foreground">已填写的进展和日期保留；重新读取后继续。</p><Button className="mt-3" variant="outline" onClick={() => query.refetch()}>重新加载订单进度</Button></div>
  const data = query.data
  const head = data.commitments.find(c => c.itemId === 0)
  const issues = data.issues.filter(i => showResolved || i.status !== 'resolved')

  // 销售单「供需与交期」：精简为发货日期 + 各商品库存与占库一览，不展示卡点与复杂承诺表单。
  if (type === 'sale') {
    const items = data.delivery?.items ?? []
    const displayShipDate = shipDate || data.delivery?.shipDate || head?.promisedDate || null
    const isOrderShipped = orderStatus === 4
    const isOrderCancelled = orderStatus === 5
    const rows = items.map(item => {
      const ordered = item.orderedQty ?? item.remaining
      const reserved = item.reservedQty ?? Math.max(0, ordered - item.shortage)
      const unreserved = item.unreservedQty ?? Math.max(0, ordered - reserved)
      const stockQty = item.stockQty ?? item.physical
      const availableQty = item.availableQty ?? item.physical
      const stateLabel = isOrderCancelled
        ? { label: '已取消', tone: 'danger' as const }
        : isOrderShipped || item.remaining <= 0
          ? { label: '已发完', tone: 'success' as const }
          : unreserved <= 0
            ? { label: '已占齐', tone: 'success' as const }
            : reserved > 0
              ? { label: '部分占用', tone: 'warning' as const }
              : { label: '未占用', tone: 'draft' as const }
      return { ...item, ordered, reserved, unreserved, stockQty, availableQty, stateLabel }
    })
    const reservedFullCount = rows.filter(r => r.unreserved <= 0 && !isOrderCancelled).length
    const unreservedCount = rows.filter(r => r.unreserved > 0).length
    return (
      <div ref={panel} className="space-y-3" id="order-fulfillment">
        <SectionCard title="发货日期与库存占用" compact noPadding actions={saleActions}>
          <div className="flex flex-wrap items-center gap-x-8 gap-y-2 border-b border-border/60 px-4 py-2.5 text-sm">
            <span>
              <span className="text-muted-foreground">发货日期：</span>
              <strong className="tabular-nums">{displayShipDate ? formatDisplayDate(displayShipDate) : '未设置'}</strong>
            </span>
            <span className="text-muted-foreground tabular-nums">
              共 {rows.length} 项 · 已占齐 <strong className="text-foreground">{reservedFullCount}</strong> 项
              {unreservedCount > 0 ? <> · 待占用 <strong className="text-warning-ink">{unreservedCount}</strong> 项</> : null}
            </span>
          </div>
          <div className="[&>.desktop-table]:rounded-none [&>.desktop-table]:border-0 [&>.desktop-table]:shadow-none">
            <DataTable
              isFetching={query.isFetching}
              rowKey="id"
              emptyText="暂无商品明细"
              columns={[
                {
                  key: 'productName',
                  title: '商品信息',
                  width: 300,
                  render: (_, r) => (
                    <ProductIdentitySummary
                      product={{
                        code: r.productCode,
                        name: r.productName,
                        spec: r.spec,
                        color: r.color,
                        articleNumber: r.articleNumber,
                      }}
                    />
                  ),
                },
                {
                  key: 'warehouseName',
                  title: '发货仓库',
                  width: 128,
                  render: (_, r) => <span>{r.warehouseName || '—'}</span>,
                },
                {
                  key: 'ordered',
                  title: '订单数量',
                  width: 112,
                  align: 'right',
                  render: (_, r) => <span className="tabular-nums">{qty(r.ordered)} {r.unit}</span>,
                },
                {
                  key: 'stockQty',
                  title: '库存总数',
                  width: 124,
                  align: 'right',
                  render: (_, r) => (
                    <div className="tabular-nums">
                      <div>{qty(r.stockQty)} {r.unit}</div>
                      {(r.expectedQty ?? 0) > 0 && <div className="text-xs text-muted-foreground">采购在途 {qty(r.expectedQty ?? 0)}</div>}
                    </div>
                  ),
                },
                {
                  key: 'availableQty',
                  title: '可用数量',
                  width: 152,
                  align: 'right',
                  render: (_, r) => {
                    const expectedAvailable = r.expectedAvailable ?? 0
                    const physicalAvailable = r.physicalAvailable ?? Math.max(0, r.availableQty - expectedAvailable)
                    const eta = r.earliestExpectedDate ? formatDisplayDate(r.earliestExpectedDate).slice(5, 10) : null
                    return (
                      <div className="tabular-nums">
                        <div>{qty(physicalAvailable)} {r.unit}</div>
                        {expectedAvailable > 0 && (
                          <div className="text-xs text-muted-foreground">
                            + 在途可占 {qty(expectedAvailable)}{eta ? `（预计 ${eta}）` : ''}
                          </div>
                        )}
                      </div>
                    )
                  },
                },
                {
                  key: 'reserved',
                  title: '占用库存数量',
                  width: 140,
                  align: 'right',
                  render: (_, r) => (
                    <div className="tabular-nums">
                      <span className={r.reserved > 0 ? 'font-medium text-foreground' : 'text-muted-foreground'}>
                        {qty(r.reserved)} {r.unit}
                      </span>
                      {r.boundQty > 0 && (
                        <div className="text-xs text-muted-foreground">
                          含采购在途 {qty(r.boundQty)}{r.boundExpectedDate ? `（预计 ${formatDisplayDate(r.boundExpectedDate).slice(5, 10)}）` : ''}
                        </div>
                      )}
                    </div>
                  ),
                },
                {
                  key: 'stateLabel',
                  title: '状态',
                  width: 96,
                  render: (_, r) => <SoftStatusLabel label={r.stateLabel.label} tone={r.stateLabel.tone} />,
                },
              ]}
              data={rows}
            />
          </div>
        </SectionCard>
      </div>
    )
  }
  function openDate() {
    setDate(data.expectedDate || '')
    setReason('')
    setDateEditor(true)
  }
  function openIssue(issue: FulfillmentIssue) {
    setEditing(issue); setResult(''); setDue(issue.due_at ? formatDisplayDateTime(issue.due_at).slice(0, 10) : '')
    setOwner(issue.owner_id == null ? '' : String(issue.owner_id)); setOperation(issue.status === 'resolved' ? 'reopen' : 'progress')
  }
  async function locateIssue(issue: FulfillmentIssue) {
    const latest = await query.refetch()
    if (latest.isError || !latest.data) return
    const current = latest.data.issues.find(row => row.id === issue.id)
    if (!current || current.status === 'resolved') { setLocationNote('已重新读取，原事项已不再待处理。请查看最新安排。'); return }
    panel.current?.scrollIntoView?.({ block: 'start' })
    setLocationNote('已重新读取当前事项，请核对最新结果。')
  }
  return <div ref={panel} className="space-y-3" id="order-fulfillment">
    {locationNote && <p role="status" className="text-sm text-muted-foreground">{locationNote}</p>}
    {type === 'purchase' && <SectionCard title="采购到货时间与相关销售订单" compact noPadding actions={data.canManage && <Button size="sm" variant="outline" onClick={openDate}>修改到货日期</Button>}>
      <div className="border-b border-border/60 px-4 py-3">
        <div className="flex flex-wrap gap-x-8 gap-y-2 text-sm">
          <span>预计到货日期：<strong>{data.expectedDate || '待确认'}</strong></span>
          {head?.originalDate && <span>首次记录日期：{head.originalDate}</span>}
        </div>
        {dateEditor && <form className="mt-4 space-y-3 border-t pt-3" onSubmit={e => { e.preventDefault(); mutation.mutate({ action: 'dates', itemId: 0, date: date || null, processingDays: null, reason }) }}>
          <p className="text-sm font-medium">修改采购到货日期</p>
          <div className="flex flex-wrap items-end gap-3">
            <label className="space-y-1 text-sm"><span className="block">预计到货日期</span><DatePicker value={date} onChange={setDate} /></label>
            <label className="min-w-64 flex-1 space-y-1 text-sm"><span className="block">变更原因</span><Input required maxLength={500} value={reason} onChange={e => setReason(e.target.value)} /></label>
          </div>
          <div className="flex gap-2"><Button type="submit" disabled={mutation.isPending}>保存</Button><Button variant="ghost" type="button" onClick={() => setDateEditor(false)}>取消</Button></div>
        </form>}
      </div>
      <div>
        <p className="border-b border-border/60 px-4 py-2 text-xs font-medium text-muted-foreground">正在等待这批采购的销售订单</p>
        {data.impacts.length ? <div className="[&>.desktop-table]:rounded-none [&>.desktop-table]:border-0 [&>.desktop-table]:shadow-none"><DataTable isFetching={query.isFetching} columns={[
          { key: 'orderNo', title: '销售单号', render: (_, r) => <a className="rounded-sm text-primary underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" href={`#/sale/${r.saleId}`}>{r.orderNo}</a> },
          { key: 'productCode', title: '商品编码' }, { key: 'productName', title: '商品名称' },
          { key: 'quantity', title: '等待到货数量', align: 'right', render: (v, r) => <span className="tabular-nums">{String(v)} {r.unit}</span> },
          { key: 'promisedDate', title: '客户承诺交期', render: (v, r) => {
            const pDate = (v as string | null) || null
            const breached = Boolean(pDate && r.expectedDate && r.expectedDate > pDate)
            return <span className={breached ? 'font-medium text-destructive-ink tabular-nums' : 'tabular-nums'}>{pDate || '未设置'}{breached ? '（将违约）' : ''}</span>
          } },
        ]} data={data.impacts.map((r, i) => ({ ...r, id: i }))} rowKey="id" /></div> : <p className="px-4 py-4 text-sm text-muted-foreground">当前没有你可查看的销售订单关联这批采购。</p>}
      </div>
    </SectionCard>}
    {type === 'inbound' && !!data.waitingSales?.length && <SectionCard title={`等待本批货上架的销售订单（${data.waitingSales.length}）`} compact noPadding>
      <div className="[&>.desktop-table]:rounded-none [&>.desktop-table]:border-0 [&>.desktop-table]:shadow-none">
        <DataTable isFetching={query.isFetching} rowKey="saleId" columns={[
          { key: 'orderNo', title: '销售单号', render: (_, r) => <a className="rounded-sm text-primary underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" href={`#/sale/${r.saleId}`}>{r.orderNo}</a> },
          { key: 'customerName', title: '客户' },
          { key: 'relation', title: '关联方式', render: v => <SoftStatusLabel label={v === 'bound' ? '已绑定在途' : '同仓待补占'} tone={v === 'bound' ? 'active' : 'warning'} /> },
          { key: 'waitingQty', title: '等待数量', align: 'right', render: v => <span className="tabular-nums">{String(v)}</span> },
          { key: 'promisedDate', title: '承诺交期', render: v => <span className="tabular-nums">{(v as string | null) || '未设置'}</span> },
        ]} data={data.waitingSales} />
      </div>
    </SectionCard>}
    <SectionCard title="卡点与待办" compact actions={<div className="flex gap-2">{(showResolved || data.issues.some(issue => issue.status === 'resolved')) && <Button size="sm" variant="ghost" onClick={() => setShowResolved(v => !v)}>{showResolved ? '只看未处理' : '显示已处理'}</Button>}{data.canManage && <><Button size="sm" variant="outline" disabled={mutation.isPending} onClick={() => mutation.mutate({ action: 'sync' })}>重新检测</Button><Button size="sm" variant="outline" onClick={() => { setNewIssue(true); setTitle(''); setResult(''); setDue(''); setOwner('') }}>添加卡点</Button></>}</div>}>
      {!issues.length && <p className="text-sm text-muted-foreground">{data.detectedCount > 0 ? `检测到 ${data.detectedCount} 条卡点，点「重新检测」写入。` : showResolved ? '暂无记录' : '当前没有卡点'}</p>}
      <div className="divide-y">{issues.map(issue => <div key={issue.id} className="flex flex-wrap items-start justify-between gap-3 py-3 text-sm">
        <div className="min-w-64 flex-1"><div className="flex flex-wrap items-center gap-2"><strong>{issue.title}</strong><SoftStatusLabel label={statusNames[issue.status]} tone={issue.status === 'resolved' ? 'success' : issue.status === 'processing' ? 'active' : 'warning'} />{(issue.overdue || issue.dueSoon) && <span className={issue.overdue ? 'text-xs font-medium text-destructive-ink' : 'text-xs font-medium text-warning-ink'}>{issue.overdue ? '已超时' : '即将到期'}</span>}</div>
          <p className="mt-1 whitespace-pre-wrap">{issue.reason}</p><p className="mt-1 text-xs text-muted-foreground">负责人：{issue.ownerName || '待认领'} · 期限：{issue.due_at ? formatDisplayDateTime(issue.due_at) : '未设置'} · {issue.source === 'auto' ? '系统检测' : '人工登记'}</p>
          {issue.result && <p className="mt-1">处理结果：{issue.result}</p>}
        </div>
        <div className="flex flex-wrap items-center gap-2">{(() => {
          if (issue.document_type !== type || issue.document_id !== id) return null
          const action = explainFulfillmentAction(issue, can)
          return <div>{action.path === fulfillmentDocumentPath(issue)
            ? <Button size="sm" variant="outline" disabled={query.isFetching || query.isPaused} onClick={() => void locateIssue(issue)}>{action.label}</Button>
            : action.path && (query.isFetching || query.isPaused
              ? <span role="status" className="text-muted-foreground">{action.label}：{query.isPaused ? '网络已暂停，等待恢复后重新读取事项。' : '正在重新读取事项，稍后再交接。'}</span>
              : <a className="rounded-sm text-primary underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" href={`#${action.path}`}>{action.label}</a>)}
            {action.note && <p className="mt-1 text-xs text-muted-foreground">{action.note}</p>}</div>
        })()}{data.canManage && <>{!issue.owner_id && issue.status !== 'resolved' && <Button size="sm" variant="outline" disabled={mutation.isPending} onClick={() => mutation.mutate({ action: 'issue', issueId: issue.id, version: issue.version, operation: 'claim' })}>认领</Button>}<Button size="sm" variant="outline" onClick={() => openIssue(issue)}>{issue.status === 'resolved' ? '重新跟进' : '处理'}</Button></>}</div>
      </div>)}</div>
      {(newIssue || editing) && <form className="mt-3 space-y-3 border-t pt-3" onSubmit={e => { e.preventDefault();
        if (newIssue) mutation.mutate({ action: 'create', title, reason: result, ownerId: owner ? Number(owner) : undefined, dueDate: due || null })
        else if (editing) mutation.mutate({ action: 'issue', issueId: editing.id, version: editing.version, operation, ownerId: owner ? Number(owner) : null, result, dueDate: due || null })
      }}>
        <p className="text-sm font-medium">{newIssue ? '添加问题' : editing?.title}</p>
        {newIssue ? <div className="space-y-1.5">
          <Label htmlFor={`${fieldId}-title`}>问题名称</Label>
          <Input id={`${fieldId}-title`} required maxLength={100} value={title} onChange={e => setTitle(e.target.value)} />
        </div> : <div className="space-y-1.5">
          <Label htmlFor={`${fieldId}-operation`}>如何处理</Label>
          <Select value={operation} onValueChange={value => setOperation(value as typeof operation)}>
            <SelectTrigger id={`${fieldId}-operation`} className="h-9"><SelectValue /></SelectTrigger>
            <SelectContent>
              {editing?.status === 'resolved' ? <SelectItem value="reopen">重新跟进</SelectItem> : <>
                <SelectItem value="progress">记录进展 / 修改期限</SelectItem>
                <SelectItem value="assign">更换负责人</SelectItem>
                <SelectItem value="resolve" disabled={editing?.conditionActive}>标记为已处理{editing?.conditionActive ? '（问题仍存在，暂不能结束）' : ''}</SelectItem>
              </>}
            </SelectContent>
          </Select>
        </div>}
        <div className="grid max-w-xl gap-3 sm:grid-cols-2">
          {(newIssue || operation === 'assign') && <div className="space-y-1.5">
            <Label htmlFor={`${fieldId}-owner`}>负责人</Label>
            <Select value={owner || '__unassigned__'} onValueChange={value => setOwner(value === '__unassigned__' ? '' : value)}>
              <SelectTrigger id={`${fieldId}-owner`} className="h-9"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="__unassigned__">{newIssue ? '默认交给订单负责人' : '待认领'}</SelectItem>
                {data.owners.map(o => <SelectItem key={o.id} value={String(o.id)}>{o.name}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>}
          <div className="space-y-1.5">
            <Label htmlFor={`${fieldId}-due`}>处理截止日期</Label>
            <DatePicker id={`${fieldId}-due`} value={due} onChange={setDue} className="h-9" />
          </div>
        </div>
        <label className="block text-sm">{newIssue ? '遇到了什么问题' : '处理进展 / 结果'}<Textarea required maxLength={500} className="mt-1 block min-h-20" value={result} onChange={e => setResult(e.target.value)} /></label>
        <div className="flex gap-2"><Button type="submit" disabled={mutation.isPending}>保存</Button><Button type="button" variant="ghost" onClick={() => { setNewIssue(false); setEditing(null) }}>取消</Button></div>
      </form>}
    </SectionCard>
  </div>
}
