/**
 * 纯前端零依赖表格解析器：
 * 支持 CSV / TSV（含 UTF-8 与 Windows Excel GBK/GB18030 编码、剪贴板复制）/
 * HTML Table / 标准 .xlsx 文件（兼容 Excel、WPS、Numbers 与大体积工作表），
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

export function decodeSpreadsheetText(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer)
  // 带 UTF-8 BOM 直接按 UTF-8 解码
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return new TextDecoder('utf-8').decode(bytes)
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    // Windows 中文 Excel / WPS 默认导出 GBK/GB18030 CSV
    try {
      return new TextDecoder('gb18030').decode(bytes)
    } catch {
      return new TextDecoder('utf-8').decode(bytes)
    }
  }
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

/**
 * 并发读写 deflate-raw 解压流：
 * 绝不能先 await writer.write() / writer.close() 再读 readable，否则当解压后的 XML
 * 超过浏览器流内部背压缓冲区（约 64 KB）时会永久死锁。
 */
async function inflateRaw(compressed: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('当前浏览器环境不支持原生解压 .xlsx，请另存为 .csv 或直接复制表格粘贴')
  }
  const stream = new DecompressionStream('deflate-raw')
  const writer = stream.writable.getWriter()
  const reader = stream.readable.getReader()

  const writeTask = (async () => {
    try {
      await writer.write(new Uint8Array(compressed))
      await writer.close()
    } catch (err) {
      await writer.abort(err).catch(() => {})
      throw err
    }
  })()

  const readTask = (async () => {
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
  })()

  const [, out] = await Promise.all([writeTask, readTask])
  return out
}

function normalizeZipEntryPath(raw: string): string {
  return raw.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase()
}

function isNeededXlsxEntry(normalized: string): boolean {
  return (
    normalized === 'xl/sharedstrings.xml'
    || normalized === 'xl/workbook.xml'
    || normalized === 'xl/_rels/workbook.xml.rels'
    || /^xl\/worksheets\/[^/]+\.xml$/.test(normalized)
  )
}

async function readZipEntries(buffer: ArrayBuffer): Promise<Map<string, Uint8Array>> {
  const view = new DataView(buffer)
  const bytes = new Uint8Array(buffer)
  const entries = new Map<string, Uint8Array>()

  if (bytes.length < 22) {
    throw new Error('无法识别该 .xlsx 文件（文件过小或已损坏）')
  }

  // 定位 End of Central Directory (PK\x05\x06)
  let eocdOffset = -1
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65558); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i
      break
    }
  }
  if (eocdOffset < 0) {
    // 常见误传：旧版 OLE2 .xls 被改成 .xlsx 后缀，或受密码保护的加密表格
    if (bytes.length >= 4 && bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0) {
      throw new Error('该文件是旧版 .xls 格式或已加密保护，请在 Excel/WPS 中另存为未加密的 .xlsx 后重试')
    }
    throw new Error('无法识别该 .xlsx 文件（非有效 ZIP 压缩格式）')
  }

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
    const rawName = decoder.decode(bytes.subarray(cdOffset + 46, cdOffset + 46 + nameLen))
    cdOffset += 46 + nameLen + extraLen + commentLen

    const normalized = normalizeZipEntryPath(rawName)
    if (!isNeededXlsxEntry(normalized)) continue

    if (localOffset + 30 > bytes.length || view.getUint32(localOffset, true) !== 0x04034b50) continue
    const lNameLen = view.getUint16(localOffset + 26, true)
    const lExtraLen = view.getUint16(localOffset + 28, true)
    const dataStart = localOffset + 30 + lNameLen + lExtraLen
    if (dataStart + compSize > bytes.length) continue
    const slice = bytes.subarray(dataStart, dataStart + compSize)
    if (method === 0) {
      entries.set(normalized, slice)
    } else if (method === 8) {
      entries.set(normalized, await inflateRaw(slice))
    }
  }
  return entries
}

function getElementsByLocalName(parent: Document | Element, localName: string): Element[] {
  if (typeof parent.getElementsByTagNameNS === 'function') {
    const nsMatched = Array.from(parent.getElementsByTagNameNS('*', localName))
    if (nsMatched.length > 0) return nsMatched
  }
  return Array.from(parent.getElementsByTagName(localName))
}

function isInsidePhoneticRun(el: Element, stopAt: Element): boolean {
  let cur: Element | null = el.parentElement
  while (cur && cur !== stopAt) {
    if ((cur.localName || cur.tagName).toLowerCase() === 'rph') return true
    cur = cur.parentElement
  }
  return false
}

function extractTextExcludingPhonetic(container: Element): string {
  const parts: string[] = []
  for (const t of getElementsByLocalName(container, 't')) {
    if (!isInsidePhoneticRun(t, container)) {
      parts.push(t.textContent || '')
    }
  }
  return parts.join('')
}

function resolveFirstSheetBytes(entries: Map<string, Uint8Array>, parser: DOMParser, decoder: TextDecoder): Uint8Array | undefined {
  // 1. 优先按 workbook.xml + workbook.xml.rels 定位首张工作表（兼容非 sheet1.xml 命名）
  const wbBytes = entries.get('xl/workbook.xml')
  const relsBytes = entries.get('xl/_rels/workbook.xml.rels')
  if (wbBytes && relsBytes) {
    try {
      const wbDoc = parser.parseFromString(decoder.decode(wbBytes), 'application/xml')
      const relsDoc = parser.parseFromString(decoder.decode(relsBytes), 'application/xml')
      const firstSheet = getElementsByLocalName(wbDoc, 'sheet')[0]
      const rId = firstSheet?.getAttribute('r:id')
        || firstSheet?.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'id')
        || ''
      if (rId) {
        const rel = getElementsByLocalName(relsDoc, 'Relationship').find(el => el.getAttribute('Id') === rId)
        const target = rel?.getAttribute('Target') || ''
        if (target) {
          const cleanTarget = target.replace(/\\/g, '/').replace(/^\/+/, '')
          const fullPath = normalizeZipEntryPath(cleanTarget.startsWith('xl/') ? cleanTarget : `xl/${cleanTarget}`)
          const matched = entries.get(fullPath)
          if (matched) return matched
        }
      }
    } catch {
      // 回退到按路径名探测
    }
  }

  // 2. 回退到 xl/worksheets/sheet1.xml 或按编号排序的第一个工作表
  const sheet1 = entries.get('xl/worksheets/sheet1.xml')
  if (sheet1) return sheet1
  const sheetEntries = [...entries.entries()]
    .filter(([k]) => /^xl\/worksheets\/[^/]+\.xml$/.test(k))
    .sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true }))
  return sheetEntries[0]?.[1]
}

export async function parseXlsxBufferToRows(buffer: ArrayBuffer): Promise<string[][]> {
  const entries = await readZipEntries(buffer)
  const decoder = new TextDecoder('utf-8')
  const parser = new DOMParser()

  const sharedStrings: string[] = []
  const ssBytes = entries.get('xl/sharedstrings.xml')
  if (ssBytes) {
    const ssDoc = parser.parseFromString(decoder.decode(ssBytes), 'application/xml')
    for (const si of getElementsByLocalName(ssDoc, 'si')) {
      sharedStrings.push(extractTextExcludingPhonetic(si))
    }
  }

  const sheetBytes = resolveFirstSheetBytes(entries, parser, decoder)
  if (!sheetBytes) {
    throw new Error('未在 .xlsx 文件中找到工作表内容')
  }

  const sheetDoc = parser.parseFromString(decoder.decode(sheetBytes), 'application/xml')
  if (getElementsByLocalName(sheetDoc, 'parsererror').length > 0) {
    throw new Error('工作表 XML 格式损坏，请重新在 Excel/WPS 中另存为 .xlsx 后重试')
  }

  const rows: string[][] = []
  const sheetData = getElementsByLocalName(sheetDoc, 'sheetData')[0]
  const rowEls = sheetData ? getElementsByLocalName(sheetData, 'row') : getElementsByLocalName(sheetDoc, 'row')
  for (const rowEl of rowEls) {
    const cols: string[] = []
    for (const cellEl of getElementsByLocalName(rowEl, 'c')) {
      const ref = cellEl.getAttribute('r') || ''
      const colIdx = ref ? colRefToIndex(ref) : cols.length
      if (colIdx >= MAX_COLS) continue
      const type = cellEl.getAttribute('t') || ''
      let val = ''
      if (type === 's') {
        const idx = Number(getElementsByLocalName(cellEl, 'v')[0]?.textContent ?? -1)
        val = sharedStrings[idx] ?? ''
      } else if (type === 'inlineStr') {
        val = extractTextExcludingPhonetic(cellEl)
      } else if (type === 'b') {
        val = getElementsByLocalName(cellEl, 'v')[0]?.textContent === '1' ? 'TRUE' : 'FALSE'
      } else {
        val = getElementsByLocalName(cellEl, 'v')[0]?.textContent ?? ''
      }
      while (cols.length <= colIdx) cols.push('')
      cols[colIdx] = cleanCell(val)
    }
    if (cols.some(c => c !== '')) rows.push(cols)
  }
  return rows
}

export async function parseSpreadsheetFile(file: File): Promise<string[][]> {
  const lower = file.name.toLowerCase()
  if (lower.endsWith('.csv')) {
    return parseCsvToRows(decodeSpreadsheetText(await file.arrayBuffer()))
  }
  if (lower.endsWith('.tsv') || lower.endsWith('.txt')) {
    const txt = decodeSpreadsheetText(await file.arrayBuffer())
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
