import { money } from '@/lib/format'
import type { SaleOrder } from '@/types/sale'
import type { PurchaseOrder } from '@/types/purchase'
import type { PaperSize, TemplateElement, TemplateType } from '@/types/print-template'
import { PRINT_DEFAULTS } from '@/generated/printDefaults'
import type { PrintItem } from '@/components/print/TemplateRenderer'
import { mapSaleOrderToPrint, mapPurchaseOrderToPrint, mapReturnOrderToPrint } from './orderPrintData'

type PreviewSource =
  | { kind: 'label'; data: Record<string, string | number | null> }
  | { kind: 'sale'; record: SaleOrder }
  | { kind: 'purchase'; record: PurchaseOrder }
  | { kind: 'return'; record: Parameters<typeof mapReturnOrderToPrint>[0] }
export type PrintTemplatePreview = PreviewSource & { type: TemplateType; sourceLabel: string }
export type PreviewTableRow = Record<string, string>

export function printItemCells(it: PrintItem): PreviewTableRow {
  return {
    articleNo: it.articleNumber ?? '', code: it.productCode, name: it.productName,
    spec: it.spec ?? '', color: it.color ?? '', unit: it.unit, qty: String(it.quantity),
    price: it.priceText ?? money(it.unitPrice), amount: it.amountText ?? money(it.amount), remark: it.remark ?? '',
  }
}

export function adaptTemplatePreview(source: PrintTemplatePreview): { data: Record<string, string>; items: PreviewTableRow[] } {
  if (source.kind === 'label') return { data: Object.fromEntries(Object.entries(source.data).map(([key, value]) => [key, String(value ?? '')])), items: [] }
  const mapped = source.kind === 'sale' ? mapSaleOrderToPrint(source.record)
    : source.kind === 'purchase' ? mapPurchaseOrderToPrint(source.record)
      : mapReturnOrderToPrint(source.record)
  return {
    data: mapped.data,
    items: mapped.items.map(printItemCells),
  }
}

/** 单据按纸张同比调整，表格列宽与元素一起缩放。复制嵌套字段以隔离编辑和撤销。 */
export function defaultPreviewElements(type: TemplateType, widthMm = type < 5 ? 210 : 75, heightMm = type < 5 ? 297 : 50): TemplateElement[] {
  return scaleTemplateElements(PRINT_DEFAULTS[type], type >= 5,
    widthMm / (type < 5 ? 210 : 75), heightMm / (type < 5 ? 297 : 50))
}

export function scaleTemplateElements(source: TemplateElement[], label: boolean, sx: number, sy: number) {
  const elements = structuredClone(source)
  for (const el of elements) {
    el.x *= sx
    el.y *= sy
    el.width *= sx
    el.height *= sy
    if (label) continue
    el.fontSize = Math.min(100, Math.max(Math.min(7, el.fontSize), el.fontSize * Math.min(sx, sy)))
    if (el.tableMinRowHeightMm) el.tableMinRowHeightMm *= sy
    if (el.tableColumnWidths) {
      for (const key of Object.keys(el.tableColumnWidths)) el.tableColumnWidths[key] *= sx
    }
  }
  return elements
}

// 也拦截旧服务返回的空单据，业务打印不能把空白画布当成可用模板。
export function hasDocumentContent(elements: TemplateElement[], paper: PaperSize) {
  const width = paper === 'A6' ? 105 : paper === 'A5' ? 148 : 210
  const height = paper === 'A6' ? 148 : paper === 'A5' ? 210 : 297
  if (!Array.isArray(elements) || elements.some(el => !el || typeof el.fieldKey !== 'string' || (el.label != null && typeof el.label !== 'string'))) return false
  return elements.some(el => el.width > 0 && el.height > 0 && el.x < width && el.y < height &&
    (el.type === 'table' || (el.type === 'title' && el.label?.trim()) ||
      (['text', 'title'].includes(el.type) && el.fieldKey.trim())))
}
