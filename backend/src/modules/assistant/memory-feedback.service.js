'use strict'

/**
 * 小满长期记忆（用户级操作习惯）、单轮反馈（赞/踩纠错）与分级经验库 Service。
 * 安全边界：
 * 1. ai_user_memories 严格按 req.user.userId 隔离，单用户最多 50 条有效记忆；
 * 2. default_warehouse 记忆每次写入与读取均与当前 req.user.warehouseIds 取交集校验，绝不越仓；
 * 3. 反馈正文入库前强制脱敏（过滤口令/Bearer/长 Token/手机号/邮箱）；
 * 4. 个人级经验仅对本人可见生效，全局经验须由具备 knowledge.manage 权限的管理员审核采纳。
 */

const AppError = require('../../utils/AppError')
const { safeJsonParse } = require('../../utils/safeJsonParse')

const VALID_MEMORY_CATEGORIES = new Set([
  'default_warehouse', 'customer_alias', 'product_alias', 'output_style', 'workflow_habit',
])
const VALID_ISSUE_TYPES = new Set([
  'wrong_intent', 'wrong_product', 'wrong_rule', 'wrong_tone', 'missing_knowledge', 'other',
])
const MAX_ACTIVE_MEMORIES_PER_USER = 50

function getPool() {
  return require('../../config/db').pool
}

/** 过滤口令、Token、手机号、邮箱，避免敏感凭据进入反馈或经验表 */
function redactSensitiveText(raw, maxLen = 1000) {
  const s = String(raw || '').trim()
  if (!s) return ''
  if (/(?:password|passwd|口令|密码|api[_-]?key|secret|bearer\s+[a-z0-9._-]{10,}|sk-[a-z0-9]{12,})/i.test(s)) {
    return '[已过滤含疑似凭据或口令的文本]'
  }
  return s
    .replace(/\b1[3-9]\d{9}\b/g, '1**********')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[已遮盖邮箱]')
    .slice(0, maxLen)
}

function isWarehouseInScope(warehouseId, scopeWarehouseIds) {
  if (scopeWarehouseIds === null || scopeWarehouseIds === undefined) return true
  if (!Array.isArray(scopeWarehouseIds)) return false
  return scopeWarehouseIds.map(Number).includes(Number(warehouseId))
}

function parseJsonObject(val) {
  if (!val) return null
  if (typeof val === 'object') return val
  return safeJsonParse(val, 'ai.json') || null
}

function formatMemoryRow(row, scopeWarehouseIds = null) {
  const structured = parseJsonObject(row.structured_value_json)
  const warehouseId = row.category === 'default_warehouse' && structured?.warehouseId != null
    ? Number(structured.warehouseId)
    : null
  const outOfScope = warehouseId != null && !isWarehouseInScope(warehouseId, scopeWarehouseIds)
  return {
    id: Number(row.id),
    memoryKey: row.memory_key,
    category: row.category,
    content: row.content,
    structuredValue: structured,
    source: row.source,
    isActive: Number(row.is_active) === 1,
    outOfScope,
    hitCount: Number(row.hit_count || 0),
    lastUsedAt: row.last_used_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

// ─── 1. 用户长期记忆（严格本人隔离） ────────────────────────────────────────────

async function listUserMemories(userId, scopeWarehouseIds = null) {
  const [rows] = await getPool().query(
    `SELECT id, memory_key, category, content, structured_value_json, source,
            is_active, hit_count, last_used_at, created_at, updated_at
       FROM ai_user_memories
      WHERE user_id = ? AND deleted_at IS NULL
      ORDER BY is_active DESC, updated_at DESC, id DESC
      LIMIT 100`,
    [userId],
  )
  return rows.map(r => formatMemoryRow(r, scopeWarehouseIds))
}

async function saveUserMemory(userId, scopeWarehouseIds, { memoryKey, category = 'workflow_habit', content, structuredValue = null, source = 'manual' }) {
  const cleanCategory = VALID_MEMORY_CATEGORIES.has(category) ? category : 'workflow_habit'
  const cleanContent = redactSensitiveText(content, 400)
  if (!cleanContent || cleanContent.startsWith('[已过滤')) {
    throw new AppError('习惯内容为空或包含敏感凭据，未保存', 400, 'AI_MEMORY_INVALID')
  }
  if (cleanCategory === 'default_warehouse' && structuredValue?.warehouseId != null) {
    if (!isWarehouseInScope(structuredValue.warehouseId, scopeWarehouseIds)) {
      throw new AppError('所选默认仓库不在你当前的授权仓库范围内，不能设为默认仓', 403, 'WAREHOUSE_SCOPE_DENIED')
    }
  }
  const cleanKey = String(memoryKey || `${cleanCategory}:${cleanContent.slice(0, 32)}`).trim().slice(0, 100)
  const cleanSource = ['explicit', 'manual', 'suggested'].includes(source) ? source : 'manual'

  const pool = getPool()
  const [[countRow]] = await pool.query(
    'SELECT COUNT(*) AS cnt FROM ai_user_memories WHERE user_id = ? AND deleted_at IS NULL AND is_active = 1 AND memory_key <> ?',
    [userId, cleanKey],
  )
  if (Number(countRow?.cnt || 0) >= MAX_ACTIVE_MEMORIES_PER_USER) {
    throw new AppError(`个人习惯记忆最多保留 ${MAX_ACTIVE_MEMORIES_PER_USER} 条，请先清理不常用的记录`, 400, 'AI_MEMORY_LIMIT')
  }

  await pool.query(
    `INSERT INTO ai_user_memories
       (user_id, memory_key, category, content, structured_value_json, source, is_active, deleted_at)
     VALUES (?, ?, ?, ?, ?, ?, 1, NULL)
     ON DUPLICATE KEY UPDATE
       category = VALUES(category),
       content = VALUES(content),
       structured_value_json = VALUES(structured_value_json),
       source = VALUES(source),
       is_active = 1,
       deleted_at = NULL,
       updated_at = CURRENT_TIMESTAMP`,
    [userId, cleanKey, cleanCategory, cleanContent, structuredValue ? JSON.stringify(structuredValue) : null, cleanSource],
  )

  const [[saved]] = await pool.query(
    'SELECT * FROM ai_user_memories WHERE user_id = ? AND memory_key = ?',
    [userId, cleanKey],
  )
  return formatMemoryRow(saved, scopeWarehouseIds)
}

async function updateUserMemory(userId, scopeWarehouseIds, id, { content, category, structuredValue, isActive }) {
  const pool = getPool()
  const [[existing]] = await pool.query(
    'SELECT * FROM ai_user_memories WHERE id = ? AND user_id = ? AND deleted_at IS NULL',
    [id, userId],
  )
  if (!existing) throw new AppError('习惯记忆不存在或无权修改', 404, 'AI_MEMORY_NOT_FOUND')

  const nextCategory = category && VALID_MEMORY_CATEGORIES.has(category) ? category : existing.category
  const nextContent = content != null ? redactSensitiveText(content, 400) : existing.content
  if (!nextContent || nextContent.startsWith('[已过滤')) {
    throw new AppError('习惯内容无效或包含敏感凭据', 400, 'AI_MEMORY_INVALID')
  }
  const nextStructured = structuredValue !== undefined ? structuredValue : parseJsonObject(existing.structured_value_json)
  if (nextCategory === 'default_warehouse' && nextStructured?.warehouseId != null) {
    if (!isWarehouseInScope(nextStructured.warehouseId, scopeWarehouseIds)) {
      throw new AppError('所选默认仓库不在当前授权范围内', 403, 'WAREHOUSE_SCOPE_DENIED')
    }
  }
  const nextActive = isActive !== undefined ? (isActive ? 1 : 0) : existing.is_active

  await pool.query(
    `UPDATE ai_user_memories
        SET category = ?, content = ?, structured_value_json = ?, is_active = ?
      WHERE id = ? AND user_id = ?`,
    [nextCategory, nextContent, nextStructured ? JSON.stringify(nextStructured) : null, nextActive, id, userId],
  )
  const [[updated]] = await pool.query('SELECT * FROM ai_user_memories WHERE id = ? AND user_id = ?', [id, userId])
  return formatMemoryRow(updated, scopeWarehouseIds)
}

async function deleteUserMemory(userId, id) {
  const [res] = await getPool().query(
    'UPDATE ai_user_memories SET deleted_at = NOW(), is_active = 0 WHERE id = ? AND user_id = ? AND deleted_at IS NULL',
    [id, userId],
  )
  if (!res.affectedRows) throw new AppError('习惯记忆不存在或无权删除', 404, 'AI_MEMORY_NOT_FOUND')
  return { id }
}

// ─── 2. 单轮对话反馈与分级经验库 ────────────────────────────────────────────────

function extractKeywordsFromText(text) {
  const cleaned = String(text || '')
    .replace(/[？?！!。，,；;：:（）()【】[\]「」"'/\\]+/g, ' ')
    .trim()
  const tokens = cleaned.split(/\s+/).filter(t => t.length >= 2)
  return [...new Set(tokens)].slice(0, 8).join(' ')
}

async function submitFeedback(operator, {
  conversationId = null,
  taskId = null,
  turnSeq = null,
  rating,
  issueType = null,
  userQuery = '',
  assistantReplyExcerpt = '',
  correctionNote = '',
  createPersonalRule = false,
}) {
  if (!['up', 'down'].includes(rating)) {
    throw new AppError('反馈类型仅支持 up 或 down', 400, 'AI_FEEDBACK_RATING_INVALID')
  }
  const cleanIssue = issueType && VALID_ISSUE_TYPES.has(issueType) ? issueType : (rating === 'down' ? 'other' : null)
  const safeQuery = redactSensitiveText(userQuery, 1000)
  const safeReply = redactSensitiveText(assistantReplyExcerpt, 1000)
  const safeNote = redactSensitiveText(correctionNote, 1000)
  const initialStatus = rating === 'up' ? 'adopted' : 'pending'

  const pool = getPool()
  const [res] = await pool.query(
    `INSERT INTO ai_conversation_feedback
       (user_id, user_name, conversation_id, task_id, turn_seq, rating, issue_type,
        user_query, assistant_reply_excerpt, correction_note, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      operator.id, operator.name || '', conversationId || null, taskId || null,
      turnSeq != null ? Number(turnSeq) : null, rating, cleanIssue,
      safeQuery, safeReply, safeNote || null, initialStatus,
    ],
  )
  const feedbackId = res.insertId
  let personalRuleId = null

  if (rating === 'down' && createPersonalRule && safeNote && !safeNote.startsWith('[已过滤')) {
    const triggerKeywords = extractKeywordsFromText(`${safeQuery} ${safeNote}`)
    const [ruleRes] = await pool.query(
      `INSERT INTO ai_experience_rules
         (scope, owner_user_id, scenario_tag, trigger_keywords, lesson_content, source_feedback_id, status)
       VALUES ('personal', ?, ?, ?, ?, ?, 'active')`,
      [operator.id, cleanIssue || 'general', triggerKeywords.slice(0, 300), safeNote.slice(0, 800), feedbackId],
    )
    personalRuleId = ruleRes.insertId
  }

  return { id: feedbackId, personalRuleId }
}

async function listFeedbackQueue({ status = 'pending', rating = 'down', limit = 50 } = {}) {
  const where = []
  const params = []
  if (status && ['pending', 'adopted', 'dismissed'].includes(status)) {
    where.push('status = ?')
    params.push(status)
  }
  if (rating && ['up', 'down'].includes(rating)) {
    where.push('rating = ?')
    params.push(rating)
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''
  const [rows] = await getPool().query(
    `SELECT * FROM ai_conversation_feedback ${whereSql} ORDER BY id DESC LIMIT ?`,
    [...params, Math.min(100, Math.max(1, Number(limit) || 50))],
  )
  return rows.map(r => ({
    id: Number(r.id),
    userId: Number(r.user_id),
    userName: r.user_name || '',
    conversationId: r.conversation_id || null,
    taskId: r.task_id || null,
    rating: r.rating,
    issueType: r.issue_type || null,
    userQuery: r.user_query || '',
    assistantReplyExcerpt: r.assistant_reply_excerpt || '',
    correctionNote: r.correction_note || '',
    status: r.status,
    reviewedByName: r.reviewed_by_name || null,
    reviewedAt: r.reviewed_at || null,
    createdAt: r.created_at,
  }))
}

async function reviewFeedback(feedbackId, { action, lessonContent, triggerKeywords, scenarioTag = 'general' }, reviewer) {
  if (!['adopt_global', 'dismiss'].includes(action)) {
    throw new AppError('审核动作仅支持 adopt_global 或 dismiss', 400)
  }
  const conn = await getPool().getConnection()
  try {
    await conn.beginTransaction()
    const [[fb]] = await conn.query('SELECT * FROM ai_conversation_feedback WHERE id = ? FOR UPDATE', [feedbackId])
    if (!fb) throw new AppError('反馈记录不存在', 404)
    if (fb.status !== 'pending') {
      throw new AppError('该反馈已审核处理，请勿重复操作', 409, 'FEEDBACK_ALREADY_REVIEWED')
    }

    let createdRuleId = null
    if (action === 'adopt_global') {
      const lesson = redactSensitiveText(lessonContent || fb.correction_note, 800)
      if (!lesson || lesson.startsWith('[已过滤')) {
        throw new AppError('请填写清晰的全局经验说明后再采纳', 400)
      }
      const keywords = String(triggerKeywords || extractKeywordsFromText(`${fb.user_query} ${lesson}`)).slice(0, 300)
      const [r] = await conn.query(
        `INSERT INTO ai_experience_rules
           (scope, owner_user_id, scenario_tag, trigger_keywords, lesson_content, source_feedback_id, status, approved_by, approved_by_name)
         VALUES ('global', NULL, ?, ?, ?, ?, 'active', ?, ?)`,
        [String(scenarioTag || fb.issue_type || 'general').slice(0, 40), keywords, lesson, feedbackId, reviewer.id || null, reviewer.name || ''],
      )
      createdRuleId = r.insertId
    }

    const nextStatus = action === 'adopt_global' ? 'adopted' : 'dismissed'
    await conn.query(
      `UPDATE ai_conversation_feedback
          SET status = ?, reviewed_by = ?, reviewed_by_name = ?, reviewed_at = NOW()
        WHERE id = ?`,
      [nextStatus, reviewer.id || null, reviewer.name || '', feedbackId],
    )
    await conn.commit()
    return { feedbackId, status: nextStatus, ruleId: createdRuleId }
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

async function listExperiences(userId, { includeGlobal = false } = {}) {
  const where = includeGlobal
    ? "deleted_at IS NULL AND (scope = 'global' OR (scope = 'personal' AND owner_user_id = ?))"
    : "deleted_at IS NULL AND scope = 'personal' AND owner_user_id = ?"
  const [rows] = await getPool().query(
    `SELECT * FROM ai_experience_rules WHERE ${where} ORDER BY scope ASC, id DESC LIMIT 150`,
    [userId],
  )
  return rows.map(r => ({
    id: Number(r.id),
    scope: r.scope,
    ownerUserId: r.owner_user_id != null ? Number(r.owner_user_id) : null,
    scenarioTag: r.scenario_tag,
    triggerKeywords: r.trigger_keywords || '',
    lessonContent: r.lesson_content,
    sourceFeedbackId: r.source_feedback_id != null ? Number(r.source_feedback_id) : null,
    status: r.status,
    approvedByName: r.approved_by_name || null,
    hitCount: Number(r.hit_count || 0),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }))
}

async function createGlobalExperience({ scenarioTag = 'general', triggerKeywords = '', lessonContent }, reviewer) {
  const lesson = redactSensitiveText(lessonContent, 800)
  if (!lesson || lesson.startsWith('[已过滤')) throw new AppError('请填写有效的经验规则说明', 400)
  const keywords = String(triggerKeywords || extractKeywordsFromText(lesson)).slice(0, 300)
  const [res] = await getPool().query(
    `INSERT INTO ai_experience_rules
       (scope, owner_user_id, scenario_tag, trigger_keywords, lesson_content, status, approved_by, approved_by_name)
     VALUES ('global', NULL, ?, ?, ?, 'active', ?, ?)`,
    [String(scenarioTag || 'general').slice(0, 40), keywords, lesson, reviewer.id || null, reviewer.name || ''],
  )
  return { id: res.insertId }
}

async function setExperienceStatus(id, status, actor, canManageGlobal) {
  if (!['active', 'disabled'].includes(status)) throw new AppError('状态值无效', 400)
  const pool = getPool()
  const [[rule]] = await pool.query('SELECT * FROM ai_experience_rules WHERE id = ? AND deleted_at IS NULL', [id])
  if (!rule) throw new AppError('经验规则不存在', 404)
  if (rule.scope === 'global' && !canManageGlobal) throw new AppError('仅知识库管理员可修改全局经验', 403)
  if (rule.scope === 'personal' && Number(rule.owner_user_id) !== Number(actor.id)) throw new AppError('只能修改本人个人经验', 403)
  await pool.query('UPDATE ai_experience_rules SET status = ? WHERE id = ?', [status, id])
  return { id, status }
}

async function deleteExperience(id, actor, canManageGlobal) {
  const pool = getPool()
  const [[rule]] = await pool.query('SELECT * FROM ai_experience_rules WHERE id = ? AND deleted_at IS NULL', [id])
  if (!rule) throw new AppError('经验规则不存在', 404)
  if (rule.scope === 'global' && !canManageGlobal) throw new AppError('仅知识库管理员可删除全局经验', 403)
  if (rule.scope === 'personal' && Number(rule.owner_user_id) !== Number(actor.id)) throw new AppError('只能删除本人个人经验', 403)
  await pool.query("UPDATE ai_experience_rules SET deleted_at = NOW(), status = 'disabled' WHERE id = ?", [id])
  return { id }
}

// ─── 3. 运行时上下文召回（记忆 + Top-3 相关经验，供小满 planner 注入） ─────────────

function scoreExperienceMatch(rule, queryText) {
  const q = String(queryText || '').toLowerCase()
  if (!q) return rule.scope === 'personal' ? 1 : 0.5
  const keywords = String(rule.trigger_keywords || '')
    .split(/[\s,，、;；]+/)
    .map(s => s.trim().toLowerCase())
    .filter(s => s.length >= 2)
  let score = 0
  for (const kw of keywords) {
    if (q.includes(kw)) score += 3
  }
  const lessonTokens = extractKeywordsFromText(rule.lesson_content).toLowerCase().split(/\s+/).filter(Boolean)
  for (const tk of lessonTokens.slice(0, 6)) {
    if (q.includes(tk)) score += 1
  }
  if (score > 0 && rule.scope === 'personal') score += 0.5
  return score
}

async function loadPromptContextForActor(userId, scopeWarehouseIds, queryText = '') {
  const memories = await listUserMemories(userId, scopeWarehouseIds)
  // 仅返回启用且未越仓的个人记忆；同时提供结构化对象数组供 Agent 自动应用默认仓与简称
  const structuredMemories = memories
    .filter(m => m.isActive && !m.outOfScope)
    .slice(0, 12)
  const activeMemories = structuredMemories
    .map(m => `[${m.category}] ${m.content}`)

  const [expRows] = await getPool().query(
    `SELECT id, scope, scenario_tag, trigger_keywords, lesson_content
       FROM ai_experience_rules
      WHERE deleted_at IS NULL AND status = 'active'
        AND (scope = 'global' OR (scope = 'personal' AND owner_user_id = ?))
      ORDER BY id DESC
      LIMIT 120`,
    [userId],
  )
  const ranked = expRows
    .map(r => ({ rule: r, score: scoreExperienceMatch(r, queryText) }))
    .filter(item => item.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)

  const experienceItems = ranked.map(({ rule }) =>
    `[${rule.scope === 'global' ? '公司经验' : '个人经验'}] ${rule.lesson_content}`,
  )

  return { memoryItems: activeMemories, structuredMemories, experienceItems }
}

module.exports = {
  redactSensitiveText,
  isWarehouseInScope,
  scoreExperienceMatch,
  listUserMemories,
  saveUserMemory,
  updateUserMemory,
  deleteUserMemory,
  submitFeedback,
  listFeedbackQueue,
  reviewFeedback,
  listExperiences,
  createGlobalExperience,
  setExperienceStatus,
  deleteExperience,
  loadPromptContextForActor,
}
