const ExcelJS = require('exceljs')
const { beijingTodayYmd } = require('./backendTime')
const { readPrintLogo, workbookLogo, placeWorkbookLogo } = require('./printLogo')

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

/**
 * 格式化按单位分组的数量汇总，如「12 件 / 2 套」。
 */
function formatQtyByUnit(qtyByUnit) {
  if (!Array.isArray(qtyByUnit) || !qtyByUnit.length) return '0'
  return qtyByUnit.map(item => `${item.qty} ${item.unit}`).join(' / ')
}

/**
 * 构造已出库销售订单「发货清单（装箱单）」工作簿，供下载与单测直接复用。
 * 不含任何单价、成本或订单金额信息，专供收货人按箱开箱核验。
 */
function buildPackingListWorkbook(packingList, image) {
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('发货清单')
  const logo = workbookLogo(wb, image)
  ws.views = [{ showGridLines: false }]
  ws.headerFooter.oddFooter = '&R第 &P 页 / 共 &N 页'
  Object.assign(ws.pageSetup, { paperSize: 9, fitToPage: true, fitToWidth: 1, fitToHeight: 0, printTitlesRow: '1:2',
    margins: { top: 0.38, bottom: 0.38, left: 0.55, right: 0.55, header: 0.2, footer: 0.2 } })
  const COLS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I']
  ws.columns = [
    { key: 'idx', width: 7 },
    { key: 'code', width: 16 },
    { key: 'name', width: 28 },
    { key: 'spec', width: 16 },
    { key: 'article', width: 15 },
    { key: 'color', width: 11 },
    { key: 'qty', width: 11 },
    { key: 'unit', width: 8 },
    { key: 'check', width: 14 },
  ]

  const { order, sender, batches = [], packages = [], skuSummary = [], unshippedItems = [], summary } = packingList
  const totalBoxes = summary?.totalBoxes ?? packages.length
  const showBatchSection = Boolean(order?.isMultiBatch || batches.length > 1 || order?.isPartialShipment)
  const titleText = [
    sender?.companyName ? `${sender.companyName} ` : '',
    '发货清单（装箱单）',
    order?.isPartialShipment ? `【部分发货 · ${order?.currentBatchLabel || '第一批'}】` : (batches.length > 1 ? `【${order?.currentBatchLabel || `共 ${batches.length} 批`}】` : ''),
  ].join('')

  // ── 抬头 ──
  ws.mergeCells(logo ? 'A1:G1' : 'A1:I1')
  const titleCell = ws.getCell('A1')
  titleCell.value = sanitizeExcelCellValue(titleText)
  titleCell.font = { bold: true, size: 16, color: { argb: 'FF161616' } }
  titleCell.alignment = { horizontal: 'left', vertical: 'middle', wrapText: true }
  ws.getRow(1).height = Math.max(logo ? 60 : 38, wrappedTextHeight(titleText, logo ? 61 : 76) * 1.5)
  for (const col of COLS) {
    ws.getCell(`${col}1`).border = { bottom: { style: 'medium', color: { argb: 'FF232323' } } }
  }
  if (logo) placeWorkbookLogo(ws, logo, COLS.length)

  const trackingText = Array.isArray(order?.trackingNos) && order.trackingNos.length
    ? order.trackingNos.join('、')
    : '—'
  const headerPairs = [
    [`销售单号：${order?.orderNo || '—'}${showBatchSection && order?.currentBatchLabel ? `（${order.currentBatchLabel}）` : ''}`, `发货总箱数：共 ${totalBoxes} 箱（${formatQtyByUnit(summary?.qtyByUnit)}）`],
    [`客户名称：${order?.customerName || '—'}`, `发货仓库：${order?.warehouseName || '—'}`],
    [`收货人：${[order?.receiverName, order?.receiverPhone].filter(Boolean).join(' / ') || '—'}`, `出库日期：${ymd(order?.shippedAt) || '—'}`],
    [`收货地址：${order?.receiverAddress || '—'}`, `承运商 / 运单：${[order?.carrierName, trackingText].filter(Boolean).join(' · ') || '—'}`],
  ]
  const contact = [sender?.contact, sender?.phone].filter(Boolean).join(' ')
  const senderContact = contact ? `发货方联系：${contact}` : ''
  const senderAddress = sender?.address ? `发货地址：${sender.address}` : ''
  const remark = order?.remark ? `订单备注：${order.remark}` : ''
  headerPairs.push([remark || senderAddress || senderContact, `打印日期：${beijingTodayYmd()}`])
  if (remark && (senderAddress || senderContact)) headerPairs.push([senderAddress, senderContact])
  else if (senderAddress && senderContact) headerPairs.push([senderContact, ''])

  let rowIdx = 2
  headerPairs.forEach(([leftText, rightText], i) => {
    ws.mergeCells(`A${rowIdx}:E${rowIdx}`)
    ws.mergeCells(`F${rowIdx}:I${rowIdx}`)
    ws.getCell(`A${rowIdx}`).value = sanitizeExcelCellValue(leftText)
    ws.getCell(`F${rowIdx}`).value = sanitizeExcelCellValue(rightText)
    ws.getCell(`A${rowIdx}`).alignment = { vertical: 'middle', wrapText: true }
    ws.getCell(`F${rowIdx}`).alignment = { vertical: 'middle', wrapText: true }
    if (i === 0) {
      ws.getCell(`F${rowIdx}`).font = { bold: true, color: { argb: 'FF111111' } }
    }
    ws.getRow(rowIdx).height = Math.max(20, wrappedTextHeight(leftText, 68), wrappedTextHeight(rightText, 44))
    rowIdx += 1
  })

  ws.getRow(rowIdx++).height = 6

  const tableHeaders = ['序号', '商品编码', '商品名称', '型号', '供应商型号', '颜色', '装箱数量', '单位', '实收核验']
  // 箱内、汇总和未发货三处独立排版，每一行都取实际换行最多的字段。
  const detailHeight = (values, mergedLast = false) => Math.max(22, ...values.map((value, i) => {
    if (typeof value !== 'string') return 0
    const width = ws.getColumn(i + 1).width + (mergedLast && i === values.length - 1 ? ws.getColumn(i + 2).width : 0)
    return Math.min(409, wrappedTextHeight(value, width * 0.90) + 4)
  }))

  if (!packages.length) {
    ws.mergeCells(`A${rowIdx}:I${rowIdx}`)
    ws.getCell(`A${rowIdx}`).value = '该订单暂无装箱明细记录（可能为历史直接出库单据）'
    ws.getCell(`A${rowIdx}`).alignment = { horizontal: 'center', vertical: 'middle' }
    ws.getRow(rowIdx).height = 24
    rowIdx += 2
  } else {
    let lastBatchTaskId = null
    for (const pkg of packages) {
      if (showBatchSection && pkg.warehouseTaskId !== lastBatchTaskId) {
        lastBatchTaskId = pkg.warehouseTaskId
        const batchInfo = batches.find(b => b.taskId === pkg.warehouseTaskId)
        ws.mergeCells(`A${rowIdx}:I${rowIdx}`)
        const batchTitle = [
          `■ ${pkg.batchLabel || '第一批'}发货`,
          pkg.taskNo ? `任务号：${pkg.taskNo}` : '',
          pkg.warehouseName ? `发出仓：${pkg.warehouseName}` : '',
          pkg.shippedAt ? `出库日期：${ymd(pkg.shippedAt)}` : '',
          batchInfo ? `本批共 ${batchInfo.boxCount} 箱（${formatQtyByUnit(batchInfo.qtyByUnit)}）` : '',
        ].filter(Boolean).join('   ')
        const batchCell = ws.getCell(`A${rowIdx}`)
        batchCell.value = sanitizeExcelCellValue(batchTitle)
        batchCell.font = { bold: true, size: 11, color: { argb: 'FF222222' } }
        batchCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFDEDEDE' } }
        batchCell.alignment = { vertical: 'middle', wrapText: true }
        ws.getRow(rowIdx).height = Math.max(24, wrappedTextHeight(batchTitle, 109) + 4)
        rowIdx += 1
      }

      // 箱头条
      ws.mergeCells(`A${rowIdx}:I${rowIdx}`)
      const boxPrefix = showBatchSection
        ? `【${pkg.batchLabel || '第一批'} · 第 ${pkg.boxNo} / ${pkg.totalBoxes} 箱】`
        : `【第 ${pkg.boxNo} / ${pkg.totalBoxes} 箱】`
      const boxMeta = [
        boxPrefix,
        `箱码：${pkg.barcode}`,
        pkg.warehouseName ? `发出仓：${pkg.warehouseName}` : '',
        pkg.trackingNos?.length ? `运单：${pkg.trackingNos.join('、')}` : '',
        `本箱小计：共 ${pkg.skuCount} 种 · ${formatQtyByUnit(pkg.qtyByUnit)}`,
      ].filter(Boolean).join('   ')
      const boxBanner = ws.getCell(`A${rowIdx}`)
      boxBanner.value = sanitizeExcelCellValue(boxMeta)
      boxBanner.font = { bold: true, size: 11 }
      boxBanner.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF3F3F3' } }
      boxBanner.alignment = { vertical: 'middle', wrapText: true }
      COLS.forEach(c => {
        ws.getCell(`${c}${rowIdx}`).border = {
          top: { style: 'thin', color: { argb: 'FF777777' } },
          bottom: { style: 'thin', color: { argb: 'FF777777' } },
        }
      })
      ws.getRow(rowIdx).height = Math.max(24, wrappedTextHeight(boxMeta, 109) + 4)
      rowIdx += 1

      // 表头
      tableHeaders.forEach((h, i) => {
        const cell = ws.getCell(`${COLS[i]}${rowIdx}`)
        cell.value = h
        cell.font = { bold: true, color: { argb: 'FF111111' } }
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFDEDEDE' } }
        cell.alignment = { horizontal: 'center', vertical: 'middle' }
        cell.border = { bottom: { style: 'thin', color: { argb: 'FFAAAAAA' } } }
      })
      ws.getRow(rowIdx).height = 22
      rowIdx += 1

      // 箱内商品
      ;(pkg.items || []).forEach((item, idx) => {
        const vals = [
          idx + 1,
          item.productCode || '',
          item.productName || '',
          item.spec || '—',
          item.articleNumber || '—',
          item.color || '—',
          Number(item.qty || 0),
          item.unit || '',
          '☐ 实收：',
        ]
        vals.forEach((v, ci) => {
          const cell = ws.getCell(`${COLS[ci]}${rowIdx}`)
          cell.value = sanitizeExcelCellValue(v)
          cell.border = {
            top: { style: 'hair', color: { argb: 'FFDDDDDD' } },
            bottom: { style: 'hair', color: { argb: 'FFDDDDDD' } },
            left: { style: 'hair', color: { argb: 'FFEEEEEE' } },
            right: { style: 'hair', color: { argb: 'FFEEEEEE' } },
          }
          if (ci === 0 || ci === 7) cell.alignment = { horizontal: 'center', vertical: 'middle' }
          else if (ci === 6) {
            cell.alignment = { horizontal: 'right', vertical: 'middle' }
            cell.font = { bold: true }
          } else {
            cell.alignment = { vertical: 'middle', wrapText: true }
          }
        })
        ws.getRow(rowIdx).height = detailHeight(vals)
        rowIdx += 1
      })

      ws.getRow(rowIdx++).height = 6 // 箱间留白
    }
  }

  // ── 商品汇总反查表（多箱或存在明细时附带，方便收货人按品查箱） ──
  if (skuSummary.length > 0) {
    ws.mergeCells(`A${rowIdx}:I${rowIdx}`)
    const sumTitle = ws.getCell(`A${rowIdx}`)
    sumTitle.value = sanitizeExcelCellValue(`商品汇总与所在箱号对照（共 ${summary?.totalSkuCount ?? skuSummary.length} 种 · ${formatQtyByUnit(summary?.qtyByUnit)}）`)
    sumTitle.font = { bold: true, size: 11 }
    sumTitle.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF2F2F2' } }
    sumTitle.alignment = { vertical: 'middle' }
    ws.getRow(rowIdx).height = 22
    rowIdx += 1

    const sumHeaders = ['序号', '商品编码', '商品名称', '型号', '颜色', '实发合计', '单位', '所在箱号及数量分布']
    ws.mergeCells(`H${rowIdx}:I${rowIdx}`)
    sumHeaders.forEach((h, i) => {
      const col = COLS[i]
      const cell = ws.getCell(`${col}${rowIdx}`)
      cell.value = h
      cell.font = { bold: true }
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFDEDEDE' } }
      cell.alignment = { horizontal: i === 7 ? 'left' : 'center', vertical: 'middle' }
    })
    ws.getRow(rowIdx).height = 20
    rowIdx += 1

    skuSummary.forEach((sku, idx) => {
      ws.mergeCells(`H${rowIdx}:I${rowIdx}`)
      const dist = (sku.boxes || []).map(b => (
        showBatchSection && b.batchLabel ? `${b.batchLabel}-第${b.boxNo}箱(${b.qty})` : `第${b.boxNo}箱(${b.qty})`
      )).join('、')
      const vals = [
        idx + 1,
        sku.productCode || '',
        sku.productName || '',
        sku.spec || '—',
        sku.color || '—',
        Number(sku.totalQty || 0),
        sku.unit || '',
        dist,
      ]
      vals.forEach((v, ci) => {
        const cell = ws.getCell(`${COLS[ci]}${rowIdx}`)
        cell.value = sanitizeExcelCellValue(v)
        cell.border = { bottom: { style: 'hair', color: { argb: 'FFDDDDDD' } } }
        if (ci === 0 || ci === 6) cell.alignment = { horizontal: 'center', vertical: 'middle' }
        else if (ci === 5) {
          cell.alignment = { horizontal: 'right', vertical: 'middle' }
          cell.font = { bold: true }
        } else {
          cell.alignment = { vertical: 'middle', wrapText: true }
        }
      })
      ws.getRow(rowIdx).height = detailHeight(vals, true)
      rowIdx += 1
    })
    ws.getRow(rowIdx++).height = 6
  }

  // ── 未发货明细（部分发货时附带，标明订单待补发商品与剩余数量） ──
  if (unshippedItems.length > 0) {
    ws.mergeCells(`A${rowIdx}:I${rowIdx}`)
    const unshippedTitle = ws.getCell(`A${rowIdx}`)
    unshippedTitle.value = sanitizeExcelCellValue(`未发货明细 / 后续待补发（共 ${summary?.unshippedSkuCount ?? unshippedItems.length} 种 · 剩余未发 ${formatQtyByUnit(summary?.unshippedQtyByUnit)}）`)
    unshippedTitle.font = { bold: true, size: 11, color: { argb: 'FF161616' } }
    unshippedTitle.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF0F0F0' } }
    unshippedTitle.alignment = { vertical: 'middle', wrapText: true }
    ws.getRow(rowIdx).height = 24
    rowIdx += 1

    const unshippedHeaders = ['序号', '商品编码', '商品名称', '型号', '供应商型号', '颜色', '订购数量', '累计已发', '未发数量']
    unshippedHeaders.forEach((h, i) => {
      const cell = ws.getCell(`${COLS[i]}${rowIdx}`)
      cell.value = h
      cell.font = { bold: true }
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFDEDEDE' } }
      cell.alignment = { horizontal: 'center', vertical: 'middle' }
    })
    ws.getRow(rowIdx).height = 20
    rowIdx += 1

    unshippedItems.forEach((item, idx) => {
      const vals = [
        idx + 1,
        item.productCode || '',
        item.productName || '',
        item.spec || '—',
        item.articleNumber || '—',
        item.color || '—',
        `${item.orderedQty} ${item.unit}`,
        `${item.shippedQty} ${item.unit}`,
        `${item.unshippedQty} ${item.unit}`,
      ]
      vals.forEach((v, ci) => {
        const cell = ws.getCell(`${COLS[ci]}${rowIdx}`)
        cell.value = sanitizeExcelCellValue(v)
        cell.border = { bottom: { style: 'hair', color: { argb: 'FFDDDDDD' } } }
        if (ci === 0) cell.alignment = { horizontal: 'center', vertical: 'middle' }
        else if (ci >= 6) {
          cell.alignment = { horizontal: 'right', vertical: 'middle' }
          if (ci === 8) cell.font = { bold: true, color: { argb: 'FF161616' } }
        } else {
          cell.alignment = { vertical: 'middle', wrapText: true }
        }
      })
      ws.getRow(rowIdx).height = detailHeight(vals)
      rowIdx += 1
    })
    ws.getRow(rowIdx++).height = 6
  }

  // ── 收货核验签收栏 ──
  ws.mergeCells(`A${rowIdx}:I${rowIdx}`)
  ws.getCell(`A${rowIdx}`).value = '温馨提示：请收货人对照本清单逐箱核验外箱数量与箱内商品明细；如有短少、错发或破损，请在签收后及时联系发货方处理。'
  ws.getCell(`A${rowIdx}`).alignment = { vertical: 'middle', wrapText: true }
  ws.getRow(rowIdx).height = 22
  rowIdx += 1

  ws.mergeCells(`A${rowIdx}:C${rowIdx}`)
  ws.mergeCells(`D${rowIdx}:F${rowIdx}`)
  ws.mergeCells(`G${rowIdx}:I${rowIdx}`)
  ws.getCell(`A${rowIdx}`).value = '收货人签字：__________________'
  ws.getCell(`D${rowIdx}`).value = '签收日期：____年___月___日'
  ws.getCell(`G${rowIdx}`).value = '异常 / 短少备注：______________'
  ws.getRow(rowIdx).height = 28

  return wb
}

async function exportPackingListXlsx(res, packingList, loadLogo) {
  const wb = buildPackingListWorkbook(packingList, await readPrintLogo(loadLogo))
  const taskSuffix = packingList.selectedTaskId
    ? `_${(packingList.shippedTasks || []).find(t => t.taskId === packingList.selectedTaskId)?.taskNo || packingList.selectedTaskId}`
    : ''
  const filename = `发货清单_${packingList.order?.orderNo || 'order'}${taskSuffix}`
  await writeWorkbook(res, wb, filename)
}

module.exports = {
  exportXlsx,
  exportStatementXlsx,
  exportMultiSheetXlsx,
  buildPackingListWorkbook,
  exportPackingListXlsx,
  ymd,
  sanitizeExcelCellValue,
  normalizeExportDateTime,
}
