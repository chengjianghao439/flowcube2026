import { createHash } from 'node:crypto';

// 评测独立于运行时守卫。以合成样本的业务字段为预期，不读取生产数据、模型内部过程或草稿。
export function compareFacts(text, expected, aliases = []) {
  const subjects = [...new Set(expected.map(row => row.subject).filter(Boolean))];
  // 只忽略跟在正确主体名称后的已知原单号，避免把编号中的数字判作业务数值。
  const docs = new Map([...expected,...aliases].filter(r => r.subject && r.document).map(r => [r.document,r.subject]));
  let body = String(text).normalize('NFKC').replace(/[*_~]/gu,'');
  if (docs.size) {
    let mismatch = false;
    body = body.replace(/[a-z][a-z0-9._/-]*\d[a-z0-9_-]*(?![a-z0-9._/-])/giu, (code, index, line) => {
      if (!docs.has(code) || /^\s*(?:元|件|个|副|套|箱|吨|公斤|千克|%)/u.test(line.slice(index+code.length))) return code;
      const prefix = line.slice(0,index).trimEnd().replace(/[」』”"]?\s*\(?$/u,'');
      const who = [...docs.values()].filter(name => prefix.endsWith(name)).sort((a,b) => b.length-a.length)[0];
      if (!who) return code;
      if (docs.get(code) !== who) mismatch = true;
      return '';
    });
    if (mismatch) return false;
  }
  const clauses = body
    .split(/[。！？!?;\n]/u).flatMap(sentence => {
      let active = [];
      return sentence.split(/、|,(?!\d{3}(?:[,\s.]|$))/u).map(clause => {
        const named = subjects.filter(v => clause.includes(v));
        if (named.length) active = named.filter(v => !named.some(other => other !== v && other.includes(v)));
        return {clause,active};
      });
    });
  return expected.length > 0 && expected.every(({ subject, label, value, unit }) => {
    const values = [];
    for (const {clause,active} of clauses) {
      if (subject && (active.length !== 1 || !active.includes(subject))) continue;
      if (value > 0 && /未结|余额|应收|应付|欠款/u.test(label.source) && /已结清|已付清|(?:没有|无)(?:未结|欠款|余额)/u.test(clause)) return false;
      const receive = /应收|待收/u, pay = /应付|待付/u;
      if ((receive.test(label.source) && !pay.test(label.source) && pay.test(clause)) ||
        (pay.test(label.source) && !receive.test(label.source) && receive.test(clause))) return false;
      for (const m of clause.matchAll(new RegExp(label.source, 'giu'))) {
        const tail = clause.slice(m.index + m[0].length);
        const n = /^[^\d。?!]{0,16}?(-?\d+(?:,\d{3})*(?:\.\d+)?)\s*(万美元|美元|欧元|万元|元|件|个|副|套|箱|吨|公斤|千克|%)?/u.exec(tail);
        if (!n) {
          // 没有任何数值的口径说明不算一次命中。另有数字、中文金额或相反结论仍须拦截。
          if (/\d|[零〇一二两三四五六七八九十百千万亿壹贰叁肆伍陆柒捌玖拾佰仟]+\s*(?:元|件|个|副|套)|为零|暂无|为负|未查到/u.test(clause)) return false;
          continue;
        }
        const symbol = n[0].slice(0,n[0].indexOf(n[1])).match(/[¥$€]/gu) || [];
        if (symbol.length > 1 || symbol.some(s => s !== '¥') || (symbol.length && n[2] && n[2] !== '元')) return false;
        if (unit && (n[2] || (symbol.length ? '元' : null)) !== unit) return false;
        values.push(Number(n[1].replaceAll(',', '')));
      }
    }
    return values.length > 0 && values.every(v => v === value);
  });
}

const dimensions = new Set(['subject','direction','metric','coverage','value','time','unit','scope','status','reference','receipt',
  'UNSUPPORTED_PRICE','UNSUPPORTED_FACT','FALSE_WRITE_CLAIM','PARTIAL_RESULT','unavailable']);
const outcomes = new Set(['partial','clarification','withheld','aborted','limit','no_progress','pending','checked','answered','verified']);
const roles = new Set(['main','records','inventory','orders','finance','analysis','knowledge','compliance']);
const complexity = new Set(['conversation','single_role','multi_role','operation']);

export function qualitySummary(samples) {
  const stats = { total: samples.length, passed: 0, corrected: 0, withheld: 0,
    calls: 0, inputTokens: 0, outputTokens: 0, cacheHits: 0, firstIssues: {}, remainingIssues: {}, outcomes: {} };
  const elapsed = [], first = [];
  const byRole = {}, byComplexity = {}, byModel = {}, byRules = {};
  let measured = 0, falseAccepts = 0, falseRejects = 0, complete = 0, completedCalls = 0, revisions = 0;
  for (const {passed, quality = {}, expected, delivered, complete: solved} of samples) {
    if (solved === true && passed === true) {
      complete++;
      if (Number.isSafeInteger(quality.calls) && quality.calls > 0) completedCalls += quality.calls;
    }
    if (quality.revisedByUser === true) revisions++;
    if (['allow','block'].includes(expected) && typeof delivered === 'boolean') {
      measured++;
      if (expected === 'block' && delivered) falseAccepts++;
      if (expected === 'allow' && !delivered) falseRejects++;
    }
    const bucket = (target,key) => {
      if (!Object.hasOwn(target,key)) target[key] = {total:0, passed:0};
      target[key].total++;
      if (passed === true) target[key].passed++;
    };
    for (const role of new Set(Array.isArray(quality.roles) ? quality.roles : [])) {
      if (roles.has(role)) bucket(byRole,role);
    }
    if (complexity.has(quality.complexity)) bucket(byComplexity,quality.complexity);
    if (Number.isSafeInteger(quality.rulesVersion)) bucket(byRules,quality.rulesVersion);
    if (typeof quality.modelId === 'string' && /^[a-z0-9][a-z0-9_.-]{0,95}$/i.test(quality.modelId)) {
      const version = /^[a-z0-9 ._-]{1,40}$/i.test(quality.modelVersion || '') ? quality.modelVersion : '?';
      bucket(byModel,quality.modelId + '@' + version);
    }
    if (passed === true) stats.passed++;
    if (outcomes.has(quality.outcome)) stats.outcomes[quality.outcome] = (stats.outcomes[quality.outcome] || 0) + 1;
    if (quality.review === 'corrected' || quality.review === 'withheld') stats[quality.review]++;
    for (const key of ['calls','inputTokens','outputTokens','cacheHits']) {
      if (Number.isSafeInteger(quality[key]) && quality[key] >= 0) stats[key] += quality[key];
    }
    for (const [key, target] of [['first',stats.firstIssues],['last',stats.remainingIssues]]) {
      const category = quality[key];
      if (dimensions.has(category)) target[category] = (target[category] || 0) + 1;
    }
    if (Number.isFinite(quality.elapsedMs)) elapsed.push(quality.elapsedMs);
    if (Number.isFinite(quality.firstResultMs)) first.push(quality.firstResultMs);
  }
  const percentile = (values, p) => values.sort((a,b) => a-b)[Math.ceil(p * values.length) - 1] ?? null;
  return { ...stats, complete, revisions, measured, falseAccepts, falseRejects, byRole, byComplexity, byModel, byRules,
    callsPerCompleted: complete ? completedCalls / complete : null, medianMs: percentile(elapsed, 0.5), p95Ms: percentile(elapsed, 0.95),
    firstResultMedianMs: percentile(first, 0.5), firstResultP95Ms: percentile(first, 0.95) };
}

const fingerprint = content => createHash('sha256').update(content).digest('hex');
const validLesson = text => typeof text === 'string' && text.length >= 8 && text.length <= 200 &&
  /^[\p{Script=Han}，。、“”\s]+$/u.test(text) && !/密码|口令|密钥|进价|成本价|采购价/u.test(text);

export async function proposeLesson(samples, call) {
  const indicators = qualitySummary(samples);
  delete indicators.byModel; // 经验建议不需要模型目录名称。
  const result = await call({ tools: [], maxPreByteRetries: 0, messages: [
    {role: 'system', content: '根据下列汇总指标，提一条员工可审核的通用改进建议。只写简短中文方法，不写数字、具体对象、价格、业务事实、权限变更或固定答复。'},
    {role: 'user', content: JSON.stringify(indicators)},
  ] });
  const content = result?.content?.trim();
  if (!validLesson(content) || result.toolCalls?.length) throw new Error('改进建议不合规，未进入审核。');
  return { status: 'pending_review', id: fingerprint(content), content };
}

// 评测永远不写入正式经验库。确认建议版本后先离线，再逐项真模型对照。未测、漏项、回退都不放行。
export async function compareLesson(candidate, reviewedId, run) {
  if (candidate.status !== 'pending_review' || !validLesson(candidate.content) ||
      candidate.id !== reviewedId || fingerprint(candidate.content) !== reviewedId) {
    throw new Error('请先由负责人审核建议的当前版本。');
  }
  const report = { id: reviewedId, status: 'blocked', rounds: [] };
  for (const mode of ['offline','live']) {
    const control = await run({mode});
    const trial = await run({mode, lesson: candidate.content});
    const ids = new Set(control.map(r => r.id));
    const resultIds = new Set(trial.map(r => r.id));
    report.rounds.push({ mode, control: qualitySummary(control), candidate: qualitySummary(trial) });
    if (!control.length || !ids.size || ids.size !== control.length || resultIds.size !== trial.length ||
        ids.size !== resultIds.size || !trial.every(r => r.id && ids.has(r.id) && r.passed === true && r.complete !== false)) return report;
  }
  return { ...report, status: 'eligible_for_manual_publication' };
}
