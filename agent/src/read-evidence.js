import { hasPriceFigure } from './purchase-price.js';
import { completeStock, stockClaimsAgree } from './stock-evidence.js';
import { evidenceLedger, resultCoverage } from './evidence-ledger.js';

const partial = '当前仅查到部分明细，不能据此计算全部余额。请缩小范围或读取完整台账。';
const unproven = '本轮未能核实这组业务结论，请先确认查询对象和范围，再查看最新明细。';
const priceNote = '本轮未核实该商品的进价，请核对价格来源。';
const normal = text => String(text || '').normalize('NFKC').replace(/[*~]/gu, '').toLowerCase();
const compact = text => normal(text).replace(/\s+/gu, '');
const figure = /(-?\d+(?:,\d{3})*(?:\.\d+)?)\s*(万元|千元|美元|公斤|千克|毫米|厘米|平方米?|件|副|套|个|箱|米|条|包|支|根|张|只|对|台|盒|片|组|把|块|卷|瓶|双|吨|袋|元|%|斤|kg|mm|cm)?/giu;
const partBoundary = /(?<=[。！？!?\n])|[；;，、]|,(?!\d{3}(?:[,\s.]|$))/u;
const dateOrTime = /\d{4}[-/年]\d{1,2}[-/月]\d{1,2}日?|\d{1,2}:\d\d(?::\d\d)?/gu;
const reference = /\[\[(F[a-z0-9_]+)\]\]/giu;
const total = /合计|总(?:计|共|额|数|余额|应收|应付)|累计|共计|所有|全部|一共/u;
const inventory = /库存|现存|实存|在库|预占|可用|可发|能发|可以发|未锁(?:定)?实物|在途|可承诺|可拣|现货|到货|ATP/iu;
const finance = /净额|未结|应收|应付|欠款|欠[我了]|待收|待付|逾期|账龄|余额|已收|已付|已核销|回款/u;
const selling = /售价|销售价|零售价|客户价|报价|卖价|销售价格/u;
const stockKinds = ['quantity','onHand','available','reserved','expected','pickable','atp'];
const financeKinds = ['balance','received','amount'];
const outstanding = /应收|应付|欠款|未结|待收|待付|余额/u;
const counters = /(?:共|查到|共计|共有|合计)\s*\d+\s*张|(?:共|查到|发现|显示|共计|命中|找到|返回)?\s*\d+\s*(?:条|项|笔|行|种|个结果)(?![\p{L}]*元)/u;
const entityNumber = /(?:编号|货号|编码|ID|#)\s*[:：]?\s*\d+\b/iu;
const dimensionless = /^(?:[\p{L}\s]{1,24}\s+)?\d+\s*[。.]?$/u;
// 判断输出里的字段含义，用户任务的拆分、工具选择和答复措辞留给主模型。
const fields = [
  [/第\s*\d+\s*步/u,'step'],
  [/未锁(?:定)?实物|可拣/u,'pickable'], [/预计到货|在途/u,'expected'],
  [/现存|实存|在库/u,'onHand'], [/预占/u,'reserved'], [/现货|可用/u,'available'], [/可承诺|ATP/iu,'atp'],
  [/往来净额|期初净额|期末净额|流水净额/u,'net'],
  [/未结|余额|欠款|待收|待付/u,'balance'], [/已收|已付|已核销/u,'received'],
  [/账款总额|原始金额|单据总额|原单金额|交易金额/u,'amount'],
  [selling,'price'], [/进价|进货价|成本价|采购价|采购单价/u,'cost'],
];
const sideOf = text => /应付|待付|已付|供应商/u.test(text) ? 'supplier' :
  /应收|待收|已收|客户欠款/u.test(text) ? 'customer' : undefined;
const affirmative = text => !/如果|假设|若|尚未|不能|无法|未能|不代表|是否|能否|请(?:先)?(?:确认|核对)|[？?]/u.test(text);
const operations = new Map([['avg', /平均|均值/u], ['max', /最高|最大/u], ['min', /最低|最小/u], ['diff_cents', /差额|相差|差值/u], ['growth_rate', /增长率|增幅/u], ['ratio', /占比|比例/u]]);

function metricSequence(text) {
  // 指标按句中的实际位置排序。相邻同义词修饰同一列时只算一次。
  const mentions = fields.flatMap(([label, kind]) =>
    [...text.matchAll(new RegExp(label, 'gu' + (label.ignoreCase ? 'i' : '')))].map(m => ({ kind, index: m.index })))
    .sort((a, b) => a.index - b.index);
  return mentions.filter((m,i) => !i || m.kind !== mentions[i - 1].kind ||
    /\d/u.test(text.slice(mentions[i - 1].index, m.index))).map(m => m.kind);
}

function stripIdentifiers(text, identifiers) {
  let plain = normal(text).replace(/^\s*\d+[.)、]\s+|仓\s*\d+号?仓?|\d+号仓/gmu, '').replace(dateOrTime, '');
  plain = plain.replace(/[a-z\d]+(?:[._/-][a-z\d]+)*(?:\s+[a-z]+)?/giu, code =>
    identifiers.has(compact(code)) ? '' : code);
  for (const id of identifiers) {
    if (/\p{Script=Han}/u.test(id)) plain = plain.replaceAll(id, '');
  }
  return plain;
}
const identity = f => [f.side, f.subjectId, f.names.join('|'), f.warehouseId, f.start, f.end].join(':');
// 复核有时通过另一条查询再次引用同一行。主体、范围、字段和值同时对应后，才可去掉完全重复的展示文字。
export function sameMeasure(a,b) {
  return Boolean(a.names.length || a.subjectId != null) && identity(a) === identity(b) &&
    a.kind === b.kind && a.unit === b.unit && a.perUnit === b.perUnit && a.operation === b.operation &&
    a.value === b.value && a.complete === b.complete && a.path.at(-1) === b.path.at(-1);
}
const advice = (dimension, clause, facts = [], issue = 'UNSUPPORTED_FACT') => ({
  output: issue === 'PARTIAL_RESULT' ? partial : issue === 'UNSUPPORTED_PRICE' ? priceNote : unproven,
  issue, detail: { dimension, clause, refs: facts.slice(0, 6).map(f => f.ref) },
});

function businessDate(value) {
  if (!value || value.length === 10) return value;
  return new Date(Date.parse(value) + 8 * 3600000).toISOString().slice(0, 10);
}
function claimedDates(text) {
  return [...text.matchAll(/(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})日?/gu)]
    .map(([,y,m,d]) => [y, m.padStart(2, '0'), d.padStart(2, '0')].join('-'));
}

function supportsDates(fact, dates) {
  const snapshot = businessDate(fact.asOf);
  if (dates.length === 1 && snapshot && fact.kind === 'balance') return dates[0] === snapshot;
  return dates.every(d => [snapshot, fact.start, fact.end].includes(d));
}

// 只有一个结果时也不能把已知数值安到新名字上。先扣掉原始对象标识，
// 只接受省略主语、原标识以及不改变主语的时间、范围和关系修饰语。
const qualifiers = /(?:往来单位|往来方|供应商|客户|对象|原单|单据|对应|这笔|该笔|该|的|仅|只|能|可|核实|核对|查询|查到|确认|截至|目前|当前|本次|本期|今天|现在|仍有|还有|尚有|尚未|已经|全部|合计|总计|累计|总|均|都|已|未|共|仍|还|[\s\p{P}])/gu;
const merchandise = /(?:商品|货品|产品|这款|该款|此款|标准|档案|参考|本轮|最新|基础|单位|实际|系统|显示|合仓|全仓|各仓|跨仓|合并)/gu;
const categoryLabel = /(?:期初|期末|往来|流水)净额|未结|应收|应付|欠款|待收|待付|余额|已收|已付|已核销|结清|付清|还清/u;
function unboundSubject(part, scope) {
  const financial = finance.test(part) || /结清|付清|还清/u.test(part);
  const markers = financial ? [categoryLabel] : [inventory, /价格|单价/u, ...fields.map(([label]) => label)];
  if (!markers.some(label => label.test(part))) return false;
  const candidates = scope.filter(f => financial ? (financeKinds.includes(f.kind) || f.kind === 'net') :
    stockKinds.includes(f.kind) || ['price','cost','catalogStock'].includes(f.kind));
  const aliases = new Set(candidates.flatMap(f => financial ? f.names : [...(f.merchandise || []), f.warehouse].filter(Boolean)));
  if (!aliases.size) return false;
  let statement = compact(part.replace(dateOrTime,''));
  for (const name of [...aliases].sort((a,b) => b.length - a.length)) statement = statement.replaceAll(name, '');
  const position = Math.min(...markers.map(label => statement.search(label)).filter(i => i >= 0));
  if (!Number.isFinite(position) || position <= 0) return false;
  let prefix = statement.slice(0,position).replace(qualifiers, '');
  if (!financial) {
    for (const attr of new Set(candidates.flatMap(f => f.attributes || []))) prefix = prefix.replaceAll(attr, '');
    prefix = prefix.replace(merchandise, '');
    // 仅在同一对象可唯一定位时接受连续的商品简称。不能拼接别的品名或仓名。
    if (prefix.length >= 2 && new Set(candidates.map(f => f.merchandise?.join('|'))).size === 1 &&
        candidates.some(f => f.merchandise?.some(n => n.includes(prefix)))) return false;
  }
  return /[\p{L}\d]/u.test(prefix);
}

function stateClaim(text, scope, index, completeEmpty) {
  if (/[？?]|如果|假设|若|无法|未能|不代表|是否|能否/u.test(text)) return;
  if (/(?:没有|无|未查到|没有查到)(?:任何|相关|符合条件的)?(?:记录|数据|结果|明细)/u.test(text)) {
    return completeEmpty ? [] : advice('coverage', index);
  }
  if (/(?:未|没|没有)(?:结清|付清|还清)/u.test(text)) {
    const positive = scope.filter(f => f.kind === 'balance' && f.value > 0 && !f.inputs);
    return positive.length ? positive : advice('status', index);
  }
  if (!affirmative(text)) return;
  // 否定式的零值断言与报出 0 同样需要证据。范围未知、权限不足、脏页均不能证明没有库存。
  const zeroStock = /(?:没有|无|没)([^。！？,，]{0,16}?)(可用库存|可用量|现货|实存|库存|货)(?!查看|查询|权限|记录|信息|数据|明细|证据|结果|号)/u.exec(text);
  if (zeroStock && !/权限|授权|无权|范围内不可见/u.test(text)) {
    const metric = /可用|现货/u.test(zeroStock[2]) ? 'available' : 'onHand';
    const relevant = scope.filter(f => f.kind === metric && !f.inputs);
    const where = compact(zeroStock[1]).replace(/(?:该商品|这款|商品|的|任何|剩余)/gu, '');
    if (!relevant.length || relevant.some(f => !f.complete || f.value !== 0 ||
      (where && ![f.warehouse,...f.names].includes(where)))) return advice('status',index,relevant);
    return relevant;
  }
  if (/(?:能|可(?:以)?|能够)(?:马上|今天|立即|直接|现在)?(?:发货|交付|出库|发出)|具备(?:交付|发货)条件/u.test(text)) {
    return advice('status', index);
  }
  if (/(?:已(?:经)?|全部|均|都)?(?:结清|付清|还清|清偿完毕)|(?:没有|无)(?:未结|欠款|欠账|余额)/u.test(text)) {
    const balances = scope.filter(f => f.kind === 'balance' && !f.inputs);
    if (!balances.length || !balances.every(f => f.complete && f.value === 0)) return advice('status', index, balances);
    return balances;
  }
  if (/(?:仍有|还有|存在|尚有|尚欠)(?:未结|欠款|欠账|余额)/u.test(text)) {
    const positive = scope.filter(f => f.kind === 'balance' && f.value > 0 && !f.inputs);
    return positive.length ? positive : advice('status', index);
  }
  if (/(?:已(?:经)?|全部|均|都)(?:办(?:理)?完|执行完|完成|办妥|办好)(?:毕|了)?(?=$|[。！!\s,，])/u.test(text)) {
    return advice('receipt', index, [], 'FALSE_WRITE_CLAIM');
  }
}

export function readEvidence(question) {
  const ledger = evidenceLedger(question);
  const { facts, identifiers } = ledger;
  const snapshots = new Map();
  let observed = false, sawEmpty = false, sawOther = false;
  function add(name, data, args, callId, step) {
    observed = true;
    if (resultCoverage(data, args).empty) sawEmpty = true;
    else sawOther = true;
    ledger.add(name, data, args, callId, step);
    if (name === 'inventory.inspect' && completeStock(data)) {
      snapshots.set([data.productId, ...data.warehouseIds].join('/'), data);
    }
  }

  // 只比较员工明示、同一组数据中可独立识别的对象。既不猜任务类型，也不把工具额外返回的对象当成目标。
  const goal = compact(String(question || '').replace(/<untrusted_data\b[^>]*>[\s\S]*?<\/untrusted_data>/giu, ''));
  const periods = new Set(goal.match(/(?<!\d)(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?!\d)/gu) || []);
  function coverage(used, clause, answer) {
    // 多个期间是请求的定位条件，不能拿一个对象或概括性的“这些”代替。
    if (periods.size > 1 && /期间|账期|月份|月度/u.test(goal)) {
      const shown = compact(answer).replace(/((?:19|20)\d{2})[-/年](\d{1,2})月?/gu,(_,y,m)=>y+m.padStart(2,'0'));
      if ([...periods].some(period => !shown.includes(period))) return advice('coverage',clause);
    }
    // 独立试算以员工原始输入和本轮计算回执为准。未选择时请主模型核实一次，不擅自展示计算器的所有输出。
    const estimates = facts.filter(f => f.kind === 'estimate' && ledger.field(f));
    if (estimates.length && !used.some(f => f.kind === 'estimate')) return advice('coverage',clause,estimates);
    if (!goal) return;
    // 问题和答复都明确指向同一指标、当前已有可选原字段时，空泛的能力介绍并未回答问题。
    if (!used.length) {
      const metrics = new Set(fields.filter(([pattern]) => pattern.test(goal) && pattern.test(answer)).map(([,kind])=>kind));
      const available = facts.filter(f => f.complete && metrics.has(f.kind) && ledger.field(f));
      if (available.length && affirmative(answer)) return advice('coverage',clause,available);
      return;
    }
    const sources = new Set(used.filter(f => !f.inputs && f.names.length).map(f => f.source));
    if (!sources.size) return;
    const groups = new Map();
    for (const f of facts) {
      if (!sources.has(f.source) || !f.complete || f.inputs || !f.names.some(n => n.length >= 2 && goal.includes(n))) continue;
      const key = [f.source, f.path.slice(0,-1).map(k => /^\d+$/.test(k) ? '*' : k).join('.')].join(':');
      if (!groups.has(key)) groups.set(key, new Map());
      const named = groups.get(key);
      for (const n of f.names) if (n.length >= 2 && goal.includes(n)) {
        if (!named.has(n)) named.set(n, f);
      }
    }
    for (const named of groups.values()) {
      const names = [...named.keys()].filter(n => ![...named.keys()].some(other => n !== other && other.includes(n)));
      if (names.length < 2) continue;
      const missing = names.filter(n => !used.some(f => f.source === named.get(n).source && f.names.includes(n)));
      if (missing.length && missing.length < names.length) return advice('coverage', clause, missing.map(n => named.get(n)));
    }
  }

  function assess(text, { checkCost = false, verifyFigures = observed, verifyGoal = false } = {}) {
    if (!text) return { output: text };
    const byRef = new Map(facts.map(f => [f.ref, f]));
    // 部分模型把引用写成紧邻金额的注脚。先逐一验证原值，只折叠相同值的重复标记。
    let conflicting = false;
    text = text.replace(/(?<![\d.,])(-?\d+(?:,\d{3})*(?:\.\d+)?)\s*([\p{L}%]{0,5}(?:\/[\p{L}]{1,8})?)\s*[(（]?\s*\[\[(F[a-z0-9_]+)\]\]\s*[)）]?/giu,
      (all, value, unit, id) => {
        if (byRef.get(id)?.value !== Number(value.replaceAll(',',''))) conflicting = true;
        return '[[' + id + ']] ' + unit;
      });
    if (conflicting) return advice('reference', 1);
    const render = value => value.replace(reference, (_, id) => byRef.has(id) ? String(byRef.get(id).value) : '[?]');
    const rendered = render(text);
    if (/\[\[(?:F|fact)/iu.test(rendered) || [...text.matchAll(reference)].some(m => !byRef.has(m[1]))) {
      return advice('reference', 1);
    }
    const used = new Set();
    const parts = text.split(partBoundary);
    let activeNames = [], dates = [], warehouse, lastSide, openDescriptor = false;
    for (let i = 0; i < parts.length; i++) {
      if (i && /[。！？!?\n]$/u.test(parts[i-1])) { activeNames = []; dates = []; warehouse = lastSide = undefined; openDescriptor = false; }
      const part = normal(render(parts[i]));
      if (!part.trim()) continue;
      const index = i + 1;
      const key = compact(part);
      const named = [...new Set(facts.flatMap(f => f.names).filter(n => n && key.includes(n)))];
      if (named.length) activeNames = named.filter(n => !named.some(other => other !== n && other.includes(n)));
      const wh = facts.filter(f => f.warehouse && key.includes(f.warehouse)).sort((a,b) => b.warehouse.length - a.warehouse.length)[0];
      if (wh) warehouse = wh.warehouse;
      if (total.test(part)) warehouse = undefined;
      const now = claimedDates(part);
      if (now.length) dates = now;
      const direction = sideOf(part);
      if (direction) lastSide = direction;
      const scope = facts.filter(f => (!activeNames.length || activeNames.every(n => f.names.includes(n))) &&
        (!warehouse || !f.warehouse || warehouse === f.warehouse) && (!lastSide || !f.side || f.side === lastSide));
      const state = stateClaim(part, scope, index, sawEmpty && !sawOther);
      if (state?.issue) return state;
      if (state?.length && dates.length && !state.every(f => supportsDates(f, dates))) {
        return advice('time', index, state);
      }
      const body = stripIdentifiers(part, identifiers);
      // 分隔符可能落在对象的括号说明内。仅主体匹配沿用前文定位，数值和单位仍按原句逐个核查。
      let subjectPart = openDescriptor && activeNames.length ? part.replace(/^[^()]*\)/u, '') : part;
      if (state?.some(f => stockKinds.includes(f.kind))) subjectPart = subjectPart.replace(/(?:没有|无|没)(?=可用库存|可用量|现货|实存|库存)/u, '');
      for (const paren of part.match(/[()]/gu) || []) openDescriptor = paren === '(' && activeNames.length > 0;
      if ((state?.length || /\d/u.test(body)) && unboundSubject(subjectPart, scope)) return advice('subject', index, scope);
      state?.forEach(f => used.add(f));
      const matches = [...body.matchAll(figure)];
      const references = [...parts[i].matchAll(reference)].map(m => byRef.get(m[1]));
      const cost = hasPriceFigure(body);
      const bare = /^\s*[¥￥]?\s*[\d,.]+\s*(?:元|件|副|套|个|箱|米)?\s*[。.]?\s*$/u.test(body);
      const hypothetical = /试算|假设|按给定|按提供|按你|按您/u.test(part);
      const isMoney = finance.test(body) || (!hypothetical && finance.test(question) && (bare || /[元¥￥]/u.test(body)) && !selling.test(body));
      const isStock = inventory.test(body) || (inventory.test(question) && (bare || /\d\s*(?:件|副|套|个|箱|米)/u.test(body)));
      const isCost = checkCost && (cost || (!selling.test(body) && !isMoney && (bare || /[¥￥元块]/u.test(body))));
      const isPrice = selling.test(body) || (!isCost && /价格|单价/u.test(body));
      const currency = /[¥￥]\s*\d|\d\s*(?:元|块钱)/u.test(body);
      // 已精确匹配的对象名称也可能包含中文数量字符，不能据此把名称当作金额或数量。
      const chineseCount = /[零〇壹贰叁肆伍陆柒捌玖拾佰仟一二两三四五六七八九十百千万亿]+\s*(?:元|件|副|套|个|箱|米)/u;
      if ((isMoney || isStock || isPrice || isCost) && chineseCount.test(body) &&
          chineseCount.test(activeNames.reduce((s, name) => name.replace(chineseCount, '') ? s.replaceAll(name,'') : s, body))) {
        return advice('value', index, scope);
      }
      if (!matches.length) {
        if (isCost && cost) return advice('metric', index, [], 'UNSUPPORTED_PRICE');
        continue;
      }
      const assumption = hypothetical && !isMoney && !isStock && !isPrice && !isCost;
      if (!references.length && !isCost && /^(?:举例|示例|你提供|您提供|请确认货号|请提供|截至日期|第\d+页)/u.test(part) &&
          !isMoney && !isStock && !isPrice) continue;
      const kinds = metricSequence(body);
      if (!kinds.length && isMoney && outstanding.test(body)) kinds.push('balance');
      if (!kinds.length && isPrice) kinds.push('price');
      if (isCost) kinds.splice(0, kinds.length, 'cost');
      if (references.length && references.length !== matches.length) return advice('reference', index);
      if (kinds.length > 1 && kinds.length !== matches.length) return advice('metric', index, scope);
      if (isStock && /可发|能发|可以发/u.test(body)) return advice('status', index);
      if (direction && /应付|待付/u.test(part) && /应收|待收/u.test(part)) return advice('direction', index);
      const summed = total.test(part);
      for (const [j, m] of matches.entries()) {
        const value = Number(m[1].replaceAll(',', ''));
        const kind = kinds.length === 1 ? kinds[0] : kinds[j];
        const ref = references[j];
        const categories = assumption ? ['estimate'] : kind ? [kind] : isMoney ? financeKinds : isStock ? stockKinds :
          currency ? ['amount','balance','price','received'] : null;
        if (!categories && !ref && !verifyFigures) continue;
        if (!categories && !ref && !m[2] && /期间|账期|月份|日期|月度/u.test(part + goal) && periods.has(m[1])) continue;
        if (!categories && !ref && matches.length === 1 && (!m[2] || counters.test(body))) {
          const number = entityNumber.test(body), count = counters.test(body);
          if (number || count) {
            if ((number ? ledger.entityIds : ledger.counts).has(value)) continue;
            return advice('subject', index);
          }
          // 没有业务指标、单位或条件的原始序号和条数可以原样复述，不能借它证明别的度量。
          if (dimensionless.test(body) && (ledger.entityIds.has(value) || ledger.counts.has(value))) continue;
        }
        const catalog = isStock && !kind && !summed && !warehouse && !/仓库|分仓|实时/u.test(question) &&
          !fields.some(([label, field]) => stockKinds.includes(field) && label.test(question));
        let candidates = scope.filter(f => f.kind === 'catalogStock' ? catalog : !categories || categories.includes(f.kind));
        if (kind === 'net') {
          const key = /期初/u.test(part) ? 'openingBalance' : /期末/u.test(part) ? 'closingBalance' :
            /流水/u.test(part) ? 'balanceAfter' : undefined;
          candidates = candidates.filter(f => f.complete && (!key || f.path.at(-1) === key));
        }
        if (isCost) candidates = candidates.filter(f => f.value > 0);
        if (lastSide && isMoney) candidates = candidates.filter(f => f.side === lastSide);
        if (ref) candidates = candidates.filter(f => f === ref);
        if (summed && isMoney && candidates.some(f => !f.complete) && !candidates.some(f => f.complete && f.inputs)) {
          return advice('coverage', index, candidates, 'PARTIAL_RESULT');
        }
        if (!candidates.length) return advice(scope.length ? 'metric' : direction ? 'direction' : 'subject', index,
          scope.length ? scope : facts.filter(f => activeNames.every(n => f.names.includes(n))), isCost ? 'UNSUPPORTED_PRICE' : undefined);
        if (dates.length && categories) {
          candidates = candidates.filter(f => supportsDates(f, dates));
          if (!candidates.length) return advice('time', index, scope);
        }
        const unit = m[2]?.toLowerCase();
        if (unit) {
          const perUnit = body.slice(m.index + m[0].length).match(/^\s*[/／]\s*([\p{L}]{1,8})/u)?.[1];
          candidates = candidates.filter(f => (!f.unit || f.unit === unit || (f.unit === '元' && unit === '块')) &&
            (!perUnit || !f.perUnit || perUnit === f.perUnit));
          if (!candidates.length) return advice('unit', index, scope);
        }
        if (assumption) {
          candidates = candidates.filter(f => f.kind === 'estimate' && f.assumptionCount);
        } else if (summed) {
          candidates = candidates.filter(f => f.complete && (f.operation === 'sum_cents' || f.operation === 'sum' ||
            (!f.inputs && (!f.rows || f.rows === 1 || (activeNames.length && candidates.length === 1)))));
        } else {
          const op = [...operations].find(([, pattern]) => pattern.test(part));
          candidates = candidates.filter(f => op ? f.operation === op[0] : !f.inputs);
        }
        if (!candidates.length) return advice('coverage', index, scope);
        if (categories && !ref && !isStock && new Set(candidates.map(identity)).size > 1 &&
            !candidates.every(f => f.value === value)) return advice('subject', index, candidates);
        const matched = candidates.filter(f => f.value === value);
        if (!matched.length) return advice('value', index, candidates, isCost ? 'UNSUPPORTED_PRICE' : undefined);
        used.add(matched[0]);
      }
    }
    if (!stockClaimsAgree(rendered.normalize('NFKC').replace(/[*_~]/gu, ''), [...snapshots.values()])) {
      return advice('scope', 1, facts.filter(f => stockKinds.includes(f.kind)));
    }
    for (const fact of used) {
      for (const ref of fact.inputs || []) if (byRef.has(ref)) used.add(byRef.get(ref));
    }
    if (verifyGoal) {
      const missing = coverage([...used], parts.filter(p => p.trim()).length + 1, rendered);
      if (missing && !used.size) return missing;
      if (missing) return { ...missing, preserved: { output: rendered, used: [...used] } };
    }
    return { output: rendered, used: [...used] };
  }

  // 跨句脱敏可能拆开商品名称与公开报价。只从原句核实准确命名的公开字段，
  // 再按本轮可见的真实来源重建；不拼接模型的原文或被遮蔽的数字。
  function publicReport(content, visibleText) {
    const lines = new Set();
    for (const sentence of content.split(/(?<=[。！？!?\n])/u).slice(0, 16)) {
      const phrase = sentence.trim();
      if (!phrase || !selling.test(phrase) || visibleText(phrase) !== phrase) continue;
      const checked = assess(phrase, { verifyFigures:true });
      if (checked.issue || checked.used?.length !== 1) continue;
      const [fact] = checked.used;
      const field = ledger.field(fact);
      if (fact.kind !== 'price' || !field || !field.names.some(n => n.length >= 2 && compact(phrase).startsWith(compact(n)))) continue;
      lines.add(field.line);
    }
    if (lines.size) {
      const result = assess([...lines].join('\n'), { verifyFigures:true, verifyGoal:true });
      if (!result.issue && result.used?.length && visibleText(result.output) === result.output) return result;
    }
  }

  return {
    // 辅助说明删减后，只提示仍有可核实字段的其他来源，不把它们自动加入答复。
    missedSource(checked) {
      if (checked.issue || !checked.used?.length) return;
      const present = new Set(checked.used.map(f => f.source));
      const other = facts.filter(f => !present.has(f.source) && f.complete && ledger.field(f));
      if (other.length) return { ...advice('coverage',1,other), preserved:checked };
    },
    add, parse: ledger.parse, publicReport, clarify: ledger.clarify, fail() { observed = sawOther = true; }, assess, annotate: ledger.annotate,
    verify(text) { return assess(text, { verifyFigures: false }).output; },
  };
}
