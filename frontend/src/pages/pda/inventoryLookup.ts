import {
  queryInventoryByBarcodeApi, queryInventoryByLocationApi, queryInventoryByRackApi, queryInventoryByProductKeywordApi,
  type InventoryLocationQueryResult, type InventoryRackQueryResult, type InventoryQueryContainer, type ProductInventoryQueryGroup,
} from '@/api/inventory'
import { parseBarcode } from '@/utils/barcode'
import { PDA_INVENTORY_NOT_FOUND } from '@/utils/displayFormatters'

export type QueryMode = 'scan' | 'product'

export type InventoryLookup =
  | { kind: 'location'; query: string; data: InventoryLocationQueryResult }
  | { kind: 'rack'; query: string; data: InventoryRackQueryResult }
  | { kind: 'product'; query: string; data: ProductInventoryQueryGroup[] }
  | { kind: 'barcode'; query: string; data: InventoryQueryContainer[] }

function isMissing(error: unknown, kind: 'location' | 'rack', query: string) {
  const e = error as { status?: number; code?: string; message?: string } | null
  if (e?.status !== 404) return false
  if (kind === 'rack') return e.code === 'RACK_OR_LOCATION_NOT_FOUND'
  // 旧版库位接口缺少业务码。只认原接口对本次编码的完整提示，网关 404 不可继续找货。
  return e.code === 'LOCATION_NOT_FOUND' || (e.code === 'NOT_FOUND' && e.message === `库位编码 ${query} 不存在`)
}

function invalid(): never {
  throw new Error('库存查询结果不完整，请重新扫码')
}

function checkWarehouse(actual: number, warehouseId: number) {
  if (!Number.isSafeInteger(actual) || actual <= 0) invalid()
  if (warehouseId && actual !== warehouseId) throw new Error('查询结果与设备仓不符，请核对当前仓库')
}

function checkContainers(containers: { containerId: number; warehouseId: number; remainingQty: number }[], warehouseId: number) {
  if (!Array.isArray(containers)) invalid()
  const seen = new Set<number>()
  for (const c of containers) {
    if (!Number.isSafeInteger(c?.containerId) || c.containerId <= 0 || seen.has(c.containerId)
        || !Number.isFinite(c.remainingQty) || c.remainingQty < 0) invalid()
    seen.add(c.containerId)
    checkWarehouse(c.warehouseId, warehouseId)
  }
}

function checkPlace(result: InventoryLocationQueryResult | InventoryRackQueryResult, warehouseId: number) {
  if (!result || !Number.isSafeInteger(result.summary?.containerCount) || result.summary.containerCount < 0) invalid()
  const target = 'rack' in result ? result.rack : result.location
  if (!target?.code || !Number.isSafeInteger(target.id) || target.id <= 0) invalid()
  checkWarehouse(target.warehouseId, warehouseId)
  checkContainers(result.containers, target.warehouseId)
}

function checkProducts(groups: ProductInventoryQueryGroup[], warehouseId: number) {
  if (!Array.isArray(groups)) invalid()
  const seen = new Set<number>()
  for (const g of groups) {
    if (!Number.isSafeInteger(g?.productId) || g.productId <= 0 || seen.has(g.productId)
        || !Array.isArray(g.bindings) || ![g.availableQty, g.lockedQty, g.totalQty].every(v => Number.isFinite(v) && v >= 0)) invalid()
    seen.add(g.productId)
    checkContainers(g.containers, warehouseId)
    for (const b of g.bindings) if (b.warehouseId != null) checkWarehouse(b.warehouseId, warehouseId)
  }
}

export async function readInventory(query: string, mode: QueryMode, warehouseId: number, signal: AbortSignal): Promise<InventoryLookup> {
  const type = mode === 'product' ? 'product' : parseBarcode(query).type
  const auto = type !== 'location' && type !== 'rack' && type !== 'product' && type !== 'container'
  if (type === 'location' || auto) {
    try {
      const data = await queryInventoryByLocationApi(query, signal)
      if (!data?.location) invalid()
      checkPlace(data, warehouseId)
      return { kind: 'location', query, data }
    } catch (error) {
      if (signal.aborted || !auto || !isMissing(error, 'location', query)) throw error
    }
  }
  if (type === 'rack' || auto) {
    try {
      const data = await queryInventoryByRackApi(query, signal)
      if (!data?.rack || !Array.isArray(data.bindings)) invalid()
      checkPlace(data, warehouseId)
      return { kind: 'rack', query, data }
    } catch (error) {
      if (signal.aborted || !auto || !isMissing(error, 'rack', query)) throw error
    }
  }
  if (type === 'product' || auto) {
    const data = await queryInventoryByProductKeywordApi(query, signal)
    checkProducts(data, warehouseId)
    if (signal.aborted || data.length || !auto) return { kind: 'product', query, data }
  }
  const data = await queryInventoryByBarcodeApi(query, signal)
  checkContainers(data, warehouseId)
  return { kind: 'barcode', query, data }
}

export function describeInventory(result: InventoryLookup) {
  switch (result.kind) {
    case 'location': {
      const { location, summary } = result.data
      return { ok: true, text: summary.containerCount === 0 ? `库位 ${location.code} 当前无在库货物`
        : `库位 ${location.code}：${summary.containerCount} 箱 / ${summary.skuCount} 种商品` }
    }
    case 'rack': {
      const { rack, summary } = result.data
      return { ok: true, text: `货架 ${rack.code}：已绑 ${summary.bindingCount} 项，在库 ${summary.containerCount} 箱` }
    }
    case 'product':
      return result.data.length ? { ok: true, text: `找到 ${result.data.length} 种商品` }
        : { ok: false, text: `未找到匹配「${result.query}」的商品` }
    case 'barcode':
      return result.data.length ? { ok: true, text: `找到 ${result.data.length} 个库存条码` }
        : { ok: false, text: PDA_INVENTORY_NOT_FOUND }
  }
}
