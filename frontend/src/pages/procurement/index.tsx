import TableActionsMenu from '@/components/shared/TableActionsMenu'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { createRequestKey, withRequestKeyHeaders } from '@/lib/requestKey'
import { RecordIdentity } from '@/components/shared/RecordIdentity'
import { useId, useState, useRef } from 'react'
import { useNavigate } from 'react-router-dom'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import PageHeader from '@/components/shared/PageHeader'
import DataTable from '@/components/shared/DataTable'
import ListSummary from '@/components/shared/ListSummary'
import { KeywordQueryDialog, KeywordQueryChips } from '@/components/shared/KeywordQueryDialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { toast } from '@/lib/toast'
import { formatDisplayDateTime } from '@/lib/dateTime'
import { WarehouseSelect } from '@/components/shared/WarehouseSelect'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import { listPlansApi, generatePlanApi } from '@/api/procurement'
import type { ProcurementPlan } from '@/types/procurement'
import type { StatusTone } from '@/lib/statusTone'
import type { TableColumn } from '@/types'

const STATUS_TONE: Record<number, StatusTone> = { 1: 'draft', 2: 'active', 3: 'success', 4: 'danger' }

export default function ProcurementPlanListPage() {
  const navigate = useNavigate()
  const qc = useQueryClient()
  const requestKey = useRef(createRequestKey('procurement-plan'))
  const { can } = usePermission()
  const canManage = can(PERMISSIONS.PROCUREMENT_PLAN_MANAGE)
  const fieldId = useId()
  const [keyword, setKeyword] = useState('')
  const [queryOpen, setQueryOpen] = useState(false)
  const [genOpen, setGenOpen] = useState(false)
  const [win, setWin] = useState(30)
  const [horizon, setHorizon] = useState(30)
  const [method, setMethod] = useState<'sma' | 'wma'>('sma')
  const [whId, setWhId] = useState('0')
  const [name, setName] = useState('')

  const { data, isLoading, isError, error, refetch, isFetching } = useQuery({
    queryKey: ['procurement-plans', keyword],
    queryFn: () => listPlansApi({ pageSize: 200, keyword }),
  })

  const generate = useMutation({
    mutationFn: () => generatePlanApi({ window: win, horizon, warehouseId: whId === '0' ? null : Number(whId), name: name.trim() || null, forecastMethod: method }, { skipGlobalError: true, headers: withRequestKeyHeaders(requestKey.current) }),
    onSuccess: (r) => {
      requestKey.current = createRequestKey('procurement-plan')
      toast.success(`已生成采购计划 ${r!.code}（${r!.itemCount} 行）`)
      setGenOpen(false); setName('')
      qc.invalidateQueries({ queryKey: ['procurement-plans'] })
      navigate(`/procurement/${r!.id}`)
    },
    onError: (e: unknown) => toast.error((e as { message?: string })?.message || '生成失败'),
  })

  const columns: TableColumn<ProcurementPlan>[] = [
    { key: 'code', title: '采购计划 / 编号', width: 220, render: (_, plan) => (
      <RecordIdentity title={plan.name || '采购计划'} code={
        <button type="button" className="max-w-full whitespace-normal [overflow-wrap:anywhere] rounded text-left font-medium text-primary hover:underline focus-visible:outline focus-visible:outline-ring"
          onClick={() => navigate(`/procurement/${plan.id}`)}>{plan.code}</button>
      } />
    ) },
    { key: 'status', title: '状态', width: 102, render: (_, r) => <SoftStatusLabel label={r.statusName} tone={STATUS_TONE[r.status] ?? 'draft'} /> },
    { key: 'itemCount', title: '建议行数', width: 100, noWrap: true, align: 'right', render: v => <span className="tabular-nums">{Number(v)}</span> },
    { key: 'forecastWindow', title: '预测窗口', width: 100, align: 'right', render: v => <span className="tabular-nums">{Number(v)} 天</span> },
    { key: 'horizonDays', title: '覆盖周期', width: 100, align: 'right', render: v => <span className="tabular-nums">{Number(v)} 天</span> },
    { key: 'operatorName', title: '生成人', width: 100 },
    { key: 'createdAt', title: '生成时间', width: 150, noWrap: true, render: v => <span className="tabular-nums">{formatDisplayDateTime(String(v))}</span> },
    { key: 'id', title: '操作', width: 90, render: (_, r) => <TableActionsMenu primaryVariant="outline" primaryLabel="查看" rowLabel={r.code} onPrimaryClick={() => navigate(`/procurement/${r.id}`)} items={[]} /> },
  ]

  return (
    <div className="space-y-4">
      <PageHeader
        title="采购计划"
        description={!isError && !isLoading && data?.truncated ? <span role="status">已读取 {data.list.length.toLocaleString()} / 总匹配 {data.pagination.total.toLocaleString()} 单，请缩小查询范围。</span> : '按未发销售、历史预测与现有供给生成采购计划，核对包装、交期和覆盖后转为采购单草稿。'}
        actions={<div className="flex flex-wrap gap-2"><Button variant="outline" onClick={() => setQueryOpen(true)}>查询</Button>
            <Button variant="outline" disabled={isFetching} onClick={() => void refetch()}>{isFetching ? '刷新中…' : '立即刷新'}</Button>{canManage && <Button onClick={() => setGenOpen(true)}>生成计划</Button>}</div>}
      />

      <KeywordQueryDialog open={queryOpen} dialogId="procurement-query" title="查询采购计划" initial={keyword} label="关键字" placeholder="搜索计划编号/名称…"
        onClose={() => setQueryOpen(false)} onApply={setKeyword} />
      <KeywordQueryChips keyword={keyword} onClear={() => setKeyword('')} />
      {isError ? <QueryErrorState error={error} onRetry={() => void refetch()} title="采购计划加载失败" />
        : <DataTable fluid columnStorageKey="procurement-plans" virtualized preserveFocus columns={columns} data={data?.list ?? []} loading={isLoading} isFetching={isFetching} scrollLabel="采购计划表格" />}
      {!isError && !isLoading && data && !data.truncated && <ListSummary total={data.pagination.total} unit="单" />}

      <Dialog open={genOpen} onOpenChange={v => { if (!v && !generate.isPending) setGenOpen(false) }}>
        <DialogContent className="fc-form-dialog sm:max-w-2xl">
          <DialogHeader description="只统计在库现货与在途采购；未发销售（含未占库订单）会优先消耗预测需求；已有计划和采购草稿会先行抵扣，避免重复采购。"><DialogTitle>生成采购计划</DialogTitle></DialogHeader>
          <div className="fc-form-dialog-body space-y-4">
            <div className="space-y-4 py-2">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label htmlFor={`${fieldId}-win`}>预测窗口（天）</Label>
                  <Input id={`${fieldId}-win`} type="number" value={win} onChange={(e) => setWin(Number(e.target.value) || 30)} className="h-10 text-right tabular-nums" />
                  <p className="text-xs text-muted-foreground">用最近 N 天出库算日均</p>
                </div>
                <div className="space-y-1">
                  <Label htmlFor={`${fieldId}-horizon`}>覆盖周期（天）</Label>
                  <Input id={`${fieldId}-horizon`} type="number" value={horizon} onChange={(e) => setHorizon(Number(e.target.value) || 30)} className="h-10 text-right tabular-nums" />
                  <p className="text-xs text-muted-foreground">计划覆盖未来多少天的需求</p>
                </div>
              </div>
              <div className="space-y-1">
                <Label htmlFor={`${fieldId}-method`}>预测方法</Label>
                <Select value={method} onValueChange={(v) => setMethod(v as 'sma' | 'wma')}>
                  <SelectTrigger id={`${fieldId}-method`} className="h-9 w-full"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="sma">简单移动平均（SMA）</SelectItem>
                    <SelectItem value="wma">加权移动平均（WMA，近期权重更高）</SelectItem>
                  </SelectContent>
                </Select>
                <p className="text-xs text-muted-foreground">WMA 对近期出库趋势更敏感，适合销量波动大的商品</p>
              </div>
              <div className="space-y-1">
                <Label htmlFor={`${fieldId}-warehouse`}>仓库范围</Label>
                <WarehouseSelect
                  id={`${fieldId}-warehouse`}
                  value={whId === '0' ? null : Number(whId)}
                  onChange={id => setWhId(id == null ? '0' : String(id))}
                  allowClear
                  clearLabel="全部仓库（我的数据权限内）"
                  className="h-9 w-full"
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor={`${fieldId}-name`}>计划名称（可选）</Label>
                <Input id={`${fieldId}-name`} value={name} onChange={(e) => setName(e.target.value)} placeholder="默认按生成时间" className="h-10" />
              </div>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setGenOpen(false)} disabled={generate.isPending}>取消</Button>
            <Button loading={generate.isPending} onClick={() => generate.mutate()} disabled={generate.isPending}>{generate.isPending ? '生成中…' : '生成'}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
