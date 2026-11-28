// 共享运行入口：不监听端口、不自行认证；HTTP 包装必须先提供当前身份和正式 API 客户端。
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { config } from './config.js';
import { buildHealth } from './health.js';
import { TaskStore } from './tasks.js';
import { handleMessage, confirmTask, changeSaleDraft, cancelDraftTask, resumeTask, deleteTask, deleteCompletedTasks } from './agent.js';
import { TOOLS } from './tools.js';
import { assertTaskAccess, listTaskViews, ownsTask, safeTaskView, sanitizePreview } from './task-access.js';
import { findHistoricalTask } from './history-resume.js';
import { conversationScope, createConversationJournal, isConversationId, taskConversationId } from './conversation-journal.js';
export { FlowClient } from './flow.js';

const failure = (status, message) => Object.assign(new Error(message), { status });

function response(out, store) {
  const view = out.task ? safeTaskView(out.task, store) : null;
  return { reply: out.preserveTask ? out.reply : view?.reply ?? out.reply,
    task: view ? { id: view.id, graph: view.graph, state: view.state, revision: view.revision, userText: view.userText, candidateKey: view.candidateKey,
      conversationId: view.conversationId,
      ...(view.reviewRequired ? { reviewRequired: true } : {}) } : null,
    preview: view?.state === 'AWAITING_CONFIRM' ? view.preview : sanitizePreview(out.preview), result: view?.result ?? out.result,
    candidates: view?.candidates ?? out.candidates, diffs: out.diffs, ...(out.detachTask ? { detachTask: true } : {}),
    ...(out.keepReferences ? { keepReferences: true } : {}),
    ...(out.historyLookup ? { historyLookup: true, historyQuery: out.historyQuery } : {}) };
}

export function openTaskStore(dataDir = config.dataDir) {
  return TaskStore.open(join(dataDir, 'tasks.json'));
}

export function createAgentRuntime({ dataDir, store = new TaskStore(join(dataDir ?? config.dataDir, 'tasks.json')), messageOptions = {} } = {}) {
  const executing = new Set();
  const conversationHistory = new Map();
  const observe = dataDir ? createConversationJournal(dataDir) : (_metadata, execute) => execute();

  function recordConversationTurn(conversationId, userText, replyText) {
    if (!conversationId || !userText || !replyText) return;
    const list = conversationHistory.get(conversationId) || [];
    list.push({ role: 'user', content: String(userText).slice(0, 600) });
    list.push({ role: 'assistant', content: String(replyText).slice(0, 600) });
    conversationHistory.set(conversationId, list.slice(-10));
    if (conversationHistory.size > 200) {
      const oldest = conversationHistory.keys().next().value;
      if (oldest) conversationHistory.delete(oldest);
    }
  }

  function observeRequest(actor, operation, { message, taskId, conversationId: requestedId }, execute) {
    let owned;
    if (taskId) {
      try {
        const task = store.get(taskId);
        if (task && ownsTask(task, actor)) owned = task;
      } catch { /* The actual request still performs its task lookup and returns its own error. */ }
    }
    const conversationId = taskConversationId(owned) ?? requestedId ?? randomUUID();
    return observe({ actor, operation, conversationId, message, taskId: owned?.id }, () =>
      conversationScope.run(conversationId, async () => ({ ...await execute(), conversationId })));
  }

  return {
    async dispatch({ method, pathname, body = {}, actor, client, onProgress }) {
      if (!actor?.username) throw failure(401, '请先登录极序 Flow');
      if (method === 'GET' && pathname === '/health') return { ...buildHealth(), flow: client.baseUrl };
      if (method === 'GET' && pathname === '/tools') return { tools: Object.entries(TOOLS).map(([name, tool]) => ({ name, level: tool.level, desc: tool.desc })) };
      if (method === 'GET' && pathname === '/me') return { realName: actor.realName, roleName: actor.roleName, warehouseScope: actor.unrestrictedWarehouseScope ? '全部仓库' : `${actor.warehouseIds.length} 个仓库` };
      if (method === 'GET' && pathname === '/tasks') {
        const { choices, restricted } = findHistoricalTask(store, actor, {});
        return { tasks: listTaskViews(store, actor), resumeAmbiguous: choices.length > 1 || (restricted && choices.length === 1) };
      }
      if (method === 'DELETE' && pathname === '/tasks/completed') {
        return deleteCompletedTasks(store, actor);
      }
      if (method === 'POST' && (!body || typeof body !== 'object' || Array.isArray(body))) throw failure(400, '请求内容格式不正确');
      if (method === 'POST' && pathname === '/chat') {
        const { message, taskId, choiceId, previousTaskId, referenceTaskId, candidateKey, historyLookup, historyQuery, conversationId } = body;
        if (typeof message !== 'string' || !message.trim() || message.length > 4000) throw failure(400, '请输入 1 至 4000 字的任务说明');
        if (taskId != null && (typeof taskId !== 'string' || !/^[\w-]{1,100}$/.test(taskId))) throw failure(400, '任务编号无效');
        if (previousTaskId != null && (typeof previousTaskId !== 'string' || !/^[\w-]{1,100}$/.test(previousTaskId))) throw failure(400, '上一条任务编号无效');
        if (referenceTaskId != null && (taskId || typeof referenceTaskId !== 'string' || !/^[\w-]{1,100}$/.test(referenceTaskId))) throw failure(400, '引用任务编号无效');
        if (candidateKey != null && (typeof candidateKey !== 'string' || !/^[a-f\d]{64}$/.test(candidateKey))) throw failure(400, '候选列表版本无效');
        if ((historyLookup != null && typeof historyLookup !== 'boolean') ||
            (historyQuery != null && (!historyLookup || typeof historyQuery !== 'string' || historyQuery.length > 4000))) throw failure(400, '续办查询格式无效');
        if (choiceId != null && (!taskId || !['number', 'string'].includes(typeof choiceId) || !/^[1-9]\d{0,15}$/.test(String(choiceId)))) throw failure(400, '候选编号无效，请从原任务候选中选择');
        if (conversationId != null && !isConversationId(conversationId)) throw failure(400, '会话编号无效');
        const metadata = { message, taskId: taskId ?? referenceTaskId, conversationId };
        const lock = `chat:${actor.id ?? actor.username}`;
        if (executing.has(lock)) return observeRequest(actor, 'chat', metadata, () => {
          throw failure(409, '上一条请求仍在处理中，请稍候');
        });
        executing.add(lock);
        try {
          const out = await observeRequest(actor, 'chat', metadata, async () => {
            const activeCid = conversationScope.getStore();
            const history = activeCid ? (conversationHistory.get(activeCid) || []) : [];
            onProgress?.('正在分析你的需求…');
            const handled = await handleMessage(store, client, actor, message, {
              ...messageOptions, taskId, previousTaskId, referenceTaskId,
              choiceId, candidateKey, historyLookup, historyQuery, history, onProgress,
            });
            const formatted = response(handled, store);
            recordConversationTurn(activeCid, message, formatted.reply);
            return formatted;
          });
          return out;
        } finally { executing.delete(lock); }
      }
      const match = pathname.match(/^\/tasks\/([\w-]{1,100})(?:\/(confirm|sale-draft|cancel|resume|export-data))?$/);
      if (match) {
        const [, taskId, operation] = match;
        if (method === 'GET' && !operation) return { task: safeTaskView(assertTaskAccess(store.get(taskId), actor, store), store, true) };
        if (method === 'DELETE' && !operation) return observeRequest(actor, 'delete', { taskId }, () => deleteTask(store, taskId, actor));
        if (method === 'GET' && operation === 'export-data') {
          const task = assertTaskAccess(store.get(taskId), actor, store);
          if (!['B-sale-draft', 'C-purchase-draft', 'C2-manual-purchase-draft'].includes(task.graph)) {
            throw failure(400, '当前任务不支持导出草稿文件');
          }
          if (!['AWAITING_CONFIRM', 'DONE'].includes(task.state)) {
            throw Object.assign(new Error('当前草稿尚未就绪或已失效，请重新试算后再导出'), { status: 409, code: 'DRAFT_EXPORT_NOT_READY' });
          }
          if (task.state === 'AWAITING_CONFIRM' && task.previewExpired()) {
            throw Object.assign(new Error('草稿预览已过期，请先重新核对生成新版后再导出'), { status: 409, code: 'PREVIEW_EXPIRED' });
          }
          const preview = sanitizePreview(task.preview);
          if (!preview) throw failure(409, '缺少可导出的草稿预览数据');
          const isSale = task.graph === 'B-sale-draft';
          const sections = isSale
            ? [{
                title: preview.title || '销售草稿',
                counterpartyLabel: '客户',
                counterpartyName: preview.customer?.name || '',
                warehouseName: preview.warehouseName || '',
                lines: (preview.lines || []).map(l => ({
                  productCode: l.productCode || '',
                  productName: l.productName || '',
                  articleNumber: l.articleNumber || '',
                  spec: l.spec || '',
                  color: l.color || '',
                  unit: l.unit || '',
                  qty: Number(l.qty || 0),
                  unitPrice: l.unitPrice != null ? Number(l.unitPrice) : (l.unitPriceCents != null ? Number(l.unitPriceCents) / 100 : 0),
                  lineAmountCents: l.lineAmountCents != null ? Number(l.lineAmountCents) : Math.round(Number(l.qty || 0) * Number(l.unitPrice ?? (Number(l.unitPriceCents || 0) / 100)) * 100),
                  priceSourceLabel: l.priceSource?.level || '',
                  remark: l.remark || '',
                })),
                totalCents: Number(preview.totalCents ?? 0),
              }]
            : (preview.drafts || []).map((draft, idx) => ({
                title: preview.drafts.length > 1 ? `采购草稿-${idx + 1}` : (preview.title || '采购草稿'),
                counterpartyLabel: '供应商',
                counterpartyName: draft.supplierName || preview.supplier?.name || '',
                warehouseName: draft.warehouseName || preview.warehouseName || '',
                lines: (draft.lines || []).map(l => ({
                  productCode: l.productCode || '',
                  productName: l.productName || '',
                  articleNumber: l.articleNumber || '',
                  spec: l.spec || '',
                  color: l.color || '',
                  unit: l.unit || '',
                  qty: Number(l.qty || 0),
                  unitPrice: l.unitPrice != null ? Number(l.unitPrice) : (l.unitPriceCents != null ? Number(l.unitPriceCents) / 100 : 0),
                  lineAmountCents: l.lineAmountCents != null ? Number(l.lineAmountCents) : Math.round(Number(l.qty || 0) * Number(l.unitPrice ?? (Number(l.unitPriceCents || 0) / 100)) * 100),
                  priceSourceLabel: l.priceSource?.level || '',
                  remark: l.remark || '',
                })),
                totalCents: Number(draft.totalCents ?? 0),
              }));
          return {
            taskId: task.id,
            graph: task.graph,
            orderType: isSale ? 'sale' : 'purchase',
            templateType: isSale ? 1 : 2,
            state: task.state,
            revision: Number(task.revision || 1),
            operatorName: actor.realName || actor.username || '',
            builtAt: preview.builtAt || task.updatedAt || task.createdAt,
            expiresAt: preview.expiresAt || null,
            grandTotalCents: Number(preview.grandTotalCents ?? preview.totalCents ?? sections.reduce((s, x) => s + x.totalCents, 0)),
            orderNo: task.result?.orderNo || task.result?.orders?.map(o => o.orderNo).filter(Boolean).join('、') || null,
            sections,
          };
        }
        if (method === 'POST' && operation) return observeRequest(actor, operation, { taskId }, async () => {
          const task = assertTaskAccess(store.get(taskId), actor, store);
          if (operation === 'resume') return response(await resumeTask(store, client, task.id, actor), store);
          const { action, revision } = body;
          if (operation === 'confirm') {
            if (revision != null && (!Number.isSafeInteger(revision) || revision < 0)) throw failure(400, '预览版本无效');
            return response(await confirmTask(store, client, task.id, actor, { revision }), store);
          }
          if (operation === 'cancel') {
            if (revision != null && (!Number.isSafeInteger(revision) || revision < 0)) throw failure(400, '预览版本无效');
            return response(await cancelDraftTask(store, task.id, actor, { revision }), store);
          }
          if (!['reselect', 'cancel'].includes(action) || !Number.isSafeInteger(revision) || revision < 0) throw failure(400, '销售草稿操作或预览版本无效');
          return response(await changeSaleDraft(store, task.id, actor, { action, revision }), store);
        });
      }
      throw failure(404, '接口不存在');
    },
  };
}
