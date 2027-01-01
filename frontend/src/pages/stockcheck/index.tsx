import TableActionsMenu from '@/components/shared/TableActionsMenu'
import { useEffect, useRef, useState } from 'react'
import { createRequestKey } from '@/lib/requestKey'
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
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { STATUS_TONE, STATUS_OPTIONS } from './status'
import { useCheckList, useCreateCheck } from '@/hooks/useStockCheck'
import { useWarehousesActive } from '@/hooks/useWarehouses'
import StockcheckCreateDialog from './components/StockcheckCreateDialog'
import { StockcheckRecovery } from './components/StockcheckRecovery'
import CheckDetailDialog from './components/CheckDetailDialog'
import { formatDisplayDateTime } from '@/lib/dateTime'
import type { StockCheck } from '@/types/stockcheck'
import type { TableColumn } from '@/types'

export default function StockCheckPage() {
  // 2026-09-17 验收修复（G-10）：新建盘点按钮按权限渲染
  const { can } = usePermission()
  const [filters, setFilters] = useState(EMPTY_KEYWORD_STATUS)
  const [queryOpen, setQueryOpen] = useState(false)
  const { keyword, status } = filters
  const [createOpen, setCreateOpen] = useState(false)
  const [detailId, setDetailId] = useState<number|null>(() => {
    if (typeof window === 'undefined') return null
    const hashQuery = window.location.hash.includes('?') ? window.location.hash.split('?')[1] : ''
    const raw = Number(new URLSearchParams(hashQuery || window.location.search).get('openId'))
    return Number.isInteger(raw) && raw > 0 ? raw : null
  })
  useEffect(() => {
    if (typeof window === 'undefined') return
    const syncOpenId = () => {
      const hashQuery = window.location.hash.includes('?') ? window.location.hash.split('?')[1] : ''
      const raw = Number(new URLSearchParams(hashQuery || window.location.search).get('openId'))
      if (Number.isInteger(raw) && raw > 0) setDetailId(raw)
    }
    window.addEventListener('hashchange', syncOpenId)
    return () => window.removeEventListener('hashchange', syncOpenId)
  }, [])
  const createRequestKeyRef = useRef<string>(createRequestKey('stockcheck.create'))

  const { data, isLoading, isFetching, error, refetch } = useCheckList({ page: 1, pageSize: 20, keyword, ...(status !== '' && { status: Number(status) }) })
  const total = data?.pagination?.total ?? 0
  const { data: warehouses } = useWarehousesActive()
  const create = useCreateCheck(createRequestKeyRef, warehouses)
  const issued = create.confirmed
  const canIssue = can(PERMISSIONS.STOCKCHECK_CREATE)
  const warehouseNames = new Map(warehouses?.map(wh => [wh.id, wh.name]))
  function openCreate() {
    createRequestKeyRef.current = createRequestKey('stockcheck.create')
    setCreateOpen(true)
  }

  const columns: TableColumn<StockCheck>[] = [
    { key:'checkNo', title:'盘点单号', width:160, render:(v)=><span className="text-doc-code">{String(v)}</span> },
    { key:'warehouseName', title:'仓库', width:140 },
    { key:'checkType', title:'类型', width:160, render:(_,row)=>{ const r=row as StockCheck; const label = r.sourceType==='shortage_review' ? '异常转入抽盘' : r.scopeType==='location' ? `按库位${r.scopeValue?`·${r.scopeValue}`:''}` : r.checkType===2 ? `分批盘点${r.scopeValue?`·${r.scopeValue}`:''}` : '全盘'; return <SoftStatusLabel label={label} tone={r.sourceType==='shortage_review' ? 'warning' : 'info'} /> } },
    { key:'status', title:'状态', width:90, render:(v,row)=><SoftStatusLabel label={(row as StockCheck).statusName} tone={STATUS_TONE[v as number] ?? 'draft'} /> },
    { key:'operatorName', title:'经办人', width:100 },
    { key:'createdAt', title:'创建时间', width:160, render:(v)=><span className="tabular-nums">{formatDisplayDateTime(v)}</span> },
    { key:'id', title:'操作', width:128, minWidth:128, render:(_,row)=>(
      <TableActionsMenu primaryVariant="outline" primaryLabel={(row as StockCheck).status === 0 ? '审查/下发' : '查看详情'} rowLabel={row.checkNo} onPrimaryClick={() => setDetailId(row.id)} items={[]} />
    )}
  ]

  return (
    <div className="space-y-4">
      <PageHeader title="库存盘点"
        description={<>
          {!error && !isLoading && data?.truncated && <span role="status">已读取 {data.list.length.toLocaleString()} / 总匹配 {total.toLocaleString()} 单，请缩小查询范围。 </span>}
          {issued ? <span role="status">已确认下发盘点单 <button type="button" className="text-doc-code text-primary underline underline-offset-2"
            aria-label={'查看盘点单 ' + issued.checkNo} onClick={() => setDetailId(issued.id)}>{issued.checkNo}</button>。</span>
            : '下发盘点任务，查看仓库人员在 PDA 上提交的实盘结果。'}
        </>}
        actions={<>
          <Button variant="outline" onClick={() => downloadExport('/export/stockcheck', { ...(keyword && { keyword }), ...(status && { status }) }).catch(e => toast.error((e as Error).message))}>导出</Button>
          <Button variant="outline" onClick={() => setQueryOpen(true)}>查询</Button>
          {canIssue ? <Button disabled={create.isPending} onClick={openCreate}>新建盘点</Button> : undefined}
        </>} />

      {!createOpen && create.pending?.map(record => <StockcheckRecovery key={record.requestKey} create={create} record={record}
        warehouse={warehouseNames.get(record.body.warehouseId) ?? '原仓库'} />)}
      <KeywordStatusFilters title="盘点单" dialogId="stockcheck-query" placeholder="搜索单号/仓库…"
        options={STATUS_OPTIONS} value={filters} onChange={setFilters} open={queryOpen} onClose={() => setQueryOpen(false)} />
      {error ? <QueryErrorState error={error} onRetry={()=>void refetch()} />
        : <DataTable fluid columnStorageKey="stockcheck" scrollLabel="库存盘点表格" virtualized preserveFocus retainFocusedRow={detailId !== null} columns={columns} data={data?.list||[]} loading={isLoading} isFetching={isFetching} />}
      {!error && !isLoading && data && !data.truncated && <ListSummary total={total} unit="单" />}

      {createOpen && canIssue && <StockcheckCreateDialog key={create.ownerVersion} create={create} warehouses={warehouses ?? []} onClose={() => setCreateOpen(false)} />}
      <CheckDetailDialog open={!!detailId} onClose={()=>setDetailId(null)} checkId={detailId} />
    </div>
  )
}
