import type { CreateRackBindingResult, ProductRackBinding, RackBindingTarget } from '@/types/racks'

const validId = (id: number) => Number.isSafeInteger(id) && id > 0

function sameBinding(a: ProductRackBinding, b: ProductRackBinding) {
  return a?.id === b.id && a.warehouseId === b.warehouseId && a.productId === b.productId
    && a.rackId === b.rackId && a.locationId === b.locationId
}

function validList(target: RackBindingTarget, rows: ProductRackBinding[]) {
  if (!Array.isArray(rows)) return false
  const ids = new Set<number>()
  const primary = new Set<number>()
  for (const row of rows) {
    if (!row || !validId(row.id) || !validId(row.productId) || ids.has(row.id)
      || row.warehouseId !== target.warehouseId || row.rackId !== target.rack.id
      || (row.rackCode != null && row.rackCode !== target.rack.code)
      || (row.locationId !== null && !validId(row.locationId))
      || (target.location && row.locationId !== null && row.locationId !== target.location.id)
      || typeof row.isPrimary !== 'boolean' || (row.isPrimary && primary.has(row.productId))) return false
    ids.add(row.id)
    if (row.isPrimary) primary.add(row.productId)
  }
  return true
}

export function isCurrentTarget(data: RackBindingTarget, warehouseId: number, previous: RackBindingTarget | null) {
  return validId(warehouseId) && data?.warehouseId === warehouseId && validId(data.rack?.id) && !!data.rack.code
    && (data.location === null ? data.targetType === 'rack'
      : data.targetType === 'location' && validId(data.location?.id) && !!data.location.code)
    && (!previous || (previous.rack.id === data.rack.id && previous.location?.id === data.location?.id
      && previous.rack.code === data.rack.code && previous.location?.code === data.location?.code))
    && validList(data, data.bindings)
}

export function checkNewBinding(target: RackBindingTarget, result: CreateRackBindingResult, primaryRequested: boolean) {
  if (!result?.binding || typeof result.alreadyBound !== 'boolean' || typeof result.promotedToPrimary !== 'boolean'
    || !validList(target, result.targetBindings)) return false
  const row = result.targetBindings.find(item => item.id === result.binding.id)
  return !!row && sameBinding(result.binding, row) && row.locationId === (target.location?.id ?? null)
    && row.isPrimary === result.binding.isPrimary && (!(result.promotedToPrimary || primaryRequested) || row.isPrimary)
}

export function withPrimary(target: RackBindingTarget, item: ProductRackBinding, result: ProductRackBinding) {
  if (!sameBinding(result, item) || !result.isPrimary) return null
  const bindings = target.bindings.map(row => {
    if (row.id === item.id) return result
    return row.productId === item.productId ? { ...row, isPrimary: false } : row
  })
  return validList(target, bindings) ? { ...target, bindings } : null
}

export function withoutBinding(
  target: RackBindingTarget, item: ProductRackBinding, result: { unboundId: number; promotedBindingId: number | null },
) {
  if (result?.unboundId !== item.id) return null
  const nextId = result.promotedBindingId
  // 递补位置也可能在别的货架。只更新当前清单中能核对的记录。
  if (nextId !== null && (!validId(nextId) || nextId === item.id
    || target.bindings.some(row => row.id === nextId && row.productId !== item.productId))) return null
  const bindings = target.bindings.filter(row => row.id !== item.id).map(row => {
    if (nextId === null || row.productId !== item.productId) return row
    return { ...row, isPrimary: row.id === nextId }
  })
  return { ...target, bindings }
}
