import { qty } from '@/lib/format'
import ListSummary from '@/components/shared/ListSummary'
import { ProcurementArrivalStatus } from '@/components/shared/ProcurementSupplyExplanation'
import ProcurementSupplyDetails from '@/components/shared/ProcurementSupplyDetails'
import { productIdentityColumns } from '@/components/shared/productIdentityColumns'
import { useMemo, useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import PageHeader from '@/components/shared/PageHeader'
import DataTable from '@/components/shared/DataTable'
import { QueryChips } from '@/components/shared/QueryChips'
import { Button } from '@/components/ui/button'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { EmptyState } from '@/components/shared/EmptyState'
import { ApiClientError } from '@/api/client'
import { getReplenishmentApi, saveStockPoliciesApi, type ReplenishmentItem } from '@/api/inventory'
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

export default function ReplenishmentPage() {
  const qc = useQueryClient()
  const { can } = usePermission()
  const canAdjustInventory = can(PERMISSIONS.INVENTORY_ADJUST)

  // 采纳「建议补货点」：把该行的建议补货点写回补货策略（仅更新 reorder_point，不覆盖 safety/target）
  const { mutate: adoptReorder, isPending: adopting } = useMutation({
    mutationFn: ({ row }: { row: ReplenishmentItem }) => saveStockPoliciesApi([
      { productId: row.productId, warehouseId: row.warehouseId, safetyStock: row.safetyStock, targetStock: row.targetStock, reorderPoint: Math.ceil(row.suggestReorderPoint) },
    ]),
    onSuccess: () => { toast.success('已采纳建议补货点'); qc.invalidateQueries({ queryKey: ['replenishment'] }) },
    onError: (e: Error) => toast.error(e.message),
  })

  const [queryOpen, setQueryOpen] = useState(false)
  // 筛选草稿（查询弹窗）与生效值分离：改草稿不触发请求，点「查询」才生效
  const [keyword, setKeyword] = useState('')
  const [warehouseId, setWarehouseId] = useState<number | null>(null)
  const [warehouseName, setWarehouseName] = useState('')
  const [categoryId, setCategoryId] = useState<number | null>(null)
  const [applied, setApplied] = useState<{ keyword: string; warehouseId: number | null; categoryId: number | null }>({ keyword: '', warehouseId: null, categoryId: null })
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

  const list = data?.list ?? []
  const total = data?.pagination?.total ?? 0

  const columns: TableColumn<ReplenishmentItem>[] = [
    { ...productIdentityColumns({ compact: true })[0], width: 250 },
    { key: 'warehouseName', title: '仓库', width: 112 },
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
        description="按在库、未发销售与在途采购测算补货建议。"
        actions={
          <div className="flex items-center gap-2">
            <Button variant="outline" onClick={() => setQueryOpen(true)}>查询</Button>

            <Button variant="outline" disabled={isFetching} onClick={() => refetch()}>{isFetching ? '刷新中…' : '立即刷新'}</Button>
          </div>
        }
      />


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


      <ReplenishmentQueryDialog
        open={queryOpen}
        initial={initialQuery}
        onClose={() => setQueryOpen(false)}
        onApply={applyQuery}
      />
    </div>
  )
}
