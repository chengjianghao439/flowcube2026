import { ReportRefresh } from '@/components/shared/ReportRefresh'
import { qty } from '@/lib/format'
import { qtyStep } from '@/lib/qtyStep'
import ListSummary from '@/components/shared/ListSummary'
import { productIdentityColumns } from '@/components/shared/productIdentityColumns'
import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useWorkspaceSearchParams } from '@/hooks/useWorkspaceSearchParams'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { AppDialog } from '@/components/shared/AppDialog'
import { SectionCard } from '@/components/shared/SectionCard'
import { SummaryStrip } from '@/components/shared/SummaryStrip'
import PageHeader from '@/components/shared/PageHeader'
import DataTable from '@/components/shared/DataTable'
import { QueryChips } from '@/components/shared/QueryChips'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { EmptyState } from '@/components/shared/EmptyState'
import { ApiClientError } from '@/api/client'
import { getReplenishmentApi, type ReplenishmentItem } from '@/api/inventory'
import { prepareProcurementTransfer } from '@/api/procurement-supply'
import { createPurchaseApi } from '@/api/purchase'
import { createRequestKey } from '@/lib/requestKey'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import { toast } from '@/lib/toast'
import ReplenishmentQueryDialog, { type ReplenishmentQueryValues } from './ReplenishmentQueryDialog'
import type { TableColumn } from '@/types'

/** 数量展示：整数带千分位，小数保留两位 */
const fmtQty = (v: unknown) => qty(v as number | null | undefined)

interface DraftPurchaseGroup {
  key: string
  supplierId: number
  supplierName: string
  warehouseId: number
  warehouseName: string
  expectedDate?: string
  rows: Array<{ row: ReplenishmentItem; orderQty: number }>
}

function resolveEffectiveQty(row: ReplenishmentItem, rawCustom?: string): number {
  if (rawCustom !== undefined && rawCustom.trim() !== '') {
    const parsed = Number(rawCustom)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
    return 0
  }
  return Number(row.suggestQty) || 0
}

function isSelectableForPurchase(row: ReplenishmentItem, rawCustom?: string) {
  return row.supplierId != null && resolveEffectiveQty(row, rawCustom) > 0
}

function buildPurchaseItemFromReplenishment(row: ReplenishmentItem, baseQty: number) {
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

export default function ProcurementReplenishmentPage() {
  const qc = useQueryClient()
  const navigate = useNavigate()
  const { can } = usePermission()
  const canCreatePurchase = can(PERMISSIONS.PURCHASE_ORDER_CREATE)
  const canCreateTransfer = can(PERMISSIONS.TRANSFER_ORDER_CREATE)
  const canEditProduct = can(PERMISSIONS.PRODUCT_VIEW) && can(PERMISSIONS.PRODUCT_UPDATE)

  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set())
  const [customQtys, setCustomQtys] = useState<Record<string, string>>({})
  const [sortState, setSortState] = useState<{ key: string; direction: 'asc' | 'desc' } | null>(null)
  const [detailRow, setDetailRow] = useState<ReplenishmentItem | null>(null)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [batchKey, setBatchKey] = useState('')
  const [creatingOrders, setCreatingOrders] = useState(false)
  const [createdOrders, setCreatedOrders] = useState<Array<{ id: number; orderNo: string; supplierName: string; warehouseName: string }>>([])

  const [searchParams] = useWorkspaceSearchParams()
  const urlKeyword = searchParams.get('keyword') ?? ''
  const [queryOpen, setQueryOpen] = useState(false)
  // 筛选草稿（查询弹窗）与生效值分离：改草稿不触发请求，点「查询」才生效；支持从仪表盘等入口携带 ?keyword= 钻取
  const [productId, setProductId] = useState<number | null>(null)
  const [productCode, setProductCode] = useState('')
  const [productName, setProductName] = useState('')
  const [warehouseId, setWarehouseId] = useState<number | null>(null)
  const [warehouseName, setWarehouseName] = useState('')
  const [categoryId, setCategoryId] = useState<number | null>(null)
  const [categoryName, setCategoryName] = useState('')
  const [applied, setApplied] = useState<{ keyword: string; productId: number | null; warehouseId: number | null; categoryId: number | null }>({
    keyword: urlKeyword,
    productId: null,
    warehouseId: null,
    categoryId: null,
  })

  useEffect(() => {
    if (!urlKeyword) return
    setApplied(prev => (prev.keyword === urlKeyword ? prev : { ...prev, keyword: urlKeyword }))
  }, [urlKeyword])

  const { data, isLoading, isFetching, isError, error, refetch } = useQuery({
    queryKey: ['replenishment', applied],
    queryFn: () => getReplenishmentApi({
      page: 1,
      pageSize: 500,
      mode: 'unified',
      keyword: applied.keyword || undefined,
      productId: applied.productId ?? undefined,
      warehouseId: applied.warehouseId ?? undefined,
      categoryId: applied.categoryId ?? undefined,
    }),
  })

  const list = useMemo(() => data?.list ?? [], [data?.list])
  const total = data?.pagination?.total ?? 0
  const isTruncated = Boolean((data as { truncated?: boolean } | undefined)?.truncated) || total > list.length

  const sortedList = useMemo(() => {
    if (!sortState) return list
    const { key, direction } = sortState
    const dir = direction === 'asc' ? 1 : -1
    const numericOf = (r: ReplenishmentItem) => {
      if (key === 'available') return Number(r.available || 0)
      if (key === 'grossDemand') return Number(r.grossDemand ?? r.confirmedDemand ?? 0)
      if (key === 'inTransit') return Number(r.inTransit || 0) + Number(r.provisionalCoverage || 0)
      if (key === 'reorderPoint') return Number(r.reorderPoint || 0)
      if (key === 'suggestQty') return resolveEffectiveQty(r, customQtys[r.id])
      return 0
    }
    return [...list].sort((a, b) => (numericOf(a) - numericOf(b)) * dir || a.productId - b.productId || a.warehouseId - b.warehouseId)
  }, [list, sortState, customQtys])

  function handleSortChange(key: string) {
    setSortState(prev => {
      if (!prev || prev.key !== key) return { key, direction: key === 'available' ? 'asc' : 'desc' }
      if (prev.direction === (key === 'available' ? 'asc' : 'desc')) {
        return { key, direction: prev.direction === 'asc' ? 'desc' : 'asc' }
      }
      return null
    })
  }

  const selectableRows = useMemo(
    () => list.filter(row => isSelectableForPurchase(row, customQtys[row.id])),
    [list, customQtys],
  )
  const defaultSelectableRows = useMemo(
    () => selectableRows.filter(row => !row.coveredByOtherWarehouses),
    [selectableRows],
  )
  const selectedRows = useMemo(
    () => selectableRows
      .filter(r => selectedIds.has(r.id))
      .map(row => ({ row, orderQty: resolveEffectiveQty(row, customQtys[row.id]) })),
    [selectableRows, selectedIds, customQtys],
  )
  const allDefaultChecked = defaultSelectableRows.length > 0 && defaultSelectableRows.every(r => selectedIds.has(r.id))
  const shouldUncheckAll = allDefaultChecked || (defaultSelectableRows.length === 0 && selectedRows.length > 0)

  const groupedDrafts = useMemo<DraftPurchaseGroup[]>(() => {
    const map = new Map<string, DraftPurchaseGroup>()
    for (const item of selectedRows) {
      const { row } = item
      if (row.supplierId == null) continue
      const key = `${row.supplierId}:${row.warehouseId}`
      let group = map.get(key)
      if (!group) {
        group = {
          key,
          supplierId: row.supplierId,
          supplierName: row.supplierName || `供应商#${row.supplierId}`,
          warehouseId: row.warehouseId,
          warehouseName: row.warehouseName,
          expectedDate: row.expectedArrival || undefined,
          rows: [],
        }
        map.set(key, group)
      }
      group.rows.push(item)
      if (row.expectedArrival && (!group.expectedDate || row.expectedArrival < group.expectedDate)) {
        group.expectedDate = row.expectedArrival
      }
    }
    return Array.from(map.values())
  }, [selectedRows])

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
    setSelectedIds(new Set(defaultSelectableRows.map(r => r.id)))
  }

  function handleCustomQtyChange(row: ReplenishmentItem, raw: string) {
    setCustomQtys(prev => ({ ...prev, [row.id]: raw }))
    const parsed = Number(raw)
    if (row.supplierId != null && raw.trim() !== '' && Number.isFinite(parsed) && parsed > 0) {
      setSelectedIds(prev => {
        if (prev.has(row.id)) return prev
        const next = new Set(prev)
        next.add(row.id)
        return next
      })
    } else if (raw.trim() !== '' && (!Number.isFinite(parsed) || parsed <= 0)) {
      setSelectedIds(prev => {
        if (!prev.has(row.id)) return prev
        const next = new Set(prev)
        next.delete(row.id)
        return next
      })
    }
  }

  function resetRowQty(id: string) {
    setCustomQtys(prev => {
      const next = { ...prev }
      delete next[id]
      return next
    })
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
            remark: '由采购计划与补货转入',
            items: group.rows.map(({ row, orderQty }) => buildPurchaseItemFromReplenishment(row, orderQty)),
          }, `${batchKey}:${group.key}`)
          succeeded.push({
            id: res.id,
            orderNo: res.orderNo,
            supplierName: group.supplierName,
            warehouseName: group.warehouseName,
            rowIds: group.rows.map(({ row }) => row.id),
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
        setCustomQtys(prev => {
          const next = { ...prev }
          for (const id of doneIds) delete next[id]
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
      width: 48,
      align: 'center' as const,
      render: (_: unknown, r: ReplenishmentItem) => {
        const selectable = isSelectableForPurchase(r, customQtys[r.id])
        const title = r.supplierId == null
          ? '请先在商品档案中配置默认供应商'
          : !selectable
            ? '建议补货量为 0'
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
    { ...productIdentityColumns({ compact: true })[0], title: '商品信息', width: 270 },
    { key: 'warehouseName', title: '仓库', width: 108, render: (_, r) => (
      <span className="break-words text-foreground">{r.warehouseName}</span>
    ) },
    { key: 'supplierName', title: '供应商', width: 132, render: (_, r) => (
      r.supplierName ? (
        <span className="break-words text-foreground">{r.supplierName}</span>
      ) : canEditProduct ? (
        <button
          type="button"
          title="前往商品档案配置默认供应商"
          onClick={() => navigate(`/products/${r.productId}`)}
          className="text-left text-xs text-warning-ink underline underline-offset-2 hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          未设默认供应商
        </button>
      ) : (
        <span className="text-xs text-warning-ink">未设默认供应商</span>
      )
    ) },
    { key: 'available', title: '现货', width: 108, align: 'right', sortable: true, render: (_, r) => {
      const otherAvail = Number(r.otherWarehouseAvailable ?? 0)
      const otherTip = otherAvail > 0
        ? (r.otherWarehouseStock?.length
          ? `他仓可用：${r.otherWarehouseStock.map(w => `${w.warehouseName} ${fmtQty(w.available)}`).join('、')}（全仓可用 ${fmtQty(r.available + otherAvail)}）`
          : `他仓可用 ${fmtQty(otherAvail)}（全仓可用 ${fmtQty(r.available + otherAvail)}）`)
        : undefined
      return (
        <div className="flex flex-col items-end gap-0.5 leading-tight">
          <span className={`tabular-nums font-medium ${r.available <= 0 || r.available < r.confirmedDemand ? 'text-destructive-ink' : 'text-foreground'}`}>
            {fmtQty(r.available)}
          </span>
          {otherAvail > 0 && (
            <span title={otherTip} className="text-[11px] text-info-ink tabular-nums">
              他仓 {fmtQty(otherAvail)}
            </span>
          )}
        </div>
      )
    } },
    { key: 'grossDemand', title: '需求', width: 92, align: 'right', sortable: true, render: (_, r) => {
      const demand = Number(r.grossDemand ?? r.confirmedDemand ?? 0)
      if (demand === 0 && (r.triggerSource === 'replenishment' || r.targetStock > 0)) {
        return <span title={`按目标库存 ${fmtQty(r.targetStock)} 补齐`} className="tabular-nums text-muted-foreground">—</span>
      }
      return <span className="tabular-nums text-foreground">{fmtQty(demand)}</span>
    } },
    { key: 'inTransit', title: '未到货', width: 92, align: 'right', sortable: true, render: (_, r) => {
      const incoming = Number(r.inTransit || 0) + Number(r.provisionalCoverage || 0)
      const tip = `在途采购 ${fmtQty(r.inTransit)}，采购草稿/计划 ${fmtQty(r.provisionalCoverage)}`
      return (
        <span title={tip} className={`tabular-nums ${incoming > 0 ? 'font-medium text-info-ink' : 'text-muted-foreground'}`}>
          {fmtQty(incoming)}
        </span>
      )
    } },
    { key: 'reorderPoint', title: '补货点', width: 92, align: 'right', sortable: true, render: (_, r) => (
      <span className="tabular-nums text-foreground">{fmtQty(r.reorderPoint)}</span>
    ) },
    { key: 'suggestQty', title: '建议补货', width: 156, align: 'right', sortable: true, render: (v, r) => {
      if (!canCreatePurchase || r.supplierId == null) {
        return (
          <div className="flex flex-col items-end gap-0.5 leading-tight">
            <span className="tabular-nums font-semibold text-primary">
              {fmtQty(v)}<span className="ml-1 text-xs font-normal text-muted-foreground">{r.unit}</span>
            </span>
            {r.coveredByOtherWarehouses && (
              <span title="他仓可用现货已覆盖本次净缺口，可先核对调拨或换仓发货" className="text-[11px] font-medium text-warning-ink">
                他仓够调
              </span>
            )}
          </div>
        )
      }
      const allowDecimal = r.allowDecimalQty !== false
      const isModified = customQtys[r.id] !== undefined && Number(customQtys[r.id]) !== Number(r.suggestQty)
      const inputVal = customQtys[r.id] !== undefined ? customQtys[r.id] : String(r.suggestQty)
      return (
        <div className="flex flex-col items-end gap-1">
          <div
            className="fc-inline-qty"
            data-modified={isModified ? 'true' : undefined}
            onClick={e => {
              const input = e.currentTarget.querySelector('input')
              if (input && e.target !== input) input.focus()
            }}
          >
            <Input
              quantity
              type="number"
              min="0"
              step={qtyStep(allowDecimal)}
              aria-label={`${r.productName} 建议补货`}
              value={inputVal}
              onChange={e => handleCustomQtyChange(r, e.target.value)}
              className={`fc-composite-input tabular-nums font-semibold ${r.coveredByOtherWarehouses && !isModified ? 'text-foreground' : 'text-primary'}`}
            />
            <span className="shrink-0 select-none text-xs font-normal text-muted-foreground">{r.unit}</span>
          </div>
          {(r.coveredByOtherWarehouses || isModified) && (
            <div className="flex items-center justify-end gap-2 pr-2 leading-none">
              {r.coveredByOtherWarehouses && (
                <span title="他仓可用现货已覆盖本次净缺口，默认不计入全选，可先核对调拨或换仓发货" className="text-[11px] font-medium text-warning-ink">
                  他仓够调
                </span>
              )}
              {isModified && (
                <button
                  type="button"
                  onClick={() => resetRowQty(r.id)}
                  className="text-[11px] text-muted-foreground underline underline-offset-2 hover:text-foreground"
                >
                  恢复 {fmtQty(r.suggestQty)}
                </button>
              )}
            </div>
          )}
        </div>
      )
    } },
    { key: 'id', title: '操作', width: 96, render: (_, r) => (
      <Button type="button" variant="outline" size="sm" onClick={() => setDetailRow(r)}>
        详情
      </Button>
    ) },
  ]

  // 查询弹窗初始值
  const initialQuery = useMemo<ReplenishmentQueryValues>(() => ({
    productId,
    productCode,
    productName,
    warehouseId,
    warehouseName,
    categoryId,
    categoryName,
  }), [productId, productCode, productName, warehouseId, warehouseName, categoryId, categoryName])

  function applyQuery(v: ReplenishmentQueryValues) {
    setProductId(v.productId)
    setProductCode(v.productId ? v.productCode : '')
    setProductName(v.productId ? v.productName : '')
    setWarehouseId(v.warehouseId)
    setWarehouseName(v.warehouseId ? v.warehouseName : '')
    setCategoryId(v.categoryId)
    setCategoryName(v.categoryId ? v.categoryName : '')
    setApplied(prev => ({
      keyword: v.productId ? '' : prev.keyword,
      productId: v.productId,
      warehouseId: v.warehouseId,
      categoryId: v.categoryId,
    }))
    setQueryOpen(false)
  }

  function reset() {
    setProductId(null)
    setProductCode('')
    setProductName('')
    setWarehouseId(null)
    setWarehouseName('')
    setCategoryId(null)
    setCategoryName('')
    setApplied({ keyword: '', productId: null, warehouseId: null, categoryId: null })
  }

  // 当前生效筛选摘要（可逐项移除）
  const chips = [
    applied.keyword && { key: 'keyword', text: `关键字：${applied.keyword}`, onClear: () => setApplied(a => ({ ...a, keyword: '' })) },
    applied.productId && {
      key: 'product',
      text: `商品：${productName || `#${applied.productId}`}${productCode ? ` (${productCode})` : ''}`,
      onClear: () => { setProductId(null); setProductCode(''); setProductName(''); setApplied(a => ({ ...a, productId: null })) },
    },
    applied.warehouseId && { key: 'warehouse', text: `仓库：${warehouseName || `#${applied.warehouseId}`}`, onClear: () => { setWarehouseId(null); setWarehouseName(''); setApplied(a => ({ ...a, warehouseId: null })) } },
    applied.categoryId && { key: 'category', text: `分类：${categoryName || `#${applied.categoryId}`}`, onClear: () => { setCategoryId(null); setCategoryName(''); setApplied(a => ({ ...a, categoryId: null })) } },
  ].filter(Boolean) as { key: string; text: string; onClear: () => void }[]

  const detailIncoming = detailRow ? Number(detailRow.inTransit || 0) + Number(detailRow.provisionalCoverage || 0) : 0
  const detailDemand = detailRow ? Number(detailRow.grossDemand ?? detailRow.confirmedDemand ?? 0) : 0
  const detailIsPureWaterline = Boolean(detailRow && detailDemand === 0 && (detailRow.triggerSource === 'replenishment' || detailRow.targetStock > 0))
  const detailOtherStock = detailRow?.otherWarehouseStock?.length
    ? detailRow.otherWarehouseStock
    : (detailRow?.transferCandidates?.map(c => ({ warehouseId: c.warehouseId, warehouseName: c.warehouseName, available: c.quantity, onHand: c.quantity })) ?? [])
  const detailOtherAvail = detailRow
    ? Number(detailRow.otherWarehouseAvailable ?? detailOtherStock.reduce((sum, w) => sum + w.available, 0))
    : 0
  const selectAllTitle = defaultSelectableRows.length === 0 && selectableRows.length > 0
    ? '当前待补货项他仓现货均够调，如需采购请手动勾选'
    : defaultSelectableRows.length < selectableRows.length
      ? '自动跳过「他仓够调」项，避免重复采购'
      : undefined

  return (
    <div className="space-y-4">
      <PageHeader
        title="采购计划与补货"
        description="按现货、需求、未到货与补货点自动测算建议补货量，勾选后直接生成采购单草稿。"
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {canCreatePurchase && (
              <Button
                variant="outline"
                title={selectAllTitle}
                disabled={defaultSelectableRows.length === 0 && selectedRows.length === 0}
                onClick={() => toggleAll(!shouldUncheckAll)}
              >
                {shouldUncheckAll ? '取消全选' : '全选'}
              </Button>
            )}
            <Button variant="outline" onClick={() => setQueryOpen(true)}>查询</Button>
            <ReportRefresh busy={isFetching} onRefresh={() => void refetch()} />
            {canCreatePurchase && (
              <Button disabled={selectedRows.length === 0} onClick={openCreateDraftDialog}>
                生成采购单草稿{selectedRows.length > 0 ? `（已选 ${selectedRows.length} 项）` : ''}
              </Button>
            )}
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
        <EmptyState variant="no-permission" description="当前账号无权查看采购计划与补货。" />
      ) : isError ? (
        <div role="alert">
          <QueryErrorState
            error={error}
            onRetry={() => void refetch()}
            title="采购计划与补货加载失败"
            description="采购与补货测算数据暂时无法加载，请点击重试或稍后再试"
          />
        </div>
      ) : (
        <DataTable fluid columnStorageKey="procurement-replenishment-v5" virtualized preserveFocus
          columns={columns}
          data={sortedList}
          sortKey={sortState?.key}
          sortDirection={sortState?.direction}
          onSortChange={handleSortChange}
          loading={isLoading}
          isFetching={isFetching}
          rowKey="id"
          scrollLabel="采购计划与补货表格"
          emptyState={chips.length > 0 ? (
            <EmptyState variant="no-result" title="没有符合条件的待补货商品"
              description="可调整关键字、仓库或分类后重新查询。"
              action={<Button variant="outline" size="sm" onClick={reset}>清除筛选</Button>} />
          ) : <EmptyState variant="no-data" title="暂无待补货商品" description="当前授权仓库内没有需要补货的商品。" />}
        />
      )}

      {!isError && !isLoading && data && (
        isTruncated ? (
          <p role="status" className="text-xs text-muted-foreground tabular-nums">
            当前仅展示前 {list.length.toLocaleString()} / 共 {total.toLocaleString()} 项待补货，请按仓库或分类缩小查询范围。
          </p>
        ) : (
          <ListSummary total={total} unit="项待补货" />
        )
      )}

      {/* 极简商品补货详情弹窗（复用 AppDialog + SummaryStrip + SectionCard） */}
      <AppDialog
        open={detailRow !== null}
        onOpenChange={open => { if (!open) setDetailRow(null) }}
        dialogId="procurement-row-detail"
        formDialog
        sizeToContent
        resizable={false}
        descriptionInHeader
        defaultWidth={580}
        title={detailRow ? (
          <span className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <span>{detailRow.productName}</span>
            <span className="text-xs font-normal text-muted-foreground">
              {detailRow.productCode} · {detailRow.warehouseName}
            </span>
          </span>
        ) : '补货详情'}
        description={detailRow?.supplierName ? `默认供应商：${detailRow.supplierName}` : '未配置默认供应商'}
        footer={
          <div className="flex justify-end">
            <Button type="button" variant="outline" onClick={() => setDetailRow(null)}>关闭</Button>
          </div>
        }
      >
        {detailRow && (
          <div className="space-y-4">
            <SummaryStrip
              items={[
                { label: '本仓现货', value: `${fmtQty(detailRow.available)} ${detailRow.unit}` },
                { label: '需求', value: detailIsPureWaterline ? '—' : `${fmtQty(detailDemand)} ${detailRow.unit}` },
                { label: '未到货', value: `${fmtQty(detailIncoming)} ${detailRow.unit}` },
                { label: '建议补货', value: `${fmtQty(detailRow.suggestQty)} ${detailRow.unit}`, tone: 'text-primary' },
              ]}
            />
            {detailOtherStock.length > 0 && (
              <SectionCard compact title="他仓可用现货" contentClassName="space-y-2">
                {detailRow.coveredByOtherWarehouses ? (
                  <p className="rounded-md bg-warning/10 px-3 py-2 text-xs text-warning-ink tabular-nums">
                    他仓共可用 {fmtQty(detailOtherAvail)} {detailRow.unit}（全仓可用 {fmtQty(detailRow.available + detailOtherAvail)} {detailRow.unit}），已覆盖本次净缺口，可先核对调拨或换仓发货。
                  </p>
                ) : (
                  <p className="text-xs text-muted-foreground tabular-nums">
                    他仓共可用 {fmtQty(detailOtherAvail)} {detailRow.unit}，全仓可用 {fmtQty(detailRow.available + detailOtherAvail)} {detailRow.unit}。
                  </p>
                )}
                {detailOtherStock.map(w => {
                  const candidate = detailRow.transferCandidates?.find(c => c.warehouseId === w.warehouseId)
                  const transferQty = candidate?.quantity ?? Math.min(w.available, detailRow.netRequirement > 0 ? detailRow.netRequirement : detailRow.suggestQty)
                  return (
                    <div key={w.warehouseId} className="flex items-center justify-between gap-3 rounded-md bg-muted/40 px-3 py-2 text-xs">
                      <span className="font-medium text-foreground tabular-nums">
                        {w.warehouseName}：可用 {fmtQty(w.available)} {detailRow.unit}
                        {candidate && candidate.quantity > 0 && candidate.quantity < w.available
                          ? `（富余可调 ${fmtQty(candidate.quantity)} ${detailRow.unit}）`
                          : ''}
                      </span>
                      {canCreateTransfer && transferQty > 0 && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="h-7 px-2.5 text-xs"
                          onClick={() => {
                            setDetailRow(null)
                            navigate(prepareProcurementTransfer(detailRow, candidate ?? {
                              warehouseId: w.warehouseId,
                              warehouseName: w.warehouseName,
                              quantity: transferQty,
                              arrivalCondition: '需人工确认出库、运输和上架时间；确认前不抵扣采购需求',
                              expectedArrival: null,
                            }))
                          }}
                        >
                          核对调拨单
                        </Button>
                      )}
                    </div>
                  )
                })}
              </SectionCard>
            )}
            <SectionCard compact title="补货参考">
              <section aria-label="补货点参考">
                <dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-2 text-xs">
                  <dt className="text-muted-foreground">水位补货建议（目标 {fmtQty(detailRow.targetStock)} / 补货点 {fmtQty(detailRow.reorderPoint)}）</dt>
                  <dd className="text-right font-medium tabular-nums text-foreground">
                    {detailRow.replenishmentTriggered ? `${fmtQty(detailRow.replenishmentSuggestQty ?? detailRow.suggestQty)} ${detailRow.unit}` : '未触发'}
                  </dd>
                  <dt className="text-muted-foreground">销量预测建议</dt>
                  <dd className="text-right font-medium tabular-nums text-foreground">
                    {detailRow.forecastTriggered ? `${fmtQty(detailRow.forecastSuggestQty ?? 0)} ${detailRow.unit}` : '未触发'}
                  </dd>
                  <dt className="text-muted-foreground">在途采购 / 草稿与计划</dt>
                  <dd className="text-right font-medium tabular-nums text-foreground">
                    {fmtQty(detailRow.inTransit)} / {fmtQty(detailRow.provisionalCoverage)} {detailRow.unit}
                  </dd>
                  <dt className="text-muted-foreground">安全库存</dt>
                  <dd className="text-right font-medium tabular-nums text-foreground">{fmtQty(detailRow.safetyStock)} {detailRow.unit}</dd>
                  <dt className="text-muted-foreground">日均销量</dt>
                  <dd className="text-right font-medium tabular-nums text-foreground">{fmtQty(detailRow.adu)} {detailRow.unit}</dd>
                  <dt className="text-muted-foreground">采购提前期</dt>
                  <dd className="text-right font-medium tabular-nums text-foreground">{detailRow.leadTimeDays} 天</dd>
                </dl>
              </section>
            </SectionCard>
          </div>
        )}
      </AppDialog>

      <AppDialog
        open={confirmOpen}
        onOpenChange={open => { if (!creatingOrders) setConfirmOpen(open) }}
        dialogId="procurement-create-drafts"
        formDialog
        sizeToContent
        resizable={false}
        descriptionInHeader
        defaultWidth={520}
        title="确认生成采购单草稿"
        description={`已选 ${selectedRows.length} 项将按「供应商 × 仓库」自动拆分为 ${groupedDrafts.length} 张采购单草稿。`}
        footer={
          <div className="flex justify-end gap-2">
            <Button variant="outline" disabled={creatingOrders} onClick={() => setConfirmOpen(false)}>取消</Button>
            <Button disabled={creatingOrders || groupedDrafts.length === 0} onClick={handleCreateDraftOrders}>
              {creatingOrders ? '生成中…' : `确认生成（${groupedDrafts.length} 张）`}
            </Button>
          </div>
        }
      >
        <div className="space-y-2.5 text-sm">
          {groupedDrafts.map(g => (
            <SectionCard compact key={g.key} contentClassName="py-2.5">
              <div className="flex items-center justify-between gap-2 font-medium">
                <span className="break-words">{g.supplierName} → {g.warehouseName}</span>
                <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{g.rows.length} 个商品</span>
              </div>
              {g.expectedDate && (
                <div className="mt-1 text-xs text-muted-foreground">预计到货：{g.expectedDate}</div>
              )}
            </SectionCard>
          ))}
        </div>
      </AppDialog>

      <ReplenishmentQueryDialog
        open={queryOpen}
        initial={initialQuery}
        onClose={() => setQueryOpen(false)}
        onApply={applyQuery}
      />
    </div>
  )
}
