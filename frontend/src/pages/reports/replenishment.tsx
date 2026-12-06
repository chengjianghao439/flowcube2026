import { qty } from '@/lib/format'
import ListSummary from '@/components/shared/ListSummary'
import { ProcurementArrivalStatus } from '@/components/shared/ProcurementSupplyExplanation'
import ProcurementSupplyDetails from '@/components/shared/ProcurementSupplyDetails'
import { productIdentityColumns } from '@/components/shared/productIdentityColumns'
import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useWorkspaceSearchParams } from '@/hooks/useWorkspaceSearchParams'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import PageHeader from '@/components/shared/PageHeader'
import DataTable from '@/components/shared/DataTable'
import { QueryChips } from '@/components/shared/QueryChips'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { EmptyState } from '@/components/shared/EmptyState'
import { ApiClientError } from '@/api/client'
import { SupplierFinder } from '@/components/finder/SupplierFinder'
import { getReplenishmentApi, saveStockPoliciesApi, type ReplenishmentItem } from '@/api/inventory'
import { createPurchaseApi } from '@/api/purchase'
import { createRequestKey } from '@/lib/requestKey'
import { usePermission } from '@/hooks/usePermission'
import { useCategoryTree } from '@/hooks/useCategories'
import { PERMISSIONS } from '@/lib/permission-codes'
import { toast } from '@/lib/toast'
import ReplenishmentQueryDialog, { type ReplenishmentQueryValues } from './ReplenishmentQueryDialog'
import type { TableColumn } from '@/types'
import type { Category } from '@/types/categories'

/** 数量展示：整数带千分位，小数保留两位 */
// 数量统一走 lib/format 的 qty；这里只是把 unknown 收敛成它接受的类型
const fmtQty = (v: unknown) => qty(v as number | null | undefined)

interface DraftPurchaseGroup {
  key: string
  supplierId: number
  supplierName: string
  warehouseId: number
  warehouseName: string
  expectedDate?: string
  rows: ReplenishmentItem[]
}

function isSelectableForPurchase(row: ReplenishmentItem) {
  return row.suggestQty > 0
}

function buildPurchaseItemFromReplenishment(row: ReplenishmentItem) {
  const baseQty = Number(row.suggestQty)
  const basePrice = Number(row.costPrice || 0)
  const rate = Number(row.conversionRate) > 0 ? Number(row.conversionRate) : 1
  const entryQty = rate > 1 ? Math.round((baseQty / rate) * 100) / 100 : baseQty
  const canUseEntryUnit = Boolean(
    row.entryUnit
    && row.entryUnit !== row.unit
    && rate > 1
    && entryQty > 0
    && Math.abs(entryQty * rate - baseQty) < 1e-6,
  )
  return {
    productId: row.productId,
    productCode: row.productCode,
    productName: row.productName,
    unit: row.unit,
    entryUnit: canUseEntryUnit ? row.entryUnit : row.unit,
    quantity: canUseEntryUnit ? entryQty : baseQty,
    unitPrice: canUseEntryUnit ? Number((basePrice * rate).toFixed(4)) : basePrice,
    remark: '',
  }
}

export default function ReplenishmentPage() {
  const qc = useQueryClient()
  const navigate = useNavigate()
  const { can } = usePermission()
  const canAdjustInventory = can(PERMISSIONS.INVENTORY_ADJUST)
  const canCreatePurchase = can(PERMISSIONS.PURCHASE_ORDER_CREATE)
  const canPickSupplier = can(PERMISSIONS.SUPPLIER_VIEW)

  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set())
  const [assignedSuppliers, setAssignedSuppliers] = useState<Record<number, { id: number; name: string }>>({})
  const [assignTargetProductIds, setAssignTargetProductIds] = useState<number[] | null>(null)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [batchKey, setBatchKey] = useState('')
  const [creatingOrders, setCreatingOrders] = useState(false)
  const [createdOrders, setCreatedOrders] = useState<Array<{ id: number; orderNo: string; supplierName: string; warehouseName: string }>>([])

  // 采纳「建议补货点」：把该行的建议补货点写回补货策略（仅更新 reorder_point，不覆盖 safety/target）
  const { mutate: adoptReorder, isPending: adopting } = useMutation({
    mutationFn: ({ row }: { row: ReplenishmentItem }) => saveStockPoliciesApi([
      { productId: row.productId, warehouseId: row.warehouseId, safetyStock: row.safetyStock, targetStock: row.targetStock, reorderPoint: Math.ceil(row.suggestReorderPoint) },
    ]),
    onSuccess: () => { toast.success('已采纳建议补货点'); qc.invalidateQueries({ queryKey: ['replenishment'] }) },
    onError: (e: Error) => toast.error(e.message),
  })

  const [searchParams] = useWorkspaceSearchParams()
  const urlKeyword = searchParams.get('keyword') ?? ''
  const [queryOpen, setQueryOpen] = useState(false)
  // 筛选草稿（查询弹窗）与生效值分离：改草稿不触发请求，点「查询」才生效；支持从仪表盘等入口携带 ?keyword= 钻取
  const [keyword, setKeyword] = useState(urlKeyword)
  const [warehouseId, setWarehouseId] = useState<number | null>(null)
  const [warehouseName, setWarehouseName] = useState('')
  const [categoryId, setCategoryId] = useState<number | null>(null)
  const [applied, setApplied] = useState<{ keyword: string; warehouseId: number | null; categoryId: number | null }>({ keyword: urlKeyword, warehouseId: null, categoryId: null })
  useEffect(() => {
    if (!urlKeyword) return
    setKeyword(urlKeyword)
    setApplied(prev => (prev.keyword === urlKeyword ? prev : { ...prev, keyword: urlKeyword }))
  }, [urlKeyword])
  const { data: categoryTree = [] } = useCategoryTree()

  const { data, isLoading, isFetching, isError, error, refetch } = useQuery({
    queryKey: ['replenishment', applied],
    queryFn: () => getReplenishmentApi({
      page: 1,
      pageSize: 500,
      keyword: applied.keyword || undefined,
      warehouseId: applied.warehouseId ?? undefined,
      categoryId: applied.categoryId ?? undefined,
    }),
  })

  const list = useMemo(() => data?.list ?? [], [data?.list])
  const total = data?.pagination?.total ?? 0

  const selectableRows = useMemo(() => list.filter(isSelectableForPurchase), [list])
  const selectedRows = useMemo(
    () => selectableRows.filter(r => selectedIds.has(r.id)),
    [selectableRows, selectedIds],
  )
  const allSelectableChecked = selectableRows.length > 0 && selectedRows.length === selectableRows.length

  const unassignedSelectedProductIds = useMemo(
    () => Array.from(new Set(
      selectedRows
        .filter(r => r.supplierId == null && !assignedSuppliers[r.productId])
        .map(r => r.productId),
    )),
    [selectedRows, assignedSuppliers],
  )

  const groupedDrafts = useMemo<DraftPurchaseGroup[]>(() => {
    const map = new Map<string, DraftPurchaseGroup>()
    for (const row of selectedRows) {
      const assigned = assignedSuppliers[row.productId]
      const effSupplierId = row.supplierId ?? assigned?.id ?? null
      const effSupplierName = row.supplierName ?? assigned?.name ?? null
      if (effSupplierId == null) continue
      const key = `${effSupplierId}:${row.warehouseId}`
      let group = map.get(key)
      if (!group) {
        group = {
          key,
          supplierId: effSupplierId,
          supplierName: effSupplierName || `供应商#${effSupplierId}`,
          warehouseId: row.warehouseId,
          warehouseName: row.warehouseName,
          expectedDate: row.expectedArrival || undefined,
          rows: [],
        }
        map.set(key, group)
      }
      group.rows.push(row)
      if (row.expectedArrival && (!group.expectedDate || row.expectedArrival < group.expectedDate)) {
        group.expectedDate = row.expectedArrival
      }
    }
    return Array.from(map.values())
  }, [selectedRows, assignedSuppliers])

  function toggleRow(id: string, checked: boolean) {
    setSelectedIds(prev => {
      const next = new Set(prev)
      if (checked) next.add(id)
      else next.delete(id)
      return next
    })
  }

  function toggleAll(checked: boolean) {
    if (!checked) {
      setSelectedIds(new Set())
      return
    }
    setSelectedIds(new Set(selectableRows.map(r => r.id)))
  }

  function openCreateDraftDialog() {
    if (!selectedRows.length) return
    setBatchKey(createRequestKey('replenish-po'))
    setConfirmOpen(true)
  }

  async function handleCreateDraftOrders() {
    if (!groupedDrafts.length || creatingOrders) return
    setCreatingOrders(true)
    const succeeded: Array<{ id: number; orderNo: string; supplierName: string; warehouseName: string; rowIds: string[] }> = []
    const failures: string[] = []
    try {
      for (const group of groupedDrafts) {
        try {
          const res = await createPurchaseApi({
            supplierId: group.supplierId,
            supplierName: group.supplierName,
            warehouseId: group.warehouseId,
            warehouseName: group.warehouseName,
            expectedDate: group.expectedDate,
            remark: '由补货建议转入',
            items: group.rows.map(buildPurchaseItemFromReplenishment),
          }, `${batchKey}:${group.key}`)
          succeeded.push({
            id: res.id,
            orderNo: res.orderNo,
            supplierName: group.supplierName,
            warehouseName: group.warehouseName,
            rowIds: group.rows.map(r => r.id),
          })
        } catch (err) {
          const msg = err instanceof Error ? err.message : '生成失败'
          failures.push(`${group.supplierName} / ${group.warehouseName}：${msg}`)
        }
      }
      if (succeeded.length > 0) {
        const doneIds = new Set(succeeded.flatMap(s => s.rowIds))
        setSelectedIds(prev => {
          const next = new Set(prev)
          for (const id of doneIds) next.delete(id)
          return next
        })
        qc.invalidateQueries({ queryKey: ['replenishment'] })
        qc.invalidateQueries({ queryKey: ['purchase'] })
      }
      if (failures.length === 0) {
        setConfirmOpen(false)
        if (succeeded.length === 1) {
          toast.success(`已生成采购单草稿 ${succeeded[0].orderNo}`)
          navigate(`/purchase/${succeeded[0].id}`)
          return
        }
        setCreatedOrders(succeeded.map(({ id, orderNo, supplierName, warehouseName }) => ({ id, orderNo, supplierName, warehouseName })))
        toast.success(`已生成 ${succeeded.length} 张采购单草稿`)
      } else {
        if (succeeded.length > 0) {
          setCreatedOrders(succeeded.map(({ id, orderNo, supplierName, warehouseName }) => ({ id, orderNo, supplierName, warehouseName })))
          toast.warning(`成功生成 ${succeeded.length} 张，失败 ${failures.length} 张：${failures[0]}`)
        } else {
          toast.error(failures[0])
        }
      }
    } finally {
      setCreatingOrders(false)
    }
  }

  const columns: TableColumn<ReplenishmentItem>[] = [
    ...(canCreatePurchase ? [{
      key: '_select',
      title: '选择',
      width: 52,
      align: 'center' as const,
      render: (_: unknown, r: ReplenishmentItem) => {
        const selectable = isSelectableForPurchase(r)
        const title = r.suggestQty <= 0
          ? '建议采购量为 0'
          : `选择 ${r.productName}`
        return (
          <span title={title} className="inline-flex items-center justify-center">
            <input
              type="checkbox"
              aria-label={title}
              className="h-4 w-4 cursor-pointer rounded border-border accent-primary disabled:cursor-not-allowed disabled:opacity-40"
              checked={selectedIds.has(r.id)}
              disabled={!selectable}
              onChange={e => toggleRow(r.id, e.target.checked)}
            />
          </span>
        )
      },
    }] : []),
    { ...productIdentityColumns({ compact: true })[0], width: 250 },
    { key: 'warehouseName', title: '仓库 / 供应商', width: 164, render: (_, r) => {
      const assigned = assignedSuppliers[r.productId]
      const effName = r.supplierName || assigned?.name
      return (
        <div className="space-y-0.5 leading-tight">
          <div className="break-words">{r.warehouseName}</div>
          <div className="flex items-center gap-1.5 text-xs">
            <span className={`break-words ${effName ? 'text-muted-foreground' : 'text-warning-ink'}`}>
              {effName ? (assigned && !r.supplierName ? `${effName}（临时）` : effName) : '未设默认供应商'}
            </span>
            {r.supplierId == null && canCreatePurchase && canPickSupplier && (
              <button
                type="button"
                className="shrink-0 text-primary underline underline-offset-2 hover:text-primary/80"
                onClick={() => setAssignTargetProductIds([r.productId])}
              >
                {assigned ? '更换' : '指定'}
              </button>
            )}
          </div>
        </div>
      )
    } },
    { key: 'confirmedDemand', title: '未发销售', width: 84, align: 'right', render: v => <span className="tabular-nums">{fmtQty(v)}</span> },
    { key: 'available', title: '可用', width: 72, align: 'right', render: v => <span className="tabular-nums">{fmtQty(v)}</span> },
    { key: 'provisionalCoverage', title: '已有覆盖', width: 112, align: 'right', render: (_, r) => (
      <div className="space-y-1 text-xs tabular-nums">
        <div>在途 <span className={r.inTransit > 0 ? 'text-info-ink' : 'text-muted-foreground'}>{r.inTransit > 0 ? fmtQty(r.inTransit) : '—'}</span></div>
        <div>计划/草稿 {fmtQty(r.provisionalCoverage)}</div>
      </div>
    ) },
    { key: 'netRequirement', title: '净需求', width: 83, align: 'right', render: v => <span className="tabular-nums">{fmtQty(v)}</span> },
    { key: 'suggestQty', title: '建议采购量', width: 104, align: 'right', render: (v, r) => (
      <span className="tabular-nums font-semibold text-primary">{fmtQty(v)}<span className="ml-1 text-xs font-normal text-muted-foreground">{r.unit}</span></span>
    ) },
    { key: 'earliestDemandDate', title: '交期核对', width: 164, render: (_, r) => <ProcurementArrivalStatus supply={r} /> },
    { key: 'suggestReorderPoint', title: '补货点', width: 106, align: 'right', render: (_, r) => (
      <div className="space-y-1 text-xs tabular-nums">
        <div>当前 {fmtQty(r.reorderPoint)}</div>
        <div>建议 <span className={r.suggestReorderPoint > r.reorderPoint ? 'font-semibold text-primary' : 'text-muted-foreground'}>{fmtQty(r.suggestReorderPoint)}</span></div>
      </div>
    ) },
    { key: 'id', title: '操作', width: 128, render: (_, r) => (
      <div className="flex flex-wrap gap-1">
        <ProcurementSupplyDetails supply={r} mode="replenishment"
          menuItems={canAdjustInventory && Math.round(r.suggestReorderPoint) !== Math.round(r.reorderPoint)
            ? [{ label: adopting ? '采纳中…' : '采纳补货点', disabled: adopting, onClick: () => { if (!adopting) adoptReorder({ row: r }) } }] : []}>
          <section aria-label="补货点参考" className="space-y-2 border-t pt-4">
            <h3 className="font-medium">补货点参考</h3>
            <dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-2">
              <dt>安全库存</dt><dd className="text-right tabular-nums">{fmtQty(r.safetyStock)} {r.unit}</dd>
              <dt>日均销量</dt><dd className="text-right tabular-nums">{fmtQty(r.adu)} {r.unit}</dd>
              <dt>采购提前期</dt><dd className="text-right tabular-nums">{r.leadTimeDays} 天</dd>
            </dl>
            <p className="text-xs text-muted-foreground">建议补货点 = 日均销量 × 采购提前期 + 安全库存。</p>
          </section>
        </ProcurementSupplyDetails>
      </div>
    ) },
  ]

  // 查询弹窗初始值
  const initialQuery = useMemo<ReplenishmentQueryValues>(() => ({
    keyword, warehouseId, warehouseName, categoryId,
  }), [keyword, warehouseId, warehouseName, categoryId])
  function applyQuery(v: ReplenishmentQueryValues) {
    setKeyword(v.keyword)
    setWarehouseId(v.warehouseId)
    setWarehouseName(v.warehouseId ? v.warehouseName : '')
    setCategoryId(v.categoryId)
    setApplied({ keyword: v.keyword, warehouseId: v.warehouseId, categoryId: v.categoryId })
    setQueryOpen(false)
  }
  function reset() {
    setKeyword(''); setWarehouseId(null); setWarehouseName(''); setCategoryId(null)
    setApplied({ keyword: '', warehouseId: null, categoryId: null })
  }

  function findCatName(nodes: Category[], id: number): string | null {
    for (const n of nodes) {
      if (n.id === id) return n.name
      if (n.children?.length) {
        const found = findCatName(n.children, id)
        if (found) return found
      }
    }
    return null
  }

  // 当前生效筛选摘要（可逐项移除）
  const chips = [
    applied.keyword && { key: 'keyword', text: `关键字：${applied.keyword}`, onClear: () => { setKeyword(''); setApplied(a => ({ ...a, keyword: '' })) } },
    applied.warehouseId && { key: 'warehouse', text: `仓库：${warehouseName || `#${applied.warehouseId}`}`, onClear: () => { setWarehouseId(null); setWarehouseName(''); setApplied(a => ({ ...a, warehouseId: null })) } },
    applied.categoryId && { key: 'category', text: `分类：${findCatName(categoryTree, applied.categoryId) ?? applied.categoryId}`, onClear: () => { setCategoryId(null); setApplied(a => ({ ...a, categoryId: null })) } },
  ].filter(Boolean) as { key: string; text: string; onClear: () => void }[]

  return (
    <div className="space-y-4">
      <PageHeader
        title="补货建议"
        description="按在库、未发销售与在途采购测算补货建议；勾选带默认供应商的项可直接生成采购单草稿。"
        actions={
          <div className="flex items-center gap-2">
            {canCreatePurchase && (
              <>
                <Button
                  variant="outline"
                  disabled={selectableRows.length === 0}
                  onClick={() => toggleAll(!allSelectableChecked)}
                >
                  {allSelectableChecked ? '取消全选' : `全选可采购（${selectableRows.length}）`}
                </Button>
                <Button disabled={selectedRows.length === 0} onClick={openCreateDraftDialog}>
                  生成采购单草稿{selectedRows.length > 0 ? `（已选 ${selectedRows.length} 项）` : ''}
                </Button>
              </>
            )}
            <Button variant="outline" onClick={() => setQueryOpen(true)}>查询</Button>

            <Button variant="outline" disabled={isFetching} onClick={() => refetch()}>{isFetching ? '刷新中…' : '立即刷新'}</Button>
          </div>
        }
      />

      {createdOrders.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-success/40 bg-success/10 px-3 py-2 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium text-success-ink">已生成采购单草稿：</span>
            {createdOrders.map(o => (
              <Button key={o.id} variant="link" size="sm" className="h-auto p-0 font-mono text-xs"
                onClick={() => navigate(`/purchase/${o.id}`)}>
                {o.orderNo}（{o.supplierName} / {o.warehouseName}）
              </Button>
            ))}
          </div>
          <Button variant="ghost" size="sm" className="h-7 px-2 text-xs" onClick={() => setCreatedOrders([])}>
            关闭提示
          </Button>
        </div>
      )}

      <QueryChips chips={chips} onClearAll={reset} />

      {error instanceof ApiClientError && error.status === 403 ? (
        <EmptyState variant="no-permission" description="当前账号无权查看补货建议。" />
      ) : isError ? (
        <div role="alert">
          <QueryErrorState
            error={error}
            onRetry={() => void refetch()}
            title="补货建议加载失败"
            description="补货建议数据暂时无法加载，请点击重试或稍后再试"
          />
        </div>
      ) : (
        <DataTable fluid columnStorageKey="replenishment" virtualized
          columns={columns}
          data={list}
          loading={isLoading}
          isFetching={isFetching}
          rowKey="id"
          scrollLabel="补货建议表格"
          emptyState={chips.length ? (
            <EmptyState variant="no-result" title="没有符合条件的补货建议"
              description="可调整关键字、仓库或分类后重新查询。"
              action={<Button variant="outline" size="sm" onClick={reset}>清除筛选</Button>} />
          ) : <EmptyState variant="no-data" title="暂无待补货商品" description="当前可查看的仓库和商品没有补货建议。" />}
        />
      )}

      {!isError && !isLoading && data && <ListSummary total={total} unit="项待补货" />}

      <Dialog open={confirmOpen} onOpenChange={open => { if (!creatingOrders) setConfirmOpen(open) }}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>确认生成采购单草稿</DialogTitle>
            <DialogDescription>
              已选 {selectedRows.length} 项将按「供应商 × 仓库」自动拆分为 {groupedDrafts.length} 张采购单草稿。默认预填商品参考成本价，若存在 0 元行请在草稿中补填单价后再确认。
            </DialogDescription>
          </DialogHeader>
          <div className="max-h-64 space-y-2 overflow-y-auto py-1 text-sm">
            {unassignedSelectedProductIds.length > 0 && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning-ink">
                <span>有 {unassignedSelectedProductIds.length} 个商品尚未配置默认供应商，请先为它们指定本次采购供应商后再生成。</span>
                {canPickSupplier && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-7 px-2 text-xs"
                    onClick={() => setAssignTargetProductIds(unassignedSelectedProductIds)}
                  >
                    一键指定供应商
                  </Button>
                )}
              </div>
            )}
            {groupedDrafts.map(g => (
              <div key={g.key} className="rounded-md border bg-muted/30 px-3 py-2">
                <div className="flex items-center justify-between gap-2 font-medium">
                  <span className="break-words">{g.supplierName} → {g.warehouseName}</span>
                  <span className="shrink-0 text-xs text-muted-foreground">{g.rows.length} 个商品</span>
                </div>
                <div className="mt-1 text-xs text-muted-foreground">
                  {g.expectedDate ? `预计到货：${g.expectedDate}` : '未设置预计到货日'}
                </div>
              </div>
            ))}
          </div>
          <DialogFooter>
            <Button variant="outline" disabled={creatingOrders} onClick={() => setConfirmOpen(false)}>取消</Button>
            <Button disabled={creatingOrders || groupedDrafts.length === 0 || unassignedSelectedProductIds.length > 0} onClick={handleCreateDraftOrders}>
              {creatingOrders ? '生成中…' : `确认生成（${groupedDrafts.length} 张）`}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {assignTargetProductIds && (
        <SupplierFinder
          open={true}
          onClose={() => setAssignTargetProductIds(null)}
          onConfirm={s => {
            setAssignedSuppliers(prev => {
              const next = { ...prev }
              for (const pid of assignTargetProductIds) next[pid] = { id: s.id, name: s.name }
              return next
            })
            setAssignTargetProductIds(null)
          }}
        />
      )}

      <ReplenishmentQueryDialog
        open={queryOpen}
        initial={initialQuery}
        onClose={() => setQueryOpen(false)}
        onApply={applyQuery}
      />
    </div>
  )
}
