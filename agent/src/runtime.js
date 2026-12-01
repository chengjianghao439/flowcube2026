// 小满 2.0 统一运行入口：无端口监听、无本地文件锁、完全围绕 Session + Unified Agent Loop + R2 Proposal Gate。
import { config } from './config.js';
import { registry } from './tools.js';
import { createMemorySessionStore } from './store.js';
import { isModelConfigured, streamModelCompletion, callFastModel } from './llm.js';
import { runAgentLoop, loadAllMessagesSince } from './loop.js';
import { approveProposal, rejectProposal, recoverProposal, sanitizeProposalForClient } from './policy.js';
import { checkToolAuthorization, denialReply, isWarehouseInActorScope } from './perms.js';
export { FlowClient, FlowError } from './flow.js';

const failure = (status, code, message) => Object.assign(new Error(message), { status, code });
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function evaluateProposalLiveAccess(actor, proposal, toolRegistry) {
  const tool = toolRegistry.get(proposal?.toolName);
  if (!tool) {
    return { allowed: false, code: 'PROPOSAL_TOOL_UNAVAILABLE', message: `工具 ${proposal?.toolName || ''} 不可用` };
  }
  const auth = checkToolAuthorization(actor, tool);
  if (!auth.allowed) {
    return { allowed: false, code: 'PERMISSION_DENIED', message: denialReply(actor, auth.missing) };
  }
  for (const wid of proposal?.warehouseIdsSnapshot || []) {
    if (!isWarehouseInActorScope(actor, wid)) {
      return {
        allowed: false,
        code: 'WAREHOUSE_SCOPE_DENIED',
        message: `目标仓库（#${wid}）已超出当前账号授权仓库范围`,
      };
    }
  }
  return { allowed: true };
}

function sanitizeProposalWithLiveAccess(actor, proposal, toolRegistry) {
  const access = evaluateProposalLiveAccess(actor, proposal, toolRegistry);
  if (access.allowed) return sanitizeProposalForClient(proposal);
  const base = sanitizeProposalForClient(proposal);
  return {
    ...base,
    preview: {
      title: '历史操作记录（当前无权查看业务明细）',
      summaryFields: [],
      table: null,
      alerts: [{
        severity: 'warning',
        title: '业务权限或仓库范围已变更',
        detail: access.message,
      }],
    },
    result: null,
    verification: null,
    exportable: false,
    redacted: true,
  };
}

function sanitizeMessagesWithLiveAccess(actor, messages, toolRegistry) {
  return (messages || []).map(msg => {
    if (msg?.role === 'tool' && msg.toolName) {
      const tool = toolRegistry.get(msg.toolName);
      if (tool && !checkToolAuthorization(actor, tool).allowed) {
        return {
          ...msg,
          content: JSON.stringify({ redacted: true, reason: '当前账号已无该业务查看权限' }),
        };
      }
    }
    return msg;
  });
}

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
          await rejectProposal({ store, actor, proposalId: p.id, reason: '用户发起了新的补充或修改说明' });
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

  async function hasSiblingPendingProposals(proposal, actorId) {
    if (!proposal?.sessionId) return false;
    const all = await store.listSessionProposals(proposal.sessionId, actorId);
    return all.some(p => p.id !== proposal.id && p.status === 'pending_confirm' && (proposal.messageId == null || p.messageId === proposal.messageId));
  }

  async function continueAfterProposal({ proposal, outcomePayload, hasSucceededWrite, actor, client, emit, signal }) {
    const session = await store.getSession(proposal.sessionId, actor.id);
    if (!session) return null;
    if (proposal.toolCallId) {
      await store.appendMessage(session.id, actor.id, {
        role: 'tool',
        toolCallId: proposal.toolCallId,
        toolName: proposal.toolName,
        content: JSON.stringify(outcomePayload),
      });
    }
    // 同批次仍有其他待确认提案时，先等待全部确认/取消后再统一唤醒续跑
    if (await hasSiblingPendingProposals(proposal, actor.id)) {
      return null;
    }
    return runAgentLoop({
      store,
      client,
      actor,
      session,
      registry: toolRegistry,
      hasSucceededWrite,
      llmCall,
      fastLlmCall,
      emit,
      signal,
    });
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
        const sessions = await store.listSessions(actor.id, {
          keyword: query.keyword || '',
          limit: query.limit,
          offset: query.offset,
        });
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
            loadAllMessagesSince(store, sid, actor.id, 0),
            store.listSessionProposals(sid, actor.id),
          ]);
          return {
            session,
            messages: sanitizeMessagesWithLiveAccess(actor, messages, toolRegistry),
            proposals: proposals.map(p => sanitizeProposalWithLiveAccess(actor, p, toolRegistry)),
          };
        }
        if (method === 'PATCH' && sub === 'title') {
          const session = await store.updateSession(sid, actor.id, { title: body?.title });
          if (!session) throw failure(404, 'SESSION_NOT_FOUND', '会话不存在');
          return { session };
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
        const results = [];
        let lastProposal = null;
        let anySucceeded = false;
        for (const item of items) {
          const pid = String(item?.proposalId || '');
          if (!UUID_RE.test(pid)) throw failure(400, 'INVALID_PROPOSAL_ID', '提案编号格式无效');
          const outcome = await approveProposal({
            store,
            client,
            actor,
            proposalId: pid,
            revision: item?.revision,
            registry: toolRegistry,
          });
          const card = sanitizeProposalForClient(outcome.proposal);
          emit('proposal_updated', { proposal: card, status: outcome.status });
          results.push({ status: outcome.status, proposal: card, error: outcome.error || null });
          if (outcome.status === 'succeeded' || outcome.status === 'failed') {
            lastProposal = outcome.proposal;
            if (outcome.status === 'succeeded') anySucceeded = true;
            if (outcome.proposal.toolCallId) {
              const payload = outcome.status === 'succeeded'
                ? { ok: true, status: 'succeeded', result: outcome.proposal.result, verification: outcome.proposal.verification }
                : { ok: false, status: 'failed', error: outcome.error || outcome.proposal.error };
              await store.appendMessage(outcome.proposal.sessionId, actor.id, {
                role: 'tool',
                toolCallId: outcome.proposal.toolCallId,
                toolName: outcome.proposal.toolName,
                content: JSON.stringify(payload),
              });
            }
          }
        }
        let continued = null;
        if (body?.resume !== false && lastProposal && !(await hasSiblingPendingProposals(lastProposal, actor.id)) && isModelConfigured()) {
          const session = await store.getSession(lastProposal.sessionId, actor.id);
          if (session) {
            try {
              continued = await runAgentLoop({
                store,
                client,
                actor,
                session,
                registry: toolRegistry,
                hasSucceededWrite: anySucceeded,
                llmCall,
                fastLlmCall,
                emit,
                signal,
              });
            } catch {
              continued = null;
            }
          }
        }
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
          return {
            taskId: proposal.id,
            revision: proposal.revision,
            state: proposal.status,
            builtAt: proposal.updatedAt,
            expiresAt: proposal.expiresAt,
            orderNo: proposal.verification?.orderNo || proposal.result?.orderNo || null,
            ...proposal.exportModel,
          };
        }

        if (method === 'POST' && action === 'approve') {
          const outcome = await approveProposal({
            store,
            client,
            actor,
            proposalId: pid,
            revision: body?.revision,
            registry: toolRegistry,
          });
          const card = sanitizeProposalForClient(outcome.proposal);
          emit('proposal_updated', { proposal: card, status: outcome.status });

          if (outcome.status === 'refreshed' || outcome.status === 'result_unknown') {
            return { status: outcome.status, proposal: card, error: outcome.error || null, continued: null };
          }
          // 确认执行成功或确定性失败 → 若调用方要求续跑（默认 true），自动回灌工具回执唤醒 Agent Loop 完成后续步骤
          let continued = null;
          if (body?.resume !== false && outcome.proposal.toolCallId && isModelConfigured()) {
            const payload = outcome.status === 'succeeded'
              ? { ok: true, status: 'succeeded', result: outcome.proposal.result, verification: outcome.proposal.verification }
              : { ok: false, status: 'failed', error: outcome.error || outcome.proposal.error };
            try {
              continued = await continueAfterProposal({
                proposal: outcome.proposal,
                outcomePayload: payload,
                hasSucceededWrite: outcome.status === 'succeeded',
                actor,
                client,
                emit,
                signal,
              });
            } catch {
              // 写入本身已落库并验证，续跑摘要失败绝不回滚或掩盖成功事实
              continued = null;
            }
          }
          return { status: outcome.status, proposal: card, error: outcome.error || null, continued };
        }

        if (method === 'POST' && action === 'reject') {
          const rejected = await rejectProposal({ store, actor, proposalId: pid, reason: body?.reason || '' });
          const card = sanitizeProposalForClient(rejected);
          emit('proposal_updated', { proposal: card, status: 'rejected' });
          let continued = null;
          if (body?.resume !== false && rejected.toolCallId && isModelConfigured()) {
            try {
              continued = await continueAfterProposal({
                proposal: rejected,
                outcomePayload: { ok: false, status: 'rejected', reason: body?.reason || '员工取消了该项写入操作' },
                hasSucceededWrite: false,
                actor,
                client,
                emit,
                signal,
              });
            } catch {
              continued = null;
            }
          }
          return { status: 'rejected', proposal: card, continued };
        }

        if (method === 'POST' && action === 'recover') {
          const outcome = await recoverProposal({ store, client, actor, proposalId: pid, registry: toolRegistry });
          const card = sanitizeProposalForClient(outcome.proposal);
          emit('proposal_updated', { proposal: card, status: outcome.status });
          return { status: outcome.status, proposal: card, recovered: outcome.recovered, error: outcome.error || null };
        }
      }

      // ─── 管理员工具审计观测与 7 天聚合指标 ───────────────────────────────────────
      if (method === 'GET' && pathname === '/audit-logs') {
        const [logs, summary] = await Promise.all([
          store.listToolAuditLogs({
            userId: query.userId != null ? Number(query.userId) : null,
            sessionId: query.sessionId || null,
            toolName: query.toolName || null,
            status: query.status || null,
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
