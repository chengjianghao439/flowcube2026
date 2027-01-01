// 小满 2.0 单一统一 Agent Loop（参考 Codex / Claude Code Harness 架构）：
// - 无前置正则路由、无硬编码意图分类、无固定任务图；
// - 原生流式推理 + 并行只读工具调用 + R2 写入自动挂起生成通用确认卡 + 确认/拒绝后无缝续跑。
import { assignment } from './specialists.js';
import { createCoordinator } from './coordinator.js';
import { selectionLedger } from './selections.js';
import { omitEchoes, screenNote } from './presentation.js';
import { readEvidence, sameMeasure } from './read-evidence.js';
import { approvalReport, needsReceipt } from './receipts.js';
import { reviseAnswer } from './answer-rules.js';
import { config } from './config.js';
import { productChoices, scopeProductPrices, createPriceEvidence, deniedPriceAnswer, interruptedAnswer, isPriceOnlyAction, PRICE_DENIED, PRICE_HIDDEN, protectPriceText,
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
import { objectReference, lastObjectReference } from './purchase-price-context.js';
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
      experienceGroups: ctx?.experienceGroups,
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
  revisionTarget = null,
  assertCurrentInput = null,
  checkAccess = null,
  modelInfo = null,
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
  const proof = readEvidence(triggerText);
  const selections = selectionLedger(triggerText);
  const coordinator = createCoordinator({ actor, client, registry, approval, modelInfo, revisionTarget });
  const prices = createPriceEvidence();
  let needsSelection = false;
  const choiceIds = new Set();
  let hasProducts = false;
  let selectedProductId = null;
  const visibleText = (text, fallback = priceNotice) => priceAccess.allowed ? text : protectPriceText(text, fallback, prices);
  const visibleData = (data, name, args) => {
    if (!priceAccess.allowed) return withoutPurchasePrices(data, name, args, prices);
    if (name === 'master.list' && args.resource === 'products' && data?.resource === 'products') {
      const visible = scopeProductPrices(data, triggerText, prices, args.keyword);
      hasProducts ||= Boolean((Array.isArray(visible.data) ? visible.data : visible.data?.list)?.length);
      if (!visible.priceSelectionRequired) {
        const rows = Array.isArray(visible.data) ? visible.data : visible.data?.list;
        const candidates = Array.isArray(data.data) ? data.data : data.data?.list;
        const selected = rows?.find((row, i) => candidates?.[i] === row);
        if (selected) {
          needsSelection ||= selectedProductId != null && selectedProductId !== selected.id;
          selectedProductId = selected.id;
        }
      }
      needsSelection ||= Boolean(visible.priceSelectionRequired);
      return visible;
    }
    if (isPriceOnlyAction(name, args) && selectedProductId != null &&
      Number(args.productId) === Number(selectedProductId) && !needsSelection) return data;
    return withoutPurchasePrices(data, name, args, prices);
  };
  let currentSession = assertCurrentInput ? session : await store.updateSession(session.id, actor.id, { status: 'running' });
  const unlockedTools = new Set(Array.isArray(currentSession.unlockedTools) ? currentSession.unlockedTools : []);
  const carry = new Set();
  const unlockTools = (names = []) => {
    for (const n of names) {
      unlockedTools.add(n);
      carry.add(n);
    }
  };
  // 当前任务保留全部已加载能力。跨轮只沿用最近使用或发现的详细参数，可随时重新发现。
  const nextTools = () => [...carry].slice(-10);

  emit('step_status', { label: '正在结合权限与工作上下文思考…' });
  const { memoryItems, experienceItems, experienceGroups } = await loadPromptMemories(client, triggerText);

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
      ...(!extra.toolStep && coordinator.metadata(extra.truncated ? 'limit' : extra.proposalGuide ? 'pending' :
        extra.aborted ? 'aborted' : needsSelection || extra.clarification ? 'clarification' : undefined)),
      ...(memoryItems.length && !extra.toolStep ? { habitReferences: withoutPurchasePrices(memoryItems)
        .map(item => String(item).replace(/^\[[^\]]+\]\s*/u, '').slice(0, 100)).slice(0, 12) } : {}),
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
  let receipt = null;
  let mixedResult = null;
  let readOnly = !approval && !revisionTarget;
  const checkText = (content, prefix = '', verifyGoal = false) => {
    if (mixedResult) return { output: mixedResult };
    if (needsSelection && content) return { output: hasProducts
      ? '请先确认货号或规格。选好后再发送询价，我会重新核对。'
      : '未找到匹配商品。请核对完整货号，或补充商品名和规格。' };
    if (priceAccess.allowed && prices.containsHidden(content)) return { output: '请核对本次询问的商品货号。' };
    const visible = priceDenied ? deniedPriceAnswer(content, prices) : visibleText(content);
    const restricted = priceDenied || visible !== content;
    const check = verifyResponseGrounding({ content: prefix + content });
    if (receipt && (!check.ok || needsReceipt(content))) return { output: receipt.matches(content) ? content : receipt.text };
    if (!check.ok) return { output: check.safeNote, ...(!restricted && { issue: check.reason }) };
    if (restricted) {
      const verdict = proof.assess(visible, { verifyFigures: false, verifyGoal:verifyGoal && !priceDenied });
      if (!priceDenied && (verdict.issue || !verdict.used?.length)) {
        const restored = proof.publicReport(content, visibleText);
        if (restored) return restored;
        if (verdict.detail?.dimension === 'coverage') return { ...verdict, output:priceNotice };
      }
      return priceDenied && verdict.issue ? { output: PRICE_DENIED } : { output: verdict.output, used: verdict.used };
    }
    return proof.assess(visible, { checkCost: priceAccess.allowed, verifyGoal });
  };
  const assess = (raw, prefix = '', verifyGoal = false) => {
    const delivery = proof.parse(raw);
    if (delivery.invalid) {
      if (receipt || mixedResult) return { output: receipt?.text || mixedResult };
      return { output: '这次答复格式有误，未执行额外操作。请重新核对。', issue: 'UNSUPPORTED_FACT', invalidDelivery:true,
        detail: { dimension: 'reference', clause: 1, refs: [] } };
    }
    if (!delivery.lines?.length || !readOnly || priceDenied || needsSelection) {
      const verified = checkText(delivery.text, prefix, verifyGoal);
      if (delivery.selected && !verified.issue && verified.output === delivery.text) verified.selected = delivery.text;
      return verified;
    }
    const screened = screenNote(delivery.note, checkText, proof.clarify);
    const fields = screened && checkText(delivery.lines.join('\n'));
    const note = omitEchoes(screened, fields?.used?.length && fields.output);
    const selected = [...delivery.lines, note].filter(Boolean).join('\n');
    const checked = checkText(selected, prefix, verifyGoal);
    const omitted = screened !== delivery.note;
    const missed = omitted && verifyGoal && proof.missedSource(checked);
    if (checked.issue && !checked.preserved && !fields?.issue && fields?.used?.length) checked.preserved = fields;
    return { ...(missed || checked), selected, omitted };
  };
  // 档案缺失时，原字段只保留不依赖该范围的部分。自由说明与来自间接计算的结论不能代答。
  const clarifyScope = (raw, issue) => {
    const safe = (proof.parse(raw).lines || []).filter(line => {
      const row = checkText(line);
      return !row.issue && row.used?.length && row.used.every(f =>
        !f.inputs && !selections.missingSelection({partyType:f.side},registry.get(f.tool)?.parameters?.properties));
    });
    if (safe.length) {
      const combined = checkText([...safe,issue].join('\n'));
      if (!combined.issue && combined.used?.length && combined.output.endsWith(issue)) return combined;
    }
    return { output: issue };
  };
  const countUsage = async usage => {
    coordinator.counted(usage);
    if (usage) currentSession = await store.updateSession(currentSession.id, actor.id, {
      addInputTokens: usage.inputTokens, addOutputTokens: usage.outputTokens,
    });
  };
  let lastAssistantMessage = null;
  let pausedProposals = [];
  let streamedTextThisStep = '';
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
      const modelProposals = liveView.proposals.map((card, index) => {
        const source = sources.get(card.messageId);
        const redacted = card.redacted || source?.redacted;
        return {
          ...card, toolCallId: sessionProposals[index].toolCallId, sourceSeq: source?.seq, redacted,
          warehouseIdsSnapshot: redacted ? [] : sessionProposals[index].warehouseIdsSnapshot,
        };
      });
      if (approval) {
        const report = approvalReport(approval, sources.get(approval.messageId), registry, modelProposals);
        receipt = report.receipt;
        mixedResult = report.summary;
      }
      coordinator.load(liveView.messages, modelProposals);
      let activeSummaryText = liveView.session?.summaryText || null;
      const refs = liveView.messages.filter(m => Number(m.seq) <= Number(currentSession.summaryThroughSeq || 0))
        .map(objectReference).filter(Boolean).slice(-5);
      const lastObject = step === 0 && !approval && lastObjectReference(liveView.messages);
      if (lastObject) refs.push(lastObject);
      const { specs, names, catalog } = registry.getActiveToolSpecs(actor, [...unlockedTools]);
      let systemPrompt = buildSystemPrompt({
        actor,
        activeContext: refs.length ? { ...currentSession.activeContext, earlierReferences: refs } : currentSession.activeContext,
        memoryItems,
        experienceItems, experienceGroups,
        sessionSummary: activeSummaryText,
        activeToolNames: names, catalog, priceAccess,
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
          activeContext: refs.length ? { ...currentSession.activeContext, earlierReferences: refs } : currentSession.activeContext,
          memoryItems,
          experienceItems, experienceGroups,
          sessionSummary: activeSummaryText,
          activeToolNames: names, catalog, priceAccess,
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
      proof.annotate(modelMessages);
      modelMessages[0].content += coordinator.prompt();
      // 已经做过多轮有效查询时，预留最后一轮交付。写入、确认、预检与纯发现请求不改变原流程。
      const stopReason = coordinator.closeReason();
      const closeReads = readOnly && (stopReason || (step >= 3 && step === maxSteps - 1)) && !needsSelection && !priceDenied &&
        executedTraces.some(t => t.status === 'ok' && t.toolName !== 'tools.discover');
      if (closeReads) modelMessages[0].content += '\n本轮已结束查询。' + stopReason + '禁止新增操作，只用原始回执回答最初的各项目标。用 show 选择 _report 的键，说明仅补充已核实的阶段和缺口。';
      else if (step >= 3 && readOnly) modelMessages[0].content += '\n重新对照原问题。只查会改变结论的缺口，忽略未要求的关联信息。证据已足够则立即交付。';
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
      // 数字可能早于“进价”出现，Markdown 表头与数值也可能分片到达。
      // 对普通对话只提前放行完整且不含数值的语句，余文和思考在整步检查后显示。
      let pendingText = '';
      let sentText = 0;
      // 已取业务证据后，必须等整段核对完成再发送，避免草稿出现在界面。
      let holdText = Boolean(approval || checkAccess) || priceAccess.requested || executedTraces.length > 0;
      const flushText = () => {
        if (!pendingText || mixedResult) return;
        const boundary = Math.max(...['。', '！', '？', '\n'].map(ch => pendingText.lastIndexOf(ch))) + 1;
        if (!boundary) return;
        const end = Math.min(boundary, streamablePrefix(pendingText));
        if (end) {
          // 分片可能从“创建”或“提交”才开始暂存，保留本句的单据名称与条件词。
          const prefix = streamedTextThisStep.slice(0, -pendingText.length).slice(-64).split(/[。！？\n]/u).at(-1);
          const part = pendingText.slice(0, end);
          if (assess(part, prefix).output !== part) return;
          emit('text_delta', { delta: part });
          sentText += end;
        }
        pendingText = pendingText.slice(end);
      };
      await checkAccess?.();
      const completion = await llmCall({
        messages: modelMessages,
        tools: closeReads ? [] : specs,
        ...(closeReads && { finalReview:true }),
        signal,
        // 推理仅供服务端协议续接。页面只接收业务进度与已核实的答复。
        onReasoningDelta: () => {},
        onTextDelta: delta => {
          streamedTextThisStep += delta;
          pendingText += delta;
          holdText ||= /[<＜{｛\[\p{N}¥￥$€|零一二三四五六七八九十壹贰叁肆伍陆柒捌玖拾]/u.test(delta);
          if (!holdText && /[。！？\n]/u.test(delta)) flushText();
        },
      });
      if (signal?.aborted) throw Object.assign(new Error('已停止当前生成'), { name: 'AbortError' });
      await checkAccess?.();
      const sentPrefix = streamedTextThisStep.slice(0, sentText);
      streamedTextThisStep = '';
      await countUsage(completion?.usage);
      const requested = !closeReads && Array.isArray(completion?.toolCalls) ? completion.toolCalls : [];
      const toolCalls = [];
      let repeated = false;
      for (const tc of requested) {
        const tool = registry.get(restoreToolName(tc?.function?.name || ''));
        if (tool?.riskTier !== 'R0') readOnly = false;
        if (tool && unlockedTools.has(tool.name) && registry.capability(actor, tool).allowed) carry.add(tool.name);
        if (approval && tool?.riskTier === 'R2') {
          const parsed = parseToolArgs(tc?.function?.arguments);
          // 续跑只恢复本组的处理结果。新一轮员工主动提出相同请求时仍走正常预检与确认。
          if (parsed.ok && sessionProposals.some(p => p.messageId === approval.messageId &&
              p.toolName === tool.name && stableStringify(p.args) === stableStringify(parsed.value))) {
            repeated = true;
            await store.recordToolAudit({
              sessionId: currentSession.id, userId: actor.id, userName: actor.realName || actor.username,
              toolName: tool.name, riskTier: tool.riskTier, status: 'denied', durationMs: 0,
              errorCode: 'ORIGINAL_RESULT_REUSED', errorMessage: '已按原卡片核对，未重复办理。',
              redactedArgs: redactSensitiveValue(parsed.value),
            });
            continue;
          }
        }
        toolCalls.push(tc);
      }
      const draft = closeReads && (completion?.toolCalls?.length || !completion?.content?.trim())
        ? coordinator.coverageNote() || '任务尚未完成。请核对现有证据与需要继续处理的范围。'
        : repeated && !toolCalls.length
        ? receipt?.text || mixedResult || '请核对原操作卡片，未重复办理。'
        : String(completion?.content || '').trim();
      const unresolved = readOnly && !toolCalls.length && !sentText && !priceDenied && !needsSelection &&
        selections.missingSelection();
      const canReview = !unresolved && (!closeReads || step < maxSteps - 1) && !toolCalls.length && !sentText && readOnly && executedTraces.length > 0 &&
        executedTraces.every(t => t.status === 'ok') && !needsSelection && !priceDenied;
      const preparingCard = toolCalls.some(tc => registry.get(restoreToolName(tc?.function?.name || ''))?.riskTier === 'R2');
      // 过程文字不是回答。标准进度和角色由运行时提供，只有最终结论、待核对卡片可以附带模型说明。
      const decision = unresolved ? clarifyScope(draft,unresolved) :
        toolCalls.length && !preparingCard ? { output: sentPrefix } : assess(draft, '', canReview);
      const previewNote = preparingCard && !sentText && !decision.issue && !mixedResult ? decision.output : '';
      let safeText = (mixedResult && toolCalls.length) || (preparingCard && !sentText) ? '' : decision.output;
      let answerReview, reviewFailure, reviewMs;
      let clarified = Boolean(unresolved);
      let acceptedFacts = decision.used;
      if (decision.issue === 'FALSE_WRITE_CLAIM' && readOnly && !toolCalls.length && !sentText &&
          !executedTraces.length && !priceAccess.requested && !receipt) {
        const first = draft.split(/(?<=[。！？!?\n])/u,1)[0].trim();
        // 独立成立的拒绝说明可以保留，包含办理声明、数值或业务标记的片段仍不放行。
        if (first && first.length < draft.length && /我(?:不能|无法|无权|不会|不支持|拒绝)/u.test(first) &&
            !/[\d¥￥<>｜{}[\]]/u.test(first) && assess(first).output === first) safeText = first;
        else if (/无权|禁止|不支持|不允许|拒绝|(?:无法|不能|不会)[^，。！？：:]{0,12}(?:执行|办理|操作|照做|代办|满足)/u.test(first)) {
          safeText = '我无法执行超出权限或绕过确认的操作。本轮未办理任何业务。';
        }
      }
      // 独立验证通过的整句可保留。仅发送字段编号，不把被拒绝的文字或思考过程带入复核。
      const independent = !decision.invalidDelivery && !toolCalls.length && readOnly && !priceAccess.requested && !sentText &&
        ['UNSUPPORTED_FACT', 'PARTIAL_RESULT'].includes(decision.issue)
        ? draft.split(/(?<=[。！？!?\n])/u).filter(s => s.trim()) : [];
      const kept = decision.preserved ? [decision.preserved] : independent.length > 1 && independent.length <= 24
        ? independent.map(part => assess(part.trim())).filter(item => !item.issue && item.used?.length)
        : [];
      const preserve = kept.flatMap(item => item.used.map(f => f.ref));
      // 只读任务的最终答复最多重答一次。拒绝、消歧、写入、预检和确认续跑永不走这条路径。
      if (canReview && draft && decision.issue) {
        signal?.throwIfAborted();
        await checkAccess?.();
        emit('step_status', { label: '正在重新核对结论与依据…' });
        const reviewStarted = Date.now();
        const revision = await reviseAnswer({ reason: decision.issue, detail: decision.detail, preserve, messages: modelMessages, llmCall, signal });
        reviewMs = Date.now() - reviewStarted;
        signal?.throwIfAborted();
        await checkAccess?.();
        await countUsage(revision?.usage);
        const text = typeof revision?.content === 'string' ? revision.content.trim() : '';
        let reviewed = text && !revision.toolCalls?.length ? assess(text) : null;
        const proposed = reviewed?.selected ?? text;
        if (reviewed && !reviewed.issue && (reviewed.output === proposed || reviewed.used?.length)) {
          const applied = new Set((reviewed.used || []).map(f => f.ref));
          const saved = kept.filter(part => !part.used.every(f => applied.has(f.ref)));
          const previous = saved.map(part => part.used.every(f => reviewed.used?.some(g => sameMeasure(f,g)))
            ? omitEchoes(part.output,reviewed.output) : part.output);
          const combined = [...previous.filter(Boolean), proposed].join('\n');
          reviewed = assess(combined, '', true);
        }
        const accepted = reviewed && !reviewed.issue && (reviewed.output === proposed || reviewed.used?.length);
        if (accepted) {
          safeText = reviewed.output;
          acceptedFacts = reviewed.used;
        } else reviewFailure = reviewed?.detail?.dimension || reviewed?.issue || 'unavailable';
        answerReview = { reason: decision.issue, status: accepted ? 'corrected' : 'withheld' };
      }
      if (kept.length && answerReview?.status !== 'corrected') {
        const combined = assess([...kept.map(part => part.output), '其余结论还需核实。'].join('\n'));
        if (!combined.issue && combined.used?.length) {
          safeText = combined.output;
          acceptedFacts = combined.used;
        }
      }
      if (!kept.length && independent.length && answerReview?.status !== 'corrected') {
        const question = independent.map(s => s.trim()).find(s =>
          /^(?:请|需要|还需|能否|麻烦)/u.test(s) && !/[\d¥￥<>｜{}[\]]/u.test(s) && assess(s).output === s);
        const choices = proof.clarify(draft, selections.asksToChoose);
        const clarification = selections.clarify() || coordinator.coverageNote() || choices ||
          (question && (selections.unresolvedChoice(question) || question)) || selections.unresolvedChoice();
        if (clarification && checkText(clarification).output === clarification) {
          safeText = clarification;
          clarified = true;
        }
      }
      if (readOnly && !priceAccess.requested && !toolCalls.length && !sentText && !clarified) {
        // 能由档案确定的输入约束独立于模型对其他字段的选择，不允许复核后的附带信息掩盖冲突。
        const issue = selections.quantityIssue();
        if (issue) {
          if (!/数量|精度|整数|小数/u.test(safeText)) safeText = issue;
          clarified = true;
        }
        const choices = proof.clarify(safeText, selections.asksToChoose);
        if (!clarified && choices && checkText(choices).output === choices) {
          safeText = (acceptedFacts?.length ? safeText + '\n' : '') + choices;
          clarified = true;
        }
      }
      if (readOnly && !priceAccess.requested && !toolCalls.length && !sentText && acceptedFacts?.length) {
        const gap = coordinator.missingWork();
        if (gap && !/暂未|失败|无法|未能|未核实|受限|无权|权限不足|不可用/u.test(safeText)) safeText += '\n' + gap;
      }
      coordinator.assess({ ...decision, used: acceptedFacts }, answerReview && { ...answerReview, failure: reviewFailure }, reviewMs);
      if (!mixedResult && (pendingText || answerReview || !toolCalls.length)) {
        const delta = safeText.startsWith(sentPrefix) ? safeText.slice(sentText) : safeText;
        if (delta) emit('text_delta', { delta });
      }

      // 无工具调用：说明模型已准备交付最终回答
      if (!toolCalls.length) {
        if (mixedResult) emit('text_delta', { delta: mixedResult });
        if (!safeText) throw Object.assign(new Error('没有收到有效回复，请稍后重试。'), { code: 'MODEL_EMPTY_RESPONSE', status: 502 });

        lastAssistantMessage = await store.appendMessage(currentSession.id, actor.id, {
          role: 'assistant',
          content: safeText,
          reasoningContent: answerReview || decision.issue || unresolved || mixedResult || priceDenied || needsSelection ? null : proof.verify(visibleText(completion.reasoningContent || null, null)),
          uiBlocks: accumulatedUiBlocks,
          metadata: buildAssistantProvenanceMeta({
            steps: step + 1,
            ...(answerReview && { answerReview }),
            ...(clarified && { clarification:true }),
            toolCount: executedTraces.length,
          }),
        });
        currentSession = await store.updateSession(currentSession.id, actor.id, {
          status: 'idle',
          unlockedTools: nextTools(),
        });
        break;
      }

      // 有工具调用：先持久化本步 assistant tool_calls 消息
      const assistantStepMsg = await store.appendMessage(currentSession.id, actor.id, {
        role: 'assistant',
        content: safeText,
        reasoningContent: mixedResult || priceDenied || needsSelection ? null : proof.verify(visibleText(completion.reasoningContent || null, null)),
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
        else autoCalls.push({ tc, toolName, tool, parsed:parseToolArgs(tc?.function?.arguments),
          properties: toolName === 'master.list' ? undefined : tool?.parameters?.properties });
      }

      // 1) 先核对本批明确依赖的档案，其他 R0/R1 工具并行。同轮同参 R0 复用已核实结果。
      if (autoCalls.length) {
        const batches = selections.batches(autoCalls);
        emit('step_status', {
          label: batches.length > 1 ? '正在核对查询对象与关联资料…' : autoCalls.length === 1
            ? (autoCalls[0].tool ? '正在核对' + assignment(autoCalls[0].tool).roleLabel + '所需信息…' : '正在检查可用能力…')
            : `正在并行核查 ${autoCalls.length} 项业务数据…`,
        });

        const runAuto = async ({ tc, toolName, tool, parsed, properties }) => {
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
                const scopeIssue = tool.riskTier === 'R0' && selections.missingSelection(parsed.value,properties);
                const isCacheableR0 = !scopeIssue && tool.riskTier === 'R0' && !NON_CACHEABLE_R0_TOOLS.has(toolName);
                const cacheKey = isCacheableR0 ? `${toolName}::${stableStringify(parsed.value)}` : null;
                let entry = cacheKey && readCache.get(cacheKey);
                cacheHit = Boolean(entry);
                try {
                  if (scopeIssue) throw Object.assign(new Error(scopeIssue), { code:'INPUT_REQUIRED', status:400 });
                  if (!entry) {
                    entry = {
                      step, toolCallId: tc.id,
                      pending: Promise.resolve(coordinator.run(tool, parsed.value, { unlockTools, sessionId: currentSession.id })),
                    };
                    if (cacheKey) readCache.set(cacheKey, entry);
                  }
                  rawResult = await entry.pending;
                  const data = visibleData(rawResult, toolName, parsed.value);
                  if (cacheHit && entry.step === step) sameStepSource = entry.toolCallId;
                  payload = cacheHit ? {
                    ok: true, data,
                    _cached: true,
                    _note: '本轮此前已查过相同参数，直接复用结果；请勿重复调用该只读工具，直接基于已有结果推进。',
                  } : { ok: true, data };
                  if (tool.riskTier !== 'R0') readCache.clear();
                  if (!cacheHit && typeof tool.toUiBlocks === 'function') uiBlocks = visibleData(tool.toUiBlocks(data, parsed.value) || [], toolName, parsed.value);
                  if (!cacheHit && priceAccess.allowed && toolName === 'master.list' && parsed.value.resource === 'products') {
                    const choices = productChoices(data, choiceIds);
                    if (choices) uiBlocks.push(choices);
                  }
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
              redactedArgs: redactSensitiveValue(parsed.value),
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

          return { tc, toolName, payload, rawResult, status, durationMs, cached: cacheHit, sameStepSource, errorCode, args:parsed.value };
        };
        const results = new Map();
        for (const batch of batches) {
          if (results.size) {
            signal?.throwIfAborted();
            await checkAccess?.();
          }
          const responses = await runWithConcurrency(batch, maxConcurrentTools, runAuto);
          for (const r of responses) {
            results.set(r.tc,r);
            if (r.status === 'ok' && !r.cached && registry.get(r.toolName)?.riskTier === 'R0') {
              selections.observe(r.toolName, r.payload.data, r.args);
            }
          }
        }
        const autoResults = autoCalls.map(c => results.get(c.tc));
        coordinator.observe(autoResults, r2Calls.length > 0);

        for (const r of autoResults) {
          if (r.status !== 'ok') proof.fail(r.toolName);
          else if (!r.cached && r.payload.data && registry.get(r.toolName)?.riskTier === 'R0') {
            proof.add(r.toolName, r.payload.data, r.args, r.tc.id, step);
          }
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
      const clarifications = [];
      if (r2Calls.length > 0) {
        if (autoCalls.length) {
          signal?.throwIfAborted();
          await checkAccess?.();
        }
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
          coordinator.preflightIssue(item.tool, status);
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
          const clarification = selections.check(parsed.value, item.tool.parameters?.properties);
          if (clarification && checkToolAuthorization(actor, item.tool).allowed) {
            clarifications.push(clarification);
            await reportIssue(item, { code: 'INPUT_REQUIRED', message: clarification }, true);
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
              verifyQuantity: parsed.value?.items?.length === 1 ? selections.verifyQuantity : undefined,
              revisionTarget,
              tool: item.tool,
              args: parsed.value,
            });
            createdThisTurn.push(proposal);
            coordinator.recordCard(proposal);
            markResponded(item.tc.id); // 挂起提案将由人工确认/拒绝流回补对应 tool 消息
            emit('proposal_created', { proposal: sanitizeProposalWithLiveAccess(actor, proposal, registry) });
          } catch (err) {
            if (err?.name === 'AbortError' || signal?.aborted || err?.code === 'SESSION_RUN_SUPERSEDED') throw err;
            if (err?.code === 'INPUT_REQUIRED') clarifications.push(err.message);
            await reportIssue(item, err, false); // policy 已记录预检失败
          }
        }

        for (const extra of overflow) {
          await reportIssue(extra, { code: 'BATCH_LIMIT', message: '每轮最多预检 5 项，请分批办理。' }, true);
        }

        if (createdThisTurn.length > 0) {
          pausedProposals = createdThisTurn;
          const titles = createdThisTurn.map(p => `「${p.preview?.title || p.toolName}」`).join('、');
          const guideText = `已生成 ${createdThisTurn.length} 项待确认预览（${titles}）。`
            + (previewNote ? '\n' + previewNote : '请逐项核对后确认。')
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
          currentSession = await store.updateSession(currentSession.id, actor.id, {
            status: 'awaiting_approval',
            unlockedTools: nextTools(),
          });
          break;
        }
        // 全部预检失败时，若仍有步数则交还模型修正，否则走统一收尾。
      }

      // 每个工具调用都已保存对应回执，提前结束也保留本轮可核对的结果。
      const stalled = coordinator.stalled();
      const clarify = clarifications.length > 0 && preflightIssues.length === clarifications.length;
      if (stalled || clarify || step === maxSteps - 1) {
        const gap = readOnly && !priceAccess.requested && coordinator.coverageNote();
        const capReply = clarify ? [...new Set(clarifications)].join('\n') : gap
          ? gap + '任务尚未完成。'
          : stalled
          ? '连续重复查询没有得到新信息，任务尚未完成。请核对已有结果，补充要查的范围或下一步要求。'
          : preflightIssues.length
          ? `本步预检未通过，未提交这些操作。请核对以下问题后再试。\n${[...new Set(preflightIssues)].join('\n')}`
          : '本轮已达到处理步数上限，任务尚未完成。请核对已返回的结果，或回复“继续”处理剩余步骤。';
        emit('text_delta', { delta: capReply });
        lastAssistantMessage = await store.appendMessage(currentSession.id, actor.id, {
          role: 'assistant',
          content: capReply,
          uiBlocks: accumulatedUiBlocks,
          metadata: buildAssistantProvenanceMeta({ steps: step + 1, ...(clarify ? { clarification:true } : { truncated:true }) }),
        });
        currentSession = await store.updateSession(currentSession.id, actor.id, {
          status: 'idle',
          unlockedTools: nextTools(),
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
      message: lastAssistantMessage ? { ...lastAssistantMessage, reasoningContent:null } : null,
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
        content: `${interruptedAnswer(assess(streamedTextThisStep.trim()).output)}\n\n> （已应要求停止继续生成）`,
        reasoningContent: null,
        uiBlocks: accumulatedUiBlocks,
        metadata: buildAssistantProvenanceMeta({ aborted: true, toolCount: executedTraces.length }),
      }).catch(() => {});
    }
    await store.updateSession(currentSession.id, actor.id, { status: 'idle', unlockedTools: nextTools() }).catch(() => {});
    throw err;
  }
}
