import {
  inventoryFirstPage, type InventoryLocationQueryResult, type InventoryRackQueryResult, type InventoryPageParams,
  type InventoryContainerPage, type InventoryQueryContainer, type InventoryUnitTotal, type ProductInventoryQueryGroup,
} from '@/api/inventory'

type Place = InventoryLocationQueryResult | InventoryRackQueryResult
type Box = { containerId: number; warehouseId: number; remainingQty: number; locked?: boolean; lockedByTaskId?: number | null; lockedByTaskNo?: string | null }

export function isLocked(c: Box) {
  return c.locked === true || c.lockedByTaskId != null || !!c.lockedByTaskNo
}

export function invalid(): never {
  throw new Error('库存查询结果不完整，请重新扫码')
}

function validId(id: number) {
  return Number.isSafeInteger(id) && id > 0
}

function hundredths(n: number) {
  const scaled = Math.round(n * 100)
  if (n < 0 || !Number.isSafeInteger(scaled) || scaled / 100 !== n) invalid()
  return scaled
}

function checkWarehouse(actual: number, warehouseId: number) {
  if (!validId(actual)) invalid()
  if (warehouseId && actual !== warehouseId) throw new Error('查询结果与设备仓不符，请核对当前仓库')
}

export function checkContainers(containers: Box[], warehouseId: number) {
  if (!Array.isArray(containers)) invalid()
  const seen = new Set<number>()
  for (const c of containers) {
    if (!validId(c?.containerId) || seen.has(c.containerId)) invalid()
    seen.add(c.containerId)
    checkWarehouse(c.warehouseId, warehouseId)
    hundredths(c.remainingQty)
  }
}

function checkPage(page: InventoryContainerPage | undefined, length: number, expected?: InventoryPageParams) {
  // 旧接口没有分页，只有首次读取可兼容。随后不能将旧服务返回的第一页误当成新页。
  if (page === undefined && !expected) return
  const target = expected ?? inventoryFirstPage
  if (!page || page.page !== target.page || page.pageSize !== target.pageSize
      || !Number.isSafeInteger(page.total) || page.total < 0) invalid()
  const left = page.total - (page.page - 1) * page.pageSize
  if (length !== Math.min(page.pageSize, Math.max(0, left))) invalid()
}

// 旧服务的总数可能把不同单位相加。只汇总返回的明细，未知单位保留箱数。
function localUnits(rows: InventoryQueryContainer[]) {
  const units = new Map<string | null, { value: number; boxes: number; skus: Set<number> }>()
  for (const c of rows) {
    const unit = c.unit?.trim() || null
    const entry = units.get(unit) ?? { value: 0, boxes: 0, skus: new Set<number>() }
    entry.boxes++
    entry.skus.add(c.productId)
    if (unit) entry.value += hundredths(c.remainingQty)
    units.set(unit, entry)
  }
  return Array.from(units, ([unit, entry]): InventoryUnitTotal => ({
    unit, totalQty: unit ? entry.value / 100 : null, containerCount: entry.boxes, skuCount: entry.skus.size,
  }))
}

export function rackMayBeLimited(place: Place) {
  return !place.containerPage && 'rack' in place && place.containers.length >= 200
}

export function placeUnits(place: Place) {
  return place.summary.unitTotals ?? localUnits(place.containers)
}

function checkUnits(place: Place) {
  const { containerCount, skuCount, unitTotals, totalQty } = place.summary
  if (!unitTotals && !place.containerPage) return
  if (!Array.isArray(unitTotals)) invalid()
  const byUnit = new Map<string | null, InventoryUnitTotal>()
  let boxes = 0, skus = 0
  for (const item of unitTotals) {
    if (!validId(item?.containerCount) || !validId(item.skuCount) || item.skuCount > item.containerCount
        || byUnit.has(item.unit)) invalid()
    if (item.unit === null) {
      if (item.totalQty !== null) invalid()
    } else if (!item.unit?.trim() || item.totalQty == null || hundredths(item.totalQty) <= 0) invalid()
    boxes += item.containerCount
    skus += item.skuCount
    byUnit.set(item.unit, item)
  }
  const single = !boxes ? 0 : unitTotals.length === 1 ? unitTotals[0].totalQty : null
  if (boxes !== containerCount || skus !== skuCount || totalQty !== single) invalid()
  for (const part of localUnits(place.containers)) {
    const whole = byUnit.get(part.unit)
    if (!whole || part.containerCount > whole.containerCount || part.skuCount > whole.skuCount
        || (part.totalQty ?? 0) > (whole.totalQty ?? 0)) invalid()
    if (part.containerCount === whole.containerCount
        && (part.totalQty !== whole.totalQty || part.skuCount !== whole.skuCount)) invalid()
  }
}

export function checkPlace(result: Place, warehouseId: number, expected?: InventoryPageParams) {
  const target = 'rack' in result ? result.rack : result.location
  if (!target?.code || !validId(target.id)) invalid()
  checkWarehouse(target.warehouseId, warehouseId)
  if ('rack' in result && (!Array.isArray(result.bindings) || result.summary?.bindingCount !== result.bindings.length)) invalid()
  checkContainers(result.containers, target.warehouseId)
  checkPage(result.containerPage, result.containers.length, expected)
  const count = result.containerPage?.total ?? result.containers.length
  if (result.summary?.containerCount !== count || !Number.isSafeInteger(result.summary.skuCount)
      || result.summary.skuCount < (count ? 1 : 0) || result.summary.skuCount > count) invalid()
  if ('location' in result && result.containers.some(c => c.locationId !== result.location.id)) invalid()
  checkUnits(result)
}

export function checkProducts(groups: ProductInventoryQueryGroup[], warehouseId: number, expected?: InventoryPageParams) {
  if (!Array.isArray(groups)) invalid()
  const seen = new Set<number>()
  for (const g of groups) {
    if (!validId(g?.productId) || seen.has(g.productId) || !Array.isArray(g.bindings)) invalid()
    seen.add(g.productId)
    checkContainers(g.containers, warehouseId)
    checkPage(g.containerPage, g.containers.length, expected)
    for (const b of g.bindings) if (b.warehouseId != null) checkWarehouse(b.warehouseId, warehouseId)
    const available = hundredths(g.availableQty), locked = hundredths(g.lockedQty)
    if (available + locked !== hundredths(g.totalQty)) invalid()
    if (!g.containerPage) continue
    let partLocked = 0, partAvailable = 0
    for (const c of g.containers) {
      if ('productId' in c && c.productId !== g.productId) invalid()
      if (isLocked(c)) partLocked += hundredths(c.remainingQty)
      else partAvailable += hundredths(c.remainingQty)
    }
    if ((g.containerPage.total === 0) !== (g.totalQty === 0) || partLocked > locked || partAvailable > available) invalid()
    if (g.containerPage.total === g.containers.length && (partLocked !== locked || partAvailable !== available)) invalid()
  }
}
