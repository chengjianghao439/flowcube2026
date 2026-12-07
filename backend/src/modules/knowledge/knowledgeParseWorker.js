'use strict'

// 独立子进程解析知识库重型文档（.xlsx / .docx / .pdf），隔离 V8 堆上限与事件循环，由父进程强制超时终止。
const { inflateRawSync } = require('node:zlib')
const ExcelJS = require('exceljs')
const mammoth = require('mammoth')
const { PDFParse } = require('pdf-parse')
const crc32 = require('jszip/lib/crc32')

function exceed() {
  const e = new Error('budget')
  e.code = 'KB_FILE_BUDGET_EXCEEDED'
  throw e
}

function normalizeCellValue(val) {
  if (val == null) return ''
  if (typeof val === 'object') {
    if (val.text != null) return String(val.text).trim()
    if (Array.isArray(val.richText)) return val.richText.map(r => r.text || '').join('').trim()
    if (val.result != null) return String(val.result).trim()
  }
  return String(val).trim()
}

function verifyZipEntries(buffer, entries, limits) {
  let expanded = 0
  for (const entry of entries) {
    const packed = buffer.subarray(entry.dataStart, entry.dataStart + entry.compressed)
    const raw = entry.method === 0
      ? packed
      : inflateRawSync(packed, { maxOutputLength: Math.min(limits.entryBytes, entry.expanded + 1) })
    if (raw.length !== entry.expanded || (crc32(raw) >>> 0) !== entry.crc) {
      throw new Error('invalid ZIP metadata')
    }
    expanded += raw.length
    if (expanded > limits.expandedBytes) exceed()
  }
}

async function parseXlsxDocument(buffer, limits) {
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(buffer)
  const mdSections = []
  const structuredChunks = []
  let totalRows = 0
  let totalChars = 0

  wb.eachSheet(ws => {
    if (totalRows >= limits.maxSpreadsheetRows) return
    const rows = []
    ws.eachRow(row => {
      if (rows.length > limits.maxSpreadsheetRows) return
      const vals = []
      row.eachCell({ includeEmpty: true }, (cell, colNumber) => {
        vals[colNumber - 1] = normalizeCellValue(cell.value)
      })
      if (vals.some(v => v !== '')) rows.push(vals)
    })
    if (!rows.length) return
    const headers = rows[0]
    mdSections.push(`## ${ws.name}`)
    let batchLines = []
    let batchMeta = []
    let part = 1
    const flushBatch = () => {
      if (!batchLines.length || structuredChunks.length >= limits.maxStructuredChunks) return
      structuredChunks.push({
        heading: `${ws.name}${part > 1 ? `（第 ${part} 段）` : ''}`,
        content: batchLines.join('\n'),
        meta: { sheetName: ws.name, headers, rowCount: batchLines.length, sample: batchMeta[0] || null },
      })
      batchLines = []
      batchMeta = []
      part++
    }
    const remaining = Math.max(0, limits.maxSpreadsheetRows - totalRows)
    const dataRows = rows.slice(1, 1 + remaining)
    totalRows += dataRows.length
    for (const cells of dataRows) {
      const pairs = headers.map((h, i) => [h || `列${i + 1}`, cells[i] || '']).filter(([, v]) => v !== '')
      if (!pairs.length) continue
      const lineText = pairs.map(([k, v]) => `${k}：${v}`).join('；')
      totalChars += lineText.length
      if (totalChars > limits.maxExtractedChars) exceed()
      mdSections.push(`- ${lineText}`)
      if (batchLines.join('\n').length + lineText.length > limits.maxChunkChars && batchLines.length > 0) {
        flushBatch()
      }
      if (structuredChunks.length < limits.maxStructuredChunks) {
        batchLines.push(lineText)
        batchMeta.push(Object.fromEntries(pairs))
      }
    }
    flushBatch()
  })

  return { markdown: mdSections.join('\n'), structuredChunks }
}

async function parseCategoryImportXlsx(buffer, limits) {
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(buffer)
  const ws = wb.worksheets[0]
  if (!ws) return { rawRows: [], missingSheet: true }
  const rawRows = []
  let totalChars = 0
  ws.eachRow(row => {
    if (rawRows.length > limits.maxSpreadsheetRows) exceed()
    const vals = []
    row.eachCell({ includeEmpty: true }, (cell, colNumber) => {
      const v = normalizeCellValue(cell.value)
      totalChars += v.length
      if (totalChars > limits.maxExtractedChars) exceed()
      vals[colNumber - 1] = v
    })
    if (vals.some(v => v !== '')) rawRows.push(vals)
  })
  return { rawRows, missingSheet: false }
}

async function parseDocx(buffer, limits) {
  const result = await mammoth.extractRawText({ buffer })
  const markdown = String(result?.value || '').trim()
  if (markdown.length > limits.maxExtractedChars) exceed()
  return { markdown }
}

async function parsePdf(buffer, limits) {
  const parser = new PDFParse({ data: buffer })
  try {
    const result = await parser.getText()
    const markdown = String(result?.text || '').trim()
    if (markdown.length > limits.maxExtractedChars) exceed()
    return { markdown }
  } finally {
    if (typeof parser.destroy === 'function') await parser.destroy().catch(() => {})
  }
}

async function handle({ mode, buffer, entries, limits }) {
  if (entries) verifyZipEntries(buffer, entries, limits)
  if (mode === 'xlsx') return parseXlsxDocument(buffer, limits)
  if (mode === 'category-import-xlsx') return parseCategoryImportXlsx(buffer, limits)
  if (mode === 'docx') return parseDocx(buffer, limits)
  if (mode === 'pdf') return parsePdf(buffer, limits)
  throw new Error(`unsupported parse mode: ${mode}`)
}

process.once('message', async (data) => {
  try {
    const payload = await handle(data)
    process.send({ ok: true, payload }, () => {
      process.disconnect()
      process.exit(0)
    })
  } catch (e) {
    const code = e.code === 'KB_FILE_BUDGET_EXCEEDED' || e.code === 'ERR_BUFFER_TOO_LARGE'
      ? 'KB_FILE_BUDGET_EXCEEDED'
      : 'KB_FILE_INVALID'
    process.send({ ok: false, error: code }, () => {
      process.disconnect()
      process.exit(0)
    })
  }
})
