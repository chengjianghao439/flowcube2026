import { useLayoutEffect, useRef } from 'react'
import type { TemplateElement } from '@/types/print-template'

import { MEASURE_EVENT, PARTY_PRINT_FIT_EVENT } from './partyPrintFit'
const labels: Record<string, string> = { customerName: '客户', supplierName: '供应商', receiverAddress: '收货地址' }

/** Local HTML document fitting; it never changes the source value or template. */
export function PartyPrintText({ el, value, scale, style }: {
  el: TemplateElement; value: string; scale: number; style: React.CSSProperties
}) {
  const boxRef = useRef<HTMLDivElement>(null)
  const textRef = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => {
    const box = boxRef.current; const text = textRef.current
    if (!box || !text) return
    const measure = () => {
      let font = el.fontSize
      const minimum = Math.min(8, font)
      text.style.fontSize = `${font * scale}pt`
      const overflows = () => box.scrollWidth > box.clientWidth + 1 || box.scrollHeight > box.clientHeight + 1
      if (!value) box.dataset.printFit = 'empty'
      else if (box.clientWidth <= 0 || box.clientHeight <= 0) box.dataset.printFit = 'unavailable'
      else {
        while (font > minimum && overflows()) {
          font = Math.max(minimum, font - 0.5)
          text.style.fontSize = `${font * scale}pt`
        }
        box.dataset.printFit = overflows() ? 'overflow' : 'fit'
      }
      box.dispatchEvent(new Event(PARTY_PRINT_FIT_EVENT, { bubbles: true }))
    }
    measure()
    box.addEventListener(MEASURE_EVENT, measure)
    return () => box.removeEventListener(MEASURE_EVENT, measure)
  }, [el.fontSize, el.height, el.label, el.labelStyle, el.width, scale, value])

  if (el.printStyle === 'document') {
    const amount = ['totalAmount', 'discountAmount', 'netAmount'].includes(el.fieldKey)
    const prominent = amount && el.fontWeight === 'bold'
    const title = el.type === 'title'
    const note = el.fieldKey === 'remark'
    const number = el.fieldKey === 'orderNo'
    const inline = el.labelStyle === 'inline'
    const headline = !inline && ['customerName', 'supplierName', 'returnParty', 'warehouseName'].includes(el.fieldKey)
    const identity = el.showLabel === false
    const right = el.textAlign === 'right'
    const writeIn = !value && ['receiverName', 'receiverPhone', 'receiverAddress'].includes(el.fieldKey)
    return (
      <div ref={boxRef} data-party-print-field={el.fieldKey} data-party-print-label={el.label} data-print-fit="pending"
        style={{
          ...style, display: 'flex', gap: title || identity || inline ? 0 : '0.65em', alignItems: note ? 'flex-start' : 'center',
          justifyContent: title || identity ? (right ? 'flex-end' : el.textAlign === 'center' ? 'center' : 'flex-start')
            : amount || right ? 'space-between' : 'flex-start',
          paddingTop: note ? '0.53em' : 0,
          fontVariantNumeric: 'tabular-nums', lineHeight: 1.33,
          border: el.border ? '1px solid #999' : undefined,
          borderTop: prominent ? `${Math.max(1, 1.3 * scale)}px solid #262626` : undefined,
          color: identity && el.fieldKey !== 'companyName' ? '#454545' : '#151515',
          paddingInline: headline ? '0.52em' : amount ? '0.42em' : undefined,
          background: headline ? '#ededed' : undefined,
        }}>
        {!title && !identity && el.label && (
          <span style={{
            flexShrink: 0, minWidth: inline ? '5.25em' : right || amount || note ? undefined : '4.5em',
            fontSize: `${Math.min(9, el.fontSize) * scale}pt`, color: prominent || headline ? '#222' : '#505050',
            fontWeight: prominent || headline ? 600 : 400, textAlign: 'left', whiteSpace: 'nowrap',
          }}>{el.label}</span>
        )}
        <span ref={textRef} data-party-print-content data-print-write-in={writeIn || undefined} style={{
          minWidth: 0, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere',
          letterSpacing: title ? '0.045em' : number ? '0.025em' : 0,
          textAlign: note ? 'left' : el.textAlign,
          fontSize: `${el.fontSize * scale}pt`,
          ...(writeIn && { flex: 1, marginTop: '1.1em', borderBottom: '1px solid #b1b1b1' }),
        }}>{value}</span>
      </div>
    )
  }
  return <div ref={boxRef} data-party-print-field={el.fieldKey} data-party-print-label={labels[el.fieldKey]} data-print-fit="pending"
    style={{ ...style, padding: '1px 3px', border: el.border ? '1px solid #ccc' : undefined }}>
    <span ref={textRef} data-party-print-content style={{ display: 'block', width: '100%', fontSize: `${el.fontSize * scale}pt`, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', wordBreak: 'break-all' }}>
      {el.label && <span style={{ color: '#888', fontSize: '0.9em', whiteSpace: 'nowrap', marginRight: 2 }}>{el.label}：</span>}{value}
    </span>
  </div>
}
