import { canViewPurchasePrice, createPriceEvidence, deniedPriceAnswer, explicitlyAsksPurchasePrice, hasPriceFigure,
  protectPriceText, withoutPurchasePrices } from './purchase-price.js';
import { safeName } from './presentation.js';
import { restoreToolName } from './tools/registry.js';

const hidden = '（进价已隐藏，需要核对时请重新询问。）';

export function summaryContainsPrice(message) {
  if (message?.summaryContainsPrice || message?.metadata?.priceAccess === 'granted') return true;
  if (message?.role === 'user') return explicitlyAsksPurchasePrice(message.content);
  return message?.role === 'assistant' && (hasPriceFigure(message.content) || hasPriceFigure(message.reasoningContent));
}

export function priceSafeSession(session, messages = []) {
  if (!session) return session;
  const view = { ...session };
  if (view.activeContext) view.activeContext = withoutPurchasePrices(view.activeContext);
  if (view.title) view.title = protectPriceText(view.title, '商品查询');
  // 旧版摘要可能省略“进价”标签只留下数字，不把这类摘要带入续聊。
  if (view.summaryText && (hasPriceFigure(view.summaryText) || messages.some(m =>
    m.seq <= view.summaryThroughSeq && summaryContainsPrice(m)))) {
    view.summaryText = null;
    view.summaryRedacted = true;
  }
  return view;
}

function projectJson(raw, name, args, prices) {
  try {
    const data = typeof raw === 'string' ? JSON.parse(raw) : raw;
    const projected = withoutPurchasePrices(data, name, args, prices);
    if (typeof raw !== 'string') return projected;
    // 保留协议允许的空格和原始字面量，避免无关字段被重写。
    const json = JSON.stringify(projected);
    return json === JSON.stringify(data) ? raw : json;
  } catch {
    return hasPriceFigure(raw) ? '{}' : raw;
  }
}

export function visibleToolCalls(calls) {
  return calls?.map(tc => {
    if (tc?.function?.arguments == null) return tc;
    const name = restoreToolName(tc.function.name || '');
    return { ...tc, function: { ...tc.function, arguments: projectJson(tc.function.arguments, name) } };
  }) ?? calls;
}

// 在常规权限与仓库核验之后处理可见副本。详情可重看本人明确问过且仍有权看的回复；
// 给模型续聊时，任何旧轮次（含审批续跑）都不能作为本轮价格来源。
export function priceSafeTurn({ actor, turn, modelInputId, callByToolMessage }) {
  const user = turn[0]?.role === 'user' ? turn[0] : null;
  const asked = explicitlyAsksPurchasePrice(user?.content);
  const sensitive = asked || turn.some(msg => msg.metadata?.priceAccess === 'granted');
  const current = modelInputId === undefined || (modelInputId != null && user?.id === modelInputId);
  const allowed = current && asked && canViewPurchasePrice(actor);
  const prices = allowed ? null : createPriceEvidence();
  return turn.map(msg => {
    if (msg.role === 'user') {
      const view = { ...msg };
      if (modelInputId !== undefined && msg.id !== modelInputId) view.content = protectPriceText(msg.content, hidden);
      if (msg.metadata?.activeContext) view.metadata = withoutPurchasePrices(msg.metadata);
      return view;
    }
    if (allowed && !msg.redacted) return msg;
    const omit = sensitive && msg.metadata?.priceAccess !== 'denied' && !msg.redacted;
    if (msg.role === 'tool') {
      // 同轮计算器等关联工具也可能直接返回无标签的数值。
      if (omit && modelInputId !== undefined && msg.toolName === 'master.list') {
        const ref = objectReference(msg);
        if (ref) return { ...msg, content: JSON.stringify({ ok: true, reference: ref, note: '仅保留对象，请重新查询最新事实。' }) };
      }
      if (omit) return { ...msg, content: JSON.stringify({ ok: false, code: 'PURCHASE_PRICE_HIDDEN', error: hidden }) };
      const call = callByToolMessage.get(msg);
      return { ...msg, content: projectJson(msg.content, msg.toolName || call?.toolName, call?.argsObj, prices) };
    }
    if (msg.role !== 'assistant') return msg;
    // 先前的明确询价也可能得到只有一个数字的答复。
    return {
      ...msg,
      content: msg.metadata?.priceAccess === 'denied' ? deniedPriceAnswer(msg.content, prices)
        : omit && msg.content ? hidden : protectPriceText(msg.content, hidden, prices),
      reasoningContent: omit ? null : protectPriceText(msg.reasoningContent, null, prices),
      toolCalls: omit && Array.isArray(msg.toolCalls)
        ? msg.toolCalls.map(tc => tc.function ? { ...tc, function: { ...tc.function, arguments: '{}' } } : tc)
        : visibleToolCalls(msg.toolCalls),
      uiBlocks: omit ? [] : withoutPurchasePrices(msg.uiBlocks),
      ...(omit && msg.metadata?.taskState && { metadata: { ...msg.metadata, taskState: undefined } }),
    };
  });
}

const purchaseDetails = new Set(['productName', 'productCode', 'spec', 'qty', 'unit', 'remark']);
const purchaseSummary = new Set(['供应商', '入库仓库', '预计到货日期', '备注', '商品行数']);

// 审批卡可由聊天、冲突响应、恢复、批量审批和旧会话返回。仅在主动查看接口读取原预览。
// 不裁剪存储中的预检、回执或执行参数。小计和总计也能反推出单价，必须同时隐藏。
export function priceSafeProposal(actor, card) {
  const visible = withoutPurchasePrices(card, card.toolName);
  if (card.toolName !== 'purchase.create_draft') return visible;
  const allowed = canViewPurchasePrice(actor);
  visible.exportable = allowed && card.exportable;
  const preview = visible.preview;
  if (!preview) return visible;
  visible.purchasePriceReview = allowed ? 'available' : 'denied';
  preview.exportable = visible.exportable;
  if (preview.summaryFields) preview.summaryFields = preview.summaryFields.filter(f => purchaseSummary.has(f.label));
  if (preview.table) {
    preview.table.columns = preview.table.columns.filter(c => purchaseDetails.has(c.key));
    preview.table.rows = preview.table.rows.map(row =>
      Object.fromEntries(Object.entries(row).filter(([key]) => purchaseDetails.has(key))));
  }
  // 只从原始预览识别固定来源，禁止把自由文本或金额带入折叠卡。
  if (preview.table && card.preview?.table?.rows?.some(r => r.priceSource)) {
    preview.table.columns.push({ key: 'priceSource', label: '价格来源' });
    preview.table.rows.forEach((row, i) => {
      const source = card.preview.table.rows[i];
      row.priceSource = ['商品默认进价', '供应商历史基本价', '指定采购价'].includes(source.priceSource)
        && Number(source.unitPrice) > 0 ? source.priceSource : '待核价';
    });
  }
  // 旧版提醒会把偏差比例和历史均价直接写入文字。
  if (preview.alerts) preview.alerts = preview.alerts.map(alert =>
    /单价较历史|单价.*%|[¥￥]|历史均价|上次采购价/u.test(alert.title + alert.detail)
      ? { ...alert, title: '请核对采购单价', detail: '请在确认前查看进价和计价单位。' }
      : alert);
  return visible;
}

// 只从已经过当前账号与仓域投影的成功工具消息恢复业务标识，不从自由文本猜测。
export function objectReference(message) {
  if (message.redacted || message.role !== 'tool') return null;
  try {
    const payload = JSON.parse(message.content);
    if (!payload?.ok) return null;
    const data = payload.reference && message.toolName === 'master.list'
      ? { resource: 'products', data: [{ ...payload.reference, id: payload.reference.productId }] }
      : payload.data;
    const text = value => protectPriceText(safeName(value).slice(0, 60), '');
    if (message.toolName === 'master.list' && data?.resource === 'products') {
      const rows = Array.isArray(data.data) ? data.data : data.data?.list;
      if (payload.truncated || data.priceSelectionRequired || data.truncated || data._list_truncated ||
          data.data?.hasMore || data.data?.truncated || Number(data.data?.pagination?.total ?? data.data?.total ?? 1) !== 1 ||
          Number(data.data?.pagination?.page ?? 1) !== 1 || rows?.length !== 1 || !Number.isSafeInteger(rows[0].id)) return null;
      const p = rows[0];
      return { productId: p.id, code: text(p.code), name: text(p.name), unit: text(p.unit), spec: text(p.spec) };
    }
    if (message.toolName === 'inventory.inspect' && Number.isSafeInteger(data?.productId)) {
      return { productId: data.productId, warehouseId: data.warehouseId, unit: text(data.unit) };
    }
    if (message.toolName === 'erp.get_document' && data?.detail?.orderNo) {
      return { orderNo: text(data.detail.orderNo), docType: text(data.docType) };
    }
  } catch { /* 不可解析的旧回执不用于续聊 */ }
  return null;
}

// 供应商可在新一轮切断旧工具链。只保留紧邻上轮经权限投影的唯一商品标识，
// 与页面定位一起作为不可信材料。名称、编号均不能提供新的授权或充当新价格。
export function lastObjectReference(messages) {
  const end = messages.findLastIndex(m => m.role === 'user');
  if (end <= 0) return;
  const prior = messages.slice(0,end);
  const refs = new Map();
  for (const msg of prior.slice(prior.findLastIndex(m => m.role === 'user') + 1)) {
    if (msg.role !== 'tool' || msg.toolName !== 'master.list' || msg.redacted) continue;
    const ref = objectReference(msg);
    if (!ref?.productId) continue;
    const { productId, code, name } = ref;
    refs.set(productId, { productId, code, name });
  }
  if (refs.size === 1) return refs.values().next().value;
}
