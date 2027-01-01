import type { CreateCheckParams, CreatedStockcheck } from '@/types/stockcheck'
import { OPERATION_CLOCK_MARGIN_MS, OPERATION_RETENTION_MS } from './criticalTerminalStorage'

export const CHECK_LOCATION_LIMIT = 200
export const CHECK_REQUEST_PREFIX = 'flowcube-stockcheck-create-v1:request:'
const CHECK_TERMINAL_PREFIX = 'flowcube-stockcheck-create-v1:terminal:'
type Owner = { userId: number | null; baseURL: string }
export interface PendingCheck {
  userId: number
  baseURL: string
  createdAt: number
  requestKey: string
  body: CreateCheckParams
  fingerprint: string
}

export const pendingKey = (o: Owner, warehouseId: number) => CHECK_REQUEST_PREFIX + JSON.stringify([o.userId, o.baseURL, warehouseId])
export const terminalKey = (r: PendingCheck) => CHECK_TERMINAL_PREFIX + JSON.stringify([r.userId, r.baseURL, r.requestKey])
export const stockcheckChanged = () => Error('原下发记录已变化，请保留记录并核对原单')
const positive = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0
const ids = (v: unknown): v is number[] => Array.isArray(v) && v.length > 0 && v.every(positive) && new Set(v).size === v.length
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const fields = new Set(['warehouseId', 'warehouseName', 'remark', 'checkType', 'scopeType', 'scopeValue', 'productIds', 'locationIds'])

// 仅恢复本页实际签发的三种下发内容，不能从本地记录引入草稿状态、经办人等额外字段。
function validBody(b: unknown): b is CreateCheckParams {
  if (!object(b) || !Object.keys(b).every(k => fields.has(k)) || !positive(b.warehouseId) || typeof b.warehouseName !== 'string'
    || (b.remark !== undefined && typeof b.remark !== 'string')) return false
  if (b.checkType === undefined || b.checkType === 1) {
    return b.scopeType === undefined && b.scopeValue === undefined && b.productIds === undefined && b.locationIds === undefined
  }
  if (b.checkType !== 2) return false
  if (b.scopeType === 'location') return b.scopeValue === undefined && b.productIds === undefined && ids(b.locationIds) && b.locationIds.length <= CHECK_LOCATION_LIMIT
  return b.scopeType === 'abc' && typeof b.scopeValue === 'string' && /^[ABC]$/.test(b.scopeValue) && b.locationIds === undefined && ids(b.productIds)
}

// 与 stockcheck.service.create 的实际提交内容一致。数组保留原顺序和原候选，仓名只用于显示。
export async function checkFingerprint(body: CreateCheckParams) {
  if (!validBody(body)) throw Error('请核对盘点方式、仓库和抽盘范围')
  const payload = {
    warehouseId: body.warehouseId, checkType: body.checkType ?? 1, scopeType: body.scopeType ?? null,
    scopeValue: body.scopeValue ?? null, productIds: body.productIds ?? null, locationIds: body.locationIds ?? null,
    status: 1, sourceType: body.scopeType === 'abc' ? 'cycle' : 'manual', remark: body.remark || null,
  }
  if (!crypto.subtle) throw Error('此客户端无法安全保存下发内容，本次未发送')
  const bytes = new TextEncoder().encode(JSON.stringify(payload, Object.keys(payload).sort()))
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('')
}

export function readCheck(o: Owner, warehouseId: number): PendingCheck | null {
  const raw = localStorage.getItem(pendingKey(o, warehouseId))
  if (raw === null) return null
  const r: unknown = JSON.parse(raw)
  if (!object(r) || !positive(r.userId) || r.userId !== o.userId || r.baseURL !== o.baseURL || !positive(r.createdAt)
    || typeof r.requestKey !== 'string' || !/^stockcheck\.create-\d+-[a-z0-9]+$/.test(r.requestKey) || r.requestKey.length > 128
    || typeof r.fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(r.fingerprint) || Object.keys(r).length !== 6
    || !validBody(r.body) || r.body.warehouseId !== warehouseId) throw stockcheckChanged()
  return { userId: r.userId, baseURL: o.baseURL, createdAt: r.createdAt, requestKey: r.requestKey, body: r.body, fingerprint: r.fingerprint }
}

export function withinRetryWindow(r: PendingCheck) {
  const age = Date.now() - r.createdAt
  return age >= -OPERATION_CLOCK_MARGIN_MS && age < OPERATION_RETENTION_MS - OPERATION_CLOCK_MARGIN_MS
}

export function confirmedCheck(result: unknown, r: PendingCheck): result is CreatedStockcheck {
  return object(result) && positive(result.id) && result.warehouseId === r.body.warehouseId && result.status === 1
    && typeof result.checkNo === 'string' && !!result.checkNo.trim() && result.requestFingerprint === r.fingerprint
}

export function definitiveRejection(e: unknown) {
  if (!object(e) || typeof e.status !== 'number') return false
  return e.status === 409 ? e.code === 'STOCKCHECK_CANDIDATES_CHANGED' : [400, 401, 403, 404, 413, 422].includes(e.status)
}
