'use strict'

const { randomUUID } = require('node:crypto')
const { pool } = require('../../config/db')
const AppError = require('../../utils/AppError')
const { withTransaction } = require('../../utils/tx')
const logger = require('../../utils/logger')
const { LEGACY_OR_RESULT_UNKNOWN_SQL, ALIASED_PROTECTED_PROPOSAL_SQL } = require('./proposal-status-sql')

function parseJson(value, fallback = null) {
  if (value == null) return fallback
  if (typeof value === 'object') return value
  try { return JSON.parse(value) } catch { return fallback }
}

function toJsonParam(value) {
  if (value === undefined || value === null) return null
  return JSON.stringify(value)
}

function formatDateTime(value) {
  if (!value) return null
  if (value instanceof Date) return value.toISOString()
  return String(value)
}

function toMysqlDateTime(value) {
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) return null
  const pad = n => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

// 只在读取待审批会话时补看执行中卡片。调度继续使用会话行锁内的原始状态。
const ACTIVE_EXECUTION_SQL = `CASE WHEN s.status = 'awaiting_approval' THEN EXISTS (
  SELECT 1 FROM ai_action_proposals p
   WHERE p.session_id = s.id AND p.user_id = s.user_id
     AND p.status IN ('confirmed', 'executing', 'verifying')
) ELSE 0 END AS has_active_execution`

function mapSession(row) {
  if (!row) return null
  return {
    id: row.id,
    userId: Number(row.user_id),
    title: row.title || '新对话',
    status: row.status === 'awaiting_approval' && Number(row.pending_proposals) === 0 && Number(row.has_active_execution) === 0
      ? 'idle' : row.status || 'idle',
    summaryText: row.summary_text || null,
    summaryThroughSeq: Number(row.summary_through_seq || 0),
    activeContext: parseJson(row.active_context_json, null),
    unlockedTools: parseJson(row.unlocked_tools_json, []),
    totalInputTokens: Number(row.total_input_tokens || 0),
    totalOutputTokens: Number(row.total_output_tokens || 0),
    pendingProposals: row.pending_proposals != null ? Number(row.pending_proposals) : undefined,
    lastMessageAt: formatDateTime(row.last_message_at),
    createdAt: formatDateTime(row.created_at),
    updatedAt: formatDateTime(row.updated_at),
  }
}

function mapMessage(row) {
  if (!row) return null
  return {
    id: Number(row.id),
    sessionId: row.session_id,
    userId: Number(row.user_id),
    seq: Number(row.seq),
    role: row.role,
    content: row.content ?? '',
    reasoningContent: row.reasoning_content ?? null,
    toolCalls: parseJson(row.tool_calls_json, null),
    toolCallId: row.tool_call_id || null,
    toolName: row.tool_name || null,
    uiBlocks: parseJson(row.ui_blocks_json, []),
    metadata: parseJson(row.metadata_json, null),
    createdAt: formatDateTime(row.created_at),
  }
}

function mapProposal(row) {
  if (!row) return null
  return {
    id: row.id,
    sessionId: row.session_id,
    messageId: row.message_id != null ? Number(row.message_id) : null,
    toolCallId: row.tool_call_id || null,
    userId: Number(row.user_id),
    toolName: row.tool_name,
    riskTier: row.risk_tier || 'R2',
    requestKey: row.request_key,
    idempotencyAction: row.idempotency_action || null,
    status: row.status,
    revision: Number(row.revision || 1),
    args: parseJson(row.args_json, {}),
    preview: parseJson(row.preview_json, {}),
    exportModel: parseJson(row.export_model_json, null),
    preflightHash: row.preflight_hash,
    warehouseIdsSnapshot: parseJson(row.warehouse_ids_snapshot_json, []),
    expiresAt: formatDateTime(row.expires_at),
    result: parseJson(row.result_json, null),
    verification: parseJson(row.verification_json, null),
    error: parseJson(row.error_json, null),
    createdAt: formatDateTime(row.created_at),
    updatedAt: formatDateTime(row.updated_at),
  }
}

function createMysqlSessionStore(dbPool = pool, heldSession = null) {
  const transact = fn => withTransaction(fn, { pool: dbPool, conn: heldSession?.conn })

  return {
    // 只供短暂的会话判断和同连接落库。模型调用、预检和业务请求一律在回调外。
    async withSessionRunLock(sessionId, userId, handler) {
      return transact(async conn => {
        const [rows] = await conn.query(
          `SELECT id, status, TIMESTAMPDIFF(SECOND, updated_at, NOW()) AS quiet_seconds
             FROM ai_sessions WHERE id = ? AND user_id = ? AND deleted_at IS NULL FOR UPDATE`,
          [sessionId, Number(userId)],
        )
        const row = rows[0]
        if (!row) throw new AppError('对话不存在或无权访问', 404, 'SESSION_NOT_FOUND')
        const locked = createMysqlSessionStore(conn, { conn, sessionId, userId: Number(userId) })
        return handler(locked, { status: row.status, quietSeconds: Number(row.quiet_seconds) })
      })
    },

    async createSession({ userId, title = '新对话', activeContext = null }) {
      const id = randomUUID()
      const safeTitle = String(title || '新对话').trim().slice(0, 160) || '新对话'
      await dbPool.query(
        `INSERT INTO ai_sessions (id, user_id, title, status, active_context_json, unlocked_tools_json, last_message_at)
         VALUES (?, ?, ?, 'idle', ?, '[]', NOW())`,
        [id, Number(userId), safeTitle, toJsonParam(activeContext)],
      )
      return this.getSession(id, userId)
    },

    async getSession(sessionId, userId) {
      const [rows] = await dbPool.query(
        `SELECT s.*,
                (SELECT COUNT(*) FROM ai_action_proposals p
                  WHERE p.session_id = s.id AND p.user_id = s.user_id
                    AND (p.status = 'pending_confirm' OR ${LEGACY_OR_RESULT_UNKNOWN_SQL})) AS pending_proposals,
                ${ACTIVE_EXECUTION_SQL}
           FROM ai_sessions s
          WHERE s.id = ? AND s.user_id = ? AND s.deleted_at IS NULL
          LIMIT 1`,
        [sessionId, Number(userId)],
      )
      return mapSession(rows[0])
    },

    async listSessions(userId, { keyword = '', limit = 40, offset = 0 } = {}) {
      const safeLimit = Math.min(Math.max(Number(limit) || 40, 1), 100)
      const safeOffset = Math.max(Number(offset) || 0, 0)
      const params = [Number(userId)]
      let keywordClause = ''
      if (keyword && String(keyword).trim()) {
        keywordClause = ' AND s.title LIKE ?'
        params.push(`%${String(keyword).trim().slice(0, 80)}%`)
      }
      params.push(safeLimit, safeOffset)
      const [rows] = await dbPool.query(
        `SELECT s.id, s.user_id, s.title, s.status, s.summary_through_seq,
                s.active_context_json, s.unlocked_tools_json,
                s.total_input_tokens, s.total_output_tokens,
                s.last_message_at, s.created_at, s.updated_at,
                (SELECT COUNT(*) FROM ai_action_proposals p
                  WHERE p.session_id = s.id AND p.user_id = s.user_id
                    AND (p.status = 'pending_confirm' OR ${LEGACY_OR_RESULT_UNKNOWN_SQL})) AS pending_proposals,
                ${ACTIVE_EXECUTION_SQL}
           FROM ai_sessions s
          WHERE s.user_id = ? AND s.deleted_at IS NULL${keywordClause}
          ORDER BY s.last_message_at DESC, s.created_at DESC
          LIMIT ? OFFSET ?`,
        params,
      )
      return rows.map(mapSession)
    },

    async updateSession(sessionId, userId, patch = {}) {
      const setClauses = []
      const params = []
      if (patch.title !== undefined) {
        // 自动标题只替换它所依据的旧标题。员工改名后仍累加本次实际用量。
        if (patch.expectedTitle === undefined) {
          setClauses.push('title = ?')
        } else {
          setClauses.push('title = IF(CAST(title AS BINARY) = CAST(? AS BINARY), ?, title)')
          params.push(patch.expectedTitle)
        }
        params.push(String(patch.title || '新对话').trim().slice(0, 160) || '新对话')
      }
      if (patch.status !== undefined) {
        setClauses.push('status = ?')
        params.push(patch.status)
        if (patch.status === 'running') setClauses.push('updated_at = NOW()')
      }
      if (patch.summaryText !== undefined) {
        setClauses.push('summary_text = ?')
        params.push(patch.summaryText)
      }
      if (patch.summaryThroughSeq !== undefined) {
        setClauses.push('summary_through_seq = ?')
        params.push(Number(patch.summaryThroughSeq || 0))
      }
      if (patch.activeContext !== undefined) {
        setClauses.push('active_context_json = ?')
        params.push(toJsonParam(patch.activeContext))
      }
      if (patch.unlockedTools !== undefined) {
        setClauses.push('unlocked_tools_json = ?')
        params.push(toJsonParam(Array.isArray(patch.unlockedTools) ? [...new Set(patch.unlockedTools)] : []))
      }
      if (patch.addInputTokens) {
        setClauses.push('total_input_tokens = total_input_tokens + ?')
        params.push(Math.max(0, Math.round(Number(patch.addInputTokens) || 0)))
      }
      if (patch.addOutputTokens) {
        setClauses.push('total_output_tokens = total_output_tokens + ?')
        params.push(Math.max(0, Math.round(Number(patch.addOutputTokens) || 0)))
      }
      if (patch.touchLastMessage) {
        setClauses.push('last_message_at = NOW()')
      }
      if (!setClauses.length) return this.getSession(sessionId, userId)
      params.push(sessionId, Number(userId))
      await dbPool.query(
        `UPDATE ai_sessions SET ${setClauses.join(', ')} WHERE id = ? AND user_id = ? AND deleted_at IS NULL`,
        params,
      )
      return this.getSession(sessionId, userId)
    },

    async deleteSession(sessionId, userId) {
      const conn = await dbPool.getConnection()
      try {
        await conn.beginTransaction()
        // 统一锁顺序（R6）：先锁 ai_sessions 行，再锁该会话下的 ai_action_proposals，
        // 与 withProposalLock / appendMessage 保持同序，消除删会话与确认提案之间的竞态与死锁。
        const [sessionRows] = await conn.query(
          `SELECT id, deleted_at FROM ai_sessions WHERE id = ? AND user_id = ? FOR UPDATE`,
          [sessionId, Number(userId)],
        )
        if (!sessionRows.length || sessionRows[0].deleted_at != null) {
          throw new AppError('对话不存在', 404, 'SESSION_NOT_FOUND')
        }
        const [inFlight] = await conn.query(
          `SELECT p.id FROM ai_action_proposals p
            WHERE p.session_id = ? AND p.user_id = ?
              AND ${ALIASED_PROTECTED_PROPOSAL_SQL}
            ORDER BY p.id ASC
            FOR UPDATE`,
          [sessionId, Number(userId)],
        )
        if (inFlight.length) {
          throw new AppError('该对话仍有正在执行或结果待核的业务操作，暂不可删除', 409, 'SESSION_PROPOSAL_IN_FLIGHT')
        }
        await conn.query(
          `UPDATE ai_sessions SET deleted_at = NOW() WHERE id = ? AND user_id = ? AND deleted_at IS NULL`,
          [sessionId, Number(userId)],
        )
        await conn.query(
          `UPDATE ai_action_proposals SET status = 'rejected'
            WHERE session_id = ? AND user_id = ? AND status = 'pending_confirm'`,
          [sessionId, Number(userId)],
        )
        await conn.commit()
        return { id: sessionId, deleted: true }
      } catch (err) {
        await conn.rollback()
        throw err
      } finally {
        conn.release()
      }
    },

    async appendMessage(sessionId, userId, msg) {
      return transact(async conn => {
        if (!heldSession || heldSession.sessionId !== sessionId || heldSession.userId !== Number(userId)) {
          const [sessionRows] = await conn.query(
            `SELECT id FROM ai_sessions WHERE id = ? AND user_id = ? AND deleted_at IS NULL FOR UPDATE`,
            [sessionId, Number(userId)],
          )
          if (!sessionRows.length) throw new AppError('对话不存在', 404, 'SESSION_NOT_FOUND')
        }
        // 与插入共用会话行锁，避免并发回查重复回灌。不同轮次可复用 tool_call_id。
        if (msg.role === 'tool' && msg.toolCallId && msg.metadata?.proposalId) {
          const [existing] = await conn.query(
            `SELECT id FROM ai_session_messages
              WHERE session_id = ? AND user_id = ? AND role = 'tool' AND tool_call_id = ?
                AND JSON_UNQUOTE(JSON_EXTRACT(metadata_json, '$.proposalId')) = ?
              LIMIT 1`,
            [sessionId, Number(userId), msg.toolCallId, msg.metadata.proposalId],
          )
          if (existing.length) return null
        }
        const [seqRows] = await conn.query(
          `SELECT COALESCE(MAX(seq), 0) AS max_seq FROM ai_session_messages WHERE session_id = ?`,
          [sessionId],
        )
        const nextSeq = Number(seqRows[0]?.max_seq || 0) + 1
        const [ins] = await conn.query(
          `INSERT INTO ai_session_messages
            (session_id, user_id, seq, role, content, reasoning_content, tool_calls_json, tool_call_id, tool_name, ui_blocks_json, metadata_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            sessionId,
            Number(userId),
            nextSeq,
            msg.role,
            String(msg.content ?? ''),
            msg.reasoningContent ?? null,
            toJsonParam(msg.toolCalls ?? null),
            msg.toolCallId ?? null,
            msg.toolName ?? null,
            toJsonParam(msg.uiBlocks && msg.uiBlocks.length ? msg.uiBlocks : null),
            toJsonParam(msg.metadata ?? null),
          ],
        )
        await conn.query(
          `UPDATE ai_sessions SET last_message_at = NOW() WHERE id = ? AND user_id = ?`,
          [sessionId, Number(userId)],
        )
        // 复用同一事务连接回读刚插入的消息，避免 commit 后向连接池二次借连接在满池时死等/报错且触发无效回滚
        const [rows] = await conn.query(`SELECT * FROM ai_session_messages WHERE id = ?`, [ins.insertId])
        return mapMessage(rows[0])
      })
    },

    async listMessages(sessionId, userId, { afterSeq = 0, limit = 500 } = {}) {
      const safeLimit = Math.min(Math.max(Number(limit) || 500, 1), 1000)
      const [rows] = await dbPool.query(
        `SELECT * FROM ai_session_messages
          WHERE session_id = ? AND user_id = ? AND seq > ?
          ORDER BY seq ASC
          LIMIT ?`,
        [sessionId, Number(userId), Number(afterSeq || 0), safeLimit],
      )
      return rows.map(mapMessage)
    },

    async getLastMessageSeq(sessionId, userId) {
      const [rows] = await dbPool.query(
        `SELECT seq FROM ai_session_messages
          WHERE session_id = ? AND user_id = ?
          ORDER BY seq DESC LIMIT 1`,
        [sessionId, Number(userId)],
      )
      return Number(rows[0]?.seq ?? 0)
    },

    async getLatestUserMessage(sessionId, userId) {
      const [rows] = await dbPool.query(
        `SELECT id, content, JSON_UNQUOTE(JSON_EXTRACT(metadata_json, '$.modelId')) AS model_id FROM ai_session_messages
          WHERE session_id = ? AND user_id = ? AND role = 'user'
          ORDER BY seq DESC LIMIT 1`,
        [sessionId, Number(userId)],
      )
      return rows.length ? {
        id: Number(rows[0].id), content: rows[0].content,
        ...(rows[0].model_id ? { metadata: { modelId: rows[0].model_id } } : {}),
      } : null
    },

    async createProposal(data) {
      const id = data.id || randomUUID()
      const requestKey = data.requestKey || `prop-${id}`
      await dbPool.query(
        `INSERT INTO ai_action_proposals
          (id, session_id, message_id, tool_call_id, user_id, tool_name, risk_tier, request_key, idempotency_action,
           status, revision, args_json, preview_json, export_model_json, preflight_hash, warehouse_ids_snapshot_json, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_confirm', 1, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          data.sessionId,
          data.messageId ?? null,
          data.toolCallId ?? null,
          Number(data.userId),
          data.toolName,
          data.riskTier || 'R2',
          requestKey,
          data.idempotencyAction ?? null,
          toJsonParam(data.args ?? {}),
          toJsonParam(data.preview ?? {}),
          toJsonParam(data.exportModel ?? null),
          data.preflightHash,
          toJsonParam(data.warehouseIdsSnapshot ?? []),
          toMysqlDateTime(data.expiresAt),
        ],
      )
      return this.getProposal(id, data.userId)
    },

    async getProposal(proposalId, userId) {
      const [rows] = await dbPool.query(
        `SELECT * FROM ai_action_proposals WHERE id = ? AND user_id = ? LIMIT 1`,
        [proposalId, Number(userId)],
      )
      return mapProposal(rows[0])
    },

    async listSessionProposals(sessionId, userId, { pendingOnly = false } = {}) {
      const [rows] = await dbPool.query(
        `SELECT * FROM ai_action_proposals
          WHERE session_id = ? AND user_id = ?
            ${pendingOnly ? "AND status = 'pending_confirm'" : ''}
          ORDER BY created_at ASC`,
        [sessionId, Number(userId)],
      )
      return rows.map(mapProposal)
    },

    /**
     * 基于 MySQL 行锁（FOR UPDATE）的提案原子状态流转，天然多实例安全。
     * 统一锁顺序（R6）：先无锁解析所属 session_id，事务内先锁 ai_sessions 行再锁 ai_action_proposals，
     * 确保与 deleteSession 严格串行化且不产生交叉加锁死锁。
     */
    async withProposalLock(proposalId, userId, handler) {
      const [metaRows] = await dbPool.query(
        `SELECT session_id FROM ai_action_proposals WHERE id = ? AND user_id = ? LIMIT 1`,
        [proposalId, Number(userId)],
      )
      if (!metaRows.length) throw new AppError('待确认操作不存在或无权访问', 404, 'PROPOSAL_NOT_FOUND')
      const sessionId = metaRows[0].session_id

      return transact(async conn => {
        const [sessionRows] = await conn.query(
          `SELECT id, deleted_at FROM ai_sessions WHERE id = ? AND user_id = ? FOR UPDATE`,
          [sessionId, Number(userId)],
        )
        const sessionDeleted = !sessionRows.length || sessionRows[0].deleted_at != null
        const [rows] = await conn.query(
          `SELECT * FROM ai_action_proposals WHERE id = ? AND user_id = ? FOR UPDATE`,
          [proposalId, Number(userId)],
        )
        const base = mapProposal(rows[0])
        if (!base) throw new AppError('待确认操作不存在或无权访问', 404, 'PROPOSAL_NOT_FOUND')
        const current = { ...base, sessionDeleted }
        const update = async (patch) => {
          const setClauses = []
          const params = []
          if (patch.status !== undefined) { setClauses.push('status = ?'); params.push(patch.status) }
          if (patch.revision !== undefined) { setClauses.push('revision = ?'); params.push(Number(patch.revision)) }
          if (patch.preview !== undefined) { setClauses.push('preview_json = ?'); params.push(toJsonParam(patch.preview)) }
          if (patch.exportModel !== undefined) { setClauses.push('export_model_json = ?'); params.push(toJsonParam(patch.exportModel)) }
          if (patch.preflightHash !== undefined) { setClauses.push('preflight_hash = ?'); params.push(patch.preflightHash) }
          if (patch.warehouseIdsSnapshot !== undefined) { setClauses.push('warehouse_ids_snapshot_json = ?'); params.push(toJsonParam(patch.warehouseIdsSnapshot)) }
          if (patch.expiresAt !== undefined) { setClauses.push('expires_at = ?'); params.push(toMysqlDateTime(patch.expiresAt)) }
          if (patch.result !== undefined) { setClauses.push('result_json = ?'); params.push(toJsonParam(patch.result)) }
          if (patch.verification !== undefined) { setClauses.push('verification_json = ?'); params.push(toJsonParam(patch.verification)) }
          if (patch.error !== undefined) { setClauses.push('error_json = ?'); params.push(toJsonParam(patch.error)) }
          if (!setClauses.length) return current
          params.push(proposalId, Number(userId))
          await conn.query(
            `UPDATE ai_action_proposals SET ${setClauses.join(', ')} WHERE id = ? AND user_id = ?`,
            params,
          )
          const [nextRows] = await conn.query(
            `SELECT * FROM ai_action_proposals WHERE id = ? AND user_id = ?`,
            [proposalId, Number(userId)],
          )
          return { ...mapProposal(nextRows[0]), sessionDeleted }
        }
        return handler(current, update)
      })
    },

    async updateProposal(proposalId, userId, patch) {
      return this.withProposalLock(proposalId, userId, (_current, update) => update(patch))
    },

    async recordToolAudit(entry) {
      try {
        await dbPool.query(
          `INSERT INTO ai_tool_audit_logs
            (session_id, proposal_id, user_id, user_name, tool_name, risk_tier, status, duration_ms, redacted_args_json, error_code, error_message)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            entry.sessionId ?? null,
            entry.proposalId ?? null,
            Number(entry.userId || 0),
            String(entry.userName || '').slice(0, 80),
            String(entry.toolName || '').slice(0, 80),
            String(entry.riskTier || 'R0').slice(0, 8),
            String(entry.status || 'ok').slice(0, 24),
            Math.max(0, Math.round(Number(entry.durationMs) || 0)),
            toJsonParam(entry.redactedArgs ?? null),
            entry.errorCode ? String(entry.errorCode).slice(0, 64) : null,
            entry.errorMessage ? String(entry.errorMessage).slice(0, 400) : null,
          ],
        )
      } catch (error) {
        // 不阻塞主业务。驱动的异常文本可能含完整 SQL 和用户输入，只记录定位所需的标识。
        logger.warn('小满工具审计写入失败', {
          sessionId: entry.sessionId ?? null,
          proposalId: entry.proposalId ?? null,
          userId: Number(entry.userId || 0),
          dbCode: /^[A-Z0-9_]{1,64}$/.test(error?.code) ? error.code : 'UNKNOWN',
        }, 'Assistant')
      }
    },

    async listToolAuditLogs({ userId = null, sessionId = null, toolName = null, status = null, days = null, limit = 100 } = {}) {
      const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 300)
      const clauses = []
      const params = []
      if (userId != null) { clauses.push('user_id = ?'); params.push(Number(userId)) }
      if (sessionId) { clauses.push('session_id = ?'); params.push(String(sessionId)) }
      if (toolName) { clauses.push('tool_name = ?'); params.push(String(toolName)) }
      if (status) { clauses.push('status = ?'); params.push(String(status)) }
      if (days != null && Number.isFinite(Number(days)) && Number(days) > 0) {
        const safeDays = Math.min(Math.max(Math.trunc(Number(days)), 1), 90)
        clauses.push('created_at >= DATE_SUB(NOW(), INTERVAL ? DAY)')
        params.push(safeDays)
      }
      const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
      params.push(safeLimit)
      const [rows] = await dbPool.query(
        `SELECT * FROM ai_tool_audit_logs ${where} ORDER BY created_at DESC LIMIT ?`,
        params,
      )
      return rows.map(r => ({
        id: Number(r.id),
        sessionId: r.session_id,
        proposalId: r.proposal_id,
        userId: Number(r.user_id),
        userName: r.user_name,
        toolName: r.tool_name,
        riskTier: r.risk_tier,
        status: r.status,
        durationMs: Number(r.duration_ms || 0),
        redactedArgs: parseJson(r.redacted_args_json, null),
        errorCode: r.error_code,
        errorMessage: r.error_message,
        createdAt: formatDateTime(r.created_at),
      }))
    },

    async getAuditSummary({ days = 7 } = {}) {
      const safeDays = Math.min(Math.max(Number(days) || 7, 1), 90)
      const [[agg]] = await dbPool.query(
        `SELECT COUNT(*) AS total_calls,
                SUM(CASE WHEN status IN ('ok','proposed','recovered') THEN 1 ELSE 0 END) AS ok_calls,
                SUM(CASE WHEN status = 'denied' THEN 1 ELSE 0 END) AS denied_calls,
                SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS error_calls,
                COALESCE(ROUND(AVG(duration_ms)), 0) AS avg_ms
           FROM ai_tool_audit_logs
          WHERE created_at >= DATE_SUB(NOW(), INTERVAL ? DAY)`,
        [safeDays],
      )
      // 按最近 2000 条样本取样后再排序计算 P95，避免 ORDER BY duration_ms ASC LIMIT 2000 截断慢尾
      const [durations] = await dbPool.query(
        `SELECT duration_ms FROM ai_tool_audit_logs
          WHERE created_at >= DATE_SUB(NOW(), INTERVAL ? DAY)
          ORDER BY id DESC
          LIMIT 2000`,
        [safeDays],
      )
      const sortedDurations = durations
        .map(row => Number(row?.duration_ms || 0))
        .sort((a, b) => a - b)
      const p95DurationMs = sortedDurations.length
        ? sortedDurations[Math.min(sortedDurations.length - 1, Math.floor(sortedDurations.length * 0.95))]
        : 0

      const [[tok]] = await dbPool.query(
        `SELECT COUNT(*) AS total_sessions,
                COALESCE(SUM(total_input_tokens), 0) AS total_input_tokens,
                COALESCE(SUM(total_output_tokens), 0) AS total_output_tokens
           FROM ai_sessions
          WHERE updated_at >= DATE_SUB(NOW(), INTERVAL ? DAY)`,
        [safeDays],
      )

      const [topTools] = await dbPool.query(
        `SELECT tool_name,
                COUNT(*) AS calls,
                COALESCE(ROUND(AVG(duration_ms)), 0) AS avg_ms,
                SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS error_count
           FROM ai_tool_audit_logs
          WHERE created_at >= DATE_SUB(NOW(), INTERVAL ? DAY)
          GROUP BY tool_name
          ORDER BY calls DESC
          LIMIT 6`,
        [safeDays],
      )

      const totalCalls = Number(agg?.total_calls || 0)
      const okCalls = Number(agg?.ok_calls || 0)
      return {
        days: safeDays,
        totalCalls,
        okCalls,
        successRate: totalCalls > 0 ? Number(((okCalls / totalCalls) * 100).toFixed(1)) : null,
        deniedCount: Number(agg?.denied_calls || 0),
        errorCount: Number(agg?.error_calls || 0),
        avgDurationMs: Number(agg?.avg_ms || 0),
        p95DurationMs,
        totalSessions: Number(tok?.total_sessions || 0),
        totalInputTokens: Number(tok?.total_input_tokens || 0),
        totalOutputTokens: Number(tok?.total_output_tokens || 0),
        topTools: topTools.map(r => ({
          toolName: r.tool_name,
          calls: Number(r.calls || 0),
          avgMs: Number(r.avg_ms || 0),
          errorCount: Number(r.error_count || 0),
        })),
      }
    },
  }
}

module.exports = { createMysqlSessionStore, LEGACY_OR_RESULT_UNKNOWN_SQL }
