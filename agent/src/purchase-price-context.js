import { canViewPurchasePrice, createPriceEvidence, deniedPriceAnswer, explicitlyAsksPurchasePrice, hasPriceFigure,
  protectPriceText, withoutPurchasePrices } from './purchase-price.js';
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
  // 旧版提醒会把偏差比例和历史均价直接写入文字。
  if (preview.alerts) preview.alerts = preview.alerts.map(alert =>
    /单价较历史|单价.*%|[¥￥]|历史均价|上次采购价/u.test(alert.title + alert.detail)
      ? { ...alert, title: '请核对采购单价', detail: '请在确认前查看进价和计价单位。' }
      : alert);
  return visible;
}
