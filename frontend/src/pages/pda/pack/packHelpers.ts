import type { Package, PackagePrintJob } from '@/api/packages'
import type { WarehouseTask } from '@/api/warehouse-tasks'

export type PackQtyMode = 'one' | 'remaining' | 'custom'

export function resolveScanPackQty(
  rawCode: string,
  packQtyMode: PackQtyMode,
  customPackQty: string,
  taskItems: WarehouseTask['items'] | undefined,
  packages: Package[],
): { ok: true; qty: number } | { ok: false; error: string } {
  if (packQtyMode === 'one') return { ok: true, qty: 1 }
  if (packQtyMode === 'remaining') {
    const normalizedCode = rawCode.trim().toUpperCase()
    const matchedItems = (taskItems ?? []).filter(
      it => (it.productCode || '').trim().toUpperCase() === normalizedCode,
    )
    if (!matchedItems.length) {
      return { ok: false, error: `本任务不含条码 ${rawCode.trim()} 对应的商品，请核对后重扫` }
    }
    const productId = matchedItems[0].productId
    const targetQty = matchedItems.reduce((sum, it) => {
      const reqQty = Number(it.requiredQty ?? 0)
      const chkQty = Number(it.checkedQty ?? 0)
      return sum + (chkQty > 0 ? Math.min(reqQty, chkQty) : reqQty)
    }, 0)
    const packedQty = packages
      .filter(p => p.status !== 3)
      .reduce((sum, p) => sum + (p.items ?? []).filter(i => i.productId === productId).reduce((s, i) => s + Number(i.qty ?? 0), 0), 0)
    const remaining = Math.round((targetQty - packedQty) * 100) / 100
    if (!(remaining > 0)) return { ok: false, error: '该商品待装余量为 0，请核对装箱进度' }
    return { ok: true, qty: remaining }
  }
  const trimmed = customPackQty.trim()
  if (!/^\d+(?:\.\d{1,2})?$/.test(trimmed)) {
    return { ok: false, error: '请输入大于 0 且最多两位小数的自定义装箱数量' }
  }
  const parsedQty = Number(trimmed)
  if (!Number.isFinite(parsedQty) || parsedQty <= 0) {
    return { ok: false, error: '自定义装箱数量必须大于 0' }
  }
  return { ok: true, qty: parsedQty }
}

export function readPositiveId(value: string | undefined | null): number {
  const n = Number(value)
  return Number.isInteger(n) && n > 0 ? n : 0
}

export function isPackFrozenRecordTrusted(frozenRecord: {
  unverifiedOwner?: boolean
  action?: string
  metadata?: Record<string, unknown>
} | null): boolean {
  if (!frozenRecord || frozenRecord.unverifiedOwner) return false
  const action = String(frozenRecord.action || '')
  const meta = (frozenRecord.metadata ?? {}) as { taskId?: unknown; packageId?: unknown }
  if (action === 'package.create') return readPositiveId(String(meta.taskId)) > 0

  const finishScoped = /^package\.finish\.(\d+)$/.exec(action)
  if (finishScoped) {
    const pid = Number(meta.packageId)
    return Number.isInteger(pid) && pid > 0 && Number(meta.taskId) === Number(finishScoped[1])
  }
  const printScoped = /^package\.print\.(\d+)$/.exec(action)
  if (printScoped) {
    const pid = Number(meta.packageId)
    return Number.isInteger(pid) && pid > 0 && Number(meta.taskId) === Number(printScoped[1])
  }
  const finalizeScoped = /^warehouse\.pack-done\.(\d+)$/.exec(action)
  if (finalizeScoped) {
    const tid = Number(meta.taskId)
    return Number.isInteger(tid) && tid > 0 && Number(finalizeScoped[1]) === tid
  }
  return true
}

export function packageLabelTraceMessage(job?: PackagePrintJob | null): string {
  const hint = job?.dispatchHint ?? null
  if (hint?.clientOnline) return '箱贴已加入打印队列'
  if (hint?.code === 'client_not_bound') return '箱贴已入队，打印机未绑定客户端'
  return '箱贴已入队，打印客户端离线'
}

export interface SkuPackProgressRow {
  productId: number
  productCode: string
  productName: string
  unit: string
  targetQty: number
  packedQty: number
  remainingQty: number
}

export function computeSkuPackProgress(
  taskItems: WarehouseTask['items'] | undefined,
  activeBoxes: Package[],
): {
  rows: SkuPackProgressRow[]
  unpackedRows: SkuPackProgressRow[]
  targetTotalQty: number
  packedTotalQty: number
  remainingTotalQty: number
} {
  const map = new Map<number, Omit<SkuPackProgressRow, 'remainingQty'>>()
  for (const item of taskItems ?? []) {
    const reqQty = Number(item.requiredQty ?? 0)
    const chkQty = Number(item.checkedQty ?? 0)
    const pickQty = Number(item.pickedQty ?? 0)
    const target = chkQty > 0
      ? (reqQty > 0 ? Math.min(reqQty, chkQty) : chkQty)
      : (pickQty > 0 ? pickQty : reqQty)
    const prev = map.get(item.productId)
    if (prev) {
      prev.targetQty = Math.round((prev.targetQty + target) * 100) / 100
    } else {
      map.set(item.productId, {
        productId: item.productId,
        productCode: item.productCode ?? '',
        productName: item.productName,
        unit: item.unit ?? '',
        targetQty: Math.round(target * 100) / 100,
        packedQty: 0,
      })
    }
  }
  for (const box of activeBoxes) {
    for (const bi of box.items ?? []) {
      const prev = map.get(bi.productId)
      if (prev) {
        prev.packedQty = Math.round((prev.packedQty + Number(bi.qty ?? 0)) * 100) / 100
      } else {
        map.set(bi.productId, {
          productId: bi.productId,
          productCode: bi.productCode ?? '',
          productName: bi.productName,
          unit: bi.unit ?? '',
          targetQty: 0,
          packedQty: Math.round(Number(bi.qty ?? 0) * 100) / 100,
        })
      }
    }
  }
  const rows: SkuPackProgressRow[] = [...map.values()].map(row => ({
    ...row,
    remainingQty: Math.max(0, Math.round((row.targetQty - row.packedQty) * 100) / 100),
  }))
  const unpackedRows = rows.filter(r => r.remainingQty > 0)
  const targetTotalQty = Math.round(rows.reduce((s, r) => s + r.targetQty, 0) * 100) / 100
  const packedTotalQty = Math.round(rows.reduce((s, r) => s + r.packedQty, 0) * 100) / 100
  const remainingTotalQty = Math.round(unpackedRows.reduce((s, r) => s + r.remainingQty, 0) * 100) / 100
  return { rows, unpackedRows, targetTotalQty, packedTotalQty, remainingTotalQty }
}
