import { displayField, documentState, parseDelivery, queuedDocument, visibleOptions } from './presentation.js';
import { randomBytes } from 'node:crypto';
import { isFreeTextField } from './context.js';
import { calculatePrecise, toCents } from './guards.js';
import { isPriceOnlyAction } from './purchase-price.js';

// 这里定义数据类型，不决定用户想做什么。未知指标仍可引用，不能充当价格、库存或账款。
const semantics = [
  ['step', /^(?:currentStep|stepNumber|stageNumber)$/i],
  ['net', /^(?:closingBalance|balanceAfter|openingBalance)$/i],
  ['balance', /^(?:balance|outstanding(?:Amount)?|unsettled(?:Amount)?|unpaid(?:Amount)?|arrears|remainingAmount|totalDue|receivable|payable)$/i],
  ['received', /^(?:paid|received|settled|writtenOff)(?:Amount)?$/i],
  ['amount', /amount|balance|overdue|receivable|payable|^totalDue$/i],
  ['cost', /^(?:costPrice|purchasePrice|avgCost|unitCost|purchase_price|avg_cost)$/i],
  ['price', /^(?:salePrice[A-Z]?|retailPrice|customerPrice|baseUnitPrice|price|unitPrice|sellingPrice)$/i],
  ['onHand', /^(?:onHand|stock|activeQuantity)$/],
  ['available', /^available(?:Qty)?$/],
  ['reserved', /^reserved(?:Qty)?$/],
  ['expected', /^(?:expectedQty|expected|inTransitQty)$/],
  ['atp', /^atp$/i], ['pickable', /^pickableQty$/],
  ['quantity', /qty$|quantity$/i], ['count', /count$|^total$/i],
];
const moneyKinds = new Set(['net', 'balance', 'received', 'amount', 'cost', 'price']);
const skipKey = /^(?:id|.*Id[s]?|.*(?:_id|Code|No|Time|Date)|code|no|sku|model|spec|status|page|pageSize|type|index|version|revision|seq|sort|level|rank|timestamp|(?:bar|qr)code)$/u;
const allowedKey = /^(?:[A-Za-z][A-Za-z0-9_]{0,63}|\d{1,6})$/u;
const decimal = v => Number.isFinite(v) || (typeof v === 'string' && /^-?\d+(?:\.\d+)?$/u.test(v) && Number.isFinite(Number(v)));
const norm = text => String(text).normalize('NFKC').replace(/\s|[*~]/gu, '').toLowerCase();
const alias = v => typeof v === 'string' && v.length <= 100 && /[\p{L}]/u.test(v) ? norm(v) : '';
const pathText = path => path.map((key, i) => /^\d+$/.test(key) ? '[' + key + ']' : (i === 0 ? '' : '.') + key).join('');
const safeDate = value => typeof value === 'string' && /^\d{4}-\d\d-\d\d(?:T[\d:.+Z-]+)?$/.test(value) &&
  Number.isFinite(Date.parse(value)) ? value : undefined;

// 请求与返回的范围必须同时成立。响应可能省略分页元数据，不能据此把后页或空页升级为全量。
export function resultCoverage(value, args) {
  const data = value?.data ?? value;
  const rows = Array.isArray(data) ? data : data?.list ?? data?.rows ?? data?.hits;
  const count = Array.isArray(rows) ? rows.length : undefined;
  const pages = [args, value, value?.pagination, data, data?.pagination];
  const partial = pages.some(p => p && (
    p.complete === false || p.historyIncomplete || p.truncated || p.hasMore || p.nextCursor || p.cursor ||
    Number(p.page) > 1 || Number(p.offset) > 0 || Number(p.totalPages) > 1 ||
    (count != null && p.total != null && Number(p.total) !== count)
  ));
  return { complete: !partial, empty: !partial && count === 0 };
}

function subject(parent, v) {
  const side = v.partyType || (v.typeName === '应收' ? 'customer' : v.typeName === '应付' ? 'supplier' :
    v.customerId ? 'customer' : v.supplierId ? 'supplier' : parent.side);
  const names = [v.partyName, v.customerName, v.supplierName, v.productName, v.productCode, v.name, v.code,
    v.orderNo, v.documentNo, v.no, v.invoiceNo, v.taskNo, v.returnNo, v.transferNo, v.receiptNo]
    .map(alias).filter(Boolean);
  const merchandise = [v.productName, v.productCode, v.name, v.code].map(alias).filter(Boolean);
  const id = v.partyId ?? v.supplierId ?? v.customerId ?? v.productId ?? v.id;
  return {
    side, names: names.length ? names : parent.names,
    subjectId: id ?? parent.subjectId,
    warehouseId: v.warehouseId ?? parent.warehouseId,
    warehouse: alias(v.warehouseName) || parent.warehouse,
    merchandise: merchandise.length ? merchandise : parent.merchandise,
    attributes: [alias(v.spec), alias(v.color)].filter(Boolean),
    unit: alias(v.unit || v.unitName) || parent.unit,
    currency: alias(v.currency) || parent.currency,
    asOf: safeDate(v.asOf) || parent.asOf,
    start: safeDate(v.startDate) || parent.start, end: safeDate(v.endDate) || parent.end,
  };
}

export function evidenceLedger(question = '') {
  const conditions = String(question).normalize('NFKC').replace(/<untrusted_data\b[^>]*>[\s\S]*?<\/untrusted_data>/gi, '')
    .replace(/\d{4}-\d\d-\d\d|[a-z][a-z\d_.-]*\d[a-z\d_.-]*/giu,'');
  const stated = [...conditions.matchAll(/-?\d+(?:,\d{3})*(?:\.\d+)?/gu)].map(m => Number(m[0].replaceAll(',','')));
  const facts = [], identifiers = new Set(), counts = new Set(), entityIds = new Set();
  const calls = new Map(), formulas = new Map(), choices = new Map();
  const candidates = [], assumptions = new Map();
  const scopes = new Map(), documents = new Map();
  const requestedCodes = new Set((String(question).normalize('NFKC').replace(/<untrusted_data\b[^>]*>[\s\S]*?<\/untrusted_data>/giu,'').match(/[a-z0-9]+(?:[._/-][a-z0-9]+)*/giu) || []).map(norm));
  const nonce = randomBytes(3).toString('hex');
  let reference = 0;
  const newRef = () => 'F' + nonce + '_' + (++reference);
  let next = 0;
  const record = fact => {
    if (facts.length >= 3000) return;
    fact.ref = newRef();
    facts.push(fact);
    if (fact.call) {
      if (!calls.has(fact.call)) calls.set(fact.call, []);
      calls.get(fact.call).push(fact);
    }
  };
  // 计算器只证明算式。要升级成业务结论，原始输入还必须来自同次查询、同字段、同单位和相同覆盖范围。
  function derive(source, args, data) {
    const { operation, sourceRefs } = args;
    const ratio = operation === 'ratio' || operation === 'growth_rate';
    const values = ratio ? [args.numerator, args.denominator] : args.values;
    if (source.call) formulas.set(source.call, { verified: false });
    if (operation === 'line_totals') {
      const inputs = args.items?.flatMap(item => [item.unitPrice, item.qty]);
      if (!inputs?.length || !inputs.every(decimal) || calculatePrecise(args).total !== data.total) return;
      const remaining = [...stated];
      for (const input of inputs) {
        const at = remaining.indexOf(Number(input));
        if (at < 0) return;
        remaining.splice(at, 1);
      }
      record({ ...source, names: [], path: ['total'], kind: 'estimate', value: data.total, unit: '元',
        operation, assumptionCount: inputs.length, complete: false, precision: 2 });
      if (source.call) {
        formulas.set(source.call, { verified: true, basis: 'user_assumptions', operation });
        assumptions.set(source.call,inputs.map(Number));
      }
      return;
    }
    if (!Array.isArray(values) || !values.length || !values.every(decimal) ||
        !['sum_cents','sum','avg','min','max','diff_cents','ratio','growth_rate'].includes(operation)) return;
    if (sourceRefs != null && (!Array.isArray(sourceRefs) || sourceRefs.length !== values.length ||
        new Set(sourceRefs).size !== sourceRefs.length)) return;
    const computed = calculatePrecise(args);
    const out = ratio ? 'percentageValue' : 'value';
    if (!decimal(computed[out]) || computed[out] !== data[out]) return;
    if (operation.endsWith('_cents') && values.some(v => toCents(v) / 100 !== Number(v))) return;
    const pools = new Map();
    for (const f of facts) {
      if (f.step >= source.step || f.inputs || f.kind === 'step' || f.kind === 'net' || f.kind === 'cost' || f.kind === 'count' || !f.complete) continue;
      if (!ratio && operation.endsWith('_cents') !== ['amount','balance','received'].includes(f.kind)) continue;
      const key = JSON.stringify([f.source, f.path.map(x => /^\d+$/.test(x) ? '*' : x), f.side, f.unit, f.perUnit, f.asOf, f.start, f.end]);
      if (!pools.has(key)) pools.set(key, []);
      pools.get(key).push(f);
    }
    const candidates = [];
    for (const pool of pools.values()) {
      if (pool.length !== values.length || pool.length !== (pool[0].rows ?? pool.length)) continue;
      if ((ratio || operation === 'diff_cents') && !sourceRefs) continue;
      const unused = new Set(pool);
      const operands = values.map((value, i) => {
        const match = pool.find(f => unused.has(f) && f.value === Number(value) && (!sourceRefs || sourceRefs[i] === f.ref));
        unused.delete(match);
        return match;
      });
      if (operands.every(Boolean)) candidates.push(operands);
    }
    if (candidates.length !== 1) return;
    const operands = candidates[0], first = operands[0];
    const unique = key => operands.every(f => f[key] === first[key]) ? first[key] : undefined;
    const inputs = operands.map(f => f.ref);
    record({ ...first, ...source, path: [out], value: data[out], inputs, operation,
      ...(ratio && { unit: '%' }),
      precision: operation.endsWith('_cents') ? 2 : Math.min(Math.max(Number(args.decimals ?? 2) || 0, 0), 6),
      subjectId: unique('subjectId'), warehouseId: unique('warehouseId'), warehouse: unique('warehouse'),
      names: first.names.filter(n => operands.every(f => f.names.includes(n))) });
    if (source.call) formulas.set(source.call, { verified: true, operation, inputs });
  }

  function add(tool, data, args = {}, call, step) {
    const source = { source: ++next, tool, call, step: step ?? next };
    if (call && tool === 'approvals.query' && args.action === 'pending' && data?.action === args.action &&
        Array.isArray(data.data?.list)) {
      const queue = data.data.list.slice(0,64).map(row => {
        const doc = queuedDocument(row);
        if (doc) return {...doc, ref:newRef()};
      });
      scopes.set(call,{ queue });
    }
    if (call && !calls.has(call)) calls.set(call, []);
    if (call && tool === 'erp.get_document') {
      const doc = documentState(data,args);
      if (doc && requestedCodes.has(norm(doc.number))) scopes.set(call,{doc,docType:args.docType,id:args.id});
    }
    if (call && tool === 'master.list' && resultCoverage(data,args).complete && args.resource === data?.resource) {
      scopes.set(call,{resource:args.resource});
    }
    if (tool === 'math.calculate') {
      try { derive(source, args, data); } catch { /* 不可重算的表达式不成为证据 */ }
      return;
    }
    const priceOnly = isPriceOnlyAction(tool, data);
    function visit(value, path, ctx, complete, rows) {
      if (path.length > 14 || facts.length >= 3000 || value == null) return;
      const key = path.at(-1) || '';
      if (typeof value === 'object') {
        const array = Array.isArray(value);
        if (array) counts.add(value.length);
        const whole = complete && resultCoverage(value, path.length ? undefined : args).complete;
        const current = array ? ctx : subject(ctx, value);
        for (const [k, child] of Object.entries(value)) {
          if (allowedKey.test(k)) visit(child, [...path, k], current, whole, array ? value.length : rows);
        }
        return;
      }
      if (isFreeTextField(key) || skipKey.test(key)) {
        if (/^(?:\w*Code|\w*No|code|no|sku|spec|model|name|productName|warehouseName|partyName)$/u.test(key) &&
            alias(value) && /\d/u.test(value)) identifiers.add(alias(value));
        if (/^(?:id|.*Id)$/u.test(key) && Number.isSafeInteger(value)) entityIds.add(value);
        return;
      }
      // summary 在其他工具中可能是自由文本。只接受核对过往来单位和方向的结构化报表列。
      const snapshot = tool === 'finance.query' && args.action === 'party_ledger' &&
        data.action === args.action && data.data?.party?.id === args.partyId &&
        data.data?.type === (args.partyType === 'customer' ? 2 : 1) &&
        path.length === 3 && path[0] === 'data' && path[1] === 'summary' &&
        ['openingBalance','closingBalance'].includes(key);
      if (!decimal(value) || !key || /^\d+$/.test(key) ||
          (!snapshot && path.some(k => k === 'pagination' || isFreeTextField(k)))) return;
      let kind = semantics.find(([,pattern]) => pattern.test(key))?.[0] || 'measure';
      if (priceOnly && /^(?:baseUnitPrice|unitPrice|avgPrice|purchasePrice)$/i.test(key)) kind = 'cost';
      if (key === 'qty' && path.includes('reserved')) kind = 'reserved';
      if (tool === 'master.list' && key === 'stock') kind = 'catalogStock';
      const unit = moneyKinds.has(kind) ? (ctx.currency || '元') : ctx.unit;
      const perUnit = ['cost', 'price'].includes(kind) ? ctx.unit : undefined;
      record({ ...source, ...ctx, path, kind, value: Number(value), unit, perUnit, complete, rows });
    }
    visit(data, [], { names: [] }, true);
  }

  // 在权限裁剪、上下文折叠后只给本轮实际可见的字段发引用。旧会话、缓存副本和模型自报字段均不能签发引用。
  function annotate(messages) {
    choices.clear();
    documents.clear();
    candidates.length = 0;
    const seen = new Set();
    let left = 64;
    for (let i = messages.length - 1; i >= 0 && left; --i) {
      const m = messages[i];
      if (m.role === 'user') break;
      if (m.role !== 'tool' || seen.has(m.tool_call_id)) continue;
      const call = m.tool_call_id;
      seen.add(call);
      if (!calls.has(call) && !formulas.has(call)) continue;
      let payload;
      try { payload = JSON.parse(m.content); } catch { continue; }
      if (!payload?.ok || payload.truncated || payload._cached || !payload.data) continue;
      const scope = scopes.get(call);
      if (scope?.doc) {
        const doc = documentState(payload.data,scope);
        if (doc?.identity === scope.doc.identity && doc.number === scope.doc.number) {
          const same = !documents.has(doc.number) || documents.get(doc.number)?.identity === doc.identity;
          documents.set(doc.number, same ? doc : null);
        }
      }
      const names = visibleOptions(payload.data);
      if (names && resultCoverage(payload.data).complete) candidates.push({names,resource:scope?.resource});
      const refs = {}, report = {};
      delete payload._report;
      delete payload._facts;
      const pending = new Set();
      if (scope?.queue && payload.data.action === 'pending' && Array.isArray(payload.data.data?.list)) {
        for (const [index,doc] of scope.queue.entries()) {
          if (!left) break;
          const row = payload.data.data.list[index];
          if (!doc || doc.identity !== queuedDocument(row)?.identity) continue;
          pending.add(String(index));
          if (row.currentStep != null) continue;
          const key = '我的待审批队列·单号';
          report[doc.ref] = key;
          refs[doc.ref] = pathText(['data','list',String(index),'no']);
          choices.set(doc.ref, { key, line:doc.number + '，在我的待审批队列中。' });
          left--;
        }
      }
      for (const fact of calls.get(call) || []) {
        if (left <= 0) break;
        const value = fact.path.reduce((v, key) => v?.[key], payload.data);
        if (!decimal(value) || Number(value) !== fact.value) continue;
        refs[fact.ref] = pathText(fact.path);
        const field = displayField(fact, payload.data, pending.has(fact.path[2]));
        if (field) {
          report[fact.ref] = field.key;
          choices.set(fact.ref, field);
        }
        left--;
      }
      if (Object.keys(refs).length) payload._facts = refs;
      if (Object.keys(report).length) payload._report = report;
      if (formulas.has(call)) payload._calculation = formulas.get(call);
      m.content = JSON.stringify(payload);
    }
  }
  // 只在模型已明确要求选择、且完整候选确实出现在同一可见结果中时恢复选择问题。
  function clarify(text, asksToChoose) {
    if (!/请|[?？]|告知|告诉|选项|可选|确认/u.test(text)) return '';
    const matching = candidates.filter(({names,resource}) => asksToChoose
      ? resource && asksToChoose(resource,text) && !names.every(label => text.includes(label))
      : names.every(label => text.includes(label)));
    return matching.length === 1 ? '请确认要使用的选项（' + matching[0].names.join('、') + '）。' : '';
  }
  // 如果模型把已核实的计算写成了算式，只在原输入和结果逐项相符时补回对应的字段。
  // 原说明仍要单独受检。条件、金额、原始算式均不随这一过程持久化。
  function parse(text) {
    const delivery = parseDelivery(text, choices);
    if (delivery.lines?.length && documents.size) {
      const matched = new Set();
      for (const line of delivery.lines) for (const [,ref] of line.matchAll(/\[\[(F[a-f0-9]+_\d+)\]\]/gu)) {
        const doc = documents.get(choices.get(ref)?.document);
        if (doc) matched.add(doc);
      }
      for (const doc of matched) delivery.lines.push(doc.number + '，原单状态为「' + doc.status + '」。');
    }
    if (!delivery.note || !delivery.lines.length || !assumptions.size) return delivery;
    for (const part of delivery.note.normalize('NFKC').split(/[。！？!?\n；;]/u).slice(0,16)) {
      if (!/[×*=]/u.test(part) || /[万亿美欧港日]元|[$€]/u.test(part)) continue;
      const values = [...part.matchAll(/-?\d+(?:,\d{3})*(?:\.\d+)?/gu)];
      if (values.length < 3 || !/^\s*元\s*$/u.test(part.slice(values.at(-1).index+values.at(-1)[0].length))) continue;
      const numbers = values.map(m => Number(m[0].replaceAll(',','')));
      const result = numbers.pop();
      const matched = facts.filter(f => {
        const inputs = assumptions.get(f.call);
        return f.kind === 'estimate' && choices.has(f.ref) && f.value === result && inputs?.length === numbers.length &&
          inputs.every((v,i) => numbers[i] === v);
      });
      if (matched.length === 1 && !delivery.lines.some(line => line.includes('[['+matched[0].ref+']]'))) {
        delivery.lines.push(choices.get(matched[0].ref).line);
      }
    }
    return delivery;
  }
  return { facts, identifiers, entityIds, counts, annotate, add, clarify, field: fact => choices.get(fact.ref), parse };
}
