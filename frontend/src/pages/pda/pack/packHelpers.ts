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

export function packageLabelTraceMessage(job?: PackagePrintJob | null): string {
  const hint = job?.dispatchHint ?? null
  if (hint?.clientOnline) return '箱贴已加入打印队列'
  if (hint?.code === 'client_not_bound') return '箱贴已入队，打印机未绑定客户端'
  return '箱贴已入队，打印客户端离线'
}
