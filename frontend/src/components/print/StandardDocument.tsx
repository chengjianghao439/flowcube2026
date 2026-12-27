import { documentTitle } from './printPaper'
import { TABLE_COLUMN_OPTIONS } from '@/constants/printFieldDefs'
import type { PreviewTableRow } from '@/lib/printTemplatePreview'
import type { TemplateElement } from '@/types/print-template'
import { PartyPrintText } from './PartyPrintText'

export const DOCUMENT_PX_PER_MM = 96 / 25.4
export const documentTypeface = "'Inter', 'Noto Sans SC', -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', sans-serif"

/** 用公司的原始标识，宽版或方形都等比例放入预留区，加载失败不印破图图标。 */
export function PrintLogo({ src, align = 'right' }: { src?: string; align?: TemplateElement['textAlign'] }) {
  if (!src) return null
  return <img key={src} src={src} alt="公司标识" draggable={false}
    style={{ display: 'block', width: '100%', height: '100%', objectFit: 'contain', objectPosition: align }}
    onError={event => { event.currentTarget.style.visibility = 'hidden' }} />
}

interface FieldProps {
  el: TemplateElement
  data: Record<string, string>
  /** 编辑器与打印预览分别给出每毫米的屏幕像素数。 */
  pxPerMm: number
}

/** 出厂单据的每个元素都保留在画布中，移动和调整大小后沿用相同的排版。 */
export function StandardField({ el, data, pxPerMm }: FieldProps) {
  const scale = pxPerMm / DOCUMENT_PX_PER_MM
  const base: React.CSSProperties = {
    width: '100%', height: '100%', overflow: 'hidden', boxSizing: 'border-box',
    fontFamily: documentTypeface, fontSize: `${el.fontSize * scale}pt`, fontWeight: el.fontWeight,
    textAlign: el.textAlign, color: '#161616', display: 'flex', alignItems: 'center', printColorAdjust: 'exact',
  }
  if (el.type === 'image') return <PrintLogo src={data[el.fieldKey]} align={el.textAlign} />
  if (el.type === 'divider') {
    return <div style={base}>
      <div style={{ width: '100%', borderTop: `${Math.max(1, 0.36 * pxPerMm)}px solid #232323` }} />
    </div>
  }
  const receipt = data.documentKind === 'receipt'
  if (el.printStyle === 'signature') {
    const label = receipt && el.fieldKey === 'signature1' && el.label === '采购' ? '收货' : el.label
    return (
      <div data-print-signature={el.fieldKey} style={{ ...base, flexDirection: 'column', alignItems: 'stretch',
        justifyContent: 'flex-end', textAlign: 'left', color: '#484848', gap: '0.54em' }}>
        <span style={{ borderBottom: '1px solid #777' }} />
        <span style={{ whiteSpace: 'nowrap' }}>{label}</span>
      </div>
    )
  }
  if (receipt && el.fieldKey === 'totalAmount') return null
  if (el.fieldKey === 'operator' && el.labelStyle === 'inline' && !data.operator) return null
  const label = el.fieldKey === 'returnParty' && el.label === '往来单位' ? data.returnPartyLabel
    : el.fieldKey === 'totalAmount' && el.label === '退货金额' ? data.returnAmountLabel : undefined
  const field = label ? { ...el, label } : el
  const value = el.type === 'title' ? documentTitle(el, data) : data[el.fieldKey] || ''
  return <PartyPrintText el={field} value={value} scale={scale} style={base} />
}

interface TableProps {
  el: TemplateElement
  pxPerMm: number
  rows: PreviewTableRow[]
  data: Record<string, string>
  footer?: React.ReactNode
  onColumnResizeStart?: (event: React.MouseEvent, column: string) => void
}

const columnLabels = new Map(TABLE_COLUMN_OPTIONS.map(c => [c.key, c.label]))
columnLabels.set('#', '序号')

/** 收货复用采购模板，去掉价格列后将空间留给商品名称。价格和合计直接由单据适配器提供。 */
export function StandardTable({ el, rows, pxPerMm, data, footer, onColumnResizeStart }: TableProps) {
  const receipt = data.documentKind === 'receipt'
  const ordered = el.tableColumns ?? ['name', 'qty', 'price', 'amount']
  const widths = { ...el.tableColumnWidths }
  if (receipt) {
    for (const key of ['price', 'amount']) {
      if (ordered.includes(key) && widths.name) widths.name += widths[key] ?? 0
    }
  }
  const cols = [
    ...(el.showIndex === false ? [] : ['#']),
    ...ordered.filter(c => !receipt || (c !== 'price' && c !== 'amount')),
  ]
  const known = cols.reduce((sum, col) => sum + (widths[col] || 0), 0)
  const flexible = cols.filter(col => !widths[col]).length
  const share = flexible && known < el.width ? (el.width - known) / flexible : el.width / Math.max(1, cols.length)
  const total = known + flexible * share || el.width
  const wrap = el.tableRowWrap !== false
  // 换小纸时字号有下限。两字窄列优先让出左右留白，防止表头和三位序号折行。
  const narrow = (key: string) => (key === '#' || key === 'unit') &&
    (widths[key] || share) / total * el.width < el.fontSize * 25.4 / 72 * 2.65
  const cellStyle = (key: string, index: number): React.CSSProperties => ({
    textAlign: ['qty', 'price', 'amount'].includes(key) ? 'right' : ['#', 'unit', 'color'].includes(key) ? 'center' : 'left',
    verticalAlign: 'middle', paddingBlock: '0.36em', paddingLeft: index && !narrow(key) ? '0.34em' : 0,
    paddingRight: narrow(key) ? 0 : index + 1 === cols.length ? '0.64em' : '0.34em',
    whiteSpace: wrap ? 'normal' : 'nowrap', overflowWrap: 'anywhere',
  })
  const bottomLine = `${Math.max(1, 0.34 * pxPerMm)}px solid #333`
  const detail = rows.map((row, i) => {
    const details = el.nameAttrs?.map(attr => row[attr === 'articleNumber' ? 'articleNo' : attr]).filter(v => v?.trim()).join(' · ')
    return (
      <tr key={i} data-print-item="" style={{ breakInside: 'avoid', height: (el.tableMinRowHeightMm ?? 0) * pxPerMm,
        borderBottom: i === rows.length - 1 ? bottomLine : '1px solid #c4c4c4' }}>
        {cols.map((key, j) => (
          <td key={key} style={{ ...cellStyle(key, j), overflow: wrap ? undefined : 'hidden',
            textWrap: wrap && key === 'name' ? 'balance' : undefined,
            color: key === '#' || key === 'code' ? '#404040' : undefined,
            fontSize: key === 'code' ? '0.93em' : undefined,
            fontWeight: ['name', 'amount', 'qty'].includes(key) ? 600 : undefined }}>
            {key === '#' ? i + 1 : row[key]}
            {key === 'name' && details && <div style={{ fontWeight: 400, fontSize: '0.9em', marginTop: '0.15em', color: '#505050' }}>{details}</div>}
          </td>
        ))}
      </tr>
    )
  })
  return (
    <table data-print-detail="" style={{
      tableLayout: 'fixed', width: '100%', borderCollapse: 'collapse', fontFamily: documentTypeface,
      fontSize: `${el.fontSize * pxPerMm / DOCUMENT_PX_PER_MM}pt`, lineHeight: 1.32,
      color: '#161616', fontVariantNumeric: 'tabular-nums', fontWeight: el.fontWeight, printColorAdjust: 'exact',
    }}>
      <colgroup>
        {cols.map(k => <col key={k} style={{ width: `${(widths[k] || share) / total * 100}%` }} />)}
      </colgroup>
      <thead style={{ display: 'table-header-group' }}>
        <tr style={{ backgroundColor: '#dedede', color: '#111', borderTop: '1px solid #333',
          borderBottom: '1px solid #777', breakInside: 'avoid' }}>
          {cols.map((k, i) => (
            <th key={k} style={{ ...cellStyle(k, i), position: 'relative', fontSize: narrow(k) ? '0.86em' : '0.93em', fontWeight: 600, height: '2.85em' }}>
              {receipt && k === 'qty' ? '应到数量' : k === 'price' && data.returnPriceLabel ? data.returnPriceLabel : columnLabels.get(k) ?? k}
              {onColumnResizeStart && i < cols.length - 1 && (
                <span className="absolute top-0 bottom-0 w-1.5 cursor-col-resize hover:bg-primary/30"
                  style={{ right: -3, zIndex: 5 }} title="拖动调整列宽" aria-label={`调整列宽：${columnLabels.get(k) ?? k}`}
                  onMouseDown={event => { event.stopPropagation(); onColumnResizeStart(event, k) }} />
              )}
            </th>
          ))}
        </tr>
      </thead>
      {/* 末行与合计、签字区同属最后一组。Chromium 跨多页时仅设 break-after 仍会把绝对定位的签字拆开。 */}
      {(!footer || detail.length > 1) && <tbody>{footer ? detail.slice(0, -1) : detail}</tbody>}
      {footer && (
        <tbody data-print-last-group="" style={{ breakInside: 'avoid' }}>
          {detail.at(-1)}
          <tr style={{ breakInside: 'avoid' }}>
            <td colSpan={cols.length} style={{ padding: 0, verticalAlign: 'top' }}>{footer}</td>
          </tr>
        </tbody>
      )}
    </table>
  )
}
