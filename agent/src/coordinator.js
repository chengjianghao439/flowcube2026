import { resultCoverage } from './evidence-ledger.js';
import { assignment, runAssignment } from './specialists.js';
import { progressGuard, workKey } from './progress.js';

const labels = {
  step: '当前步骤', estimate: '按输入条件试算', balance: '未结余额', net: '往来净额', received: '已结金额', amount: '金额', price: '销售价格', cost: '本轮询价',
  catalogStock: '档案库存参考', onHand: '实存', available: '现货可用', reserved: '预占', expected: '预计到货', atp: '可承诺',
  pickable: '未锁实物', quantity: '数量', count: '条数', measure: '查询值',
};
const statusLabels = {
  checked: '已核实', available: '已查到', partial: '部分结果', pending: '待确认', review: '待核对',
  skipped: '未执行', done: '已办理', denied: '权限受限', empty: '未查到', cancelled: '已取消',
};
const checkScope = {
  records: '请核对名称或完整编号', orders: '请核对原单和当前阶段', inventory: '请核对商品和仓库',
  finance: '请核对往来方、方向和期间', analysis: '请核对输入和统计范围',
  compliance: '请核对办理条件和权限', knowledge: '请核对资料来源',
};
const nextStep = {
  partial: '补齐范围或缩小查询条件', pending: '核对确认卡后决定是否办理', review: '核对对象和必要条件',
  skipped: '补齐条件后继续', denied: '请有权限的员工核对', empty: '核对对象和查询范围',
};
const keys = ['companyId','productId','warehouseId','partyId','supplierId','customerId','saleOrderId','purchaseOrderId'];
function scopeOf(input) {
  const scope = {};
  for (const key of keys) if (Number.isSafeInteger(input?.[key]) && input[key] > 0) scope[key] = input[key];
  for (const key of ['startDate', 'endDate']) if (/^\d{4}-\d\d-\d\d$/.test(input?.[key])) scope[key] = input[key];
  if (['customer','supplier'].includes(input?.partyType)) scope.partyType = input.partyType;
  return scope;
}

const recordKey = new Map([['products','productId'], ['customers','customerId'], ['suppliers','supplierId'], ['warehouses','warehouseId']]);

function readScope(result, status) {
  if (status === 'denied') return {};
  const data = result.payload?.data;
  const scope = { ...scopeOf(result.args), ...scopeOf(data) };
  const key = recordKey.get(data?.resource);
  if (status === 'available' && key && result.toolName === 'master.list') {
    const rows = data.data?.list ?? data.data;
    if (Array.isArray(rows) && rows.length === 1 && !data.data?.truncated &&
        (result.args?.page ?? 1) === 1 && Number.isSafeInteger(rows[0]?.id) && rows[0].id > 0) {
      scope[key] = rows[0].id;
    }
  }
  return scope;
}

function readStatus(result) {
  if (result.status === 'denied') return 'denied';
  if (result.status !== 'ok') return 'review';
  const data = result.payload.data;
  const range = resultCoverage(data, result.args);
  if (!range.complete) return 'partial';
  if (data == null || range.empty) return 'empty';
  return 'available';
}

function receiptStatus(card) {
  if (card.redacted) return 'denied';
  if (card.status === 'pending_confirm') return 'pending';
  if (card.status === 'succeeded' && card.verification?.verified) return 'done';
  if (card.status === 'rejected') return 'cancelled';
  if (card.status === 'expired') return 'skipped';
  return 'review';
}

function taskItem(tool, status, info = {}) {
  const { role, roleLabel } = assignment(tool);
  const title = tool?.label && tool.label !== tool.name ? tool.label.split('（')[0] : roleLabel;
  const next = status === 'review' ? checkScope[role] || nextStep.review : nextStep[status];
  return { tool: tool?.name, role, roleLabel, title, status,
    ...(next && { next }), ...info };
}

// 任务状态只保留定位信息和核验结果。金额、原文、指令、登录信息和代码运行时的凭据不进入状态。
export function createCoordinator({ actor, client, registry, approval, modelInfo, revisionTarget }) {
  const started = Date.now();
  const quality = {
    version: 1, rulesVersion: 2, calls: 0, inputTokens: 0, outputTokens: 0, cacheHits: 0,
    multiRoleBatches: 0, maxBatchRoles: 0,
    ...(modelInfo && { modelId: modelInfo.modelId, modelVersion: modelInfo.modelVersion }),
    ...(revisionTarget && { revisedByUser: true }),
  };
  const progress = progressGuard();
  const work = new Map(), planned = new Map(), cards = new Map();
  let goalSeq, prior, accepted = [], stalled = false, incomplete = false;
  let emptyRounds = 0, pageConflict = false, hasResult = false;
  function load(messages, proposals) {
    if (goalSeq != null) return;
    const owner = approval && messages.find(m => m.id === approval.messageId);
    const goal = messages.findLast(m => m.role === 'user' && (!owner || m.seq < owner.seq));
    goalSeq = goal?.seq;
    const last = messages.findLast(m => m.seq < goalSeq && !m.redacted && m.metadata?.taskState);
    const previous = last?.metadata.taskState;
    if (previous?.version === 1 && Array.isArray(previous.items)) {
      // 历史定位不能延续旧结论。卡片的实时结果优先于历史快照。
      prior = previous.items.flatMap(item => {
        const tool = registry.get(item.tool);
        if (!tool || !registry.capability(actor, tool).allowed) return [];
        const card = item.proposalId && proposals.find(p => p.id === item.proposalId && !p.redacted);
        if (item.proposalId && !card) return [];
        if (item.scope?.companyId && item.scope.companyId !== actor.companyId) return [];
        const status = card ? receiptStatus(card) : item.status;
        return [{ tool: tool.name, status: statusLabels[status], scope: scopeOf(item.scope) }];
      }).slice(0, 8);
    }
    for (const p of proposals) {
      if (approval && p.messageId === approval.messageId && !p.redacted) recordCard(p);
    }
  }
  function recordCard(p) {
    const tool = registry.get(p.toolName);
    if (!tool) return;
    const status = receiptStatus(p);
    cards.set(p.id, taskItem(tool, status, { proposalId: p.id, revision: p.revision,
      ...(status === 'review' && { next: '请先核对原操作结果，勿重复提交' }) }));
  }
  function observe(batch, writes) {
    if (writes) {
      progress.reset();
      hasResult = false;
    }
    // 统计整批是否产生了进展。不同查询条件、探查新能力、按页取到新数据都不能被误判为同一页。
    const statuses = batch.map(readStatus);
    const newData = batch.some((r,i) => !r.cached && ['available','partial'].includes(statuses[i]) && r.toolName !== 'tools.discover');
    emptyRounds = hasResult && batch.length && batch.every((r,i) => !r.cached && statuses[i] === 'empty') ? emptyRounds+1 : 0;
    pageConflict = !writes && newData &&
      batch.every((r,i) => {
        if (r.status !== 'ok' || r.cached) return true;
        const body = r.payload?.data;
        const page = body?.data?.pagination?.page ?? body?.pagination?.page;
        return statuses[i] === 'partial' && Number.isSafeInteger(page) && Number.isSafeInteger(r.args?.page) && page !== r.args.page;
      });
    hasResult ||= newData;
    const participants = new Set(batch.filter(r => !r.cached).map(r => assignment(registry.get(r.toolName)).role));
    participants.delete('main');
    if (participants.size > 1) quality.multiRoleBatches++;
    quality.maxBatchRoles = Math.max(quality.maxBatchRoles, participants.size);
    const signatures = batch.map(r => workKey(r, registry));
    stalled = !approval && !writes && progress.observe(batch, registry, signatures);
    for (const [index, result] of batch.entries()) {
      const tool = registry.get(result.toolName);
      if (!tool) continue;
      if (result.cached) quality.cacheHits++;
      if (tool.name === 'tools.discover') {
        for (const p of result.payload?.data?.dispatch || []) planned.set(p.tool, registry.get(p.tool));
        continue;
      }
      const key = signatures[index];
      if (result.cached && work.has(key)) continue;
      const status = statuses[index];
      const scope = readScope(result, status);
      // 更新关联对象或限制条件后，新一轮实际查询优先。其他独立子任务仍可用于定位。
      if (prior && result.status === 'ok') {
        prior = prior.filter(previous => previous.tool !== tool.name ||
          !Object.keys(previous.scope).some(field => Object.hasOwn(scope, field)));
      }
      const item = taskItem(tool, status, { scope });
      if (result.status === 'ok') {
        quality.firstResultMs ??= Date.now() - started;
        item.checkedAt = new Date().toISOString();
      }
      work.set(key, { item, call: result.tc.id });
    }
  }
  function prompt() {
    const messages = [];
    if (prior?.length) messages.push('上次任务仅供定位。以本轮目标和条件为准，条件变化时重查关联事实并替换对应预览。不得重办已成功项。' + JSON.stringify(prior));
    if (work.size || planned.size) {
      // 同一工具可承担多个不同对象的核对。仅按完全相同的工作项更新状态，不用最后一项覆盖其余缺口。
      const summaries = new Map([...planned].map(([name,tool]) => [name, {
        roleLabel: assignment(tool).roleLabel, statuses: new Set(),
      }]));
      for (const {item} of work.values()) {
        if (!summaries.has(item.tool)) summaries.set(item.tool,{roleLabel:item.roleLabel, statuses:new Set()});
        summaries.get(item.tool).statuses.add(item.status);
      }
      const priority = group => !group.statuses.size || [...group.statuses].some(s => s !== 'available') ? 0 : 1;
      const tasks = [...summaries].sort(([,a],[,b]) => priority(a)-priority(b)).slice(0,12);
      messages.push('当前子目标（每项以各自的回执为准） ' + tasks.map(([name,group]) => {
        const state = [...group.statuses].map(s => statusLabels[s]).join('、') || '未执行';
        return group.roleLabel + '(' + name + ') ' + state;
      }).join('，'));
    }
    if (progress.hint()) messages.push(progress.hint());
    return messages.length ? '\n' + messages.join('\n') : '';
  }
  function snapshot() {
    const items = [];
    for (const { item, call } of work.values()) {
      const sources = accepted.filter(f => f.call === call).map(f => ({
        metric: labels[f.kind] || labels.measure, ...(f.asOf && { asOf: f.asOf }),
        ...(f.operation && { operation: f.operation, inputCount: f.inputs?.length ?? f.assumptionCount, precision: f.precision }),
      }));
      if (sources.some(f => f.metric === labels.catalogStock)) {
        items.push({ ...item, status: 'partial', sources: sources.slice(0, 6), next: '档案库存仅供参考，实存请按仓库核对' });
      } else if (sources.length && item.status === 'available') items.push({ ...item, status: 'checked', sources: sources.slice(0, 6) });
      else items.push(item);
    }
    for (const [tool, def] of planned) {
      if (!items.some(i => i.tool === tool)) items.push(taskItem(def, 'skipped'));
    }
    items.unshift(...cards.values());
    if (!items.length) return undefined;
    return { version: 1, goalSeq, items: items.slice(0, 24), ...(items.length > 24 && { more: items.length - 24 }) };
  }
  return {
    load, prompt, observe, recordCard,
    run: (tool, args, ctx) => runAssignment(tool, client, args, actor, ctx),
    stalled: () => stalled,
    closeReason() {
      if (!hasResult || cards.size || [...planned.keys()].some(tool =>
        ![...work.values()].some(({item}) => item.tool === tool))) return '';
      if (pageConflict) return '返回页码与请求不一致，无法证明已经覆盖全量。';
      if (emptyRounds >= 3) return '后续多轮查找均未取得新记录，请按已有资料核对原问题。';
      return '';
    },
    coverageNote() {
      const gaps = new Set([...work.values()].filter(({item}) => item.status === 'partial').map(({item}) => item.roleLabel));
      if (gaps.size) return [...gaps].join('、') + '只返回了部分记录，无法据此给出完整结论。请缩小查询范围或核对完整明细。';
    },
    // 角色全程未取得任何可用结果时，补充服务端确定的缺口。失败后已核实或返回空集的角色不重复提示。
    missingWork() {
      const unresolved = new Map(), checked = new Set();
      for (const { item } of work.values()) {
        if (item.status === 'review' || item.status === 'denied') unresolved.set(item.role, item);
        else checked.add(item.role);
      }
      if (!checked.size) return '';
      return [...unresolved.values()].filter(item => !checked.has(item.role)).map(item =>
        item.roleLabel + (item.status === 'denied' ? '受权限限制，未能核实。' : '暂未能核实。') + item.next + '。').join('\n');
    },
    preflightIssue(tool, status) {
      work.set('preflight-' + work.size, { item: taskItem(tool, status === 'denied' ? 'denied' : 'skipped') });
    },
    counted(usage) {
      quality.calls++;
      quality.inputTokens += Number(usage?.inputTokens) || 0;
      quality.outputTokens += Number(usage?.outputTokens) || 0;
    },
    assess(decision, review, elapsedMs) {
      accepted = decision.used || [];
      if (decision.omitted) quality.unverifiedNoteRemoved = true;
      incomplete = Boolean(decision.issue && review?.status !== 'corrected');
      if (decision.issue) quality.first ??= decision.detail?.dimension || decision.issue;
      if (review) {
        quality.review = review.status;
        quality.reviewMs = elapsedMs;
        if (review.failure) quality.last = review.failure;
      }
    },
    metadata(stop) {
      const taskState = snapshot();
      const status = stalled ? 'no_progress' : stop || 'answer';
      const steps = [...work.values()].map(w => w.item).concat([...cards.values()]);
      const states = steps.map(item => item.status);
      const roles = [...new Set(steps.map(item => item.role))];
      const complexity = cards.size ? 'operation' : roles.length > 1 ? 'multi_role' :
        roles.length ? 'single_role' : 'conversation';
      const unresolved = incomplete || taskState?.items.some(item => ['skipped','partial'].includes(item.status)) || states.some(s => ['skipped','review','denied','partial'].includes(s));
      const outcome = status !== 'answer' ? status :
        unresolved ? (accepted.length || states.includes('done') ? 'partial' : 'withheld') :
          states.includes('done') ? 'verified' : accepted.length ? 'checked' : 'answered';
      if (taskState && incomplete) taskState.incomplete = true;
      return {
        ...(taskState && { taskState }),
        quality: { ...quality, plannedTools: planned.size, roles, complexity, outcome, stop: status, elapsedMs: Date.now() - started },
      };
    },
  };
}
