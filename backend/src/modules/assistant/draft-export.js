'use strict'

/**
 * 小满草稿导出器：严格绑定系统 `print_templates` 单据模板（type=1 销售订单 / type=2 采购订单），
 * 不另起第二套单据格式。PDF 与 Excel 均直接解析同一份模板的 layout.elements、paperSize、
 * tableColumns、showIndex、nameAttrs、tableColumnWidths 与 margins。
 */

const path = require('node:path')
const { isDeepStrictEqual } = require('node:util')
const ExcelJS = require('exceljs')
const { builtinLayout, builtinDraftLayout } = require('../print-templates/builtin-layouts')
const { readPrintLogo, workbookLogo, placeWorkbookLogo } = require('../../utils/printLogo')
const { writeDocumentHeader } = require('../../utils/excelExport')
const { createCanvas, GlobalFonts } = require('@napi-rs/canvas')

const FONT_FAMILY = 'Flowcube Draft CJK'
let fontLoaded = false

function ensureCjkFont() {
  if (fontLoaded) return
  const fontPath = path.resolve(__dirname, '../../../assets/fonts/NotoSansCJKsc-Regular.otf')
  const registered = GlobalFonts.registerFromPath(fontPath, FONT_FAMILY)
  if (!registered) throw new Error('草稿 PDF 中文字体加载失败')
  fontLoaded = true
}

const PAPER_MM = {
  A4: { w: 210, h: 297 },
  A5: { w: 148, h: 210 },
  A6: { w: 105, h: 148 },
  thermal80: { w: 80, h: 200 },
  thermal75: { w: 75, h: 50 },
  thermal58: { w: 58, h: 150 },
}

// 与前端 TemplateRenderer.tsx 的 COL_DEF 保持 1:1 一致
const COL_DEF = {
  articleNo: { label: '货号', align: 'left', width: 16 },
  code: { label: '商品编码', align: 'left', width: 16 },
  name: { label: '商品名称', align: 'left', width: 28 },
  spec: { label: '型号', align: 'left', width: 16 },
  color: { label: '颜色', align: 'center', width: 10 },
  unit: { label: '单位', align: 'center', width: 9 },
  qty: { label: '数量', align: 'right', width: 12 },
  price: { label: '单价', align: 'right', width: 14 },
  amount: { label: '金额', align: 'right', width: 15 },
  remark: { label: '备注', align: 'left', width: 18 },
}

// 没有已选模板时，和新建单据取用同一套出厂字段。
function fallbackTemplateFor(orderType) {
  const type = orderType === 'purchase' ? 2 : 1
  return { id: 0, name: type === 2 ? '默认采购订单模板' : '默认销售订单模板', type, paperSize: 'A4', layout: builtinLayout(type) }
}

/** 与前端 salePrintTemplate.ts withSalePrintTotals 保持一致：未修改的默认销售模板补齐折扣/订单金额字段 */
function upgradeLegacySaleTemplate(template) {
  if (!template || Number(template.type) !== 1 || template.paperSize !== 'A4'
    || template.name !== '默认销售订单模板' || template.createdBy !== null
    || !Array.isArray(template.layout?.elements)) return template
  const els = template.layout.elements
  const total = els.find(e => e.id === 's_total')
  const remark = els.find(e => e.id === 's_remark')
  if (!total || !remark || els.some(e => e.id === 's_discount' || e.id === 's_net')) return template
  if (Number(total.y) !== 178 || Number(remark.y) !== 190) return template
  return {
    ...template,
    layout: {
      ...template.layout,
      elements: [
        ...els.map(e => (e.id === 's_total'
          ? { ...e, label: '商品金额', fontSize: 10, fontWeight: 'normal' }
          : e.id === 's_remark' ? { ...e, y: 210 } : { ...e })),
        { ...total, id: 's_discount', fieldKey: 'discountAmount', label: '折扣金额', y: 188, fontSize: 10, fontWeight: 'normal' },
        { ...total, id: 's_net', fieldKey: 'netAmount', label: '订单金额', y: 198 },
      ],
    },
  }
}

function resolveTemplate(model, template) {
  if (template && template.layout && Array.isArray(template.layout.elements) && template.layout.elements.length > 0) {
    return upgradeLegacySaleTemplate(template)
  }
  return fallbackTemplateFor(model.orderType)
}

// 仅收起原装单据中草稿没有的字段。手工改过布局、名称或纸张的模板继续按其设置导出。
function resolveDraftTemplate(model, template) {
  const tpl = resolveTemplate(model, template)
  const original = fallbackTemplateFor(model.orderType)
  if (tpl.createdBy != null || tpl.type !== original.type || tpl.name !== original.name ||
      tpl.paperSize !== original.paperSize || !isDeepStrictEqual(tpl.layout, original.layout)) return tpl
  const layout = builtinDraftLayout(tpl.type)
  const reference = layout.elements.find(el => el.fieldKey === 'orderNo')
  if (!model.orderNo) Object.assign(reference, { fieldKey: 'draftRevision', label: '草稿版本' })
  return { ...tpl, layout, draftReference: reference.fieldKey }
}

function formatBeijingDateTime(iso) {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return String(iso)
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(d)
  const get = t => parts.find(p => p.type === t)?.value || ''
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`
}

const priceFormat = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 8 })
const amountFormat = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

function formatMoneyFromCents(cents, standard = false) {
  if (standard) return `¥${amountFormat.format(Number(cents || 0) / 100)}`
  return `¥${(Number(cents || 0) / 100).toFixed(2)}`
}

function formatUnitPrice(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return '0.00'
  const text = String(n)
  return text.includes('.') ? text : n.toFixed(2)
}

function sanitizeSheetName(name, index) {
  const cleaned = String(name || `草稿${index + 1}`)
    .replace(/[\\/*?:[\]]/g, ' ')
    .trim()
    .slice(0, 28)
  return cleaned || `草稿${index + 1}`
}

/**
 * 将单段草稿映射为与前端 `orderPrintData.ts` / `TemplateRenderer.tsx` 完全一致的字段字典。
 */
function buildTemplateFieldData(model, section, template, company) {
  const isPurchase = model.orderType === 'purchase'
  const totalText = formatMoneyFromCents(section.totalCents, template.layout.elements.some(el => el.printStyle === 'document'))
  const builtDateTime = formatBeijingDateTime(model.builtAt)
  const builtDate = builtDateTime.slice(0, 10)
  const isSaved = model.state === 'succeeded' || model.state === 'DONE'
  const draftStateNote = isSaved
    ? `正式草稿${model.orderNo ? `（${model.orderNo}）` : ''}`
    : `小满草稿预览（第 ${model.revision || 1} 版，待确认保存）`
  const titleEl = (template.layout?.elements || []).find(e => e.type === 'title')
  const baseTitle = titleEl?.label || (isPurchase ? '采购订单' : '销售订单')

  return {
    title: isSaved && !template.draftReference ? baseTitle : `${baseTitle}（草稿）`,
    orderNo: model.orderNo || '',
    draftRevision: model.revision ? `第 ${model.revision} 版` : '',
    companyName: company?.companyName || '',
    companyContactLine: company?.companyContactLine || '',
    companyAddress: company?.companyAddress || '',
    customerName: isPurchase ? '' : (section.counterpartyName || ''),
    supplierName: isPurchase ? (section.counterpartyName || '') : '',
    orderDate: builtDate,
    warehouseName: section.warehouseName || '',
    salesperson: model.operatorName || '',
    operator: model.operatorName || '',
    receiverName: '',
    receiverPhone: '',
    receiverAddress: '',
    totalAmount: totalText,
    discountAmount: '¥0.00',
    netAmount: totalText,
    draftStatus: isSaved ? '已保存' : '待确认保存',
    remark: draftStateNote,
    printDate: formatBeijingDateTime(new Date().toISOString()),
  }
}

function nameAttrValue(key, line) {
  switch (key) {
    case 'spec': return line.spec || ''
    case 'color': return line.color || ''
    case 'unit': return line.unit || ''
    case 'articleNo':
    case 'articleNumber': return line.articleNumber || ''
    case 'code': return line.productCode || ''
    case 'name': return line.productName || ''
    default: return ''
  }
}

function resolveLineCellText(colKey, line, tableEl) {
  switch (colKey) {
    case 'articleNo': return line.articleNumber || ''
    case 'code': return line.productCode || ''
    case 'name': {
      const attrs = Array.isArray(tableEl?.nameAttrs) ? tableEl.nameAttrs : []
      if (!attrs.length) return line.productName || ''
      const parts = attrs.map(k => nameAttrValue(k, line)).filter(v => String(v).trim() !== '')
      if (tableEl.printStyle === 'document') return [line.productName, parts.join(' · ')].filter(Boolean).join('\n')
      return parts.length ? `${line.productName || ''} [${parts.join('] [')}]` : (line.productName || '')
    }
    case 'spec': return line.spec || ''
    case 'color': return line.color || ''
    case 'unit': return line.unit || ''
    case 'qty': return String(line.qty ?? 0)
    case 'price': return formatUnitPrice(line.unitPrice)
    case 'amount': return (Number(line.lineAmountCents || 0) / 100).toFixed(2)
    case 'remark': return line.remark || line.priceSourceLabel || ''
    default: return ''
  }
}

function buildExportFilename(model, template) {
  const tpl = resolveTemplate(model, template)
  const typeLabel = tpl.name || (model.orderType === 'purchase' ? '采购草稿' : '销售草稿')
  const firstParty = model.sections?.[0]?.counterpartyName || ''
  const cleanType = typeLabel.replace(/[\\/:*?"<>|\r\n]+/g, '').slice(0, 20)
  const cleanParty = firstParty.replace(/[\\/:*?"<>|\r\n]+/g, '').slice(0, 20)
  const datePart = formatBeijingDateTime(model.builtAt || new Date().toISOString()).slice(0, 10).replace(/-/g, '')
  return [cleanType, cleanParty, `v${model.revision || 1}`, datePart].filter(Boolean).join('_')
}

function isCompanyLogo(el) {
  return el.type === 'image' && el.fieldKey === 'companyLogo'
}

const companyKeys = ['companyName', 'companyContactLine', 'companyAddress']
const isCompanyText = el => el.type === 'text' && companyKeys.includes(el.fieldKey)

// 与前端 printPaper.ts 同步。只在分隔线清楚分开抬头和正文时重复。
function letterheadHeight(tpl, table) {
  if (tpl.paperSize !== 'A4' || table?.printStyle !== 'document') return 0
  const { elements } = tpl.layout
  const fields = { companyLogo: 'image', title: 'title', [tpl.draftReference || 'orderNo']: 'text', divider: 'divider' }
  const head = elements.filter(el => el.printStyle === 'document' && fields[el.fieldKey] === el.type)
  if (head.length !== 4 || new Set(head.map(el => el.fieldKey)).size !== 4) return 0
  const rule = head.find(el => el.type === 'divider')
  const height = rule.y + rule.height + 4
  if (!Number.isFinite(height) || height < 1 || height > 55) return 0
  head.push(...elements.filter(el => el.type === 'text' && el.printStyle === 'document' && el.y < height &&
    (el.fieldKey === 'orderDate' || isCompanyText(el) || (el.fieldKey === 'operator' && el.labelStyle === 'inline'))))
  return elements.some(el => head.includes(el) ? el.y + el.height > height : el.y < height) ? 0 : height
}

function sortVisualOrder(elements) {
  return [...elements].sort((a, b) => (Math.round(a.y) - Math.round(b.y)) || (a.x - b.x))
}

// Excel 列宽以数字字符为单位。固定两行会裁掉长品名的首尾和第二行规格。
function draftRowHeight(columns, record) {
  let lines = 1
  for (const { key, width } of columns) {
    const text = record[key]
    if (typeof text !== 'string') continue
    const usable = Math.max(4, Math.floor(width * 0.94) - 2)
    let count = 0
    for (const line of text.split(/\r\n?|\n/)) {
      let units = 0
      for (const char of line) units += char.codePointAt(0) > 255 ? 2 : 1
      count += Math.max(1, Math.ceil(units / usable))
    }
    lines = Math.max(lines, count)
  }
  return Math.min(409, Math.max(25, lines * 16 + 5))
}

/**
 * 严格按打印模板的字段、列配置（tableColumns / showIndex / nameAttrs）生成 .xlsx Buffer。
 */
async function buildDraftXlsxBuffer(model, template, loadLogo, loadCompany) {
  const tpl = resolveDraftTemplate(model, template)
  const elements = tpl.layout.elements
  const tableEl = elements.find(e => e.type === 'table') || {
    type: 'table',
    y: 54,
    tableColumns: ['code', 'name', 'unit', 'qty', 'price', 'amount'],
    showIndex: true,
  }
  const titleEl = elements.find(e => e.type === 'title')
  const standard = tableEl.printStyle === 'document'
  const textEls = sortVisualOrder(elements.filter(e => e.type === 'text'))
  const orderField = textEls.find(e => e.fieldKey === (tpl.draftReference || 'orderNo') && e.printStyle === 'document' && e.y < tableEl.y)
  const company = elements.some(isCompanyText) ? await loadCompany?.() : null
  const identity = textEls.filter(e => e.y < tableEl.y && isCompanyText(e))
  const date = identity.length ? textEls.find(e => e.fieldKey === 'orderDate' && e.y < tableEl.y) : undefined
  const operator = tpl.draftReference && textEls.find(e => e.fieldKey === 'operator')
  const headerTexts = textEls.filter(e => e.y < tableEl.y && e !== orderField && e !== date && e !== operator && !isCompanyText(e))
  const footerTexts = textEls.filter(e => e.y >= tableEl.y && e.printStyle !== 'signature')
  const signatures = textEls.filter(e => e.y >= tableEl.y && e.printStyle === 'signature')

  const colKeys = Array.isArray(tableEl.tableColumns) && tableEl.tableColumns.length
    ? tableEl.tableColumns
    : ['code', 'name', 'unit', 'qty', 'price', 'amount']
  const showIndex = tableEl.showIndex !== false

  const excelColumns = [
    ...(showIndex ? [{ key: '__index', header: '序号', align: 'center', width: 8 }] : []),
    ...colKeys.map(k => ({
      key: k,
      header: COL_DEF[k]?.label || k,
      align: COL_DEF[k]?.align || 'left',
      width: tableEl.tableColumnWidths?.[k]
        ? Math.max(8, Math.round(Number(tableEl.tableColumnWidths[k]) * 0.65))
        : (COL_DEF[k]?.width || 16),
    })),
  ]

  const wb = new ExcelJS.Workbook()
  const logo = elements.some(isCompanyLogo) ? workbookLogo(wb, await readPrintLogo(loadLogo)) : null
  wb.creator = '极序 Flow · 小满'
  wb.created = new Date()

  const sections = Array.isArray(model.sections) && model.sections.length ? model.sections : []
  sections.forEach((section, sIdx) => {
    const data = buildTemplateFieldData(model, section, tpl, company)
    const ws = wb.addWorksheet(sanitizeSheetName(section.title || section.counterpartyName, sIdx))
    ws.columns = excelColumns.map(c => ({ key: c.key, width: c.width }))
    const totalColCount = Math.max(excelColumns.length, 4)
    if (standard) {
      ws.views = [{ showGridLines: false }]
      ws.headerFooter.oddFooter = '&R第 &P 页 / 共 &N 页'
      Object.assign(ws.pageSetup, { fitToPage: true, fitToWidth: 1, fitToHeight: 0,
        paperSize: tpl.paperSize === 'A5' ? 11 : tpl.paperSize === 'A6' ? 70 : 9,
        margins: { top: 0.38, bottom: 0.38, left: 0.55, right: 0.55, header: 0.2, footer: 0.2 } })
    }

    // 1. 模板大标题
    let rowCursor = 1
    if (tpl.draftReference) {
      const fieldText = el => el && data[el.fieldKey] ? `${el.label}：${data[el.fieldKey]}` : ''
      rowCursor = writeDocumentHeader(ws, {
        title: data.title, logo, split: 3,
        rows: [
          [fieldText(orderField), data.companyName],
          [fieldText(date), data.companyContactLine],
          [fieldText(operator), data.companyAddress],
        ],
      })
    } else {
      const textEnd = logo ? totalColCount - 2 : totalColCount
      const titleEnd = orderField ? Math.ceil(textEnd / 2) : textEnd
      ws.mergeCells(rowCursor, 1, rowCursor, titleEnd)
      const titleCell = ws.getCell(rowCursor, 1)
      titleCell.value = titleEl ? (data[titleEl.fieldKey] || titleEl.label) : data.title
      titleCell.font = { size: standard ? 18 : 14, bold: true, color: { argb: 'FF161616' } }
      titleCell.alignment = { horizontal: titleEl?.textAlign || 'center', vertical: 'middle', shrinkToFit: true }
      if (orderField) {
        ws.mergeCells(rowCursor, titleEnd + 1, rowCursor, textEnd)
        const number = ws.getCell(rowCursor, titleEnd + 1)
        number.value = `${orderField.label}  ${data.orderNo}`
        number.font = { size: 11, bold: true, color: { argb: 'FF111111' } }
        number.alignment = { horizontal: orderField.textAlign, vertical: 'middle', shrinkToFit: true }
      }
      ws.getRow(rowCursor).height = logo ? 60 : standard ? 38 : 28
      if (logo) placeWorkbookLogo(ws, logo, totalColCount)
      if (standard) {
        for (let i = 1; i <= totalColCount; i++) {
          ws.getCell(rowCursor, i).border = { bottom: { style: 'medium', color: { argb: 'FF232323' } } }
        }
      }
      rowCursor++

      // 右栏只列实际配置的本公司资料。与左栏的客户 / 供应商、收货地址分开。
      if (identity.length) {
        const lines = identity.map(e => data[e.fieldKey]).filter(Boolean)
        if (date || lines.length) {
          const mid = date ? Math.floor(totalColCount / 2) : 0
          if (date) {
            ws.mergeCells(rowCursor, 1, rowCursor, mid)
            const cell = ws.getCell(rowCursor, 1)
            cell.value = `${date.label}：${data.orderDate}`
            cell.alignment = { vertical: 'middle', shrinkToFit: true }
          }
          ws.mergeCells(rowCursor, mid + 1, rowCursor, totalColCount)
          const sender = ws.getCell(rowCursor, mid + 1)
          sender.value = lines.join('\n')
          sender.font = { size: 10 }
          sender.alignment = { horizontal: 'right', vertical: 'middle', wrapText: true }
          const width = excelColumns.slice(mid).reduce((sum, c) => sum + c.width, 0)
          ws.getRow(rowCursor++).height = draftRowHeight([{ key: 'identity', width }], { identity: sender.value })
        }
      }
    }
    // 2. 白底信息区只合并画布同一行的字段，制单人、地址与备注各占一行。旧模板仍依次两两配对。
    for (let i = 0; i < headerTexts.length;) {
      const left = headerTexts[i]
      const next = headerTexts[i + 1]
      const right = left.labelStyle === 'inline' && next?.y !== left.y ? undefined : next
      i += right ? 2 : 1
      const row = ws.getRow(rowCursor)
      row.height = standard ? 25 : 20
      const mid = Math.ceil(totalColCount / 2)
      ws.mergeCells(rowCursor, 1, rowCursor, !standard || right ? mid : totalColCount)
      row.getCell(1).value = `${left.label}：${data[left.fieldKey] ?? ''}`
      row.getCell(1).font = { bold: left.fontWeight === 'bold', color: { argb: 'FF333333' } }
      if (standard) row.getCell(1).alignment = { vertical: 'middle', shrinkToFit: true }
      if (right) {
        ws.mergeCells(rowCursor, mid + 1, rowCursor, totalColCount)
        row.getCell(mid + 1).value = `${right.label}：${data[right.fieldKey] ?? ''}`
        row.getCell(mid + 1).font = { bold: right.fontWeight === 'bold', color: { argb: 'FF333333' } }
        row.getCell(mid + 1).alignment = { horizontal: right.textAlign || 'left', vertical: 'middle', shrinkToFit: standard }
      }
      rowCursor++
    }
    if (standard) ws.getRow(rowCursor).height = 6
    rowCursor++

    // 3. 明细表头（完全按打印模板 tableColumns 与 showIndex）
    const headerRow = ws.getRow(rowCursor)
    headerRow.values = excelColumns.map(c => c.header)
    headerRow.height = 24
    if (standard) ws.pageSetup.printTitlesRow = `1:${rowCursor}`
    headerRow.eachCell((cell, colIdx) => {
      cell.font = { bold: true, color: { argb: standard ? 'FF111111' : 'FFFFFFFF' } }
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: standard ? 'FFDEDEDE' : 'FF333333' } }
      cell.alignment = { horizontal: standard ? excelColumns[colIdx - 1].align : 'center', vertical: 'middle' }
      cell.border = { bottom: { style: 'thin', color: { argb: 'FF949494' } } }
    })
    rowCursor++

    // 4. 明细行
    const lines = Array.isArray(section.lines) ? section.lines : []
    lines.forEach((line, idx) => {
      const record = {}
      if (showIndex) record.__index = idx + 1
      for (const colKey of colKeys) {
        const text = resolveLineCellText(colKey, line, tableEl)
        if (colKey === 'qty') record[colKey] = Number(line.qty || 0)
        else if (colKey === 'price') record[colKey] = Number(line.unitPrice || 0)
        else if (colKey === 'amount') record[colKey] = Number((Number(line.lineAmountCents || 0) / 100).toFixed(2))
        else record[colKey] = text
      }
      const row = ws.addRow(record)
      row.height = standard ? draftRowHeight(excelColumns, record) : 21
      row.eachCell((cell, colIdx) => {
        const col = excelColumns[colIdx - 1]
        cell.border = { bottom: { style: 'hair', color: { argb: 'FFCACACA' } } }
        if (!standard && idx % 2 === 1) cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFAFAFA' } }
        cell.alignment = {
          horizontal: col?.align || 'left', vertical: 'middle',
          wrapText: standard && typeof cell.value === 'string',
          shrinkToFit: standard && typeof cell.value === 'number',
        }
        if (col?.key === 'amount') cell.numFmt = '0.00'
        if (standard && col?.key === 'price') cell.numFmt = '#,##0.00######'
      })
      rowCursor++
    })

    // 5. 模板表尾字段（金额合计/折扣/订单金额/备注等）
    if (standard) ws.getRow(rowCursor).height = 6
    rowCursor++
    for (const footerEl of footerTexts) {
      ws.mergeCells(rowCursor, 1, rowCursor, totalColCount)
      const row = ws.getRow(rowCursor)
      const highlight = standard && ['totalAmount', 'netAmount'].includes(footerEl.fieldKey) && footerEl.fontWeight === 'bold'
      row.height = highlight ? 30 : footerEl.fieldKey === 'remark' ? 24 : 22
      const cell = row.getCell(1)
      cell.value = `${footerEl.label}：${data[footerEl.fieldKey] ?? ''}`
      cell.font = { bold: footerEl.fontWeight === 'bold', size: highlight ? 14 : footerEl.fontSize >= 11 ? 11 : 10, color: { argb: 'FF161616' } }
      if (highlight && !tpl.draftReference) cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF2F2F2' } }
      cell.alignment = { horizontal: footerEl.textAlign || 'left', vertical: 'middle', shrinkToFit: true }
      if (footerEl.border) {
        cell.border = {
          top: { style: 'thin', color: { argb: 'FFCBCBCB' } },
          bottom: { style: 'thin', color: { argb: 'FFCBCBCB' } },
          left: { style: 'thin', color: { argb: 'FFCBCBCB' } },
          right: { style: 'thin', color: { argb: 'FFCBCBCB' } },
        }
      }
      rowCursor++
    }
    if (signatures.length) {
      if (standard) ws.getRow(rowCursor).height = 6
      const span = Math.min(totalColCount, signatures.length)
      signatures.forEach((el, i) => {
        const pos = i % span
        const r = rowCursor + 1 + Math.floor(i / span)
        const first = Math.floor(pos * totalColCount / span) + 1
        const last = Math.floor((pos + 1) * totalColCount / span)
        if (first < last) ws.mergeCells(r, first, r, last)
        const cell = ws.getCell(r, first)
        cell.value = el.label
        cell.font = { size: el.fontSize, color: { argb: 'FF484848' } }
        cell.border = { bottom: { style: 'thin', color: { argb: 'FF808080' } } }
        cell.alignment = { vertical: 'middle' }
        ws.getRow(r).height = 34
      })
    }
  })

  const out = await wb.xlsx.writeBuffer()
  return Buffer.isBuffer(out) ? out : Buffer.from(out)
}

function drawTextInBox(ctx, text, x, y, w, h, { fontSizePx, bold = false, align = 'left', color = '#161616', wrap = false } = {}) {
  ctx.save()
  ctx.beginPath()
  ctx.rect(x, y, w, h)
  ctx.clip()
  ctx.fillStyle = color
  ctx.font = `${bold ? 'bold ' : ''}${fontSizePx}px "${FONT_FAMILY}"`
  ctx.textBaseline = 'top'
  ctx.textAlign = align
  const anchor = align === 'right' ? x + w - 4 : align === 'center' ? x + w / 2 : x + 4
  const maxW = Math.max(8, w - 8)
  const raw = String(text ?? '')

  if (!wrap) {
    let display = raw.replace(/\s+/g, ' ')
    while (display.length > 1 && ctx.measureText(display).width > maxW) display = display.slice(0, -1)
    if (display !== raw.replace(/\s+/g, ' ') && display.length > 1) display = `${display.slice(0, -1)}…`
    const topY = y + Math.max(0, (h - fontSizePx) / 2)
    ctx.fillText(display, anchor, topY)
  } else {
    const lineH = Math.ceil(fontSizePx * 1.32)
    let cy = y + 3
    let line = ''
    for (const ch of raw.replace(/\r\n?/g, '\n')) {
      if (cy + fontSizePx > y + h) break
      if (ch === '\n') {
        ctx.fillText(line, anchor, cy)
        cy += lineH
        line = ''
        continue
      }
      if (line && ctx.measureText(line + ch).width > maxW) {
        ctx.fillText(line, anchor, cy)
        cy += lineH
        line = ''
      }
      line += ch
    }
    if (line && cy + fontSizePx <= y + h + 4) ctx.fillText(line, anchor, cy)
  }
  ctx.restore()
}

function computeTableColWidthsPx(tableEl, tableWpx) {
  const colKeys = Array.isArray(tableEl.tableColumns) && tableEl.tableColumns.length
    ? tableEl.tableColumns
    : ['code', 'name', 'unit', 'qty', 'price', 'amount']
  const showIndex = tableEl.showIndex !== false
  const explicit = tableEl.tableColumnWidths || {}
  const mmToPx = tableEl.width > 0 ? tableWpx / tableEl.width : 1
  const indexW = showIndex && tableEl.printStyle === 'document' && explicit['#'] > 0
    ? Number(explicit['#']) * mmToPx : showIndex ? Math.min(46, Math.max(30, 9 * mmToPx)) : 0
  const remainingW = Math.max(100, tableWpx - indexW)

  const fixed = colKeys.map(k => (explicit[k] != null && Number(explicit[k]) > 0 ? Number(explicit[k]) * mmToPx : null))
  const fixedSum = fixed.reduce((s, v) => s + (v || 0), 0)
  const unspecifiedCount = fixed.filter(v => v == null).length

  let widths
  if (unspecifiedCount === 0 && fixedSum > 0) {
    const ratio = remainingW / fixedSum
    widths = fixed.map(v => v * ratio)
  } else if (fixedSum >= remainingW * 0.85 && unspecifiedCount > 0) {
    const totalWeight = colKeys.reduce((s, k) => s + (COL_DEF[k]?.width || 14), 0)
    widths = colKeys.map(k => (remainingW * (COL_DEF[k]?.width || 14)) / totalWeight)
  } else {
    const unspecPool = remainingW - fixedSum
    const unspecWeight = colKeys.reduce((s, k, idx) => s + (fixed[idx] == null ? (COL_DEF[k]?.width || 14) : 0), 0)
    widths = colKeys.map((k, idx) => fixed[idx] != null ? fixed[idx] : (unspecPool * (COL_DEF[k]?.width || 14)) / Math.max(1, unspecWeight))
  }

  return [
    ...(showIndex ? [{ key: '__index', label: '序号', align: 'center', width: indexW }] : []),
    ...colKeys.map((k, i) => ({ key: k, label: COL_DEF[k]?.label || k, align: COL_DEF[k]?.align || 'left', width: widths[i] })),
  ]
}

function horizontalLine(ctx, x, y, width, color, thickness = 1) {
  ctx.fillStyle = color
  ctx.fillRect(x, y, width, thickness)
}

// 新版草稿按实际列宽测量换行，同一商品的名称、型号和颜色随整行换页。
function documentRow(ctx, cols, table, line, i, fontSize, minHeight) {
  const cells = cols.map(col => {
    let value = col.key === '__index' ? String(i + 1) : resolveLineCellText(col.key, line, table)
    if (col.key === 'price') value = `¥${priceFormat.format(line.unitPrice)}`
    if (col.key === 'amount') value = formatMoneyFromCents(line.lineAmountCents, true)
    const text = []
    for (const [j, part] of String(value).split('\n').entries()) {
      const secondary = col.key === 'name' && j > 0
      const size = secondary ? Math.round(fontSize * 0.91) : fontSize
      const bold = !secondary && ['name', 'qty'].includes(col.key)
      const opts = { fontSizePx: size, bold, align: col.align, color: secondary ? '#4D4D4D' : '#171717' }
      ctx.font = `${bold ? 'bold ' : ''}${size}px "${FONT_FAMILY}"`
      let current = ''
      // 句尾标点跟随前一个字，避免括号单独折到下一行。
      for (const ch of part.match(/.[，。；：、）】》)]*/gu) || []) {
        if (current && table.tableRowWrap !== false && ctx.measureText(current + ch).width > col.width - 10) {
          text.push({ value: current, opts })
          current = ''
        }
        current += ch
      }
      text.push({ value: current, opts })
    }
    return text
  })
  const lineHeight = Math.ceil(fontSize * 1.38)
  const height = Math.max(minHeight, ...cells.map(c => c.length * lineHeight + fontSize))
  return { cells, height, lineHeight }
}

function packJpegPagesToPdf(pages) {
  const chunks = []
  let offset = 0
  const offsets = [0]
  const push = buf => {
    const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf, 'latin1')
    chunks.push(b)
    offset += b.length
  }

  push('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n')
  const pageCount = pages.length
  const totalObjects = 2 + pageCount * 3

  const startObj = id => {
    offsets[id] = offset
    push(`${id} 0 obj\n`)
  }

  startObj(1)
  push('<< /Type /Catalog /Pages 2 0 R >>\nendobj\n')

  const kids = []
  for (let i = 0; i < pageCount; i++) kids.push(`${3 + i * 3} 0 R`)
  startObj(2)
  push(`<< /Type /Pages /Kids [ ${kids.join(' ')} ] /Count ${pageCount} >>\nendobj\n`)

  for (let i = 0; i < pageCount; i++) {
    const pageObjId = 3 + i * 3
    const contentObjId = pageObjId + 1
    const imageObjId = pageObjId + 2
    const { jpeg, width, height, ptW, ptH } = pages[i]
    const contentStream = `q\n${ptW.toFixed(2)} 0 0 ${ptH.toFixed(2)} 0 0 cm\n/Im${i} Do\nQ\n`

    startObj(pageObjId)
    push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${ptW.toFixed(2)} ${ptH.toFixed(2)}] /Resources << /XObject << /Im${i} ${imageObjId} 0 R >> >> /Contents ${contentObjId} 0 R >>\nendobj\n`)

    startObj(contentObjId)
    push(`<< /Length ${Buffer.byteLength(contentStream, 'latin1')} >>\nstream\n${contentStream}endstream\nendobj\n`)

    startObj(imageObjId)
    push(`<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n`)
    push(jpeg)
    push('\nendstream\nendobj\n')
  }

  const xrefOffset = offset
  push(`xref\n0 ${totalObjects + 1}\n`)
  push('0000000000 65535 f \n')
  for (let id = 1; id <= totalObjects; id++) {
    push(`${String(offsets[id]).padStart(10, '0')} 00000 n \n`)
  }
  push(`trailer\n<< /Size ${totalObjects + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`)
  return Buffer.concat(chunks)
}

/**
 * 严格按打印模板 `layout.elements` 坐标（mm）、纸张尺寸与列配置渲染多页 PDF Buffer。
 */
async function buildDraftPdfBuffer(model, template, loadLogo, loadCompany) {
  ensureCjkFont()
  const tpl = resolveDraftTemplate(model, template)
  const paper = PAPER_MM[tpl.paperSize] || PAPER_MM.A4
  const paperWmm = Number(tpl.layout.canvasWidthMm) || paper.w
  const paperHmm = Number(tpl.layout.canvasHeightMm) || paper.h
  const DPI = 150
  const MM_PX = DPI / 25.4
  const PT_PER_MM = 72 / 25.4
  const PT_PX = DPI / 72

  const W = Math.round(paperWmm * MM_PX)
  const H = Math.round(paperHmm * MM_PX)
  const ptW = paperWmm * PT_PER_MM
  const ptH = paperHmm * PT_PER_MM

  const margins = tpl.layout.margins || {}
  const marginLeftPx = Number(margins.left || 0) * MM_PX
  const marginTopPx = Number(margins.top ?? 8) * MM_PX
  const marginBottomPx = Number(margins.bottom ?? 8) * MM_PX

  const elements = tpl.layout.elements
  const tableEl = elements.find(e => e.type === 'table') || null
  const nonTableEls = elements.filter(e => e.type !== 'table')
  const aboveTableEls = tableEl ? nonTableEls.filter(e => e.y < tableEl.y) : nonTableEls
  const belowTableEls = tableEl ? nonTableEls.filter(e => e.y >= tableEl.y) : []
  const logo = elements.some(isCompanyLogo) ? await readPrintLogo(loadLogo) : null
  const company = elements.some(isCompanyText) ? await loadCompany?.() : null
  const headHeight = letterheadHeight(tpl, tableEl)
  const continuation = aboveTableEls.filter(el => headHeight && el.y < headHeight)
  const nextTableY = marginTopPx + (headHeight ? headHeight * MM_PX : 20)

  const drawElement = (ctx, el, data, yShiftPx = 0) => {
    const x = marginLeftPx + el.x * MM_PX
    const y = marginTopPx + el.y * MM_PX + yShiftPx
    const w = el.width * MM_PX
    const h = Math.max(16, el.height * MM_PX)
    const fontSizePx = Math.max(11, Math.round((Number(el.fontSize) || 9) * PT_PX))

    if (isCompanyLogo(el) && logo) {
      const scale = Math.min(w / logo.width, h / logo.height)
      const dx = (w - logo.width * scale) * (el.textAlign === 'right' ? 1 : el.textAlign === 'center' ? 0.5 : 0)
      ctx.drawImage(logo, x + dx, y + (h - logo.height * scale) / 2, logo.width * scale, logo.height * scale)
      return
    }
    if (el.type === 'divider') {
      if (el.printStyle === 'document') {
        horizontalLine(ctx, x, y + el.height * MM_PX / 2, w, '#232323', 0.36 * MM_PX)
        return
      }
      ctx.strokeStyle = '#646464'
      ctx.lineWidth = 1.5
      ctx.beginPath()
      ctx.moveTo(x, y + h / 2)
      ctx.lineTo(x + w, y + h / 2)
      ctx.stroke()
      return
    }
    if (el.type === 'title') {
      drawTextInBox(ctx, data[el.fieldKey] || el.label, x, y, w, h, {
        fontSizePx, bold: true, align: el.textAlign || 'center', color: '#161616',
      })
      return
    }
    if (el.type === 'text') {
      if (el.border) {
        ctx.strokeStyle = '#949494'
        ctx.lineWidth = 1
        ctx.strokeRect(x, y, w, h)
      }
      const val = data[el.fieldKey] ?? ''
      if (el.printStyle === 'signature') {
        const gap = Math.max(0, h - fontSizePx * 1.9)
        horizontalLine(ctx, x, y + gap, w, '#777777')
        drawTextInBox(ctx, el.label, x, y + gap, w, h - gap, { fontSizePx, color: '#484848' })
        return
      }
      if (el.printStyle === 'document') {
        const size = Math.min(fontSizePx, Math.round(9 * PT_PX))
        const right = el.textAlign === 'right'
        const amount = ['totalAmount', 'netAmount', 'discountAmount'].includes(el.fieldKey)
        const note = el.fieldKey === 'remark'
        const headline = el.fieldKey === (tpl.draftReference || 'orderNo')
        const highlight = amount && el.fontWeight === 'bold'
        const inline = el.labelStyle === 'inline'
        const band = !inline && ['customerName', 'supplierName', 'returnParty', 'warehouseName'].includes(el.fieldKey)
        const labelW = el.label && el.showLabel !== false ? Math.min(w / 2, (Math.max(note && !inline ? 2 : 4, el.label.length) + 1.25) * size) : 0
        ctx.font = `${el.fontWeight === 'bold' ? 'bold ' : ''}${fontSizePx}px "${FONT_FAMILY}"`
        const pad = band ? Math.round(1.6 * MM_PX) : 0
        const valueW = w - labelW - 2 * pad
        if (band) {
          ctx.fillStyle = '#EDEDED'
          ctx.fillRect(x, y, w, h)
        }
        if (highlight) horizontalLine(ctx, x, y, w, '#262626', 2)
        if (labelW) drawTextInBox(ctx, el.label, x + pad, y, labelW, note ? fontSizePx * 1.75 : h, {
          fontSizePx: size, bold: highlight || band, color: highlight ? '#222222' : '#505050',
        })
        if (!val && ['receiverName', 'receiverPhone', 'receiverAddress'].includes(el.fieldKey)) {
          horizontalLine(ctx, x + labelW, y + h * 0.82, w - labelW, '#BDBDBD')
          return
        }
        drawTextInBox(ctx, val, x + pad + labelW, y, valueW, h, {
          fontSizePx, bold: el.fontWeight === 'bold', align: right ? 'right' : el.textAlign, color: headline || highlight ? '#101010' : '#161616',
          wrap: note || (ctx.measureText(String(val)).width > valueW - 8 && h > fontSizePx * 2.35),
        })
        return
      }
      const content = el.label ? `${el.label}：${val}` : val
      drawTextInBox(ctx, content, x, y, w, h, {
        fontSizePx,
        bold: el.fontWeight === 'bold',
        align: el.textAlign || 'left',
        color: '#161616',
        wrap: h > fontSizePx * 1.8,
      })
    }
  }

  const sections = Array.isArray(model.sections) && model.sections.length ? model.sections : []
  const renderedPages = []

  for (const section of sections) {
    const data = buildTemplateFieldData(model, section, tpl, company)
    const lines = Array.isArray(section.lines) ? section.lines : []

    if (!tableEl) {
      const canvas = createCanvas(W, H)
      const ctx = canvas.getContext('2d')
      ctx.fillStyle = '#FFFFFF'
      ctx.fillRect(0, 0, W, H)
      for (const el of nonTableEls) drawElement(ctx, el, data)
      renderedPages.push({ jpeg: await canvas.encode('jpeg', 90), width: W, height: H, ptW, ptH })
      continue
    }

    const tableX = marginLeftPx + tableEl.x * MM_PX
    const tableY = marginTopPx + tableEl.y * MM_PX
    const tableW = tableEl.width * MM_PX
    const tableFontPx = Math.max(11, Math.round((Number(tableEl.fontSize) || 9) * PT_PX))
    const standard = tableEl.printStyle === 'document'
    const headerH = Math.max(28, Math.round(tableFontPx * (standard ? 2.65 : 1.85)))
    const rowH = Math.max(
      Math.round(tableFontPx * 1.95),
      tableEl.tableMinRowHeightMm ? Math.round(tableEl.tableMinRowHeightMm * MM_PX) : 0,
    )
    const cols = computeTableColWidthsPx(tableEl, tableW)

    // 计算表尾区域所需高度，以便末页放得下表尾元素
    const footerMaxBottom = belowTableEls.length
      ? Math.max(...belowTableEls.map(e => (e.y + e.height) - (tableEl.y + tableEl.height)))
      : 0
    const footerSpacePx = Math.max(0, footerMaxBottom * MM_PX) + 40
    const measure = standard ? createCanvas(1, 1).getContext('2d') : null
    const rows = lines.map((line, i) => standard
      ? documentRow(measure, cols, tableEl, line, i, tableFontPx, rowH)
      : { line, height: rowH })
    const pageChunks = []
    let cursor = 0
    do {
      const startIdx = cursor
      const isFirst = startIdx === 0
      const top = isFirst ? tableY : nextTableY
      let room = H - marginBottomPx - top - headerH
      if (!standard) room -= isFirst ? footerSpacePx : 52
      while (cursor < rows.length) {
        const required = rows[cursor].height + (standard && cursor === rows.length - 1 ? footerSpacePx : 0)
        if (required > room && cursor > startIdx) break
        room -= rows[cursor].height
        cursor++
      }
      pageChunks.push({ startIdx, rows: rows.slice(startIdx, cursor), isFirst, isLast: cursor === rows.length })
    } while (cursor < rows.length)

    for (const [pageIndex, chunk] of pageChunks.entries()) {
      const canvas = createCanvas(W, H)
      const ctx = canvas.getContext('2d')
      ctx.fillStyle = '#FFFFFF'
      ctx.fillRect(0, 0, W, H)

      for (const el of chunk.isFirst ? aboveTableEls : continuation) drawElement(ctx, el, data)
      if (standard && marginBottomPx >= 8 * MM_PX) {
        const key = tpl.draftReference || 'orderNo'
        const prefix = data[key] && aboveTableEls.some(e => e.fieldKey === key) ? `${data[key]}   ·   ` : ''
        drawTextInBox(ctx, `${prefix}第 ${pageIndex + 1} 页 / 共 ${pageChunks.length} 页`, tableX, H - marginBottomPx, tableW, marginBottomPx, {
          fontSizePx: Math.round(8.5 * PT_PX), align: 'right', color: '#505050',
        })
      }

      let curY = chunk.isFirst ? tableY : nextTableY
      // 表头
      ctx.fillStyle = standard ? '#DEDEDE' : '#F1F1F1'
      ctx.fillRect(tableX, curY, tableW, headerH)
      ctx.strokeStyle = '#484848'
      ctx.lineWidth = 1
      if (standard) {
        horizontalLine(ctx, tableX, curY, tableW, '#333333', 2)
        horizontalLine(ctx, tableX, curY + headerH, tableW, '#777777')
      } else ctx.strokeRect(tableX, curY, tableW, headerH)
      let cx = tableX
      for (const col of cols) {
        drawTextInBox(ctx, col.label, cx, curY, col.width, headerH, {
          fontSizePx: tableFontPx, bold: true, align: col.align, color: standard ? '#111111' : '#161616',
        })
        if (!standard && cx > tableX) {
          ctx.beginPath()
          ctx.moveTo(cx, curY)
          ctx.lineTo(cx, curY + headerH)
          ctx.stroke()
        }
        cx += col.width
      }
      curY += headerH

      // 明细行
      chunk.rows.forEach((row, idx) => {
        if (standard) {
          let rx = tableX
          row.cells.forEach((text, colIndex) => {
            const top = curY + (row.height - text.length * row.lineHeight) / 2
            text.forEach(({ value, opts }, j) => {
              drawTextInBox(ctx, value, rx, top + j * row.lineHeight, cols[colIndex].width, row.lineHeight, opts)
            })
            rx += cols[colIndex].width
          })
          curY += row.height
          const last = idx === chunk.rows.length - 1
          horizontalLine(ctx, tableX, curY, tableW, last ? '#252525' : '#BDBDBD', last ? 2 : 1)
          return
        }
        ctx.strokeStyle = '#949494'
        ctx.lineWidth = 1
        ctx.strokeRect(tableX, curY, tableW, rowH)
        let rx = tableX
        for (const col of cols) {
          const cellText = col.key === '__index'
            ? String(chunk.startIdx + idx + 1)
            : resolveLineCellText(col.key, row.line, tableEl)
          drawTextInBox(ctx, cellText, rx, curY, col.width, rowH, {
            fontSizePx: tableFontPx,
            bold: false,
            align: col.align,
            color: '#161616',
            wrap: tableEl.tableRowWrap !== false,
          })
          if (rx > tableX) {
            ctx.beginPath()
            ctx.moveTo(rx, curY)
            ctx.lineTo(rx, curY + rowH)
            ctx.stroke()
          }
          rx += col.width
        }
        curY += rowH
      })

      if (chunk.isLast && belowTableEls.length) {
        const origTableBottom = marginTopPx + (tableEl.y + tableEl.height) * MM_PX
        const yShift = curY - origTableBottom + 10
        for (const el of belowTableEls) drawElement(ctx, el, data, yShift)
      }

      renderedPages.push({ jpeg: await canvas.encode('jpeg', 90), width: W, height: H, ptW, ptH })
    }
  }

  return packJpegPagesToPdf(renderedPages)
}

module.exports = {
  resolveTemplate,
  buildExportFilename,
  buildDraftXlsxBuffer,
  buildDraftPdfBuffer,
}
