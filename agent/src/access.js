// 小满历史业务数据实时权限与仓库范围统一裁决模块（F01 单一事实源）。
// 会话详情（GET /sessions/:id）、提案取消/审批/恢复响应、导出前复核及后续 Agent Loop 模型输入
// 全部复用本模块，保证同一员工权限或仓库范围变更后，三处对旧业务明细得出完全一致的可见性结论。
import { checkToolAuthorization, denialReply, hasPerm, isWarehouseInActorScope } from './perms.js';
import { sanitizeProposalForClient } from './policy.js';
import { restoreToolName } from './tools/registry.js';
import {
  SEARCH_TYPE_RECHECK_ENDPOINT,
  WAREHOUSE_SCOPED_SEARCH_TYPES,
  collectToolExecutionAuthMeta,
  evaluateToolActionAuthorization,
} from './tools/action-permissions.js';

const WAREHOUSE_KEYS = new Set([
  'warehouseId',
  'warehouse_id',
  'fromWarehouseId',
  'from_warehouse_id',
  'toWarehouseId',
  'to_warehouse_id',
  'currentWarehouseId',
  'current_warehouse_id',
  'sourceWarehouseId',
  'targetWarehouseId',
]);

const WAREHOUSE_LIST_KEYS = new Set(['warehouseIds', 'warehouse_ids', 'warehouseIdsSnapshot']);

function safeJsonParse(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(String(raw));
  } catch {
    return null;
  }
}

export function extractWarehouseIdsDeep(input, maxDepth = 6) {
  const ids = new Set();
  const seen = new Set();
  const visit = (node, depth) => {
    if (!node || typeof node !== 'object' || depth > maxDepth || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length && i < 200; i++) visit(node[i], depth + 1);
      return;
    }
    for (const [key, val] of Object.entries(node)) {
      if (WAREHOUSE_KEYS.has(key)) {
        const n = Number(val);
        if (Number.isSafeInteger(n) && n > 0) ids.add(n);
      } else if (WAREHOUSE_LIST_KEYS.has(key) && Array.isArray(val)) {
        for (const item of val) {
          const n = Number(item);
          if (Number.isSafeInteger(n) && n > 0) ids.add(n);
        }
      } else if (val && typeof val === 'object') {
        visit(val, depth + 1);
      }
    }
  };
  visit(input, 0);
  return [...ids];
}

function checkActionPermissions(actor, toolName, argsObj, contentObj) {
  return evaluateToolActionAuthorization(actor, toolName, argsObj, contentObj);
}

export function evaluateProposalLiveAccess(actor, proposal, toolRegistry) {
  const tool = toolRegistry.get(proposal?.toolName);
  if (!tool) {
    return { allowed: false, code: 'PROPOSAL_TOOL_UNAVAILABLE', message: `工具 ${proposal?.toolName || ''} 不可用` };
  }
  const auth = checkToolAuthorization(actor, tool);
  if (!auth.allowed) {
    return { allowed: false, code: 'PERMISSION_DENIED', message: denialReply(actor, auth.missing) };
  }
  const actionAuth = checkActionPermissions(actor, proposal?.toolName, proposal?.args, null);
  if (!actionAuth.allowed) {
    return actionAuth;
  }
  const whIds = new Set([
    ...(Array.isArray(proposal?.warehouseIdsSnapshot) ? proposal.warehouseIdsSnapshot.map(Number) : []),
    ...extractWarehouseIdsDeep(proposal?.args),
  ]);
  for (const wid of whIds) {
    if (Number.isSafeInteger(wid) && wid > 0 && !isWarehouseInActorScope(actor, wid)) {
      return {
        allowed: false,
        code: 'WAREHOUSE_SCOPE_DENIED',
        message: `目标仓库（#${wid}）已超出当前账号授权仓库范围`,
      };
    }
  }
  return { allowed: true };
}

export function sanitizeProposalWithLiveAccess(actor, proposal, toolRegistry) {
  if (!proposal) return null;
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

export function isUnrestrictedWarehouseActor(actor) {
  return Boolean(actor?.isSuper || actor?.unrestrictedWarehouseScope || actor?.warehouseIds === null);
}

export function isWarehouseScopeSnapshotCovered(actor, snapshot) {
  if (!snapshot) return true;
  if (isUnrestrictedWarehouseActor(actor)) {
    return true;
  }
  if (snapshot === 'ALL') return false;
  if (Array.isArray(snapshot)) {
    for (const rawId of snapshot) {
      const wid = Number(rawId);
      if (Number.isSafeInteger(wid) && wid > 0 && !isWarehouseInActorScope(actor, wid)) {
        return false;
      }
    }
    return true;
  }
  return true;
}

export function dedupeWarehouseScopeSnapshots(snapshots = []) {
  const out = [];
  const seen = new Set();
  for (const snap of snapshots) {
    if (!snap) continue;
    if (snap === 'ALL') {
      if (!seen.has('ALL')) {
        seen.add('ALL');
        out.push('ALL');
      }
      continue;
    }
    if (Array.isArray(snap)) {
      const normalized = [...new Set(snap.map(Number).filter(n => Number.isSafeInteger(n) && n > 0))].sort((a, b) => a - b);
      const key = normalized.join(',');
      if (!seen.has(key)) {
        seen.add(key);
        out.push(normalized);
      }
    }
  }
  return out;
}

function getSearchHitsFromContent(contentObj) {
  if (Array.isArray(contentObj?.data?.hits)) return contentObj.data.hits;
  if (Array.isArray(contentObj?.hits)) return contentObj.hits;
  return [];
}

function searchNeedsLegacyWarehouseRecheck(actor, argsObj, contentObj, metadata) {
  if (isUnrestrictedWarehouseActor(actor)) return false;
  const hasSnapshot = Boolean(
    metadata?.warehouseScopeSnapshot
    || (Array.isArray(metadata?.warehouseScopeSnapshots) && metadata.warehouseScopeSnapshots.length > 0),
  );
  if (hasSnapshot) return false;
  const reqType = argsObj?.type ? String(argsObj.type) : '';
  const hits = getSearchHitsFromContent(contentObj);
  const whHits = hits.filter(h => WAREHOUSE_SCOPED_SEARCH_TYPES.has(String(h?.type || '')));
  if (!WAREHOUSE_SCOPED_SEARCH_TYPES.has(reqType) && whHits.length === 0) return false;
  if (whHits.length > 0 && whHits.every(h => extractWarehouseIdsDeep(h).length > 0)) return false;
  return true;
}

function searchNeedsLegacyExpenseRecheck(actor, argsObj, contentObj, metadata) {
  if (!actor || actor.isSuper || hasPerm(actor, 'finance.expense.view.all')) return false;
  const reqType = argsObj?.type ? String(argsObj.type) : '';
  const hits = getSearchHitsFromContent(contentObj);
  const expenseHits = hits.filter(h => String(h?.type || '') === 'expense');
  if (reqType !== 'expense' && expenseHits.length === 0) return false;
  if (metadata?.expenseSelfOnlyUserId != null && actor.id != null && Number(metadata.expenseSelfOnlyUserId) === Number(actor.id)) {
    return false;
  }
  if (expenseHits.length > 0 && expenseHits.every(h => {
    const aid = h?.applicantId ?? h?.applicant_id ?? null;
    return aid != null && actor.id != null && Number(aid) === Number(actor.id);
  })) {
    return false;
  }
  return true;
}

function evaluateToolCallOrMessageAccess({ actor, toolName, argsObj, contentObj, metadata, linkedProposal, toolRegistry, liveRecheckVerdict = null }) {
  if (linkedProposal) {
    const propAccess = evaluateProposalLiveAccess(actor, linkedProposal, toolRegistry);
    if (!propAccess.allowed) return propAccess;
  }
  if (toolName) {
    const tool = toolRegistry.get(toolName);
    if (tool) {
      const auth = checkToolAuthorization(actor, tool);
      if (!auth.allowed) {
        return { allowed: false, code: 'PERMISSION_DENIED', message: denialReply(actor, auth.missing) };
      }
    }
    const actionAuth = checkActionPermissions(actor, toolName, argsObj, contentObj);
    if (!actionAuth.allowed) return actionAuth;
  }
  if (Array.isArray(metadata?.requiredPermissions) && metadata.requiredPermissions.length > 0) {
    const missing = metadata.requiredPermissions.filter(p => !hasPerm(actor, p));
    if (missing.length) {
      return { allowed: false, code: 'PERMISSION_DENIED', message: denialReply(actor, missing) };
    }
  }
  const snapshots = [
    ...(metadata?.warehouseScopeSnapshot ? [metadata.warehouseScopeSnapshot] : []),
    ...(Array.isArray(metadata?.warehouseScopeSnapshots) ? metadata.warehouseScopeSnapshots : []),
  ];
  for (const snap of snapshots) {
    if (!isWarehouseScopeSnapshotCovered(actor, snap)) {
      return {
        allowed: false,
        code: 'WAREHOUSE_SCOPE_DENIED',
        message: '历史数据涉及的授权仓库范围已收窄，已隐藏原明细',
      };
    }
  }
  const whIds = new Set([
    ...(Array.isArray(metadata?.warehouseIds) ? metadata.warehouseIds.map(Number) : []),
    ...extractWarehouseIdsDeep(argsObj),
    ...extractWarehouseIdsDeep(contentObj),
  ]);
  for (const wid of whIds) {
    if (Number.isSafeInteger(wid) && wid > 0 && !isWarehouseInActorScope(actor, wid)) {
      return {
        allowed: false,
        code: 'WAREHOUSE_SCOPE_DENIED',
        message: `涉及仓库（#${wid}）已超出当前账号授权仓库范围`,
      };
    }
  }
  // 兼容旧版 erp.search 记录（缺 warehouseScopeSnapshot / 缺报销归属）：
  // 能经实库重查且全部命中通过才放行，否则按最小权限 fail-closed 隐藏。
  if (toolName === 'erp.search' && contentObj) {
    const needsWh = searchNeedsLegacyWarehouseRecheck(actor, argsObj, contentObj, metadata);
    const needsExp = searchNeedsLegacyExpenseRecheck(actor, argsObj, contentObj, metadata);
    if (needsWh || needsExp) {
      if (liveRecheckVerdict !== true) {
        return {
          allowed: false,
          code: needsWh ? 'WAREHOUSE_SCOPE_DENIED' : 'PERMISSION_DENIED',
          message: needsWh
            ? '历史搜索记录缺少原仓库范围依据且未通过原单重核，已按当前授权范围隐藏'
            : '历史报销搜索记录无法确认归属本人，缺少 finance.expense.view.all 权限',
        };
      }
    }
  }
  // 兼容旧版经营简报记录（缺 warehouseScopeSnapshot）：限仓用户按最小权限隐藏
  if (toolName === 'analytics.query' && contentObj) {
    const action = argsObj?.action ?? contentObj?.data?.action ?? contentObj?.action;
    if (action === 'dashboard_briefing' && !isUnrestrictedWarehouseActor(actor) && snapshots.length === 0) {
      return {
        allowed: false,
        code: 'WAREHOUSE_SCOPE_DENIED',
        message: '历史经营简报缺少原仓库范围依据，已按当前授权范围隐藏',
      };
    }
  }
  return { allowed: true };
}

function filterUiBlocksForActor(actor, uiBlocks) {
  if (!Array.isArray(uiBlocks) || !uiBlocks.length) return [];
  const filtered = [];
  for (const block of uiBlocks) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'entity_links' && Array.isArray(block.items)) {
      const allowedItems = block.items.filter(it => !it?.permission || hasPerm(actor, it.permission));
      if (allowedItems.length) filtered.push({ ...block, items: allowedItems });
      continue;
    }
    const blockWhIds = extractWarehouseIdsDeep(block);
    if (blockWhIds.some(wid => !isWarehouseInActorScope(actor, wid))) continue;
    filtered.push(block);
  }
  return filtered;
}

const REDACTED_ASSISTANT_PLACEHOLDER = '（历史业务明细已隐藏：当前账号业务权限或仓库范围已变更，仅保留操作状态记录。）';

/**
 * 统一裁剪会话（会话摘要、历史消息、工具调用参数、正文/表格块与关联提案）。
 * 返回结果同时用于 GET /sessions/:id 和 runAgentLoop 模型上下文装配，保证完全一致。
 */
export function sanitizeSessionForLiveAccess({ actor, session, messages = [], proposals = [], toolRegistry, liveRecheckVerdicts = null }) {
  const proposalList = Array.isArray(proposals) ? proposals : [];
  const messageList = Array.isArray(messages) ? messages : [];

  const proposalAccessById = new Map();
  const proposalByToolCallId = new Map();
  const proposalsByMessageId = new Map();
  let anyProposalDenied = false;

  const sanitizedProposals = proposalList.map(p => {
    const access = evaluateProposalLiveAccess(actor, p, toolRegistry);
    proposalAccessById.set(p.id, access);
    if (!access.allowed) anyProposalDenied = true;
    if (p.toolCallId) proposalByToolCallId.set(p.toolCallId, p);
    if (p.messageId != null) {
      const arr = proposalsByMessageId.get(Number(p.messageId)) || [];
      arr.push(p);
      proposalsByMessageId.set(Number(p.messageId), arr);
    }
    return sanitizeProposalWithLiveAccess(actor, p, toolRegistry);
  });

  // 建立 toolCallId -> { toolName, argsObj } 索引，便于检查 tool 消息对应的原始入参
  const toolCallInfoById = new Map();
  for (const msg of messageList) {
    if (msg?.role === 'assistant' && Array.isArray(msg.toolCalls)) {
      for (const tc of msg.toolCalls) {
        if (!tc?.id) continue;
        toolCallInfoById.set(tc.id, {
          toolName: restoreToolName(tc?.function?.name || ''),
          argsObj: safeJsonParse(tc?.function?.arguments) || {},
        });
      }
    }
  }

  // 按 user 消息分轮（turn），只要同一轮存在任意失权的工具调用、工具结果或提案，
  // 该轮中助手写出的正文、推理过程、表格块与工具入参一并脱敏，避免经正文或续聊泄露。
  const turns = [];
  let currentTurn = [];
  for (const msg of messageList) {
    if (msg?.role === 'user' && currentTurn.length > 0) {
      turns.push(currentTurn);
      currentTurn = [];
    }
    currentTurn.push(msg);
  }
  if (currentTurn.length > 0) turns.push(currentTurn);

  let anyMessageDenied = false;
  let priorTurnDenied = false;
  let deniedBeforeSummary = false;
  const deniedTurnSeqs = new Set();
  const summaryThroughSeq = Number(session?.summaryThroughSeq || 0);
  const sanitizedMessages = [];

  for (const turn of turns) {
    let turnDenied = false;
    const deniedToolCallIds = new Set();

    for (const msg of turn) {
      if (msg?.role === 'assistant') {
        const linkedProps = msg.id != null ? (proposalsByMessageId.get(Number(msg.id)) || []) : [];
        for (const p of linkedProps) {
          if (!proposalAccessById.get(p.id)?.allowed) {
            turnDenied = true;
            if (p.toolCallId) deniedToolCallIds.add(p.toolCallId);
          }
        }
        if (Array.isArray(msg.toolCalls)) {
          for (const tc of msg.toolCalls) {
            const tcName = restoreToolName(tc?.function?.name || '');
            const tcArgs = safeJsonParse(tc?.function?.arguments) || {};
            const linkedProp = tc?.id ? proposalByToolCallId.get(tc.id) : null;
            const access = evaluateToolCallOrMessageAccess({
              actor,
              toolName: tcName,
              argsObj: tcArgs,
              contentObj: null,
              metadata: msg.metadata,
              linkedProposal: linkedProp,
              toolRegistry,
            });
            if (!access.allowed) {
              turnDenied = true;
              if (tc?.id) deniedToolCallIds.add(tc.id);
            }
          }
        }
        // 检查 assistant 自身 metadata 记录的来源工具、权限、仓库与跨轮引用上下文（P1-2）
        if (msg.metadata) {
          const metaAccess = evaluateToolCallOrMessageAccess({
            actor,
            toolName: null,
            argsObj: null,
            contentObj: null,
            metadata: msg.metadata,
            linkedProposal: null,
            toolRegistry,
          });
          if (!metaAccess.allowed) turnDenied = true;
          if (Array.isArray(msg.metadata.sourceTools)) {
            for (const st of msg.metadata.sourceTools) {
              const t = toolRegistry.get(st);
              if (t && !checkToolAuthorization(actor, t).allowed) turnDenied = true;
            }
          }
          if (Array.isArray(msg.metadata.proposalIds)) {
            for (const pid of msg.metadata.proposalIds) {
              if (proposalAccessById.has(pid) && !proposalAccessById.get(pid)?.allowed) turnDenied = true;
            }
          }
          if (msg.metadata.provenanceTracked === true) {
            if (Array.isArray(msg.metadata.contextTurnSeqs)) {
              for (const depSeq of msg.metadata.contextTurnSeqs) {
                if (deniedTurnSeqs.has(Number(depSeq))) {
                  turnDenied = true;
                  break;
                }
              }
            }
            if (Number(msg.metadata.usedSummaryThroughSeq || 0) > 0 && deniedBeforeSummary) {
              turnDenied = true;
            }
          } else if (priorTurnDenied) {
            // 兼容早于 provenanceTracked 的历史多轮回答：若前文已有失权回合，后续未声明干净上下文的回答同步脱敏
            turnDenied = true;
          }
        } else if (priorTurnDenied) {
          turnDenied = true;
        }
      } else if (msg?.role === 'tool') {
        const tcInfo = msg.toolCallId ? toolCallInfoById.get(msg.toolCallId) : null;
        const linkedProp = msg.toolCallId ? proposalByToolCallId.get(msg.toolCallId) : null;
        const contentObj = safeJsonParse(msg.content);
        const msgKey = msg.id != null ? `id:${msg.id}` : `seq:${msg.seq ?? ''}:tc:${msg.toolCallId ?? ''}`;
        const liveRecheckVerdict = liveRecheckVerdicts instanceof Map ? (liveRecheckVerdicts.get(msgKey) ?? null) : null;
        const access = evaluateToolCallOrMessageAccess({
          actor,
          toolName: msg.toolName || tcInfo?.toolName || null,
          argsObj: tcInfo?.argsObj || null,
          contentObj,
          metadata: msg.metadata,
          linkedProposal: linkedProp,
          toolRegistry,
          liveRecheckVerdict,
        });
        if (!access.allowed) {
          turnDenied = true;
          if (msg.toolCallId) deniedToolCallIds.add(msg.toolCallId);
        }
      }
    }

    if (turnDenied) {
      anyMessageDenied = true;
      priorTurnDenied = true;
      for (const m of turn) {
        const s = Number(m?.seq || 0);
        if (s > 0) deniedTurnSeqs.add(s);
      }
      if (summaryThroughSeq > 0 && turn.some(m => Number(m?.seq || 0) <= summaryThroughSeq)) {
        deniedBeforeSummary = true;
      }
    }

    for (const msg of turn) {
      if (turnDenied && msg?.role === 'tool') {
        sanitizedMessages.push({
          ...msg,
          content: JSON.stringify({
            redacted: true,
            status: 'redacted',
            reason: '当前账号业务权限或仓库范围已变更，历史明细已隐藏',
          }),
          redacted: true,
        });
      } else if (turnDenied && msg?.role === 'assistant') {
        const safeToolCalls = Array.isArray(msg.toolCalls)
          ? msg.toolCalls.map(tc => (
            deniedToolCallIds.has(tc?.id)
              ? { ...tc, function: { ...(tc.function || {}), arguments: '{}' } }
              : tc
          ))
          : msg.toolCalls;
        sanitizedMessages.push({
          ...msg,
          content: REDACTED_ASSISTANT_PLACEHOLDER,
          reasoningContent: null,
          toolCalls: safeToolCalls,
          uiBlocks: [],
          redacted: true,
        });
      } else if (msg?.role === 'assistant') {
        sanitizedMessages.push({
          ...msg,
          uiBlocks: filterUiBlocksForActor(actor, msg.uiBlocks),
        });
      } else {
        sanitizedMessages.push(msg);
      }
    }
  }

  // 会话摘要只要覆盖区间内存在失权消息/提案，或摘要存在但被汇总的早期消息不可核验且用户存在任一失权项，即整体隐藏摘要
  let sanitizedSession = session ? { ...session } : null;
  if (sanitizedSession && sanitizedSession.summaryText) {
    const earliestSeq = messageList.length ? Number(messageList[0]?.seq || 0) : Infinity;
    const summaryHistoryUnavailable = summaryThroughSeq > 0 && earliestSeq > summaryThroughSeq;
    const hasRestrictedScope = !actor?.isSuper && (
      (!actor?.unrestrictedWarehouseScope && actor?.warehouseIds !== null)
      || Array.isArray(actor?.permissions)
    );
    if (deniedBeforeSummary || anyProposalDenied || anyMessageDenied || (summaryHistoryUnavailable && hasRestrictedScope)) {
      sanitizedSession.summaryText = null;
      sanitizedSession.summaryRedacted = true;
    }
  }

  return {
    session: sanitizedSession,
    messages: sanitizedMessages,
    proposals: sanitizedProposals,
    anyRedacted: anyProposalDenied || anyMessageDenied || Boolean(sanitizedSession?.summaryRedacted),
  };
}

/**
 * 对缺少仓库范围快照或报销归属标记的旧版 erp.search 历史消息按原单 ID 重新调用当前后端核验。
 * 能定位原单且当前账号仍有权访问时放行；403/404/无法定位或缺少 client 时按最小权限 fail-closed 隐藏。
 */
async function recheckLegacySearchMessages({ actor, messages = [], client = null }) {
  const verdicts = new Map();
  if (!client || typeof client.get !== 'function' || !Array.isArray(messages) || !messages.length) {
    return verdicts;
  }

  const toolCallInfoById = new Map();
  for (const msg of messages) {
    if (msg?.role === 'assistant' && Array.isArray(msg.toolCalls)) {
      for (const tc of msg.toolCalls) {
        if (!tc?.id) continue;
        toolCallInfoById.set(tc.id, {
          toolName: restoreToolName(tc?.function?.name || ''),
          argsObj: safeJsonParse(tc?.function?.arguments) || {},
        });
      }
    }
  }

  const docCheckCache = new Map();
  const verifySingleHit = async (hit, checkWarehouse, checkExpenseSelf) => {
    const hitType = String(hit?.type || '').trim();
    const hitId = Number(hit?.id);
    const endpointBuilder = SEARCH_TYPE_RECHECK_ENDPOINT[hitType];
    if (!endpointBuilder || !Number.isSafeInteger(hitId) || hitId <= 0) {
      return false;
    }
    const cacheKey = `${hitType}:${hitId}:${checkWarehouse ? 'w' : ''}${checkExpenseSelf ? 'e' : ''}`;
    if (docCheckCache.has(cacheKey)) return docCheckCache.get(cacheKey);
    const task = (async () => {
      try {
        const doc = await client.get(endpointBuilder(hitId));
        if (!doc || typeof doc !== 'object' || Array.isArray(doc) || Number(doc.id) !== hitId) {
          return false;
        }
        if (checkWarehouse && !isUnrestrictedWarehouseActor(actor)) {
          if (hitType === 'transfer') {
            const fromWid = Number(doc.fromWarehouseId ?? doc.from_warehouse_id ?? 0);
            const toWid = Number(doc.toWarehouseId ?? doc.to_warehouse_id ?? 0);
            const known = [fromWid, toWid].filter(n => Number.isSafeInteger(n) && n > 0);
            if (!known.length || !known.some(wid => isWarehouseInActorScope(actor, wid))) return false;
          } else {
            const docWhIds = extractWarehouseIdsDeep(doc);
            if (docWhIds.some(wid => !isWarehouseInActorScope(actor, wid))) return false;
            if (hitType !== 'refund' && !docWhIds.length) return false;
          }
        }
        if (checkExpenseSelf && hitType === 'expense' && !actor?.isSuper && !hasPerm(actor, 'finance.expense.view.all')) {
          const aid = doc.applicantId ?? doc.applicant_id ?? null;
          if (aid != null && actor?.id != null && Number(aid) !== Number(actor.id)) return false;
        }
        return true;
      } catch {
        return false;
      }
    })();
    docCheckCache.set(cacheKey, task);
    return task;
  };

  for (const msg of messages) {
    if (msg?.role !== 'tool') continue;
    const tcInfo = msg.toolCallId ? toolCallInfoById.get(msg.toolCallId) : null;
    const toolName = msg.toolName || tcInfo?.toolName || null;
    if (toolName !== 'erp.search') continue;
    const contentObj = safeJsonParse(msg.content);
    if (!contentObj) continue;
    const argsObj = tcInfo?.argsObj || {};
    const needsWh = searchNeedsLegacyWarehouseRecheck(actor, argsObj, contentObj, msg.metadata);
    const needsExp = searchNeedsLegacyExpenseRecheck(actor, argsObj, contentObj, msg.metadata);
    if (!needsWh && !needsExp) continue;

    const msgKey = msg.id != null ? `id:${msg.id}` : `seq:${msg.seq ?? ''}:tc:${msg.toolCallId ?? ''}`;
    const hits = getSearchHitsFromContent(contentObj);
    if (!hits.length) {
      verdicts.set(msgKey, false);
      continue;
    }
    const targetHits = hits.filter(h => {
      const t = String(h?.type || '').trim();
      return (needsWh && WAREHOUSE_SCOPED_SEARCH_TYPES.has(t) && extractWarehouseIdsDeep(h).length === 0)
        || (needsExp && t === 'expense');
    });
    if (!targetHits.length) {
      verdicts.set(msgKey, false);
      continue;
    }
    const checks = await Promise.all(targetHits.map(h => {
      const t = String(h?.type || '').trim();
      return verifySingleHit(h, needsWh && WAREHOUSE_SCOPED_SEARCH_TYPES.has(t), needsExp && t === 'expense');
    }));
    verdicts.set(msgKey, checks.every(Boolean));
  }

  return verdicts;
}

/**
 * 异步统一裁剪会话（含旧版无快照搜索记录的原单重核），供 GET /sessions/:id、runAgentLoop 与 done 复用。
 */
export async function sanitizeSessionForLiveAccessAsync({
  actor,
  session,
  messages = [],
  proposals = [],
  toolRegistry,
  client = null,
}) {
  const liveRecheckVerdicts = await recheckLegacySearchMessages({ actor, messages, client });
  return sanitizeSessionForLiveAccess({
    actor,
    session,
    messages,
    proposals,
    toolRegistry,
    liveRecheckVerdicts,
  });
}

/**
 * 统一裁剪会话概览对象（用于 loop done 事件）。
 * 只要会话带有 summaryText，即走同一份 sanitizeSessionForLiveAccessAsync 实时裁决，避免旧摘要绕过会话详情脱敏暴露。
 */
export async function sanitizeSessionOverviewForLiveAccess({
  actor,
  session,
  store,
  toolRegistry,
  loadMessages,
  client = null,
}) {
  if (!session) return null;
  if (!session.summaryText) return { ...session };
  const [messages, proposals] = await Promise.all([
    loadMessages(store, session.id, actor.id, 0),
    store.listSessionProposals(session.id, actor.id),
  ]);
  const liveView = await sanitizeSessionForLiveAccessAsync({
    actor,
    session,
    messages,
    proposals,
    toolRegistry,
    client,
  });
  return liveView.session;
}

/**
 * 列表与改名等轻概览接口无需返回摘要字段，避免对每条会话加载全量历史消息与提案造成 N+1 读放大。
 */
export function stripSessionSummaryForOverview(session) {
  if (!session) return null;
  return { ...session, summaryText: null };
}

/**
 * 从本轮实际送入模型的未脱敏前文消息中汇总权限、仓库与回合序号依据，
 * 让不调工具直接引用前文明细的后续回答自动继承完整权限溯源（P1-2）。
 */
export function collectInheritedContextProvenance({ liveMessages = [], toolRegistry = null, actor = null }) {
  const requiredPermissions = new Set();
  const warehouseIds = new Set();
  const sourceTools = new Set();
  const scopeSnapshots = [];
  const contextTurnSeqs = new Set();

  const toolCallInfoById = new Map();
  for (const msg of liveMessages) {
    if (msg?.redacted) continue;
    if (msg?.role === 'assistant' && Array.isArray(msg.toolCalls)) {
      for (const tc of msg.toolCalls) {
        if (!tc?.id) continue;
        toolCallInfoById.set(tc.id, {
          toolName: restoreToolName(tc?.function?.name || ''),
          argsObj: safeJsonParse(tc?.function?.arguments) || {},
        });
      }
    }
  }

  for (const msg of liveMessages) {
    if (!msg || msg.redacted) continue;
    const seq = Number(msg.seq || 0);
    if ((msg.role === 'assistant' || msg.role === 'tool') && seq > 0) {
      contextTurnSeqs.add(seq);
    }
    const meta = msg.metadata || {};
    if (Array.isArray(meta.requiredPermissions)) {
      for (const p of meta.requiredPermissions) if (p) requiredPermissions.add(String(p));
    }
    if (Array.isArray(meta.warehouseIds)) {
      for (const wid of meta.warehouseIds) {
        const n = Number(wid);
        if (Number.isSafeInteger(n) && n > 0) warehouseIds.add(n);
      }
    }
    if (Array.isArray(meta.sourceTools)) {
      for (const st of meta.sourceTools) if (st) sourceTools.add(String(st));
    }
    if (meta.warehouseScopeSnapshot) scopeSnapshots.push(meta.warehouseScopeSnapshot);
    if (Array.isArray(meta.warehouseScopeSnapshots)) {
      for (const s of meta.warehouseScopeSnapshots) if (s) scopeSnapshots.push(s);
    }

    if (msg.role === 'tool') {
      const tcInfo = msg.toolCallId ? toolCallInfoById.get(msg.toolCallId) : null;
      const toolName = msg.toolName || tcInfo?.toolName || null;
      const contentObj = safeJsonParse(msg.content);
      if (toolName) {
        sourceTools.add(toolName);
        const tool = toolRegistry?.get?.(toolName) || null;
        const authMeta = collectToolExecutionAuthMeta({
          toolName,
          tool,
          argsObj: tcInfo?.argsObj || {},
          payload: contentObj,
          actor,
        });
        for (const p of authMeta.requiredPermissions) requiredPermissions.add(p);
        if (authMeta.warehouseScopeSnapshot) scopeSnapshots.push(authMeta.warehouseScopeSnapshot);
      }
      for (const wid of extractWarehouseIdsDeep({ args: tcInfo?.argsObj, content: contentObj })) {
        warehouseIds.add(wid);
      }
    }
  }

  return {
    requiredPermissions: [...requiredPermissions],
    warehouseIds: [...warehouseIds],
    warehouseScopeSnapshots: dedupeWarehouseScopeSnapshots(scopeSnapshots),
    sourceTools: [...sourceTools],
    contextTurnSeqs: [...contextTurnSeqs].sort((a, b) => a - b),
  };
}
