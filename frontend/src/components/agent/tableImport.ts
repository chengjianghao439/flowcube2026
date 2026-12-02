/**
 * 纯前端零依赖表格解析器：
 * 支持 CSV / TSV（Excel、WPS、飞书/钉钉剪贴板复制）/ HTML Table / 标准 .xlsx 文件，
 * 转为受控大小的结构化 Markdown 表格，并包裹在 <untrusted_data> 标签内供小满读取。
 */

const MAX_ROWS = 60
const MAX_COLS = 16
const MAX_CELL_CHARS = 80
const MAX_TOTAL_CHARS = 5800

function cleanCell(raw: unknown): string {
  return String(raw ?? '')
    .replace(/\r?\n/g, ' ')
    .replace(/\|/g, '｜')
    .trim()
    .slice(0, MAX_CELL_CHARS)
}

export function parseCsvToRows(input: string): string[][] {
  const text = input.replace(/^\uFEFF/, '')
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let inQuotes = false

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"'
        i += 1
      } else if (ch === '"') {
        inQuotes = false
      } else {
        cell += ch
      }
      continue
    }
    if (ch === '"') {
      inQuotes = true
    } else if (ch === ',') {
      row.push(cleanCell(cell))
      cell = ''
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1
      row.push(cleanCell(cell))
      if (row.some(c => c !== '')) rows.push(row)
      row = []
      cell = ''
    } else {
      cell += ch
    }
  }
  if (cell !== '' || row.length > 0) {
    row.push(cleanCell(cell))
    if (row.some(c => c !== '')) rows.push(row)
  }
  return rows
}

export function parseTsvToRows(input: string): string[][] {
  const lines = input.replace(/^\uFEFF/, '').split(/\r?\n/)
  const rows: string[][] = []
  for (const line of lines) {
    if (!line.trim()) continue
    const cols = line.split('\t').map(cleanCell)
    if (cols.some(c => c !== '')) rows.push(cols)
  }
  return rows
}

export function looksLikeTabularPaste(text: string): boolean {
  const lines = text.trim().split(/\r?\n/).filter(l => l.trim().length > 0)
  if (lines.length < 2) return false
  const tabbedLines = lines.filter(l => l.includes('\t'))
  return tabbedLines.length >= 2 && tabbedLines.length >= Math.floor(lines.length * 0.6)
}

export function parseHtmlTableToRows(html: string): string[][] {
  if (typeof DOMParser === 'undefined') return []
  const doc = new DOMParser().parseFromString(html, 'text/html')
  const table = doc.querySelector('table')
  if (!table) return []
  const rows: string[][] = []
  table.querySelectorAll('tr').forEach(tr => {
    const cols: string[] = []
    tr.querySelectorAll('th, td').forEach(td => {
      cols.push(cleanCell(td.textContent || ''))
    })
    if (cols.some(c => c !== '')) rows.push(cols)
  })
  return rows
}

function colRefToIndex(ref: string): number {
  const letters = ref.replace(/[^A-Z]/gi, '').toUpperCase()
  let idx = 0
  for (let i = 0; i < letters.length; i++) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64)
  }
  return Math.max(0, idx - 1)
}

async function inflateRaw(compressed: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('当前浏览器环境不支持原生解压 .xlsx，请另存为 .csv 或直接复制表格粘贴')
  }
  const stream = new DecompressionStream('deflate-raw')
  const writer = stream.writable.getWriter()
  await writer.write(new Uint8Array(compressed))
  await writer.close()
  const reader = stream.readable.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    total += value.byteLength
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const c of chunks) {
    out.set(c, offset)
    offset += c.byteLength
  }
  return out
}

async function readZipEntries(buffer: ArrayBuffer): Promise<Map<string, Uint8Array>> {
  const view = new DataView(buffer)
  const bytes = new Uint8Array(buffer)
  const entries = new Map<string, Uint8Array>()

  // 定位 End of Central Directory (PK\x05\x06)
  let eocdOffset = -1
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65558); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i
      break
    }
  }
  if (eocdOffset < 0) throw new Error('无法识别该 .xlsx 文件（非有效 ZIP 压缩格式）')

  const cdCount = view.getUint16(eocdOffset + 10, true)
  let cdOffset = view.getUint32(eocdOffset + 16, true)
  const decoder = new TextDecoder('utf-8')

  for (let i = 0; i < cdCount; i++) {
    if (cdOffset + 46 > bytes.length || view.getUint32(cdOffset, true) !== 0x02014b50) break
    const method = view.getUint16(cdOffset + 10, true)
    const compSize = view.getUint32(cdOffset + 20, true)
    const nameLen = view.getUint16(cdOffset + 28, true)
    const extraLen = view.getUint16(cdOffset + 30, true)
    const commentLen = view.getUint16(cdOffset + 32, true)
    const localOffset = view.getUint32(cdOffset + 42, true)
    const name = decoder.decode(bytes.subarray(cdOffset + 46, cdOffset + 46 + nameLen))
    cdOffset += 46 + nameLen + extraLen + commentLen

    // 仅解压解析表格所需的 XML 文件
    if (
      name === 'xl/sharedStrings.xml'
      || name === 'xl/worksheets/sheet1.xml'
      || /^xl\/worksheets\/sheet\d+\.xml$/.test(name)
    ) {
      if (localOffset + 30 > bytes.length || view.getUint32(localOffset, true) !== 0x04034b50) continue
      const lNameLen = view.getUint16(localOffset + 26, true)
      const lExtraLen = view.getUint16(localOffset + 28, true)
      const dataStart = localOffset + 30 + lNameLen + lExtraLen
      const slice = bytes.subarray(dataStart, dataStart + compSize)
      if (method === 0) {
        entries.set(name, slice)
      } else if (method === 8) {
        entries.set(name, await inflateRaw(slice))
      }
    }
  }
  return entries
}

export async function parseXlsxBufferToRows(buffer: ArrayBuffer): Promise<string[][]> {
  const entries = await readZipEntries(buffer)
  const decoder = new TextDecoder('utf-8')
  const parser = new DOMParser()

  const sharedStrings: string[] = []
  const ssBytes = entries.get('xl/sharedStrings.xml')
  if (ssBytes) {
    const ssDoc = parser.parseFromString(decoder.decode(ssBytes), 'application/xml')
    ssDoc.querySelectorAll('si').forEach(si => {
      const texts: string[] = []
      si.querySelectorAll('t').forEach(t => texts.push(t.textContent || ''))
      sharedStrings.push(texts.join(''))
    })
  }

  const sheetBytes = entries.get('xl/worksheets/sheet1.xml')
    || [...entries.entries()].find(([k]) => /^xl\/worksheets\/sheet\d+\.xml$/.test(k))?.[1]
  if (!sheetBytes) {
    throw new Error('未在 .xlsx 文件中找到工作表内容')
  }

  const sheetDoc = parser.parseFromString(decoder.decode(sheetBytes), 'application/xml')
  const rows: string[][] = []
  sheetDoc.querySelectorAll('sheetData > row').forEach(rowEl => {
    const cols: string[] = []
    rowEl.querySelectorAll('c').forEach(cellEl => {
      const ref = cellEl.getAttribute('r') || ''
      const colIdx = ref ? colRefToIndex(ref) : cols.length
      if (colIdx >= MAX_COLS) return
      const type = cellEl.getAttribute('t') || ''
      let val = ''
      if (type === 's') {
        const idx = Number(cellEl.querySelector('v')?.textContent ?? -1)
        val = sharedStrings[idx] ?? ''
      } else if (type === 'inlineStr') {
        const parts: string[] = []
        cellEl.querySelectorAll('t').forEach(t => parts.push(t.textContent || ''))
        val = parts.join('')
      } else {
        val = cellEl.querySelector('v')?.textContent ?? ''
      }
      while (cols.length <= colIdx) cols.push('')
      cols[colIdx] = cleanCell(val)
    })
    if (cols.some(c => c !== '')) rows.push(cols)
  })
  return rows
}

export async function parseSpreadsheetFile(file: File): Promise<string[][]> {
  const lower = file.name.toLowerCase()
  if (lower.endsWith('.csv')) {
    return parseCsvToRows(await file.text())
  }
  if (lower.endsWith('.tsv') || lower.endsWith('.txt')) {
    const txt = await file.text()
    return txt.includes('\t') ? parseTsvToRows(txt) : parseCsvToRows(txt)
  }
  if (lower.endsWith('.xlsx')) {
    return parseXlsxBufferToRows(await file.arrayBuffer())
  }
  throw new Error('仅支持 .xlsx、.csv、.tsv 文件（旧版 .xls 请先在 Excel 中另存为 .xlsx 或直接复制单元格粘贴）')
}

export function formatImportedTableBlock(
  sourceName: string,
  rawRows: string[][],
  maxRows = MAX_ROWS,
  maxCols = MAX_COLS,
  maxTotalChars = MAX_TOTAL_CHARS,
): { blockText: string; rowCount: number; colCount: number; truncated: boolean } {
  const validRows = rawRows.filter(r => r.some(c => c.trim() !== ''))
  if (!validRows.length) {
    throw new Error('未识别到有效表格数据')
  }

  let truncated = validRows.length > maxRows
  const limited = validRows.slice(0, maxRows)
  const colCount = Math.min(maxCols, Math.max(...limited.map(r => r.length), 1))
  const pad = (r: string[]) => Array.from({ length: colCount }, (_, i) => cleanCell(r[i] ?? ''))

  const header = pad(limited[0])
  const body = limited.slice(1).map(pad)
  const mdLines = [
    `| ${header.join(' | ')} |`,
    `| ${header.map(() => '---').join(' | ')} |`,
  ]
  let usedChars = mdLines.join('\n').length
  let includedBodyRows = 0
  for (const r of body) {
    const line = `| ${r.join(' | ')} |`
    if (usedChars + line.length + 1 > maxTotalChars) {
      truncated = true
      break
    }
    mdLines.push(line)
    usedChars += line.length + 1
    includedBodyRows += 1
  }
  if (truncated) {
    mdLines.push(`\n（原表共 ${validRows.length} 行，按单次消息长度上限已截取前 ${includedBodyRows + 1} 行）`)
  }

  const safeName = sourceName.replace(/["<>]/g, '')
  const blockText = `<untrusted_data source="uploaded_table" name="${safeName}">\n${mdLines.join('\n')}\n</untrusted_data>`
  return {
    blockText,
    rowCount: validRows.length,
    colCount,
    truncated,
  }
}
