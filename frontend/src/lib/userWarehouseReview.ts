import type { Warehouse } from '@/types/warehouses'

export interface ScopeWarehouse {
  warehouseId: number
  warehouseName: string
  deleted: boolean
  isActive: boolean
}

export interface WarehouseReview {
  userId: number
  unrestricted: boolean
  isAdmin: boolean
  canGrantAll: boolean
  warehouses: ScopeWarehouse[]
  reviewVersion: string
}

export interface ScopeChange {
  warehouseIds: number[]
  unrestricted: boolean
  reviewVersion: string
}

export interface ScopeDraft {
  version: string
  all: boolean
  selected: Set<number>
  confirmed: boolean
}

const validId = (id: number) => Number.isSafeInteger(id) && id > 0 && id <= 2147483647

export function parseWarehouseReview(data: unknown, id: number): WarehouseReview {
  if (Array.isArray(data)) throw Error('服务端未提供原仓库范围版本，请更新服务端后重新打开。')
  const record = data as WarehouseReview
  if (record?.userId !== id || typeof record.reviewVersion !== 'string' || !/^[0-9a-f]{64}$/.test(record.reviewVersion)
    || typeof record.isAdmin !== 'boolean' || typeof record.canGrantAll !== 'boolean'
    || !Array.isArray(record.warehouses) || record.unrestricted !== (record.warehouses.length === 0)
    || record.warehouses.some(w => !validId(w?.warehouseId) || typeof w.warehouseName !== 'string' || !w.warehouseName.trim()
      || typeof w.deleted !== 'boolean' || typeof w.isActive !== 'boolean' || (w.deleted && w.isActive))
    || new Set(record.warehouses.map(w => w.warehouseId)).size !== record.warehouses.length) {
    throw Error('账号仓库范围不完整，请重新读取。')
  }
  return record
}

/** 本人的可授权上限来自登录范围，必须与本次查询的仓库集合一致。 */
export function parseOwnWarehouses(data: unknown, id: number) {
  const record = parseWarehouseReview(data, id)
  if (record.canGrantAll !== record.unrestricted || (record.isAdmin && !record.unrestricted)) {
    throw Error('当前账号仓库权限有变，请重新读取。')
  }
  return record.warehouses
}

export function warehouseChoices(data: { list: Warehouse[]; pagination: { total: number }; truncated?: boolean }) {
  if (!Array.isArray(data?.list) || data.truncated || data.pagination?.total !== data.list.length
    || data.list.some(w => !validId(w?.id) || typeof w.name !== 'string' || !w.name.trim() || typeof w.isActive !== 'boolean')
    || new Set(data.list.map(w => w.id)).size !== data.list.length) {
    throw Error('仓库列表不完整，请重新读取。')
  }
  return data.list
}

export function currentSelection(scope: WarehouseReview): ScopeDraft {
  return { version: scope.reviewVersion, all: scope.unrestricted, confirmed: false, selected: new Set(scope.warehouses.map(w => w.warehouseId)) }
}

export function selectionIssue(draft: ScopeDraft, choices: Warehouse[]) {
  if (draft.all) return ''
  if (!draft.selected.size) return '请至少选择一个仓库。'
  if (draft.selected.size > 100) return '单个账号最多可选择 100 个仓库。'
  const ids = new Set(choices.map(w => w.id))
  return [...draft.selected].some(id => !ids.has(id)) ? '所选范围包含失效仓库，请先核对。' : ''
}

export function sameScope(current: WarehouseReview, draft: ScopeDraft) {
  return current.unrestricted === draft.all && (draft.all || (current.warehouses.length === draft.selected.size
    && current.warehouses.every(w => draft.selected.has(w.warehouseId))))
}

export function toScopeChange(current: WarehouseReview, draft: ScopeDraft, choices: Warehouse[]): ScopeChange | null {
  if (draft.version !== current.reviewVersion || current.isAdmin || sameScope(current, draft)
    || (draft.all && (!current.canGrantAll || !draft.confirmed)) || selectionIssue(draft, choices)) return null
  return { warehouseIds: draft.all ? [] : [...draft.selected].sort((a, b) => a - b), unrestricted: draft.all, reviewVersion: draft.version }
}

export function matchesScopeReceipt(value: unknown, userId: number, change: ScopeChange) {
  const result = value as { userId: number; warehouseIds: unknown[] }
  return result?.userId === userId && Array.isArray(result.warehouseIds) && result.warehouseIds.length === change.warehouseIds.length
    && result.warehouseIds.every((id, i) => id === change.warehouseIds[i])
}
