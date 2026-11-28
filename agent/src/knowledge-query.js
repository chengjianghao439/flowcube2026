// 专业知识库与公司业务规则问答模块（图 K2-knowledge）。
// 依托现有 product_categories（大分类/小分类树继承）与 product_items，只读 /api/knowledge/search。
import { hasPerm, PermissionDeniedError, denialReply } from './perms.js';
import { getTool } from './tools.js';

export const KNOWLEDGE_GRAPH = 'K2-knowledge';

const EXPLICIT_KB_PREFIX = /^(?:(?:小满|请|帮我|麻烦)[，,:：\s]*)*(?:查(?:一下|看|询)?|搜(?:一下)?|问(?:一下)?)\s*(?:知识库|产品知识|产品资料|选型手册|业务规则|公司规则)\s*[:：]?\s*(.+)$/;
const PRODUCT_TECH_QUESTION = /(?:配什么|怎么配|配型|选型|适用门板|门板厚度|开合角度|承重|安装尺寸|安装方式|钻孔|杯径|底座|直弯|中弯|大弯|全盖|半盖|内嵌|阻尼|快装|滑轨规格|三节轨|骑马抽|百隆|大一多).*(?:怎么|什么|多少|区别|参数|规格|建议|介绍|说明|配|选|用|能)/;
const BUSINESS_WRITE_OR_SYSTEM = /(?:开单|建单|做单|草稿|占库|核销|收款|付款|取消|作废|删除|发货|出库|审批|页面设计|状态机|天气|苹果公司)/;

/**
 * 识别明确的知识库查询或产品选型/配型专业咨询，避开既有库存查询、单据操作与页面设计讨论。
 */
export function knowledgeQueryRequest(text) {
  const t = String(text || '').trim();
  if (!t || BUSINESS_WRITE_OR_SYSTEM.test(t)) return null;
  if (/还剩|库存|有多少|补货|应收|欠款|简报|卡点/.test(t) && !EXPLICIT_KB_PREFIX.test(t)) return null;

  const explicit = EXPLICIT_KB_PREFIX.exec(t);
  if (explicit) {
    return {
      graph: KNOWLEDGE_GRAPH,
      query: explicit[1].trim() || t,
      docType: /业务规则|公司规则/.test(t) ? 'business_rule' : undefined,
    };
  }
  if (PRODUCT_TECH_QUESTION.test(t)) {
    return {
      graph: KNOWLEDGE_GRAPH,
      query: t,
      docType: 'product_knowledge',
    };
  }
  return null;
}

export async function runKnowledgeQuery(store, client, actor, text, params = {}) {
  const task = store.create({ graph: KNOWLEDGE_GRAPH, userText: text, actor });
  task.transition('DISAMBIGUATING');

  if (!hasPerm(actor, 'knowledge.view')) {
    const err = new PermissionDeniedError('knowledge.view', KNOWLEDGE_GRAPH);
    task.error = err.message;
    task.transition('FAILED_FINAL');
    store.save(task);
    return { task, reply: denialReply(actor, err) };
  }

  const query = String(params.query || text || '').trim();
  task.transition('DRY_RUNNING');

  let data;
  try {
    data = await getTool('knowledge.search').run(client, {
      query,
      categoryId: params.categoryId,
      productId: params.productId,
      docType: params.docType,
      limit: 5,
    }, actor);
  } catch (e) {
    task.error = e.message;
    task.transition('FAILED_FINAL');
    store.save(task);
    return { task, reply: `知识库检索失败：${e.message}` };
  }

  const hits = Array.isArray(data.hits) ? data.hits : [];
  const citations = hits.map(h => ({
    documentId: h.documentId,
    title: h.title,
    heading: h.heading || '',
    docType: h.docType,
    categories: (h.categories || []).map(c => c.fullPath || c.name).filter(Boolean),
    snippet: h.snippet,
  }));

  task.result = {
    query,
    matchedCategories: data.matchedCategories || [],
    citations,
    relatedProducts: data.relatedProducts || [],
    asOf: data.asOf,
  };
  task.transition('DONE');
  store.save(task);

  if (!hits.length) {
    return {
      task,
      result: task.result,
      reply: `知识库中暂未查到与「${query}」直接匹配的资料。可以在 [[知识库|/knowledge]] 中按对应商品大分类或小分类补充文档后再问我。`,
    };
  }

  const catSummary = data.matchedCategories?.length
    ? `（命中商品分类：${data.matchedCategories.slice(0, 4).join('、')}）`
    : '';
  const body = hits.slice(0, 3).map((h, idx) => {
    const scopeTag = h.categories?.length
      ? `[${h.categories.map(c => c.fullPath || c.name).join(' / ')}]`
      : '[全局规则]';
    const snippet = String(h.snippet || '').replace(/\s+/g, ' ').slice(0, 220);
    return `${idx + 1}. **${h.title}**${h.heading && h.heading !== h.title ? `（${h.heading}）` : ''} ${scopeTag}\n   ${snippet}`;
  }).join('\n');

  const productHint = data.relatedProducts?.length
    ? `\n\n对应分类下的现有商品资料：${data.relatedProducts.slice(0, 5).map(p => `${p.name}（${p.code}${p.spec ? ` / ${p.spec}` : ''}）`).join('、')}。如需查询这些商品的实时库存或开草稿单，可以直接告诉我商品名和仓库。`
    : '';

  return {
    task,
    result: task.result,
    reply: `根据知识库资料整理如下${catSummary}：\n${body}${productHint}`,
  };
}
