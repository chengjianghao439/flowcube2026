import type { ConfirmSplitBarcodeResult } from '@/api/inventory'
import { hasQuantityPrecision } from '@/lib/qtyStep'
import type { NewBarcodeConfirmItem } from './useNewBarcodeConfirm'

export function labelCode(code: string): string {
  return code.trim().replace(/[a-z]/g, ch => ch.toUpperCase())
}

function positiveId(id: number | null): id is number {
  return id !== null && Number.isSafeInteger(id) && id > 0
}

/** 全仓允许扫未加载的码。已加载的码还须核对实物和商品，旧码回放的余量可能已变化。 */
export function matchesNewBarcodeReceipt(
  receipt: ConfirmSplitBarcodeResult,
  scanned: string,
  warehouseId: number | null,
  expected?: NewBarcodeConfirmItem,
) {
  return positiveId(warehouseId) && receipt?.warehouseId === warehouseId
    && typeof receipt.alreadyConfirmed === 'boolean'
    && typeof receipt.barcode === 'string' && labelCode(receipt.barcode) === labelCode(scanned)
    && positiveId(receipt.containerId) && positiveId(receipt.productId)
    && hasQuantityPrecision(receipt.qty) && (receipt.alreadyConfirmed ? receipt.qty >= 0 : receipt.qty > 0)
    && (!expected || (expected.containerId === receipt.containerId
      && (expected.productId == null || expected.productId === receipt.productId)
      && (receipt.alreadyConfirmed || expected.qty === 0 || expected.qty === receipt.qty)))
}
