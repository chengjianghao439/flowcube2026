// 小满 2.0 单一统一 Agent Loop（参考 Codex / Claude Code Harness 架构）：
// - 无前置正则路由、无硬编码意图分类、无固定任务图；
// - 原生流式推理 + 并行只读工具调用 + R2 写入自动挂起生成通用确认卡 + 确认/拒绝后无缝续跑。
import { config } from './config.js';
import { createPriceEvidence, deniedPriceAnswer, interruptedAnswer, isPriceOnlyAction, PRICE_DENIED, PRICE_HIDDEN, protectPriceText,
  purchasePriceAccess, withoutPurchasePrices } from './purchase-price.js';
import { summaryContainsPrice, visibleToolCalls } from './purchase-price-context.js';
import { streamModelCompletion, callFastModel } from './llm.js';
import {
  buildSystemPrompt,
  buildModelMessages,
  compactToolResultForModel,
  maybeCompactSession,
  selectArchivedReceipts,
} from './context.js';
import { checkToolAuthorization, denialReply } from './perms.js';
import { redactSensitiveText, redactSensitiveValue, stableStringify } from './guards.js';
import { streamablePrefix } from './write-claims.js';
import { createR2Proposal, verifyResponseGrounding } from './policy.js';
import {
  collectInheritedContextProvenance,
  dedupeWarehouseScopeSnapshots,
  extractWarehouseIdsDeep,
  sanitizeProposalWithLiveAccess,
  sanitizeSessionForLiveAccessAsync,
  sanitizeSessionOverviewForLiveAccess,
} from './access.js';
import { collectToolExecutionAuthMeta } from './tools/action-permissions.js';
import { restoreToolName } from './tools/registry.js';

function parseToolArgs(rawArgs) {
  if (!rawArgs) return { ok: true, value: {} };
  if (typeof rawArgs === 'object' && !Array.isArray(rawArgs)) return { ok: true, value: rawArgs };
  try {
    const parsed = JSON.parse(String(rawArgs));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return { ok: true, value: parsed };
    return { ok: false, error: '工具参数必须是 JSON 对象' };
  } catch {
    return { ok: false, error: '工具参数 JSON 解析失败，请检查参数格式。' };
  }
}

const NON_CACHEABLE_R0_TOOLS = new Set(['tools.discover']);

async function runWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
  return results;
}

function stripUntrustedBlocks(text) {
  return String(text || '')
    .replace(/<untrusted_data\b[^>]*>[\s\S]*?<\/untrusted_data>/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

async function loadPromptMemories(client, queryText) {
  if (!client?.get) return { memoryItems: [], experienceItems: [] };
  const cleanQuery = stripUntrustedBlocks(queryText).slice(0, 240);
  if (!cleanQuery) return { memoryItems: [], experienceItems: [] };
  try {
    const ctx = await client.get(`/api/assistant/context?q=${encodeURIComponent(cleanQuery)}`);
    return {
      memoryItems: Array.isArray(ctx?.memoryItems) ? ctx.memoryItems : [],
      experienceItems: Array.isArray(ctx?.experienceItems) ? ctx.experienceItems : [],
    };
  } catch {
    return { memoryItems: [], experienceItems: [] };
  }
}

async function maybeGenerateTitle({ store, session, userText, fastLlmCall, signal }) {
  const cleanText = stripUntrustedBlocks(userText) || String(userText || '').trim();
  const res = await fastLlmCall({
    signal,
    messages: [
      { role: 'system', content: '请为下面这条极序 ERP 对话生成一个不超过 16 个字的简洁中文标题，只输出标题本身，不要引号或标点。' },
      { role: 'user', content: protectPriceText(cleanText, '商品查询').slice(0, 400) },
    ],
  });
  const title = (protectPriceText(res?.content, null) || '').trim().replace(/^["'「《]+|["'」》]+$/g, '').slice(0, 36) || session.title;
  await store.updateSession(session.id, session.userId, {
    title, expectedTitle: session.title, addInputTokens: res?.usage?.inputTokens, addOutputTokens: res?.usage?.outputTokens,
  });
}

const historyIncomplete = () => Object.assign(new Error('对话记录未能完整加载，已暂停处理。请重新打开会话核对最新消息。'), {
  status: 409, code: 'SESSION_HISTORY_INCOMPLETE',
});

export async function loadAllMessagesSince(store, sessionId, userId, startAfterSeq = 0, {
  pageSize = 500, maxPages, signal, summaryThroughSeq = 0,
} = {}) {
  const all = [];
  const size = Math.min(1000, Math.max(1, Math.trunc(Number(pageSize)) || 500));
  let cursor = Math.max(0, Number(startAfterSeq) || 0);
  let ceiling;
  // 按用户和会话的单调序号续读。遇长会话时以当前尾序号封顶，避免追逐并发追加的消息。
  for (let page = 0; ; page++) {
    signal?.throwIfAborted();
    const probe = maxPages != null && page >= maxPages;
    const batch = await store.listMessages(sessionId, userId, { afterSeq: cursor, limit: probe ? 1 : size });
    if (!Array.isArray(batch) || (probe && batch.length)) throw historyIncomplete();
    for (const row of batch) {
      const seq = Number(row?.seq);
      if (!Number.isSafeInteger(seq) || seq <= cursor) throw historyIncomplete();
      if (ceiling != null && seq > ceiling) {
        if (cursor !== ceiling) throw historyIncomplete();
        break;
      }
      cursor = seq;
      // 摘要之前只丢弃不再发给模型的正文和推理。权限来源、原工具参数和回执必须保留。
      all.push(seq <= summaryThroughSeq && row.role !== 'tool'
        ? { ...row, content: '', reasoningContent: null, uiBlocks: [], ...(summaryContainsPrice(row) ? { summaryContainsPrice: true } : {}) }
        : row);
    }
    if (batch.length < size || (ceiling != null && cursor >= ceiling)) break;
    if (!page && store.getLastMessageSeq) {
      ceiling = Number(await store.getLastMessageSeq(sessionId, userId));
      if (!Number.isSafeInteger(ceiling) || ceiling < cursor) throw historyIncomplete();
      if (ceiling === cursor) break;
    }
  }
  if (ceiling != null && cursor !== ceiling) throw historyIncomplete();
  return all;
}

// 批量结果以原消息的写工具调用为总数，不能只统计已生成的卡片。
function approvalReport(approval, source, registry) {
  if (source?.redacted) return { complete: false, summary: '当前权限已变化，请查看仍可访问的操作卡片。' };
  const { statuses } = approval;
  const requested = source?.toolCalls?.filter(tc =>
    registry.get(restoreToolName(tc?.function?.name || ''))?.riskTier === 'R2').length || 0;
  const total = Math.max(requested, statuses.length);
  const succeeded = statuses.filter(s => s === 'succeeded').length;
  const failed = statuses.filter(s => s === 'failed').length;
  const cancelled = statuses.filter(s => s === 'rejected').length;
  const unsubmitted = total - statuses.length;
  const complete = succeeded > 0 && succeeded === total;
  const summary = total > 1 && !complete
    ? ['本批共 ' + total + ' 项', '成功 ' + succeeded + ' 项',
      failed && '失败 ' + failed + ' 项', cancelled && '已取消 ' + cancelled + ' 项',
      unsubmitted && '未提交 ' + unsubmitted + ' 项']
      .filter(Boolean).join('，') + '。请核对操作卡片和预检提示。' + (succeeded ? '不要重复提交已成功的操作。' : '')
    : null;
  return { complete, summary };
}

/**
 * 执行一次完整的自主 Agent Loop（既可用于新用户消息，也可用于 R2 提案确认/拒绝后的自动续跑）。
 */
export async function runAgentLoop({
  store,
  client,
  actor,
  session,
  registry,
  triggerText = '',
  approval = null,
  assertCurrentInput = null,
  checkPrice = null,
  llmCall = streamModelCompletion,
  fastLlmCall = callFastModel,
  emit = () => {},
  signal,
  maxSteps = config.maxSteps,
  maxConcurrentTools = config.maxConcurrentTools,
}) {
  const priceAccess = purchasePriceAccess(actor, triggerText, approval);
  const priceDenied = priceAccess.requested && !priceAccess.allowed;
  const priceNotice = priceDenied ? PRICE_DENIED : PRICE_HIDDEN;
  const prices = priceAccess.allowed ? null : createPriceEvidence();
  const visibleText = (text, fallback = priceNotice) => priceAccess.allowed ? text : protectPriceText(text, fallback, prices);
  const visibleData = (data, name, args) => priceAccess.allowed ? data : withoutPurchasePrices(data, name, args, prices);
  let currentSession = assertCurrentInput ? session : await store.updateSession(session.id, actor.id, { status: 'running' });
  const unlockedTools = new Set(Array.isArray(currentSession.unlockedTools) ? currentSession.unlockedTools : []);
  const unlockTools = (names = []) => {
    for (const n of names) unlockedTools.add(n);
  };

  emit('step_status', { label: '正在结合权限与工作上下文思考…' });
  const { memoryItems, experienceItems } = await loadPromptMemories(client, triggerText);

  const accumulatedUiBlocks = [];
  const executedTraces = [];
  const turnWarehouseIds = new Set();
  const turnRequiredPermissions = new Set();
  const turnWarehouseScopeSnapshots = [];
  let latestInheritedProvenance = {
    requiredPermissions: [],
    warehouseIds: [],
    warehouseScopeSnapshots: [],
    sourceTools: [],
    contextTurnSeqs: [],
    usedSummaryThroughSeq: 0,
  };
  const buildAssistantProvenanceMeta = (extra = {}) => {
    const mergedPerms = [...new Set([...latestInheritedProvenance.requiredPermissions, ...turnRequiredPermissions])];
    const mergedWhIds = [...new Set([...latestInheritedProvenance.warehouseIds, ...turnWarehouseIds])];
    const mergedScopeSnapshots = dedupeWarehouseScopeSnapshots([
      ...latestInheritedProvenance.warehouseScopeSnapshots,
      ...turnWarehouseScopeSnapshots,
    ]);
    const mergedSourceTools = [...new Set([
      ...latestInheritedProvenance.sourceTools,
      ...executedTraces.map(t => t.toolName),
    ])];
    return {
      provenanceTracked: true,
      ...(priceAccess.requested ? { priceAccess: priceAccess.allowed ? 'granted' : 'denied' } : {}),
      requiredPermissions: mergedPerms,
      warehouseIds: mergedWhIds,
      ...(mergedScopeSnapshots.length ? { warehouseScopeSnapshots: mergedScopeSnapshots } : {}),
      sourceTools: mergedSourceTools,
      contextTurnSeqs: latestInheritedProvenance.contextTurnSeqs,
      ...(latestInheritedProvenance.usedSummaryThroughSeq > 0
        ? { usedSummaryThroughSeq: latestInheritedProvenance.usedSummaryThroughSeq }
        : {}),
      ...extra,
    };
  };
  // 同一请求内的历史消息只追加。每步仍按当前提案、权限和仓库重新判定。
  const history = [];
  const loadHistory = async () => {
    const tail = await loadAllMessagesSince(store, currentSession.id, actor.id, history.at(-1)?.seq ?? 0, {
      signal, summaryThroughSeq: currentSession.summaryThroughSeq,
    });
    for (const msg of tail) history.push(msg);
    const through = Number(currentSession.summaryThroughSeq || 0);
    if (through > 0 && !history.findLast(m => m.role === 'user' && Number(m.seq) > through)) throw historyIncomplete();
    return history;
  };
  const readCache = new Map(); // 单轮只读工具短期去重缓存（写操作后清空）
  let previousReads = [];
  let repeatedReads = 0;
  let wroteBusinessData = false;
  let mixedResult = null;
  const grounded = (content, prefix = '') => {
    if (mixedResult) return mixedResult;
    const check = verifyResponseGrounding({ content: prefix + content, hasSucceededWrite: wroteBusinessData });
    if (!check.ok) return check.safeNote;
    return priceDenied ? deniedPriceAnswer(content, prices) : visibleText(content);
  };
  let lastAssistantMessage = null;
  let pausedProposals = [];
  let streamedTextThisStep = '';
  let streamedReasoningThisStep = '';
  let unrespondedToolCalls = [];

  // 首轮先写简洁兜底标题，不阻塞主链路；完成后在后台异步精炼标题
  let immediateTitle;
  if (triggerText && (!currentSession.title || currentSession.title === '新对话')) {
    const cleanTrigger = stripUntrustedBlocks(triggerText) || String(triggerText).trim();
    immediateTitle = protectPriceText(cleanTrigger, '商品查询').replace(/\s+/g, ' ').slice(0, 28).trim() || '新对话';
    currentSession = await store.updateSession(currentSession.id, actor.id, {
      title: immediateTitle, expectedTitle: currentSession.title,
    });
  }

  try {
    for (let step = 0; step < maxSteps; step++) {
      if (signal?.aborted) {
        const abortErr = new Error('已停止当前生成');
        abortErr.name = 'AbortError';
        throw abortErr;
      }

      const [allPersistedMessages, sessionProposals] = await Promise.all([
        loadHistory(),
        store.listSessionProposals(currentSession.id, actor.id),
      ]);
      // 旧服务若在读取上下文时失联，恢复后不能把后来的指令作为本轮内容送入模型。
      assertCurrentInput?.(allPersistedMessages.findLast(m => m.role === 'user')?.id);
      const liveView = await sanitizeSessionForLiveAccessAsync({
        actor,
        session: currentSession,
        messages: allPersistedMessages,
        modelInputId: approval ? null : allPersistedMessages.findLast(m => m.role === 'user')?.id ?? null,
        proposals: sessionProposals,
        toolRegistry: registry,
        client,
      });
      const persistedMessages = liveView.messages.filter(m => Number(m.seq || 0) > Number(currentSession.summaryThroughSeq || 0));
      const sources = new Map(liveView.messages.filter(m => m.role === 'assistant' && m.toolCalls?.length).map(m => [m.id, m]));
      if (approval) {
        const report = approvalReport(approval, sources.get(approval.messageId), registry);
        wroteBusinessData = report.complete;
        mixedResult = report.summary;
      }
      const modelProposals = liveView.proposals.map((card, index) => {
        const source = sources.get(card.messageId);
        const redacted = card.redacted || source?.redacted;
        return {
          ...card, toolCallId: sessionProposals[index].toolCallId, sourceSeq: source?.seq, redacted,
          warehouseIdsSnapshot: redacted ? [] : sessionProposals[index].warehouseIdsSnapshot,
        };
      });
      let activeSummaryText = liveView.session?.summaryText || null;
      const { specs, names } = registry.getActiveToolSpecs(actor, [...unlockedTools]);
      let systemPrompt = buildSystemPrompt({
        actor,
        activeContext: currentSession.activeContext,
        memoryItems,
        experienceItems,
        sessionSummary: activeSummaryText,
        activeToolNames: names, priceAccess,
      });

      // 必要时自动压缩历史上下文（使用实时权限脱敏后的消息，防止已撤权业务明细进入摘要）
      const compacted = await maybeCompactSession({
        store,
        session: { ...currentSession, summaryText: activeSummaryText },
        persistedMessages,
        proposals: modelProposals,
        systemPrompt,
        toolSpecs: specs,
        fastLlmCall,
        signal,
      });
      if (compacted && compacted.summaryThroughSeq !== currentSession.summaryThroughSeq) {
        currentSession = compacted;
        activeSummaryText = compacted.summaryText || null;
        systemPrompt = buildSystemPrompt({
          actor,
          activeContext: currentSession.activeContext,
          memoryItems,
          experienceItems,
          sessionSummary: activeSummaryText,
          activeToolNames: names, priceAccess,
        });
      }

      const receiptSources = selectArchivedReceipts(modelProposals, persistedMessages, currentSession.summaryThroughSeq);
      const modelMessages = buildModelMessages({
        systemPrompt,
        archived: receiptSources,
        persistedMessages,
        proposals: modelProposals,
        summaryThroughSeq: currentSession.summaryThroughSeq,
        toolSpecs: specs,
      });
      const inheritedNow = collectInheritedContextProvenance({
        liveMessages: persistedMessages,
        toolRegistry: registry,
        actor,
      });
      latestInheritedProvenance = {
        ...inheritedNow,
        contextTurnSeqs: [...new Set([...inheritedNow.contextTurnSeqs, ...receiptSources.map(p => p.sourceSeq)])],
        usedSummaryThroughSeq: activeSummaryText ? Number(currentSession.summaryThroughSeq || 0) : 0,
      };

      emit('step_status', { label: step === 0 ? '正在规划执行方案…' : '正在整理分析结果…' });
      streamedTextThisStep = '';
      streamedReasoningThisStep = '';
      // 数字可能早于“进价”出现，Markdown 表头与数值也可能分片到达。
      // 对普通对话只提前放行完整且不含数值的语句，余文和思考在整步检查后显示。
      let pendingText = '';
      let sentText = 0;
      let holdText = priceAccess.requested;
      const flushText = (final = false) => {
        if (!pendingText || mixedResult) return;
        if (final) {
          const safe = grounded(streamedTextThisStep);
          const delta = safe.startsWith(streamedTextThisStep.slice(0, sentText)) ? safe.slice(sentText) : safe;
          if (delta) emit('text_delta', { delta });
          return;
        }
        const boundary = Math.max(...['。', '！', '？', '\n'].map(ch => pendingText.lastIndexOf(ch))) + 1;
        if (!boundary) return;
        const end = Math.min(boundary, wroteBusinessData ? pendingText.length : streamablePrefix(pendingText));
        if (end) {
          // 分片可能从“创建”或“提交”才开始暂存，保留本句的单据名称与条件词。
          const prefix = streamedTextThisStep.slice(0, -pendingText.length).slice(-64).split(/[。！？\n]/u).at(-1);
          const part = pendingText.slice(0, end);
          if (grounded(part, prefix) !== part) return;
          emit('text_delta', { delta: part });
          sentText += end;
        }
        pendingText = pendingText.slice(end);
      };
      if (checkPrice && step > 0) await checkPrice();
      const completion = await llmCall({
        messages: modelMessages,
        tools: specs,
        signal,
        onReasoningDelta: delta => {
          if (mixedResult) return;
          streamedReasoningThisStep += delta;
        },
        onTextDelta: delta => {
          streamedTextThisStep += delta;
          pendingText += delta;
          holdText ||= /[\p{N}¥￥$€|零一二三四五六七八九十壹贰叁肆伍陆柒捌玖拾]/u.test(delta);
          if (!holdText && /[。！？\n]/u.test(delta)) flushText();
        },
      });
      if (signal?.aborted) throw Object.assign(new Error('已停止当前生成'), { name: 'AbortError' });
      if (checkPrice) await checkPrice();
      const visibleReasoning = priceDenied ? '' : visibleText(streamedReasoningThisStep, '');
      if (visibleReasoning) emit('reasoning_delta', { delta: visibleReasoning });
      flushText(true);
      streamedTextThisStep = '';
      streamedReasoningThisStep = '';

      if (completion?.usage) {
        currentSession = await store.updateSession(currentSession.id, actor.id, {
          addInputTokens: completion.usage.inputTokens,
          addOutputTokens: completion.usage.outputTokens,
        });
      }

      const toolCalls = Array.isArray(completion?.toolCalls) ? completion.toolCalls : [];
      // 同一批回执有不同终态，模型仍可自主查证、修正和提出新预览。完成情况由卡片逐项汇总。
      const safeText = mixedResult && toolCalls.length ? '' : grounded(String(completion?.content || '').trim());

      // 无工具调用：说明模型已准备交付最终回答
      if (!toolCalls.length) {
        if (mixedResult) emit('text_delta', { delta: mixedResult });
        if (!safeText) throw Object.assign(new Error('没有收到有效回复，请稍后重试。'), { code: 'MODEL_EMPTY_RESPONSE', status: 502 });

        lastAssistantMessage = await store.appendMessage(currentSession.id, actor.id, {
          role: 'assistant',
          content: safeText,
          reasoningContent: mixedResult || priceDenied ? null : visibleText(completion.reasoningContent || null, null),
          uiBlocks: accumulatedUiBlocks,
          metadata: buildAssistantProvenanceMeta({
            steps: step + 1,
            toolCount: executedTraces.length,
          }),
        });
        currentSession = await store.updateSession(currentSession.id, actor.id, {
          status: 'idle',
          unlockedTools: [...unlockedTools],
        });
        break;
      }

      // 有工具调用：先持久化本步 assistant tool_calls 消息
      const assistantStepMsg = await store.appendMessage(currentSession.id, actor.id, {
        role: 'assistant',
        content: safeText,
        reasoningContent: mixedResult || priceDenied ? null : visibleText(completion.reasoningContent || null, null),
        toolCalls: priceAccess.allowed ? toolCalls : visibleToolCalls(toolCalls),
        metadata: buildAssistantProvenanceMeta({ toolStep: true }),
      });
      lastAssistantMessage = assistantStepMsg;
      unrespondedToolCalls = toolCalls.map(tc => ({
        id: tc.id,
        name: restoreToolName(tc?.function?.name || ''),
      }));
      const markResponded = (toolCallId) => {
        unrespondedToolCalls = unrespondedToolCalls.filter(item => item.id !== toolCallId);
      };

      // 将本轮 toolCalls 拆分为：R0/R1 自动执行组 vs R2 人工确认提案组
      const autoCalls = [];
      const r2Calls = [];
      for (const tc of toolCalls) {
        const toolName = restoreToolName(tc?.function?.name || '');
        const tool = registry.get(toolName);
        if (tool && tool.riskTier === 'R2') r2Calls.push({ tc, toolName, tool });
        else autoCalls.push({ tc, toolName, tool });
      }

      // 1) 并行执行全部 R0/R1 工具（R0 纯只读支持同轮同参去重缓存，降低多跳排查耗时）
      if (!autoCalls.length) {
        previousReads = [];
        repeatedReads = 0;
      } else {
        emit('step_status', {
          label: autoCalls.length === 1
            ? `正在调用「${autoCalls[0].tool?.label || autoCalls[0].toolName}」…`
            : `正在并行核查 ${autoCalls.length} 项业务数据…`,
        });

        const autoResults = await runWithConcurrency(autoCalls, maxConcurrentTools, async ({ tc, toolName, tool }) => {
          const started = Date.now();
          emit('tool_start', {
            toolCallId: tc.id,
            toolName,
            label: tool?.label || toolName,
            riskTier: tool?.riskTier || 'R0',
          });

          let payload;
          let rawResult;
          let status = 'ok';
          let errorCode = null;
          let errorMessage = null;
          let uiBlocks = [];
          let cacheHit = false;
          let sameStepSource = null;
          let readEntry = null;

          if (!tool) {
            status = 'error';
            errorCode = 'TOOL_NOT_FOUND';
            errorMessage = `工具「${toolName}」未注册或不可用（高危操作不允许 AI 直接执行）`;
            payload = { ok: false, error: errorMessage };
          } else {
            const auth = checkToolAuthorization(actor, tool);
            if (!auth.allowed) {
              status = 'denied';
              errorCode = 'PERMISSION_DENIED';
              errorMessage = denialReply(actor, auth.missing);
              payload = { ok: false, code: 'PERMISSION_DENIED', error: errorMessage };
            } else {
              const parsed = parseToolArgs(tc?.function?.arguments);
              if (!parsed.ok) {
                status = 'error';
                errorCode = 'INVALID_TOOL_ARGS';
                errorMessage = parsed.error;
                payload = { ok: false, code: errorCode, error: errorMessage };
              } else if (!priceAccess.allowed && isPriceOnlyAction(toolName, parsed.value)) {
                status = 'denied';
                errorCode = priceAccess.requested ? 'PERMISSION_DENIED' : 'PURCHASE_PRICE_NOT_REQUESTED';
                errorMessage = priceNotice;
                payload = { ok: false, code: errorCode, error: errorMessage };
              } else {
                const isCacheableR0 = tool.riskTier === 'R0' && !NON_CACHEABLE_R0_TOOLS.has(toolName);
                const cacheKey = isCacheableR0 ? `${toolName}::${stableStringify(parsed.value)}` : null;
                let entry = cacheKey && readCache.get(cacheKey);
                cacheHit = Boolean(entry);
                try {
                  if (!entry) {
                    entry = {
                      step, toolCallId: tc.id,
                      pending: Promise.resolve(tool.run(client, parsed.value, actor, { unlockTools, sessionId: currentSession.id })),
                    };
                    if (cacheKey) readCache.set(cacheKey, entry);
                  }
                  rawResult = await entry.pending;
                  const data = visibleData(rawResult, toolName, parsed.value);
                  if (cacheKey) readEntry = entry;
                  if (cacheHit && entry.step === step) sameStepSource = entry.toolCallId;
                  payload = cacheHit ? {
                    ok: true, data,
                    _cached: true,
                    _note: '本轮此前已查过相同参数，直接复用结果；请勿重复调用该只读工具，直接基于已有结果推进。',
                  } : { ok: true, data };
                  if (tool.riskTier !== 'R0') readCache.clear();
                  if (!cacheHit && typeof tool.toUiBlocks === 'function') uiBlocks = visibleData(tool.toUiBlocks(data, parsed.value) || [], toolName, parsed.value);
                } catch (err) {
                  if (cacheKey && readCache.get(cacheKey) === entry) readCache.delete(cacheKey);
                  status = err?.status === 403 ? 'denied' : 'error';
                  errorCode = err?.code || 'TOOL_EXECUTION_ERROR';
                  errorMessage = visibleText(redactSensitiveText(err?.message || '工具调用失败'));
                  payload = { ok: false, code: errorCode, error: errorMessage, data: visibleData(redactSensitiveValue(err?.data ?? null), toolName, parsed.value) };
                }
              }
            }
          }

          const durationMs = cacheHit ? 0 : (Date.now() - started);
          if (!cacheHit) {
            await store.recordToolAudit({
              sessionId: currentSession.id,
              userId: actor.id,
              userName: actor.realName || actor.username,
              toolName,
              riskTier: tool?.riskTier || 'R0',
              status,
              durationMs,
              redactedArgs: redactSensitiveValue(parseToolArgs(tc?.function?.arguments).value),
              errorCode,
              errorMessage,
            });
          }

          emit('tool_result', {
            toolCallId: tc.id,
            toolName,
            label: tool?.label || toolName,
            status,
            durationMs,
            cached: cacheHit,
            error: errorMessage,
          });

          for (const block of uiBlocks) {
            accumulatedUiBlocks.push(block);
            emit('ui_block', block);
          }

          return { tc, toolName, payload, rawResult, status, durationMs, cached: cacheHit, sameStepSource, readEntry, args: parseToolArgs(tc?.function?.arguments).value };
        });

        // 仅对本次输入里连续复用同一组成功只读结果的空步骤止损。
        // 比较缓存项本身，不以工具名或文本猜测意图。新参数、写入、失败和确认续办不计入。
        const reads = !approval && !r2Calls.length && !safeText &&
          autoResults.every(r => r.status === 'ok' && r.readEntry)
          ? autoResults.map(r => r.readEntry) : [];
        const repeated = reads.length > 0 && reads.length === previousReads.length
          && reads.every((entry, i) => entry === previousReads[i]);
        repeatedReads = repeated ? repeatedReads + 1 : 0;
        previousReads = reads;

        for (const r of autoResults) {
          executedTraces.push({ toolName: r.toolName, status: r.status, durationMs: r.durationMs, cached: r.cached });
          const businessPayload = r.rawResult === undefined ? r.payload : { ...r.payload, data: r.rawResult };
          const whIds = extractWarehouseIdsDeep({ args: r.args, payload: businessPayload });
          for (const wid of whIds) turnWarehouseIds.add(wid);
          const authMeta = collectToolExecutionAuthMeta({
            toolName: r.toolName,
            tool: registry.get(r.toolName),
            argsObj: r.args,
            payload: businessPayload,
            actor,
          });
          for (const perm of authMeta.requiredPermissions) turnRequiredPermissions.add(perm);
          if (authMeta.warehouseScopeSnapshot) turnWarehouseScopeSnapshots.push(authMeta.warehouseScopeSnapshot);
          // 同一步骤内首项保留完整数据，重复项只引用首项。权限与仓库快照仍由完整结果提取。
          const modelPayload = r.sameStepSource
            ? { ok: true, _cached: true, _sameAsToolCallId: r.sameStepSource, _note: '同批相同查询，结果见首项。' }
            : r.payload;
          await store.appendMessage(currentSession.id, actor.id, {
            role: 'tool',
            toolCallId: r.tc.id,
            toolName: r.toolName,
            content: compactToolResultForModel(r.toolName, modelPayload),
            metadata: {
              toolName: r.toolName,
              warehouseIds: whIds,
              requiredPermissions: authMeta.requiredPermissions,
              ...(authMeta.warehouseScopeSnapshot ? { warehouseScopeSnapshot: authMeta.warehouseScopeSnapshot } : {}),
              ...(authMeta.expenseSelfOnlyUserId != null ? { expenseSelfOnlyUserId: authMeta.expenseSelfOnlyUserId } : {}),
            },
          });
          markResponded(r.tc.id);
        }
      }

      // 2) 遇到 R2 写入工具：支持同轮多提案批量挂起（最多 5 项），全部完成确定性预检并生成确认卡
      const preflightIssues = [];
      if (r2Calls.length > 0) {
        const batch = r2Calls.slice(0, 5);
        const overflow = r2Calls.slice(5);
        emit('step_status', {
          label: batch.length === 1
            ? `正在试算并生成「${batch[0].tool.label}」待确认预览…`
            : `正在试算并生成 ${batch.length} 项待确认业务预览…`,
        });

        const createdThisTurn = [];
        const reportIssue = async (item, err, audit) => {
          const code = err?.code || 'PREFLIGHT_FAILED';
          const error = visibleText(redactSensitiveText(err?.message || '写入前核验未通过'));
          const status = err?.status === 403 ? 'denied' : 'error';
          preflightIssues.push(item.tool.label + '，' + error);
          if (audit) {
            await store.recordToolAudit({
              sessionId: currentSession.id, userId: actor.id, userName: actor.realName || actor.username,
              toolName: item.toolName, riskTier: 'R2', status, durationMs: 0, errorCode: code, errorMessage: error,
              redactedArgs: redactSensitiveValue(parseToolArgs(item.tc?.function?.arguments).value),
            });
          }
          emit('tool_result', {
            toolCallId: item.tc.id, toolName: item.toolName, label: item.tool.label, status, durationMs: 0, error,
          });
          await store.appendMessage(currentSession.id, actor.id, {
            role: 'tool', toolCallId: item.tc.id, toolName: item.toolName,
            content: JSON.stringify({ ok: false, code, error, data: visibleData(redactSensitiveValue(err?.data ?? null), item.toolName) }),
          });
          markResponded(item.tc.id);
        };
        for (const item of batch) {
          if (signal?.aborted) throw Object.assign(new Error('已停止当前生成'), { name: 'AbortError' });
          const parsed = parseToolArgs(item.tc?.function?.arguments);
          if (!parsed.ok) {
            await reportIssue(item, { code: 'INVALID_TOOL_ARGS', message: parsed.error }, true);
            continue;
          }
          try {
            const proposal = await createR2Proposal({
              store,
              client,
              actor,
              sessionId: currentSession.id,
              messageId: assistantStepMsg.id,
              toolCallId: item.tc.id,
              previousInBatch: createdThisTurn,
              tool: item.tool,
              args: parsed.value,
            });
            createdThisTurn.push(proposal);
            markResponded(item.tc.id); // 挂起提案将由人工确认/拒绝流回补对应 tool 消息
            emit('proposal_created', { proposal: sanitizeProposalWithLiveAccess(actor, proposal, registry) });
          } catch (err) {
            if (err?.name === 'AbortError' || signal?.aborted || err?.code === 'SESSION_RUN_SUPERSEDED') throw err;
            await reportIssue(item, err, false); // policy 已记录预检失败
          }
        }

        for (const extra of overflow) {
          await reportIssue(extra, { code: 'BATCH_LIMIT', message: '每轮最多预检 5 项，请分批办理。' }, true);
        }

        if (createdThisTurn.length > 0) {
          pausedProposals = createdThisTurn;
          if (preflightIssues.length || !String(assistantStepMsg.content || '').trim()) {
            const titles = createdThisTurn.map(p => `「${p.preview?.title || p.toolName}」`).join('、');
            const guideText = `已生成 ${createdThisTurn.length} 项待确认预览（${titles}），请逐项核对后确认。`
              + (preflightIssues.length ? `另有 ${preflightIssues.length} 项未生成预览。\n${[...new Set(preflightIssues)].join('\n')}` : '');
            emit('text_delta', { delta: guideText });
            lastAssistantMessage = await store.appendMessage(currentSession.id, actor.id, {
              role: 'assistant',
              content: guideText,
              uiBlocks: accumulatedUiBlocks,
              metadata: buildAssistantProvenanceMeta({
                proposalGuide: true,
                proposalIds: createdThisTurn.map(p => p.id),
              }),
            });
          }
          currentSession = await store.updateSession(currentSession.id, actor.id, {
            status: 'awaiting_approval',
            unlockedTools: [...unlockedTools],
          });
          break;
        }
        // 全部预检失败时，若仍有步数则交还模型修正，否则走统一收尾。
      }

      // 每个工具调用都已保存对应回执，提前结束也保留本轮可核对的结果。
      const stalled = repeatedReads >= 3;
      if (stalled || step === maxSteps - 1) {
        const capReply = stalled
          ? '连续重复查询没有得到新信息，任务尚未完成。请核对已有结果，补充要查的范围或下一步要求。'
          : preflightIssues.length
          ? `本步预检未通过，未提交这些操作。请核对以下问题后再试。\n${[...new Set(preflightIssues)].join('\n')}`
          : '本轮已达到处理步数上限，任务尚未完成。请核对已返回的结果，或回复“继续”处理剩余步骤。';
        emit('text_delta', { delta: capReply });
        lastAssistantMessage = await store.appendMessage(currentSession.id, actor.id, {
          role: 'assistant',
          content: capReply,
          uiBlocks: accumulatedUiBlocks,
          metadata: buildAssistantProvenanceMeta({ steps: step + 1, truncated: true }),
        });
        currentSession = await store.updateSession(currentSession.id, actor.id, {
          status: 'idle',
          unlockedTools: [...unlockedTools],
        });
        break;
      }
    }

    const rawLatestSession = await store.getSession(currentSession.id, actor.id);
    const latestSession = await sanitizeSessionOverviewForLiveAccess({
      actor,
      session: rawLatestSession,
      store,
      toolRegistry: registry,
      loadMessages: loadHistory,
      client,
    });
    const sanitizedProposals = pausedProposals.map(p => sanitizeProposalWithLiveAccess(actor, p, registry));
    const result = {
      session: latestSession,
      message: lastAssistantMessage,
      proposal: sanitizedProposals[0] || null,
      proposals: sanitizedProposals,
      uiBlocks: accumulatedUiBlocks,
      traces: executedTraces,
    };
    emit('done', { success: true, data: result });

    // 异步后台精炼会话标题，绝不阻塞 done 返回
    // 等待上下文或模型期间，员工可能已重命名。后台失败时保留现有标题。
    if (immediateTitle && latestSession?.title === immediateTitle) {
      void maybeGenerateTitle({
        store,
        session: latestSession,
        userText: triggerText,
        fastLlmCall,
      }).catch(() => {});
    }
    return result;
  } catch (err) {
    if (err?.code === 'SESSION_RUN_SUPERSEDED') throw err;
    // 1) 为中途中断遗留的 tool_calls 补齐中断占位回执，确保会话历史永不触发协议 400
    for (const pending of unrespondedToolCalls) {
      await store.appendMessage(currentSession.id, actor.id, {
        role: 'tool',
        toolCallId: pending.id,
        toolName: pending.name,
        content: JSON.stringify({
          ok: false,
          aborted: true,
          note: '员工已中止本轮生成，未完成该次工具调用。',
        }),
      }).catch(() => {});
    }
    // 2) 若用户中途取消且已流出部分正文，保留半截回答落库，不让页面闪烁丢失
    const isAborted = err?.name === 'AbortError' || signal?.aborted;
    if (isAborted && streamedTextThisStep.trim()) {
      await store.appendMessage(currentSession.id, actor.id, {
        role: 'assistant',
        content: `${interruptedAnswer(grounded(streamedTextThisStep.trim()))}\n\n> （已应要求停止继续生成）`,
        reasoningContent: null,
        uiBlocks: accumulatedUiBlocks,
        metadata: buildAssistantProvenanceMeta({ aborted: true, toolCount: executedTraces.length }),
      }).catch(() => {});
    }
    await store.updateSession(currentSession.id, actor.id, { status: 'idle', unlockedTools: [...unlockedTools] }).catch(() => {});
    throw err;
  }
}
