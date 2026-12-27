import { useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import PageHeader from '@/components/shared/PageHeader'
import DataTable from '@/components/shared/DataTable'
import ListSummary from '@/components/shared/ListSummary'
import { ListQueryDialog } from '@/components/shared/ListQueryDialog'
import { OrderStatusFilter } from '@/components/shared/OrderStatusFilter'
import { OrderFact, OrderFacts } from '@/components/shared/OrderFacts'
import { QueryChips, type QueryChip } from '@/components/shared/QueryChips'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { ProductIdentitySummary } from '@/components/shared/ProductIdentitySummary'
import { ReportTable } from '@/components/shared/ReportTable'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import TableActionsMenu from '@/components/shared/TableActionsMenu'
import { WarehouseSelect } from '@/components/shared/WarehouseSelect'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import {
  convertShortagesToStockcheckDraftApi,
  dismissShortageApi,
  getShortageDetailApi,
  getShortagesListApi,
  type WarehouseTaskShortage,
} from '@/api/warehouse-tasks'
import { usePermission } from '@/hooks/usePermission'
import { useWarehousesActive } from '@/hooks/useWarehouses'
import { PERMISSIONS } from '@/lib/permission-codes'
import { createRequestKey } from '@/lib/requestKey'
import { formatDisplayDateTime } from '@/lib/dateTime'
import { qty as formatQty } from '@/lib/format'
import type { StatusTone } from '@/lib/statusTone'
import { toast } from '@/lib/toast'
import type { TableColumn } from '@/types'

interface ShortageFilters {
  status: string
  warehouseId: number | null
  reasonType: string
  keyword: string
}

const DEFAULT_FILTERS: ShortageFilters = {
  status: '1',
  warehouseId: null,
  reasonType: '',
  keyword: '',
}

const EMPTY_QUERY_FILTERS: ShortageFilters = {
  status: '',
  warehouseId: null,
  reasonType: '',
  keyword: '',
}

const REASON_OPTIONS = [
  { value: '', label: '全部异常类型' },
  { value: 'missing', label: '实物短缺' },
  { value: 'damaged', label: '商品破损' },
  { value: 'not_found', label: '库位无货' },
] as const

const REASON_LABEL: Record<string, string> = {
  missing: '实物短缺',
  damaged: '商品破损',
  not_found: '库位无货',
}

const REASON_TONE: Record<string, StatusTone> = {
  missing: 'warning',
  damaged: 'danger',
  not_found: 'info',
}

const SHORTAGE_STATUS_TONE: Record<number, StatusTone> = {
  1: 'warning',
  2: 'active',
  3: 'draft',
}

const EMPTY_COUNTS = { pending: 0, converted: 0, dismissed: 0, total: 0 } as const

function errorMessageOf(error: unknown, fallback: string) {
  const msg = error instanceof Error ? error.message : ''
  return /[\u3400-\u9fff]/u.test(msg) ? msg : fallback
}

export default function PickShortagesPage() {
  const navigate = useNavigate()
  const qc = useQueryClient()
  const { can } = usePermission()
  const canCreateCheck = can(PERMISSIONS.STOCKCHECK_CREATE)
  const canDismiss = canCreateCheck || can(PERMISSIONS.STOCKCHECK_UPDATE)
  const { data: warehouses } = useWarehousesActive()

  const [filters, setFilters] = useState<ShortageFilters>(DEFAULT_FILTERS)
  const [queryOpen, setQueryOpen] = useState(false)
  const [selectedIds, setSelectedIds] = useState<Set<number>>(() => new Set())
  const [detailId, setDetailId] = useState<number | null>(null)
  const [reviewRemark, setReviewRemark] = useState('')
  const [batchOpen, setBatchOpen] = useState(false)
  const [batchRemark, setBatchRemark] = useState('')
  const [lastCreatedDraft, setLastCreatedDraft] = useState<{ stockcheckId: number; checkNo: string } | null>(null)

  const convertKeyRef = useRef(createRequestKey('shortage-draft'))
  const dismissKeyRef = useRef(createRequestKey('shortage-dismiss'))

  const queryParams = useMemo(() => ({
    page: 1,
    pageSize: 50,
    ...(filters.status !== '' ? { status: Number(filters.status) } : {}),
    ...(filters.warehouseId ? { warehouseId: filters.warehouseId } : {}),
    ...(filters.reasonType ? { reasonType: filters.reasonType } : {}),
    ...(filters.keyword.trim() ? { keyword: filters.keyword.trim() } : {}),
  }), [filters])

  const listQuery = useQuery({
    queryKey: ['warehouse-task-shortages-review', queryParams],
    queryFn: () => getShortagesListApi(queryParams),
  })

  const detailQuery = useQuery({
    queryKey: ['warehouse-task-shortage-detail', detailId],
    queryFn: () => getShortageDetailApi(detailId!),
    enabled: detailId != null && detailId > 0,
  })

  const rows = useMemo(() => listQuery.data?.list ?? [], [listQuery.data?.list])
  const counts = listQuery.data?.counts ?? EMPTY_COUNTS
  const total = listQuery.data?.pagination?.total ?? 0

  const hasSelectableRows = useMemo(() => rows.some(r => r.status === 1), [rows])
  const selectedRows = useMemo(
    () => rows.filter(r => r.status === 1 && selectedIds.has(r.id)),
    [rows, selectedIds],
  )
  const selectedWarehouseIds = useMemo(
    () => [...new Set(selectedRows.map(r => r.warehouseId))],
    [selectedRows],
  )
  const selectedProductCount = useMemo(
    () => new Set(selectedRows.map(r => r.productId)).size,
    [selectedRows],
  )
  const hasMultiWarehouseSelection = selectedWarehouseIds.length > 1

  const statusOptions = useMemo(() => [
    { value: '1', label: '待审查', count: counts.pending },
    { value: '2', label: '已转盘点', count: counts.converted },
    { value: '3', label: '已关闭', count: counts.dismissed },
    { value: '', label: '全部记录', count: counts.total },
  ], [counts])

  const updateFilters = (next: ShortageFilters) => {
    setFilters(next)
    setSelectedIds(new Set())
  }

  const warehouseNameById = useMemo(
    () => new Map((warehouses ?? []).map(w => [w.id, w.name])),
    [warehouses],
  )

  const queryChips: QueryChip[] = useMemo(() => {
    const items: QueryChip[] = []
    if (filters.warehouseId) {
      const whName = warehouseNameById.get(filters.warehouseId) ?? `仓库 #${filters.warehouseId}`
      items.push({
        key: 'warehouse',
        text: `仓库：${whName}`,
        onClear: () => updateFilters({ ...filters, warehouseId: null }),
      })
    }
    if (filters.reasonType) {
      items.push({
        key: 'reasonType',
        text: `异常类型：${REASON_LABEL[filters.reasonType] ?? filters.reasonType}`,
        onClear: () => updateFilters({ ...filters, reasonType: '' }),
      })
    }
    if (filters.keyword.trim()) {
      items.push({
        key: 'keyword',
        text: `关键字：${filters.keyword.trim()}`,
        onClear: () => updateFilters({ ...filters, keyword: '' }),
      })
    }
    return items
  }, [filters, warehouseNameById])

  const invalidateAll = () => {
    void qc.invalidateQueries({ queryKey: ['warehouse-task-shortages-review'] })
    void qc.invalidateQueries({ queryKey: ['warehouse-task-shortage-detail'] })
    void qc.invalidateQueries({ queryKey: ['stockcheck'] })
    void qc.invalidateQueries({ queryKey: ['notifications'] })
  }

  const convertMut = useMutation({
    mutationFn: (payload: { shortageIds: number[]; remark?: string }) =>
      convertShortagesToStockcheckDraftApi(payload, convertKeyRef.current),
    onSuccess: (res) => {
      convertKeyRef.current = createRequestKey('shortage-draft')
      setSelectedIds(new Set())
      setBatchOpen(false)
      setBatchRemark('')
      setReviewRemark('')
      setDetailId(null)
      if (res) {
        setLastCreatedDraft({ stockcheckId: res.stockcheckId, checkNo: res.checkNo })
        toast.success(`已生成盘点任务草稿 ${res.checkNo}（共 ${res.productCount} 种商品）`)
      }
      invalidateAll()
    },
    onError: (e: unknown) => {
      toast.error(errorMessageOf(e, '转为盘点任务草稿失败'))
    },
  })

  const dismissMut = useMutation({
    mutationFn: ({ id, remark }: { id: number; remark?: string }) =>
      dismissShortageApi(id, { remark }, dismissKeyRef.current),
    onSuccess: () => {
      dismissKeyRef.current = createRequestKey('shortage-dismiss')
      setReviewRemark('')
      setDetailId(null)
      toast.success('已标记为无需盘点并关闭')
      invalidateAll()
    },
    onError: (e: unknown) => {
      toast.error(errorMessageOf(e, '关闭异常记录失败'))
    },
  })

  const openReview = (row: WarehouseTaskShortage) => {
    setReviewRemark('')
    setDetailId(row.id)
  }

  const columns: TableColumn<WarehouseTaskShortage>[] = [
    {
      key: 'createdAt',
      title: '上报时间',
      width: 136,
      minWidth: 120,
      noWrap: true,
      render: (v) => <span className="tabular-nums">{formatDisplayDateTime(v)}</span>,
    },
    {
      key: 'warehouseName',
      title: '仓库',
      width: 92,
      minWidth: 76,
      render: (_, row) => row.warehouseName || `仓库 #${row.warehouseId}`,
    },
    {
      key: 'productName',
      title: '商品',
      width: 210,
      minWidth: 160,
      render: (_, row) => (
        <ProductIdentitySummary
          product={{
            productCode: row.productCode || '',
            productName: row.productName || '',
            articleNumber: row.articleNumber,
            spec: row.spec,
            color: row.color,
          }}
        />
      ),
    },
    {
      key: 'reasonType',
      title: '异常类型',
      width: 88,
      minWidth: 76,
      render: (_, row) => (
        <SoftStatusLabel label={row.reasonLabel} tone={REASON_TONE[row.reasonType] ?? 'warning'} />
      ),
    },
    {
      key: 'taskNo',
      title: '来源单据',
      width: 144,
      minWidth: 124,
      render: (_, row) => (
        <div className="space-y-0.5">
          <div className="text-doc-code">{row.taskNo}</div>
          {row.saleOrderNo && (
            <button
              type="button"
              onClick={() => row.saleOrderId && navigate(`/sale/${row.saleOrderId}`)}
              className="text-doc-code text-xs text-primary hover:underline"
            >
              {row.saleOrderNo}
            </button>
          )}
        </div>
      ),
    },
    {
      key: 'reportedByName',
      title: '上报人',
      width: 100,
      minWidth: 88,
      render: (_, row) => row.reportedByName || '仓管员',
    },
    {
      key: 'remark',
      title: '说明',
      width: 168,
      minWidth: 120,
      expandableText: true,
      render: (_, row) => row.remark
        ? <span className="break-words text-muted-foreground" title={row.remark}>{row.remark}</span>
        : <span className="text-muted-foreground">—</span>,
    },
    {
      key: 'status',
      title: '处理状态',
      width: 124,
      minWidth: 104,
      render: (_, row) => (
        <div className="space-y-1">
          <SoftStatusLabel label={row.statusLabel} tone={SHORTAGE_STATUS_TONE[row.status] ?? 'draft'} />
          {row.stockcheckNo && row.stockcheckId && (
            <div>
              <button
                type="button"
                onClick={() => navigate(`/stockcheck?openId=${row.stockcheckId}`)}
                className="text-doc-code text-xs text-primary hover:underline"
              >
                {row.stockcheckNo}
                {row.stockcheckStatusName ? `（${row.stockcheckStatusName}）` : ''}
              </button>
            </div>
          )}
          {row.status === 3 && row.resolutionRemark && (
            <p className="break-words text-xs text-muted-foreground" title={row.resolutionRemark}>
              {row.resolutionRemark}
            </p>
          )}
        </div>
      ),
    },
    {
      key: 'id',
      title: '操作',
      width: 104,
      minWidth: 100,
      render: (_, row) => (
        <TableActionsMenu
          primaryVariant="outline"
          primaryLabel={row.status === 1 ? '审查处理' : '查看详情'}
          rowLabel={`${row.taskNo} ${row.productName || ''}`.trim()}
          onPrimaryClick={() => openReview(row)}
          items={[]}
        />
      ),
    },
  ]

  const detail = detailQuery.data

  return (
    <div className="space-y-4">
      <PageHeader
        title="拣货异常记录"
        description="汇总 PDA 拣货现场上报的短缺、破损与库位无货记录，不影响原销售单执行；负责人审查后可一键转为盘点任务草稿。"
        actions={
          <>
            <Button variant="outline" onClick={() => setQueryOpen(true)}>查询</Button>
            <Button variant="outline" onClick={() => void listQuery.refetch()} disabled={listQuery.isFetching}>
              刷新
            </Button>
            {canCreateCheck && selectedRows.length > 0 && (
              <Button
                disabled={hasMultiWarehouseSelection || convertMut.isPending}
                onClick={() => {
                  convertKeyRef.current = createRequestKey('shortage-draft')
                  setBatchRemark('')
                  setBatchOpen(true)
                }}
              >
                转为盘点草稿（{selectedRows.length} 条 / {selectedProductCount} 种）
              </Button>
            )}
          </>
        }
      />

      {lastCreatedDraft && (
        <div role="status" className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-success/30 bg-success/10 px-4 py-2.5 text-sm text-success-ink">
          <span>
            已生成盘点任务草稿 <strong className="text-doc-code">{lastCreatedDraft.checkNo}</strong>（草稿态尚未下发 PDA，可前往核对并确认下发）。
          </span>
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              onClick={() => navigate(`/stockcheck?openId=${lastCreatedDraft.stockcheckId}`)}
            >
              查看盘点草稿
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setLastCreatedDraft(null)}>
              关闭提示
            </Button>
          </div>
        </div>
      )}

      {hasMultiWarehouseSelection && (
        <div role="status" className="rounded-lg border border-warning/30 bg-warning/10 px-4 py-2.5 text-xs text-warning-ink">
          已勾选的异常跨越了多个仓库，盘点单按单仓执行，请只勾选同一仓库的记录合并转单。
        </div>
      )}

      <div className="fc-filter-bar">
        <OrderStatusFilter
          label="拣货异常状态分类"
          value={filters.status}
          options={statusOptions}
          onChange={(status) => updateFilters({ ...filters, status })}
        />
        {queryChips.length > 0 && (
          <div className="fc-filter-bar-filters" aria-label="已应用筛选">
            <QueryChips
              inline
              chips={queryChips}
              onClearAll={() => updateFilters({ ...EMPTY_QUERY_FILTERS, status: filters.status })}
              clearLabel="清空筛选"
            />
          </div>
        )}
      </div>

      {listQuery.error ? (
        <QueryErrorState error={listQuery.error} onRetry={() => void listQuery.refetch()} />
      ) : (
        <DataTable
          fluid
          virtualized
          preserveFocus
          retainFocusedRow={detailId !== null || batchOpen}
          columnStorageKey="stockcheck-shortages-v3"
          scrollLabel="拣货异常记录表格"
          selectionMode={canCreateCheck && hasSelectableRows ? 'multiple' : undefined}
          selectableCheck={(row) => row.status === 1}
          selectedIds={selectedIds}
          onSelectionChange={setSelectedIds}
          onRowDoubleClick={openReview}
          columns={columns}
          data={rows}
          loading={listQuery.isLoading}
          isFetching={listQuery.isFetching}
        />
      )}
      {!listQuery.error && !listQuery.isLoading && (
        <ListSummary total={total} unit="条" />
      )}

      <ListQueryDialog
        dialogId="shortages-query"
        title="查询拣货异常"
        initial={filters}
        empty={EMPTY_QUERY_FILTERS}
        open={queryOpen}
        onClose={() => setQueryOpen(false)}
        onApply={updateFilters}
      >
        {(draft, setDraft) => (
          <>
            <label className="flex flex-col gap-1">
              <span className="text-xs font-medium text-muted-foreground">关键字</span>
              <Input
                value={draft.keyword}
                placeholder="搜商品编码/名称/任务号/备注…"
                className="h-9"
                onChange={(e) => setDraft({ ...draft, keyword: e.target.value })}
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-xs font-medium text-muted-foreground">仓库</span>
              <WarehouseSelect
                className="h-9 w-full"
                allowClear
                clearLabel="全部仓库"
                placeholder="全部仓库"
                value={draft.warehouseId}
                onChange={(id) => setDraft({ ...draft, warehouseId: id })}
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-xs font-medium text-muted-foreground">异常类型</span>
              <Select
                value={draft.reasonType || '__all__'}
                onValueChange={(v) => setDraft({ ...draft, reasonType: v === '__all__' ? '' : v })}
              >
                <SelectTrigger className="h-9" aria-label="异常类型">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {REASON_OPTIONS.map(opt => (
                    <SelectItem key={opt.value || '__all__'} value={opt.value || '__all__'}>{opt.label}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-xs font-medium text-muted-foreground">处理状态</span>
              <Select
                value={draft.status || '__all__'}
                onValueChange={(v) => setDraft({ ...draft, status: v === '__all__' ? '' : v })}
              >
                <SelectTrigger className="h-9" aria-label="处理状态">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="__all__">全部记录</SelectItem>
                  <SelectItem value="1">待审查</SelectItem>
                  <SelectItem value="2">已转盘点</SelectItem>
                  <SelectItem value="3">已关闭</SelectItem>
                </SelectContent>
              </Select>
            </label>
          </>
        )}
      </ListQueryDialog>

      {/* 批量合并转盘点草稿弹窗 */}
      <Dialog open={batchOpen} onOpenChange={(open) => { if (!convertMut.isPending) setBatchOpen(open) }}>
        <DialogContent className="fc-form-dialog sm:max-w-lg">
          <DialogHeader description="将勾选的同仓异常按商品去重合并，生成一张「草稿」状态抽盘单（尚未下发 PDA），可在库存盘点页核对后下发。">
            <DialogTitle>转为盘点任务草稿</DialogTitle>
          </DialogHeader>
          <div className="fc-form-dialog-body desktop-entry-controls space-y-4">
            <div className="rounded-md border border-border/70 bg-muted/30 px-3.5 py-2.5 text-sm space-y-1">
              <div><span className="text-muted-foreground">目标仓库：</span><span className="font-medium text-foreground">{selectedRows[0]?.warehouseName || '—'}</span></div>
              <div><span className="text-muted-foreground">合并范围：</span><span className="font-medium tabular-nums text-foreground">{selectedRows.length} 条异常 · 去重后 {selectedProductCount} 种商品</span></div>
            </div>
            <div className="space-y-1">
              <Label htmlFor="batch-shortage-remark">盘点草稿备注（选填）</Label>
              <Input
                id="batch-shortage-remark"
                className="h-9"
                maxLength={200}
                value={batchRemark}
                onChange={(e) => setBatchRemark(e.target.value)}
                placeholder="默认自动附带来源任务号"
                disabled={convertMut.isPending}
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" disabled={convertMut.isPending} onClick={() => setBatchOpen(false)}>取消</Button>
            <Button
              loading={convertMut.isPending}
              disabled={convertMut.isPending || selectedRows.length === 0 || hasMultiWarehouseSelection}
              onClick={() => convertMut.mutate({ shortageIds: selectedRows.map(r => r.id), remark: batchRemark.trim() || undefined })}
            >
              {convertMut.isPending ? '生成中…' : '确认生成草稿'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 单条审查详情弹窗 */}
      <Dialog open={detailId != null} onOpenChange={(open) => { if (!open && !convertMut.isPending && !dismissMut.isPending) setDetailId(null) }}>
        <DialogContent className="fc-form-dialog max-w-3xl max-h-[88vh]">
          <DialogHeader description="只读展示本仓当前在库库存条码分布，便于核实是否存在账实不符；处理结果不影响原销售单。">
            <DialogTitle className="flex items-center gap-2.5">
              拣货异常审查
              {detail && <SoftStatusLabel label={detail.statusLabel} tone={SHORTAGE_STATUS_TONE[detail.status] ?? 'draft'} />}
            </DialogTitle>
          </DialogHeader>
          <div className="fc-form-dialog-body desktop-entry-controls space-y-4">
            {detailQuery.error && (
              <QueryErrorState error={detailQuery.error} onRetry={() => void detailQuery.refetch()} />
            )}
            {detailQuery.isLoading && (
              <p role="status" className="py-8 text-center text-sm text-muted-foreground">正在加载异常详情与当前在库数据…</p>
            )}
            {detail && (
              <>
                <div className="rounded-md border border-border/70 bg-muted/30 p-3.5">
                  <OrderFacts>
                    <OrderFact label="仓库" className="xl:col-span-2">{detail.warehouseName || `仓库 #${detail.warehouseId}`}</OrderFact>
                    <OrderFact label="异常类型" className="xl:col-span-2">
                      <SoftStatusLabel label={detail.reasonLabel} tone={REASON_TONE[detail.reasonType] ?? 'warning'} />
                    </OrderFact>
                    <OrderFact label="上报人" className="xl:col-span-2">
                      {detail.reportedByName || '仓管员'}
                    </OrderFact>
                    <OrderFact label="商品" className="sm:col-span-2 xl:col-span-4">
                      <span className="text-doc-code">{detail.productCode}</span>{' '}
                      <span className="font-medium">{detail.productName}</span>
                      {detail.spec ? <span className="text-xs text-muted-foreground">（{detail.spec}）</span> : null}
                    </OrderFact>
                    <OrderFact label="上报时间" className="xl:col-span-2">
                      <span className="tabular-nums">{formatDisplayDateTime(detail.createdAt)}</span>
                    </OrderFact>
                    <OrderFact label="来源单据" className="sm:col-span-2 xl:col-span-6">
                      <span className="text-doc-code">{detail.taskNo}</span>
                      {detail.saleOrderNo && (
                        <>
                          {' / '}
                          <button
                            type="button"
                            onClick={() => detail.saleOrderId && navigate(`/sale/${detail.saleOrderId}`)}
                            className="text-doc-code text-primary hover:underline"
                          >
                            {detail.saleOrderNo}
                          </button>
                        </>
                      )}
                    </OrderFact>
                    {detail.remark && (
                      <OrderFact label="现场说明" className="sm:col-span-2 xl:col-span-6">
                        {detail.remark}
                      </OrderFact>
                    )}
                    {detail.stockcheckNo && detail.stockcheckId && (
                      <OrderFact label="已转盘点单" className="sm:col-span-2 xl:col-span-6">
                        <button
                          type="button"
                          onClick={() => navigate(`/stockcheck?openId=${detail.stockcheckId}`)}
                          className="text-doc-code text-primary hover:underline"
                        >
                          {detail.stockcheckNo}{detail.stockcheckStatusName ? `（${detail.stockcheckStatusName}）` : ''}
                        </button>
                      </OrderFact>
                    )}
                    {detail.status !== 1 && detail.resolvedByName && (
                      <OrderFact label="审查记录" className="sm:col-span-2 xl:col-span-6">
                        {detail.resolvedByName} · <span className="tabular-nums">{formatDisplayDateTime(detail.resolvedAt)}</span>
                        {detail.resolutionRemark ? ` · ${detail.resolutionRemark}` : ''}
                      </OrderFact>
                    )}
                  </OrderFacts>
                </div>

                <div className="space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-sm font-medium text-foreground">本仓当前在库条码分布（只读）</p>
                    <span className="text-xs tabular-nums text-muted-foreground">
                      账面合计 <strong className="text-foreground">{formatQty(detail.stockSnapshot.bookQty)}</strong> {detail.unit || ''}
                      {' · '}未锁定可盘 <strong className="text-foreground">{formatQty(detail.stockSnapshot.unlockedQty)}</strong> {detail.unit || ''}
                      {' · '}共 {detail.stockSnapshot.containerCount} 个库存条码
                    </span>
                  </div>
                  <div className="overflow-x-auto">
                    <ReportTable className="w-full text-xs">
                      <thead>
                        <tr>
                          <th className="px-3 py-2 text-left">库存条码</th>
                          <th className="w-24 text-left">类型</th>
                          <th className="w-28 text-left">当前库位</th>
                          <th className="w-24 text-right">当前余量</th>
                          <th className="w-36 text-left">占用状态</th>
                        </tr>
                      </thead>
                      <tbody>
                        {detail.stockSnapshot.containers.length === 0 ? (
                          <tr>
                            <td colSpan={5} className="py-5 text-center text-muted-foreground">
                              本仓当前无该商品的在库库存条码（账面为 0）
                            </td>
                          </tr>
                        ) : detail.stockSnapshot.containers.map(c => (
                          <tr key={c.id} className="border-b last:border-0">
                            <td className="px-3 py-2 text-doc-code">{c.barcode}</td>
                            <td>{c.containerType === 2 ? '散件盒' : '整件箱'}</td>
                            <td className="text-doc-code">{c.locationCode || '—'}</td>
                            <td className="text-right font-medium tabular-nums">{formatQty(c.remainingQty)} {detail.unit || ''}</td>
                            <td>
                              {c.lockedTaskNo
                                ? <SoftStatusLabel label={`锁定中 · ${c.lockedTaskNo}`} tone="warning" />
                                : <SoftStatusLabel label="在架空闲" tone="success" />}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </ReportTable>
                  </div>
                </div>

                {detail.status === 1 && (canCreateCheck || canDismiss) && (
                  <div className="space-y-1">
                    <Label htmlFor="shortage-review-remark">审查备注（选填）</Label>
                    <Input
                      id="shortage-review-remark"
                      className="h-9"
                      maxLength={200}
                      value={reviewRemark}
                      onChange={(e) => setReviewRemark(e.target.value)}
                      placeholder="如：核实货架缺失，安排抽盘 / 已在邻位找回无需盘点"
                      disabled={convertMut.isPending || dismissMut.isPending}
                    />
                  </div>
                )}
              </>
            )}
          </div>
          <DialogFooter>
            {detail?.status === 1 && canDismiss && (
              <Button
                variant="outline"
                className="mr-auto"
                loading={dismissMut.isPending}
                disabled={dismissMut.isPending || convertMut.isPending}
                onClick={() => {
                  dismissKeyRef.current = createRequestKey('shortage-dismiss')
                  dismissMut.mutate({ id: detail.id, remark: reviewRemark.trim() || undefined })
                }}
              >
                无需盘点（关闭）
              </Button>
            )}
            <Button variant="outline" disabled={convertMut.isPending || dismissMut.isPending} onClick={() => setDetailId(null)}>
              关闭
            </Button>
            {detail?.status === 1 && canCreateCheck && (
              <Button
                loading={convertMut.isPending}
                disabled={convertMut.isPending || dismissMut.isPending}
                onClick={() => {
                  convertKeyRef.current = createRequestKey('shortage-draft')
                  convertMut.mutate({ shortageIds: [detail.id], remark: reviewRemark.trim() || undefined })
                }}
              >
                {convertMut.isPending ? '生成中…' : '转为盘点任务草稿'}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
