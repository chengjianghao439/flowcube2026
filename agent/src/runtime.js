// 小满 2.0 统一运行入口：无端口监听、无本地文件锁、完全围绕 Session + Unified Agent Loop + R2 Proposal Gate。
import { createHash } from 'node:crypto';
import { hasPerm } from './perms.js';
import { createModelCatalog, isDeepSeek } from './model-catalog.js';
import { config } from './config.js';
import { canViewPurchasePrice, explicitlyAsksPurchasePrice, PRICE_DENIED, purchasePriceAccess } from './purchase-price.js';
import { priceSafeSession } from './purchase-price-context.js';
import { registry } from './tools.js';
import { createMemorySessionStore } from './store.js';
import { isModelConfigured, streamModelCompletion, callFastModel } from './llm.js';
import { runAgentLoop, loadAllMessagesSince } from './loop.js';
import { approveProposal, rejectProposal, recoverProposal, isAwaitingResult, verificationMatches } from './policy.js';
import {
  evaluateProposalLiveAccess,
  isWarehouseScopeSnapshotCovered,
  sanitizeProposalWithLiveAccess,
  sanitizeSessionForLiveAccessAsync,
  stripSessionSummaryForOverview,
} from './access.js';
export { FlowClient, FlowError } from './flow.js';

const failure = (status, code, message) => Object.assign(new Error(message), { status, code });
const discardEvent = () => {};
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function stillCovers(current, latest) {
  return latest?.id === current.id && (latest.companyId ?? null) === (current.companyId ?? null)
    && (latest.isSuper || (!current.isSuper && Array.isArray(latest.permissions)
      && (current.permissions || []).every(code => latest.permissions.includes(code))
      && isWarehouseScopeSnapshotCovered(latest, current.unrestrictedWarehouseScope ? 'ALL' : current.warehouseIds ?? 'ALL')));
}

// 同一请求内只允许原有权限收窄。身份或账套改变、权限交叉增减时请重新请求。
async function readPrincipal(original, refresh) {
  if (!refresh) return original;
  const latest = await refresh();
  if (stillCovers(original, latest)) return original;
  if (latest && hasPerm(latest, 'assistant.use') && stillCovers(latest, original)) return latest;
  throw failure(403, 'PERMISSION_DENIED', '当前账号或可访问范围已变化，请刷新。');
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

// 增量只是一种传输方式。先按最新授权复核完整来源，旧前缀变化则整页重置。
function sessionPage(live, actor, query) {
  const rows = live.messages.map(m => m.reasoningContent != null ? { ...m, reasoningContent:null } : m);
  if (!query.tail) return { messages: rows };
  const size = Math.min(150, Math.max(1, Math.floor(Number(query.tail) || 60)));
  const after = Number(query.afterSeq);
  const before = Number(query.beforeSeq);
  const hash = createHash('sha256').update(JSON.stringify([actor.id, actor.companyId, actor.isSuper,
    actor.permissions, actor.warehouseIds, actor.unrestrictedWarehouseScope]));
  let valid = false;
  for (const row of rows) {
    hash.update(JSON.stringify(row));
    if (Number(row.seq) === after) valid = query.prefix === hash.copy().digest('hex');
  }
  const end = Number(rows.at(-1)?.seq || 0);
  const mode = valid ? (before > 0 && before <= after ? 'prepend' : 'append') : 'replace';
  const messages = mode === 'replace' ? rows.slice(-size)
    : mode === 'append' ? rows.filter(m => m.seq > after)
      : [...rows.filter(m => m.seq < before).slice(-size), ...rows.filter(m => m.seq > after)];
  const first = mode === 'append' ? Number(query.firstSeq) : messages[0]?.seq;
  return { messages, page: { mode, firstSeq: Number(first) || 0, afterSeq: end, prefix: hash.digest('hex'),
    hasEarlier: Boolean(rows.length && first > rows[0].seq) } };
}

export function createAgentRuntime({
  store = createMemorySessionStore(),
  modelCatalog = createModelCatalog(),
  toolRegistry = registry,
  llmCall = streamModelCompletion,
  fastLlmCall = callFastModel,
} = {}) {
  // 同一次员工输入的全部续跑共享消息编号。服务失联后允许新输入接手，
  // 每次写入时仍在同一把短锁内核实归属，迟到的旧进程不能替新一轮收尾。
  async function runClaimed({ session, input, actor, client, emit, signal, approval, rejected = [], refreshActor }) {
    const scoped = Object.create(store);
    let settled = false;
    let renewing = false;
    const assertCurrentInput = id => {
      if (id !== input.id) {
        settled = true;
        throw failure(409, 'SESSION_RUN_SUPERSEDED', '会话已有新的处理进度，请刷新查看。');
      }
    };
    const write = (apply, backgroundTitle = false) => store.withSessionRunLock(session.id, actor.id, async (locked, state) => {
      const closed = settled || state.status !== 'running';
      const current = backgroundTitle || !closed ? await locked.getLatestUserMessage(session.id, actor.id) : null;
      assertCurrentInput(current?.id);
      return apply(locked);
    });
    scoped.appendMessage = (id, userId, msg) => write(locked => locked.appendMessage(id, userId, msg));
    scoped.createProposal = data => write(locked => locked.createProposal(data));
    scoped.updateSession = async (id, userId, patch) => {
      const backgroundTitle = settled && patch.title !== undefined
        && Object.keys(patch).every(key => ['title', 'expectedTitle', 'addInputTokens', 'addOutputTokens'].includes(key));
      const saved = await write(locked => locked.updateSession(id, userId, patch), backgroundTitle);
      if (patch.status && patch.status !== 'running') settled = true;
      return saved;
    };
    // 五分钟是失联恢复窗口，不限制长任务时长。续期不跨调用持有连接。
    const timer = setInterval(async () => {
      if (settled || renewing) return;
      renewing = true;
      try {
        await scoped.updateSession(session.id, actor.id, { status: 'running' });
      } catch (err) {
        if (err?.code === 'SESSION_RUN_SUPERSEDED' || err?.code === 'SESSION_NOT_FOUND') clearInterval(timer);
        // 短暂断线允许恢复，下一次写入仍须重新核对归属。
      } finally {
        renewing = false;
      }
    }, 60_000);
    timer.unref?.();
    try {
      const triggerText = String(input.content || '').trim();
      const needsPrice = purchasePriceAccess(actor, triggerText, approval).allowed;
      // 调度、专业查询和复核共用同一身份。新授权不能放宽原有范围，收窄时丢弃未发送的业务帧。
      const checkAccess = refreshActor ? async () => {
        const latest = await refreshActor();
        if (!stillCovers(actor, latest) || (needsPrice && !canViewPurchasePrice(latest))) {
          throw failure(403, 'PERMISSION_DENIED', '账号、账套、权限或仓库范围已变化，请重新核对。');
        }
      } : null;
      const frames = [];
      const deliver = checkAccess && emit !== discardEvent ? (name, data) => {
        if (name === 'step_status') emit(name, data);
        else frames.push([name, data]);
      } : emit;
      for (const p of rejected) {
        deliver('proposal_updated', { proposal: sanitizeProposalWithLiveAccess(actor, p, toolRegistry), status: 'rejected' });
      }
      // 模型与最初输入绑定。并发会话、后台标题、确认卡续跑均不得修改全局配置。
      const boundModel = input.metadata?.modelId;
      const model = approval && (boundModel || (llmCall === streamModelCompletion && isDeepSeek(config.model.baseUrl)))
        ? await modelCatalog.select(boundModel || config.model.name) : boundModel;
      const withModel = call => model ? opts => call({ ...opts, model }) : call;
      const result = await runAgentLoop({
        store: scoped, client, actor, session, registry: toolRegistry, assertCurrentInput,
        triggerText, approval, revisionTarget: approval ? null : input.metadata?.revisionTarget,
        llmCall: withModel(llmCall), signal, checkAccess, emit: deliver,
        modelInfo: model && modelCatalog.describe?.(model),
        fastLlmCall: async options => {
          await checkAccess?.();
          return withModel(fastLlmCall)(options);
        },
      });
      if (checkAccess) {
        await checkAccess();
        for (const [name, data] of frames) emit(name, data);
      }
      return result;
    } finally {
      clearInterval(timer);
      if (!settled) await scoped.updateSession(session.id, actor.id, { status: 'idle' }).catch(() => {});
    }
  }

  async function runTurn({ sessionId, modelId, message, activeContext, pendingMode, revisionTarget, actor, client, emit, signal, refreshActor }) {
    const text = String(message || '').trim();
    if (!text || text.length > 8000) throw failure(400, 'INVALID_MESSAGE', '请输入 1 至 8000 字的目标或问题');
    if (sessionId && !UUID_RE.test(sessionId)) throw failure(400, 'INVALID_SESSION_ID', '会话编号格式无效');
    if (modelId !== undefined && !hasPerm(actor,'assistant.use')) throw failure(403,'PERMISSION_DENIED','当前账号不能使用小满。');
    const chosen = modelId !== undefined || (llmCall === streamModelCompletion && isDeepSeek(config.model.baseUrl))
      ? await modelCatalog.select(modelId === undefined ? config.model.name : modelId) : null;
    signal?.throwIfAborted();
    const id = sessionId || (await store.createSession({ userId: actor.id, activeContext: activeContext || null })).id;

    const claim = await store.withSessionRunLock(id, actor.id, async (locked, state) => {
      if (state.status === 'running' && (!Number.isFinite(state.quietSeconds) || state.quietSeconds < 300)) {
        throw failure(409, 'SESSION_BUSY', '当前会话上一轮仍在处理中，请稍候');
      }
      // 新界面显式保留待确认项，旧客户端仍按原协议处理。修改只关联指定版本。
      const rejected = [];
      const pending = await locked.listSessionProposals(id, actor.id, { pendingOnly: true });
      if (revisionTarget) {
        const original = pending.find(p => p.id === revisionTarget.id);
        if (pendingMode !== 'keep' || !original || original.status !== 'pending_confirm'
          || original.revision !== revisionTarget.revision || original.preview?.replacementFor
          || !evaluateProposalLiveAccess(actor, original, toolRegistry).allowed) {
          throw failure(409, 'PREVIEW_REVISION_CONFLICT', '原预览已变化，请重新选择要修改的卡片。');
        }
      }
      for (const p of pendingMode === 'keep' ? [] : pending) {
        if (p.status !== 'pending_confirm') continue;
        rejected.push(await rejectProposal({ store: locked, actor, proposalId: p.id, reason: '用户发起了新的补充或修改说明' }));
        if (p.toolCallId) {
          await locked.appendMessage(id, actor.id, {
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
      const input = await locked.appendMessage(id, actor.id, {
        role: 'user', content: text, metadata: chosen || activeContext || revisionTarget ? {
          ...(activeContext ? {activeContext} : {}),
          ...(chosen ? {modelId:chosen} : {}),
          ...(revisionTarget ? {revisionTarget:{id:revisionTarget.id,revision:revisionTarget.revision}} : {}),
        } : null,
      });
      const session = await locked.updateSession(id, actor.id, { status: 'running', activeContext: activeContext ?? null });
      return { session, input, rejected };
    });
    return runClaimed({ ...claim, actor, client, emit, signal, refreshActor });
  }

  // 即使关闭模型续跑或客户端已经断开，确定的工具结果仍须写回。存储层在会话锁内去重。
  async function recordOutcome({ proposal, status, recovered = false, alreadyDone = false }, actor) {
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
    // 重放可能先补齐缺失的工具回执，但不能代替首次确认结束或领取续跑。
    // 真正确认成功或失败的请求仍可竞争同一轮续跑，由会话行锁保证最多一次。
    return !alreadyDone && (Boolean(appended) || status !== 'rejected');
  }

  async function finishOutcomes({ proposal, resume, actor, client, emit, signal, refreshActor }) {
    if (!proposal?.sessionId) return null;
    const id = proposal.sessionId;
    try {
      const claim = await store.withSessionRunLock(id, actor.id, async (locked, state) => {
        if (state.status !== 'awaiting_approval') return null;
        const cards = await locked.listSessionProposals(id, actor.id);
        if (cards.some(p => p.status === 'pending_confirm' || isAwaitingResult(p))) return null;
        const input = await locked.getLatestUserMessage(id, actor.id);
        // 旧卡延迟回执不能重启已结束的轮次，也不能领走新一轮的续跑机会。
        if (proposal.messageId != null && (input?.id > proposal.messageId || cards.some(p => p.messageId > proposal.messageId))) return null;
        const siblings = cards.filter(p => proposal.messageId == null ? p.id === proposal.id : p.messageId === proposal.messageId);
        if (!input || !resume || signal?.aborted || !isModelConfigured()
          || siblings.some(p => !evaluateProposalLiveAccess(actor, p, toolRegistry).allowed
            || (p.status === 'succeeded' && !verificationMatches(p, toolRegistry.get(p.toolName))))) {
          await locked.updateSession(id, actor.id, { status: 'idle' });
          return null;
        }
        const session = await locked.updateSession(id, actor.id, { status: 'running' });
        return { session, input, approval: { messageId: proposal.messageId, statuses: siblings.map(p => p.status) } };
      });
      if (!claim) return null;
      return await runClaimed({
        ...claim, actor, client, signal, refreshActor,
        // SSE 的最终 done 由外层控制器发出，保留 proposal / results 及 continued。
        emit(event, payload) { if (event !== 'done') emit(event, payload); },
      });
    } catch {
      // 业务结果独立存储；自动续跑失败不得掩盖已经返回的真实结果。
      return null;
    }
  }

  function visibleOutcome({ proposal, status }, actor) {
    const card = sanitizeProposalWithLiveAccess(actor, proposal, toolRegistry);
    if (card.redacted && (status === 'succeeded' || isAwaitingResult(proposal))) {
      card.preview.alerts.push({
        severity: 'warning',
        title: status === 'succeeded' ? '原操作已完成，请勿重复办理' : '原操作结果待核对，请勿重复办理',
        detail: '权限恢复后请通过原确认卡核对结果。',
      });
    }
    return { status, proposal: card, error: card.error || null };
  }

  // 单卡和批次共用同一收尾顺序。原始回执先落库，前端更新帧和最终响应分别按当时授权生成。
  async function handleDecisions({ action, items, deferred, body, actor, client, emit, signal, refreshActor }) {
    const batch = Boolean(deferred);
    const outcomes = [];
    let current = actor;
    let lastProposal = null;
    let resume = false;
    try {
      for (const item of items) {
        if (batch && (signal?.aborted || client.signal?.aborted)) break;
        const params = {
          store, client, actor: current, proposalId: item.proposalId, revision: item.revision,
          registry: toolRegistry, signal, refreshActor,
        };
        let outcome;
        try {
          if (action === 'reject') {
            const proposal = await rejectProposal({ store, actor, proposalId: item.proposalId, revision: body?.revision, reason: body?.reason || '' });
            outcome = { status: 'rejected', proposal };
          } else if (action === 'recover') {
            outcome = await recoverProposal(params);
          } else {
            // 未显示重复提醒的旧客户端保留后续重复卡，不代替员工决定是否另做一笔。
            outcome = deferred?.has(item.proposalId)
              ? { status: 'pending_confirm', proposal: deferred.get(item.proposalId) }
              : await approveProposal(params);
          }
        } catch (err) {
          if (!batch || err?.code !== 'ORIGINAL_RESULT_PENDING') throw err;
          const pending = await store.getProposal(item.proposalId, actor.id);
          if (pending?.status !== 'pending_confirm') throw err;
          outcome = { status: pending.status, proposal: { ...pending, error: { code: err.code, message: err.message } } };
        }
        outcomes.push(outcome);
        const recorded = await recordOutcome(outcome, actor);
        if (recorded || (!batch && !outcome.proposal.toolCallId)) {
          lastProposal = outcome.proposal;
          resume = action !== 'recover' && recorded && body?.resume !== false && isModelConfigured() && !signal?.aborted;
        }
        if (item === items.at(-1) && !resume) {
          // 原卡回查和不续跑的最后一张卡在会话收尾后复核一次即可。
          await finishOutcomes({ proposal: lastProposal, resume: false, actor, client, emit, signal });
          lastProposal = null;
        }
        if (refreshActor) current = await refreshActor();
        const { proposal, status } = visibleOutcome(outcome, current);
        emit('proposal_updated', { proposal, status });
      }
    } catch (error) {
      // 已写回的结果不能因会话失效、后续卡被拒或授权查询失败而丢失，也不能再交给模型续跑。
      await finishOutcomes({ proposal: lastProposal, resume: false, actor, client, emit, signal });
      if (error?.proposal) {
        // 版本冲突等异常附卡没有原始参数，必须回到本人原卡裁决。
        const raw = await store.getProposal(error.proposal.id, actor.id);
        const latest = refreshActor ? await refreshActor() : current;
        if (!raw || !evaluateProposalLiveAccess(latest, raw, toolRegistry).allowed) delete error.proposal;
        else error.proposal = sanitizeProposalWithLiveAccess(latest, raw, toolRegistry);
      }
      throw error;
    }

    // 续跑文字可能引用客户、单号等明细。仅审批后的续跑暂存这些帧，普通对话的增量推送保持原样。
    const frames = [];
    let continued = null;
    if (lastProposal) {
      continued = await finishOutcomes({
        proposal: lastProposal, resume, actor: current, client, signal, refreshActor,
        emit: refreshActor && emit !== discardEvent ? (name, data) => frames.push([name, data]) : emit,
      });
      if (refreshActor) {
        const latest = await refreshActor();
        const covered = stillCovers(current, latest);
        if (!covered) continued = null;
        else for (const [name, data] of frames) emit(name, data);
        current = latest;
      }
    }
    const results = outcomes.map(outcome => visibleOutcome(outcome, current));
    if (batch) return { results, continued };
    if (action === 'recover') return { ...results[0], recovered: outcomes[0].recovered };
    return { ...results[0], continued };
  }

  async function validateBatch(items, actor) {
    const seen = new Set();
    const deferred = new Map();
    const groups = new Set();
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
      groups.add(['sale.reserve', 'stockcheck.create_draft'].includes(proposal.toolName) ? proposal.toolName : 'ordinary');
      if (groups.size > 1 || proposal.preview?.replacementFor) {
        throw failure(400, 'REQUIRES_SINGLE_APPROVAL', '占库、盘点下发不得与其他操作混批，修改版需逐张核对。');
      }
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

    async dispatch({ method, pathname, query = {}, body = {}, actor, client, emit = discardEvent, signal, refreshActor, refreshReadActor }) {
      if (!actor?.id || !actor?.username) throw failure(401, 'AUTH_REQUIRED', '请先登录极序 Flow');

      if (method === 'GET' && pathname === '/models') {
        if (!hasPerm(actor,'assistant.use')) throw failure(403,'PERMISSION_DENIED','当前账号不能使用小满。');
        return modelCatalog.list();
      }
      if (method === 'GET' && pathname === '/health') {
        return { ...buildHealth(), flow: client?.baseUrl || null };
      }
      if (method === 'GET' && pathname === '/me') {
        const unrestricted = actor.isSuper || actor.unrestrictedWarehouseScope || actor.warehouseIds === null;
        let warehouseScope = unrestricted ? '全部仓库' : actor.warehouseIds.length + ' 个仓库';
        if (!unrestricted && actor.warehouseIds.length && client?.get) {
          try {
            const data = await client.get('/api/warehouses/');
            const names = (data?.list || data).filter(w => actor.warehouseIds.includes(Number(w.id))).map(w => w.name).filter(Boolean);
            if (names.length === actor.warehouseIds.length) warehouseScope = names.join('、');
          } catch { /* 无仓库目录权限时仅展示已知范围 */ }
        }
        return {
          id: actor.id,
          username: actor.username,
          realName: actor.realName,
          roleName: actor.roleName,
          warehouseScope,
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
        return { session: priceSafeSession(session) };
      }

      // ─── 统一对话 / 流式对话入口 ──────────────────────────────────────────────
      if (method === 'POST' && pathname === '/chat') {
        return runTurn({
          sessionId: body?.sessionId || null,
          message: body?.message,
          activeContext: body?.activeContext,
          modelId: body?.modelId, pendingMode: body?.pendingMode, revisionTarget: body?.revisionTarget,
          refreshActor,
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
          // 普通会话沿用调用方提供的本次读取授权，正式和独立入口均在异步加载后重新获取。
          // 兼容早期嵌入调用方，明询进价即使未提供读取回调也必须复核。
          const protectedView = canViewPurchasePrice(actor)
            && messages.some(m => m.role === 'user' && explicitlyAsksPurchasePrice(m.content));
          let current = actor;
          const liveView = await sanitizeSessionForLiveAccessAsync({
            actor,
            resolveActor: async () => {
              current = await readPrincipal(actor, refreshReadActor || (protectedView && refreshActor));
              return current;
            },
            session,
            messages,
            proposals,
            toolRegistry,
            client,
          });
          return {
            session: liveView.session,
            ...sessionPage(liveView, current, query),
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
            modelId: body?.modelId, pendingMode: body?.pendingMode, revisionTarget: body?.revisionTarget,
            refreshActor,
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
        return handleDecisions({ action: 'approve', items, deferred, body, actor, client, emit, signal, refreshActor });
      }

      // ─── 通用 R2 提案审批 / 拒绝 / 断网恢复 / 导出 ────────────────────────────
      const proposalMatch = pathname.match(/^\/proposals\/([\w-]+)\/(approve|reject|recover|export-data|purchase-prices)$/);
      if (proposalMatch) {
        const [, pid, action] = proposalMatch;
        if (!UUID_RE.test(pid)) throw failure(400, 'INVALID_PROPOSAL_ID', '提案编号格式无效');

        if (method === 'GET' && (action === 'export-data' || action === 'purchase-prices')) {
          const proposal = await store.getProposal(pid, actor.id);
          if (!proposal) throw failure(404, 'PROPOSAL_NOT_FOUND', '待确认操作不存在或无权访问');
          const purchase = proposal.toolName === 'purchase.create_draft';
          const current = await readPrincipal(actor, refreshReadActor || refreshActor);
          const access = evaluateProposalLiveAccess(current, proposal, toolRegistry);
          if (!access.allowed) throw failure(403, access.code, access.message);
          if (purchase && (current.id !== actor.id || !canViewPurchasePrice(actor) || !canViewPurchasePrice(current))) {
            throw failure(403, 'PERMISSION_DENIED', PRICE_DENIED);
          }
          if (action === 'purchase-prices') {
            if (!purchase || !proposal.preview) throw failure(400, 'NOT_PURCHASE_DRAFT', '请在采购草稿中查看进价。');
            if (!/^[1-9]\d*$/u.test(String(query.revision)) || !Number.isSafeInteger(Number(query.revision))) {
              throw failure(400, 'INVALID_REVISION', '请指定采购草稿版本。');
            }
            if (proposal.revision !== Number(query.revision) || !['pending_confirm', 'succeeded'].includes(proposal.status)) {
              throw failure(409, 'PREVIEW_REVISION_CONFLICT', '采购草稿已变更，请刷新后重新查看。');
            }
            return { id: proposal.id, revision: proposal.revision, preview: proposal.preview };
          }
          if (purchase && (!/^[1-9]\d*$/u.test(String(query.revision)) || Number(query.revision) !== proposal.revision)) {
            throw failure(409, 'PREVIEW_REVISION_CONFLICT', '导出版本已变化，请重新查看进价。');
          }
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
          const items = [{ proposalId: pid, revision: body?.revision }];
          return handleDecisions({ action, items, body, actor, client, emit, signal, refreshActor });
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
