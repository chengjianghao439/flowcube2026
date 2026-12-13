import { TABLE_COLUMN_OPTIONS } from '@/constants/printFieldDefs'
import type { PreviewTableRow } from '@/lib/printTemplatePreview'
import type { TemplateElement } from '@/types/print-template'
import { PartyPrintText } from './PartyPrintText'

export const DOCUMENT_PX_PER_MM = 96 / 25.4
export const documentTypeface = "'PingFang SC', 'Microsoft YaHei', 'Noto Sans CJK SC', sans-serif"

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
    textAlign: el.textAlign, color: '#151515', display: 'flex', alignItems: 'center',
  }
  if (el.type === 'divider') {
    return <div style={base}><div style={{ width: '100%', borderTop: `${Math.max(1, 0.65 * pxPerMm)}px solid #151515` }} /></div>
  }
  const receipt = data.documentKind === 'receipt'
  if (el.printStyle === 'signature') {
    const label = receipt && el.fieldKey === 'signature1' && el.label === '采购' ? '收货' : el.label
    return (
      <div data-print-signature={el.fieldKey} style={{ ...base, color: '#444', gap: '0.85em' }}>
        <span style={{ whiteSpace: 'nowrap' }}>{label}</span>
        <span style={{ flex: 1, borderBottom: '1px solid #606060', marginTop: '1.15em' }} />
      </div>
    )
  }
  if (receipt && el.fieldKey === 'totalAmount') return null
  const label = el.fieldKey === 'returnParty' && el.label === '往来单位' ? data.returnPartyLabel
    : el.fieldKey === 'totalAmount' && el.label === '退货金额' ? data.returnAmountLabel : undefined
  const field = label ? { ...el, label } : el
  const value = data[el.fieldKey] || (el.type === 'title' ? el.label : '')
  return <PartyPrintText el={field} value={value} scale={scale} style={base} />
}

interface TableProps {
  el: TemplateElement
  pxPerMm: number
  rows: PreviewTableRow[]
  data: Record<string, string>
  onColumnResizeStart?: (event: React.MouseEvent, column: string) => void
}

const columnLabels = new Map(TABLE_COLUMN_OPTIONS.map(c => [c.key, c.label]))
columnLabels.set('#', '序号')

/** 收货复用采购模板，去掉价格列后将空间留给商品名称。价格和合计直接由单据适配器提供。 */
export function StandardTable({ el, rows, pxPerMm, data, onColumnResizeStart }: TableProps) {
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
  const cellStyle = (key: string, index: number): React.CSSProperties => ({
    textAlign: ['qty', 'price', 'amount'].includes(key) ? 'right' : ['#', 'unit', 'color'].includes(key) ? 'center' : 'left',
    verticalAlign: 'middle', paddingBlock: '0.53em', paddingLeft: index ? '0.38em' : 0,
    paddingRight: index + 1 === cols.length ? 0 : '0.38em',
    whiteSpace: wrap ? 'normal' : 'nowrap', overflowWrap: 'anywhere',
  })
  return (
    <table data-print-detail="" style={{
      tableLayout: 'fixed', width: '100%', borderCollapse: 'collapse', fontFamily: documentTypeface,
      fontSize: `${el.fontSize * pxPerMm / DOCUMENT_PX_PER_MM}pt`, lineHeight: 1.38,
      color: '#171717', fontVariantNumeric: 'tabular-nums', fontWeight: el.fontWeight, printColorAdjust: 'exact',
      borderBottom: `${Math.max(1, 0.38 * pxPerMm)}px solid #252525`,
    }}>
      <colgroup>
        {cols.map(k => <col key={k} style={{ width: `${(widths[k] || share) / total * 100}%` }} />)}
      </colgroup>
      <thead style={{ display: 'table-header-group' }}>
        <tr style={{ backgroundColor: '#f0f1f2', borderTop: '1px solid #323232', borderBottom: '1px solid #939393', breakInside: 'avoid' }}>
          {cols.map((k, i) => (
            <th key={k} style={{ ...cellStyle(k, i), position: 'relative', fontSize: '0.95em', fontWeight: 600, height: '2.75em' }}>
              {k === 'price' && data.returnPriceLabel ? data.returnPriceLabel : columnLabels.get(k) ?? k}
              {onColumnResizeStart && i < cols.length - 1 && (
                <span className="absolute top-0 bottom-0 w-1.5 cursor-col-resize hover:bg-primary/30"
                  style={{ right: -3, zIndex: 5 }} title="拖动调整列宽" aria-label={`调整列宽：${columnLabels.get(k) ?? k}`}
                  onMouseDown={event => { event.stopPropagation(); onColumnResizeStart(event, k) }} />
              )}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((row, i) => {
          const details = el.nameAttrs?.map(attr => row[attr === 'articleNumber' ? 'articleNo' : attr]).filter(v => v?.trim()).join(' · ')
          return (
            <tr key={i} style={{ breakInside: 'avoid', borderBottom: '1px solid #c8c8c8', height: (el.tableMinRowHeightMm ?? 0) * pxPerMm }}>
              {cols.map((key, j) => (
                <td key={key} style={{ ...cellStyle(key, j), overflow: wrap ? undefined : 'hidden',
                  color: key === '#' ? '#565656' : undefined, fontWeight: key === 'name' || key === 'qty' ? 600 : undefined }}>
                  {key === '#' ? i + 1 : row[key]}
                  {key === 'name' && details && <div style={{ fontWeight: 400, fontSize: '0.91em', marginTop: '0.18em', color: '#4d4d4d' }}>{details}</div>}
                </td>
              ))}
            </tr>
          )
        })}
      </tbody>
    </table>
  )
}
