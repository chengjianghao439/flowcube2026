import type { ScanCheckItem } from '@/types/stockcheck'

type VersionedItem = Pick<ScanCheckItem, 'productId' | 'actualQty' | 'countedLocationIds'> & {
  scans: Pick<ScanCheckItem['scans'][number], 'barcode' | 'formalVersion'>[]
}

// 异位扫码也可能替换其他库位的正式记录。保留打开时的逐箱版本和每种商品已核对的原位。
export function scanVersions(items: VersionedItem[]) {
  return {
    byBarcode: new Map(items.flatMap(item => (item.scans ?? []).map(scan => [scan.barcode.toUpperCase(), scan.formalVersion] as const))),
    countedZero: new Set(items.filter(item => item.actualQty === 0).map(item => item.productId)),
    countedLocations: new Map(items.filter(item => item.countedLocationIds?.length)
      .map(item => [item.productId, new Set(item.countedLocationIds)] as const)),
  }
}

export function expectedScanVersion(
  versions: ReturnType<typeof scanVersions>,
  scan: { barcode: string; productId: number; locationMismatch: boolean; expectedLocationId?: number | null },
) {
  const previous = versions.byBarcode.get(scan.barcode.toUpperCase())
  if (previous || !scan.locationMismatch) return previous
  const counted = versions.countedZero.has(scan.productId)
    || versions.countedLocations.get(scan.productId)?.has(scan.expectedLocationId ?? 0)
  return counted ? 'zero' : undefined
}
