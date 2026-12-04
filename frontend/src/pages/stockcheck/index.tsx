import TableActionsMenu from '@/components/shared/TableActionsMenu'
import { useId, useRef, useState } from 'react'
import { createRequestKey } from '@/lib/requestKey'
import { OrderFieldError } from '@/components/shared/OrderFieldError'
import { focusOrderEntryField } from '@/lib/orderEntryNavigation'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import { toast } from '@/lib/toast'
import { downloadExport } from '@/lib/exportDownload'
import PageHeader from '@/components/shared/PageHeader'
import DataTable from '@/components/shared/DataTable'
import ListSummary from '@/components/shared/ListSummary'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { KeywordStatusFilters } from '@/components/shared/KeywordStatusFilters'
import { EMPTY_KEYWORD_STATUS } from '@/components/shared/keywordStatus'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import type { StatusTone } from '@/lib/statusTone'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { useCheckList, useCreateCheck } from '@/hooks/useStockCheck'
import { getCycleCandidatesApi, recomputeAbcApi } from '@/api/stockcheck'
import { useWarehousesActive } from '@/hooks/useWarehouses'
import { WarehouseSelect } from '@/components/shared/WarehouseSelect'
import CheckDetailDialog from './components/CheckDetailDialog'
import { formatDisplayDateTime } from '@/lib/dateTime'
import type { StockCheck } from '@/types/stockcheck'
import type { TableColumn } from '@/types'

const STATUS_TONE: Record<number, StatusTone> = { 1:'active', 2:'success', 3:'danger' }

const STATUS_OPTIONS = [
  { value: '', label: '全部盘点单' },
  { value: '1', label: '进行中' },
  { value: '2', label: '已完成' },
  { value: '3', label: '已取消' },
]

export default function StockCheckPage() {
  // 2026-09-17 验收修复（G-10）：新建盘点按钮按权限渲染
  const { can } = usePermission()
  const createFormId = useId()
  const [filters, setFilters] = useState(EMPTY_KEYWORD_STATUS)
  const [queryOpen, setQueryOpen] = useState(false)
  const { keyword, status } = filters
  const [createOpen, setCreateOpen] = useState(false)
  const [detailId, setDetailId] = useState<number|null>(null)
  const [whId, setWhId] = useState('')
  const [remark, setRemark] = useState('')
  const [checkType, setCheckType] = useState<'1'|'2'>('1')
  const [abcClass, setAbcClass] = useState<'A'|'B'|'C'>('A')
  const [createLocked, setCreateLocked] = useState(false)
  const [recomputingAbc, setRecomputingAbc] = useState(false)
  const [validationAttempted, setValidationAttempted] = useState(false)
  const createRequestKeyRef = useRef<string>(createRequestKey('stockcheck.create'))

  const { data, isLoading, isFetching, error, refetch } = useCheckList({ page: 1, pageSize: 20, keyword, ...(status && { status: Number(status) }) })
  const total = data?.pagination?.total ?? 0
  const { data: warehouses } = useWarehousesActive()
  const create = useCreateCheck(createRequestKeyRef)
  const selectedWarehouse = warehouses?.find(warehouse => String(warehouse.id) === whId)
  const warehouseError = validationAttempted && !selectedWarehouse ? '请选择仓库' : ''

  function showCreate(open: boolean) {
    if (!open && (create.isPending || createLocked)) return
    setCreateOpen(open)
    if (open) createRequestKeyRef.current = createRequestKey('stockcheck.create')
    else setValidationAttempted(false)
  }

  const columns: TableColumn<StockCheck>[] = [
    { key:'checkNo', title:'盘点单号', width:160, render:(v)=><span className="text-doc-code">{String(v)}</span> },
    { key:'warehouseName', title:'仓库', width:140 },
    { key:'checkType', title:'类型', width:120, render:(_,row)=>{ const r=row as StockCheck; return <SoftStatusLabel label={r.checkType===2?`分批盘点${r.scopeValue?`·${r.scopeValue}`:''}`:'全盘'} tone="info" /> } },
    { key:'status', title:'状态', width:90, render:(v,row)=><SoftStatusLabel label={(row as StockCheck).statusName} tone={STATUS_TONE[v as number] ?? 'draft'} /> },
    { key:'operatorName', title:'经办人', width:100 },
    { key:'createdAt', title:'创建时间', width:160, render:(v)=><span className="tabular-nums">{formatDisplayDateTime(v)}</span> },
    { key:'id', title:'操作', width:128, minWidth:128, render:(_,row)=>(
      <TableActionsMenu primaryVariant="outline" primaryLabel="查看/填写" rowLabel={row.checkNo} onPrimaryClick={() => setDetailId(row.id)} items={[]} />
    )}
  ]

  const handleCreate = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    if (createLocked || create.isPending) return
    const wh = selectedWarehouse
    setValidationAttempted(true)
    if (!wh) { focusOrderEntryField(e.currentTarget, 'warehouse'); return }
    try {
      setCreateLocked(true)
      if (checkType === '2') {
        const cand = await getCycleCandidatesApi({ warehouseId: wh.id, scopeType: 'abc', scopeValue: abcClass })
        if (!cand || !cand.productIds.length) { toast.warning(`${abcClass} 类当前没有到期未盘的商品（可先重算分档，或改用全盘）`); return }
        await create.mutateAsync({ warehouseId:wh.id, warehouseName:wh.name, remark:remark||undefined, checkType:2, scopeType:'abc', scopeValue:abcClass, productIds:cand.productIds })
      } else {
        await create.mutateAsync({ warehouseId:wh.id, warehouseName:wh.name, remark:remark||undefined })
      }
      createRequestKeyRef.current = createRequestKey('stockcheck.create')
      showCreate(false); setWhId(''); setRemark(''); setCheckType('1')
    } finally {
      setCreateLocked(false)
    }
  }

  return (
    <div className="space-y-4">
      <PageHeader title="库存盘点"
        description={!error && !isLoading && data?.truncated ? <><span role="status">已读取 {data.list.length.toLocaleString()} / 总匹配 {total.toLocaleString()} 单，请缩小查询范围。</span> 创建盘点单并填写实盘数量，提交后自动调整库存。</> : '创建盘点单并填写实盘数量，提交后自动调整库存。'}  actions={<>
          <Button variant="outline" onClick={() => downloadExport('/export/stockcheck', { ...(keyword && { keyword }), ...(status && { status }) }).catch(e => toast.error((e as Error).message))}>导出</Button>
          <Button variant="outline" onClick={() => setQueryOpen(true)}>查询</Button>
          {can(PERMISSIONS.STOCKCHECK_CREATE) ? <Button onClick={()=>setCreateOpen(true)}>新建盘点</Button> : undefined}
        </>} />

      <KeywordStatusFilters title="盘点单" dialogId="stockcheck-query" placeholder="搜索单号/仓库…"
        options={STATUS_OPTIONS} value={filters} onChange={setFilters} open={queryOpen} onClose={() => setQueryOpen(false)} />
      {error ? <QueryErrorState error={error} onRetry={()=>void refetch()} />
        : <DataTable fluid columnStorageKey="stockcheck" scrollLabel="库存盘点表格" virtualized preserveFocus retainFocusedRow={detailId !== null} columns={columns} data={data?.list||[]} loading={isLoading} isFetching={isFetching} />}
      {!error && !isLoading && data && !data.truncated && <ListSummary total={total} unit="单" />}

      <Dialog open={createOpen} onOpenChange={showCreate}>
        <DialogContent className="fc-form-dialog sm:max-w-2xl">
          <DialogHeader description={<>{checkType==='2'?'分批盘点：只拉该档位到期未盘的商品（不停机）':'全盘：拉该仓库所有有库存的商品'}作为盘点明细</>}><DialogTitle>新建盘点单</DialogTitle></DialogHeader>
          <form id={createFormId} onSubmit={handleCreate} className="fc-form-dialog-body desktop-entry-controls space-y-4">
            <div className="space-y-1" data-entry-field="warehouse">
              <Label htmlFor={`${createFormId}-warehouse`}>选择仓库 <span aria-hidden="true">*</span></Label>
              <WarehouseSelect
                id={`${createFormId}-warehouse`}
                aria-required="true"
                aria-invalid={!!warehouseError}
                aria-describedby={warehouseError ? `${createFormId}-warehouse-error` : undefined}
                className="h-9 w-full"
                allowClear
                clearLabel="请选择"
                placeholder="请选择"
                value={whId ? Number(whId) : null}
                onChange={id => setWhId(id == null ? '' : String(id))}
              />
              <OrderFieldError id={`${createFormId}-warehouse-error`}>{warehouseError}</OrderFieldError>
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${createFormId}-method`}>盘点方式</Label>
              <Select value={checkType} onValueChange={v => setCheckType(v as '1'|'2')}>
                <SelectTrigger id={`${createFormId}-method`} className="h-9 w-full"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="1">全盘（盘全仓所有有货商品）</SelectItem>
                  <SelectItem value="2">分批盘点（按档位，不停机）</SelectItem>
                </SelectContent>
              </Select>
            </div>
            {checkType==='2' && (
              <div className="space-y-1">
                <div className="flex items-center justify-between">
                  <Label htmlFor={`${createFormId}-abc`}>档位</Label>
                  <Button type="button" size="sm" variant="ghost" className="h-7 text-xs" loading={recomputingAbc} disabled={!whId || recomputingAbc || create.isPending || createLocked} onClick={async () => {
                    const w = warehouses?.find(x=>String(x.id)===whId); if(!w){ toast.warning('请先选仓库'); return }
                    try { setRecomputingAbc(true); const r = await recomputeAbcApi({ warehouseId: w.id }); toast.success(`已重算 ${r!.classified} 个商品的分档`) } catch { toast.error('重算失败') } finally { setRecomputingAbc(false) }
                  }}>{recomputingAbc ? '重算中…' : '重算本仓分档'}</Button>
                </div>
                <Select value={abcClass} onValueChange={v => setAbcClass(v as 'A'|'B'|'C')}>
                  <SelectTrigger id={`${createFormId}-abc`} aria-describedby={`${createFormId}-abc-help`} className="h-9 w-full"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="A">A 类（高周转，盘点更频繁）</SelectItem>
                    <SelectItem value="B">B 类（中周转）</SelectItem>
                    <SelectItem value="C">C 类（低周转，盘点频率低）</SelectItem>
                  </SelectContent>
                </Select>
                <p id={`${createFormId}-abc-help`} className="text-xs text-muted-foreground">只盘该类到期未盘的商品。首次分批盘点前请先「重算本仓分档」。</p>
              </div>
            )}
            <div className="space-y-1">
              <Label htmlFor={`${createFormId}-remark`}>备注</Label>
              <Input id={`${createFormId}-remark`} value={remark} onChange={(e: React.ChangeEvent<HTMLInputElement>)=>setRemark(e.target.value)} />
            </div>
          </form>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={()=>showCreate(false)} disabled={create.isPending || createLocked}>取消</Button>
            <Button type="submit" form={createFormId} disabled={create.isPending || createLocked}>{create.isPending || createLocked?'创建中…':'创建盘点'}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <CheckDetailDialog open={!!detailId} onClose={()=>setDetailId(null)} checkId={detailId} />
    </div>
  )
}
