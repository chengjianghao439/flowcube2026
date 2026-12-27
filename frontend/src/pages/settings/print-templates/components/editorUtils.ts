import { DEFAULT_LABEL_ELEMENTS, type PrintFieldDef } from '@/constants/printFieldDefs'
import { PT_TO_MM } from '@/lib/labelGeometry'
import type { PaperSize, TemplateElement, TemplateType } from '@/types/print-template'

export type AlignDir = 'left' | 'hcenter' | 'right' | 'top' | 'vmiddle' | 'bottom'
export type ResizeDir = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w'

/** 标签元素字高（mm）：优先 v2 fontHeightMm，旧模板回退 fontSize(pt)×PT_TO_MM —— 与后端 normalize 一致 */
export function labelFontMm(el: TemplateElement): number {
  return typeof el.fontHeightMm === 'number' && el.fontHeightMm > 0
    ? el.fontHeightMm
    : Math.round(el.fontSize * PT_TO_MM * 100) / 100
}

/** 标签元素预览文本：title 取值兜底 label；text 按 showLabel 决定是否拼 "label：" —— 与后端 resolveLayout 一致 */
export function labelText(el: TemplateElement, data: Record<string, string>): string {
  const value = data[el.fieldKey] ?? ''
  if (el.type === 'title') return value || el.label
  if (el.printStyle && !value) return ''
  if (el.showLabel && el.label) return `${el.label}：${value}`
  return value
}

export const MM_PX = 5.0 // 1mm → px，编辑器显示比例
export const EDITOR_ZOOM_MIN = 0.35
export const EDITOR_ZOOM_MAX = 3
export const EDITOR_ZOOM_STEP = 0.1

export function clampEditorZoom(z: number) {
  return Math.min(EDITOR_ZOOM_MAX, Math.max(EDITOR_ZOOM_MIN, Math.round(z * 100) / 100))
}

// 默认 A4 单据在 64% 时，最密的文字和分隔线刚好能分到 24px。只用于安排面板，不限制手动缩放。
export function editorPanels(width: number, paperPx: number, isLabel: boolean) {
  const fits = (panels: number, gutter: number) => clampEditorZoom((width - panels - gutter) / paperPx) >= 0.64
  if (isLabel || !width || fits(208 + 240, 48)) return 'both' // w-52 + w-60
  return fits(224, 24) ? 'single' : 'above' // 最宽的单栏 w-56
}

export type CanvasBox = Pick<TemplateElement, 'x' | 'y' | 'width' | 'height'>
const MIN_HIT_PX = 24

/** 只扩大屏幕上的点选范围。先分配行间空白，再按扩展后的行分配列间空白。 */
export function canvasHitAreas(elements: CanvasBox[], scale: number, width: number, height: number): CanvasBox[] {
  const boxes = elements.map(el => ({
    x: el.x * scale, y: el.y * scale, width: el.width * scale, height: el.height * scale,
  }))
  function expand(vertical: boolean) {
    const [start, size, cross, span] = vertical
      ? ['y', 'height', 'x', 'width'] as const
      : ['x', 'width', 'y', 'height'] as const
    const limit = vertical ? height : width
    const small = boxes.filter(b => b[size] < MIN_HIT_PX).sort((a, b) => a[start] - b[start])
    const overlaps = (a: CanvasBox, b: CanvasBox) =>
      a !== b && b[cross] < a[cross] + a[span] && a[cross] < b[cross] + b[span]
    // 顺着纸面从前向后排，先用前方的留白，把余量留给后面的窄行。原有重叠不扩展。
    const expanded = []
    for (const box of small) {
      let from = 0, to = limit
      const end = box[start] + box[size]
      for (const other of boxes) {
        if (!overlaps(box, other)) continue
        if (other[start] + other[size] <= box[start]) from = Math.max(from, other[start] + other[size])
        else if (other[start] >= end) to = Math.min(to, other[start])
        else { to = 0; break }
      }
      if (to < end || from > box[start]) continue
      const length = Math.min(MIN_HIT_PX, to - from)
      expanded.push({ box, centered: box[start] - (length - box[size]) / 2 })
      box[start] = Math.max(from, end - length)
      box[size] = length
    }
    // 反向收回多借的留白，让点击区尽量与可见内容同心，保留原图层顺序。
    for (const { box, centered } of expanded.reverse()) {
      let target = Math.min(centered, limit - box[size])
      for (const other of boxes) {
        if (other[start] > box[start] && overlaps(box, other)) target = Math.min(target, other[start] - box[size])
      }
      box[start] = Math.max(box[start], target)
    }
  }
  expand(true)
  expand(false)
  return boxes
}

/** 数值钳制到 [min, max] */
export function clampVal(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v))
}

export const PAPER_SIZES: Record<PaperSize, { w: number; h: number; label: string }> = {
  A4:        { w: 210, h: 297, label: 'A4 (210×297mm)' },
  A5:        { w: 148, h: 210, label: 'A5 (148×210mm)' },
  A6:        { w: 105, h: 148, label: 'A6 (105×148mm)' },
  thermal80: { w: 80,  h: 200, label: '热敏纸 80mm' },
  thermal75: { w: 75,  h: 50,  label: '热敏纸 75×50mm (标签)' },
  thermal58: { w: 58,  h: 150, label: '热敏纸 58mm' },
}

export const TEMPLATE_TYPES: { value: TemplateType; label: string }[] = [
  { value: 1, label: '销售订单' },
  { value: 2, label: '采购订单' },
  { value: 3, label: '退货单' },
  { value: 5, label: '货架条码标签 (画布)' },
  { value: 6, label: '库存条码标签 (画布)' },
  { value: 7, label: '物流条码标签 (画布)' },
  { value: 8, label: '产品条码标签 (画布)' },
  { value: 9, label: '散件盒标签 (画布)' },
  { value: 10, label: '库位条码标签 (画布)' },
  { value: 11, label: '取货标签 (画布)' },
  { value: 12, label: '分拣格条码标签 (画布)' },
]

export function isZplLabelType(t: number): t is 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 {
  return t >= 5 && t <= 12
}

export function cloneDefaultLabelElements(t: number): TemplateElement[] {
  const raw = DEFAULT_LABEL_ELEMENTS[t]
  if (!raw?.length) return []
  return JSON.parse(JSON.stringify(raw)) as TemplateElement[]
}

export function makeId() {
  return `el_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
}

export function mkElement(field: PrintFieldDef, xMm: number, yMm: number, isLabel = false): TemplateElement {
  const isImage = field.type === 'image'
  const base: TemplateElement = {
    id:           makeId(),
    type:         field.type,
    fieldKey:     field.key,
    label:        field.label,
    x:            xMm,
    y:            yMm,
    width:        field.defaultW ?? 80,
    height:       field.defaultH ?? 7,
    fontSize:     field.type === 'title' ? 16 : 10,
    fontWeight:   field.type === 'title' ? 'bold' : 'normal',
    textAlign:    'left',
    border:       field.type === 'table',
    tableColumns: field.type === 'table' ? field.defaultColumns?.slice() ?? ['name', 'qty', 'price', 'amount'] : undefined,
  }
  if (isLabel) {
    return { ...base, fontWeight: 'normal', showLabel: false, fontHeightMm: field.type === 'title' ? 5 : 3.5 }
  }
  if (isImage) {
    return { ...base, fontWeight: 'normal', border: false }
  }
  return base
}

/** 吸附阈值（mm）：拖动元素的边/中心进入此距离即吸附到目标 */
const SNAP_TH = 1.2

/**
 * 单轴吸附：元素在该轴有 3 个锚点（起点/中心/终点），任一进入阈值即吸附。
 * @returns value=吸附后的起点坐标；guide=命中的参考线位置（无则 null）
 */
export function snapAxis(pos: number, size: number, targets: number[]): { value: number; guide: number | null } {
  const anchors = [pos, pos + size / 2, pos + size]
  const offsets = [0, size / 2, size]
  let best = { dist: Infinity, value: pos, guide: null as number | null }
  anchors.forEach((a, i) => {
    for (const t of targets) {
      const d = Math.abs(a - t)
      if (d < best.dist && d <= SNAP_TH) best = { dist: d, value: t - offsets[i], guide: t }
    }
  })
  return { value: best.value, guide: best.guide }
}
