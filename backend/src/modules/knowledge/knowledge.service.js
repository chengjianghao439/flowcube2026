'use strict'

/**
 * 小满专业知识库 Service。
 * 核心原则：
 * 1. 商品主数据唯一来源为现有 product_items + product_categories（1–4 级大/小分类树），不建第二套商品体系；
 * 2. 知识文档支持挂接到任意大分类或小分类（可多选），也支持全局业务规则（scope_type='global'）；
 * 3. 检索时自动沿 product_categories.path 向上继承大分类知识，并支持别名扩写与 ngram 全文检索。
 */

const { pool } = require('../../config/db')
const AppError = require('../../utils/AppError')
const { safeJsonParse } = require('../../utils/safeJsonParse')
const {
  chunkMarkdownText,
  detectExtension,
  parseUploadedFile,
  parseCategoryImportWorkbook,
  buildCategoryImportTemplateBuffer,
} = require('./knowledge.parser')

const VALID_DOC_TYPES = new Set(['product_knowledge', 'business_rule', 'sop'])
const VALID_SCOPE_TYPES = new Set(['category', 'global'])

async function loadAllCategories(db = pool) {
  const [rows] = await db.query(
    `SELECT id, code, name, parent_id, level, sort_order, status, path
       FROM product_categories
      WHERE deleted_at IS NULL
      ORDER BY level ASC, sort_order ASC, id ASC`,
  )
  return rows.map(r => ({
    id: Number(r.id),
    code: r.code || '',
    name: String(r.name || ''),
    parentId: r.parent_id != null ? Number(r.parent_id) : null,
    level: Number(r.level || 1),
    status: Number(r.status ?? 1),
    path: String(r.path || ''),
  }))
}

function buildCategoryIndex(categories) {
  const byId = new Map(categories.map(c => [c.id, c]))
  const fullPathLabel = (cat) => {
    if (!cat) return ''
    const ids = cat.path ? cat.path.split('/').map(Number).filter(Boolean) : []
    return [...ids.map(id => byId.get(id)?.name).filter(Boolean), cat.name].join(' / ')
  }
  const ancestorIdsOf = (categoryId) => {
    const cat = byId.get(Number(categoryId))
    if (!cat) return []
    const ids = cat.path ? cat.path.split('/').map(Number).filter(Boolean) : []
    return [...new Set([...ids, cat.id])]
  }
  const descendantIdsOf = (categoryId) => {
    const target = Number(categoryId)
    const out = new Set([target])
    for (const c of categories) {
      const ids = c.path ? c.path.split('/').map(Number).filter(Boolean) : []
      if (ids.includes(target)) out.add(c.id)
    }
    return [...out]
  }
  return { byId, fullPathLabel, ancestorIdsOf, descendantIdsOf }
}

// 请求操作人由 getOperatorFromRequest 生成，兼容服务调用原有的 id、name。
function operatorValues(operator) {
  return [operator.operatorId ?? operator.id ?? null, operator.operatorName ?? operator.name ?? '']
}

function normalizeTags(tags) {
  if (!tags) return []
  const arr = Array.isArray(tags) ? tags : String(tags).split(/[,，、;；]+/)
  return [...new Set(arr.map(s => String(s || '').trim()).filter(Boolean))].slice(0, 15)
}

function normalizeCategoryIds(categoryIds) {
  if (!Array.isArray(categoryIds)) return []
  return [...new Set(categoryIds.map(Number).filter(id => Number.isSafeInteger(id) && id > 0))]
}

async function validateAndFetchCategories(db, categoryIds) {
  const ids = normalizeCategoryIds(categoryIds)
  if (!ids.length) return []
  const [rows] = await db.query(
    `SELECT id, name, level, path FROM product_categories
      WHERE deleted_at IS NULL AND status = 1 AND id IN (${ids.map(() => '?').join(',')})`,
    ids,
  )
  if (rows.length !== ids.length) {
    throw new AppError('所选商品分类不存在或已停用，请重新选择现有大分类或小分类', 400, 'KB_CATEGORY_INVALID')
  }
  return rows.map(r => ({
    id: Number(r.id),
    name: String(r.name || ''),
    level: Number(r.level || 1),
    path: String(r.path || ''),
  }))
}

async function syncDocumentCategories(conn, documentId, categories) {
  await conn.query('DELETE FROM ai_kb_document_categories WHERE document_id = ?', [documentId])
  if (!categories.length) return
  const values = categories.map(c => [documentId, c.id, c.level, c.name, c.path])
  await conn.query(
    `INSERT INTO ai_kb_document_categories
       (document_id, category_id, category_level, category_name_snapshot, category_path_snapshot)
     VALUES ?`,
    [values],
  )
}

async function syncDocumentChunks(conn, documentId, chunks) {
  await conn.query('DELETE FROM ai_kb_chunks WHERE document_id = ?', [documentId])
  if (!chunks.length) return
  const values = chunks.map((c, idx) => [
    documentId,
    c.chunkIndex ?? idx,
    String(c.heading || '').slice(0, 255),
    String(c.content || ''),
    c.meta ? JSON.stringify(c.meta) : null,
    Number(c.tokenCount || String(c.content || '').length),
  ])
  await conn.query(
    `INSERT INTO ai_kb_chunks
       (document_id, chunk_index, heading, content, structured_meta_json, token_count)
     VALUES ?`,
    [values],
  )
}

function formatDocumentRow(row, docCategories = [], catIndex = null, selectedCategoryId = null, ancestorIdSet = null) {
  const bound = docCategories.map(dc => {
    const live = catIndex?.byId.get(Number(dc.category_id))
    return {
      categoryId: Number(dc.category_id),
      level: live ? live.level : Number(dc.category_level || 1),
      name: live ? live.name : dc.category_name_snapshot,
      fullPath: live ? catIndex.fullPathLabel(live) : dc.category_name_snapshot,
    }
  })
  const directMatch = selectedCategoryId != null && bound.some(c => c.categoryId === Number(selectedCategoryId))
  const inheritedFromAncestor = selectedCategoryId != null
    && row.scope_type === 'category'
    && !directMatch
    && (ancestorIdSet ? bound.some(c => ancestorIdSet.has(c.categoryId)) : bound.length > 0)
  return {
    id: Number(row.id),
    docType: row.doc_type,
    scopeType: row.scope_type,
    title: row.title,
    summary: row.summary || '',
    sourceFilename: row.source_filename || null,
    fileExt: row.file_ext || null,
    fileSize: Number(row.file_size || 0),
    parseStatus: row.parse_status,
    parseError: row.parse_error || null,
    version: Number(row.version || 1),
    isActive: Number(row.is_active) === 1,
    tags: typeof row.tags_json === 'string' ? (safeJsonParse(row.tags_json, 'kb.tags') || []) : (row.tags_json || []),
    chunkCount: row.chunk_count != null ? Number(row.chunk_count) : undefined,
    categories: bound,
    inherited: inheritedFromAncestor,
    createdByName: row.created_by_name || '',
    updatedByName: row.updated_by_name || '',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

async function listDocuments({ docType, scopeType, categoryId, includeInherited = true, keyword, isActive, page = 1, pageSize = 20 } = {}) {
  const categories = await loadAllCategories()
  const catIndex = buildCategoryIndex(categories)

  const where = ['d.deleted_at IS NULL']
  const params = []

  if (docType && VALID_DOC_TYPES.has(docType)) {
    where.push('d.doc_type = ?')
    params.push(docType)
  }
  if (scopeType && VALID_SCOPE_TYPES.has(scopeType)) {
    where.push('d.scope_type = ?')
    params.push(scopeType)
  }
  if (isActive !== undefined && isActive !== '' && isActive !== null) {
    const normalizedActive = isActive === true || isActive === 1 || String(isActive).toLowerCase() === 'true' || String(isActive) === '1'
    where.push('d.is_active = ?')
    params.push(normalizedActive ? 1 : 0)
  }
  if (keyword && String(keyword).trim()) {
    const like = `%${String(keyword).trim()}%`
    where.push('(d.title LIKE ? OR d.summary LIKE ? OR d.raw_markdown LIKE ?)')
    params.push(like, like, like)
  }

  let selectedCatId = null
  let ancestorIdSet = null
  if (categoryId != null && String(categoryId).trim() !== '') {
    selectedCatId = Number(categoryId)
    if (Number.isSafeInteger(selectedCatId) && selectedCatId > 0) {
      const targetIds = new Set(catIndex.descendantIdsOf(selectedCatId))
      ancestorIdSet = new Set(catIndex.ancestorIdsOf(selectedCatId))
      ancestorIdSet.delete(selectedCatId)
      if (includeInherited) {
        for (const anc of ancestorIdSet) targetIds.add(anc)
      }
      const idList = [...targetIds]
      where.push(`EXISTS (SELECT 1 FROM ai_kb_document_categories dc WHERE dc.document_id = d.id AND dc.category_id IN (${idList.map(() => '?').join(',')}))`)
      params.push(...idList)
    }
  }

  const safePage = Math.max(1, Number(page) || 1)
  const safeSize = Math.min(100, Math.max(1, Number(pageSize) || 20))
  const offset = (safePage - 1) * safeSize

  const [[countRow]] = await pool.query(
    `SELECT COUNT(*) AS total FROM ai_kb_documents d WHERE ${where.join(' AND ')}`,
    params,
  )

  const [rows] = await pool.query(
    `SELECT d.id, d.doc_type, d.scope_type, d.title, d.summary, d.source_filename, d.file_ext,
            d.file_size, d.parse_status, d.parse_error, d.version, d.is_active, d.tags_json,
            d.created_by_name, d.updated_by_name, d.created_at, d.updated_at,
            (SELECT COUNT(*) FROM ai_kb_chunks c WHERE c.document_id = d.id) AS chunk_count
       FROM ai_kb_documents d
      WHERE ${where.join(' AND ')}
      ORDER BY d.updated_at DESC, d.id DESC
      LIMIT ? OFFSET ?`,
    [...params, safeSize, offset],
  )

  const docIds = rows.map(r => Number(r.id))
  const catMap = new Map()
  if (docIds.length) {
    const [catRows] = await pool.query(
      `SELECT document_id, category_id, category_level, category_name_snapshot, category_path_snapshot
         FROM ai_kb_document_categories
        WHERE document_id IN (${docIds.map(() => '?').join(',')})
        ORDER BY category_level ASC, id ASC`,
      docIds,
    )
    for (const r of catRows) {
      const key = Number(r.document_id)
      if (!catMap.has(key)) catMap.set(key, [])
      catMap.get(key).push(r)
    }
  }

  return {
    list: rows.map(r => formatDocumentRow(r, catMap.get(Number(r.id)) || [], catIndex, selectedCatId, ancestorIdSet)),
    total: Number(countRow?.total || 0),
    page: safePage,
    pageSize: safeSize,
  }
}

async function getDocumentDetail(id) {
  const categories = await loadAllCategories()
  const catIndex = buildCategoryIndex(categories)
  const [[row]] = await pool.query(
    'SELECT * FROM ai_kb_documents WHERE id = ? AND deleted_at IS NULL',
    [id],
  )
  if (!row) throw new AppError('知识文档不存在', 404, 'KB_DOC_NOT_FOUND')
  const [catRows] = await pool.query(
    'SELECT * FROM ai_kb_document_categories WHERE document_id = ? ORDER BY category_level ASC, id ASC',
    [id],
  )
  const [chunkRows] = await pool.query(
    'SELECT id, chunk_index, heading, content, structured_meta_json, token_count FROM ai_kb_chunks WHERE document_id = ? ORDER BY chunk_index ASC',
    [id],
  )
  return {
    ...formatDocumentRow(row, catRows, catIndex),
    rawMarkdown: row.raw_markdown || '',
    chunks: chunkRows.map(c => ({
      id: Number(c.id),
      chunkIndex: Number(c.chunk_index),
      heading: c.heading,
      content: c.content,
      tokenCount: Number(c.token_count || 0),
    })),
  }
}

async function createMarkdownDocument({ title, docType = 'product_knowledge', scopeType = 'category', categoryIds = [], summary = '', rawMarkdown = '', tags = [] }, operator) {
  const cleanTitle = String(title || '').trim()
  const cleanBody = String(rawMarkdown || '').trim()
  if (!cleanTitle) throw new AppError('请填写知识标题', 400)
  if (!cleanBody) throw new AppError('请填写知识正文内容', 400)
  if (!VALID_DOC_TYPES.has(docType)) throw new AppError('知识类型无效', 400)
  if (!VALID_SCOPE_TYPES.has(scopeType)) throw new AppError('适用范围无效', 400)

  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const boundCats = scopeType === 'category' ? await validateAndFetchCategories(conn, categoryIds) : []
    if (scopeType === 'category' && !boundCats.length) {
      throw new AppError('按分类挂接的知识请至少选择一个现有大分类或小分类', 400, 'KB_CATEGORY_REQUIRED')
    }
    const cleanTags = normalizeTags(tags)
    const chunks = chunkMarkdownText(cleanBody, cleanTitle)
    const [res] = await conn.query(
      `INSERT INTO ai_kb_documents
         (doc_type, scope_type, title, summary, file_ext, file_size, raw_markdown, parse_status,
          version, is_active, tags_json, created_by, created_by_name, updated_by, updated_by_name)
       VALUES (?, ?, ?, ?, 'md', ?, ?, 'ready', 1, 1, ?, ?, ?, ?, ?)`,
      [
        docType, scopeType, cleanTitle.slice(0, 200),
        String(summary || cleanBody.slice(0, 160)).slice(0, 500),
        Buffer.byteLength(cleanBody, 'utf8'),
        cleanBody,
        JSON.stringify(cleanTags),
        ...operatorValues(operator),
        ...operatorValues(operator),
      ],
    )
    const docId = res.insertId
    await syncDocumentCategories(conn, docId, boundCats)
    await syncDocumentChunks(conn, docId, chunks)
    await conn.commit()
    return { id: docId, chunkCount: chunks.length }
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

async function uploadDocumentFile({ file, title, docType = 'product_knowledge', scopeType = 'category', categoryIds = [], summary = '', tags = [], signal = null }, operator) {
  if (!file || !file.buffer) throw new AppError('请先选择要上传的文件', 400)
  if (!VALID_DOC_TYPES.has(docType)) throw new AppError('知识类型无效', 400)
  if (!VALID_SCOPE_TYPES.has(scopeType)) throw new AppError('适用范围无效', 400)

  const originalName = Buffer.from(file.originalname || 'document', 'latin1').toString('utf8')
  const parsed = await parseUploadedFile(originalName, file.buffer, { signal })
  const cleanTitle = String(title || originalName.replace(/\.[^.]+$/, '')).trim() || '未命名资料'

  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const boundCats = scopeType === 'category' ? await validateAndFetchCategories(conn, categoryIds) : []
    if (scopeType === 'category' && !boundCats.length) {
      throw new AppError('按分类挂接的产品资料请至少选择一个现有大分类或小分类', 400, 'KB_CATEGORY_REQUIRED')
    }
    const cleanTags = normalizeTags(tags)
    const [res] = await conn.query(
      `INSERT INTO ai_kb_documents
         (doc_type, scope_type, title, summary, source_filename, file_ext, file_size, file_sha256,
          raw_markdown, parse_status, parse_error, version, is_active, tags_json,
          created_by, created_by_name, updated_by, updated_by_name)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`,
      [
        docType, scopeType, cleanTitle.slice(0, 200),
        String(summary || parsed.markdown.slice(0, 160)).slice(0, 500),
        originalName.slice(0, 255),
        parsed.ext,
        file.buffer.length,
        parsed.fileSha256,
        parsed.markdown,
        parsed.parseStatus,
        parsed.parseError,
        parsed.parseStatus === 'ready' ? 1 : 0,
        JSON.stringify(cleanTags),
        ...operatorValues(operator),
        ...operatorValues(operator),
      ],
    )
    const docId = res.insertId
    await syncDocumentCategories(conn, docId, boundCats)
    if (parsed.parseStatus === 'ready') {
      await syncDocumentChunks(conn, docId, parsed.chunks)
    }
    await conn.commit()
    return {
      id: docId,
      parseStatus: parsed.parseStatus,
      parseError: parsed.parseError,
      chunkCount: parsed.chunks.length,
    }
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

async function updateDocument(id, { title, docType, scopeType, categoryIds, summary, rawMarkdown, tags, isActive }, operator) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const [[existing]] = await conn.query(
      'SELECT * FROM ai_kb_documents WHERE id = ? AND deleted_at IS NULL FOR UPDATE',
      [id],
    )
    if (!existing) throw new AppError('知识文档不存在', 404, 'KB_DOC_NOT_FOUND')

    const nextDocType = docType && VALID_DOC_TYPES.has(docType) ? docType : existing.doc_type
    const nextScopeType = scopeType && VALID_SCOPE_TYPES.has(scopeType) ? scopeType : existing.scope_type
    const nextTitle = title != null ? String(title).trim() : existing.title
    const nextBody = rawMarkdown != null ? String(rawMarkdown).trim() : existing.raw_markdown
    if (!nextTitle) throw new AppError('知识标题不能为空', 400)
    if (!nextBody) throw new AppError('知识正文不能为空', 400)

    let boundCats = null
    if (categoryIds !== undefined || nextScopeType !== existing.scope_type) {
      boundCats = nextScopeType === 'category' ? await validateAndFetchCategories(conn, categoryIds || []) : []
      if (nextScopeType === 'category' && !boundCats.length) {
        throw new AppError('按分类挂接的知识请至少选择一个现有大分类或小分类', 400, 'KB_CATEGORY_REQUIRED')
      }
    }

    const nextSummary = summary != null ? String(summary).slice(0, 500) : existing.summary
    // 缺省时直接保留原列，避免 mysql2 将解码后的 JSON 数组作为 SQL 值列表展开。
    const nextTags = tags === undefined ? null : JSON.stringify(normalizeTags(tags))
    const nextActive = isActive !== undefined ? (isActive ? 1 : 0) : existing.is_active
    const nextVersion = Number(existing.version || 1) + 1

    await conn.query(
      `UPDATE ai_kb_documents
          SET doc_type = ?, scope_type = ?, title = ?, summary = ?, raw_markdown = ?,
              parse_status = 'ready', parse_error = NULL, version = ?, is_active = ?,
              tags_json = COALESCE(CAST(? AS JSON), tags_json), updated_by = ?, updated_by_name = ?
        WHERE id = ?`,
      [
        nextDocType, nextScopeType, nextTitle.slice(0, 200), nextSummary, nextBody,
        nextVersion, nextActive, nextTags, ...operatorValues(operator), id,
      ],
    )

    if (boundCats !== null) await syncDocumentCategories(conn, id, boundCats)
    if (rawMarkdown !== undefined || title !== undefined) {
      const chunks = chunkMarkdownText(nextBody, nextTitle)
      await syncDocumentChunks(conn, id, chunks)
    }
    await conn.commit()
    return { id, version: nextVersion }
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

async function setDocumentStatus(id, isActive, operator) {
  const [[doc]] = await pool.query(
    'SELECT id, parse_status FROM ai_kb_documents WHERE id = ? AND deleted_at IS NULL',
    [id],
  )
  if (!doc) throw new AppError('知识文档不存在', 404, 'KB_DOC_NOT_FOUND')
  if (isActive && doc.parse_status !== 'ready') {
    throw new AppError('文档尚未解析成功，无法启用', 400, 'KB_DOC_NOT_READY')
  }
  await pool.query(
    'UPDATE ai_kb_documents SET is_active = ?, updated_by = ?, updated_by_name = ? WHERE id = ? AND deleted_at IS NULL',
    [isActive ? 1 : 0, ...operatorValues(operator), id],
  )
  return { id, isActive: Boolean(isActive) }
}

async function deleteDocument(id, operator) {
  const [res] = await pool.query(
    'UPDATE ai_kb_documents SET deleted_at = NOW(), is_active = 0, updated_by = ?, updated_by_name = ? WHERE id = ? AND deleted_at IS NULL',
    [...operatorValues(operator), id],
  )
  if (!res.affectedRows) throw new AppError('知识文档不存在', 404, 'KB_DOC_NOT_FOUND')
  return { id }
}

async function downloadCategoryImportTemplate() {
  const categories = await loadAllCategories()
  return buildCategoryImportTemplateBuffer(categories)
}

async function importByCategories(file, operator, { signal = null } = {}) {
  if (!file || !file.buffer) throw new AppError('请上传按大/小分类填写的 Excel 或 CSV 文件', 400)
  const originalName = Buffer.from(file.originalname || 'import.xlsx', 'latin1').toString('utf8')
  const categories = await loadAllCategories()
  const { validEntries, errors } = await parseCategoryImportWorkbook(originalName, file.buffer, categories, { signal })
  const fileExt = detectExtension(originalName)

  if (!validEntries.length) {
    return { importedCount: 0, errorCount: errors.length, errors }
  }

  const conn = await pool.getConnection()
  let importedCount = 0
  try {
    await conn.beginTransaction()
    for (const entry of validEntries) {
      const boundCats = entry.scopeType === 'category'
        ? await validateAndFetchCategories(conn, entry.categoryIds)
        : []
      const chunks = chunkMarkdownText(entry.rawMarkdown, entry.title)
      const [res] = await conn.query(
        `INSERT INTO ai_kb_documents
           (doc_type, scope_type, title, summary, source_filename, file_ext, file_size,
            raw_markdown, parse_status, version, is_active, tags_json,
            created_by, created_by_name, updated_by, updated_by_name)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ready', 1, 1, ?, ?, ?, ?, ?)`,
        [
          entry.docType, entry.scopeType, entry.title,
          entry.rawMarkdown.slice(0, 160),
          originalName.slice(0, 255),
          fileExt,
          Buffer.byteLength(entry.rawMarkdown, 'utf8'),
          entry.rawMarkdown,
          JSON.stringify(entry.tags),
          ...operatorValues(operator),
          ...operatorValues(operator),
        ],
      )
      await syncDocumentCategories(conn, res.insertId, boundCats)
      await syncDocumentChunks(conn, res.insertId, chunks)
      importedCount++
    }
    await conn.commit()
    return { importedCount, errorCount: errors.length, errors }
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

// ─── 行业简称/别称映射 ────────────────────────────────────────────────────────

async function listAliases({ categoryId, keyword } = {}) {
  const categories = await loadAllCategories()
  const catIndex = buildCategoryIndex(categories)
  const where = ['a.deleted_at IS NULL']
  const params = []
  if (categoryId != null && String(categoryId).trim() !== '') {
    where.push('a.category_id = ?')
    params.push(Number(categoryId))
  }
  if (keyword && String(keyword).trim()) {
    const like = `%${String(keyword).trim()}%`
    where.push('(a.alias_term LIKE ? OR a.canonical_term LIKE ? OR a.notes LIKE ?)')
    params.push(like, like, like)
  }
  const [rows] = await pool.query(
    `SELECT a.id, a.alias_term, a.canonical_term, a.category_id, a.document_id, a.notes, a.is_active, a.created_at
       FROM ai_kb_aliases a
      WHERE ${where.join(' AND ')}
      ORDER BY a.id DESC
      LIMIT 200`,
    params,
  )
  return rows.map(r => ({
    id: Number(r.id),
    aliasTerm: r.alias_term,
    canonicalTerm: r.canonical_term,
    categoryId: r.category_id != null ? Number(r.category_id) : null,
    categoryPath: r.category_id != null ? catIndex.fullPathLabel(catIndex.byId.get(Number(r.category_id))) : '',
    documentId: r.document_id != null ? Number(r.document_id) : null,
    notes: r.notes || '',
    isActive: Number(r.is_active) === 1,
    createdAt: r.created_at,
  }))
}

async function createAlias({ aliasTerm, canonicalTerm, categoryId = null, documentId = null, notes = '' }, operator) {
  const alias = String(aliasTerm || '').trim()
  const canonical = String(canonicalTerm || '').trim()
  if (!alias || !canonical) throw new AppError('请填写简称与对应的标准术语', 400)
  if (categoryId != null) {
    await validateAndFetchCategories(pool, [categoryId])
  }
  const [createdBy] = operatorValues(operator)
  const [res] = await pool.query(
    `INSERT INTO ai_kb_aliases (alias_term, canonical_term, category_id, document_id, notes, is_active, created_by)
     VALUES (?, ?, ?, ?, ?, 1, ?)`,
    [alias.slice(0, 120), canonical.slice(0, 150), categoryId || null, documentId || null, String(notes || '').slice(0, 300), createdBy],
  )
  return { id: res.insertId }
}

async function deleteAlias(id) {
  const [res] = await pool.query('UPDATE ai_kb_aliases SET deleted_at = NOW(), is_active = 0 WHERE id = ? AND deleted_at IS NULL', [id])
  if (!res.affectedRows) throw new AppError('别名映射不存在', 404)
  return { id }
}

// ─── 分类继承 + 别名扩写 + 全文检索（供管理页沙盒与小满 tools.js 共用） ────────────

function tokenizeQuery(query) {
  const raw = String(query || '').trim()
  if (!raw) return []
  const cleaned = raw.replace(/[？?！!。，,；;：:（）()【】[\]「」"'/\\]+/g, ' ')
  const tokens = cleaned.split(/\s+/).filter(t => t.length >= 2)
  return [...new Set(tokens)].slice(0, 12)
}

async function searchKnowledge({ query = '', categoryId = null, productId = null, docType = null, limit = 5, canViewProducts = true } = {}) {
  const cleanQuery = String(query || '').trim()
  const safeLimit = Math.min(12, Math.max(1, Number(limit) || 5))
  const categories = await loadAllCategories()
  const catIndex = buildCategoryIndex(categories)

  // 1. 解析目标分类：显式传入的 categoryId / productId 作为 AND 硬过滤（叠加全局文档），
  //    问句自动识别的分类仅作为相关性加分，避免显式筛选失效。
  const explicitCatIds = new Set()
  const matchedCatIds = new Set()
  const inheritedAncestorIds = new Set()

  if (productId != null && Number.isSafeInteger(Number(productId)) && Number(productId) > 0) {
    const [[prod]] = await pool.query('SELECT category_id FROM product_items WHERE id = ? AND deleted_at IS NULL', [Number(productId)])
    if (prod?.category_id) {
      const cid = Number(prod.category_id)
      matchedCatIds.add(cid)
      explicitCatIds.add(cid)
      for (const anc of catIndex.ancestorIdsOf(cid)) {
        inheritedAncestorIds.add(anc)
        explicitCatIds.add(anc)
      }
    }
  }
  if (categoryId != null && Number.isSafeInteger(Number(categoryId)) && Number(categoryId) > 0) {
    const cid = Number(categoryId)
    matchedCatIds.add(cid)
    explicitCatIds.add(cid)
    for (const anc of catIndex.ancestorIdsOf(cid)) {
      inheritedAncestorIds.add(anc)
      explicitCatIds.add(anc)
    }
    for (const desc of catIndex.descendantIdsOf(cid)) {
      matchedCatIds.add(desc)
      explicitCatIds.add(desc)
    }
  }

  // 2. 匹配行业简称别名表
  const [aliasRows] = await pool.query(
    'SELECT alias_term, canonical_term, category_id, document_id FROM ai_kb_aliases WHERE deleted_at IS NULL AND is_active = 1 LIMIT 300',
  )
  const expandedTerms = [cleanQuery]
  const cleanQueryLower = cleanQuery.toLowerCase()
  const aliasMatchedDocIds = new Set()
  for (const a of aliasRows) {
    const aliasTerm = a.alias_term ? String(a.alias_term).trim() : ''
    if (aliasTerm && cleanQueryLower.includes(aliasTerm.toLowerCase())) {
      expandedTerms.push(a.canonical_term)
      if (a.category_id) {
        matchedCatIds.add(Number(a.category_id))
        for (const anc of catIndex.ancestorIdsOf(a.category_id)) inheritedAncestorIds.add(anc)
      }
      if (a.document_id) aliasMatchedDocIds.add(Number(a.document_id))
    }
  }

  // 3. 从问句自动识别现有商品分类名（大分类或小分类）
  const expandedQuery = expandedTerms.filter(Boolean).join(' ')
  for (const cat of categories) {
    if (cat.status === 1 && cat.name.length >= 2 && expandedQuery.includes(cat.name)) {
      matchedCatIds.add(cat.id)
      for (const anc of catIndex.ancestorIdsOf(cat.id)) inheritedAncestorIds.add(anc)
      if (cat.level === 1) {
        for (const desc of catIndex.descendantIdsOf(cat.id)) matchedCatIds.add(desc)
      }
    }
  }

  const allCategoryFilterIds = [...new Set([...matchedCatIds, ...inheritedAncestorIds])]
  const where = ['d.deleted_at IS NULL', 'd.is_active = 1', "d.parse_status = 'ready'"]
  const params = []
  if (docType && VALID_DOC_TYPES.has(docType)) {
    where.push('d.doc_type = ?')
    params.push(docType)
  }
  if (explicitCatIds.size) {
    const explicitArr = [...explicitCatIds]
    where.push(`(d.scope_type = 'global' OR EXISTS (SELECT 1 FROM ai_kb_document_categories dc WHERE dc.document_id = d.id AND dc.category_id IN (${explicitArr.map(() => '?').join(',')})))`)
    params.push(...explicitArr)
  }

  const tokens = tokenizeQuery(expandedQuery)
  const scoreExprParts = []
  const scoreParams = []

  if (expandedQuery) {
    scoreExprParts.push('MATCH(c.heading, c.content) AGAINST (? IN NATURAL LANGUAGE MODE)')
    scoreParams.push(expandedQuery)
  }
  if (allCategoryFilterIds.length) {
    scoreExprParts.push(`IF(EXISTS(SELECT 1 FROM ai_kb_document_categories dc WHERE dc.document_id = d.id AND dc.category_id IN (${allCategoryFilterIds.map(() => '?').join(',')})), 3.0, 0)`)
    scoreParams.push(...allCategoryFilterIds)
  }
  if (aliasMatchedDocIds.size) {
    const docIdArr = [...aliasMatchedDocIds]
    scoreExprParts.push(`IF(d.id IN (${docIdArr.map(() => '?').join(',')}), 4.0, 0)`)
    scoreParams.push(...docIdArr)
  }

  const matchOrClauses = []
  const matchOrParams = []
  if (expandedQuery) {
    matchOrClauses.push('MATCH(c.heading, c.content) AGAINST (? IN NATURAL LANGUAGE MODE) > 0')
    matchOrParams.push(expandedQuery)
  }
  for (const tk of tokens.slice(0, 6)) {
    matchOrClauses.push('(d.title LIKE ? OR c.heading LIKE ? OR c.content LIKE ?)')
    const like = `%${tk}%`
    matchOrParams.push(like, like, like)
  }
  if (allCategoryFilterIds.length) {
    matchOrClauses.push(`EXISTS (SELECT 1 FROM ai_kb_document_categories dc WHERE dc.document_id = d.id AND dc.category_id IN (${allCategoryFilterIds.map(() => '?').join(',')}))`)
    matchOrParams.push(...allCategoryFilterIds)
  }
  if (aliasMatchedDocIds.size) {
    const docIdArr = [...aliasMatchedDocIds]
    matchOrClauses.push(`d.id IN (${docIdArr.map(() => '?').join(',')})`)
    matchOrParams.push(...docIdArr)
  }

  if (matchOrClauses.length) {
    where.push(`(${matchOrClauses.join(' OR ')})`)
    params.push(...matchOrParams)
  }

  const scoreSql = scoreExprParts.length ? scoreExprParts.join(' + ') : '1'
  const [rows] = await pool.query(
    `SELECT c.id AS chunk_id, c.document_id, c.chunk_index, c.heading, c.content,
            d.title, d.doc_type, d.scope_type, d.updated_at, d.version,
            (${scoreSql}) AS relevance
       FROM ai_kb_chunks c
       JOIN ai_kb_documents d ON d.id = c.document_id
      WHERE ${where.join(' AND ')}
      ORDER BY relevance DESC, d.updated_at DESC, c.chunk_index ASC
      LIMIT ?`,
    [...scoreParams, ...params, safeLimit * 3],
  )

  const docIds = [...new Set(rows.map(r => Number(r.document_id)))]
  const catMap = new Map()
  if (docIds.length) {
    const [catRows] = await pool.query(
      `SELECT document_id, category_id, category_level, category_name_snapshot
         FROM ai_kb_document_categories
        WHERE document_id IN (${docIds.map(() => '?').join(',')})`,
      docIds,
    )
    for (const r of catRows) {
      const k = Number(r.document_id)
      if (!catMap.has(k)) catMap.set(k, [])
      const live = catIndex.byId.get(Number(r.category_id))
      catMap.get(k).push({
        categoryId: Number(r.category_id),
        level: live ? live.level : Number(r.category_level || 1),
        name: live ? live.name : r.category_name_snapshot,
        fullPath: live ? catIndex.fullPathLabel(live) : r.category_name_snapshot,
      })
    }
  }

  // 每篇文档最多取 2 段最相关分块，避免单文档霸屏
  const perDocCount = new Map()
  const hits = []
  for (const r of rows) {
    const docId = Number(r.document_id)
    const used = perDocCount.get(docId) || 0
    if (used >= 2) continue
    perDocCount.set(docId, used + 1)
    hits.push({
      chunkId: Number(r.chunk_id),
      documentId: docId,
      version: Number(r.version || 1),
      title: r.title,
      docType: r.doc_type,
      scopeType: r.scope_type,
      categories: catMap.get(docId) || [],
      heading: r.heading || '',
      snippet: String(r.content || '').slice(0, 650),
      score: Number(Number(r.relevance || 0).toFixed(3)),
    })
    if (hits.length >= safeLimit) break
  }

  // 附带现有商品资料中归属命中分类的代表商品（单一商品事实源，供小满回答时联动；仅对有商品查看权限的调用方返回）
  let relatedProducts = []
  if (canViewProducts && matchedCatIds.size) {
    const catArr = [...matchedCatIds].slice(0, 30)
    const [prodRows] = await pool.query(
      `SELECT p.id, p.code, p.name, p.spec, p.unit, p.category_id
         FROM product_items p
        WHERE p.deleted_at IS NULL AND p.is_active = 1
          AND p.category_id IN (${catArr.map(() => '?').join(',')})
        ORDER BY p.id DESC
        LIMIT 8`,
      catArr,
    )
    relatedProducts = prodRows.map(p => ({
      productId: Number(p.id),
      code: p.code,
      name: p.name,
      spec: p.spec || '',
      unit: p.unit || '',
      categoryPath: catIndex.fullPathLabel(catIndex.byId.get(Number(p.category_id))),
    }))
  }

  return {
    query: cleanQuery,
    matchedCategories: [...matchedCatIds].map(id => catIndex.fullPathLabel(catIndex.byId.get(id))).filter(Boolean),
    hits,
    relatedProducts,
  }
}

module.exports = {
  listDocuments,
  getDocumentDetail,
  createMarkdownDocument,
  uploadDocumentFile,
  updateDocument,
  setDocumentStatus,
  deleteDocument,
  downloadCategoryImportTemplate,
  importByCategories,
  listAliases,
  createAlias,
  deleteAlias,
  searchKnowledge,
}
