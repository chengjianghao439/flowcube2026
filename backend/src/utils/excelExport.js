const ExcelJS = require('exceljs')
const { beijingTodayYmd } = require('./backendTime')

function ymd(value) {
  if (!value) return ''
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}(?:$|[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$)/.test(value)) return value.slice(0, 10)
  const d = value instanceof Date ? value : new Date(value)
  return Number.isNaN(d.getTime()) ? String(value).slice(0, 10) : beijingTodayYmd(d)
}

/**
 * 通用 xlsx 导出，直接写入 res 流
 * @param {object} res - Express response
 * @param {string} filename - 文件名（不含扩展名）
 * @param {string} sheetName - 工作表名
 * @param {Array<{header:string, key:string, width?:number, wrapText?:boolean}>} columns
 * @param {Array<object>} data
 */
async function exportXlsx(res, filename, sheetName, columns, data) {
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet(sheetName)
  fillSheet(ws, columns, data, 1)

  await writeWorkbook(res, wb, filename)
}

// Excel column widths use roughly one Latin character. Wide Unicode characters
// need two units; allow padding and explicit newlines instead of cutting values.
function wrappedTextHeight(value, width) {
  const capacity = Math.max(1, (width || 18) - 2)
  const lines = String(value ?? '').split(/\r?\n/).reduce((sum, line) => {
    const units = Array.from(line).reduce((n, char) => n + (char.codePointAt(0) >= 0x2e80 ? 2 : 1), 0)
    return sum + Math.max(1, Math.ceil(units / capacity))
  }, 0)
  return Math.min(409, Math.max(20, lines * 15))
}

/**
 * 防护 Excel/WPS 公式注入（CSV/Excel Injection）：
 * 仅对以 =/+/-/@/\t/\r 开头的文本前置单引号，保留合法纯负数字符串与占位符 '-' / '—'。
 */
function sanitizeExcelCellValue(val) {
  if (typeof val !== 'string' || !val) return val
  if (val === '-' || val === '—') return val
  if (/^-?\d+(?:\.\d+)?$/.test(val)) return val
  if (/^[=+\-@\t\r]/.test(val)) return `'${val}`
  return val
}

/**
 * 统一规范化导出时间值，避免把 mysql2 返回的 JS Date 对象直接 String(d).slice(0, 16)
 * 截成 "Thu Dec 03 2026 " 英文乱码：
 * - 合法 Date 直接透传，交由 fillSheet 转为北京时间可排序 Excel 日期单元格；
 * - ISO 字符串解析为 Date；
 * - 已格式化的本地日期字符串安全截取到分钟/秒。
 */
function normalizeExportDateTime(val, { withSeconds = false } = {}) {
  if (val == null || val === '') return ''
  if (val instanceof Date) {
    return Number.isNaN(val.getTime()) ? '' : val
  }
  const s = String(val).trim()
  if (!s) return ''
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(s)) {
    const parsed = new Date(s)
    if (!Number.isNaN(parsed.getTime())) return parsed
  }
  return s.slice(0, withSeconds ? 19 : 16)
}

function sanitizeRowForExcel(row) {
  if (!row || typeof row !== 'object') return row
  if (Array.isArray(row)) return row.map(sanitizeExcelCellValue)
  const out = {}
  for (const [k, v] of Object.entries(row)) {
    out[k] = sanitizeExcelCellValue(v)
  }
  return out
}

/**
 * 单 sheet 渲染（表头 + 斑马纹 + 细边框），多 sheet 导出复用同一份样式。
 * @param {number} startRow - 表头所在行（1 起）；startRow>1 时其上方的行留给汇总块
 */
function fillSheet(ws, columns, data, startRow = 1) {
  // 只给 key/width，**不给 header**：ExcelJS 会据 header 把整行表头钉在第 1 行；
  // 当调用方在顶部写了汇总块（summaryRows）时，A/B 之外的列会留下"幽灵表头"
  // （2026-09-27 用 3 列 + 2 行汇总的真实工作簿读回：C1 竟是「仓库」，而真表头在 A4）。
  // 表头统一由下面 headerRow.values 在 startRow 写，不受汇总块影响。
  ws.columns = columns.map(c => ({ key: c.key, width: c.width || 18 }))

  // 表头样式
  const headerRow = ws.getRow(startRow)
  headerRow.values = columns.map(c => c.header)
  headerRow.eachCell(cell => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } }
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF4472C4' } }
    cell.alignment = { horizontal: 'center', vertical: 'middle' }
    cell.border = { bottom: { style: 'thin', color: { argb: 'FFAAAAAA' } } }
  })
  headerRow.height = 24

  data.forEach((row, i) => {
    ws.addRow(sanitizeRowForExcel(row))
    const r = ws.getRow(startRow + 1 + i)
    r.eachCell((cell, columnNumber) => {
      cell.border = { bottom: { style: 'hair', color: { argb: 'FFDDDDDD' } } }
      const column = columns[columnNumber - 1]
      if (column.wrapText) {
        cell.alignment = { ...cell.alignment, vertical: 'top', wrapText: true }
        r.height = Math.max(r.height || 0, wrappedTextHeight(cell.value, column.width))
      }
      // mysql2 把 DATE/DATETIME 列返回成 JS Date 对象，exceljs 会按默认的 mm-dd-yy 写成日期单元格
      // （英文习惯，且与同一份表里 DATE_FORMAT 成字符串的列格式不一致）。这里统一指定数字格式：
      // 纯日期写 yyyy-mm-dd，带时分秒的写 yyyy-mm-dd hh:mm。设置 numFmt 而不是转字符串，
      // 是为了让 Excel 里仍可按日期排序与筛选（2026-09-16 修复）。
      if (cell.value instanceof Date) {
        // Excel 日期序列没有时区，用 UTC 分量承载北京时间墙钟。
        const d = new Date(cell.value.getTime() + 8 * 3600000)
        cell.value = d
        const hasTime = d.getUTCHours() || d.getUTCMinutes() || d.getUTCSeconds() || d.getUTCMilliseconds()
        cell.numFmt = hasTime ? 'yyyy-mm-dd hh:mm' : 'yyyy-mm-dd'
      }
    })
    if (i % 2 === 1) {
      r.eachCell(cell => { cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF5F7FA' } } }
      )
    }
  })
}

async function writeWorkbook(res, wb, filename) {
  const safeFilename = encodeURIComponent(filename)
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${safeFilename}.xlsx`)
  await wb.xlsx.write(res)
  res.end()
}

/**
 * 多 sheet xlsx 导出。payload.sheets = [{ sheetName, columns, rows, summaryRows? }]，
 * summaryRows 为 [[label, value], ...]，渲染为该 sheet 头部一个两列加粗汇总块，
 * 汇总块下方空一行再接标准表格（表头 + 数据）。
 */
async function exportMultiSheetXlsx(res, filename, sheets) {
  const wb = new ExcelJS.Workbook()
  for (const sheet of sheets) {
    const ws = wb.addWorksheet(sheet.sheetName)
    const summary = Array.isArray(sheet.summaryRows) ? sheet.summaryRows : []
    // 汇总块末尾空一行，表头从 summary.length + 2 行开始
    const startRow = summary.length ? summary.length + 2 : 1
    // 先铺表头与数据（表头由 fillSheet 在 startRow 写，不会再写第 1 行）
    fillSheet(ws, sheet.columns, sheet.rows || [], startRow)
    if (summary.length) {
      // 汇总块占第 1..n 行；fillSheet 已不再往第 1 行写表头，故不会互相覆盖
      summary.forEach(([label, value], i) => {
        const r = i + 1
        const labelCell = ws.getCell(`A${r}`)
        labelCell.value = sanitizeExcelCellValue(label)
        labelCell.font = { bold: true }
        const valueCell = ws.getCell(`B${r}`)
        valueCell.value = sanitizeExcelCellValue(value)
        valueCell.font = { bold: true }
        ws.getRow(r).height = 20
      })
    }
  }
  await writeWorkbook(res, wb, filename)
}

/**
 * 对账单专用导出：带抬头、合计行与签章栏的正式单据格式，直接发给往来方核对。
 *
 * 与 exportXlsx 的普通「列+行」表格不同——那种适合内部查数，发给客户则需要
 * 单据抬头（谁跟谁、对哪段期间的账）和确认签章位，对方才能签字回传。
 *
 * @param {object} res
 * @param {object} meta   { title, statementNo, partyName, partyLabel, periodStart, periodEnd, remark }
 * @param {Array}  items  [{ orderNo, createdAt, dueDate, totalAmount, paidAmount, balance }]
 */
async function exportStatementXlsx(res, meta, items) {
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet(meta.title)
  const COLS = ['A', 'B', 'C', 'D', 'E', 'F', 'G']
  ws.columns = [
    { key: 'idx', width: 6 }, { key: 'orderNo', width: 24 }, { key: 'createdAt', width: 14 },
    { key: 'dueDate', width: 14 }, { key: 'totalAmount', width: 16 },
    { key: 'paidAmount', width: 16 }, { key: 'balance', width: 16 },
  ]

  // ── 抬头 ──
  ws.mergeCells('A1:G1')
  const title = ws.getCell('A1')
  title.value = meta.title
  title.font = { bold: true, size: 18 }
  title.alignment = { horizontal: 'center', vertical: 'middle' }
  ws.getRow(1).height = 34

  const infoRows = [
    [`${meta.partyLabel}：${meta.partyName}`, `对账单号：${meta.statementNo}`],
    [
      `对账期间：${ymd(meta.periodStart) || '—'} 至 ${ymd(meta.periodEnd) || '—'}`,
      `打印日期：${beijingTodayYmd()}`,
    ],
  ]
  infoRows.forEach((pair, i) => {
    const r = 2 + i
    ws.mergeCells(`A${r}:D${r}`)
    ws.mergeCells(`E${r}:G${r}`)
    ws.getCell(`A${r}`).value = sanitizeExcelCellValue(pair[0])
    ws.getCell(`E${r}`).value = sanitizeExcelCellValue(pair[1])
    ws.getRow(r).height = 20
    ;['A', 'E'].forEach(c => { ws.getCell(`${c}${r}`).alignment = { vertical: 'middle' } })
    if (i === 0) {
      ws.getCell(`A${r}`).alignment = { vertical: 'middle', wrapText: true }
      ws.getRow(r).height = wrappedTextHeight(pair[0], 6 + 24 + 14 + 14)
    }
  })

  // ── 表头 ──
  const headerRow = 5
  const headers = ['序号', '单据编号', '单据日期', '到期日', '金额', '已结', '未结余额']
  headers.forEach((h, i) => {
    const cell = ws.getCell(`${COLS[i]}${headerRow}`)
    cell.value = h
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } }
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF4472C4' } }
    cell.alignment = { horizontal: 'center', vertical: 'middle' }
    cell.border = { top: { style: 'thin' }, bottom: { style: 'thin' }, left: { style: 'thin' }, right: { style: 'thin' } }
  })
  ws.getRow(headerRow).height = 24

  // ── 明细 ──
  const money = v => Number(v || 0)
  let total = 0, paid = 0, balance = 0
  items.forEach((it, i) => {
    const r = headerRow + 1 + i
    total += money(it.totalAmount); paid += money(it.paidAmount); balance += money(it.balance)
    const values = [
      i + 1, it.orderNo, ymd(it.createdAt), ymd(it.dueDate),
      money(it.totalAmount), money(it.paidAmount), money(it.balance),
    ]
    values.forEach((v, ci) => {
      const cell = ws.getCell(`${COLS[ci]}${r}`)
      cell.value = sanitizeExcelCellValue(v)
      cell.border = { top: { style: 'hair' }, bottom: { style: 'hair' }, left: { style: 'thin' }, right: { style: 'thin' } }
      if (ci >= 4) { cell.numFmt = '#,##0.00'; cell.alignment = { horizontal: 'right' } }
      else if (ci === 0) cell.alignment = { horizontal: 'center' }
    })
  })

  // ── 合计 ──
  const totalRow = headerRow + 1 + items.length
  ws.mergeCells(`A${totalRow}:D${totalRow}`)
  ws.getCell(`A${totalRow}`).value = '合计'
  ws.getCell(`A${totalRow}`).alignment = { horizontal: 'center', vertical: 'middle' }
  ;[total, paid, balance].forEach((v, i) => {
    const cell = ws.getCell(`${COLS[4 + i]}${totalRow}`)
    cell.value = v
    cell.numFmt = '#,##0.00'
    cell.alignment = { horizontal: 'right' }
  })
  for (const c of COLS) {
    const cell = ws.getCell(`${c}${totalRow}`)
    cell.font = { bold: true }
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF0F3F9' } }
    cell.border = { top: { style: 'thin' }, bottom: { style: 'double' }, left: { style: 'thin' }, right: { style: 'thin' } }
  }
  ws.getRow(totalRow).height = 22

  // ── 确认栏 ──
  let r = totalRow + 2
  if (meta.remark) {
    ws.mergeCells(`A${r}:G${r}`)
    ws.getCell(`A${r}`).value = sanitizeExcelCellValue(`备注：${meta.remark}`)
    r += 1
  }
  ws.mergeCells(`A${r}:G${r}`)
  ws.getCell(`A${r}`).value = '以上金额经双方核对，如无异议请签章确认后回传；如有异议请在收到后 3 个工作日内提出。'
  ws.getCell(`A${r}`).alignment = { vertical: 'middle', wrapText: true }
  ws.getRow(r).height = 22

  const signRow = r + 2
  ws.mergeCells(`A${signRow}:C${signRow}`)
  ws.mergeCells(`E${signRow}:G${signRow}`)
  ws.getCell(`A${signRow}`).value = '制单人：____________________'
  ws.getCell(`E${signRow}`).value = `${meta.partyLabel}签章：____________________`
  ws.getRow(signRow).height = 30

  const safeFilename = encodeURIComponent(`${meta.title}_${meta.partyName}_${meta.statementNo}`)
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${safeFilename}.xlsx`)
  await wb.xlsx.write(res)
  res.end()
}

module.exports = {
  exportXlsx,
  exportStatementXlsx,
  exportMultiSheetXlsx,
  ymd,
  sanitizeExcelCellValue,
  normalizeExportDateTime,
}
