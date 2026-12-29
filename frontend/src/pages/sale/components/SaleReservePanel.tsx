import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { PackageSearch } from 'lucide-react'
import { ConfirmDialog } from '@/components/shared/ConfirmDialog'
import { UnsavedBadge } from '@/components/shared/EditModeBadge'
import { useDialogDraftGuard } from '@/hooks/useDialogDraftGuard'
import { ReportTable } from '@/components/shared/ReportTable'
import OrdinarySaleRecoveryNotice from './OrdinarySaleRecoveryNotice'
import { ProductIdentitySummary } from '@/components/shared/ProductIdentitySummary'
import { SectionCard } from '@/components/shared/SectionCard'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { OrderFieldError } from '@/components/shared/OrderFieldError'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { getFulfillment } from '@/api/fulfillment'
import { ApiClientError } from '@/api/client'
import { useSaleReservePreview, useSaleAllocation } from '@/hooks/useSale'
import { queryKeys } from '@/lib/queryKeys'
import { creditAmount, money, qty } from '@/lib/format'
import { formatDisplayDate } from '@/lib/dateTime'
import { hasFrozenSaleAmount } from '@/lib/saleCommercialDisplay'
import { qtyStep, roundQuantity } from '@/lib/qtyStep'
import { cn } from '@/lib/utils'
import { clampAllocationQty, isAllocationQtyValid } from './saleAllocation'
import type { ReserveItemOverride, ReserveSplitRequest, SaleOrder } from '@/types/sale'
import {
  changedSource, hasDraft, initialEdit, matchesRelease, previewBasis, retainDraft,
  type EditRowState, type SplitDraft, type UnifiedSupplyRow, type WarehouseOption,
} from './saleReservationDraft'
import type { StockShortageItem } from './StockShortageDialog'

interface Props {
  orderId: number
  order?: SaleOrder
  shipDate?: string | null
  canReserve?: boolean
  canRelease?: boolean
  active?: boolean
  defaultEditing?: boolean
  extraActions?: React.ReactNode
  onSaved?: () => void
  onProtectionChange?: (protectedDraft: boolean) => void
  onShortage: (orderId: number, shortages: StockShortageItem[]) => void
}

function shortDate(ymd?: string | null) {
  if (!ymd) return null
  const text = formatDisplayDate(ymd)
  return text.length >= 10 ? text.slice(5, 10) : text
}

function resolveWarehouseMetrics(wh: WarehouseOption | undefined, fallback: UnifiedSupplyRow) {
  const stockQty = wh?.quantity ?? fallback.stockQty
  const expectedQty = wh?.expected ?? fallback.expectedQty
  const available = wh?.available ?? fallback.availableQty
  const expectedAvailable = wh?.expectedAvailable
    ?? (wh ? Math.min(wh.expected ?? 0, available) : fallback.expectedAvailable)
  const physicalAvailable = wh?.physicalAvailable
    ?? (wh ? Math.max(0, roundQuantity(available - expectedAvailable)) : fallback.physicalAvailable)
  const earliestExpectedDate = wh?.earliestExpectedDate ?? (wh ? null : fallback.earliestExpectedDate)
  const pickable = wh?.pickableQuantity ?? (wh ? Math.min(physicalAvailable, stockQty) : fallback.pickableQty)
  const totalWhReserved = wh?.reserved ?? fallback.totalReservedInWarehouse
  return {
    stockQty,
    expectedQty,
    available,
    physicalAvailable,
    expectedAvailable,
    earliestExpectedDate,
    pickable,
    totalWhReserved,
  }
}

function clampByPolicy(val: number, maxCap: number, allowDecimal: boolean) {
  if (val <= 0) return 0
  return allowDecimal === false
    ? Math.max(0, Math.floor(Math.min(val, maxCap) + 1e-6))
    : clampAllocationQty(val, maxCap)
}

function maxTargetForRow(row: UnifiedSupplyRow, available: number, canReserve: boolean, maxOrderForRow: number) {
  if (!canReserve) return row.reservedQty
  const remainByOrder = Math.max(0, roundQuantity(maxOrderForRow - row.reservedQty))
  const addable = Math.min(remainByOrder, available)
  const safeAdd = clampByPolicy(addable, maxOrderForRow, row.allowDecimalQty)
  return roundQuantity(row.reservedQty + safeAdd)
}

function minTargetForRow(row: UnifiedSupplyRow, canRelease: boolean) {
  if (!canRelease) return row.reservedQty
  return Math.max(0, row.dispatchedQty)
}

function statusMeta(orderStatus: number | undefined, orderedQty: number, reservedQty: number, shippedQty: number) {
  if (orderStatus === 5) return { label: '已取消', tone: 'danger' as const }
  if (orderStatus === 4 || (orderedQty > 0 && shippedQty >= orderedQty - 1e-6)) return { label: '已发完', tone: 'success' as const }
  if (reservedQty >= orderedQty - 1e-6 && orderedQty > 0) return { label: '已占齐', tone: 'success' as const }
  if (reservedQty > 0) return { label: '部分占用', tone: 'warning' as const }
  return { label: '未占用', tone: 'draft' as const }
}

/**
 * 销售单「供需与交期」统一占库面板：
 * - 查看态：只读展示 7 列（商品信息、发货仓库、订单数量、库存总数、可用数量、占用库存数量、状态）；
 * - 编辑态：支持自由调整占用数量、按可用库存（现货优先 + 顺延采购在途）占库、以及同商品「+ 分仓」拆行占库。
 */
export default function SaleReservePanel({
  orderId,
  order,
  shipDate,
  canReserve = true,
  canRelease = false,
  active = true,
  defaultEditing = false,
  extraActions,
  onSaved,
  onProtectionChange,
  onShortage,
}: Props) {
  const qc = useQueryClient()
  const [editing, setEditing] = useState(defaultEditing)
  const [saving, setSaving] = useState(false)
  const [rejectedFor, setRejectedFor] = useState<number | null>(null)
  const [releasedFor, setReleasedFor] = useState<number | null>(null)
  const [editRows, setEditRows] = useState<Record<number, EditRowState>>({})
  const [splitsByItem, setSplitsByItem] = useState<Record<number, SplitDraft[]>>({})
  const editOrderId = useRef<number | null>(null)
  const splitSeq = useRef(0)
  const submitting = useRef(false)

  const orderStatus = order?.status
  const canFetchPreview = editing && canReserve && (orderStatus === undefined || [1, 3, 6].includes(orderStatus))
  const canEdit = (canReserve && (orderStatus === undefined || [1, 3, 6].includes(orderStatus)))
    || (canRelease && orderStatus !== undefined && [2, 3, 6].includes(orderStatus))

  const fulfillmentQuery = useQuery({
    queryKey: ['fulfillment', 'sale', orderId],
    queryFn: ({ signal }) => getFulfillment('sale', orderId, signal),
    enabled: active && !canFetchPreview && !!orderId,
    staleTime: 0,
    refetchOnMount: 'always',
  })

  const previewQuery = useSaleReservePreview(orderId, active && canFetchPreview)
  const { reserve, release } = useSaleAllocation(orderId)
  const busy = reserve.isPending || release.isPending || saving
  const recoveryBlocked = !!reserve.recovery?.blocked
  const frozen = busy || recoveryBlocked

  const preview = canFetchPreview ? previewQuery.data : undefined
  const credit = preview?.credit ?? null
  const fulfillmentLocked = preview?.warehouseChangesLocked === true || (!!order && hasFrozenSaleAmount(order))
  const creditLocked = credit?.originalWarehouseOnly === true
  const warehouseChangesLocked = fulfillmentLocked || creditLocked
  const supportsSplit = canFetchPreview && !warehouseChangesLocked && order?.commercialModel !== 'kit-v1'

  const orderItemById = useMemo(
    () => new Map((order?.items ?? []).map(it => [Number(it.id), it])),
    [order?.items],
  )

  const unifiedRows = useMemo<UnifiedSupplyRow[]>(() => {
    if (canFetchPreview && preview?.items) {
      return preview.items.map(item => {
        const orderItem = orderItemById.get(item.itemId)
        const wh = item.warehouses.find(w => w.warehouseId === item.currentWarehouseId)
        const available = wh?.available ?? 0
        const expected = wh?.expected ?? 0
        const expectedAvailable = wh?.expectedAvailable ?? Math.min(expected, available)
        const physicalAvailable = wh?.physicalAvailable ?? Math.max(0, roundQuantity(available - expectedAvailable))
        return {
          itemId: item.itemId,
          productId: item.productId,
          productCode: item.productCode,
          productName: item.productName,
          articleNumber: item.articleNumber,
          spec: item.spec,
          color: item.color,
          unit: item.unit,
          allowDecimalQty: item.allowDecimalQty !== false,
          orderedQty: item.quantity,
          reservedQty: item.reservedQty,
          dispatchedQty: Number(orderItem?.dispatchedQty ?? 0),
          shippedQty: Number(orderItem?.shippedQty ?? 0),
          remainToReserve: item.remainToReserve,
          currentWarehouseId: item.currentWarehouseId,
          currentWarehouseName: item.currentWarehouseName,
          stockQty: wh?.quantity ?? 0,
          expectedQty: expected,
          physicalAvailable,
          expectedAvailable,
          availableQty: available,
          earliestExpectedDate: wh?.earliestExpectedDate ?? null,
          totalReservedInWarehouse: wh?.reserved ?? 0,
          pickableQty: wh?.pickableQuantity ?? physicalAvailable,
          boundQty: item.boundQty ?? 0,
          boundExpectedDate: item.boundExpectedDate ?? null,
          warehouses: item.warehouses,
        }
      })
    }
    const deliveryItems = fulfillmentQuery.data?.delivery?.items ?? []
    if (deliveryItems.length > 0) {
      return deliveryItems.map(item => {
        const orderItem = orderItemById.get(item.id)
        const orderedQty = item.orderedQty ?? Number(orderItem?.quantity ?? item.remaining)
        const reservedQty = item.reservedQty ?? Number(orderItem?.reservedQty ?? Math.max(0, orderedQty - item.shortage))
        const expectedQty = item.expectedQty ?? 0
        const availableQty = item.availableQty ?? item.physical
        const expectedAvailable = item.expectedAvailable ?? 0
        const physicalAvailable = item.physicalAvailable ?? Math.max(0, roundQuantity(availableQty - expectedAvailable))
        return {
          itemId: item.id,
          productId: item.productId,
          productCode: item.productCode,
          productName: item.productName,
          articleNumber: item.articleNumber,
          spec: item.spec,
          color: item.color,
          unit: item.unit,
          allowDecimalQty: orderItem?.allowDecimalQty !== false,
          orderedQty,
          reservedQty,
          dispatchedQty: Number(orderItem?.dispatchedQty ?? 0),
          shippedQty: item.shippedQty ?? Number(orderItem?.shippedQty ?? 0),
          remainToReserve: Math.max(0, roundQuantity(orderedQty - reservedQty)),
          currentWarehouseId: item.warehouseId,
          currentWarehouseName: item.warehouseName,
          stockQty: item.stockQty ?? item.physical,
          expectedQty,
          physicalAvailable,
          expectedAvailable,
          availableQty,
          earliestExpectedDate: item.earliestExpectedDate ?? null,
          totalReservedInWarehouse: 0,
          pickableQty: physicalAvailable,
          boundQty: item.boundQty,
          boundExpectedDate: item.boundExpectedDate ?? null,
          warehouses: [{
            warehouseId: item.warehouseId,
            warehouseName: item.warehouseName,
            available: availableQty,
            quantity: item.stockQty ?? item.physical,
            expected: expectedQty,
            physicalAvailable,
            expectedAvailable,
            earliestExpectedDate: item.earliestExpectedDate ?? null,
          }],
        }
      })
    }
    return (order?.items ?? []).map(item => {
      const reservedQty = Number(item.reservedQty ?? 0)
      return {
        itemId: Number(item.id),
        productId: Number(item.productId),
        productCode: item.productCode,
        productName: item.productName,
        articleNumber: item.articleNumber,
        spec: item.spec,
        color: item.color,
        unit: item.unit,
        allowDecimalQty: item.allowDecimalQty !== false,
        orderedQty: Number(item.quantity),
        reservedQty,
        dispatchedQty: Number(item.dispatchedQty ?? 0),
        shippedQty: Number(item.shippedQty ?? 0),
        remainToReserve: Math.max(0, roundQuantity(Number(item.quantity) - reservedQty)),
        currentWarehouseId: Number(item.warehouseId ?? order?.warehouseId ?? 0),
        currentWarehouseName: item.warehouseName || order?.warehouseName || '',
        stockQty: 0,
        expectedQty: 0,
        physicalAvailable: 0,
        expectedAvailable: 0,
        availableQty: 0,
        earliestExpectedDate: null,
        totalReservedInWarehouse: 0,
        pickableQty: 0,
        boundQty: 0,
        boundExpectedDate: null,
        warehouses: [],
      }
    })
  }, [canFetchPreview, preview?.items, fulfillmentQuery.data?.delivery?.items, order?.items, order?.warehouseId, order?.warehouseName, orderItemById])

  const isLoading = canFetchPreview ? previewQuery.isLoading : fulfillmentQuery.isLoading
  const isFetching = canFetchPreview ? previewQuery.isFetching : fulfillmentQuery.isFetching
  const isError = canFetchPreview ? previewQuery.isError : fulfillmentQuery.isError
  const error = canFetchPreview ? previewQuery.error : fulfillmentQuery.error
  // 旧接口缺少占用实数时仍可查看订单，不能把详情页缓存当作本次释放的依据。
  const deliveryItems = fulfillmentQuery.data?.delivery?.items
  // 全占订单没有补占预览。只有订单详情与本次履约读数相符时，才能沿用订单的版本依据。
  const deliveryMismatch = !!order?.editFingerprint && !canFetchPreview && (
    order.id !== orderId || orderItemById.size !== deliveryItems?.length || deliveryItems?.some(item => {
      const source = orderItemById.get(item.id)
      return !source || source.productId !== item.productId || (source.warehouseId ?? order.warehouseId) !== item.warehouseId
        || source.quantity !== item.orderedQty || source.reservedQty !== item.reservedQty
    })
  )
  const incompleteDelivery = active && editing && !canFetchPreview && !isLoading && !isError
    && (deliveryMismatch || !deliveryItems?.length || deliveryItems.some(item => !Number.isFinite(item.reservedQty)))
  const readUnavailable = canFetchPreview
    ? (!preview || previewQuery.isLoading || previewQuery.isError)
    : (fulfillmentQuery.isLoading || fulfillmentQuery.isError || incompleteDelivery)

  useEffect(() => {
    if (!active || !editing || saving || readUnavailable || submitting.current || reserve.recovery?.pending) return
    // 切换页签仍属同一份草稿。重读时逐行核对，不能用当前占用覆盖暂存输入。
    const sameSource = editOrderId.current === orderId
    setEditRows(previous => {
      const next: Record<number, EditRowState> = {}
      for (const row of unifiedRows) {
        const fresh = initialEdit(row)
        const old = previous[row.itemId]
        next[row.itemId] = sameSource && old ? retainDraft(old, row, fresh, splitsByItem[row.itemId]) : fresh
      }
      // 已有草稿的行被删除时，保留核对提示，避免提交其他行时无声丢失。
      if (sameSource) {
        for (const [id, old] of Object.entries(previous)) {
          if (!next[Number(id)] && hasDraft(old, splitsByItem[Number(id)])) next[Number(id)] = { ...old, requiresReview: true }
        }
      }
      return next
    })
    if (!sameSource) setSplitsByItem({})
    editOrderId.current = orderId
  }, [active, editing, saving, readUnavailable, orderId, canFetchPreview, warehouseChangesLocked, unifiedRows, splitsByItem, reserve.recovery?.pending])

  const changedRows = useMemo(() => {
    const ids = new Set<number>()
    const live = new Map(unifiedRows.map(row => [row.itemId, row]))
    for (const [id, state] of Object.entries(editRows)) {
      const itemId = Number(id)
      const row = live.get(itemId)
      const splits = splitsByItem[itemId]
      if (!row || state.requiresReview || changedSource(state, row, initialEdit(row))
        || (warehouseChangesLocked && state.warehouseId !== row.currentWarehouseId)
        || (!!splits?.length && !supportsSplit)) ids.add(itemId)
    }
    return ids
  }, [editRows, unifiedRows, splitsByItem, supportsSplit, warehouseChangesLocked])
  const needsReview = editing && !readUnavailable && (changedRows.size > 0 || rejectedFor === orderId)

  function activeDetails() {
    // 详情可能带有账套和发票权限后缀，仅读取仍在展示的查询。
    return qc.getQueryCache().findAll({ queryKey: queryKeys.sale.detail(orderId), type: 'active' })
  }

  function sourceStillCurrent() {
    // 缓存可能先于 React 重绘更新。核对、批量填入和保存均须基于屏幕上这次读数。
    if (order?.editFingerprint) {
      if (activeDetails().some(({ state }) => state.status !== 'success' || state.fetchStatus !== 'idle'
        || (state.data as SaleOrder | undefined)?.editFingerprint !== order.editFingerprint)) return false
    }
    const live = qc.getQueryState(canFetchPreview ? queryKeys.sale.reservePreview(orderId) : ['fulfillment', 'sale', orderId])
    return !live || (live.fetchStatus === 'idle' && live.status === 'success'
      && live.data === (canFetchPreview ? preview : fulfillmentQuery.data))
  }

  function reviewLatest() {
    if (!active || submitting.current || frozen || readUnavailable || isFetching || !needsReview || !sourceStillCurrent()) return
    // 只撤销发生冲突的草稿。本次只核对，不再提交。
    setEditRows(previous => {
      const next = { ...previous }
      for (const itemId of changedRows) delete next[itemId]
      return next
    })
    setSplitsByItem(previous => {
      const next = { ...previous }
      for (const itemId of changedRows) delete next[itemId]
      return next
    })
    setRejectedFor(null)
  }

  function getEditState(row: UnifiedSupplyRow): EditRowState {
    return editRows[row.itemId] ?? initialEdit(row)
  }

  function setRowState(row: UnifiedSupplyRow, patch: Partial<EditRowState>) {
    if (submitting.current || frozen || needsReview) return
    const itemId = row.itemId
    setEditRows(prev => {
      const current = prev[itemId] ?? initialEdit(row)
      return { ...prev, [itemId]: { ...current, ...patch } }
    })
  }

  function usedWarehousesForProduct(productId: number, exclude?: { itemId?: number; splitKey?: string }) {
    const used = new Set<number>()
    for (const r of unifiedRows) {
      if (r.productId !== productId) continue
      if (exclude?.itemId !== r.itemId) {
        used.add(getEditState(r).warehouseId)
      }
      for (const sp of splitsByItem[r.itemId] ?? []) {
        if (sp.key !== exclude?.splitKey) used.add(sp.warehouseId)
      }
    }
    return used
  }

  function splitSumForItem(itemId: number) {
    return roundQuantity(
      (splitsByItem[itemId] ?? []).reduce((sum, sp) => sum + (Number.isFinite(sp.qty) && sp.qty > 0 ? sp.qty : 0), 0),
    )
  }

  function addSplitRow(row: UnifiedSupplyRow) {
    if (submitting.current || frozen || !supportsSplit) return
    const used = usedWarehousesForProduct(row.productId)
    const nextWh = row.warehouses.find(w => !used.has(w.warehouseId))
    if (!nextWh) return
    const state = getEditState(row)
    const existingSplitSum = splitSumForItem(row.itemId)
    const remainingUnallocated = Math.max(0, roundQuantity(row.orderedQty - Math.max(row.reservedQty, state.targetQty) - existingSplitSum))
    const defaultQty = (state.targetQty > 0 || row.reservedQty > 0) && remainingUnallocated > 0 && nextWh.available > 0
      ? clampByPolicy(Math.min(remainingUnallocated, nextWh.available), remainingUnallocated, row.allowDecimalQty)
      : 0
    const key = `${row.itemId}:${++splitSeq.current}`
    setSplitsByItem(prev => ({
      ...prev,
      [row.itemId]: [...(prev[row.itemId] ?? []), { key, warehouseId: nextWh.warehouseId, qty: defaultQty }],
    }))
  }

  function updateSplitRow(itemId: number, key: string, patch: Partial<SplitDraft>) {
    if (submitting.current || frozen) return
    setSplitsByItem(prev => ({
      ...prev,
      [itemId]: (prev[itemId] ?? []).map(sp => (sp.key === key ? { ...sp, ...patch } : sp)),
    }))
  }

  function removeSplitRow(itemId: number, key: string) {
    if (submitting.current || frozen) return
    setSplitsByItem(prev => {
      const next = (prev[itemId] ?? []).filter(sp => sp.key !== key)
      if (!next.length) {
        const rest = { ...prev }
        delete rest[itemId]
        return rest
      }
      return { ...prev, [itemId]: next }
    })
  }

  function rowValidationError(row: UnifiedSupplyRow): string | null {
    const state = getEditState(row)
    if (state.qtyError) return state.qtyError
    if (!Number.isFinite(state.targetQty)) return '请输入有效数量'
    if (state.targetQty < 0) return '占用数量不能为负数'
    const splits = splitsByItem[row.itemId] ?? []
    const splitSum = splitSumForItem(row.itemId)
    const remainOrderForParent = roundQuantity(row.orderedQty - splitSum)
    const wh = row.warehouses.find(w => w.warehouseId === state.warehouseId)
    if (canFetchPreview && !wh && state.targetQty > row.reservedQty) return '当前发货仓不可用，不能增加占用'
    const available = wh?.available ?? row.availableQty
    const minVal = minTargetForRow(row, canRelease)
    const maxVal = maxTargetForRow(row, available, canFetchPreview, Math.max(row.reservedQty, remainOrderForParent))
    if (state.targetQty < minVal - 1e-6) {
      if (!canRelease) return `不能低于已占数量 ${row.reservedQty} ${row.unit}`
      return `已派发 ${row.dispatchedQty} ${row.unit}，不能低于已派发数量`
    }
    if (splits.length > 0 && state.targetQty + splitSum > row.orderedQty + 1e-6) {
      return `各仓合计占用不能超过订单数量 ${row.orderedQty} ${row.unit}`
    }
    if (state.targetQty > row.orderedQty + 1e-6) {
      return `不能超过订单数量 ${row.orderedQty} ${row.unit}`
    }
    if (state.targetQty > maxVal + 1e-6) {
      return `本仓最多可占 ${maxVal} ${row.unit}`
    }
    if (state.targetQty !== row.reservedQty) {
      const delta = Math.abs(roundQuantity(state.targetQty - row.reservedQty))
      if (!isAllocationQtyValid(delta, Math.max(row.orderedQty, maxVal), row.allowDecimalQty)) {
        return row.allowDecimalQty ? '数量最多保留两位小数' : '该商品数量只能是整数'
      }
    }
    return null
  }

  function splitValidationError(row: UnifiedSupplyRow, sp: SplitDraft): string | null {
    if (sp.qtyError) return sp.qtyError
    if (!Number.isFinite(sp.qty) || sp.qty <= 0) return '请输入大于 0 的分仓占用量，或移除'
    const wh = row.warehouses.find(w => w.warehouseId === sp.warehouseId)
    const available = wh?.available ?? 0
    if (sp.qty > available + 1e-6) {
      return `不能超过本仓可用库存 ${qty(available)} ${row.unit}`
    }
    const state = getEditState(row)
    const splitSum = splitSumForItem(row.itemId)
    const usedByParent = Math.max(row.reservedQty, Number.isFinite(state.targetQty) ? state.targetQty : row.reservedQty)
    if (usedByParent + splitSum > row.orderedQty + 1e-6) {
      return `各仓合计不能超过订单数量 ${row.orderedQty} ${row.unit}`
    }
    if (!isAllocationQtyValid(sp.qty, Math.max(row.orderedQty, available), row.allowDecimalQty)) {
      return row.allowDecimalQty ? '数量最多保留两位小数' : '该商品数量只能是整数'
    }
    return null
  }

  const hasValidationErrors = (() => {
    if (!editing || readUnavailable) return false
    for (const row of unifiedRows) {
      if (rowValidationError(row)) return true
      for (const sp of splitsByItem[row.itemId] ?? []) {
        if (splitValidationError(row, sp)) return true
      }
    }
    return false
  })()

  const changes = useMemo(() => {
    const empty = {
      toReserve: [] as ReserveItemOverride[],
      toSplits: [] as ReserveSplitRequest[],
      toRelease: [] as ReserveItemOverride[],
    }
    if (!editing || readUnavailable) return empty
    const toReserve: ReserveItemOverride[] = []
    const toSplits: ReserveSplitRequest[] = []
    const toRelease: ReserveItemOverride[] = []
    for (const row of unifiedRows) {
      const state = editRows[row.itemId] ?? initialEdit(row)
      const diff = roundQuantity(state.targetQty - row.reservedQty)
      const splits = (splitsByItem[row.itemId] ?? []).filter(sp => Number.isFinite(sp.qty) && sp.qty > 0)
      const splitSum = roundQuantity(splits.reduce((s, sp) => s + sp.qty, 0))

      // 若原行未占库且本次输入为 0、全部订单数量拆到了分仓，自动把第一条分仓提升为原行，避免留下数量为 0 的空行。
      const promoteFirstSplit = splits.length > 0 && row.reservedQty <= 1e-6 && state.targetQty <= 1e-6
        && roundQuantity(row.orderedQty - splitSum) <= 1e-6

      if (promoteFirstSplit) {
        const [first, ...rest] = splits
        const firstWhName = row.warehouses.find(w => w.warehouseId === first.warehouseId)?.warehouseName ?? ''
        toReserve.push({ id: row.itemId, warehouseId: first.warehouseId, warehouseName: firstWhName, qty: first.qty })
        for (const sp of rest) {
          const whName = row.warehouses.find(w => w.warehouseId === sp.warehouseId)?.warehouseName ?? ''
          toSplits.push({ sourceItemId: row.itemId, warehouseId: sp.warehouseId, warehouseName: whName, qty: sp.qty })
        }
        continue
      }

      if (diff > 0) {
        const whName = row.warehouses.find(w => w.warehouseId === state.warehouseId)?.warehouseName ?? row.currentWarehouseName
        toReserve.push({ id: row.itemId, warehouseId: state.warehouseId, warehouseName: whName, qty: diff })
      } else if (diff < 0) {
        toRelease.push({ id: row.itemId, warehouseId: row.currentWarehouseId, warehouseName: row.currentWarehouseName, qty: Math.abs(diff) })
      }
      for (const sp of splits) {
        const whName = row.warehouses.find(w => w.warehouseId === sp.warehouseId)?.warehouseName ?? ''
        toSplits.push({ sourceItemId: row.itemId, warehouseId: sp.warehouseId, warehouseName: whName, qty: sp.qty })
      }
    }
    return { toReserve, toSplits, toRelease }
  }, [editing, readUnavailable, unifiedRows, editRows, splitsByItem])

  const hasChanges = changes.toReserve.length > 0 || changes.toSplits.length > 0 || changes.toRelease.length > 0

  function enterEdit() {
    if (frozen || !canEdit) return
    setRejectedFor(null)
    editOrderId.current = null
    setSplitsByItem({})
    setEditing(true)
  }

  function cancelEdit() {
    if (submitting.current || frozen) return
    editOrderId.current = null
    setReleasedFor(null)
    setRejectedFor(null)
    setEditRows({})
    setSplitsByItem({})
    setEditing(false)
  }

  // 填错的原量、只切换了仓库或暂时失去读取资格时，也要保留草稿。
  // 部分释放成功后原行可能已清除，分仓草稿要独立保护到重新读取成功。
  const draftDirty = editing && (
    Object.values(editRows).some(state => hasDraft(state))
    || Object.values(splitsByItem).some(splits => splits.length > 0)
  )
  const draft = useDialogDraftGuard({
    open: editing, identity: orderId, dirty: draftDirty, pending: frozen, onClose: cancelEdit,
  })
  const protectedDraft = draftDirty || (editing && frozen)
  useLayoutEffect(() => {
    onProtectionChange?.(protectedDraft)
    return () => onProtectionChange?.(false)
  }, [onProtectionChange, protectedDraft])

  const canFillAny = canFetchPreview && unifiedRows.some(row => {
    const current = getEditState(row)
    const wh = row.warehouses.find(w => w.warehouseId === current.warehouseId)
    if (wh && maxTargetForRow(row, wh.available, true, row.orderedQty) > row.reservedQty) return true
    return splitsByItem[row.itemId]?.some(split => {
      const target = row.warehouses.find(w => w.warehouseId === split.warehouseId)
      return target && clampByPolicy(target.available, row.remainToReserve, row.allowDecimalQty) > 0
    })
  })
  function fillAllMax() {
    if (submitting.current || frozen || needsReview || readUnavailable || !canFillAny || !sourceStillCurrent()) return
    const nextEditRows: Record<number, EditRowState> = {}
    const nextSplits: Record<number, SplitDraft[]> = {}
    for (const row of unifiedRows) {
      const current = editRows[row.itemId] ?? initialEdit(row)
      const wh = row.warehouses.find(w => w.warehouseId === current.warehouseId)
      // 不把不可用原仓上的释放草稿重置成原占用量。
      const parentTarget = wh ? maxTargetForRow(row, wh.available, true, row.orderedQty) : current.targetQty
      nextEditRows[row.itemId] = wh ? { ...current, targetQty: parentTarget, qtyError: undefined } : current
      let remain = Math.max(0, roundQuantity(row.orderedQty - parentTarget))
      const splits = splitsByItem[row.itemId]
      if (splits?.length) {
        nextSplits[row.itemId] = splits.map(sp => {
          const spWh = row.warehouses.find(w => w.warehouseId === sp.warehouseId)
          const spAvail = spWh?.available ?? 0
          const fill = clampByPolicy(Math.min(remain, spAvail), remain, row.allowDecimalQty)
          remain = Math.max(0, roundQuantity(remain - fill))
          return { ...sp, qty: fill, qtyError: undefined }
        })
      }
    }
    setEditRows(nextEditRows)
    setSplitsByItem(nextSplits)
  }

  // 重读已经完成而详情尚未重绘时，不能按上一帧显示的订单确认新占用。
  const awaitingSource = editing && !readUnavailable && !sourceStillCurrent()
  const saveDisabled = !active || !canEdit || readUnavailable || isFetching || awaitingSource || frozen || needsReview || hasValidationErrors || !hasChanges
    || (!canFetchPreview && (changes.toReserve.length > 0 || changes.toSplits.length > 0))

  async function refreshAllocation() {
    // 同事可能已占满或刚释放。先确认当前状态，让切换后的查询自行读取，避免按旧状态请求。
    await qc.refetchQueries({ queryKey: queryKeys.sale.detail(orderId), type: 'active' })
    const current = activeDetails().find(({ state }) => state.status === 'success')?.state.data as SaleOrder | undefined
    if (current && (canReserve && [1, 3, 6].includes(current.status)) !== canFetchPreview) return
    await (canFetchPreview ? previewQuery.refetch() : fulfillmentQuery.refetch())
  }

  async function handleSave() {
    if (!orderId || submitting.current || saveDisabled || !sourceStillCurrent()) return
    submitting.current = true
    setSaving(true)
    let released = false
    try {
      let basis = canFetchPreview ? previewBasis(preview)
        : order?.editFingerprint ? { expectedReserveFingerprint: order.editFingerprint } : undefined
      if (changes.toRelease.length > 0) {
        await release.mutateAsync({ id: orderId, items: changes.toRelease, basis })
        released = true
      }
      if (changes.toReserve.length > 0 || changes.toSplits.length > 0) {
        if (released && basis && preview) {
          const updated = await previewQuery.refetch()
          if (updated.isError || !updated.data || !matchesRelease(preview, updated.data, changes.toRelease)) {
            throw new ApiClientError({ status: 409, code: 'SALE_RESERVATION_PREVIEW_CONFLICT',
              message: '已释放调减量，剩余占用需要重新核对。' })
          }
          basis = previewBasis(updated.data)
        }
        await reserve.mutateAsync({
          id: orderId,
          basis,
          ...(changes.toReserve.length > 0 ? { items: changes.toReserve } : {}),
          ...(changes.toSplits.length > 0 ? { splits: changes.toSplits } : {}),
        })
      }
      released = false
      setReleasedFor(null)
      // 退出编辑态前先同步刷新订单与履约缓存，避免切回查看态瞬间闪回旧数量/旧状态再跳变。
      await Promise.all([
        qc.refetchQueries({ queryKey: queryKeys.sale.detail(orderId), type: 'active' }).catch(() => undefined),
        active
          ? qc.fetchQuery({
            queryKey: ['fulfillment', 'sale', orderId],
            queryFn: ({ signal }) => getFulfillment('sale', orderId, signal),
          }).catch(() => undefined)
          : Promise.resolve(),
      ])
      editOrderId.current = null
      setSplitsByItem({})
      setEditing(false)
      onSaved?.()
    } catch (e: unknown) {
      const conflict = e instanceof ApiClientError && e.status === 409 && e.code === 'SALE_RESERVATION_PREVIEW_CONFLICT'
        && !(e.data as { uncertain?: boolean } | null)?.uncertain
      if (conflict) setRejectedFor(orderId)
      const warehouseConflict = e instanceof ApiClientError && e.status === 409
        && !(e.data as { uncertain?: boolean } | null)?.uncertain
        && (e.code === 'SALE_ADJUSTMENT_FROZEN_SOURCE_CONFLICT'
          || (e.code === 'CREDIT_APPROVAL_INVALID'
            && (e.data as { reasonCode?: string } | null)?.reasonCode === 'WAREHOUSE_CHANGE_NOT_APPROVED'))
      if (warehouseConflict) {
        // 首发或授信依据明确拒绝的分仓和换仓选择，不能带入下一次原仓补占。
        setEditRows(previous => {
          const next = { ...previous }
          for (const [key, state] of Object.entries(previous)) {
            const id = Number(key)
            if (state.warehouseId !== state.baseWarehouseId || splitsByItem[id]?.length) delete next[id]
          }
          return next
        })
        setSplitsByItem({})
      }
      if (released) {
        // 已释放的行改用服务器当前值。保留未完成的分仓输入，但不能用释放前的预览再算一次差量。
        setReleasedFor(orderId)
        setEditRows(previous => {
          const next = { ...previous }
          for (const item of changes.toRelease) delete next[item.id]
          return next
        })
        await qc.invalidateQueries({ queryKey: queryKeys.sale.reservePreview(orderId), exact: true })
      } else if (conflict) {
        await refreshAllocation()
      } else if (warehouseConflict) {
        await previewQuery.refetch()
      }
      if (e instanceof ApiClientError && e.code === 'STOCK_SHORTAGE') {
        const shortages = (e.data as { shortages?: StockShortageItem[] } | null)?.shortages ?? []
        onShortage(orderId, shortages)
      }
    } finally {
      submitting.current = false
      setSaving(false)
    }
  }

  const displayShipDate = shipDate || fulfillmentQuery.data?.delivery?.shipDate || null
  const fullCount = unifiedRows.filter(r => r.orderedQty > 0 && r.reservedQty >= r.orderedQty - 1e-6 && orderStatus !== 5).length
  const unreservedCount = unifiedRows.filter(r => r.reservedQty < r.orderedQty - 1e-6 && orderStatus !== 4 && orderStatus !== 5).length
  const editInteractive = editing && !readUnavailable
  const showTable = !isError && !incompleteDelivery && (unifiedRows.length > 0 || !isLoading)

  function renderInTransitHint(addQty: number, physicalAvailable: number, earliestExpectedDate: string | null, unit: string) {
    if (!(addQty > physicalAvailable + 1e-6)) return null
    const fromPhysical = Math.max(0, roundQuantity(physicalAvailable))
    const fromExpected = roundQuantity(addQty - fromPhysical)
    const late = Boolean(displayShipDate && earliestExpectedDate && earliestExpectedDate > displayShipDate)
    const eta = shortDate(earliestExpectedDate)
    return (
      <p className={cn('text-xs tabular-nums', late ? 'text-warning-ink' : 'text-muted-foreground')}>
        {fromPhysical > 0 ? `占现货 ${qty(fromPhysical)} + 采购在途 ${qty(fromExpected)}` : `全部占采购在途 ${qty(fromExpected)}`} {unit}
        {eta ? `（预计 ${eta}）` : ''}
        {late ? ' · 晚于发货日' : ''}
      </p>
    )
  }

  function renderAvailableCell(
    productName: string,
    unit: string,
    metrics: ReturnType<typeof resolveWarehouseMetrics>,
    addQty: number,
    invalid: boolean,
  ) {
    const eta = shortDate(metrics.earliestExpectedDate)
    return (
      <div className="space-y-0.5 tabular-nums">
        {canFetchPreview ? (
          <Popover>
            <PopoverTrigger asChild>
              <Button
                type="button"
                variant="link"
                size="sm"
                className="h-auto p-0 font-semibold"
                aria-label={`查看${productName}库存参考，本仓可用 ${metrics.available} ${unit}`}
              >
                {qty(metrics.physicalAvailable)} {unit}
              </Button>
            </PopoverTrigger>
            <PopoverContent side="top" align="end" className="w-64 space-y-2 p-3 text-left text-xs" aria-label={`${productName}库存参考`}>
              <dl className="grid grid-cols-2 gap-2 tabular-nums">
                <dt>现货</dt><dd className="text-right">{metrics.stockQty} {unit}</dd>
                <dt>已占</dt><dd className="text-right">{metrics.totalWhReserved} {unit}</dd>
                <dt>现货可用</dt><dd className="text-right">{metrics.physicalAvailable} {unit}</dd>
                <dt>预计到货</dt><dd className="text-right">{metrics.expectedQty} {unit}</dd>
                <dt>在途可占</dt><dd className="text-right">{metrics.expectedAvailable} {unit}</dd>
                <dt>当前可拣现货</dt><dd className="text-right">{metrics.pickable} {unit}</dd>
                <dt className="border-t pt-2">总可用库存</dt><dd className="border-t pt-2 text-right font-medium">{metrics.available} {unit}</dd>
                <dt>占后剩余</dt>
                <dd className={cn('text-right', invalid && 'text-destructive-ink')}>
                  {roundQuantity(metrics.available - Math.max(0, addQty))} {unit}
                </dd>
              </dl>
              {metrics.available > metrics.pickable && (
                <p className="text-warning-ink">可承诺量包含预计到货或已被其他作业锁定的库存，可能无法立即拣货。</p>
              )}
            </PopoverContent>
          </Popover>
        ) : (
          <span className="font-medium text-foreground">{qty(metrics.physicalAvailable)} {unit}</span>
        )}
        {metrics.expectedAvailable > 0 && (
          <div className="text-xs text-muted-foreground">
            + 在途可占 {qty(metrics.expectedAvailable)}{eta ? `（预计 ${eta}）` : ''}
          </div>
        )}
        {canFetchPreview && metrics.available > metrics.pickable && (
          <p className="text-xs text-warning-ink">可拣 {metrics.pickable}</p>
        )}
      </div>
    )
  }

  const activeRecovery = reserve.recovery?.pending?.kind === 'ship' ? undefined : reserve.recovery

  return (
    <div data-sale-reserve-panel aria-busy={busy} className="space-y-3" ref={draft.contentRef} onFocusCapture={draft.rememberFocus} tabIndex={-1}>
      {active && <ConfirmDialog {...draft.discardProps} variant="destructive" confirmText="放弃占库修改"
        description="尚未提交的占库数量和分仓选择将被清除。已经保存的占用不会改变。" />}
      <OrdinarySaleRecoveryNotice
        recovery={activeRecovery}
        onConfirmed={() => {
          editOrderId.current = null
          setReleasedFor(null)
          setSplitsByItem({})
          setEditing(false)
          onSaved?.()
        }}
      />

      <SectionCard
        title="发货日期与库存占用"
        compact
        noPadding
        actions={
          editing ? (
            <div data-sale-reserve-actions className="flex flex-wrap items-center gap-2">
              <UnsavedBadge show={draftDirty && !busy} />
              {canFetchPreview && (
                <Button type="button" size="sm" variant="outline" disabled={!canFillAny || readUnavailable || isFetching || awaitingSource || frozen || needsReview} onClick={fillAllMax}>
                  一键全占
                </Button>
              )}
              <Button type="button" size="sm" variant="outline" disabled={frozen} onClick={draft.requestClose}>
                取消
              </Button>
              <Button type="button" size="sm" disabled={saveDisabled} onClick={() => void handleSave()}>
                {busy ? '保存中…' : '保存'}
              </Button>
            </div>
          ) : (canEdit || extraActions) ? (
            <div className="flex flex-wrap items-center gap-2">
              {canEdit && (
                <Button type="button" size="sm" variant="outline" onClick={enterEdit}>
                  编辑占库
                </Button>
              )}
              {extraActions}
            </div>
          ) : undefined
        }
      >
        <div>
          <div className="flex flex-wrap items-center gap-x-8 gap-y-2 border-b border-border/60 px-4 py-2.5 text-sm">
            <span>
              <span className="text-muted-foreground">发货日期：</span>
              <strong className="tabular-nums">{displayShipDate ? formatDisplayDate(displayShipDate) : '未设置'}</strong>
            </span>
            {!readUnavailable && (
              <span className="text-muted-foreground tabular-nums">
                共 {unifiedRows.length} 项 · 已占齐 <strong className="text-foreground">{fullCount}</strong> 项
                {unreservedCount > 0 ? <> · 待占用 <strong className="text-warning-ink">{unreservedCount}</strong> 项</> : null}
              </span>
            )}
          </div>

          {isLoading && unifiedRows.length === 0 && (
            <p data-reserve-status role="status" className="px-4 py-6 text-sm text-muted-foreground">
              加载商品与库存信息…
            </p>
          )}

          {needsReview && !recoveryBlocked && (
            <div role="status" className="flex flex-wrap items-center justify-between gap-2 border-b border-warning/30 bg-warning/5 px-4 py-2.5 text-sm text-warning-ink">
              <span>
                库存占用已变化，请核对最新数量。
                {changedRows.size > 0 ? `核对后将重置 ${changedRows.size} 行变动商品的目标量和分仓草稿，其他行保留。` : '核对后再决定是否保存。'}
              </span>
              <Button type="button" size="sm" variant="outline" disabled={frozen || isFetching || awaitingSource} onClick={reviewLatest}>
                核对最新占用
              </Button>
            </div>
          )}

          {editing && releasedFor === orderId && (
            <p role="status" className="border-b border-warning/30 bg-warning/5 px-4 py-2.5 text-sm text-warning-ink">
              已释放调减的库存占用。{activeRecovery?.pending || activeRecovery?.storageBlocked
                ? '新增占用结果待确认，请先查询原操作。'
                : '请核对最新可用量，再调整未完成的占用。'}
            </p>
          )}

          {canFetchPreview && !readUnavailable && fulfillmentLocked && (
            <p role="status" className="border-b border-border/60 bg-muted/30 px-4 py-2.5 text-sm">
              首批已发货，只能按原明细在原仓补占，不能拆行或换仓。请核对最新数量。
            </p>
          )}

          {editing && !readUnavailable && credit?.willExceed && (
            <div data-reserve-credit role="status" className="border-b border-warning/30 bg-warning/5 px-4 py-2.5 text-xs leading-5 tabular-nums text-warning-ink">
              客户授信将超额：额度 {creditAmount(credit.creditLimit)}，已用 {creditAmount(credit.used)}，本单 {money(credit.thisOrder)}，超出约 {creditAmount(credit.overAmount)}。
              {creditLocked && !fulfillmentLocked
                ? '取得批准后，只能按原明细在原仓占库。'
                : '超额占库须先取得有效批准；原批准失效时可重新发起'}{' '}
              <a href="#/credit-overrides" className="rounded-sm font-medium text-primary underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">超额放行申请</a>。
            </div>
          )}

          {incompleteDelivery && (
            <div role="alert" className="flex items-center justify-between gap-2 px-4 py-3 text-sm text-warning-ink">
              {deliveryMismatch ? '订单与履约的占用明细不一致，请重新获取后核对。' : '未读到完整的实际占用数量，请重新获取后再调整。'}
              <Button type="button" size="sm" variant="outline" disabled={isFetching || frozen} onClick={() => void refreshAllocation()}>重新获取</Button>
            </div>
          )}

          {isError && (
            <div className="p-4">
              <QueryErrorState
                error={error}
                onRetry={() => { void refreshAllocation() }}
                description={canFetchPreview ? '没能加载占库预览，请重试后核对商品和仓库' : '没能加载库存占用信息，请重试'}
              />
            </div>
          )}

          {showTable && (
            <div className="overflow-x-auto">
              <ReportTable className="w-full min-w-[920px] text-sm">
                <thead className="sticky top-0 text-xs text-muted-foreground">
                  <tr>
                    <th className="min-w-60 px-3.5 py-2.5 text-left">商品信息</th>
                    <th className="w-48 px-3 py-2.5 text-left">发货仓库</th>
                    <th className="w-28 px-3 py-2.5 text-right">订单数量</th>
                    <th className="w-32 px-3 py-2.5 text-right">库存总数</th>
                    <th className="w-40 px-3 py-2.5 text-right">可用数量</th>
                    <th className="w-48 px-3 py-2.5 text-right">占用库存数量</th>
                    <th className="w-24 px-3 py-2.5 text-left">状态</th>
                  </tr>
                </thead>
                <tbody>
                  {unifiedRows.map(row => {
                    const state = getEditState(row)
                    const splits = splitsByItem[row.itemId] ?? []
                    const splitSum = splitSumForItem(row.itemId)
                    const effectiveOrderQty = splits.length > 0 ? Math.max(0, roundQuantity(row.orderedQty - splitSum)) : row.orderedQty
                    const wh = row.warehouses.find(w => w.warehouseId === state.warehouseId)
                    const metrics = resolveWarehouseMetrics(wh, row)
                    const hasReservation = row.reservedQty > 0
                    const minVal = minTargetForRow(row, canRelease)
                    const maxVal = maxTargetForRow(row, metrics.available, canFetchPreview, Math.max(row.reservedQty, effectiveOrderQty))
                    const fieldError = editInteractive ? rowValidationError(row) : null
                    const invalid = Boolean(fieldError)
                    const feedbackId = `reserve-qty-feedback-${row.itemId}`
                    const addQty = Math.max(0, roundQuantity(state.targetQty - row.reservedQty))
                    const badge = statusMeta(orderStatus, row.orderedQty, row.reservedQty, row.shippedQty)
                    const unavailable = editInteractive && canFetchPreview && !wh
                    const rowEditable = editInteractive && (maxVal > minVal || (!unavailable && canFetchPreview && row.remainToReserve > 0) || (canRelease && row.reservedQty > row.dispatchedQty))
                    const usedWhOther = usedWarehousesForProduct(row.productId, { itemId: row.itemId })
                    const selectableWarehouses = row.warehouses.filter(w => w.warehouseId === state.warehouseId || !usedWhOther.has(w.warehouseId))
                    const originalMissing = !row.warehouses.some(w => w.warehouseId === row.currentWarehouseId)
                    const showWarehouseSelect = editInteractive && canFetchPreview && !warehouseChangesLocked
                      && (row.warehouses.length > 1 || (originalMissing && selectableWarehouses.length > 0))
                    const unavailableHint = hasReservation ? '原仓不可用，已有预占不能换仓'
                      : fulfillmentLocked ? '原仓不可用，已冻结的订单不能换仓'
                      : creditLocked ? '原仓不可用，请先核对销售单与授信额度'
                      : selectableWarehouses.length ? '原仓不可用，请另选仓库' : '当前没有可选发货仓'
                    const usedWhAll = usedWarehousesForProduct(row.productId)
                    const canAddSplit = editInteractive && supportsSplit && (!unavailable || hasReservation) && row.remainToReserve > 0 && row.warehouses.some(w => !usedWhAll.has(w.warehouseId))

                    return (
                      <Fragment key={row.itemId}>
                        <tr className="border-t align-top transition-colors hover:bg-muted/20">
                          <td className="px-3.5 py-3">
                            <ProductIdentitySummary
                              product={{
                                code: row.productCode,
                                name: row.productName,
                                spec: row.spec,
                                color: row.color,
                                articleNumber: row.articleNumber,
                              }}
                            />
                          </td>

                          <td className="px-3 py-3">
                            {showWarehouseSelect ? (
                              <div className="space-y-1.5">
                                <div className="flex items-center gap-1.5">
                                  <Select
                                    value={String(state.warehouseId)}
                                    disabled={frozen || needsReview || hasReservation}
                                    onValueChange={value => {
                                      const nextWh = row.warehouses.find(w => w.warehouseId === Number(value))
                                      if (!nextWh || hasReservation) return
                                      setRowState(row, { warehouseId: nextWh.warehouseId })
                                    }}
                                  >
                                    <SelectTrigger className="h-8 w-36 px-2.5 text-xs" aria-label={`${row.productName}发货仓库`}>
                                      <SelectValue />
                                    </SelectTrigger>
                                    <SelectContent>
                                      {!wh && <SelectItem value={String(state.warehouseId)} disabled>{row.currentWarehouseName}</SelectItem>}
                                      {selectableWarehouses.map(w => <SelectItem key={w.warehouseId} value={String(w.warehouseId)}>{w.warehouseName}</SelectItem>)}
                                    </SelectContent>
                                  </Select>
                                  {canAddSplit && (
                                    <Button
                                      type="button"
                                      size="sm"
                                      variant="ghost"
                                      className="h-8 shrink-0 px-1.5 text-xs text-primary hover:text-primary"
                                      disabled={frozen || needsReview}
                                      onClick={() => addSplitRow(row)}
                                    >
                                      分仓
                                    </Button>
                                  )}
                                </div>
                                {hasReservation && !unavailable && <p className="text-xs text-muted-foreground">已有预占，释放后可换仓</p>}
                              </div>
                            ) : (
                              <div className="space-y-1">
                                <div className="flex items-center gap-1.5">
                                  <span className="text-sm text-foreground">{row.currentWarehouseName || '—'}</span>
                                  {canAddSplit && (
                                    <Button
                                      type="button"
                                      size="sm"
                                      variant="ghost"
                                      className="h-7 shrink-0 px-1.5 text-xs text-primary hover:text-primary"
                                      disabled={frozen || needsReview}
                                      onClick={() => addSplitRow(row)}
                                    >
                                      分仓
                                    </Button>
                                  )}
                                </div>
                                {editInteractive && !unavailable && !warehouseChangesLocked && hasReservation && row.warehouses.length > 0 && (
                                  <p className="text-xs text-muted-foreground">已有预占，释放后可换仓</p>
                                )}
                              </div>
                            )}
                            {unavailable && <p className="mt-1 max-w-40 text-balance text-xs text-warning-ink">{unavailableHint}</p>}
                          </td>

                          <td className="px-3 py-3 text-right tabular-nums">
                            <div>{qty(effectiveOrderQty)} {row.unit}</div>
                            {splits.length > 0 && (
                              <div className="mt-0.5 text-xs text-muted-foreground">原 {qty(row.orderedQty)}</div>
                            )}
                          </td>

                          <td className="px-3 py-3 text-right tabular-nums">
                            <div>{unavailable ? '—' : <>{qty(metrics.stockQty)} {row.unit}</>}</div>
                            {metrics.expectedQty > 0 && (
                              <div className="mt-0.5 text-xs text-muted-foreground">采购在途 {qty(metrics.expectedQty)}</div>
                            )}
                          </td>

                          <td className="px-3 py-3 text-right">
                            {unavailable ? '—' : renderAvailableCell(row.productName, row.unit, metrics, addQty, invalid)}
                          </td>

                          <td className="px-3 py-3 text-right tabular-nums">
                            {editInteractive ? (
                              <div className="space-y-1">
                                <div className="flex items-center justify-end gap-1.5">
                                  <Input
                                    quantity
                                    aria-label={`${row.productName}占用库存数量`}
                                    aria-invalid={invalid || undefined}
                                    aria-describedby={invalid ? feedbackId : undefined}
                                    type="number"
                                    step={qtyStep(row.allowDecimalQty)}
                                    min={minVal}
                                    max={maxVal}
                                    value={state.targetQty}
                                    disabled={frozen || needsReview || !rowEditable}
                                    onQuantityError={message => setRowState(row, { qtyError: message ?? undefined })}
                                    onChange={e => setRowState(row, { targetQty: Number(e.target.value) })}
                                    className={cn('h-9 w-28 text-right font-semibold tabular-nums', invalid && 'border-destructive focus-visible:ring-destructive')}
                                  />
                                  <span className="text-xs text-muted-foreground">{row.unit}</span>
                                </div>
                                <p className={cn('text-xs', changedRows.has(row.itemId) ? 'text-warning-ink' : 'text-muted-foreground')}>
                                  {changedRows.has(row.itemId) && <>待核对 · {row.currentWarehouseName} </>}
                                  已占 {qty(row.reservedQty)} {row.unit} · 填目标量
                                </p>
                                <OrderFieldError id={feedbackId}>{fieldError}</OrderFieldError>
                                {!invalid && renderInTransitHint(addQty, metrics.physicalAvailable, metrics.earliestExpectedDate, row.unit)}
                                {!invalid && !unavailable && rowEditable && canFetchPreview && maxVal === row.reservedQty && row.remainToReserve > 0 && (
                                  <p className="text-xs text-muted-foreground">本仓暂无可增占量</p>
                                )}
                              </div>
                            ) : (
                              <div>
                                <span className={row.reservedQty > 0 ? 'font-medium text-foreground' : 'text-muted-foreground'}>
                                  {qty(row.reservedQty)} {row.unit}
                                </span>
                                {row.boundQty > 0 && (
                                  <div className="mt-0.5 text-xs text-muted-foreground">
                                    含采购在途 {qty(row.boundQty)}{row.boundExpectedDate ? `（预计 ${shortDate(row.boundExpectedDate)}）` : ''}
                                  </div>
                                )}
                              </div>
                            )}
                          </td>

                          <td className="px-3 py-3">
                            <SoftStatusLabel label={badge.label} tone={badge.tone} />
                          </td>
                        </tr>

                        {editInteractive && splits.map((sp, spIdx) => {
                          const spWh = row.warehouses.find(w => w.warehouseId === sp.warehouseId)
                          const spMetrics = resolveWarehouseMetrics(spWh, row)
                          const spUsedOther = usedWarehousesForProduct(row.productId, { splitKey: sp.key })
                          const spOptions = row.warehouses.filter(w => w.warehouseId === sp.warehouseId || !spUsedOther.has(w.warehouseId))
                          const spError = splitValidationError(row, sp)
                          const spInvalid = Boolean(spError)
                          const spFeedbackId = `reserve-split-feedback-${sp.key}`
                          const spOrderQty = Number.isFinite(sp.qty) && sp.qty > 0 ? sp.qty : 0

                          return (
                            <tr key={sp.key} data-split-row className="border-t bg-muted/15 align-top">
                              <td className="py-2.5 pl-7 pr-3.5">
                                <div className="flex items-center gap-2 border-l-2 border-primary/35 pl-2.5">
                                  <span className="text-xs font-medium text-muted-foreground">分仓 {spIdx + 1}</span>
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="ghost"
                                    className="h-7 px-1.5 text-xs text-muted-foreground hover:text-destructive"
                                    aria-label={`移除${row.productName}分仓${spIdx + 1}`}
                                    disabled={frozen || needsReview}
                                    onClick={() => removeSplitRow(row.itemId, sp.key)}
                                  >
                                    移除
                                  </Button>
                                </div>
                              </td>

                              <td className="px-3 py-2.5">
                                <Select
                                  value={String(sp.warehouseId)}
                                  disabled={frozen || needsReview}
                                  onValueChange={value => {
                                    const nextWh = row.warehouses.find(w => w.warehouseId === Number(value))
                                    if (!nextWh) return
                                    updateSplitRow(row.itemId, sp.key, { warehouseId: nextWh.warehouseId })
                                  }}
                                >
                                  <SelectTrigger className="h-8 w-36 px-2.5 text-xs" aria-label={`${row.productName}分仓${spIdx + 1}发货仓库`}>
                                    <SelectValue />
                                  </SelectTrigger>
                                  <SelectContent>
                                    {spOptions.map(w => <SelectItem key={w.warehouseId} value={String(w.warehouseId)}>{w.warehouseName}</SelectItem>)}
                                  </SelectContent>
                                </Select>
                              </td>

                              <td className="px-3 py-2.5 text-right tabular-nums">
                                <div>{qty(spOrderQty)} {row.unit}</div>
                                <div className="mt-0.5 text-xs text-muted-foreground">分仓拆出</div>
                              </td>

                              <td className="px-3 py-2.5 text-right tabular-nums">
                                <div>{qty(spMetrics.stockQty)} {row.unit}</div>
                                {spMetrics.expectedQty > 0 && (
                                  <div className="mt-0.5 text-xs text-muted-foreground">采购在途 {qty(spMetrics.expectedQty)}</div>
                                )}
                              </td>

                              <td className="px-3 py-2.5 text-right">
                                {renderAvailableCell(row.productName, row.unit, spMetrics, spOrderQty, spInvalid)}
                              </td>

                              <td className="px-3 py-2.5 text-right tabular-nums">
                                <div className="space-y-1">
                                  <div className="flex items-center justify-end gap-1.5">
                                    <Input
                                      quantity
                                      aria-label={`${row.productName}分仓${spIdx + 1}占用库存数量`}
                                      aria-invalid={spInvalid || undefined}
                                      aria-describedby={spInvalid ? spFeedbackId : undefined}
                                      type="number"
                                      step={qtyStep(row.allowDecimalQty)}
                                      min={0}
                                      max={Math.min(row.orderedQty, spMetrics.available)}
                                      value={sp.qty}
                                      disabled={frozen || needsReview}
                                      onQuantityError={message => updateSplitRow(row.itemId, sp.key, { qtyError: message ?? undefined })}
                                      onChange={e => updateSplitRow(row.itemId, sp.key, { qty: Number(e.target.value) })}
                                      className={cn('h-9 w-28 text-right font-semibold tabular-nums', spInvalid && 'border-destructive focus-visible:ring-destructive')}
                                    />
                                    <span className="text-xs text-muted-foreground">{row.unit}</span>
                                  </div>
                                  <OrderFieldError id={spFeedbackId}>{spError}</OrderFieldError>
                                  {!spInvalid && renderInTransitHint(spOrderQty, spMetrics.physicalAvailable, spMetrics.earliestExpectedDate, row.unit)}
                                </div>
                              </td>

                              <td className="px-3 py-2.5">
                                <SoftStatusLabel label={spOrderQty > 0 ? (spInvalid ? '待核对' : '待保存') : '待填写'} tone={spInvalid ? 'warning' : 'draft'} />
                              </td>
                            </tr>
                          )
                        })}
                      </Fragment>
                    )
                  })}
                  {!unifiedRows.length && (
                    <tr>
                      <td colSpan={7} className="px-4 py-12 text-center text-muted-foreground">
                        <PackageSearch className="mx-auto mb-2 h-8 w-8 opacity-35" />暂无商品明细
                      </td>
                    </tr>
                  )}
                </tbody>
              </ReportTable>
            </div>
          )}
        </div>
      </SectionCard>
    </div>
  )
}
