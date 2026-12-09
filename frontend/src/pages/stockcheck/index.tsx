import TableActionsMenu from '@/components/shared/TableActionsMenu'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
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
import { getLocationsApi } from '@/api/locations'
import { useWarehousesActive } from '@/hooks/useWarehouses'
import { WarehouseSelect } from '@/components/shared/WarehouseSelect'
import CheckDetailDialog from './components/CheckDetailDialog'
import { formatDisplayDateTime } from '@/lib/dateTime'
import type { StockCheck } from '@/types/stockcheck'
import type { Location } from '@/types/locations'
import type { TableColumn } from '@/types'

const STATUS_TONE: Record<number, StatusTone> = { 0:'draft', 1:'active', 2:'success', 3:'danger' }

const STATUS_OPTIONS = [
  { value: '', label: '全部盘点单' },
  { value: '0', label: '草稿' },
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
  const [whId, setWhId] = useState('')
  const [remark, setRemark] = useState('')
  const [checkMode, setCheckMode] = useState<'full'|'abc'|'location'>('full')
  const [abcClass, setAbcClass] = useState<'A'|'B'|'C'>('A')
  const [selectedLocationIds, setSelectedLocationIds] = useState<number[]>([])
  const [locationKeyword, setLocationKeyword] = useState('')
  const [createLocked, setCreateLocked] = useState(false)
  const [recomputingAbc, setRecomputingAbc] = useState(false)
  const [validationAttempted, setValidationAttempted] = useState(false)
  const createRequestKeyRef = useRef<string>(createRequestKey('stockcheck.create'))

  const { data, isLoading, isFetching, error, refetch } = useCheckList({ page: 1, pageSize: 20, keyword, ...(status !== '' && { status: Number(status) }) })
  const total = data?.pagination?.total ?? 0
  const { data: warehouses } = useWarehousesActive()
  const create = useCreateCheck(createRequestKeyRef)
  const selectedWarehouse = warehouses?.find(warehouse => String(warehouse.id) === whId)
  const warehouseError = validationAttempted && !selectedWarehouse ? '请选择仓库' : ''

  const [warehouseLocations, setWarehouseLocations] = useState<Location[]>([])
  const [locationsLoading, setLocationsLoading] = useState(false)
  useEffect(() => {
    if (!createOpen || checkMode !== 'location' || !whId) {
      setWarehouseLocations([])
      setLocationsLoading(false)
      return
    }
    let cancelled = false
    setLocationsLoading(true)
    void getLocationsApi({ warehouseId: Number(whId), page: 1, pageSize: 200 })
      .then((res) => {
        if (!cancelled) setWarehouseLocations((res?.list ?? []).filter((l) => l.status === 1))
      })
      .catch(() => {
        if (!cancelled) setWarehouseLocations([])
      })
      .finally(() => {
        if (!cancelled) setLocationsLoading(false)
      })
    return () => { cancelled = true }
  }, [createOpen, checkMode, whId])
  const filteredLocations = useMemo(() => {
    const q = locationKeyword.trim().toLowerCase()
    if (!q) return warehouseLocations
    return warehouseLocations.filter((l) =>
      l.code.toLowerCase().includes(q) || (l.zone ?? '').toLowerCase().includes(q),
    )
  }, [locationKeyword, warehouseLocations])
  const locationError = validationAttempted && checkMode === 'location' && selectedLocationIds.length === 0 ? '请至少选择一个库位' : ''

  function showCreate(open: boolean) {
    if (!open && (create.isPending || createLocked)) return
    setCreateOpen(open)
    if (open) createRequestKeyRef.current = createRequestKey('stockcheck.create')
    else {
      setValidationAttempted(false)
      setSelectedLocationIds([])
      setLocationKeyword('')
    }
  }

  const columns: TableColumn<StockCheck>[] = [
    { key:'checkNo', title:'盘点单号', width:160, render:(v)=><span className="text-doc-code">{String(v)}</span> },
    { key:'warehouseName', title:'仓库', width:140 },
    { key:'checkType', title:'类型', width:160, render:(_,row)=>{ const r=row as StockCheck; const label = r.sourceType==='shortage_review' ? '异常转入抽盘' : r.scopeType==='location' ? `按库位${r.scopeValue?`·${r.scopeValue}`:''}` : r.checkType===2 ? `分批盘点${r.scopeValue?`·${r.scopeValue}`:''}` : '全盘'; return <SoftStatusLabel label={label} tone={r.sourceType==='shortage_review' ? 'warning' : 'info'} /> } },
    { key:'status', title:'状态', width:90, render:(v,row)=><SoftStatusLabel label={(row as StockCheck).statusName} tone={STATUS_TONE[v as number] ?? 'draft'} /> },
    { key:'operatorName', title:'经办人', width:100 },
    { key:'createdAt', title:'创建时间', width:160, render:(v)=><span className="tabular-nums">{formatDisplayDateTime(v)}</span> },
    { key:'id', title:'操作', width:128, minWidth:128, render:(_,row)=>(
      <TableActionsMenu primaryVariant="outline" primaryLabel={(row as StockCheck).status === 0 ? '审查/下发' : '查看/填写'} rowLabel={row.checkNo} onPrimaryClick={() => setDetailId(row.id)} items={[]} />
    )}
  ]

  const handleCreate = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    if (createLocked || create.isPending) return
    const wh = selectedWarehouse
    setValidationAttempted(true)
    if (!wh) { focusOrderEntryField(e.currentTarget, 'warehouse'); return }
    if (checkMode === 'location' && selectedLocationIds.length === 0) {
      toast.warning('请至少选择一个目标库位')
      return
    }
    try {
      setCreateLocked(true)
      if (checkMode === 'abc') {
        const cand = await getCycleCandidatesApi({ warehouseId: wh.id, scopeType: 'abc', scopeValue: abcClass })
        if (!cand || !cand.productIds.length) { toast.warning(`${abcClass} 类当前没有到期未盘的商品（可先重算分档，或改用全盘）`); return }
        await create.mutateAsync({ warehouseId:wh.id, warehouseName:wh.name, remark:remark||undefined, checkType:2, scopeType:'abc', scopeValue:abcClass, productIds:cand.productIds })
      } else if (checkMode === 'location') {
        await create.mutateAsync({ warehouseId:wh.id, warehouseName:wh.name, remark:remark||undefined, checkType:2, scopeType:'location', locationIds:selectedLocationIds })
      } else {
        await create.mutateAsync({ warehouseId:wh.id, warehouseName:wh.name, remark:remark||undefined })
      }
      createRequestKeyRef.current = createRequestKey('stockcheck.create')
      showCreate(false); setWhId(''); setRemark(''); setCheckMode('full'); setSelectedLocationIds([]); setLocationKeyword('')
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
          <DialogHeader description={<>{checkMode==='abc'?'分批盘点：只拉该档位到期未盘的商品（不停机）':checkMode==='location'?'按库位抽盘：只拉所选库位当前在库商品，PDA 可按货架逐格扫并抓串位货':'全盘：拉该仓库所有有库存的商品'}作为盘点明细</>}><DialogTitle>新建盘点单</DialogTitle></DialogHeader>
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
                onChange={id => { setWhId(id == null ? '' : String(id)); setSelectedLocationIds([]) }}
              />
              <OrderFieldError id={`${createFormId}-warehouse-error`}>{warehouseError}</OrderFieldError>
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${createFormId}-method`}>盘点方式</Label>
              <Select value={checkMode} onValueChange={v => setCheckMode(v as 'full'|'abc'|'location')}>
                <SelectTrigger id={`${createFormId}-method`} className="h-9 w-full"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="full">全盘（盘全仓所有有货商品）</SelectItem>
                  <SelectItem value="abc">分批盘点（按档位，不停机）</SelectItem>
                  <SelectItem value="location">按库位抽盘（指定货架库位并抓串位货）</SelectItem>
                </SelectContent>
              </Select>
            </div>
            {checkMode==='abc' && (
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
            {checkMode==='location' && (
              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Label>选择目标库位（已选 {selectedLocationIds.length} 个）<span aria-hidden="true">*</span></Label>
                  <div className="flex items-center gap-1.5">
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-7 px-2 text-xs"
                      disabled={!filteredLocations.length}
                      onClick={() => setSelectedLocationIds((prev) => [...new Set([...prev, ...filteredLocations.map((l) => l.id)])])}
                    >
                      全选当前
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-7 px-2 text-xs"
                      disabled={!selectedLocationIds.length}
                      onClick={() => setSelectedLocationIds([])}
                    >
                      清空
                    </Button>
                  </div>
                </div>
                {!whId ? (
                  <p className="rounded-md border border-dashed border-border px-3 py-4 text-center text-xs text-muted-foreground">
                    请先选择仓库，系统将加载该仓可用库位。
                  </p>
                ) : (
                  <>
                    <Input
                      value={locationKeyword}
                      onChange={(e) => setLocationKeyword(e.target.value)}
                      placeholder="按库位编码或库区筛选…"
                      className="h-8 text-xs"
                    />
                    <div className="max-h-48 overflow-y-auto rounded-md border border-border p-2">
                      {locationsLoading ? (
                        <p className="py-4 text-center text-xs text-muted-foreground">正在加载库位…</p>
                      ) : filteredLocations.length === 0 ? (
                        <p className="py-4 text-center text-xs text-muted-foreground">暂无匹配的启用库位</p>
                      ) : (
                        <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
                          {filteredLocations.map((loc) => {
                            const checked = selectedLocationIds.includes(loc.id)
                            return (
                              <label
                                key={loc.id}
                                className={`flex cursor-pointer items-center gap-2 rounded-md border px-2.5 py-1.5 text-xs ${
                                  checked ? 'border-primary bg-primary/5 font-medium text-foreground' : 'border-border/70 bg-background text-muted-foreground'
                                }`}
                              >
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  onChange={() => {
                                    setSelectedLocationIds((prev) =>
                                      prev.includes(loc.id) ? prev.filter((id) => id !== loc.id) : [...prev, loc.id],
                                    )
                                  }}
                                />
                                <span className="font-mono break-all">{loc.code}</span>
                              </label>
                            )
                          })}
                        </div>
                      )}
                    </div>
                  </>
                )}
                <OrderFieldError>{locationError}</OrderFieldError>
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
