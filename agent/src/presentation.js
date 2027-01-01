// 模型只选择本轮结构化证据。展示内容由原字段组装，展开后仍走同一套价格、回执和事实检查。
const metric = {
  onHand: '实存', available: '现货可用', reserved: '预占', expected: '预计到货',
  atp: '可承诺', pickable: '未锁实物', price: '售价', cost: '进价', estimate: '按输入条件试算',
};
const summary = { sum_cents: '合计', sum: '合计', diff_cents: '差额', avg: '平均', min: '最低', max: '最高' };
function label(f) {
  if (f.kind === 'net' && f.complete && f.path.at(-2) === 'summary') {
    if (f.path.at(-1) === 'openingBalance') return '期初净额';
    if (f.path.at(-1) === 'closingBalance') return '期末净额';
  }
  if (f.kind === 'balance') return f.side === 'customer' ? '应收余额' : f.side === 'supplier' ? '应付余额' : '未结余额';
  if (f.kind === 'received') return f.side === 'customer' ? '已收' : f.side === 'supplier' ? '已付' : null;
  if (f.kind === 'amount') {
    if (f.path.at(-1) === 'amountWithTax') return '价税合计';
    if (f.path.at(-1) === 'totalAmount') return '单据总额';
  }
  if (f.kind === 'price' && !/^(?:salePrice|sellingPrice|retailPrice)$/i.test(f.path.at(-1))) return null;
  if (f.kind === 'cost' && !/^(?:costPrice|purchasePrice|purchase_price)$/i.test(f.path.at(-1))) return null;
  return metric[f.kind];
}

const nameKeys = ['partyName','customerName','supplierName','productName','name','productCode','code','warehouseName','orderNo','invoiceNo'];
export function safeName(value) {
  if (typeof value !== 'string') return '';
  // 工具副本可能已经按字段隔离。只解封当前值的外层标签，不解释内嵌文本。
  const str = value.replace(/^<untrusted_data source="tool:[a-z0-9_.]+:\w+">([^<>]*)<\/untrusted_data>$/iu,'$1').trim();
  return /^[\p{L}\d .·_+()（）/-]{1,64}$/u.test(str) ? str : '';
}

export function visibleOptions(payload) {
  const data = payload?.data ?? payload;
  const list = data?.list ?? data?.hits ?? data;
  if (!Array.isArray(list) || list.length < 2 || list.length > 10 || data?.truncated ||
      Number(data?.pagination?.total ?? data?.total ?? list.length) !== list.length) return null;
  const names = list.map(row => Number.isSafeInteger(row?.id) && row.id > 0 ? safeName(row?.name) : '');
  return names.every(Boolean) && new Set(names).size === names.length ? names : null;
}

function subjectNames(data, f) {
  if (f.kind === 'estimate') return [];
  let row = data;
  const labels = new Map();
  for (const key of f.path) {
    if (!row || typeof row !== 'object') return [];
    for (const k of nameKeys) {
      if (typeof row[k] !== 'string' || !row[k].trim()) continue;
      const text = safeName(row[k]);
      if (!text) return null;
      labels.set(k, text);
    }
    row = row[key];
  }
  return [...new Set(labels.values())];
}

// 只读单据的标准编号与枚举显示名。备注、历史、联表文本、内部序号均不能产生当前阶段。
function docNo(row) {
  const code = row?.orderNo ?? row?.documentNo ?? row?.receiptNo ?? row?.transferNo ?? row?.taskNo;
  return typeof code === 'string' && /^(?=.*[a-z])(?=.*\d)[a-z0-9._/-]{2,64}$/iu.test(code) ? code : undefined;
}
export function documentState(data, args) {
  const row = data?.detail;
  const number = docNo(row);
  if (!number || !Number.isSafeInteger(args?.id) || args.id <= 0 || row.id !== args.id ||
      data.id !== args.id || data.docType !== args.docType || !Number.isSafeInteger(row.status) ||
      typeof row.statusName !== 'string' || !/^[\p{Script=Han}]{2,12}$/u.test(row.statusName)) return;
  return { number, status:row.statusName, identity:JSON.stringify([args.docType,args.id,row.status,row.statusName]) };
}

// 待办可由流程任务或单据直接产生。只有来自当前账号队列的同一条记录能证明归属。
export function queuedDocument(row) {
  const number = docNo({documentNo:row?.no});
  if (!number || !Number.isSafeInteger(row.bizId) || row.bizId <= 0 ||
      typeof row.bizType !== 'string' || !/^[a-z_]{1,48}$/u.test(row.bizType)) return;
  return { number, identity: JSON.stringify([row.bizType,row.bizId,number,row.taskId,row.currentStep]) };
}

export function displayField(f, data, inQueue = false) {
  if (f.kind === 'step') {
    if (!Number.isSafeInteger(f.value) || f.value <= 0 || !f.complete) return null;
    const row = f.path.slice(0,-1).reduce((v, k) => v?.[k], data);
    const id = safeName(row?.orderNo || row?.documentNo || row?.no || row?.taskNo);
    if (!/^(?=.*[a-z])(?=.*\d)[a-z0-9._/-]+$/iu.test(id)) return null;
    const pending = inQueue && f.path.length === 4 && f.path[0] === 'data' &&
      f.path[1] === 'list' && f.path[3] === 'currentStep' && id === row.no;
    const detail = '当前在第 [[' + f.ref + ']] 步' + (pending ? '（我的待审批队列）' : '');
    return { key:pending ? '我的待审批队列·当前步骤' : '当前步骤', names:[id], detail, line:id + '，' + detail + '。' };
  }
  const title = label(f);
  if (!title || !f.unit || (f.inputs && !summary[f.operation])) return null;
  if (![f.unit, f.perUnit].every(u => !u || /^[\p{L}%]{1,8}$/u.test(u))) return null;
  const names = subjectNames(data, f);
  if (!names || (f.rows > 1 && !names.length && !f.inputs)) return null;
  const subject = names.join(' ');
  const key = title + (f.inputs ? summary[f.operation] : '');
  const unit = f.unit + (f.perUnit ? '/' + f.perUnit : '');
  const detail = key + ' [[' + f.ref + ']] ' + unit;
  const group = subject && !f.inputs ? JSON.stringify([f.source, f.path.slice(0,-1), subject, f.side, f.warehouseId]) : null;
  const document = docNo(f.path.slice(0,-1).reduce((v,k)=>v?.[k],data));
  return { key, names, group, detail, document, line: (subject ? subject + '，' : '') + detail + '。' };
}

// 接口标记不是业务内容，也绝不把模型在正文里写出的伪调用反序列化为动作。
export function hasControlMarkup(text) {
  return /<\s*\/?\s*(?:\|+\s*(?:dsml|tool|function)|tool[_-]?(?:call|response)|function[_-]?call|invoke\b|untrusted_data\b|think\b)|\[\[(?!F[a-z0-9_]+\]\])|"(?:tool_calls|function_call|reasoning_content|_facts|_report)"\s*:/iu
    .test(String(text).normalize('NFKC'));
}

export function parseDelivery(content, choices) {
  const text = content.trim().replace(/^\x60\x60\x60(?:json)?\s*(\{[\s\S]*\})\s*\x60\x60\x60$/iu,'$1');
  if (hasControlMarkup(text)) return { invalid: true };
  if (!/^\{/.test(text) && !/"show"\s*:/u.test(text)) return { text: content };
  // 有的模型会在对象前后补充一句自然语言。只接受唯一完整的对象，其余文字按普通说明复核。
  const start = text.indexOf('{'), end = text.lastIndexOf('}');
  if (start < 0 || end < start) return { invalid: true };
  const before = text.slice(0,start).trim(), after = text.slice(end+1).trim();
  if (/[{}\x60]|"show"\s*:/u.test(before + after)) return { invalid: true };
  let selected;
  try { selected = JSON.parse(text.slice(start,end+1)); } catch { return { invalid: true }; }
  if (!selected || Object.keys(selected).some(k => k !== 'show' && k !== 'note') ||
      !Array.isArray(selected.show) || selected.show.length > 24 ||
      !selected.show.every(k => choices.has(k)) ||
      (selected.note !== undefined && typeof selected.note !== 'string')) return { invalid: true };
  const note = [before, selected.note?.trim(), after].filter(Boolean).join('\n');
  if (hasControlMarkup(note) || /"show"\s*:/u.test(note)) return { invalid: true };
  const lines = [];
  let lastGroup;
  for (const key of new Set(selected.show)) {
    const field = choices.get(key);
    if (field.group && field.group === lastGroup) {
      lines[lines.length-1] = lines.at(-1).slice(0,-1) + '，' + field.detail + '。';
    } else lines.push(field.line);
    lastGroup = field.group;
  }
  if (!lines.length && !note) return { invalid: true };
  return { text: [...lines, note].filter(Boolean).join('\n'), selected: true, lines, note };
}

// 核对模型补充的自由说明。不能把缺少回执的结果、错数或条件越界带入已经成立的原字段。
export function screenNote(note, check, clarify) {
  const valid = phrase => {
    if (!phrase) return false;
    const result = check(phrase);
    return !result.issue && result.output === phrase;
  };
  if (!note || valid(note)) return note;
  const accepted = [];
  for (const raw of note.split(/(?<=[。！？!?])(?!(?:\*\*|__|」|”))|(?<=\n)/u).slice(0, 16)) {
    const part = raw.trim();
    if (valid(part)) { accepted.push(part); continue; }
    const question = clarify(part);
    if (valid(question)) accepted.push(question);
  }
  return [...new Set(accepted)].join('\n');
}

// 只合并与已展开明细完全重复的整句。不同主体、口径、限制或新增说明不截断。
export function omitEchoes(note, rows) {
  if (!note || !rows) return note;
  const normalized = value => value.normalize('NFKC').replace(/[\s*~]/gu,'').replace(/。$/u,'');
  const known = new Set(rows.split('\n').map(normalized));
  const parts = note.split(/(?<=[。！？!?\n])/u);
  const kept = parts.filter(part => !known.has(normalized(part)));
  return kept.length === parts.length ? note : kept.join('').trim();
}
