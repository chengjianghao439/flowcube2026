// 小满 2.0 单一统一 Agent Loop（参考 Codex / Claude Code Harness 架构）：
// - 无前置正则路由、无硬编码意图分类、无固定任务图；
// - 原生流式推理 + 并行只读工具调用 + R2 写入自动挂起生成通用确认卡 + 确认/拒绝后无缝续跑。
import { config } from './config.js';
import { streamModelCompletion, callFastModel } from './llm.js';
import {
  buildSystemPrompt,
  buildModelMessages,
  compactToolResultForModel,
  maybeCompactSession,
} from './context.js';
import { checkToolAuthorization, denialReply } from './perms.js';
import { redactSensitiveValue } from './guards.js';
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
  if (typeof rawArgs === 'object') return { ok: true, value: rawArgs };
  try {
    const parsed = JSON.parse(String(rawArgs));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return { ok: true, value: parsed };
    return { ok: false, error: '工具参数必须是 JSON 对象' };
  } catch (err) {
    return { ok: false, error: `工具参数 JSON 解析失败：${err.message}` };
  }
}

function canonicalJson(val) {
  if (val === null || val === undefined) return 'null';
  if (typeof val !== 'object') return JSON.stringify(val);
  if (Array.isArray(val)) return `[${val.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(val).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalJson(val[k])}`).join(',')}}`;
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
  if (!session || (session.title && session.title !== '新对话')) return;
  const cleanText = stripUntrustedBlocks(userText) || String(userText || '').trim();
  const fallback = cleanText.replace(/\s+/g, ' ').slice(0, 28) || '新对话';
  try {
    const res = await fastLlmCall({
      signal,
      messages: [
        { role: 'system', content: '请为下面这条极序 ERP 对话生成一个不超过 16 个字的简洁中文标题，只输出标题本身，不要引号或标点。' },
        { role: 'user', content: cleanText.slice(0, 400) },
      ],
    });
    const title = (res?.content || '').trim().replace(/^["'「《]+|["'」》]+$/g, '').slice(0, 36) || fallback;
    await store.updateSession(session.id, session.userId, { title });
  } catch {
    await store.updateSession(session.id, session.userId, { title: fallback }).catch(() => {});
  }
}

export async function loadAllMessagesSince(store, sessionId, userId, startAfterSeq = 0, { pageSize = 500, maxPages = 50 } = {}) {
  const all = [];
  let cursor = Math.max(0, Number(startAfterSeq) || 0);
  for (let page = 0; page < maxPages; page++) {
    const batch = await store.listMessages(sessionId, userId, { afterSeq: cursor, limit: pageSize });
    if (!Array.isArray(batch) || !batch.length) break;
    all.push(...batch);
    const lastSeq = Number(batch[batch.length - 1]?.seq || 0);
    if (batch.length < pageSize || lastSeq <= cursor) break;
    cursor = lastSeq;
  }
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
  hasSucceededWrite = false,
  llmCall = streamModelCompletion,
  fastLlmCall = callFastModel,
  emit = () => {},
  signal,
  maxSteps = config.maxSteps,
  maxConcurrentTools = config.maxConcurrentTools,
}) {
  let currentSession = await store.updateSession(session.id, actor.id, { status: 'running' });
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
  const readCache = new Map(); // 单轮只读工具短期去重缓存（写操作后清空）
  let wroteBusinessData = Boolean(hasSucceededWrite);
  let lastAssistantMessage = null;
  let pausedProposals = [];
  let streamedTextThisStep = '';
  let streamedReasoningThisStep = '';
  let unrespondedToolCalls = [];

  // 首轮先写简洁兜底标题，不阻塞主链路；完成后在后台异步精炼标题
  const needsBackgroundTitle = Boolean(triggerText && (!currentSession.title || currentSession.title === '新对话'));
  if (needsBackgroundTitle) {
    const cleanTrigger = stripUntrustedBlocks(triggerText) || String(triggerText).trim();
    const immediateTitle = cleanTrigger.replace(/\s+/g, ' ').slice(0, 28) || '新对话';
    currentSession = await store.updateSession(currentSession.id, actor.id, { title: immediateTitle });
  }

  try {
    for (let step = 0; step < maxSteps; step++) {
      if (signal?.aborted) {
        const abortErr = new Error('已停止当前生成');
        abortErr.name = 'AbortError';
        throw abortErr;
      }

      const [allPersistedMessages, sessionProposals] = await Promise.all([
        loadAllMessagesSince(store, currentSession.id, actor.id, 0),
        store.listSessionProposals(currentSession.id, actor.id),
      ]);
      const liveView = await sanitizeSessionForLiveAccessAsync({
        actor,
        session: currentSession,
        messages: allPersistedMessages,
        proposals: sessionProposals,
        toolRegistry: registry,
        client,
      });
      const persistedMessages = liveView.messages.filter(m => Number(m.seq || 0) > Number(currentSession.summaryThroughSeq || 0));
      let activeSummaryText = liveView.session?.summaryText || null;
      const { specs, names } = registry.getActiveToolSpecs(actor, [...unlockedTools]);
      let systemPrompt = buildSystemPrompt({
        actor,
        activeContext: currentSession.activeContext,
        memoryItems,
        experienceItems,
        sessionSummary: activeSummaryText,
        activeToolNames: names,
      });

      // 必要时自动压缩历史上下文（使用实时权限脱敏后的消息，防止已撤权业务明细进入摘要）
      const compacted = await maybeCompactSession({
        store,
        session: { ...currentSession, summaryText: activeSummaryText },
        persistedMessages,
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
          activeToolNames: names,
        });
      }

      const modelMessages = buildModelMessages({
        systemPrompt,
        persistedMessages,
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
        usedSummaryThroughSeq: activeSummaryText ? Number(currentSession.summaryThroughSeq || 0) : 0,
      };

      emit('step_status', { label: step === 0 ? '正在规划执行方案…' : '正在整理分析结果…' });
      streamedTextThisStep = '';
      streamedReasoningThisStep = '';
      const completion = await llmCall({
        messages: modelMessages,
        tools: specs,
        signal,
        onReasoningDelta: delta => {
          streamedReasoningThisStep += delta;
          emit('reasoning_delta', { delta });
        },
        onTextDelta: delta => {
          streamedTextThisStep += delta;
          emit('text_delta', { delta });
        },
      });
      streamedTextThisStep = '';
      streamedReasoningThisStep = '';

      if (completion.usage) {
        currentSession = await store.updateSession(currentSession.id, actor.id, {
          addInputTokens: completion.usage.inputTokens,
          addOutputTokens: completion.usage.outputTokens,
        });
      }

      const toolCalls = Array.isArray(completion.toolCalls) ? completion.toolCalls : [];

      // 无工具调用：说明模型已准备交付最终回答
      if (!toolCalls.length) {
        let finalText = String(completion.content || '').trim();
        const check = verifyResponseGrounding({ content: finalText, hasSucceededWrite: wroteBusinessData });
        if (!check.ok && check.safeNote) {
          finalText += check.safeNote;
          emit('text_delta', { delta: check.safeNote });
        }

        lastAssistantMessage = await store.appendMessage(currentSession.id, actor.id, {
          role: 'assistant',
          content: finalText || '已完成核查，如还需要进一步处理请告诉我。',
          reasoningContent: completion.reasoningContent || null,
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
        content: completion.content || '',
        reasoningContent: completion.reasoningContent || null,
        toolCalls,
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
      if (autoCalls.length > 0) {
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
          let status = 'ok';
          let errorCode = null;
          let errorMessage = null;
          let uiBlocks = [];
          let cacheHit = false;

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
              } else {
                const isCacheableR0 = tool.riskTier === 'R0' && !NON_CACHEABLE_R0_TOOLS.has(toolName);
                const cacheKey = isCacheableR0 ? `${toolName}::${canonicalJson(parsed.value)}` : null;
                if (cacheKey && readCache.has(cacheKey)) {
                  cacheHit = true;
                  const cached = readCache.get(cacheKey);
                  payload = {
                    ok: true,
                    data: cached.data,
                    _cached: true,
                    _note: '本轮此前已查过相同参数，直接复用结果；请勿重复调用该只读工具，直接基于已有结果推进。',
                  };
                } else {
                  try {
                    const data = await tool.run(client, parsed.value, actor, { unlockTools, sessionId: currentSession.id });
                    payload = { ok: true, data };
                    if (cacheKey) {
                      readCache.set(cacheKey, { data });
                    } else if (tool.riskTier !== 'R0') {
                      readCache.clear();
                    }
                    if (typeof tool.toUiBlocks === 'function') {
                      uiBlocks = tool.toUiBlocks(data, parsed.value) || [];
                    }
                  } catch (err) {
                    status = err?.status === 403 ? 'denied' : 'error';
                    errorCode = err?.code || 'TOOL_EXECUTION_ERROR';
                    errorMessage = err?.message || '工具调用失败';
                    payload = { ok: false, code: errorCode, error: errorMessage, data: err?.data ?? null };
                  }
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

          return { tc, toolName, payload, status, durationMs, cached: cacheHit, args: parseToolArgs(tc?.function?.arguments).value };
        });

        for (const r of autoResults) {
          executedTraces.push({ toolName: r.toolName, status: r.status, durationMs: r.durationMs, cached: r.cached });
          const whIds = extractWarehouseIdsDeep({ args: r.args, payload: r.payload });
          for (const wid of whIds) turnWarehouseIds.add(wid);
          const authMeta = collectToolExecutionAuthMeta({
            toolName: r.toolName,
            tool: registry.get(r.toolName),
            argsObj: r.args,
            payload: r.payload,
            actor,
          });
          for (const perm of authMeta.requiredPermissions) turnRequiredPermissions.add(perm);
          if (authMeta.warehouseScopeSnapshot) turnWarehouseScopeSnapshots.push(authMeta.warehouseScopeSnapshot);
          await store.appendMessage(currentSession.id, actor.id, {
            role: 'tool',
            toolCallId: r.tc.id,
            toolName: r.toolName,
            content: compactToolResultForModel(r.toolName, r.payload),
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
      if (r2Calls.length > 0) {
        const batch = r2Calls.slice(0, 5);
        const overflow = r2Calls.slice(5);
        emit('step_status', {
          label: batch.length === 1
            ? `正在试算并生成「${batch[0].tool.label}」待确认预览…`
            : `正在试算并生成 ${batch.length} 项待确认业务预览…`,
        });

        const createdThisTurn = [];
        for (const item of batch) {
          const parsed = parseToolArgs(item.tc?.function?.arguments);
          if (!parsed.ok) {
            await store.appendMessage(currentSession.id, actor.id, {
              role: 'tool',
              toolCallId: item.tc.id,
              toolName: item.toolName,
              content: JSON.stringify({ ok: false, code: 'INVALID_TOOL_ARGS', error: parsed.error }),
            });
            markResponded(item.tc.id);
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
              tool: item.tool,
              args: parsed.value,
            });
            createdThisTurn.push(proposal);
            markResponded(item.tc.id); // 挂起提案将由人工确认/拒绝流回补对应 tool 消息
            emit('proposal_created', { proposal: sanitizeProposalWithLiveAccess(actor, proposal, registry) });
          } catch (err) {
            const errPayload = {
              ok: false,
              code: err?.code || 'PREFLIGHT_FAILED',
              error: err?.message || '写入前核验未通过',
              data: err?.data ?? null,
            };
            emit('tool_result', {
              toolCallId: item.tc.id,
              toolName: item.toolName,
              label: item.tool.label,
              status: err?.status === 403 ? 'denied' : 'error',
              durationMs: 0,
              error: errPayload.error,
            });
            await store.appendMessage(currentSession.id, actor.id, {
              role: 'tool',
              toolCallId: item.tc.id,
              toolName: item.toolName,
              content: JSON.stringify(errPayload),
            });
            markResponded(item.tc.id);
          }
        }

        for (const extra of overflow) {
          await store.appendMessage(currentSession.id, actor.id, {
            role: 'tool',
            toolCallId: extra.tc.id,
            toolName: extra.toolName,
            content: JSON.stringify({ ok: false, code: 'BATCH_LIMIT', error: '单轮最多同时生成 5 项待确认提案，请先确认前 5 项后再继续' }),
          });
          markResponded(extra.tc.id);
        }

        if (createdThisTurn.length > 0) {
          pausedProposals = createdThisTurn;
          if (!String(assistantStepMsg.content || '').trim()) {
            const titles = createdThisTurn.map(p => `「${p.preview?.title || p.toolName}」`).join('、');
            const guideText = createdThisTurn.length === 1
              ? `已根据核实结果为您准备好 ${titles} 待确认预览，请核对下方卡片明细后点击确认；如需修改数量、价格或仓库，可直接回复调整意见。`
              : `已根据核实结果为您并行准备好 ${createdThisTurn.length} 项待确认预览（${titles}），请逐项核对后确认，或点击「一键全部确认」。`;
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
        // 本轮全部 R2 均预检失败 → 将错误交还模型，进入下一步由模型自主修正或向用户说明
        continue;
      }

      // 步数耗尽兜底
      if (step === maxSteps - 1) {
        const capReply = '我已完成多轮实时核查，但本次目标步骤较多，为避免超时已暂告一段落。你可以告诉我“继续”以接着推进剩余步骤。';
        emit('text_delta', { delta: capReply });
        lastAssistantMessage = await store.appendMessage(currentSession.id, actor.id, {
          role: 'assistant',
          content: capReply,
          uiBlocks: accumulatedUiBlocks,
          metadata: buildAssistantProvenanceMeta({ steps: maxSteps, truncated: true }),
        });
        currentSession = await store.updateSession(currentSession.id, actor.id, {
          status: 'idle',
          unlockedTools: [...unlockedTools],
        });
      }
    }

    const rawLatestSession = await store.getSession(currentSession.id, actor.id);
    const latestSession = await sanitizeSessionOverviewForLiveAccess({
      actor,
      session: rawLatestSession,
      store,
      toolRegistry: registry,
      loadMessages: loadAllMessagesSince,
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
    if (needsBackgroundTitle) {
      void maybeGenerateTitle({
        store,
        session: { ...currentSession, title: '新对话' },
        userText: triggerText,
        fastLlmCall,
      }).catch(() => {});
    }
    return result;
  } catch (err) {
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
        content: `${streamedTextThisStep.trim()}\n\n> （已应要求停止继续生成）`,
        reasoningContent: streamedReasoningThisStep || null,
        uiBlocks: accumulatedUiBlocks,
        metadata: buildAssistantProvenanceMeta({ aborted: true, toolCount: executedTraces.length }),
      }).catch(() => {});
    }
    await store.updateSession(currentSession.id, actor.id, { status: 'idle', unlockedTools: [...unlockedTools] }).catch(() => {});
    throw err;
  }
}
