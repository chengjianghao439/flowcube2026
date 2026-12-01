// 小满历史业务数据实时权限与仓库范围统一裁决模块（F01 单一事实源）。
// 会话详情（GET /sessions/:id）、提案取消/审批/恢复响应、导出前复核及后续 Agent Loop 模型输入
// 全部复用本模块，保证同一员工权限或仓库范围变更后，三处对旧业务明细得出完全一致的可见性结论。
import { checkToolAuthorization, denialReply, hasAnyPerm, hasPerm, isWarehouseInActorScope } from './perms.js';
import { sanitizeProposalForClient } from './policy.js';
import { restoreToolName } from './tools/registry.js';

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

const ACTION_PERMISSION_RULES = {
  'orders.query': {
    field: 'orderType',
    map: {
      sale: ['sale.order.view'],
      purchase: ['purchase.order.view'],
      sale_return: ['return.order.view'],
      purchase_return: ['return.order.view'],
      transfer: ['transfer.order.view'],
      stockcheck: ['stockcheck.view'],
      disposal: ['inventory.disposal.view'],
    },
  },
  'warehouse.query': {
    field: 'action',
    map: {
      task_stats: ['warehouse.task.view'],
      sorting_bin_pending: ['warehouse.task.assign'],
      warehouse_tasks: ['warehouse.task.view'],
      inbound_tasks: ['inbound.order.view'],
      sale_fulfillment: ['sale.order.view', 'warehouse.task.view'],
      logistics: ['logistics.view'],
      print_diagnose: ['print.job.view'],
      overdue_containers: ['inventory.view'],
    },
  },
  'finance.query': {
    field: 'action',
    map: {
      party_ledger: ['payment.view'],
      unsettled_payments: ['payment.view'],
      payment_records: ['payment.view'],
      receipts: ['payment.view'],
      statements: ['payment.view'],
      statement_candidates: ['payment.view'],
      aging: ['payment.view'],
      refunds: ['refund.order.view'],
      supplier_refunds: ['supplier.refund.view'],
      expense_claims: ['finance.expense.view'],
      backfills: ['finance.period.backfill', 'finance.period.backfill.approve'],
    },
  },
  'analytics.query': {
    field: 'action',
    map: {
      sale_trade: ['sale.order.view'],
      purchase_trade: ['purchase.order.view'],
      profit_analysis: ['report.view'],
      purchase_price_trend: ['report.view'],
      supplier_price_history: ['purchase.order.view'],
      customer_profile: ['sale.order.view'],
      supplier_profile: ['purchase.order.view'],
      dashboard_briefing: ['dashboard.view'],
    },
  },
  'inventory.query': {
    field: 'action',
    map: {
      reservations: ['inventory.view', 'report.view'],
      aging: ['inventory.view', 'report.view'],
    },
    requireAll: true,
  },
  'entities.search': {
    field: 'entityType',
    map: {
      product: ['product.view'],
      customer: ['customer.view'],
      supplier: ['supplier.view'],
      warehouse: ['warehouse.view'],
      carrier: ['logistics.view', 'sale.order.view'],
      account: ['finance.account.view', 'payment.view'],
    },
  },
};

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
  const rule = ACTION_PERMISSION_RULES[toolName];
  if (!rule) return { allowed: true };
  const rawAction = argsObj?.[rule.field]
    ?? contentObj?.data?.[rule.field]
    ?? contentObj?.[rule.field]
    ?? (toolName === 'orders.query' ? (argsObj?.orderType ?? contentObj?.data?.orderType) : null);
  if (!rawAction) return { allowed: true };
  const perms = rule.map[String(rawAction)];
  if (!perms || !perms.length) return { allowed: true };
  if (rule.requireAll) {
    const missing = perms.filter(p => !hasPerm(actor, p));
    return missing.length ? { allowed: false, code: 'PERMISSION_DENIED', message: denialReply(actor, missing) } : { allowed: true };
  }
  if (!hasAnyPerm(actor, perms)) {
    return { allowed: false, code: 'PERMISSION_DENIED', message: denialReply(actor, [perms.join(' 或 ')]) };
  }
  return { allowed: true };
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

function evaluateToolCallOrMessageAccess({ actor, toolName, argsObj, contentObj, metadata, linkedProposal, toolRegistry }) {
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
export function sanitizeSessionForLiveAccess({ actor, session, messages = [], proposals = [], toolRegistry }) {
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
  let deniedBeforeSummary = false;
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
        // 检查 assistant 自身 metadata 记录的来源工具与仓库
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
        }
      } else if (msg?.role === 'tool') {
        const tcInfo = msg.toolCallId ? toolCallInfoById.get(msg.toolCallId) : null;
        const linkedProp = msg.toolCallId ? proposalByToolCallId.get(msg.toolCallId) : null;
        const contentObj = safeJsonParse(msg.content);
        const access = evaluateToolCallOrMessageAccess({
          actor,
          toolName: msg.toolName || tcInfo?.toolName || null,
          argsObj: tcInfo?.argsObj || null,
          contentObj,
          metadata: msg.metadata,
          linkedProposal: linkedProp,
          toolRegistry,
        });
        if (!access.allowed) {
          turnDenied = true;
          if (msg.toolCallId) deniedToolCallIds.add(msg.toolCallId);
        }
      }
    }

    if (turnDenied) {
      anyMessageDenied = true;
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
