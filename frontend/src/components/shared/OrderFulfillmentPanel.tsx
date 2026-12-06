import { Textarea } from '@/components/ui/textarea'
/** 采购到货安排及收货、调拨事项跟进。 */
import { explainFulfillmentAction, fulfillmentDocumentPath } from '@/lib/fulfillmentAction'
import { usePermission } from '@/hooks/usePermission'
import { useId, useRef, useState } from 'react'
import { DatePicker } from './DatePicker'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { getFulfillment, runFulfillmentCommand, type FulfillmentType, type FulfillmentCommand, type FulfillmentIssue } from '@/api/fulfillment'
import { rebindExpectedPurchaseApi } from '@/api/sale'
import { getPurchaseListApi } from '@/api/purchase'
import { PERMISSIONS } from '@/lib/permission-codes'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { createRequestKey } from '@/lib/requestKey'
import { useActiveWorkspaceTab } from '@/hooks/useActiveWorkspaceTab'
import { formatDisplayDateTime } from '@/lib/dateTime'
import { toast } from '@/lib/toast'
import { SectionCard } from './SectionCard'
import { SoftStatusLabel } from './StatusBadge'
import DataTable from './DataTable'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'

import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Label } from '@/components/ui/label'
const statusNames = { open: '待处理', processing: '处理中', resolved: '已处理' }
export function OrderFulfillmentPanel({ type, id }: {
  type: FulfillmentType; id: number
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
  const [processingDaysInput, setProcessingDaysInput] = useState('')
  const [reason, setReason] = useState('')
  const [showResolved, setShowResolved] = useState(false)
  const [rebindTarget, setRebindTarget] = useState<{
    fromPurchaseOrderId: number; fromOrderNo: string; productId: number; productName: string; warehouseId: number; boundQty: number; unit: string
  } | null>(null)
  const [rebindToPoId, setRebindToPoId] = useState('')
  const [rebindQty, setRebindQty] = useState('')
  const [rebindCandidates, setRebindCandidates] = useState<{ id: number; orderNo: string; supplierName: string; expectedDate?: string }[]>([])
  const [rebindLoading, setRebindLoading] = useState(false)
  const rebindEpoch = useRef(0)
  const rebindReqRef = useRef<{ signature: string; key: string }>({ signature: '', key: '' })
  const parsedRebindQty = rebindQty.trim() ? Number(rebindQty) : NaN
  const rebindQtyError = !rebindTarget
    ? null
    : (!Number.isFinite(parsedRebindQty) || parsedRebindQty <= 0)
      ? '请输入大于 0 的改绑数量'
      : parsedRebindQty > rebindTarget.boundQty + 1e-6
        ? `改绑数量不能超过当前绑定量 ${rebindTarget.boundQty}`
        : null
  const rebindMutation = useMutation({
    mutationFn: async () => {
      if (!rebindTarget || !rebindToPoId) throw new Error('请选择目标采购单')
      if (rebindQtyError) throw new Error(rebindQtyError)
      const payload = {
        fromPurchaseOrderId: rebindTarget.fromPurchaseOrderId,
        toPurchaseOrderId: Number(rebindToPoId),
        productId: rebindTarget.productId,
        warehouseId: rebindTarget.warehouseId,
        qty: parsedRebindQty,
      }
      const sig = JSON.stringify({ id, payload })
      if (sig !== rebindReqRef.current.signature) {
        rebindReqRef.current = { signature: sig, key: createRequestKey('sale-rebind') }
      }
      return rebindExpectedPurchaseApi(id, payload, rebindReqRef.current.key)
    },
    onSuccess: (res) => {
      rebindReqRef.current = { signature: '', key: '' }
      toast.success(`已改绑 ${res.movedQty}：${res.fromOrderNo} → ${res.toOrderNo}`)
      setRebindTarget(null)
      for (const key of ['fulfillment', 'sale', 'purchase', 'document-activity']) void qc.invalidateQueries({ queryKey: [key] })
    },
    onError: (err: Error) => toast.error(err.message),
  })
  async function openRebind(target: NonNullable<typeof rebindTarget>) {
    const epoch = ++rebindEpoch.current
    setRebindTarget(target)
    setRebindToPoId('')
    setRebindQty(String(target.boundQty))
    setRebindCandidates([])
    setRebindLoading(true)
    try {
      const res = await getPurchaseListApi({ status: 2, productId: target.productId, warehouseId: target.warehouseId, page: 1, pageSize: 100 })
      if (rebindEpoch.current !== epoch) return
      setRebindCandidates((res.list || []).filter(po => Number(po.id) !== target.fromPurchaseOrderId))
    } catch {
      if (rebindEpoch.current === epoch) setRebindCandidates([])
    } finally {
      if (rebindEpoch.current === epoch) setRebindLoading(false)
    }
  }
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
  function openDate() {
    setDate(type === 'sale' ? (head?.promisedDate || '') : (data.expectedDate || ''))
    setProcessingDaysInput(head?.processingDays != null ? String(head.processingDays) : '')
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
    {type === 'sale' && data.delivery && <SectionCard title="销售交期承诺与供货来源" compact actions={data.canManage && <Button size="sm" variant="outline" onClick={openDate}>维护承诺交期</Button>}>
      <div className="flex flex-wrap gap-x-8 gap-y-2 text-sm">
        <span>承诺发货日：<strong>{head?.promisedDate || '未设置'}</strong></span>
        <span>预计首批可发：<strong>{data.delivery.firstDate || '待确认'}</strong></span>
        <span>预计全部可发：<strong>{data.delivery.allDate || '待确认'}</strong></span>
      </div>
      {dateEditor && <form className="mt-4 space-y-3 border-t pt-3" onSubmit={e => {
        e.preventDefault()
        const pd = processingDaysInput.trim() === '' ? null : Number(processingDaysInput)
        mutation.mutate({ action: 'dates', itemId: 0, date: date || null, processingDays: pd != null && Number.isInteger(pd) && pd >= 0 ? pd : null, reason })
      }}>
        <p className="text-sm font-medium">维护销售整单承诺发货日期</p>
        <div className="flex flex-wrap items-end gap-3">
          <label className="space-y-1 text-sm"><span className="block">承诺发货日期</span><DatePicker value={date} onChange={setDate} /></label>
          <label className="w-32 space-y-1 text-sm"><span className="block">仓库处理天数</span><Input type="number" min="0" step="1" placeholder="默认1天" value={processingDaysInput} onChange={e => setProcessingDaysInput(e.target.value)} /></label>
          <label className="min-w-60 flex-1 space-y-1 text-sm"><span className="block">变更原因</span><Input required maxLength={500} value={reason} onChange={e => setReason(e.target.value)} /></label>
        </div>
        <div className="flex gap-2"><Button type="submit" disabled={mutation.isPending}>保存</Button><Button variant="ghost" type="button" onClick={() => setDateEditor(false)}>取消</Button></div>
      </form>}
      <div className="mt-4">
        <DataTable isFetching={query.isFetching} rowKey="id" columns={[
          { key: 'productName', title: '商品', render: (_, r) => <div><span className="mr-1.5 font-mono text-xs text-muted-foreground">{r.productCode}</span>{r.productName}</div> },
          { key: 'warehouseName', title: '发货仓' },
          { key: 'remaining', title: '待发', align: 'right', render: (_, r) => <span className="tabular-nums">{r.remaining} {r.unit}</span> },
          { key: 'physical', title: '现货 / 在途 / 缺口', align: 'right', render: (_, r) => (
            <span className="tabular-nums text-xs">
              现货 {r.physical} · 在途 {r.boundQty}{r.shortage > 0 ? <strong className="ml-1 text-destructive-ink">缺 {r.shortage}</strong> : null}
            </span>
          ) },
          { key: 'sources', title: '关联采购来源', render: (_, r) => (
            <div className="space-y-1 text-xs">
              {r.sources.length ? r.sources.map((s, idx) => (
                <div key={idx} className="flex flex-wrap items-center gap-1.5">
                  {s.orderId ? <a className="font-mono text-primary underline" href={`#/purchase/${s.orderId}`}>{s.orderNo}</a> : <span>{s.orderNo}</span>}
                  <span className="text-muted-foreground">({s.quantity}{r.unit} · {s.stage}{s.date ? ` · 预计 ${s.date}` : ''})</span>
                  {s.bound && s.orderId && can(PERMISSIONS.SALE_ORDER_RESERVE) && can(PERMISSIONS.PURCHASE_ORDER_VIEW) && (
                    <button type="button" className="text-primary underline underline-offset-2" onClick={() => void openRebind({
                      fromPurchaseOrderId: s.orderId!, fromOrderNo: s.orderNo,
                      productId: r.productId, productName: r.productName, warehouseId: r.warehouseId, boundQty: s.quantity, unit: r.unit,
                    })}>改绑</button>
                  )}
                </div>
              )) : <span className="text-muted-foreground">{r.state}</span>}
            </div>
          ) },
          { key: 'allDate', title: '预计全部可发', render: (_, r) => (
            <span className={r.delayed ? 'font-medium text-destructive-ink tabular-nums' : 'tabular-nums'}>
              {r.allDate || '待确认'}{r.delayed ? '（有延期风险）' : ''}
            </span>
          ) },
        ]} data={data.delivery.items} />
      </div>
    </SectionCard>}
    {type === 'purchase' && <SectionCard title="采购到货时间与相关销售订单" compact actions={data.canManage && <Button size="sm" variant="outline" onClick={openDate}>修改到货日期</Button>}>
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
      <div className="mt-4"><p className="mb-2 text-sm font-medium">正在等待这批采购的销售订单</p>
        {data.impacts.length ? <DataTable isFetching={query.isFetching} columns={[
          { key: 'orderNo', title: '销售单号', render: (_, r) => <a className="rounded-sm text-primary underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" href={`#/sale/${r.saleId}`}>{r.orderNo}</a> },
          { key: 'productCode', title: '商品编码' }, { key: 'productName', title: '商品名称' },
          { key: 'quantity', title: '等待到货数量', align: 'right', render: (v, r) => <span className="tabular-nums">{String(v)} {r.unit}</span> },
          { key: 'promisedDate', title: '客户承诺交期', render: (v, r) => {
            const pDate = (v as string | null) || null
            const breached = Boolean(pDate && r.expectedDate && r.expectedDate > pDate)
            return <span className={breached ? 'font-medium text-destructive-ink tabular-nums' : 'tabular-nums'}>{pDate || '未设置'}{breached ? '（将违约）' : ''}</span>
          } },
        ]} data={data.impacts.map((r, i) => ({ ...r, id: i }))} rowKey="id" /> : <p className="text-sm text-muted-foreground">当前没有你可查看的销售订单关联这批采购。</p>}
      </div>
    </SectionCard>}
    {type === 'inbound' && !!data.waitingSales?.length && <SectionCard title={`等待本批货上架的销售订单（${data.waitingSales.length}）`} compact>
      <DataTable isFetching={query.isFetching} rowKey="saleId" columns={[
        { key: 'orderNo', title: '销售单号', render: (_, r) => <a className="rounded-sm text-primary underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" href={`#/sale/${r.saleId}`}>{r.orderNo}</a> },
        { key: 'customerName', title: '客户' },
        { key: 'relation', title: '关联方式', render: v => <SoftStatusLabel label={v === 'bound' ? '已绑定在途' : '同仓待补占'} tone={v === 'bound' ? 'active' : 'warning'} /> },
        { key: 'waitingQty', title: '等待数量', align: 'right', render: v => <span className="tabular-nums">{String(v)}</span> },
        { key: 'promisedDate', title: '承诺交期', render: v => <span className="tabular-nums">{(v as string | null) || '未设置'}</span> },
      ]} data={data.waitingSales} />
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
    <Dialog open={!!rebindTarget} onOpenChange={open => { if (!open && !rebindMutation.isPending) setRebindTarget(null) }}>
      <DialogContent className="fc-form-dialog sm:max-w-md">
        <DialogHeader description="在不释放客户预占的前提下，将本单在途采购绑定原子迁移至另一张同仓已提交采购单。">
          <DialogTitle>改绑在途采购 · {rebindTarget?.productName}</DialogTitle>
        </DialogHeader>
        <div className="fc-form-dialog-body space-y-3 text-sm">
          <div>原采购单：<strong className="font-mono">{rebindTarget?.fromOrderNo}</strong>（当前绑定 {rebindTarget?.boundQty} {rebindTarget?.unit}）</div>
          <div className="space-y-1.5">
            <Label>目标采购单 *</Label>
            {rebindLoading ? <p className="text-xs text-muted-foreground">正在查询同仓可用采购单…</p>
              : rebindCandidates.length ? (
                <Select value={rebindToPoId} onValueChange={setRebindToPoId}>
                  <SelectTrigger className="h-9"><SelectValue placeholder="请选择目标采购单" /></SelectTrigger>
                  <SelectContent>
                    {rebindCandidates.map(po => (
                      <SelectItem key={po.id} value={String(po.id)}>{po.orderNo} · {po.supplierName}{po.expectedDate ? `（预计 ${po.expectedDate}）` : ''}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              ) : <p className="text-xs text-warning-ink">同仓暂无其它已提交采购单包含该商品，请先新建并提交采购单后再改绑。</p>}
          </div>
          <div className="space-y-1.5">
            <Label>改绑数量（{rebindTarget?.unit}）</Label>
            <Input type="number" step="0.01" min="0.01" max={rebindTarget?.boundQty} value={rebindQty} onChange={e => setRebindQty(e.target.value)} />
            {rebindQtyError && <p role="alert" className="text-xs text-destructive-ink">{rebindQtyError}</p>}
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" disabled={rebindMutation.isPending} onClick={() => setRebindTarget(null)}>取消</Button>
          <Button disabled={rebindMutation.isPending || !rebindToPoId || !!rebindQtyError} onClick={() => rebindMutation.mutate()}>
            {rebindMutation.isPending ? '改绑中…' : '确认改绑'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </div>
}
