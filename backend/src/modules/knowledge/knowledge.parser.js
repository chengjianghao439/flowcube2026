'use strict'

/**
 * 知识库文档解析、智能切块与「按大分类 / 小分类批量导入」解析器。
 * 支持 .md / .txt / .xlsx / .csv / .docx / .pdf（ExcelJS 仅支持 OOXML .xlsx，不再放行二进制 .xls）。
 * 严格依托现有 product_categories（1–4 级大/小分类树），绝不生成第二套商品或分类体系。
 */

const crypto = require('node:crypto')
const { fork } = require('node:child_process')
const path = require('node:path')
const ExcelJS = require('exceljs')
const AppError = require('../../utils/AppError')
const { preflightZip } = require('../import/importBudget')

const ALLOWED_EXTS = new Set(['md', 'txt', 'csv', 'xlsx', 'docx', 'pdf'])
const MAX_CHUNK_CHARS = 750
const OVERLAP_CHARS = 80
const MAX_SPREADSHEET_ROWS = 5000
const MAX_STRUCTURED_CHUNKS = 500
const KB_PARSE_LIMITS = Object.freeze({
  uploadBytes: 20 * 1024 * 1024,
  zipEntries: 512,
  expandedBytes: 60 * 1024 * 1024,
  entryBytes: 20 * 1024 * 1024,
  compressionRatio: 100,
  parseMs: 15000,
  heapMb: 160,
  maxExtractedChars: 500000,
  maxSpreadsheetRows: MAX_SPREADSHEET_ROWS,
  maxStructuredChunks: MAX_STRUCTURED_CHUNKS,
  maxChunkChars: MAX_CHUNK_CHARS,
})

function kbBudgetError() {
  return new AppError('知识文档超过安全解析预算（解压体积、条目数、正文长度或解析耗时超限），请拆分后再上传', 400, 'KB_FILE_BUDGET_EXCEEDED')
}

function kbInvalidFileError() {
  return new AppError('知识文档格式无效或已损坏，无法解析', 400, 'KB_FILE_INVALID')
}

function preflightKnowledgeZip(buffer) {
  try {
    return preflightZip(buffer, KB_PARSE_LIMITS)
  } catch (err) {
    if (err?.code === 'IMPORT_BUDGET_EXCEEDED') throw kbBudgetError()
    throw kbInvalidFileError()
  }
}

const KB_WORKER_MAX_CONCURRENT = 2
let activeKbWorkers = 0

async function runKnowledgeParseWorker(mode, buffer, { entries = null, timeoutMs = KB_PARSE_LIMITS.parseMs, signal = null } = {}) {
  if (signal?.aborted) {
    throw new AppError('请求已取消，解析终止', 499, 'KB_PARSE_ABORTED')
  }
  if (activeKbWorkers >= KB_WORKER_MAX_CONCURRENT) {
    throw new AppError('当前正在解析其他知识文档，请稍后再试', 429, 'KB_PARSE_BUSY')
  }
  return new Promise((resolve, reject) => {
    const worker = fork(path.join(__dirname, 'knowledgeParseWorker.js'), [], {
      execArgv: [`--max-old-space-size=${KB_PARSE_LIMITS.heapMb}`],
      env: { NODE_ENV: process.env.NODE_ENV || 'development' },
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      serialization: 'advanced',
    })
    // fork 可能同步抛错。拿到子进程才占用名额，此后由 exit/close 共用的一次性收尾归还。
    activeKbWorkers += 1
    let result
    let error
    let settled = false
    const onAbort = () => {
      error ||= new AppError('请求已取消，解析终止', 499, 'KB_PARSE_ABORTED')
      worker.kill('SIGKILL')
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => {
      error = kbBudgetError()
      worker.kill('SIGKILL')
    }, Math.max(100, Math.min(Number(timeoutMs) || KB_PARSE_LIMITS.parseMs, KB_PARSE_LIMITS.parseMs)))
    const finish = (exitCode) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
      activeKbWorkers = Math.max(0, activeKbWorkers - 1)
      if (error) reject(error)
      else if (!result || exitCode !== 0) reject(kbBudgetError())
      else if (!result.ok) reject(result.error === 'KB_FILE_BUDGET_EXCEEDED' ? kbBudgetError() : kbInvalidFileError())
      else resolve(result.payload)
    }
    worker.once('message', (msg) => { result = msg })
    worker.once('error', () => { error = kbInvalidFileError(); worker.kill('SIGKILL') })
    worker.once('exit', finish)
    worker.once('close', finish)
    worker.send({ mode, buffer, entries, limits: KB_PARSE_LIMITS }, (sendErr) => {
      if (sendErr) {
        error ||= kbInvalidFileError()
        worker.kill('SIGKILL')
      }
    })
  })
}

function detectExtension(filename) {
  const ext = path.extname(String(filename || '')).replace(/^\./, '').toLowerCase()
  return ext
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex')
}

function assertFileMagic(ext, buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new AppError('上传文件为空', 400, 'KB_FILE_EMPTY')
  }
  if (ext === 'pdf') {
    const head = buffer.subarray(0, 5).toString('latin1')
    if (head !== '%PDF-') throw new AppError('文件内容与 PDF 格式不符', 400, 'KB_FILE_MAGIC_INVALID')
  }
  if (ext === 'docx' || ext === 'xlsx') {
    const sig = buffer.subarray(0, 4)
    if (!(sig[0] === 0x50 && sig[1] === 0x4b && (sig[2] === 0x03 || sig[2] === 0x05))) {
      throw new AppError(`文件内容与 .${ext} 格式不符`, 400, 'KB_FILE_MAGIC_INVALID')
    }
  }
}

function parseCsvText(rawText) {
  const lines = String(rawText || '').replace(/^\uFEFF/, '').split(/\r?\n/).filter(l => l.trim().length > 0)
  return lines.map(line => {
    const cells = []
    let cur = ''
    let inQuotes = false
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') { cur += '"'; i++ }
        else inQuotes = !inQuotes
      } else if (ch === ',' && !inQuotes) {
        cells.push(cur.trim())
        cur = ''
      } else {
        cur += ch
      }
    }
    cells.push(cur.trim())
    return cells
  })
}

async function extractTextFromSpreadsheet(ext, buffer, { signal = null } = {}) {
  if (ext === 'csv') {
    const rawCsv = buffer.toString('utf8')
    if (rawCsv.length > KB_PARSE_LIMITS.maxExtractedChars) throw kbBudgetError()
    const rows = parseCsvText(rawCsv)
    if (!rows.length) return { markdown: '', structuredChunks: [] }
    const headers = rows[0]
    const structuredChunks = []
    const mdLines = ['# 表格资料']
    let batchLines = []
    let batchMeta = []
    let part = 1
    const flushBatch = () => {
      if (!batchLines.length || structuredChunks.length >= MAX_STRUCTURED_CHUNKS) return
      structuredChunks.push({
        heading: part === 1 ? '表格资料' : `表格资料（第 ${part} 段）`,
        content: batchLines.join('\n'),
        meta: { headers, rowCount: batchLines.length, sample: batchMeta[0] || null },
      })
      batchLines = []
      batchMeta = []
      part++
    }
    rows.slice(1, 1 + MAX_SPREADSHEET_ROWS).forEach((cells) => {
      const pairs = headers.map((h, i) => [h || `列${i + 1}`, cells[i] || '']).filter(([, v]) => v !== '')
      if (!pairs.length) return
      const lineText = pairs.map(([k, v]) => `${k}：${v}`).join('；')
      mdLines.push(`- ${lineText}`)
      if (batchLines.join('\n').length + lineText.length > MAX_CHUNK_CHARS && batchLines.length > 0) {
        flushBatch()
      }
      if (structuredChunks.length < MAX_STRUCTURED_CHUNKS) {
        batchLines.push(lineText)
        batchMeta.push(Object.fromEntries(pairs))
      }
    })
    flushBatch()
    const markdown = mdLines.join('\n')
    if (markdown.length > KB_PARSE_LIMITS.maxExtractedChars) throw kbBudgetError()
    return { markdown, structuredChunks }
  }

  const entries = preflightKnowledgeZip(buffer)
  return runKnowledgeParseWorker('xlsx', buffer, { entries, signal })
}

/**
 * 将 Markdown / 纯文本按标题层级和长度切块，保留语义边界。
 */
function chunkMarkdownText(markdown, fallbackHeading = '正文') {
  const normalized = String(markdown || '').replace(/\r\n?/g, '\n').trim()
  if (!normalized) return []

  const sections = []
  let currentHeading = fallbackHeading
  let currentLines = []

  for (const line of normalized.split('\n')) {
    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(line.trim())
    if (headingMatch) {
      if (currentLines.join('\n').trim()) {
        sections.push({ heading: currentHeading, text: currentLines.join('\n').trim() })
      }
      currentHeading = headingMatch[2].trim().slice(0, 200)
      currentLines = []
    } else {
      currentLines.push(line)
    }
  }
  if (currentLines.join('\n').trim()) {
    sections.push({ heading: currentHeading, text: currentLines.join('\n').trim() })
  }
  if (!sections.length && normalized) {
    sections.push({ heading: currentHeading || fallbackHeading, text: normalized })
  }

  const chunks = []
  for (const sec of sections) {
    if (sec.text.length <= MAX_CHUNK_CHARS) {
      chunks.push({ heading: sec.heading, content: sec.text, meta: null })
      continue
    }
    const paragraphs = sec.text.split(/\n{2,}/).map(p => p.trim()).filter(Boolean)
    let buf = ''
    let part = 1
    for (const para of paragraphs) {
      if (buf && buf.length + para.length + 2 > MAX_CHUNK_CHARS) {
        chunks.push({ heading: part === 1 ? sec.heading : `${sec.heading}（续 ${part}）`, content: buf, meta: null })
        const tail = buf.slice(-OVERLAP_CHARS)
        buf = `${tail}\n\n${para}`
        part++
      } else {
        buf = buf ? `${buf}\n\n${para}` : para
      }
      while (buf.length > MAX_CHUNK_CHARS * 1.4) {
        const piece = buf.slice(0, MAX_CHUNK_CHARS)
        chunks.push({ heading: part === 1 ? sec.heading : `${sec.heading}（续 ${part}）`, content: piece, meta: null })
        buf = buf.slice(MAX_CHUNK_CHARS - OVERLAP_CHARS)
        part++
      }
    }
    if (buf.trim()) {
      chunks.push({ heading: part === 1 ? sec.heading : `${sec.heading}（续 ${part}）`, content: buf.trim(), meta: null })
    }
  }

  return chunks.map((c, idx) => ({
    chunkIndex: idx,
    heading: c.heading || fallbackHeading,
    content: c.content,
    meta: c.meta || null,
    tokenCount: c.content.length,
  }))
}

/**
 * 解析上传文件，输出规范 Markdown + 分块数组 + 解析状态。
 */
async function parseUploadedFile(filename, buffer, { signal = null } = {}) {
  const ext = detectExtension(filename)
  if (!ALLOWED_EXTS.has(ext)) {
    throw new AppError('仅支持上传 PDF、Word(.docx)、Excel(.xlsx)、CSV、Markdown(.md) 或纯文本(.txt) 文件', 400, 'KB_FILE_TYPE_INVALID')
  }
  assertFileMagic(ext, buffer)
  const digest = sha256(buffer)

  if (ext === 'md' || ext === 'txt') {
    const markdown = buffer.toString('utf8').replace(/^\uFEFF/, '').trim()
    if (markdown.length > KB_PARSE_LIMITS.maxExtractedChars) throw kbBudgetError()
    if (!markdown) {
      return { ext, fileSha256: digest, markdown: '', chunks: [], parseStatus: 'failed', parseError: '文档正文为空' }
    }
    return { ext, fileSha256: digest, markdown, chunks: chunkMarkdownText(markdown, path.basename(filename, `.${ext}`)), parseStatus: 'ready', parseError: null }
  }

  if (ext === 'xlsx' || ext === 'csv') {
    const { markdown, structuredChunks } = await extractTextFromSpreadsheet(ext, buffer, { signal })
    if (!markdown.trim()) {
      return { ext, fileSha256: digest, markdown: '', chunks: [], parseStatus: 'failed', parseError: '表格中未检测到有效内容行' }
    }
    const chunks = structuredChunks.length
      ? structuredChunks.map((c, idx) => ({ chunkIndex: idx, heading: c.heading, content: c.content, meta: c.meta, tokenCount: c.content.length }))
      : chunkMarkdownText(markdown, path.basename(filename, `.${ext}`))
    return { ext, fileSha256: digest, markdown, chunks, parseStatus: 'ready', parseError: null }
  }

  if (ext === 'docx') {
    const entries = preflightKnowledgeZip(buffer)
    const { markdown } = await runKnowledgeParseWorker('docx', buffer, { entries, signal })
    if (!markdown) {
      return { ext, fileSha256: digest, markdown: '', chunks: [], parseStatus: 'failed', parseError: 'Word 文档未提取到有效文字内容' }
    }
    return { ext, fileSha256: digest, markdown, chunks: chunkMarkdownText(markdown, path.basename(filename, '.docx')), parseStatus: 'ready', parseError: null }
  }

  if (ext === 'pdf') {
    const { markdown } = await runKnowledgeParseWorker('pdf', buffer, { signal })
    if (!markdown) {
      return {
        ext,
        fileSha256: digest,
        markdown: '',
        chunks: [],
        parseStatus: 'failed',
        parseError: '未能从 PDF 中提取到文字（可能是纯图片扫描件），请先转为文字版 PDF、Word 或 Excel 后再导入',
      }
    }
    return { ext, fileSha256: digest, markdown, chunks: chunkMarkdownText(markdown, path.basename(filename, '.pdf')), parseStatus: 'ready', parseError: null }
  }

  throw new AppError('不支持的文件格式', 400, 'KB_FILE_TYPE_INVALID')
}

/**
 * 在现有 product_categories 扁平列表中按「大分类 + 可选小分类」精确定位分类节点。
 * 绝不新建第二套商品分类体系；找不到或有歧义时返回明确错误原因。
 */
function resolveCategoryByMajorMinor(categories, majorNameRaw, minorNameRaw) {
  const majorName = String(majorNameRaw || '').trim()
  const minorName = String(minorNameRaw || '').trim()
  if (!majorName && !minorName) return { scopeType: 'global', category: null }

  const active = categories.filter(c => Number(c.status ?? 1) === 1)
  const byId = new Map(active.map(c => [Number(c.id), c]))

  const rootOf = (cat) => {
    const ids = String(cat.path || '').split('/').map(Number).filter(Boolean)
    return ids.length ? byId.get(ids[0]) : cat
  }

  const majorMatches = active.filter(c => Number(c.level) === 1 && c.name.trim() === majorName)
  if (!majorMatches.length) {
    return { error: `大分类「${majorName}」在现有商品分类中不存在，请先在「商品分类」中核对名称` }
  }
  const major = majorMatches[0]

  if (!minorName) {
    return { scopeType: 'category', category: major }
  }

  // 支持小分类填末级名（如「缓冲铰链」）或层级路径（如「铰链/缓冲铰链」）
  const pathParts = minorName.split(/[>/／\\]+/).map(s => s.trim()).filter(Boolean)
  const targetName = pathParts[pathParts.length - 1]
  const descendants = active.filter(c => Number(c.id) !== Number(major.id) && Number(rootOf(c)?.id) === Number(major.id))

  const matched = descendants.filter(c => {
    if (c.name.trim() !== targetName) return false
    if (pathParts.length === 1) return true
    const ancestorNames = String(c.path || '').split('/').map(Number).filter(Boolean).map(id => byId.get(id)?.name || '')
    const fullPath = [...ancestorNames, c.name].join('/')
    return fullPath.endsWith(pathParts.join('/'))
  })

  if (!matched.length) {
    return { error: `大分类「${majorName}」下未找到小分类「${minorName}」，请检查「商品分类」树` }
  }
  if (matched.length > 1) {
    return { error: `大分类「${majorName}」下存在多个同名小分类「${minorName}」，请用「上级/小分类」格式明确路径` }
  }
  return { scopeType: 'category', category: matched[0] }
}

const DOC_TYPE_MAP = {
  产品知识: 'product_knowledge',
  产品资料: 'product_knowledge',
  product_knowledge: 'product_knowledge',
  业务规则: 'business_rule',
  公司规则: 'business_rule',
  business_rule: 'business_rule',
  操作规范: 'sop',
  SOP: 'sop',
  sop: 'sop',
}

/**
 * 解析「按大分类 / 小分类批量导入知识」Excel/CSV 文件。
 */
async function parseCategoryImportWorkbook(filename, buffer, categories, { signal = null } = {}) {
  const ext = detectExtension(filename)
  if (!['xlsx', 'csv'].includes(ext)) {
    throw new AppError('按分类批量导入仅支持 Excel (.xlsx) 或 CSV 文件', 400, 'KB_IMPORT_FILE_INVALID')
  }
  assertFileMagic(ext, buffer)

  let rawRows = []
  if (ext === 'csv') {
    const rawCsv = buffer.toString('utf8')
    if (rawCsv.length > KB_PARSE_LIMITS.maxExtractedChars) throw kbBudgetError()
    rawRows = parseCsvText(rawCsv)
  } else {
    const entries = preflightKnowledgeZip(buffer)
    const parsed = await runKnowledgeParseWorker('category-import-xlsx', buffer, { entries, signal })
    if (parsed.missingSheet) throw new AppError('表格中缺少工作表', 400, 'KB_IMPORT_EMPTY')
    rawRows = parsed.rawRows
  }

  if (rawRows.length < 2) {
    throw new AppError('导入表格至少需要 1 行表头和 1 行数据', 400, 'KB_IMPORT_EMPTY')
  }

  const headers = rawRows[0].map(h => h.replace(/\s+/g, ''))
  const colIdx = (names) => headers.findIndex(h => names.some(n => h.includes(n)))
  const iMajor = colIdx(['大分类', '一级分类'])
  const iMinor = colIdx(['小分类', '子分类', '二级分类'])
  const iType = colIdx(['知识类型', '类型'])
  const iTitle = colIdx(['知识标题', '标题'])
  const iContent = colIdx(['知识内容', '内容', '说明'])
  const iTags = colIdx(['标签', '关键词'])

  if (iTitle < 0 || iContent < 0) {
    throw new AppError('导入表头缺少必填列：「知识标题」与「知识内容」', 400, 'KB_IMPORT_HEADER_INVALID')
  }

  const validEntries = []
  const errors = []

  rawRows.slice(1).forEach((cells, idx) => {
    const rowNo = idx + 2
    const title = String(cells[iTitle] || '').trim()
    const content = String(cells[iContent] || '').trim()
    const majorName = iMajor >= 0 ? String(cells[iMajor] || '').trim() : ''
    const minorName = iMinor >= 0 ? String(cells[iMinor] || '').trim() : ''
    const typeRaw = iType >= 0 ? String(cells[iType] || '').trim() : ''
    const tagsRaw = iTags >= 0 ? String(cells[iTags] || '').trim() : ''

    if (!title && !content && !majorName && !minorName) return
    if (!title) { errors.push({ rowNo, message: '缺少知识标题' }); return }
    if (!content) { errors.push({ rowNo, message: `「${title}」缺少知识内容` }); return }

    const resolved = resolveCategoryByMajorMinor(categories, majorName, minorName)
    if (resolved.error) {
      errors.push({ rowNo, message: resolved.error })
      return
    }
    const docType = DOC_TYPE_MAP[typeRaw] || (resolved.scopeType === 'global' ? 'business_rule' : 'product_knowledge')
    const tags = tagsRaw ? tagsRaw.split(/[,，、;；\s]+/).map(s => s.trim()).filter(Boolean).slice(0, 12) : []

    validEntries.push({
      rowNo,
      title: title.slice(0, 200),
      docType,
      scopeType: resolved.scopeType,
      categoryIds: resolved.category ? [Number(resolved.category.id)] : [],
      rawMarkdown: content,
      tags,
    })
  })

  return { validEntries, errors }
}

/**
 * 生成可下载的「按大分类/小分类导入知识」模板（附带当前真实商品分类参考页）。
 */
async function buildCategoryImportTemplateBuffer(categories = []) {
  const wb = new ExcelJS.Workbook()
  wb.creator = '极序 Flow · 知识库'

  const ws = wb.addWorksheet('知识批量导入')
  ws.columns = [
    { header: '大分类（必填产品知识；业务规则可留空）', key: 'major', width: 22 },
    { header: '小分类（可选，留空表示适用整个大分类）', key: 'minor', width: 28 },
    { header: '知识类型（产品知识/业务规则/操作规范）', key: 'type', width: 22 },
    { header: '知识标题（必填）', key: 'title', width: 28 },
    { header: '知识内容（必填，支持多行选型/配型/参数说明）', key: 'content', width: 56 },
    { header: '标签（逗号分隔，可选）', key: 'tags', width: 22 },
  ]
  ws.getRow(1).eachCell(cell => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } }
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E40AF' } }
    cell.alignment = { horizontal: 'center', vertical: 'middle' }
  })
  ws.getRow(1).height = 24

  ws.addRow({
    major: categories.find(c => Number(c.level) === 1)?.name || '百隆',
    minor: '',
    type: '产品知识',
    title: '示例：大分类通用选型说明（整类下所有商品自动继承）',
    content: '填写该大分类的通用特性、常见配型规则、安装注意事项；无需写死具体单个商品。',
    tags: '选型,通用',
  })

  // 第二页：当前系统真实「商品分类」参考清单
  const ref = wb.addWorksheet('现有商品分类参考（勿改）')
  ref.columns = [
    { header: '大分类', key: 'major', width: 20 },
    { header: '小分类', key: 'minor', width: 24 },
    { header: '完整分类路径', key: 'fullPath', width: 38 },
    { header: '层级', key: 'level', width: 10 },
  ]
  ref.getRow(1).eachCell(cell => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } }
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF475569' } }
  })
  const byId = new Map(categories.map(c => [Number(c.id), c]))
  for (const cat of categories.filter(c => Number(c.status ?? 1) === 1)) {
    const ancestorIds = String(cat.path || '').split('/').map(Number).filter(Boolean)
    const names = [...ancestorIds.map(id => byId.get(id)?.name).filter(Boolean), cat.name]
    ref.addRow({
      major: names[0] || cat.name,
      minor: names.length > 1 ? names.slice(1).join('/') : '',
      fullPath: names.join(' / '),
      level: `${cat.level} 级`,
    })
  }

  const out = await wb.xlsx.writeBuffer()
  return Buffer.isBuffer(out) ? out : Buffer.from(out)
}

module.exports = {
  ALLOWED_EXTS,
  KB_PARSE_LIMITS,
  detectExtension,
  chunkMarkdownText,
  parseUploadedFile,
  resolveCategoryByMajorMinor,
  parseCategoryImportWorkbook,
  buildCategoryImportTemplateBuffer,
}
