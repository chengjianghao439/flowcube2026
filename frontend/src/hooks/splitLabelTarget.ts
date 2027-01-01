import { queryInventoryByLocationApi, type SplitBarcodeConfirmation } from '@/api/inventory'
import { getLocationByCodeApi } from '@/api/locations'
import { labelCode } from '@/lib/labelCode'
import { PERMISSIONS } from '@/lib/permission-codes'
import { hasPermission } from '@/lib/permissions'
import { useAuthStore } from '@/store/authStore'
import type { NewBarcodeConfirmItem } from './useNewBarcodeConfirm'
import { plasticRequestConfig } from './usePdaPlasticReadGuard'

export interface LabelReplacement {
  barcode: string
  item?: NewBarcodeConfirmItem
  location?: { id: number; code: string; scan: string }
}

export function locationReader() {
  const user = useAuthStore.getState().user
  if (!user) return null
  if (hasPermission(user.permissions, [
    PERMISSIONS.LOCATION_VIEW, PERMISSIONS.INBOUND_PUTAWAY_EXECUTE,
    PERMISSIONS.INVENTORY_CONTAINER_MOVE, PERMISSIONS.TRANSFER_ORDER_EXECUTE,
  ], user.roleId)) return 'location'
  return hasPermission(user.permissions, PERMISSIONS.INVENTORY_VIEW, user.roleId) ? 'inventory' : null
}

export async function readLabelLocation(scan: string, warehouseId: number, signal: AbortSignal) {
  const reader = locationReader()
  if (!reader) throw new Error('没有库位查询权限，请联系本仓有权限的同事核对。')
  const config = plasticRequestConfig()
  // 按账号已有权限选定唯一入口。网络或权限错误不能自动回退到另一接口。
  const location = reader === 'location'
    ? await getLocationByCodeApi(scan, { ...config, signal, headers: { 'X-Client': 'pda' } })
    : (await queryInventoryByLocationApi(scan, signal, { page: 1, pageSize: 1 }, config))?.location
  if (!location || location.warehouseId !== warehouseId || location.status !== 1
    || !Number.isSafeInteger(location.id) || location.id <= 0 || typeof location.code !== 'string'
    || !location.code.trim() || ![location.code, location.barcode].some(v =>
      typeof v === 'string' && labelCode(v) === labelCode(scan))) {
    throw new Error('库位与扫描值或作业仓不符，请重新扫描本仓启用的库位。')
  }
  return { id: location.id, code: location.code, scan }
}

export function newLabelRequest(barcode: string, item?: NewBarcodeConfirmItem, location?: LabelReplacement['location']) {
  const command: SplitBarcodeConfirmation = { barcode }
  if (item) {
    command.expectedContainer = {
      containerId: item.containerId,
      ...(item.productId == null ? {} : { productId: item.productId }),
      // 旧版拆分恢复记录没有数量时使用 0 占位，不能用它代替库内实物数。
      ...(item.qty > 0 ? { qty: item.qty } : {}),
    }
  }
  if (location) {
    command.locationId = location.id
    command.expectedLocation = { code: location.code, scan: location.scan }
  }
  return command
}
