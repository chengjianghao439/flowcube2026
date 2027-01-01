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

const rowNumbers = new WeakMap<string[], number>()
const mergedSheets = new WeakSet<string[][]>()
const sourceWidths = new WeakMap<string[], number>()
function cleanCell(raw: unknown): string {
  return String(raw ?? '')
    .replace(/\r?\n/g, ' ')
    .replace(/\|/g, '｜')
    .trim()
    .replace(/</g, '＜').replace(/>/g, '＞')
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
  let lineNumber = 1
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
      rowNumbers.set(row, lineNumber++)
      if (row.some(c => c !== '')) rows.push(row)
      row = []
      cell = ''
    } else {
      cell += ch
    }
  }
  if (cell !== '' || row.length > 0) {
    row.push(cleanCell(cell))
    rowNumbers.set(row, lineNumber)
    if (row.some(c => c !== '')) rows.push(row)
  }
  return rows
}

export function parseTsvToRows(input: string): string[][] {
  const lines = input.replace(/^\uFEFF/, '').split(/\r?\n/)
  const rows: string[][] = []
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue
    const cols = line.split('\t').map(cleanCell)
    rowNumbers.set(cols, index + 1)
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
  if (table.querySelector('[colspan]:not([colspan="1"]),[rowspan]:not([rowspan="1"])')) mergedSheets.add(rows)
  table.querySelectorAll('tr').forEach((tr, line) => {
    const cols: string[] = []
    rowNumbers.set(cols, line + 1)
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

function resolveSheetBytes(entries: Map<string, Uint8Array>, parser: DOMParser, decoder: TextDecoder, sheetIndex: number, names: string[]): Uint8Array | undefined {
  // 1. 优先按 workbook.xml + workbook.xml.rels 定位选中的工作表（兼容非 sheet1.xml 命名）
  const wbBytes = entries.get('xl/workbook.xml')
  const relsBytes = entries.get('xl/_rels/workbook.xml.rels')
  if (wbBytes && relsBytes) {
    try {
      const wbDoc = parser.parseFromString(decoder.decode(wbBytes), 'application/xml')
      const relsDoc = parser.parseFromString(decoder.decode(relsBytes), 'application/xml')
      const sheets = getElementsByLocalName(wbDoc, 'sheet')
      names.push(...sheets.map((el, i) => el.getAttribute('name') || '工作表 ' + (i + 1)))
      const firstSheet = sheets[sheetIndex]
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

  if (names.length || sheetIndex > 0) return undefined
  // 2. 回退到 xl/worksheets/sheet1.xml 或按编号排序的第一个工作表
  const sheet1 = entries.get('xl/worksheets/sheet1.xml')
  if (sheet1) return sheet1
  const sheetEntries = [...entries.entries()]
    .filter(([k]) => /^xl\/worksheets\/[^/]+\.xml$/.test(k))
    .sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true }))
  return sheetEntries[0]?.[1]
}

export async function parseXlsxBufferToRows(buffer: ArrayBuffer, sheetIndex = 0, names: string[] = []): Promise<string[][]> {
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

  const sheetBytes = resolveSheetBytes(entries, parser, decoder, sheetIndex, names)
  if (!sheetBytes) {
    throw new Error('未在 .xlsx 文件中找到工作表内容')
  }

  const sheetDoc = parser.parseFromString(decoder.decode(sheetBytes), 'application/xml')
  if (getElementsByLocalName(sheetDoc, 'parsererror').length > 0) {
    throw new Error('工作表 XML 格式损坏，请重新在 Excel/WPS 中另存为 .xlsx 后重试')
  }

  const rows: string[][] = []
  if (getElementsByLocalName(sheetDoc, 'mergeCell').length) mergedSheets.add(rows)
  const sheetData = getElementsByLocalName(sheetDoc, 'sheetData')[0]
  const rowEls = sheetData ? getElementsByLocalName(sheetData, 'row') : getElementsByLocalName(sheetDoc, 'row')
  for (const rowEl of rowEls) {
    const cols: string[] = []
    rowNumbers.set(cols, Number(rowEl.getAttribute('r')) || rows.length + 1)
    for (const cellEl of getElementsByLocalName(rowEl, 'c')) {
      const ref = cellEl.getAttribute('r') || ''
      const colIdx = ref ? colRefToIndex(ref) : cols.length
      if (colIdx >= MAX_COLS) {
        if (cellEl.textContent?.trim()) sourceWidths.set(cols, Math.max(sourceWidths.get(cols) || 0, colIdx + 1))
        continue
      }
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
    if (sourceWidths.has(cols) || cols.some(c => c !== '')) rows.push(cols)
  }
  return rows
}

export async function parseSpreadsheetFile(file: File, sheetIndex = 0, names: string[] = []): Promise<string[][]> {
  const lower = file.name.toLowerCase()
  if (lower.endsWith('.csv')) {
    return parseCsvToRows(decodeSpreadsheetText(await file.arrayBuffer()))
  }
  if (lower.endsWith('.tsv') || lower.endsWith('.txt')) {
    const txt = decodeSpreadsheetText(await file.arrayBuffer())
    return txt.includes('\t') ? parseTsvToRows(txt) : parseCsvToRows(txt)
  }
  if (lower.endsWith('.xlsx')) {
    return parseXlsxBufferToRows(await file.arrayBuffer(), sheetIndex, names)
  }
  throw new Error('仅支持 .xlsx、.csv、.tsv 文件（旧版 .xls 请先在 Excel 中另存为 .xlsx 或直接复制单元格粘贴）')
}

export function formatImportedTableBlock(
  sourceName: string,
  rawRows: string[][],
  maxRows = MAX_ROWS,
  maxCols = MAX_COLS,
  maxTotalChars = MAX_TOTAL_CHARS,
) {
  const validRows = rawRows.filter(r => sourceWidths.has(r) || r.some(c => c.trim() !== ''))
  if (!validRows.length) {
    throw new Error('未识别到有效表格数据')
  }

  const sourceCols = validRows.reduce((n, r) => Math.max(n, r.length, sourceWidths.get(r) || 0), 0)
  const longCell = validRows.some(r => r.some(c => c.length > MAX_CELL_CHARS))
  let truncated = validRows.length > maxRows || sourceCols > maxCols || longCell
  const limited = validRows.slice(0, maxRows)
  const colCount = Math.min(maxCols, Math.max(1, sourceCols))
  const pad = (r: string[]) => Array.from({ length: colCount }, (_, i) => cleanCell(r[i] ?? '').slice(0, MAX_CELL_CHARS))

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
  const issues: string[] = []
  if (mergedSheets.has(rawRows)) issues.push('存在合并单元格，请拆开并逐行补全')
  if (truncated) issues.push('读取不完整' + (longCell ? '，单元格超过 80 字' : '') + (sourceCols > maxCols ? '，超出 ' + maxCols + ' 列' : ''))
  if (!body.length) issues.push('缺少商品明细')
  if (validRows.length > 31) issues.push('共 ' + (validRows.length - 1) + ' 行明细，每张单最多 30 行，请核对拆分')
  const labels = header.map(s => s.replace(/\s/g, ''))
  const codes = labels.findIndex(s => /^(商品编码|编码|货号|SKU|商品编号|产品编码)$/i.test(s))
  const product = codes >= 0 ? codes : labels.findIndex(s => /^(商品名称|产品名称|商品|品名|名称)$/.test(s))
  const qty = labels.findIndex(s => /^(采购|销售|订货|订单|需求)?数(量)?$/.test(s))
  const unit = labels.findIndex(s => /^(计量|采购|销售)?单位$/.test(s))
  if (product < 0) issues.push('未识别商品列')
  if (qty < 0) issues.push('未识别数量列')
  if (unit < 0) issues.push('缺少单位，请核对计量方式')
  if (labels.some((s, i) => s && labels.indexOf(s) !== i)
    || labels.filter(s => /^(采购|销售|订货|订单|需求)?数(量)?$/.test(s)).length > 1) issues.push('重复列名或多列数量')
  const ids = new Set<string>()
  const sourceRow = (i: number) => rowNumbers.get(validRows[i]) || i + 1
  const totals = new Map<string, number>()
  for (const [i, r] of body.entries()) {
    if (product < 0 || qty < 0 || unit < 0) break
    const key = JSON.stringify(r)
    if (ids.has(key)) issues.push('第 ' + sourceRow(i + 1) + ' 行与上方明细重复')
    ids.add(key)
    if (!r[product] || !r[unit] || !/^\d+(?:\.\d{1,2})?$/.test(r[qty]) || !(Number(r[qty]) > 0)) issues.push('第 ' + sourceRow(i + 1) + ' 行商品、数量或单位待核对')
    else totals.set(r[unit], (totals.get(r[unit]) || 0) + Math.round(Number(r[qty]) * 100))
  }
  const mapping = ['商品', '数量', '单位'].map((k, i) => k + ' → ' + (header[[product, qty, unit][i]] || '未识别')).join(' · ')
  const preview = body.slice(0, includedBodyRows).map((r,i) => [sourceRow(i + 1), r[product] || '—', r[qty] || '—', r[unit] || '—'])
  const total = [...totals].map(([unit, qty]) => qty / 100 + ' ' + unit).join('、')
  if (truncated) mdLines.push('（内容不完整，仅用于本地预览）')
  const safeName = sourceName.slice(0, 160).replace(/["<>]/g, '')
  const blockText = `<untrusted_data source="uploaded_table" name="${safeName}">\n${mdLines.join('\n')}\n</untrusted_data>`
  return {
    blockText, issues, preview, mapping, sourceCols, total, pendingRows: validRows.length - includedBodyRows - 1, readRows: includedBodyRows + 1,
    rowCount: validRows.length,
    colCount,
    truncated,
  }
}
