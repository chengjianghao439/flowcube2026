import { useLayoutEffect, useRef } from 'react'
import { qty as formatQty } from '@/lib/format'
import { hasQuantityPrecision } from '@/lib/qtyStep'
import type { getContainerByBarcodeApi } from '@/api/inventory'
import type { getLocationByCodeApi } from '@/api/locations'
import type { confirmStockInitScanBarcodeApi, StockInitBookContainer, StockInitItem, StockInitScan } from '@/api/stock-init'

type Container = Awaited<ReturnType<typeof getContainerByBarcodeApi>>
type Location = Awaited<ReturnType<typeof getLocationByCodeApi>>
type Receipt = Awaited<ReturnType<typeof confirmStockInitScanBarcodeApi>>

/** 当前明细退出、转为只读或切到其他商品后，丢弃在途扫码结果。 */
export function useInitScanGuard(item: StockInitItem | null) {
  const visible = useRef<StockInitItem | null>(null)
  useLayoutEffect(() => {
    visible.current = item
    return () => { visible.current = null }
  }, [item])
  return () => !!item && item === visible.current
}

export function matchesInitLocation(loc: Location, code: string, warehouseId: number): loc is NonNullable<Location> {
  return !!loc && Number.isSafeInteger(loc.id) && loc.id > 0 && !!loc.code?.trim()
    && loc.warehouseId === warehouseId && loc.status === 1
    && (loc.code.toUpperCase() === code || loc.barcode?.toUpperCase() === code)
}

// 读接口也可返回待上架、已用空的箱子。只有与打开清单完全一致的在库箱可写入草稿。
export function initBoxIssue(box: StockInitBookContainer, row: Container, item: StockInitItem, warehouseId: number) {
  if (!row || row.containerId !== box.containerId || row.barcode !== box.barcode
    || row.productId !== item.productId || row.warehouseId !== warehouseId) {
    return '箱码或所属商品、仓库与应核清单不符。'
  }
  if ((row.containerStatus != null && row.containerStatus !== 'stored')
    || row.lockedByTaskId != null || row.transferOrderId != null) {
    return `箱码 ${box.barcode} 已不在可核实状态。`
  }
  if (!hasQuantityPrecision(row.remainingQty) || row.remainingQty < 0) return '无法确认最新账面余量。'
  if (row.remainingQty !== box.remainingQty) {
    return `箱码 ${box.barcode} 账面余量从 ${formatQty(box.remainingQty)} 变为 ${formatQty(row.remainingQty)} ${item.unit}。`
  }
  return null
}

// 仅本标签从未确认变为已确认时，才能将本机未保存输入与新正式版本一起保留。
export function confirmedInitScan(
  before: StockInitItem, after: StockInitItem | null, pending: StockInitScan, receipt: Receipt,
) {
  if (!after || receipt?.confirmed !== true || receipt.scanId !== pending.id || receipt.barcode !== pending.barcode
    || receipt.previousFormalVersion !== before.formalVersion || !after.formalVersion
    || receipt.formalVersion !== after.formalVersion) return null
  return after.scans.find(s => s.entryType === 'new_container' && s.id === pending.id
    && s.barcode === pending.barcode && s.containerId === pending.containerId && s.labelConfirmedAt) ?? null
}
