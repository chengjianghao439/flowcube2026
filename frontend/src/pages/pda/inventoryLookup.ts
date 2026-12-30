import {
  queryInventoryByBarcodeApi, queryInventoryByLocationApi, queryInventoryByRackApi, queryInventoryByProductKeywordApi, queryInventoryProductPageApi,
  type InventoryLocationQueryResult, type InventoryRackQueryResult, type InventoryQueryContainer, type ProductInventoryQueryGroup,
} from '@/api/inventory'
import { checkContainers, checkPlace, checkProducts, invalid, rackMayBeLimited } from './inventoryPages'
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
      if (!data?.rack) invalid()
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
      if (rackMayBeLimited(result.data)) return { ok: true, text: `货架 ${rack.code} 返回箱码已达上限，结果可能不完整` }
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

export interface InventoryPageTurn {
  page: number
  productId?: number
}

export async function readInventoryPage(result: InventoryLookup, turn: InventoryPageTurn, warehouseId: number,
  signal: AbortSignal): Promise<InventoryLookup> {
  const { page, productId } = turn
  const { query } = result
  const current = result.kind === 'product' ? result.data.find(g => g.productId === productId)?.containerPage
    : result.kind !== 'barcode' && productId == null ? result.data.containerPage : null
  if (!current || !Number.isSafeInteger(page) || page < 1 || page === current.page
      || page > Math.max(1, Math.ceil(current.total / current.pageSize))) invalid()
  const paging = { page, pageSize: current.pageSize }
  if (result.kind === 'product' && productId) {
    const group = await queryInventoryProductPageApi(productId, paging, signal)
    if (!group || Array.isArray(group) || group.productId !== productId) invalid()
    checkProducts([group], warehouseId, paging)
    // 精确查询不会返回搜索截断标记，沿用原关键词的提示，整组替换，不叠加跨请求的数量。
    const data = result.data.map(g => g.productId === productId ? { ...group, hasMoreProducts: g.hasMoreProducts } : g)
    return { kind: 'product', query, data }
  }
  if (result.kind === 'location') {
    const data = await queryInventoryByLocationApi(query, signal, paging)
    if (data?.location?.id !== result.data.location.id) invalid()
    checkPlace(data, result.data.location.warehouseId, paging)
    return { kind: 'location', query, data }
  }
  if (result.kind === 'rack') {
    const data = await queryInventoryByRackApi(query, signal, paging)
    if (data?.rack?.id !== result.data.rack.id) invalid()
    checkPlace(data, result.data.rack.warehouseId, paging)
    return { kind: 'rack', query, data }
  }
  return invalid()
}
