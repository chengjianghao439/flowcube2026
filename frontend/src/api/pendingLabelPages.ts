import { hasQuantityPrecision } from '@/lib/qtyStep'
import { labelCode } from '@/lib/labelCode'
import type { PendingConfirmContainer, PendingConfirmContainerPage } from './inventory'

const issues = {
  changed: { title: '清单已变化', detail: '请刷新后核对新码和打印任务。' },
  warehouse: { title: '清单与当前作业仓不符', detail: '请核对设备绑定。' },
  invalid: { title: '待确认清单不完整', detail: '请刷新后重试。' },
  denied: { title: '当前无权读取本仓清单', detail: '请核对账号和作业仓。' },
}

export class PendingListError extends Error {
  constructor(readonly reason: keyof typeof issues) {
    const info = issues[reason]
    super(info.title + '，' + info.detail)
  }
  get info() { return issues[this.reason] }
}

function invalid(): never {
  throw new PendingListError('invalid')
}

const count = (n: number) => Number.isSafeInteger(n) && n >= 0
const id = (n: number) => count(n) && n > 0

function checkRows(list: PendingConfirmContainer[], warehouseId?: number | null) {
  let waiting = 0
  for (const item of list) {
    if (!item || !id(item.warehouseId) || !id(item.containerId) || !id(item.productId)
      || !hasQuantityPrecision(item.qty) || item.qty <= 0
      || typeof item.barcode !== 'string' || !labelCode(item.barcode)
      || [item.unit, item.productName, item.locationCode].some(s => s != null && typeof s !== 'string')) invalid()
    if (warehouseId != null && item.warehouseId !== warehouseId) throw new PendingListError('warehouse')
    const job = item.latestPrintJobId, status = item.latestPrintStatus
    if (job != null || status != null) {
      if (job == null || !id(job) || status == null || !count(status) || status > 5) invalid()
      if (status === 4) waiting++
    }
  }
  return waiting
}

function distinct(rows: PendingConfirmContainer[], ordered: boolean) {
  const ids = new Set<number>(), codes = new Set<string>(), jobs = new Set<number>()
  let last = Infinity
  for (const item of rows) {
    const code = labelCode(item.barcode), job = item.latestPrintJobId
    if ((ordered && last <= item.containerId) || ids.has(item.containerId) || codes.has(code)
      || (job != null && jobs.has(job))) return false
    last = item.containerId
    ids.add(item.containerId)
    codes.add(code)
    if (job != null) jobs.add(job)
  }
  return true
}

export function pendingPage(
  data: PendingConfirmContainerPage | PendingConfirmContainer[] | null,
  page: number, pageSize: number, warehouseId?: number | null,
): PendingConfirmContainerPage {
  if (Array.isArray(data)) {
    if (page !== 1) throw new PendingListError('changed')
    checkRows(data, warehouseId)
    if (!distinct(data, false)) invalid()
    return { list: data, total: data.length, page, pageSize: data.length || pageSize, legacyLimited: data.length >= 200 }
  }
  if (!data || data.page !== page || data.pageSize !== pageSize || !Array.isArray(data.list) || !count(data.total)) invalid()
  const { list, total, revision, awaitingPrintTotal } = data
  const expected = Math.max(0, Math.min(pageSize, total - (page - 1) * pageSize))
  if (revision !== undefined && (typeof revision !== 'string' || !/^[0-9A-F]{64}$/.test(revision)
    || list.length !== expected || awaitingPrintTotal === undefined)) invalid()
  if (list.length > expected || (list.length === 0 && expected > 0)) invalid()
  const waiting = checkRows(list, warehouseId)
  if (awaitingPrintTotal !== undefined && (!count(awaitingPrintTotal) || awaitingPrintTotal < waiting
    || awaitingPrintTotal > total - list.length + waiting)) invalid()
  if (!distinct(list, true)) invalid()
  return { page, pageSize, list, total, awaitingPrintTotal, revision }
}

// 跨页不去重拼接。即使总数保持不变，也可能有新码补位或原任务被重打替换。
export function combinePendingPages(pages: PendingConfirmContainerPage[]) {
  const first = pages[0]
  if (!first || pages.length === 1) return first
  const list = pages.flatMap(p => p.list)
  const waiting = list.filter(c => c.latestPrintStatus === 4).length
  const changed = pages.some((p, i) => p.page !== i + 1 || p.pageSize !== first.pageSize
    || p.total !== first.total || p.awaitingPrintTotal !== first.awaitingPrintTotal || p.revision !== first.revision)
    || !distinct(list, true) || list.length !== Math.min(first.total, first.pageSize * pages.length)
    || (first.awaitingPrintTotal != null && (waiting > first.awaitingPrintTotal
      || waiting + (first.total - list.length) < first.awaitingPrintTotal))
  if (changed) throw new PendingListError('changed')
  return { ...first, list }
}
