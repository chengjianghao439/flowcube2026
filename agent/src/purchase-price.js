// 这里只裁决聊天字段的可见性，不选择工具，也不改变订单或预检使用的价格。
// 与 backend/src/modules/assistant/order-check.service.js 的 canViewCost 一致。
// 各工具原有的业务权限、仓库、单据等限制仍须同时满足。
import { hasAnyPerm } from './perms.js';
import { toCents } from './guards.js';

export function canViewPurchasePrice(actor) {
  return hasAnyPerm(actor, ['purchase.order.view', 'report.view']);
}

// 只识别本轮员工明确提出的取价请求。提及字段、代拟话术、比较、计算和写单都不构成许可。
const priceTerm = /采购单(?:上|里|中)?的?单价|(?:进货|拿货|采购|购入|买入|进厂|入库|(?<![跟推改])进|供货|供货商|供应商)(?:含税|未税|不含税|历史|最新|参考|结算|的)?(?:单价|均价|价格?|成本)|成本(?:单价|价格?)|(?:单位|单件|平均|参考|商品)成本(?:价格?|单价)?|供应商报价|(?:purchase|buy)(?:unit)?price|(?:average|avg|unit|purchase)cost|costprice/u;
const quoted = /<untrusted_data\b[^>]*>[\s\S]*?(?:<\/untrusted_data\s*>|$)|<untrusted_data\b[^\n]*|^\s*>[^\n]*|```[\s\S]*?(?:```|$)|`[^`\n]*`|“[^”]*”|‘[^’]*’|「[^」]*」|『[^』]*』|"[^"\n]*"|'[^'\n]*'/gimu;
const normalize = text => String(text || '').normalize('NFKC').toLowerCase()
  .replace(/[\p{Cf}\t *_~`]/gu, '').replaceAll('進', '进').replaceAll('價', '价').replaceAll('採購', '采购');
// 先排除转述、否定、设置和运算，再要求明确的取价动词、疑问句或简短的商品询价。
const negative = /不(?:要|能|用|需|许|必|准|可|应该|想|打算|是|问|查|看|报|给|说|提|展示|显示|透露|含(?!税|运费)|包括|涉及)|没(?:有)?(?:让|问|查|要)|(?<!分|类|区|特|识|个)别|勿|无需|禁止|避免|隐藏|屏蔽|保密|省略|泄[漏露]|不得|切忌|严禁|除非|假如|如果|例如|do(?:n't|not)|without|hide/u;
const thirdParty = /(?:客户|顾客|客人|对方|供应商|同事|老板|他|她|有人)(?:们)?(?:发来|在问|想问|问|说|让|要求|希望|想知道|想看|要|咨询|消息|:)|转发|原文|原话|引文|引用|备注|示例|(?:回复|转告|告诉|发给|给)(?:给)?(?:客户|顾客|客人|对方|他|她)|发给(?!我)|代我|聊天记录|粘贴/u;
const aboutPrice = /权限|有权|字段|为什么|怎么(?:把|说|报|写|能)|什么是|什么意思|设置|规则|能不能看|能否查看|是否|有没有|能看到|包含|提到|提过|涉及|讨论|见过|问过|报了|报出[过了]|说[过了的]|问的|下次|以后|主动|记得|whatisa(?:purchase|buy)price/u;
const calculation = /按|依据|根据|基于|(?<!可)以|用|比较|对比|相比|高于|低于|超过|接近|等于|更新|改动|填写|写上|记录|修改|录入|调整|保留|算上|扣除/u;
const askVerb = /^(?:小满)?(?:麻烦|请|可以|能|帮我|给我|我想|我要|我需要|再|直接|只|顺便|你|能否)*(?:查|看|核对|问|报|说一下|说下|告诉我|列出|显示|展示|提供|发给我|发我|是多少|howmuch|tellme|whatis(?:the)?|showme)|^(?:我想(?:要|知道)|我要|我需要)/u;
const amountQuestion = /^(?:到底|现在|目前|大概|具体|分别|各)?(?:是|为|要)?(?:多少(?:钱|元)?(?:一[个件副套箱包米支根])?|几块(?:钱)?|几元|几毛|什么价|啥价|啥|什么)(?:呢|吗|呀|啊|吧)?$/u;

function shortItemRequest(before) {
  if (!before) return true;
  // 允许“滑轨进价”“A-13 进价”。带有叙述或动作的长句必须有明确的取价动词。
  if (/[我你他她人有无会是否能把给对从去过用指含要需说问提报看查做想让到将限制露漏省减加写示该怎谈讲知]/u.test(before)) return false;
  return /^(?:[\p{Script=Han}]{1,4}|(?:(?:这|那)[款个]|货号)?[a-z0-9][a-z0-9._/-]{0,40})(?:的)?$/u.test(before);
}

export function explicitlyAsksPurchasePrice(message) {
  if (typeof message !== 'string') return false;
  const text = normalize(message.normalize('NFKC').replace(quoted, '，'));
  if (negative.test(text) || thirdParty.test(text) || aboutPrice.test(text)) return false;
  return text.split(/[。!?;,\n]/u).some(part => {
    if (/(?:多少钱|几块钱?)(?:进|拿|采购|买入)(?:的|的货|货的)(?:呢|啊)?$|(?:进|拿|买入)的多少钱(?:呢|啊)?$/u.test(part)) return true;
    const match = part.match(priceTerm);
    if (!match) return false;
    const before = part.slice(0, match.index);
    if (calculation.test(before)) return false;
    const after = part.slice(match.index + match[0].length)
      .replace(/^(?:和|与|以及|、)(?:售价|卖价|销售价|零售价|批发价|库存|毛利|成本价)/u, '');
    if (amountQuestion.test(after) || /^(?:发给我|发我|给我|告诉我|报给我|给我看看|趋势|走势|明细|历史)(?:一下|吗|吧)?$/u.test(after)) return true;
    if (!/^(?:呢|吗|呀|啊|吧|一下)?$/u.test(after)) return false;
    return askVerb.test(before) || shortItemRequest(before);
  });
}

export function purchasePriceAccess(actor, message, approval = null) {
  const requested = !approval && explicitlyAsksPurchasePrice(message);
  return { requested, allowed: requested && canViewPurchasePrice(actor) };
}

export const PRICE_HIDDEN = '本轮未展示进价。需要核对时，请明确询问具体商品的进价。';
export const PRICE_DENIED = '当前账号没有查看进价的权限。';

export function priceInstructions(access) {
  if (access.allowed) return '本轮员工明确询问了进价且具备成本查看权限。仅按本轮授权工具核实的具体商品和口径回答，不得猜测、引用前次价格或扩大至其他商品。';
  return '本轮禁止披露、暗示或反推采购进价、成本单价及历史进货报价。包括正文、表格、推理、工具参数、链接和报价说明。不要从金额、库存估值、毛利或历史对话倒算。'
    + (access.requested ? PRICE_DENIED + '直接告知权限不足，仍可回答其他有权查看的内容。'
      : '一般问价只提供售价或客户适用价。问库存、采购情况、给客户报价时不要主动提及进价。');
}

function referencesPrice(text) {
  return priceTerm.test(text) || /成本|历史基本价|采购报价|进了多少钱|进的价|进货多少|拿货多少/u.test(text)
    || /(?:进货|采购|供应商|供货方|拿货|购入|进厂|入库)[^。!?\n]{0,18}(?:报价|价格|单价|均价|[每一][件个箱副米])/u.test(text)
    || /(?:供应商|供货方)[^。!?\n]{0,10}(?:拿|给|报|卖)[^。!?\n]{0,6}[¥￥0-9]/u.test(text)
    || /(?:进货|拿货|采购时)(?:是|为|花了)?[¥￥]?\d+(?:\.\d+|元|块)/u.test(text)
    || /(?:元|块钱?|¥|[0-9])(?:每?[副件个套箱米支根包])?(?:进的|进货|进仓|拿的|拿货|买入|购入|采购的)/u.test(text);
}

export function hasPriceFigure(text) {
  if (typeof text !== 'string') return false;
  const normalized = normalize(text);
  if (/^「[^」]*」售价低于参考成本$/u.test(normalized) && !referencesPrice(normalized.split('」')[0])) return false;
  return referencesPrice(normalized)
    && /[\p{N}¥$€]|[零一二三四五六七八九十百千万两壹贰叁肆伍陆柒捌玖拾]+(?:点|元|块|角|毛|分|圆)|(?:成本|价)(?:是|为|:)?[零一二三四五六七八九十百千万两壹贰叁肆伍陆柒捌玖拾]/u.test(normalized);
}

// 只在单轮内比对查询到的单价及其常见显示精度，不写回上下文或审计。
// 公开售价可能恰好和进价相同；库存件数、货号等也不因数字相同而被隐藏。
export function createPriceEvidence() {
  const hidden = new Set();
  const visible = new Set();
  return {
    record(value, restricted) {
      if (typeof value !== 'number' && typeof value !== 'string') return;
      const n = Number(value);
      if (!Number.isFinite(n) || n <= 0) return;
      const target = restricted ? hidden : visible;
      target.add(n);
      try { target.add(toCents(n) / 100); } catch { /* 仍按原值核对 */ }
    },
    containsHidden(text) {
      if (!hidden.size || typeof text !== 'string') return false;
      const line = normalize(text);
      for (const hit of line.matchAll(/\d+(?:,\d{3})*(?:\.\d+)?/gu)) {
        const n = Number(hit[0].replaceAll(',', ''));
        if (!hidden.has(n) || visible.has(n)) continue;
        const left = line.slice(Math.max(0, hit.index - 8), hit.index);
        const right = line.slice(hit.index + hit[0].length);
        if (/[¥$€]$|价(?:是|为|:)?$/u.test(left) || /^(?:元|块|圆|\/[件个副套米箱])/u.test(right)) return true;
        if (/^(?:件|个|副|套|米|箱|包|支|条|款|张|笔|行|单|%)/u.test(right)) continue;
        if (!left || hit[0].includes('.') || /[每一][副件个套米箱]$/u.test(left)) return true;
      }
      return false;
    },
  };
}

// 模型可能将表头和数字分开，或先写价格再解释含义。对受影响的表格不按单个分片放行。
// 混合回复只保留可独立识别的公开业务句。表格不可按标点分割，防止剩下无标题的数字。
function publicClauses(text, evidence) {
  if (/[|\t]/u.test(text)) return '';
  return text.split(/(?<=[。！？；;，,\n])/u)
    .filter(part => !referencesPrice(normalize(part)) && !evidence?.containsHidden(part)
      && /^[^\p{N}¥￥$€]*(?:售价|销售价|客户价|零售价|批发价|建议报价|库存|可售|在库|现存|可用量|已发货|未发货|规格|型号|商品编码)/u.test(part))
    .join('').trim().replace(/[,，;；]$/u, '。');
}

export function protectPriceText(text, fallback = PRICE_HIDDEN, evidence) {
  if (!hasPriceFigure(text) && !evidence?.containsHidden(text)) return text;
  return publicClauses(text, evidence) || fallback;
}

export function interruptedAnswer(text) {
  // 模型可能还没来得及输出数值的含义。对未完成的数字只保留能独立判断的公开信息。
  return /[\p{N}¥￥$€]/u.test(text) ? publicClauses(text) : protectPriceText(text, '');
}

export function deniedPriceAnswer(text, evidence) {
  if (!text) return text;
  return [PRICE_DENIED, publicClauses(text, evidence)].filter(Boolean).join('\n');
}

const normalizedKey = key => key.toLowerCase().replace(/[_\s.-]/gu, '');
const costField = /costprice|unitcost|avgcost|averagecost|purchasecost|costperunit|costbasisprice|^(?:last|latest|default|base|current|weighted|reference|estimated|inbound|inventory|product|standard|ref|old|new|actual|return|recent)?cost(?:yuan|cents)?$/u;
const buyPriceField = /(?:purchase|purchasing|buy|buyin|supplier|inbound|procurement|stockin|supply|buying)(?:unit|avg|base)?price|^(?:inprice|unitvalue|valuationunitprice)$/u;
const isPriceKey = field => costField.test(field) || buyPriceField.test(field) || priceTerm.test(field);
const purchaseField = /^(?:(?:base|entry|last|avg|previous|current|new|old|latest|original|ref|return|historical|min|max|weighted|suggested|reference|taxincluded)*(?:unit)?price(?:yuan|cents)?|lineamount(?:yuan|cents)?|subtotal|pricehistory|pricechanges)$/u;
const lineValue = /^(?:amount|grandtotal|totalamount|totalcents|totalyuan)(?:cents|yuan)?$/u;
const priceContext = new Set(['purchase', 'purchase_return', 'purchaseReturn', 'purchase_order', 'purchase_trade',
  'supplier_price_history', 'purchase_price_trend', 'supplier_profile', 'inbound_task', 'inbound_tasks',
  'procurement_plan', 'replenishment', 'disposal', 'disposals', 'aging', 'logs', 'stock_overview', 'cost']);

function isPurchaseRow(row) {
  return [row.docType, row.domain, row.action, row.resource, row.orderType, row.bizType, row.priceType,
    row.price_type, row.refType, row.type].some(value => priceContext.has(value));
}

export function isPriceOnlyAction(toolName, args) {
  return toolName === 'analytics.query' && ['purchase_price_trend', 'supplier_price_history'].includes(args?.action);
}

// 只投影用于对话的副本，原始预检、金额、业务请求、回执指纹不变。按上下文区分采购单价与销售单价。
export function withoutPurchasePrices(value, toolName = '', args = {}, evidence) {
  const draft = toolName === 'purchase.create_draft';
  function visit(row, purchase, depth) {
    if (typeof row === 'string') return protectPriceText(row, '（已隐藏内部价格）');
    if (!row || typeof row !== 'object') return row;
    if (depth > 40) return null;
    if (Array.isArray(row)) return row.map(item => visit(item, purchase, depth + 1));
    const inside = purchase || isPurchaseRow(row);
    // 采购统计、账龄和应付汇总不是商品进价。只遮住可直接反算的行金额及采购确认卡的合计。
    const line = draft || row.unitPrice != null || row.unit_price != null || row.qty != null
      || row.quantity != null || row.entryQty != null || Array.isArray(row.items);
    // 旧的表格块可能用 c1 等无语义列名，先从表头找出对应列，再同步裁掉单元格。
    const hiddenColumns = Array.isArray(row.columns) && Array.isArray(row.rows)
      ? new Set(row.columns.filter(c => referencesPrice(normalize(c?.label)) || isPriceKey(normalizedKey(String(c?.key)))).map(c => c.key))
      : null;
    const labeledPrice = row.label && referencesPrice(normalize(row.label));
    const sensitiveAlert = row.title && referencesPrice(normalize(row.title)) && hasPriceFigure('进价 ' + (row.detail || ''));
    const output = {};
    for (const [key, v] of Object.entries(row)) {
      if (hiddenColumns?.size && key === 'columns') {
        output.columns = visit(v.filter(c => !hiddenColumns.has(c?.key)), inside, depth + 1);
        continue;
      }
      if (hiddenColumns?.size && key === 'rows') {
        output.rows = visit(v.map(item => Object.fromEntries(Object.entries(item || {}).filter(([k]) => !hiddenColumns.has(k)))), inside, depth + 1);
        continue;
      }
      if ((labeledPrice && ['value', 'subtext'].includes(key)) || (sensitiveAlert && key === 'detail')) {
        output[key] = '（已隐藏内部价格）';
        continue;
      }
      // 超长回执中的 preview 是不完整的 JSON，无法安全地逐字段重建。
      if (key === 'preview' && row.truncated && typeof v === 'string' && (inside || /price|cost|单价|进价|采购|成本/iu.test(v))) continue;
      const field = normalizedKey(key);
      if (isPriceKey(field) || (inside && purchaseField.test(field))) {
        evidence?.record(v, true);
        continue;
      }
      if (inside && line && lineValue.test(field)) continue;
      if (evidence && /^(?:sale|customer|retail|wholesale|unit|entryunit)?price[a-d]?$/u.test(field)) evidence.record(v, false);
      if (key === '__proto__') continue;
      output[key] = visit(v, inside || priceContext.has(key), depth + 1);
    }
    return output;
  }
  return visit(value, draft || isPurchaseRow(args || {}), 0);
}

// 搜索词由模型产生，不足以代表员工选择。多候选时只接受本轮原文中唯一命中的货号或全名。
export function scopeProductPrices(raw, question, evidence, keyword = '') {
  const rows = Array.isArray(raw.data) ? raw.data : raw.data?.list;
  if (!Array.isArray(rows)) return withoutPurchasePrices(raw, 'master.list', {}, evidence);
  const total = Number(raw.data?.pagination?.total ?? raw.data?.total ?? rows.length);
  const text = normalize(String(question || '').replace(quoted,''));
  const mentions = value => {
    const token = normalize(value);
    const pos = text.indexOf(token);
    if (token.length < 2 || pos < 0) return false;
    return !(/[a-z0-9]/u.test(token[0]) && /[a-z0-9]/u.test(text.charAt(pos - 1))) &&
      !(/[a-z0-9]/u.test(token.at(-1)) && /[a-z0-9]/u.test(text.charAt(pos + token.length)));
  };
  // “货号 AB-56-1”不能退化到 AB-56。即使模型换了搜索词，也必须服从员工指定的货号。
  const specified = [...String(question || '').normalize('NFKC').replace(quoted,'')
    .matchAll(/货号\s*[:#]?\s*([a-zA-Z0-9][a-zA-Z0-9._/-]*)/gu)].map(m => normalize(m[1]));
  const codes = rows.filter(row => mentions(row.code));
  const matches = codes.length ? codes : rows.filter(row => mentions(row.name));
  const unique = total === 1 && rows.length === 1;
  const search = normalize(keyword);
  const named = unique && mentions(search) && [rows[0].name, rows[0].code].some(v => normalize(v).includes(search));
  const contextual = unique && /^(?:请|帮我|查|一下|告诉我|这款|这个|的|它|进价|采购价|多少|呢|是|[?？。])+$/u.test(text);
  const candidate = matches.length === 1 && total === rows.length ? matches[0] :
    named || contextual ? rows[0] : null;
  const selected = candidate && specified.every(code => code === normalize(candidate.code)) ? candidate : null;
  const safe = rows.map(row => row === selected ? row : withoutPurchasePrices(row, 'master.list', {}, evidence));
  return {
    ...raw,
    data: Array.isArray(raw.data) ? safe : { ...raw.data, list: safe },
    ...(!selected ? { priceSelectionRequired: true, note: rows.length
      ? '请先让员工明确选择唯一货号和规格，再询问该商品的进价。' : '没有匹配结果，请核对货号。' } : {}),
  };
}

// 候选只用于人工辨认。来源是脱敏后的工具结果，不渲染模型输出或自由备注。
export function productChoices(result, seen) {
  if (!result?.priceSelectionRequired) return null;
  const rows = Array.isArray(result.data) ? result.data : result.data?.list;
  if (!Array.isArray(rows) || !rows.length) return null;
  const clean = (value, limit) => {
    if (typeof value !== 'string' || value.length > limit || /[\p{Cc}\p{Cf}]/u.test(value)) return '';
    return protectPriceText(value.trim(), '') || '';
  };
  const items = [];
  let truncated = Number(result.data?.pagination?.total ?? result.data?.total) > rows.length;
  for (const row of rows) {
    if (seen.has(row?.id)) continue;
    const code = clean(row?.code, 64);
    const name = clean(row?.name, 96);
    if (!code || !name || !row?.id || seen.size >= 12) {
      truncated = true;
      continue;
    }
    items.push({ code, name, spec: clean(row.spec, 80), color: clean(row.color, 32), unit: clean(row.unit, 16) });
    seen.add(row.id);
  }
  return items.length ? { type:'product_choices', items, truncated } : null;
}
