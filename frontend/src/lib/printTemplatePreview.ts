import { money } from '@/lib/format'
import type { SaleOrder } from '@/types/sale'
import type { PurchaseOrder } from '@/types/purchase'
import type { WarehouseTask } from '@/api/warehouse-tasks'
import type { TemplateElement, TemplateType } from '@/types/print-template'
import { PRINT_DEFAULTS } from '@/generated/printDefaults'
import type { PrintItem } from '@/components/print/TemplateRenderer'
import { mapSaleOrderToPrint, mapPurchaseOrderToPrint, mapReturnOrderToPrint } from './orderPrintData'
import { formatDisplayDate, formatDisplayDateTime } from './dateTime'

type PreviewSource =
  | { kind: 'label'; data: Record<string, string | number | null> }
  | { kind: 'sale'; record: SaleOrder }
  | { kind: 'purchase'; record: PurchaseOrder }
  | { kind: 'return'; record: Parameters<typeof mapReturnOrderToPrint>[0] }
  | { kind: 'warehouse-task'; record: WarehouseTask }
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
  if (source.kind === 'warehouse-task') {
    const task = source.record
    const supplier = task.taskType === 'purchase_return'
    return {
      data: {
        title: '仓库任务单', orderNo: task.taskNo, warehouseName: task.warehouseName ?? '',
        taskPartyLabel: supplier ? '供应商' : '客户名称',
        customerName: (supplier && task.supplierName) || task.customerName || '',
        orderDate: formatDisplayDate(task.createdAt, ''), operator: task.assignedName ?? '',
        remark: task.remark ?? '', printDate: formatDisplayDateTime(new Date()),
      },
      items: (task.items ?? []).map(it => ({ articleNo: it.articleNumber ?? '', code: it.productCode, name: it.productName, spec: it.spec ?? '', color: it.color ?? '', unit: it.unit, qty: String(it.requiredQty), price: '', amount: '', remark: '' })),
    }
  }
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
  const sx = widthMm / (type < 5 ? 210 : 75)
  const sy = heightMm / (type < 5 ? 297 : 50)
  const elements = structuredClone(PRINT_DEFAULTS[type])
  for (const el of elements) {
    el.x *= sx
    el.y *= sy
    el.width *= sx
    el.height *= sy
    if (type >= 5) continue
    el.fontSize = Math.max(7, el.fontSize * Math.min(sx, sy))
    if (el.tableMinRowHeightMm) el.tableMinRowHeightMm *= sy
    if (el.tableColumnWidths) {
      for (const key of Object.keys(el.tableColumnWidths)) el.tableColumnWidths[key] *= sx
    }
  }
  return elements
}
