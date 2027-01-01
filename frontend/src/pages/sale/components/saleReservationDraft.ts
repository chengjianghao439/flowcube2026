import { roundQuantity } from '@/lib/qtyStep'
import type { ReserveBasis, ReserveItemOverride, ReservePreview } from '@/types/sale'

export type EditRowState = {
  baseQty: number
  baseWarehouseId: number
  sourceStamp: string
  requiresReview?: boolean
  warehouseId: number
  targetQty: number
  qtyError?: string
}

export type SplitDraft = {
  key: string
  warehouseId: number
  qty: number
  qtyError?: string
}

type PreviewItem = ReservePreview['items'][number]
export type WarehouseOption = PreviewItem['warehouses'][number]

export interface UnifiedSupplyRow {
  itemId: number
  productId: number
  productCode: string
  productName: string
  articleNumber?: string | null
  spec?: string | null
  color?: string | null
  unit: string
  allowDecimalQty: boolean
  orderedQty: number
  reservedQty: number
  dispatchedQty: number
  shippedQty: number
  remainToReserve: number
  currentWarehouseId: number
  currentWarehouseName: string
  stockQty: number
  expectedQty: number
  physicalAvailable: number
  expectedAvailable: number
  availableQty: number
  earliestExpectedDate: string | null
  totalReservedInWarehouse: number
  pickableQty: number
  boundQty: number
  boundExpectedDate: string | null
  warehouses: WarehouseOption[]
}

// 只记录本行操作依据。可用量变化沿用即时校验，不能覆盖员工已填的目标量。
export function initialEdit(row: UnifiedSupplyRow): EditRowState {
  return {
    warehouseId: row.currentWarehouseId,
    targetQty: row.reservedQty,
    baseWarehouseId: row.currentWarehouseId,
    baseQty: row.reservedQty,
    sourceStamp: JSON.stringify([row.productId, row.currentWarehouseId, row.orderedQty, row.dispatchedQty, row.shippedQty, row.unit, row.allowDecimalQty]),
  }
}

export function hasDraft(state: EditRowState, splits?: SplitDraft[]) {
  return state.targetQty !== state.baseQty || state.warehouseId !== state.baseWarehouseId || !!state.qtyError || !!splits?.length
}

export function changedSource(state: EditRowState, row: UnifiedSupplyRow, fresh: EditRowState) {
  return state.baseQty !== row.reservedQty || state.sourceStamp !== fresh.sourceStamp
    || (state.warehouseId !== row.currentWarehouseId && !row.warehouses.some(wh => wh.warehouseId === state.warehouseId))
}

export function retainDraft(state: EditRowState, row: UnifiedSupplyRow, fresh: EditRowState, splits?: SplitDraft[]) {
  if (state.requiresReview) return state
  if (!hasDraft(state, splits)) return fresh
  if (state.sourceStamp === fresh.sourceStamp && state.warehouseId === fresh.warehouseId
    && state.targetQty === fresh.targetQty && !state.qtyError && !splits?.length) return fresh
  // 数量再次变回初值也不悄悄解除已经提示过的冲突。
  return changedSource(state, row, fresh) ? { ...state, requiresReview: true } : state
}

export function previewBasis(preview?: ReservePreview): ReserveBasis | undefined {
  if (!preview?.reserveFingerprint) return
  return {
    expectedReserveFingerprint: preview.reserveFingerprint,
    expectedReservationEventId: preview.reservationEventId,
  }
}

// 两次提交分属不同事务。只接受本次释放造成的差额，其他变化交由员工重新核对。
export function matchesRelease(before: ReservePreview, after: ReservePreview, released: ReserveItemOverride[]) {
  if (!after.reserveFingerprint || before.orderId !== after.orderId || before.warehouseId !== after.warehouseId
    || before.warehouseChangesLocked !== after.warehouseChangesLocked || before.items.length !== after.items.length
    || (before.credit?.originalWarehouseOnly === true) !== (after.credit?.originalWarehouseOnly === true)
    || (before.reservationEventId != null && (after.reservationEventId ?? 0) <= before.reservationEventId)) return false
  const remaining = new Map(before.items.map(row => [row.itemId, row]))
  const reductions = new Map(released.map(row => [row.id, row.qty]))
  return after.items.every(row => {
    const old = remaining.get(row.itemId)
    remaining.delete(row.itemId)
    return old && row.productId === old.productId && row.currentWarehouseId === old.currentWarehouseId
      && row.quantity === old.quantity && row.unit === old.unit && row.allowDecimalQty === old.allowDecimalQty
      && row.reservedQty === roundQuantity(old.reservedQty - (reductions.get(row.itemId) ?? 0))
  })
}
