import type { PrintPageMargins, TemplateElement, TemplateLayout } from '@/types/print-template'
import { isZplTemplateLayout } from '@/types/print-template'

/** 编辑器与实际打印使用同一套历史模板缺省值。新建单据单独留足页脚空间。 */
export const DEFAULT_DOCUMENT_MARGINS: PrintPageMargins = { top: 10, bottom: 14, left: 0, right: 0 }

export function layoutMargins(layout?: TemplateLayout): PrintPageMargins {
  const m = layout && !isZplTemplateLayout(layout) ? layout.margins : undefined
  const valid = (v: number | undefined, fallback: number) =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : fallback
  return {
    top: valid(m?.top, 8),
    bottom: valid(m?.bottom, 8),
    left: valid(m?.left, 0),
    right: valid(m?.right, 0),
  }
}

/** 只重复 A4 画布顶部完整且独立的抬头。用户把字段移进页眉或跨过分界线时按原坐标打印一次。 */
export function letterheadHeight(layout: TemplateLayout, paperSize: string) {
  if (paperSize !== 'A4' || isZplTemplateLayout(layout) || !Array.isArray(layout.elements)) return 0
  const fields: Record<string, string> = { companyLogo: 'image', title: 'title', orderNo: 'text', divider: 'divider' }
  const head = layout.elements.filter(el => el.printStyle === 'document' && fields[el.fieldKey] === el.type)
  if (head.length !== 4 || new Set(head.map(el => el.fieldKey)).size !== 4
    || !layout.elements.some(el => el.type === 'table' && el.printStyle === 'document')) return 0
  const rule = head.find(el => el.type === 'divider')
  if (!rule) return 0
  const height = rule.y + rule.height + 4
  if (!Number.isFinite(height) || height < 1 || height > 55) return 0
  head.push(...layout.elements.filter(el => el.type === 'text' && el.printStyle === 'document' && el.y < height &&
    (['orderDate', 'companyName', 'companyContactLine', 'companyAddress'].includes(el.fieldKey) ||
      (el.fieldKey === 'operator' && el.labelStyle === 'inline'))))
  if (layout.elements.some(el => head.includes(el) ? el.y + el.height > height : el.y < height)) return 0
  return height
}

/** 用浏览器表头分页规则给每一页留出真实高度，不把图片放到打印边距或覆盖明细。 */
export function letterheadCss(rootId: string) {
  return `
    #${rootId}-page[data-letter-paper], #${rootId}-page [data-letter-paper] {
      display: table; table-layout: fixed; border-spacing: 0;
    }
    #${rootId}-page [data-print-letterhead] { display: table-header-group; break-inside: avoid; }
    #${rootId}-page [data-print-body] { display: table-row-group; }
  `
}

/** 页码由打印引擎按真正的换页结果生成。仅使用可安全嵌入 CSS 的系统单号。 */
export function continuationCss(documentNo?: string, rightInsetMm = 0) {
  if (typeof window === 'undefined' || !('CSSMarginRule' in window)) return ''
  if (!documentNo || !/^[A-Za-z0-9._/-]{1,48}$/.test(documentNo)) return ''
  return `
    @page {
      @bottom-right {
        content: "${documentNo}     ·     第 " counter(page) " 页  /  共 " counter(pages) " 页";
        padding-right: ${rightInsetMm}mm;
        vertical-align: middle;
        font: 8.5pt "Inter", "Noto Sans SC", "PingFang SC", "Microsoft YaHei", sans-serif;
        color: #505050;
      }
    }
  `
}

// 默认标题随单据变化（收货、两类退货）。自定义标题在画布与实际打印中都沿用，取消状态仍保留。
export function documentTitle(el: TemplateElement, data: Record<string, string>) {
  const value = data[el.fieldKey] ?? ''
  const label = el.label?.trim() ?? ''
  if (!label || ['大标题', '标题', '销售订单', '采购订单', '退货单'].includes(label)) return value || label
  return value.endsWith('（已取消）') && !label.endsWith('（已取消）') ? `${label}（已取消）` : label
}
