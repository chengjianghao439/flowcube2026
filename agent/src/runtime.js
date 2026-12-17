// 小满 2.0 统一运行入口：无端口监听、无本地文件锁、完全围绕 Session + Unified Agent Loop + R2 Proposal Gate。
import { config } from './config.js';
import { registry } from './tools.js';
import { createMemorySessionStore } from './store.js';
import { isModelConfigured, streamModelCompletion, callFastModel } from './llm.js';
import { runAgentLoop, loadAllMessagesSince } from './loop.js';
import { approveProposal, rejectProposal, recoverProposal, isAwaitingResult, verificationMatches } from './policy.js';
import {
  evaluateProposalLiveAccess,
  sanitizeProposalWithLiveAccess,
  sanitizeSessionForLiveAccessAsync,
  stripSessionSummaryForOverview,
} from './access.js';
export { FlowClient, FlowError } from './flow.js';

const failure = (status, code, message) => Object.assign(new Error(message), { status, code });
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function buildHealth() {
  return {
    status: 'ok',
    engine: 'xiaoman-v2-autonomous',
    modelConfigured: isModelConfigured(),
    modelName: config.model.name || null,
    fastModelName: config.model.fastName || null,
    maxSteps: config.maxSteps,
    toolCount: registry.listAll().length,
  };
}

export function createAgentRuntime({
  store = createMemorySessionStore(),
  toolRegistry = registry,
  llmCall = streamModelCompletion,
  fastLlmCall = callFastModel,
} = {}) {
  const activeRuns = new Set(); // 防止同一会话并发双跑

  async function runTurn({ sessionId, message, activeContext, actor, client, emit, signal }) {
    const text = String(message || '').trim();
    if (!text || text.length > 8000) throw failure(400, 'INVALID_MESSAGE', '请输入 1 至 8000 字的目标或问题');

    let session = null;
    if (sessionId) {
      if (!UUID_RE.test(sessionId)) throw failure(400, 'INVALID_SESSION_ID', '会话编号格式无效');
      session = await store.getSession(sessionId, actor.id);
      if (!session) throw failure(404, 'SESSION_NOT_FOUND', '会话不存在或无权访问');
    } else {
      session = await store.createSession({ userId: actor.id, activeContext: activeContext || null });
    }

    const runKey = `${actor.id}:${session.id}`;
    if (activeRuns.has(runKey)) {
      throw failure(409, 'SESSION_BUSY', '当前会话上一轮仍在处理中，请稍候');
    }
    activeRuns.add(runKey);
    try {
      if (activeContext !== undefined) {
        session = await store.updateSession(session.id, actor.id, { activeContext });
      }
      // 如果会话有挂起的 pending_confirm 提案而用户改口继续发消息，自动把未确认提案标为已取消并告知模型
      const existingProposals = await store.listSessionProposals(session.id, actor.id);
      for (const p of existingProposals) {
        if (p.status === 'pending_confirm') {
          const rejected = await rejectProposal({ store, actor, proposalId: p.id, reason: '用户发起了新的补充或修改说明' });
          emit('proposal_updated', { proposal: sanitizeProposalWithLiveAccess(actor, rejected, toolRegistry), status: 'rejected' });
          if (p.toolCallId) {
            await store.appendMessage(session.id, actor.id, {
              role: 'tool',
              toolCallId: p.toolCallId,
              toolName: p.toolName,
              content: JSON.stringify({
                ok: false,
                status: 'rejected_by_new_input',
                note: '员工未直接确认该提案，而是发出了新的指令或修改意见，请结合下一条用户消息重新规划。',
              }),
              metadata: { proposalId: p.id, toolName: p.toolName, warehouseIds: p.warehouseIdsSnapshot || [] },
            });
          }
        }
      }

      await store.appendMessage(session.id, actor.id, {
        role: 'user',
        content: text,
        metadata: activeContext ? { activeContext } : null,
      });

      return await runAgentLoop({
        store,
        client,
        actor,
        session,
        registry: toolRegistry,
        triggerText: text,
        llmCall,
        fastLlmCall,
        emit,
        signal,
      });
    } finally {
      activeRuns.delete(runKey);
    }
  }

  // 即使关闭模型续跑或客户端已经断开，确定的工具结果仍须写回。存储层在会话锁内去重。
  async function recordOutcome({ proposal, status, recovered = false }, actor) {
    if (!['succeeded', 'failed', 'rejected'].includes(status) || !proposal?.sessionId) return false;
    if (!proposal.toolCallId) return false;
    const payload = status === 'succeeded'
      ? { ok: true, status, result: proposal.result, verification: sanitizeProposalWithLiveAccess(actor, proposal, toolRegistry).verification }
      : status === 'rejected'
        ? { ok: false, status, reason: proposal.error?.message || '员工取消了该项写入操作' }
        : { ok: false, status, error: proposal.error };
    const appended = await store.appendMessage(proposal.sessionId, actor.id, {
      role: 'tool',
      toolCallId: proposal.toolCallId,
      toolName: proposal.toolName,
      content: JSON.stringify({ ...payload, ...(recovered ? { recovered: true } : {}) }),
      metadata: {
        proposalId: proposal.id, toolName: proposal.toolName, warehouseIds: proposal.warehouseIdsSnapshot || [],
        ...(recovered ? { recovered: true } : {}),
      },
    });
    return Boolean(appended);
  }

  async function finishOutcomes({ proposal, resume, actor, client, emit, signal }) {
    if (!proposal?.sessionId) return null;
    const runKey = actor.id + ':' + proposal.sessionId;
    if (activeRuns.has(runKey)) return null;
    activeRuns.add(runKey);
    try {
      const session = await store.getSession(proposal.sessionId, actor.id);
      if (!session) return null;
      const cards = await store.listSessionProposals(session.id, actor.id);
      if (cards.some(p => p.status === 'pending_confirm' || isAwaitingResult(p))) return null;
      if (session.status === 'awaiting_approval') {
        await store.updateSession(session.id, actor.id, { status: 'idle' });
      }
      const siblings = cards.filter(p => proposal.messageId == null ? p.id === proposal.id : p.messageId === proposal.messageId);
      if (!resume || signal?.aborted || !isModelConfigured()
        || siblings.some(p => !evaluateProposalLiveAccess(actor, p, toolRegistry).allowed
          || (p.status === 'succeeded' && !verificationMatches(p, toolRegistry.get(p.toolName))))) return null;
      const latest = await store.getLatestUserMessage(session.id, actor.id);
      // 旧卡延迟回执不能以新一轮指令为触发词再跑一次。
      if (proposal.messageId != null && latest?.id > proposal.messageId) return null;
      return await runAgentLoop({
        store, client, actor, session, registry: toolRegistry,
        triggerText: String(latest?.content || '').trim(),
        approval: { messageId: proposal.messageId, statuses: siblings.map(p => p.status) },
        llmCall, fastLlmCall, signal,
        // SSE 的最终 done 由外层控制器发出，保留 proposal / results 及 continued。
        emit(event, payload) { if (event !== 'done') emit(event, payload); },
      });
    } catch {
      // 业务结果独立存储；自动续跑失败不得掩盖已经返回的真实结果。
      return null;
    } finally {
      activeRuns.delete(runKey);
    }
  }

  async function validateBatch(items, actor) {
    const seen = new Set();
    const deferred = new Map();
    let sessionId;
    for (const item of items) {
      const id = String(item?.proposalId || '');
      if (!UUID_RE.test(id)) throw failure(400, 'INVALID_PROPOSAL_ID', '提案编号格式无效');
      if (seen.has(id)) throw failure(400, 'INVALID_BATCH', '同一张确认卡只能提交一次');
      seen.add(id);
      const proposal = await store.getProposal(id, actor.id);
      if (!proposal) throw failure(404, 'PROPOSAL_NOT_FOUND', '待确认操作不存在或无权访问');
      const access = evaluateProposalLiveAccess(actor, proposal, toolRegistry);
      if (!access.allowed) throw failure(403, access.code, access.message);
      if (sessionId && sessionId !== proposal.sessionId) throw failure(400, 'INVALID_BATCH', '只能批量确认同一对话内的操作');
      sessionId = proposal.sessionId;
      if (proposal.status === 'pending_confirm' && Number(item.revision) !== Number(proposal.revision)) {
        throw failure(409, 'PREVIEW_REVISION_CONFLICT', '预览已更新，请核对最新版本后再确认');
      }
      if (proposal.status === 'pending_confirm' && proposal.preview?.similarInBatch && item.acknowledgeRepeat !== true) {
        deferred.set(id, proposal);
      }
      if (['rejected', 'failed'].includes(proposal.status) && !isAwaitingResult(proposal)) {
        throw failure(409, 'PROPOSAL_ALREADY_CLOSED', '请选择仍待确认的操作');
      }
    }
    return deferred;
  }

  return {
    store,
    registry: toolRegistry,

    async dispatch({ method, pathname, query = {}, body = {}, actor, client, emit = () => {}, signal }) {
      if (!actor?.id || !actor?.username) throw failure(401, 'AUTH_REQUIRED', '请先登录极序 Flow');

      if (method === 'GET' && pathname === '/health') {
        return { ...buildHealth(), flow: client?.baseUrl || null };
      }
      if (method === 'GET' && pathname === '/me') {
        return {
          id: actor.id,
          username: actor.username,
          realName: actor.realName,
          roleName: actor.roleName,
          warehouseScope: actor.isSuper || actor.unrestrictedWarehouseScope || actor.warehouseIds === null
            ? '全部仓库'
            : `${actor.warehouseIds.length} 个仓库`,
        };
      }
      if (method === 'GET' && (pathname === '/capabilities' || pathname === '/tools')) {
        return toolRegistry.getCapabilitiesForActor(actor);
      }

      // ─── 会话 CRUD ──────────────────────────────────────────────────────────
      if (method === 'GET' && pathname === '/sessions') {
        const rawSessions = await store.listSessions(actor.id, {
          keyword: query.keyword || '',
          limit: query.limit,
          offset: query.offset,
        });
        const sessions = rawSessions.map(stripSessionSummaryForOverview);
        return { sessions };
      }
      if (method === 'POST' && pathname === '/sessions') {
        const session = await store.createSession({
          userId: actor.id,
          title: body?.title || '新对话',
          activeContext: body?.activeContext || null,
        });
        return { session };
      }

      // ─── 统一对话 / 流式对话入口 ──────────────────────────────────────────────
      if (method === 'POST' && pathname === '/chat') {
        return runTurn({
          sessionId: body?.sessionId || null,
          message: body?.message,
          activeContext: body?.activeContext,
          actor,
          client,
          emit,
          signal,
        });
      }

      const sessionMatch = pathname.match(/^\/sessions\/([\w-]+)(?:\/(turns|title))?$/);
      if (sessionMatch) {
        const [, sid, sub] = sessionMatch;
        if (!UUID_RE.test(sid)) throw failure(400, 'INVALID_SESSION_ID', '会话编号格式无效');
        if (method === 'GET' && !sub) {
          const session = await store.getSession(sid, actor.id);
          if (!session) throw failure(404, 'SESSION_NOT_FOUND', '会话不存在或无权访问');
          const [messages, proposals] = await Promise.all([
            loadAllMessagesSince(store, sid, actor.id, 0, { signal }),
            store.listSessionProposals(sid, actor.id),
          ]);
          const liveView = await sanitizeSessionForLiveAccessAsync({
            actor,
            session,
            messages,
            proposals,
            toolRegistry,
            client,
          });
          return {
            session: liveView.session,
            messages: liveView.messages,
            proposals: liveView.proposals,
          };
        }
        if (method === 'PATCH' && sub === 'title') {
          const updated = await store.updateSession(sid, actor.id, { title: body?.title });
          if (!updated) throw failure(404, 'SESSION_NOT_FOUND', '会话不存在');
          return { session: stripSessionSummaryForOverview(updated) };
        }
        if (method === 'DELETE' && !sub) {
          return store.deleteSession(sid, actor.id);
        }
        if (method === 'POST' && sub === 'turns') {
          return runTurn({
            sessionId: sid,
            message: body?.message,
            activeContext: body?.activeContext,
            actor,
            client,
            emit,
            signal,
          });
        }
      }

      // ─── 批量确认多提案（同批次一键顺序执行并统一续跑）────────────────────────────
      if (method === 'POST' && pathname === '/proposals/batch-approve') {
        const items = Array.isArray(body?.items) ? body.items : [];
        if (!items.length || items.length > 10) {
          throw failure(400, 'INVALID_BATCH', '批量确认需提供 1 至 10 项待确认提案');
        }
        const deferred = await validateBatch(items, actor);
        const results = [];
        let lastProposal = null;
        for (const item of items) {
          if (signal?.aborted || client.signal?.aborted) break;
          let outcome;
          try {
            // 未显示重复提醒的旧客户端保留后续重复卡，不代替员工决定是否另做一笔。
            outcome = deferred.has(item.proposalId)
              ? { status: 'pending_confirm', proposal: deferred.get(item.proposalId) }
              : await approveProposal({
                store, client, actor, proposalId: item.proposalId, revision: item.revision,
                registry: toolRegistry, signal,
              });
          } catch (err) {
            if (err?.code !== 'ORIGINAL_RESULT_PENDING') throw err;
            const pending = await store.getProposal(item.proposalId, actor.id);
            if (pending?.status !== 'pending_confirm') throw err;
            outcome = { status: pending.status, proposal: { ...pending, error: { code: err.code, message: err.message } } };
          }
          const card = sanitizeProposalWithLiveAccess(actor, outcome.proposal, toolRegistry);
          emit('proposal_updated', { proposal: card, status: outcome.status });
          results.push({ status: outcome.status, proposal: card, error: card.error || null });
          if (await recordOutcome(outcome, actor)) lastProposal = outcome.proposal;
        }
        const continued = await finishOutcomes({
          proposal: lastProposal, resume: body?.resume !== false, actor, client, emit, signal,
        });
        return { results, continued };
      }

      // ─── 通用 R2 提案审批 / 拒绝 / 断网恢复 / 导出 ────────────────────────────
      const proposalMatch = pathname.match(/^\/proposals\/([\w-]+)\/(approve|reject|recover|export-data)$/);
      if (proposalMatch) {
        const [, pid, action] = proposalMatch;
        if (!UUID_RE.test(pid)) throw failure(400, 'INVALID_PROPOSAL_ID', '提案编号格式无效');

        if (method === 'GET' && action === 'export-data') {
          const proposal = await store.getProposal(pid, actor.id);
          if (!proposal) throw failure(404, 'PROPOSAL_NOT_FOUND', '待确认操作不存在或无权访问');
          const access = evaluateProposalLiveAccess(actor, proposal, toolRegistry);
          if (!access.allowed) throw failure(403, access.code, access.message);
          if (!proposal.exportModel) throw failure(400, 'PROPOSAL_NOT_EXPORTABLE', '当前提案不支持导出单据文件');
          if (!['pending_confirm', 'succeeded'].includes(proposal.status)) {
            throw failure(409, 'PROPOSAL_EXPORT_NOT_READY', '当前提案状态不支持导出');
          }
          if (proposal.status === 'succeeded' && !verificationMatches(proposal, toolRegistry.get(proposal.toolName))) {
            throw failure(409, 'PROPOSAL_EXPORT_NOT_READY', '请先重新核验原单，核对单据编号后再导出。');
          }
          return {
            ...proposal.exportModel,
            taskId: proposal.id,
            revision: proposal.revision,
            state: proposal.status,
            builtAt: proposal.updatedAt,
            expiresAt: proposal.expiresAt,
            orderNo: proposal.status === 'succeeded'
              ? proposal.verification.orderNo || proposal.result?.orderNo || proposal.result?.order?.orderNo || null
              : null,
          };
        }

        if (method === 'POST' && ['approve', 'reject', 'recover'].includes(action)) {
          const params = { store, client, actor, proposalId: pid, revision: body?.revision, registry: toolRegistry, signal };
          let outcome;
          if (action === 'approve') outcome = await approveProposal(params);
          if (action === 'recover') outcome = await recoverProposal(params);
          if (action === 'reject') {
            const rejected = await rejectProposal({ store, actor, proposalId: pid, reason: body?.reason || '' });
            outcome = { status: 'rejected', proposal: rejected };
          }
          const card = sanitizeProposalWithLiveAccess(actor, outcome.proposal, toolRegistry);
          emit('proposal_updated', { proposal: card, status: outcome.status });
          const recorded = await recordOutcome(outcome, actor);
          const continued = await finishOutcomes({
            proposal: outcome.proposal,
            resume: action !== 'recover' && recorded && !outcome.alreadyDone && body?.resume !== false,
            actor, client, emit, signal,
          });
          if (action === 'recover') return { status: outcome.status, proposal: card, recovered: outcome.recovered, error: card.error || null };
          return { status: outcome.status, proposal: card, error: card.error || null, continued };
        }
      }

      // ─── 管理员工具审计观测与 7 天聚合指标 ───────────────────────────────────────
      if (method === 'GET' && pathname === '/audit-logs') {
        const canAudit = Boolean(
          actor?.isSuper
          || (Array.isArray(actor?.permissions) && (
            actor.permissions.includes('knowledge.manage')
            || actor.permissions.includes('audit.log.view')
          )),
        );
        if (!canAudit) {
          throw failure(403, 'PERMISSION_DENIED', '缺少查看 AI 工具审计日志的权限');
        }
        const [logs, summary] = await Promise.all([
          store.listToolAuditLogs({
            userId: query.userId != null ? Number(query.userId) : null,
            sessionId: query.sessionId || null,
            toolName: query.toolName || null,
            status: query.status || null,
            days: query.days != null ? Number(query.days) : null,
            limit: query.limit,
          }),
          typeof store.getAuditSummary === 'function'
            ? store.getAuditSummary({ days: query.days })
            : Promise.resolve(null),
        ]);
        return { logs, summary };
      }

      throw failure(404, 'NOT_FOUND', '接口不存在');
    },
  };
}
