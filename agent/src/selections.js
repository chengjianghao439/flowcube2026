import { validateQty } from './guards.js';
import { resultCoverage } from './evidence-ledger.js';

// 业务参数与档案主键的关系。仅核对已查出的候选，不据此猜测要开展哪一项业务。
const resources = new Map([
  ['customers', ['customerId', '客户']], ['suppliers', ['supplierId', '供应商']],
  ['products', ['productId', '商品']], ['warehouses', ['warehouseId', '仓库']],
  ['carriers', ['carrierId', '承运商']], ['finance_accounts', ['accountId', '资金账户']],
]);
const searchTypes = new Map([...resources].map(([resource, [key]]) => [key.slice(0,-2),resource]));
const normalize = value => String(value ?? '').normalize('NFKC').toLowerCase().replace(/\s+/gu, '');
const word = /[a-z0-9._/-]/u;
function mentions(text, key) {
  if (!key || key.length < 2) return false;
  for (let i = text.indexOf(key); i !== -1; i = text.indexOf(key, i + 1)) {
    if (word.test(key[0]) && word.test(text.charAt(i-1))) continue;
    if (word.test(key.at(-1)) && word.test(text.charAt(i+key.length))) continue;
    return true;
  }
  return false;
}
export function selectionLedger(input) {
  const original = String(input || '').replace(/<untrusted_data\b[^>]*>[\s\S]*?(?:<\/untrusted_data\s*>|$)/giu, '')
    .normalize('NFKC').toLowerCase();
  const text = normalize(original);
  const seen = new Map(), missing = new Map();
  let soleWarehouse, filteredWarehouse = false;
  function remember(resource, row, query, complete) {
    if (!resources.has(resource) || !Number.isSafeInteger(row?.id) || row.id <= 0) return;
    if (!seen.has(resource)) seen.set(resource, new Map());
    const options = seen.get(resource);
    const last = options.get(row.id);
    const tokens = [normalize(row.code),normalize(row.name)].filter(Boolean);
    const selection = tokens.filter(t => (complete || t === normalize(row.code)) && mentions(text,t));
    if (query && mentions(text,query) && tokens.some(t => t.includes(query))) selection.push(query);
    if (mentions(text,'#'+row.id)) selection.push('#'+row.id);
    options.set(row.id, {
      tokens: [...new Set([...(last?.tokens || []), ...tokens])],
      selection: [...new Set([...(last?.selection || []), ...selection])],
      unit: row.unit ?? last?.unit, decimal: row.allowDecimalQty ?? last?.decimal,
    });
  }
  function lookupTarget(tool, args) {
    if (!mentions(text,normalize(args?.keyword))) return;
    const target = tool === 'master.list' ? args?.resource :
      tool === 'erp.search' ? searchTypes.get(args?.type) : undefined;
    if (resources.has(target)) return target;
  }
  function depends(resource, args, properties) {
    const [key] = resources.get(resource);
    if (args?.[key] != null || properties?.[key] ||
        (Array.isArray(args?.items) && args.items.some(row => row?.[key] != null))) return true;
    if (args?.partyType) return searchTypes.get(args.partyType) === resource;
    return Boolean((properties?.partyId || args?.partyId != null) && ['customers','suppliers'].includes(resource));
  }
  // 仅给依赖同批定向查找的读取排序。模型选择工具，不相关的角色仍并发执行。
  function batches(calls) {
    const lookups = new Set(calls.map(c => lookupTarget(c.toolName,c.parsed.value)).filter(Boolean));
    if (!lookups.size) return [calls];
    const ready = [], dependent = [];
    for (const c of calls) {
      const wait = c.tool?.riskTier === 'R0' && !lookupTarget(c.toolName,c.parsed.value) &&
        [...lookups].some(resource => depends(resource,c.parsed.value,c.properties));
      (wait ? dependent : ready).push(c);
    }
    return dependent.length ? [ready,dependent] : [ready];
  }
  function observe(tool, payload, args) {
    if (tool !== 'master.list' && tool !== 'erp.search') return;
    const data = payload?.data ?? payload;
    const rows = data?.list ?? data?.hits ?? data;
    if (!Array.isArray(rows)) return;
    const target = lookupTarget(tool,args);
    if (target && !rows.length) {
      if (!missing.has(target)) missing.set(target,new Set());
      missing.get(target).add(normalize(args.keyword));
    }
    const complete = resultCoverage(data,args).complete;
    const unique = rows.length === 1 && complete;
    const query = unique ? normalize(args?.keyword) : '';
    // 保留原有单仓默认规则。定向查仓未命中时，不允许改用默认仓。
    if (tool === 'master.list' && args.resource === 'warehouses') {
      if (args.keyword) filteredWarehouse = true;
      else soleWarehouse = unique ? rows[0]?.id : undefined;
    }
    for (const row of rows) remember(tool === 'master.list' ? args?.resource : searchTypes.get(row?.type), row, query, complete);
  }
  function chosen(options, id) {
    return options.get(id)?.selection.some(token => ![...options].some(([otherId, row]) => otherId !== id &&
      (row.tokens.includes(token) || row.selection.some(s => s === token || s.includes(token)))));
  }
  // 只在输入中有唯一可定位的商品和一个带原单位的数量时做确定性复验。复杂计量交给原单预检。
  function quantityIssue(id) {
    const products = seen.get('products');
    if (!products) return;
    const selected = [...products.keys()].filter(k => chosen(products,k));
    if (selected.length !== 1 || (id != null && selected[0] !== id)) return;
    return checkQuantity(products.get(selected[0]));
  }
  function checkQuantity({unit,decimal,tokens}, proposed) {
    if (!unit || typeof decimal !== 'boolean') return;
    const body = tokens.filter(t => t.length >= 2).reduce((s, token) => s.replaceAll(token, ' '), original);
    const values = [...body.matchAll(/(?<![\d.,a-z])[-+]?\d+(?:,\d{3})*(?:\.\d+)?/gu)]
      .filter(m => body.slice(m.index+m[0].length).trimStart().startsWith(normalize(unit)));
    if (values.length !== 1) return;
    const raw = values[0][0].replaceAll(',','');
    if (!validateQty(raw, {allowDecimal:decimal})) {
      if (proposed != null && Number(proposed) !== Number(raw)) return '预览数量与您输入的数量不一致，请确认本次要使用的数量。';
      return;
    }
    return decimal ? '数量必须为正数，最多保留两位小数。请确认符合精度要求的数量。' :
      '该商品的数量必须为正整数。请确认需要的数量。';
  }
  // 不信任模型是否先查了档案。预检拿到原商品后再次执行同一规则，不采信模型自报的精度或单位。
  function verifyQuantity(product, proposed) {
    const tokens = [normalize(product.code), normalize(product.name)].filter(Boolean);
    if (!product.detailUnit || !tokens.some(token => mentions(text, token))) return;
    const message = checkQuantity({unit:product.detailUnit,decimal:product.allowDecimalQty,tokens},proposed);
    if (message) throw Object.assign(new Error(message), {code:'INPUT_REQUIRED', status:400});
  }
  function check(args, properties) {
    const unresolved = missingSelection(args, properties);
    if (unresolved) return unresolved;
    const rows = [args, ...(Array.isArray(args?.items) ? args.items : [])];
    for (const [resource, options] of seen) {
      const [key, label] = resources.get(resource);
      for (const row of rows) {
        if (row?.[key] == null) continue;
        const id = Number(row[key]);
        if (key === 'warehouseId' && !filteredWarehouse && options.size === 1 && soleWarehouse === id) continue;
        if (!chosen(options,id)) return '请明确指定' + label + '名称或编号，查询结果不能代替您的选择。';
        if (key === 'productId' && row.qty != null) {
          const issue = quantityIssue(id);
          if (issue) return issue;
        }
      }
    }
  }
  // 按工具的参数契约确认是否依赖未找到的档案。可继续查找档案或执行无关读取，
  // 不得借用默认值、猜测主键，或省略筛选参数后把全量当成指定范围。
  function missingSelection(args, properties) {
    for (const [resource,queries] of missing) {
      const [, label] = resources.get(resource);
      if (args && !depends(resource,args,properties)) continue;
      const options = seen.get(resource);
      // 后续命中必须能关联原查询。一个对象可见不代表同类的其余对象也已核实。
      const selected = options && [...options].filter(([id]) => chosen(options,id));
      if (selected?.length && [...queries].every(q => selected.some(([,row]) =>
        row.tokens.some(token => mentions(token,q) || mentions(q,token))))) continue;
      return '在可见范围内未能确认指定的' + label + '。请核对' + label + '名称或编号。';
    }
  }
  function clarify() {
    return quantityIssue() || missingSelection();
  }
  function unresolvedChoice(about) {
    // 在最终答复被拒且没有更精确提示时，针对已查到但尚未选定的范围提问，不推断范围之外的对象。
    for (const [resource, options] of seen) {
      if (about && !asksToChoose(resource,about)) continue;
      if ([...options.keys()].some(id => chosen(options,id))) continue;
      const label = resources.get(resource)[1];
      return '请确认本次要使用的' + label + '名称或编号，仅可选择权限范围内的' + label + '。';
    }
  }
  function asksToChoose(resource, text) {
    const options = seen.get(resource);
    if (!options?.size || [...options.keys()].some(id => chosen(options,id))) return false;
    const label = resources.get(resource)[1];
    return text.includes(label) || (label.length >= 4 && text.includes(label.slice(-2)));
  }
  return { observe, batches, check, clarify, missingSelection, quantityIssue, unresolvedChoice, asksToChoose, verifyQuantity };
}
