// 内存版会话与提案存储（供单测、集成测试与独立无库模式使用；生产由 backend 注入 MySQL Store）。
import { randomUUID } from 'node:crypto';
import { proposalStatus } from './policy.js';

const failure = (status, code, message) => Object.assign(new Error(message), { status, code });

export function createMemorySessionStore() {
  const sessions = new Map();
  const messages = new Map(); // sessionId -> Message[]
  const proposals = new Map(); // proposalId -> Proposal
  const proposalLocks = new Set();
  const heldSession = Symbol('heldSession');
  const sessionLockQueues = new Map(); // sessionId -> Promise chain
  const audits = [];
  let nextMsgId = 1;

  const clone = v => (v == null ? v : structuredClone(v));

  const runWithSessionLock = async (sessionId, fn) => {
    const prev = sessionLockQueues.get(sessionId) || Promise.resolve();
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const next = prev.then(() => gate);
    sessionLockQueues.set(sessionId, next);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (sessionLockQueues.get(sessionId) === next) {
        sessionLockQueues.delete(sessionId);
      }
    }
  };

  return {
    async createSession({ userId, title = '新对话', activeContext = null }) {
      const now = new Date().toISOString();
      const session = {
        id: randomUUID(),
        userId: Number(userId),
        title: String(title || '新对话').trim().slice(0, 160) || '新对话',
        status: 'idle',
        summaryText: null,
        summaryThroughSeq: 0,
        activeContext: clone(activeContext),
        unlockedTools: [],
        totalInputTokens: 0,
        totalOutputTokens: 0,
        lastMessageAt: now,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      };
      sessions.set(session.id, session);
      messages.set(session.id, []);
      return this.getSession(session.id, userId);
    },

    async withSessionRunLock(sessionId, userId, handler) {
      return runWithSessionLock(sessionId, async () => {
        const s = sessions.get(sessionId);
        if (!s || s.deletedAt || s.userId !== Number(userId)) throw failure(404, 'SESSION_NOT_FOUND', '会话不存在或无权访问');
        const locked = Object.create(this);
        locked[heldSession] = sessionId;
        return handler(locked, {
          status: s.status,
          quietSeconds: Math.floor((Date.now() - Date.parse(s.updatedAt)) / 1000),
        });
      });
    },

    async getSession(sessionId, userId) {
      const s = sessions.get(sessionId);
      if (!s || s.deletedAt || s.userId !== Number(userId)) return null;
      let pendingProposals = 0;
      let active = false;
      for (const p of proposals.values()) {
        if (p.sessionId !== s.id || p.userId !== s.userId) continue;
        const status = proposalStatus(p);
        if (status === 'pending_confirm' || status === 'result_unknown') pendingProposals++;
        if (['confirmed', 'executing', 'verifying'].includes(status)) active = true;
      }
      // 仅修正读取结果。旧回执完成时，新一轮可能仍在授权复核，不能抢走它的续跑机会。
      const status = s.status === 'awaiting_approval' && !pendingProposals && !active ? 'idle' : s.status;
      return { ...clone(s), status, pendingProposals };
    },

    async listSessions(userId, { keyword = '', limit = 40, offset = 0 } = {}) {
      const uid = Number(userId);
      const kw = String(keyword || '').trim().toLowerCase();
      const rows = [...sessions.values()]
        .filter(s => !s.deletedAt && s.userId === uid && (!kw || s.title.toLowerCase().includes(kw)))
        .sort((a, b) => String(b.lastMessageAt).localeCompare(String(a.lastMessageAt)));
      const sliced = rows.slice(offset, offset + limit);
      const list = await Promise.all(sliced.map(s => this.getSession(s.id, uid)));
      return list.map(s => (s ? { ...s, summaryText: null } : s));
    },

    async updateSession(sessionId, userId, patch = {}) {
      const s = sessions.get(sessionId);
      if (!s || s.deletedAt || s.userId !== Number(userId)) return null;
      if (patch.title !== undefined && (patch.expectedTitle === undefined || s.title === patch.expectedTitle)) {
        s.title = String(patch.title || '新对话').trim().slice(0, 160) || '新对话';
      }
      if (patch.status !== undefined) s.status = patch.status;
      if (patch.summaryText !== undefined) s.summaryText = patch.summaryText;
      if (patch.summaryThroughSeq !== undefined) s.summaryThroughSeq = Number(patch.summaryThroughSeq || 0);
      if (patch.activeContext !== undefined) s.activeContext = clone(patch.activeContext);
      if (patch.unlockedTools !== undefined) s.unlockedTools = [...new Set(patch.unlockedTools || [])];
      if (patch.addInputTokens) s.totalInputTokens += Math.max(0, Math.round(Number(patch.addInputTokens) || 0));
      if (patch.addOutputTokens) s.totalOutputTokens += Math.max(0, Math.round(Number(patch.addOutputTokens) || 0));
      const now = new Date().toISOString();
      if (patch.touchLastMessage) s.lastMessageAt = now;
      s.updatedAt = now;
      return this.getSession(sessionId, userId);
    },

    async deleteSession(sessionId, userId) {
      return runWithSessionLock(sessionId, async () => {
        const s = sessions.get(sessionId);
        if (!s || s.deletedAt || s.userId !== Number(userId)) throw failure(404, 'SESSION_NOT_FOUND', '会话不存在');
        for (const p of proposals.values()) {
          if (p.sessionId === sessionId && p.userId === Number(userId) && ['confirmed', 'executing', 'result_unknown', 'verifying'].includes(proposalStatus(p))) {
            throw failure(409, 'SESSION_PROPOSAL_IN_FLIGHT', '该会话仍有正在执行或结果待核的业务操作，暂不可删除');
          }
        }
        s.deletedAt = new Date().toISOString();
        for (const p of proposals.values()) {
          if (p.sessionId === sessionId && p.userId === Number(userId) && p.status === 'pending_confirm') {
            p.status = 'rejected';
          }
        }
        return { id: sessionId, deleted: true };
      });
    },

    async appendMessage(sessionId, userId, msg) {
      const s = sessions.get(sessionId);
      if (!s || s.deletedAt || s.userId !== Number(userId)) throw failure(404, 'SESSION_NOT_FOUND', '会话不存在');
      const list = messages.get(sessionId) || [];
      if (msg.role === 'tool' && msg.toolCallId && msg.metadata?.proposalId && list.some(m =>
        m.role === 'tool' && m.userId === Number(userId) && m.toolCallId === msg.toolCallId
        && m.metadata?.proposalId === msg.metadata.proposalId)) return null;
      const now = new Date().toISOString();
      const row = {
        id: nextMsgId++,
        sessionId,
        userId: Number(userId),
        seq: list.length + 1,
        role: msg.role,
        content: String(msg.content ?? ''),
        reasoningContent: msg.reasoningContent ?? null,
        toolCalls: clone(msg.toolCalls ?? null),
        toolCallId: msg.toolCallId ?? null,
        toolName: msg.toolName ?? null,
        uiBlocks: clone(msg.uiBlocks ?? []),
        metadata: clone(msg.metadata ?? null),
        createdAt: now,
      };
      list.push(row);
      messages.set(sessionId, list);
      s.lastMessageAt = now;
      s.updatedAt = now;
      return clone(row);
    },

    async listMessages(sessionId, userId, { afterSeq = 0, limit = 500 } = {}) {
      const list = messages.get(sessionId) || [];
      // 内存消息每个会话从 1 连续编号，无需每次分页都重扫旧消息。
      const start = Math.max(0, Number(afterSeq) || 0);
      return list.slice(start, start + Number(limit))
        .filter(m => m.userId === Number(userId) && m.seq > start)
        .map(clone);
    },

    async getLatestUserMessage(sessionId, userId) {
      const row = messages.get(sessionId)?.findLast(m => m.userId === Number(userId) && m.role === 'user');
      return row ? { id:row.id, content:row.content, ...(row.metadata?.modelId ? { metadata:{ modelId:row.metadata.modelId } } : {}) } : null;
    },

    async createProposal(data) {
      const id = data.id || randomUUID();
      const now = new Date().toISOString();
      const row = {
        id,
        sessionId: data.sessionId,
        messageId: data.messageId ?? null,
        toolCallId: data.toolCallId ?? null,
        userId: Number(data.userId),
        toolName: data.toolName,
        riskTier: data.riskTier || 'R2',
        requestKey: data.requestKey || `prop-${id}`,
        idempotencyAction: data.idempotencyAction ?? null,
        status: 'pending_confirm',
        revision: 1,
        args: clone(data.args ?? {}),
        preview: clone(data.preview ?? {}),
        exportModel: clone(data.exportModel ?? null),
        preflightHash: data.preflightHash,
        warehouseIdsSnapshot: clone(data.warehouseIdsSnapshot ?? []),
        expiresAt: data.expiresAt instanceof Date ? data.expiresAt.toISOString() : String(data.expiresAt),
        result: null,
        verification: null,
        error: null,
        createdAt: now,
        updatedAt: now,
      };
      proposals.set(id, row);
      return clone(row);
    },

    async getProposal(proposalId, userId) {
      const p = proposals.get(proposalId);
      if (!p || p.userId !== Number(userId)) return null;
      return clone(p);
    },

    async listSessionProposals(sessionId, userId, { pendingOnly = false } = {}) {
      return [...proposals.values()]
        .filter(p => p.sessionId === sessionId && p.userId === Number(userId) && (!pendingOnly || p.status === 'pending_confirm'))
        .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
        .map(clone);
    },

    async withProposalLock(proposalId, userId, handler) {
      const p = proposals.get(proposalId);
      if (!p || p.userId !== Number(userId)) throw failure(404, 'PROPOSAL_NOT_FOUND', '待确认操作不存在或无权访问');
      const perform = async () => {
        if (proposalLocks.has(proposalId)) {
          throw failure(409, 'PROPOSAL_BUSY', '该操作正在执行中，请稍候查看结果');
        }
        const currentProposal = proposals.get(proposalId);
        if (!currentProposal || currentProposal.userId !== Number(userId)) {
          throw failure(404, 'PROPOSAL_NOT_FOUND', '待确认操作不存在或无权访问');
        }
        const parentSession = sessions.get(currentProposal.sessionId);
        const sessionDeleted = !parentSession || Boolean(parentSession.deletedAt);
        proposalLocks.add(proposalId);
        try {
          const update = async (patch) => {
            if (patch.status !== undefined) currentProposal.status = patch.status;
            if (patch.revision !== undefined) currentProposal.revision = Number(patch.revision);
            if (patch.preview !== undefined) currentProposal.preview = clone(patch.preview);
            if (patch.exportModel !== undefined) currentProposal.exportModel = clone(patch.exportModel);
            if (patch.preflightHash !== undefined) currentProposal.preflightHash = patch.preflightHash;
            if (patch.warehouseIdsSnapshot !== undefined) currentProposal.warehouseIdsSnapshot = clone(patch.warehouseIdsSnapshot);
            if (patch.expiresAt !== undefined) currentProposal.expiresAt = patch.expiresAt instanceof Date ? patch.expiresAt.toISOString() : String(patch.expiresAt);
            if (patch.result !== undefined) currentProposal.result = clone(patch.result);
            if (patch.verification !== undefined) currentProposal.verification = clone(patch.verification);
            if (patch.error !== undefined) currentProposal.error = clone(patch.error);
            currentProposal.updatedAt = new Date().toISOString();
            return { ...clone(currentProposal), sessionDeleted };
          };
          return await handler({ ...clone(currentProposal), sessionDeleted }, update);
        } finally {
          proposalLocks.delete(proposalId);
        }
      };
      return this[heldSession] === p.sessionId ? perform() : runWithSessionLock(p.sessionId, perform);
    },

    async updateProposal(proposalId, userId, patch) {
      return this.withProposalLock(proposalId, userId, (_current, update) => update(patch));
    },

    async recordToolAudit(entry) {
      audits.unshift({ id: audits.length + 1, ...clone(entry), createdAt: entry?.createdAt || new Date().toISOString() });
      if (audits.length > 2000) audits.length = 2000;
    },

    async listToolAuditLogs({ userId = null, sessionId = null, toolName = null, status = null, days = null, limit = 100 } = {}) {
      const safeDays = days != null && Number.isFinite(Number(days)) && Number(days) > 0
        ? Math.min(Math.max(Number(days), 1), 90)
        : null;
      const cutoff = safeDays != null ? Date.now() - safeDays * 86400 * 1000 : null;
      return audits
        .filter(a => (userId == null || a.userId === Number(userId))
          && (!sessionId || a.sessionId === sessionId)
          && (!toolName || a.toolName === toolName)
          && (!status || a.status === status)
          && (cutoff == null || new Date(a.createdAt).getTime() >= cutoff))
        .slice(0, limit)
        .map(clone);
    },

    async getAuditSummary({ days = 7 } = {}) {
      const cutoff = Date.now() - Math.min(Math.max(Number(days) || 7, 1), 90) * 86400 * 1000;
      const recent = audits.filter(a => new Date(a.createdAt).getTime() >= cutoff);
      const totalCalls = recent.length;
      const okCalls = recent.filter(a => ['ok', 'proposed', 'recovered'].includes(a.status)).length;
      const deniedCount = recent.filter(a => a.status === 'denied').length;
      const errorCount = recent.filter(a => a.status === 'error').length;
      const durs = recent.map(a => Number(a.durationMs || 0)).sort((a, b) => a - b);
      const avgDurationMs = totalCalls ? Math.round(durs.reduce((s, d) => s + d, 0) / totalCalls) : 0;
      const p95DurationMs = durs.length ? durs[Math.min(durs.length - 1, Math.floor(durs.length * 0.95))] : 0;

      const byTool = new Map();
      for (const a of recent) {
        const cur = byTool.get(a.toolName) || { toolName: a.toolName, calls: 0, totalMs: 0, errorCount: 0 };
        cur.calls += 1;
        cur.totalMs += Number(a.durationMs || 0);
        if (a.status === 'error') cur.errorCount += 1;
        byTool.set(a.toolName, cur);
      }
      const topTools = [...byTool.values()]
        .sort((a, b) => b.calls - a.calls)
        .slice(0, 6)
        .map(t => ({ toolName: t.toolName, calls: t.calls, avgMs: Math.round(t.totalMs / t.calls), errorCount: t.errorCount }));

      const activeSessions = [...sessions.values()].filter(s => new Date(s.updatedAt).getTime() >= cutoff);
      return {
        days: Math.min(Math.max(Number(days) || 7, 1), 90),
        totalCalls,
        okCalls,
        successRate: totalCalls > 0 ? Number(((okCalls / totalCalls) * 100).toFixed(1)) : null,
        deniedCount,
        errorCount,
        avgDurationMs,
        p95DurationMs,
        totalSessions: activeSessions.length,
        totalInputTokens: activeSessions.reduce((s, x) => s + Number(x.totalInputTokens || 0), 0),
        totalOutputTokens: activeSessions.reduce((s, x) => s + Number(x.totalOutputTokens || 0), 0),
        topTools,
      };
    },
  };
}
