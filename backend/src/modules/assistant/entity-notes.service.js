'use strict'

/**
 * 全公司共享往来对象习惯备注（ai_entity_notes）CRUD Service。
 * 安全边界：
 * 1. 按对象类型（customer / supplier / product）校验对应查看权限（customer.view / supplier.view / product.view），无权不可见；
 * 2. 所有备注正文入库前强制脱敏（过滤口令/Bearer/Token/手机号/邮箱）；
 * 3. 自动提取常见结构化提示（首选承运商、避用承运商、满额包邮门槛、起订量等）供人工做单巡检引擎零延迟使用。
 */

const AppError = require('../../utils/AppError')
const { safeJsonParse } = require('../../utils/safeJsonParse')
const { redactSensitiveText } = require('./memory-feedback.service')
const { sharedText, sharedStructure } = require('./shared-text')
const { extractStructuredHints } = require('./order-habit-rules')

const VALID_ENTITY_TYPES = new Set(['customer', 'supplier', 'product'])
const VALID_CATEGORIES = new Set([
  'shipping_pref', 'product_pref', 'billing_pref',
  'moq_leadtime', 'pricing_terms', 'delivery_pref', 'general',
])

const ENTITY_VIEW_PERM = {
  customer: 'customer.view',
  supplier: 'supplier.view',
  product: 'product.view',
}

const ENTITY_MANAGE_PERM = {
  customer: 'customer.update',
  supplier: 'supplier.update',
  product: 'product.update',
}

function getPool() {
  return require('../../config/db').pool
}

function hasEntityPermission(actor, entityType) {
  if (actor?.isSuper) return true
  const req = ENTITY_VIEW_PERM[entityType]
  return Boolean(req && Array.isArray(actor?.permissions) && actor.permissions.includes(req))
}

function hasEntityWritePermission(actor, entityType) {
  if (actor?.isSuper) return true
  if (!Array.isArray(actor?.permissions)) return false
  if (actor.permissions.includes('knowledge.manage')) return true
  const req = ENTITY_MANAGE_PERM[entityType]
  return Boolean(req && actor.permissions.includes(req))
}

async function resolveEntityMeta(entityType, entityId) {
  const id = Number(entityId)
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new AppError('对象编号无效', 400, 'INVALID_ENTITY_ID')
  }
  const pool = getPool()
  let rows
  if (entityType === 'customer') {
    ;[rows] = await pool.query('SELECT id, name FROM sale_customers WHERE id = ? AND deleted_at IS NULL LIMIT 1', [id])
  } else if (entityType === 'supplier') {
    ;[rows] = await pool.query('SELECT id, name FROM supply_suppliers WHERE id = ? AND deleted_at IS NULL LIMIT 1', [id])
  } else if (entityType === 'product') {
    ;[rows] = await pool.query('SELECT id, name FROM product_items WHERE id = ? AND deleted_at IS NULL LIMIT 1', [id])
  } else {
    throw new AppError('不支持的对象类型', 400, 'INVALID_ENTITY_TYPE')
  }
  if (!rows.length) throw new AppError('对应客户/供应商/商品不存在或已删除', 404, 'ENTITY_NOT_FOUND')
  return { id: Number(rows[0].id), name: String(rows[0].name || '') }
}

function formatNoteRow(row) {
  return {
    id: Number(row.id),
    entityType: row.entity_type,
    entityId: Number(row.entity_id),
    entityName: row.entity_name || '',
    category: row.category,
    content: sharedText(row.content),
    structuredValue: sharedStructure(typeof row.structured_value_json === 'object'
      ? row.structured_value_json
      : safeJsonParse(row.structured_value_json, 'ai_entity_notes'), row.content),
    source: row.source,
    isActive: Number(row.is_active) === 1,
    createdBy: Number(row.created_by),
    createdByName: row.created_by_name || '',
    updatedBy: row.updated_by != null ? Number(row.updated_by) : null,
    updatedByName: row.updated_by_name || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

async function listEntityNotes({ entityType, entityId, keyword, includeDisabled = true } = {}, actor) {
  const allowedTypes = [...VALID_ENTITY_TYPES].filter(t => hasEntityPermission(actor, t))
  if (entityType) {
    if (!VALID_ENTITY_TYPES.has(entityType)) throw new AppError('无效的对象类型', 400, 'INVALID_ENTITY_TYPE')
    if (!allowedTypes.includes(entityType)) throw new AppError('当前账号无权查看该类型的往来习惯', 403, 'FORBIDDEN')
  }
  if (!allowedTypes.length) return []

  const clauses = ['deleted_at IS NULL']
  const params = []
  if (entityType) {
    clauses.push('entity_type = ?')
    params.push(entityType)
  } else {
    clauses.push(`entity_type IN (${allowedTypes.map(() => '?').join(',')})`)
    params.push(...allowedTypes)
  }
  if (entityId != null && entityId !== '') {
    const id = Number(entityId)
    if (!Number.isSafeInteger(id) || id <= 0) throw new AppError('对象编号无效', 400, 'INVALID_ENTITY_ID')
    clauses.push('entity_id = ?')
    params.push(id)
  }
  if (!includeDisabled) {
    clauses.push('is_active = 1')
  }
  const kw = String(keyword || '').trim()
  if (kw) {
    clauses.push('(entity_name LIKE ? OR content LIKE ?)')
    params.push(`%${kw}%`, `%${kw}%`)
  }

  const [rows] = await getPool().query(
    `SELECT id, entity_type, entity_id, entity_name, category, content, structured_value_json,
            source, is_active, created_by, created_by_name, updated_by, updated_by_name, created_at, updated_at
       FROM ai_entity_notes
      WHERE ${clauses.join(' AND ')}
      ORDER BY is_active DESC, updated_at DESC, id DESC
      LIMIT 200`,
    params,
  )
  return rows.map(formatNoteRow)
}

async function createEntityNote({ entityType, entityId, category = 'general', content, structuredValue = null, source = 'manual' } = {}, actor) {
  if (!VALID_ENTITY_TYPES.has(entityType)) throw new AppError('对象类型仅支持 customer / supplier / product', 400, 'INVALID_ENTITY_TYPE')
  if (!hasEntityWritePermission(actor, entityType)) throw new AppError('当前账号无权维护该类型的往来习惯', 403, 'FORBIDDEN')

  const cleanContent = redactSensitiveText(content, 500)
  if (!cleanContent || cleanContent.startsWith('[已过滤')) {
    throw new AppError('备注内容为空或包含敏感凭据，未保存', 400, 'AI_ENTITY_NOTE_INVALID')
  }
  const cleanCategory = VALID_CATEGORIES.has(category) ? category : 'general'
  const cleanSource = ['explicit', 'manual'].includes(source) ? source : 'manual'
  const meta = await resolveEntityMeta(entityType, entityId)
  const extracted = extractStructuredHints(cleanContent)
  const mergedStructured = structuredValue && typeof structuredValue === 'object'
    ? { ...(extracted || {}), ...structuredValue }
    : extracted

  const [res] = await getPool().query(
    `INSERT INTO ai_entity_notes
       (entity_type, entity_id, entity_name, category, content, structured_value_json, source, is_active, created_by, created_by_name)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    [
      entityType,
      meta.id,
      meta.name,
      cleanCategory,
      cleanContent,
      mergedStructured ? JSON.stringify(mergedStructured) : null,
      cleanSource,
      actor.id,
      actor.name || '',
    ],
  )
  const [[row]] = await getPool().query('SELECT * FROM ai_entity_notes WHERE id = ? LIMIT 1', [res.insertId])
  try { require('./order-check.service').invalidateOrderCheckCache(entityType, meta.id) } catch { /* 忽略测试环境 */ }
  return formatNoteRow(row)
}

async function updateEntityNote(id, { content, category, isActive } = {}, actor) {
  const pool = getPool()
  const [[existing]] = await pool.query('SELECT * FROM ai_entity_notes WHERE id = ? AND deleted_at IS NULL LIMIT 1', [id])
  if (!existing) throw new AppError('该往来习惯备注不存在', 404, 'NOT_FOUND')
  if (!hasEntityWritePermission(actor, existing.entity_type)) throw new AppError('当前账号无权修改该往来习惯', 403, 'FORBIDDEN')

  const nextContent = content !== undefined ? redactSensitiveText(content, 500) : existing.content
  if (!nextContent || nextContent.startsWith('[已过滤')) {
    throw new AppError('备注内容为空或包含敏感凭据', 400, 'AI_ENTITY_NOTE_INVALID')
  }
  const nextCategory = category !== undefined && VALID_CATEGORIES.has(category) ? category : existing.category
  const nextActive = isActive !== undefined ? (isActive ? 1 : 0) : Number(existing.is_active)
  const nextStructured = content !== undefined
    ? extractStructuredHints(nextContent)
    : (typeof existing.structured_value_json === 'object' ? existing.structured_value_json : safeJsonParse(existing.structured_value_json, 'ai_entity_notes'))

  await pool.query(
    `UPDATE ai_entity_notes
        SET category = ?, content = ?, structured_value_json = ?, is_active = ?, updated_by = ?, updated_by_name = ?
      WHERE id = ?`,
    [nextCategory, nextContent, nextStructured ? JSON.stringify(nextStructured) : null, nextActive, actor.id, actor.name || '', id],
  )
  const [[updated]] = await pool.query('SELECT * FROM ai_entity_notes WHERE id = ? LIMIT 1', [id])
  try { require('./order-check.service').invalidateOrderCheckCache(existing.entity_type, existing.entity_id) } catch { /* 忽略测试环境 */ }
  return formatNoteRow(updated)
}

async function deleteEntityNote(id, actor) {
  const pool = getPool()
  const [[existing]] = await pool.query('SELECT id, entity_type, entity_id FROM ai_entity_notes WHERE id = ? AND deleted_at IS NULL LIMIT 1', [id])
  if (!existing) throw new AppError('该往来习惯备注不存在', 404, 'NOT_FOUND')
  if (!hasEntityWritePermission(actor, existing.entity_type)) throw new AppError('当前账号无权删除该往来习惯', 403, 'FORBIDDEN')
  await pool.query('UPDATE ai_entity_notes SET deleted_at = NOW(), updated_by = ?, updated_by_name = ? WHERE id = ?', [actor.id, actor.name || '', id])
  try { require('./order-check.service').invalidateOrderCheckCache(existing.entity_type, existing.entity_id) } catch { /* 忽略测试环境 */ }
  return { id: Number(id) }
}

module.exports = {
  listEntityNotes,
  createEntityNote,
  updateEntityNote,
  deleteEntityNote,
  extractStructuredHints,
}
