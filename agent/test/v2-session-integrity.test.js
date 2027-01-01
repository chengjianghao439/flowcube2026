import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { createMemorySessionStore } from '../src/store.js';
import { createR2Proposal } from '../src/policy.js';
import { createAgentRuntime } from '../src/runtime.js';
import { loadAllMessagesSince } from '../src/loop.js';
import { registry } from '../src/tools.js';
import { config } from '../src/config.js';

const actor = { id: 42, isSuper: true, username: 'synthetic', warehouseIds: null, permissions: [] };
const tool = registry.get('stockcheck.create_draft');
const args = { warehouseId: 1, issueToPda: true };
function configuredModel(t) {
  const original = { ...config.model };
  Object.assign(config.model, { baseUrl: 'http://fixture.invalid', name: 'mock', apiKey: randomUUID() });
  t.after(() => Object.assign(config.model, original));
}

async function context(length = 1, count = 1) {
  const store = createMemorySessionStore();
  const session = await store.createSession({ userId: actor.id, title: '模拟会话' });
  const queries = [];
  const writes = [];
  const runs = [];
  const events = [];
  const client = {
    async get(path) {
      if (path.startsWith('/api/assistant/context?')) {
        queries.push(decodeURIComponent(path.split('q=')[1]));
        return {};
      }
      return path.includes('warehouses') ? [{ id: 1, name: '模拟仓' }] : { id: 7, checkNo: 'M-7' };
    },
    async post(_path, _body, { requestKey }) { writes.push(requestKey); return { id: 7 }; },
    async requestStatus() { return { status: 'success', resourceId: 7 }; },
  };
  for (let i = 1; i <= length; i++) {
    await store.appendMessage(session.id, actor.id, { role: 'user', content: '模拟指令' + i });
  }
  const cards = [];
  const add = async (n = 1) => {
    const calls = Array.from({ length: n }, (_, idx) => ({
      id: 'mock-call-' + idx, function: { name: 'stockcheck__create_draft', arguments: JSON.stringify(args) },
    }));
    const message = await store.appendMessage(session.id, actor.id, { role: 'assistant', toolCalls: calls });
    for (const call of calls) {
      cards.push(await createR2Proposal({ store, client, actor, tool, args, sessionId: session.id, messageId: message.id, toolCallId: call.id }));
    }
    await store.updateSession(session.id, actor.id, { status: 'awaiting_approval' });
  };
  await add(count);
  const runtime = createAgentRuntime({
    store, llmCall: async ({ messages }) => { runs.push(messages); return { content: '模拟回复', toolCalls: [] }; }, fastLlmCall: async () => null,
  });
  const post = (pathname, body, signal) => runtime.dispatch({
    method: 'POST', pathname, body, signal, actor, client, emit: event => events.push(event),
  });
  const action = (name, card = cards[0], resume = true) => post('/proposals/' + card.id + '/' + name, { revision: card.revision, resume });
  const batch = (targets = cards, signal) => post('/proposals/batch-approve', {
    items: targets.map(card => ({ proposalId: card.id, revision: card.revision })),
  }, signal);
  const results = async () => (await loadAllMessagesSince(store, session.id, actor.id)).filter(m => m.role === 'tool');
  const status = async () => (await store.getSession(session.id, actor.id)).status;
  const turn = () => post('/sessions/' + session.id + '/turns', { message: '接续模拟新指令' });
  return { store, session, actor, client, cards, queries, writes, runs, events, action, batch, results, status, turn, add };
}

test('长会话接续取最新员工指令，审批事件保留外层结果，不重复回灌', async t => {
  configuredModel(t);
  for (const n of [5, 43, 121, 516]) {
    const c = await context(n);
    const res = await c.action('approve');
    assert.equal(res.status, 'succeeded');
    assert.ok(res.continued);
    assert.deepEqual(c.queries, ['模拟指令' + n]);
    assert.equal(c.events.filter(event => event === 'done').length, 0, '由控制器返回含 proposal 的外层 done');
    await Promise.all([c.action('recover'), c.action('recover'), c.action('approve')]);
    assert.equal((await c.results()).length, 1);
    assert.equal(c.runs.length, 1);
    assert.deepEqual(c.writes, [c.cards[0].requestKey]);
  }
});

test('关闭自动续跑时，确认、取消、明确失败都保留单条工具结果并复位会话', async t => {
  configuredModel(t);
  for (const status of ['succeeded', 'rejected', 'failed']) {
    const c = await context();
    if (status === 'failed') c.client.post = async () => { throw Object.assign(new Error('模拟拒绝'), { status: 400 }); };
    const name = status === 'rejected' ? 'reject' : 'approve';
    await c.action(name, c.cards[0], false);
    assert.equal(await c.status(), 'idle');
    assert.equal(c.runs.length, 0);
    const results = await c.results();
    assert.equal(results.length, 1);
    assert.equal(JSON.parse(results[0].content).status, status);
    if (status !== 'failed') await c.action(name);
    assert.equal((await c.results()).length, 1);
    assert.equal(c.runs.length, 0);
  }
});

test('同工具编号可跨轮次复用，每项提案同时恢复多次只回写一条结果', async () => {
  const c = await context();
  for (let i = 0; i < 2; i++) {
    if (i) await c.add();
    const proposal = c.cards[i];
    await c.store.updateProposal(proposal.id, actor.id, { status: 'result_unknown' });
    await Promise.all(Array.from({ length: 6 }, () => c.action('recover', proposal)));
  }
  assert.deepEqual((await c.results()).map(m => m.metadata.proposalId), c.cards.map(p => p.id));
  assert.equal(c.writes.length, 0);
});

test('跨会话、重复或失效编号的批量请求不允许提前写入第一张卡', async () => {
  const c = await context(2, 2);
  const other = await c.store.createSession({ userId: actor.id });
  const different = await createR2Proposal({ store: c.store, client: c.client, actor, tool, args, sessionId: other.id });
  for (const item of [different, c.cards[0], { id: 'invalid' }, { id: randomUUID() }, { ...c.cards[1], revision: 2 }]) {
    await assert.rejects(() => c.batch([c.cards[0], item]));
    assert.equal(c.writes.length, 0);
  }
});

test('批量提交中途断开时已发项待核对，后续项仍待确认，未触发模型', async t => {
  configuredModel(t);
  const c = await context(2, 2);
  const ctrl = new AbortController();
  c.client.post = async (_path, _body, { requestKey }) => {
    c.writes.push(requestKey);
    ctrl.abort();
    throw ctrl.signal.reason;
  };
  const batch = await c.batch(c.cards, ctrl.signal);
  assert.equal(batch.results.length, 1);
  assert.equal(batch.results[0].status, 'result_unknown');
  assert.deepEqual(c.writes, [c.cards[0].requestKey]);
  assert.equal((await c.store.getProposal(c.cards[1].id, actor.id)).status, 'pending_confirm');
  assert.equal(c.runs.length, 0);
  assert.equal(await c.status(), 'awaiting_approval');
});

test('批量完成仅续跑一次，回查失败时不让模型将未核验说成已核验', async t => {
  configuredModel(t);
  for (const mismatch of [false, true]) {
    const c = await context(42, 2);
    const get = c.client.get;
    if (mismatch) c.client.get = async path => path.includes('/stockcheck/') ? { id: 77 } : get(path);
    const res = await c.batch();
    assert.equal(res.results.length, 2);
    assert.equal(c.runs.length, mismatch ? 0 : 1);
    assert.deepEqual(c.queries, mismatch ? [] : ['模拟指令42']);
    assert.equal((await c.results()).length, 2);
    assert.equal(await c.status(), 'idle');
  }
});

test('结果未知时新指令保留待核对事实，迟到的回执可对应原调用，不能当作未执行', async () => {
  const c = await context();
  const card = c.cards[0];
  await c.store.updateProposal(card.id, actor.id, { status: 'result_unknown' });
  await c.turn();
  const receipt = () => JSON.parse(c.runs.at(-1).find(m => m.tool_call_id === card.toolCallId).content);
  assert.equal(receipt().status, 'result_unknown');
  assert.match(receipt().note, /重复提交/);
  await c.action('recover');
  await c.turn();
  assert.equal(receipt().status, 'succeeded');
  assert.equal(receipt().verification.verified, true);
  assert.equal(c.writes.length, 0);
});

test('已提交未核对的同一业务请求不能重开新键，其他任务仍可预检', async () => {
  const c = await context();
  const proposal = c.cards[0];
  await c.store.updateProposal(proposal.id, actor.id, { status: 'result_unknown' });
  const create = newArgs => createR2Proposal({ store: c.store, client: c.client, actor, tool, args: newArgs, sessionId: c.session.id });
  await assert.rejects(() => create(args), { code: 'ORIGINAL_RESULT_PENDING' });
  assert.equal((await create({ ...args, warehouseId: 2 })).status, 'pending_confirm');
});

test('模拟 MySQL 会话锁内按用户、会话、提案和工具号去重，最新指令倒序定位', async () => {
  const require = createRequire(import.meta.url);
  const path = require.resolve('../../backend/src/config/db');
  const original = require.cache[path];
  const calls = [];
  const conn = {
    async beginTransaction() { calls.push('begin'); },
    async query(sql, params) {
      calls.push('query');
      if (/FROM ai_sessions/.test(sql)) {
        assert.match(sql, /FOR UPDATE/);
        assert.deepEqual(params, ['mock', actor.id]);
        return [[{ id: 'mock' }]];
      }
      assert.match(sql, /FROM ai_session_messages/);
      assert.match(sql, /tool_call_id\s*=\s*\?/);
      assert.match(sql, /metadata_json.*proposalId/);
      assert.deepEqual(params, ['mock', actor.id, 'tc', 'prop']);
      return [[{ id: 99 }]];
    },
    async commit() { calls.push('commit'); },
    async rollback() { calls.push('rollback'); },
    release() { calls.push('release'); },
  };
  try {
    require.cache[path] = { exports: { pool: null } };
    const { createMysqlSessionStore } = require('../../backend/src/modules/assistant/session-store.mysql');
    const store = createMysqlSessionStore({
      async getConnection() { return conn; },
      async query(sql, params) {
        assert.match(sql, /role\s*=\s*'user'/);
        assert.match(sql, /ORDER BY seq DESC\s+LIMIT 1/);
        assert.deepEqual(params, ['mock', actor.id]);
        assert.match(sql, /metadata_json.*modelId/);
        return [[{ id: 2, content: '模拟指令', model_id:'selected-model' }]];
      },
    });
    const row = await store.appendMessage('mock', actor.id, { role: 'tool', toolCallId: 'tc', metadata: { proposalId: 'prop' } });
    assert.equal(row, null);
    assert.deepEqual(calls, ['begin', 'query', 'query', 'commit', 'release']);
    const latest = await store.getLatestUserMessage('mock', actor.id);
    assert.equal(latest.content, '模拟指令');
    assert.equal(latest.metadata.modelId, 'selected-model');
  } finally {
    if (original) require.cache[path] = original;
    else delete require.cache[path];
  }
});

test('审批前员工补充要求会明确取消旧卡，后续模型收到修改指令且原卡不得再确认', async () => {
  const c = await context();
  await c.turn();
  assert.ok(c.events.includes('proposal_updated'));
  assert.equal(JSON.parse((await c.results())[0].content).status, 'rejected_by_new_input');
  assert.equal(c.runs[0].at(-1).content, '接续模拟新指令');
  await assert.rejects(() => c.action('approve'), { code: 'PROPOSAL_ALREADY_CLOSED' });
  assert.equal(c.writes.length, 0);
});

test('后端服务将可解释的模型中断传给调用方，未识别内部故障仍然隐藏', async () => {
  const require = createRequire(import.meta.url);
  const path = require.resolve('../../backend/src/config/db');
  const original = require.cache[path];
  try {
    require.cache[path] = { exports: { pool: null } };
    const { createAssistantService } = require('../../backend/src/modules/assistant/assistant.service');
    for (const code of ['MODEL_INCOMPLETE', 'MODEL_EMPTY_RESPONSE', 'MODEL_INVALID_RESPONSE', 'UNKNOWN_INTERNAL']) {
      const service = createAssistantService({
        loadRuntime: async () => ({
          FlowClient: class {},
          createAgentRuntime: () => ({ async dispatch() { throw Object.assign(new Error('模拟错误'), { status: 502, code }); } }),
        }),
        storeFactory: createMemorySessionStore,
      });
      const req = { user: { userId: 42, username: 'synthetic', permissions: ['assistant.use'], warehouseIds: [1] },
        socket: { localPort: 1 }, headers: { authorization: randomUUID() } };
      await assert.rejects(() => service.dispatch(req, { method: 'POST', pathname: '/chat' }), {
        code: code === 'UNKNOWN_INTERNAL' ? 'ASSISTANT_UNAVAILABLE' : code,
      });
    }
  } finally {
    if (original) require.cache[path] = original;
    else delete require.cache[path];
  }
});

test('不同轮次复用一次工具号，后卡仓域收窄不能错误隐藏前轮仍有权查看的卡片和回复', async () => {
  const c = await context();
  const client = c.client;
  const before = c.cards[0];
  await c.action('approve', before, false);
  await c.store.appendMessage(c.session.id, actor.id, { role: 'user', content: '另一项盘点任务' });
  const otherArgs = { ...args, warehouseId: 2 };
  const m = await c.store.appendMessage(c.session.id, actor.id, {
    role: 'assistant', content: '第二仓模拟说明', metadata: { provenanceTracked: true },
    toolCalls: [{ id: before.toolCallId, function: { name: 'stockcheck__create_draft', arguments: JSON.stringify(otherArgs) } }],
  });
  await createR2Proposal({ store: c.store, client, actor, tool, args: otherArgs, sessionId: c.session.id, messageId: m.id, toolCallId: before.toolCallId });
  const user = { ...actor, isSuper: false, warehouseIds: [1], permissions: ['stockcheck.create'] };
  const detail = await createAgentRuntime({ store: c.store }).dispatch({ method: 'GET', pathname: '/sessions/' + c.session.id, actor: user, client });
  assert.notEqual(detail.messages.find(row => row.id === before.messageId).redacted, true);
  assert.equal(detail.messages.find(row => row.id === m.id).redacted, true);
  assert.equal(detail.proposals.find(p => p.id === before.id).verification?.verified, true);
  assert.doesNotMatch(JSON.stringify(detail), /第二仓模拟说明/);
});

test('工具审计写入失败不阻塞主业务，只记录定位字段和错误码', async t => {
  const require = createRequire(import.meta.url);
  const path = require.resolve('../../backend/src/config/db');
  const original = require.cache[path];
  const calls = [];
  t.mock.method(require('../../backend/src/utils/logger'), 'warn', (...args) => calls.push(args));
  try {
    require.cache[path] = { exports: { pool: null } };
    const { createMysqlSessionStore } = require('../../backend/src/modules/assistant/session-store.mysql');
    const entry = { sessionId: 'session-a', proposalId: 'proposal-a', toolName: tool.name,
      userId: actor.id, userName: '敏感姓名', redactedArgs: { note: '敏感字段' }, errorMessage: '敏感错误' };
    await createMysqlSessionStore({ query: async () => [] }).recordToolAudit(entry);
    assert.equal(calls.length, 0);
    const failing = createMysqlSessionStore({ async query() {
      throw Object.assign(new Error('含敏感数据的 SQL'), { code: 'ER_TEST_FAILURE' });
    } });
    await failing.recordToolAudit(entry);
    assert.equal(calls.length, 1);
    const info = calls[0][1];
    assert.equal(info.userId, actor.id);
    assert.equal(info.sessionId, entry.sessionId);
    assert.equal(info.proposalId, entry.proposalId);
    assert.equal(info.dbCode, 'ER_TEST_FAILURE');
    assert.doesNotMatch(JSON.stringify(calls), /敏感/);
  } finally {
    if (original) require.cache[path] = original;
    else delete require.cache[path];
  }
});

test('批内重复读取不跨确认请求，预检、提交复检、详情回查和续跑读取各自取现值', async t => {
  configuredModel(t);
  const store = createMemorySessionStore();
  const session = await store.createSession({ userId: actor.id, title: '确认后读取' });
  const queries = [];
  let written = false;
  let step = 0;
  const client = {
    async get(path) {
      if (path.startsWith('/api/assistant/context?')) return {};
      if (path === '/api/stockcheck/7') {
        queries.push('回查原单');
        return { id: 7, checkNo: 'SIM-7', status: 1 };
      }
      assert.match(path, /^\/api\/warehouses\//);
      const name = written ? '提交后仓库' : '提交前仓库';
      queries.push(name);
      return [{ id: 1, name }];
    },
    async post(path) {
      assert.equal(path, '/api/stockcheck/');
      queries.push('提交');
      written = true;
      return { id: 7 };
    },
  };
  const calls = () => [1, 2].map(i => ({ id: 'read-' + step + '-' + i, type: 'function',
    function: { name: 'master__list', arguments: JSON.stringify({ resource: 'warehouses' }) } }));
  const inputs = [];
  const runtime = createAgentRuntime({
    store, fastLlmCall: async () => null,
    llmCall: async ({ messages }) => {
      ++step;
      if (step === 1 || step === 3) return { content: '', toolCalls: calls() };
      inputs.push(messages.filter(m => m.role === 'tool').slice(-2)[0].content);
      if (step === 2) return { content: '', toolCalls: [{ id: 'stock-1', type: 'function',
        function: { name: 'stockcheck__create_draft', arguments: JSON.stringify(args) } }] };
      return { content: '模拟已核对' };
    },
  });
  const dispatch = (pathname, body) => runtime.dispatch({ method: 'POST', actor, client, pathname, body });
  const res = await dispatch('/sessions/' + session.id + '/turns', { message: '查询、下发盘点任务后再核对模拟仓库' });
  const card = res.proposals[0];
  const outcome = await dispatch('/proposals/' + card.id + '/approve', { revision: card.revision });
  assert.equal(outcome.proposal.verification.verified, true);
  assert.equal(step, 4);
  assert.deepEqual(queries, ['提交前仓库', '提交前仓库', '提交前仓库', '提交', '回查原单', '提交后仓库']);
  assert.match(inputs[0], /提交前仓库/);
  assert.match(inputs[1], /提交后仓库/);
  assert.doesNotMatch(inputs[1], /提交前仓库/);
});

async function multiCardScenario({ repeat = false, failSecond = false, unknown = false, claim = '两项全部成功。' } = {}) {
  const c = await context(1, 0);
  const get = c.client.get;
  c.client.get = async path => path.includes('/stockcheck/') ? { id: Number(path.split('/').at(-1)) } : get(path);
  c.client.post = async (_path, _body, { requestKey }) => {
    c.writes.push(requestKey);
    if (unknown && c.writes.length === 1) throw Object.assign(new Error('模拟提交后失联'), { status: 502 });
    if (failSecond && c.writes.length === 2) throw Object.assign(new Error('第二项冲突'), { status: 409 });
    return { id: c.writes.length };
  };
  const answers = [];
  const runtime = createAgentRuntime({
    store: c.store, fastLlmCall: async () => null,
    llmCall: async ({ messages, onTextDelta }) => {
      answers.push(messages);
      if (answers.length > 1) {
        for (const ch of claim) onTextDelta(ch);
        return { content: claim };
      }
      const toolCalls = [1, repeat ? 1 : 2].map((id, i) => ({
        id: 'make-' + i, type: 'function',
        function: { name: 'stockcheck__create_draft', arguments: JSON.stringify({ ...args, warehouseId: id }) },
      }));
      return { content: '请确认两项。', toolCalls };
    },
  });
  let stream = '';
  const request = (pathname, body) => runtime.dispatch({
    method: 'POST', pathname, body, actor, client: c.client,
    emit: (event, data) => { if (event === 'text_delta') stream += data.delta; },
  });
  const { proposals } = await request('/sessions/' + c.session.id + '/turns', { message: '准备盘点' });
  const execute = acknowledgeRepeat => request('/proposals/batch-approve', {
    items: proposals.map(p => ({ proposalId: p.id, revision: p.revision, acknowledgeRepeat })),
  });
  return { ...c, proposals, execute, stream: () => stream, answers };
}

test('同批仅部分执行成功时按卡片报告真实结果，流、最终返回与落库均不误报', async t => {
  configuredModel(t);
  for (const failSecond of [false, true]) {
    const claim = '我已下发两张盘点任务，全部成功。';
    const c = await multiCardScenario({ failSecond, claim });
    const r = await c.execute();
    assert.deepEqual(r.results.map(p => p.status), ['succeeded', failSecond ? 'failed' : 'succeeded']);
    const saved = (await c.store.listMessages(c.session.id, actor.id)).at(-1);
    assert.equal(r.continued.message.content, saved.content);
    assert.equal(c.stream().includes(claim), !failSecond);
    assert.equal(saved.content === claim, !failSecond);
    if (failSecond) {
      assert.match(saved.content, /成功\s*1/);
      assert.match(saved.content, /失败\s*1/);
    }
  }
});

test('模型同轮重复建议保留两张卡。普通批量仅处理首项，明确确认两项才分别提交', async t => {
  configuredModel(t);
  for (const acknowledge of [false, true]) {
    const c = await multiCardScenario({ repeat: true });
    const [first, second] = c.proposals;
    assert.equal(c.proposals.length, 2);
    assert.notEqual(first.id, second.id);
    assert.equal(second.preview.similarInBatch, true);
    assert.match(JSON.stringify(second.preview.alerts), /相同/);
    const r = await c.execute(acknowledge);
    assert.deepEqual(r.results.map(x => x.status), ['succeeded', acknowledge ? 'succeeded' : 'pending_confirm']);
    assert.equal(c.writes.length, acknowledge ? 2 : 1);
    if (!acknowledge) await c.action('approve', second, false);
    assert.equal(new Set(c.writes).size, 2);
    await c.action('approve', second, false);
    assert.equal(c.writes.length, 2);
  }
});

test('重复建议首笔失联不能换键继续，原卡核实后方可单独确认第二笔', async t => {
  configuredModel(t);
  const c = await multiCardScenario({ repeat: true, unknown: true });
  const [first, second] = c.proposals;
  const r = await c.execute(true);
  assert.deepEqual(r.results.map(x => x.status), ['result_unknown', 'pending_confirm']);
  await assert.rejects(c.action('approve', second), { code: 'ORIGINAL_RESULT_PENDING' });
  assert.equal(c.writes.length, 1);
  await c.action('recover', first);
  await c.action('approve', second);
  assert.equal(c.writes.length, 2);
});

test('会话详情与实际模型调用均保留第 25001 条改口，坏游标或部分读取不得当成完整历史', async () => {
  const c = await context();
  const total = 25001;
  const latest = '撤回，不要继续。';
  const rows = Array.from({ length: total }, (_, i) => ({
    id: i + 1, seq: i + 1, role: 'user', content: i + 1 === total ? latest : '旧要求',
  }));
  const cursors = [];
  c.store.listMessages = async (_s, _u, { afterSeq, limit }) => {
    cursors.push(afterSeq);
    return rows.slice(afterSeq, afterSeq + limit);
  };
  const session = await c.store.updateSession(c.session.id, actor.id, { summaryText: '之前有旧要求', summaryThroughSeq: 24990 });
  const runtime = createAgentRuntime({ store: c.store });
  const detail = await runtime.dispatch({ method: 'GET', pathname: '/sessions/' + session.id, actor, client: c.client });
  assert.equal(detail.messages.at(-1).content, latest);
  cursors.length = 0;
  const { runAgentLoop } = await import('../src/loop.js');
  await runAgentLoop({
    store: c.store, session, actor, client: c.client, registry, triggerText: latest,
    llmCall: async ({ messages }) => {
      c.runs.push(messages);
      return { content: '收到。' };
    },
    fastLlmCall: async () => null,
  });
  assert.equal(c.runs[0].at(-1).content, latest);
  assert.equal(cursors.filter(n => n === 0).length, 1);
  await assert.rejects(loadAllMessagesSince(c.store, session.id, actor.id, 0, { pageSize: 2, maxPages: 2 }), { code: 'SESSION_HISTORY_INCOMPLETE' });
  c.store.listMessages = async () => rows.slice(0, 2);
  await assert.rejects(loadAllMessagesSince(c.store, session.id, actor.id, 0, { pageSize: 2 }), { code: 'SESSION_HISTORY_INCOMPLETE' });
});

test('摘要跨越原写入后仍按当前回执告知模型，迟到成功覆盖旧状态，撤权不泄露单号', async () => {
  const c = await context();
  const { runAgentLoop } = await import('../src/loop.js');
  const [p] = c.cards;
  await c.store.updateProposal(p.id, actor.id, { status: 'result_unknown' });
  for (let i = 0; i < 12; i++) {
    await c.store.appendMessage(c.session.id, actor.id, { role: 'user', content: '材料'.repeat(3400) });
    await c.store.appendMessage(c.session.id, actor.id, { role: 'assistant', content: '收到' });
  }
  const inputs = [];
  const invoke = async user => {
    await c.store.appendMessage(c.session.id, actor.id, { role: 'user', content: '核对刚才业务结果' });
    await runAgentLoop({
      store: c.store, session: await c.store.getSession(c.session.id, actor.id), actor: user, registry, client: c.client,
      llmCall: async ({ messages }) => { c.runs.push(messages); return { content: '好。' }; },
      fastLlmCall: async ({ messages }) => { inputs.push(messages.at(-1).content); return { content: '仅保留普通过往摘要' }; },
    });
    return JSON.stringify(c.runs.at(-1));
  };
  assert.match(await invoke(actor), /result_unknown/);
  assert.match(inputs[0], /result_unknown/);
  assert.ok((await c.store.getSession(c.session.id, actor.id)).summaryThroughSeq > 2);
  await c.action('recover');
  const latest = await invoke(actor);
  assert.match(latest, /M-7/);
  assert.doesNotMatch(latest, /result_unknown/);
  const denied = await invoke({ ...actor, isSuper: false, warehouseIds: [2], permissions: ['stockcheck.create'] });
  assert.doesNotMatch(denied, /M-7/);
  assert.equal(c.writes.length, 0);
});

test('MySQL 尾序号只查本会话和原账号。续读封顶、跨页取消与缺失尾页分别处理', async () => {
  const require = createRequire(import.meta.url);
  const path = require.resolve('../../backend/src/config/db');
  const original = require.cache[path];
  try {
    require.cache[path] = { exports: { pool: null } };
    const { createMysqlSessionStore } = require('../../backend/src/modules/assistant/session-store.mysql');
    let reads = 0;
    const store = createMysqlSessionStore({ async query(sql, values) {
      assert.match(sql, /WHERE session_id = \? AND user_id = \?/);
      if (/ORDER BY seq DESC LIMIT 1/.test(sql)) {
        assert.deepEqual(values, ['mock', actor.id]);
        return [[{ seq: 5 }]];
      }
      assert.match(sql, /seq > \?\s+ORDER BY seq ASC/);
      assert.deepEqual(values, ['mock', actor.id, reads++ * 2, 2]);
      return [[1, 2].map(i => ({ seq: values[2] + i, id: i, role: 'user', user_id: actor.id, session_id: 'mock' }))];
    } });
    const list = await loadAllMessagesSince(store, 'mock', actor.id, 0, { pageSize: 2 });
    assert.deepEqual(list.map(m => m.seq), [1, 2, 3, 4, 5]);
    assert.equal(reads, 3);
    const ctrl = new AbortController();
    const broken = {
      async listMessages(_s, _u, { afterSeq }) { return afterSeq ? [] : [{ seq: 1 }, { seq: 2 }]; },
      async getLastMessageSeq() { return 3; },
    };
    await assert.rejects(loadAllMessagesSince(broken, 'mock', actor.id, 0, { pageSize: 2 }), { code: 'SESSION_HISTORY_INCOMPLETE' });
    broken.getLastMessageSeq = async () => { ctrl.abort(); return 3; };
    await assert.rejects(loadAllMessagesSince(broken, 'mock', actor.id, 0, { pageSize: 2, signal: ctrl.signal }), { name: 'AbortError' });
  } finally {
    if (original) require.cache[path] = original;
    else delete require.cache[path];
  }
});

test('摘要游标超出最新记录时停止，不能以旧摘要替代最新改口', async () => {
  for (const summaryThroughSeq of [999, 4]) {
    const c = await context();
    await c.store.updateSession(c.session.id, actor.id, { summaryThroughSeq, summaryText: '无效旧摘要' });
    await assert.rejects(c.turn(), { code: 'SESSION_HISTORY_INCOMPLETE' });
    assert.equal(c.runs.length, 0);
    assert.equal(c.writes.length, 0);
  }
});

test('同批一项预检失败，另一张卡单独通过后也不能把两项都说成成功', async t => {
  configuredModel(t);
  const c = await context(1, 0);
  let steps = 0;
  const claim = '两项已经全部下发成功。';
  const runtime = createAgentRuntime({
    store: c.store, fastLlmCall: async () => null, llmCall: async ({ onTextDelta }) => {
      if (steps++) { onTextDelta(claim); return { content: claim }; }
      return { content: '请核对以下内容', toolCalls: [args, { ...args, productIds: [] }].map((a, i) => ({
        id: String(i), function: { name: 'stockcheck__create_draft', arguments: JSON.stringify(a) },
      })) };
    },
  });
  const send = (pathname, body) => runtime.dispatch({
    method: 'POST', pathname, body, actor, client: c.client, emit: (event, data) => {
      if (event === 'text_delta') c.events.push(data.delta);
    },
  });
  const r = await send('/sessions/' + c.session.id + '/turns', { message: '办理这两项' });
  assert.equal(r.proposals.length, 1);
  const a = await send('/proposals/' + r.proposal.id + '/approve', { revision: 1 });
  assert.equal(c.writes.length, 1);
  assert.doesNotMatch(c.events.join(''), /全部下发成功/);
  assert.match(a.continued.message.content, /未提交\s*1/);
});

test('同一消息的两项同名工具跨摘要后按提案与授权仓分别保留，不带原始备注，缩仓后隐藏失权卡', async () => {
  const c = await multiCardScenario();
  const [a, b] = c.proposals;
  assert.equal(a.messageId, b.messageId);
  for (const [card, status] of [[a, 'result_unknown'], [b, 'failed']]) {
    await c.store.updateProposal(card.id, actor.id, { status, error: { message: '原始备注不能带入压缩状态' } });
  }
  const { runAgentLoop } = await import('../src/loop.js');
  const rows = await c.store.listMessages(c.session.id, actor.id);
  await c.store.updateSession(c.session.id, actor.id, { summaryText: '刚才两项', summaryThroughSeq: rows.at(-1).seq });
  const view = async user => {
    await c.store.appendMessage(c.session.id, actor.id, { role: 'user', content: '这些操作各是什么状态' });
    await runAgentLoop({
      actor: user, store: c.store, session: await c.store.getSession(c.session.id, actor.id), client: c.client, registry,
      llmCall: async ({ messages }) => { c.runs.push(messages); return { content: '查看操作卡' }; },
    });
    return c.runs.at(-1)[0].content;
  };
  const summary = await view(actor);
  const first = summary.split('\n').find(s => s.includes(a.id));
  const second = summary.split('\n').find(s => s.includes(b.id));
  assert.ok(first && second && first !== second);
  assert.match(first, /result_unknown/);
  assert.match(first, /"warehouseIds":\[1\]/);
  assert.match(second, /failed/);
  assert.match(second, /"warehouseIds":\[2\]/);
  assert.doesNotMatch(summary, /原始备注不能带入/);
  const restricted = await view({ ...actor, isSuper: false, permissions: ['stockcheck.create'], warehouseIds: [1] });
  assert.equal(restricted.includes(b.id), false);
  assert.doesNotMatch(restricted, /"warehouseIds":\[2\]/);
});

const whOwner = {
  id: 92, roleId: 7, username: 'synthetic', isSuper: false, warehouseIds: [1, 2],
  permissions: ['assistant.use', 'inventory.view', 'sale.order.view', 'warehouse.task.view', 'warehouse.view', 'product.view'],
};

async function historyView({ name, input, get, marker, legacy, owner = whOwner }) {
  const store = createMemorySessionStore();
  const session = await store.createSession({ userId: owner.id, title: '合成历史' });
  const call = { id: 'scope-call', type: 'function', function: { name: name.replace('.', '__'), arguments: JSON.stringify(input) } };
  let step = 0;
  let latest;
  const reads = [];
  const client = { async get(path) {
    if (path.startsWith('/api/assistant/context?')) return {};
    reads.push(path);
    return get(path);
  } };
  const rt = createAgentRuntime({
    store, fastLlmCall: async () => null,
    llmCall: async ({ messages }) => {
      latest = JSON.stringify(messages);
      if (legacy || step++ > 1) return { content: '继续核对' };
      if (step === 1) return { content: '', toolCalls: [call] };
      const result = JSON.parse(messages.find(m => m.role === 'tool').content);
      assert.equal(result.ok, true, result.error);
      return { content: marker };
    },
  });
  const dispatch = (actor, message) => rt.dispatch({
    method: message ? 'POST' : 'GET', pathname: '/sessions/' + session.id + (message ? '/turns' : ''),
    body: { message }, actor, client,
  });
  if (legacy) {
    for (const msg of [
      { role: 'user', content: '请查看业务情况' },
      { role: 'assistant', toolCalls: [call] },
      { role: 'tool', toolCallId: call.id, toolName: name, content: JSON.stringify(legacy.payload), metadata: legacy.metadata },
      { role: 'assistant', content: marker },
    ]) await store.appendMessage(session.id, owner.id, msg);
  } else {
    await dispatch(owner, '请查看业务情况');
  }
  const unrestricted = { ...owner, warehouseIds: null };
  const original = await dispatch(unrestricted);
  assert.ok(JSON.stringify(original).includes(marker));
  const oldCount = reads.length;
  const mentions = async actor => JSON.stringify(await dispatch(actor)).includes(marker);
  const same = await mentions(owner);
  const narrowed = { ...owner, warehouseIds: [1] };
  const narrowedDetail = await dispatch(narrowed);
  const reduced = JSON.stringify(narrowedDetail).includes(marker);
  for (const message of narrowedDetail.messages.filter(m => m.redacted)) {
    assert.equal(message.metadata?.warehouseIds, undefined);
    assert.equal(message.metadata?.warehouseScopeSnapshot, undefined);
    assert.equal(message.metadata?.warehouseScopeSnapshots, undefined);
  }
  const noPermission = await mentions({ ...owner, permissions: ['assistant.use'] });
  assert.deepEqual((await dispatch(unrestricted)).messages, original.messages, '历史脱敏不改动原会话证据');
  await dispatch(narrowed, '请继续核对');
  const replayed = latest.includes(marker);
  await store.updateSession(session.id, owner.id, { summaryText: marker, summaryThroughSeq: original.messages.at(-1).seq });
  const summary = (await dispatch(narrowed)).session.summaryText;
  assert.equal(reads.length, oldCount, '不得用现在的业务结果证明旧汇总的来源');
  return { same, reduced, replayed, noPermission, summary, meta: original.messages.find(m => m.role === 'tool').metadata };
}

test('仓域汇总及仓库目录在收窄后同样从正文、上下文和摘要消失，明确单仓与普通商品保持可见', async () => {
  const rows = [{ id: 1, name: '甲仓' }, { id: 2, name: '乙仓' }];
  // 每项都以其回执中的真实数值标记正文，避免未取到的数字先被回答复核拦下，掩盖历史权限断言。
  for (const [name, input, data, retain, value] of [
    ['warehouse.ops_query', { action: 'task_stats' }, { picking: 73 }, false, 73],
    ['warehouse.ops_query', { action: 'task_stats', warehouseId: 1 }, { picking: 3 }, true, 3],
    ['master.list', { resource: 'warehouses' }, { list: rows, pagination: { total: 2 } }, false, 2],
    ['master.list', { resource: 'products' }, { list: [{ id: 2, name: '商品乙' }] }, true, 2],
    ['orders.query', { domain: 'sale', warehouseId: 1 }, {
      list: [{ id: 8, warehouseId: 1, warehouseCount: 2, isMultiWarehouse: true, orderNo: 'M-8' }], pagination: { total: 1 },
    }, false, 8],
  ]) {
    const marker = '合成答复 ' + value;
    const seen = await historyView({ name, input, get: () => data, marker });
    assert.equal(seen.same, true, name);
    assert.equal(seen.noPermission, false, name);
    assert.deepEqual([seen.reduced, seen.replayed, seen.summary], [retain, retain, retain ? marker : null], name);
  }
});

test('库存先算合计后裁切 50 条时，仍保留最后一个仓的来源，单仓合计不依赖无关仓', async () => {
  for (const other of [true, false]) {
    const containers = Array.from({ length: 51 }, (_, i) => ({ warehouseId: i === 50 && other ? 2 : 1, remainingQty: 1 }));
    const seen = await historyView({
      name: 'inventory.inspect', input: { action: 'product_stock', productId: 7 }, marker: '合计51件',
      get: path => path.includes('query-by-product') ? { containers } : { list: [], summary: { reserved: 0 } },
    });
    assert.equal(seen.same, true);
    assert.equal(seen.meta.warehouseIds.includes(2), other);
    assert.equal(seen.reduced, !other);
    assert.equal(seen.replayed, !other);
  }
});

test('历史销售单预占与跨 200 个容器的仓号必须在工具结果压缩前保存', async () => {
  const { extractWarehouseIdsDeep } = await import('../src/guards.js');
  const rows = Array.from({ length: 201 }, (_, i) => ({ warehouseId: i === 200 ? 2 : 1 }));
  const seen = await historyView({
    name: 'warehouse.ops_query', input: { action: 'overdue_containers' }, marker: '合成超期记录',
    get: () => rows,
  });
  assert.equal(seen.same, true);
  assert.deepEqual(new Set(seen.meta.warehouseIds), new Set([1, 2]));
  const detail = {
    warehouseId: 1, orderNo: 'M-7',
    items: Array.from({ length: 17 }, (_, i) => ({ id: i + 1, warehouseId: 1, quantity: 3, unit: '件' })),
    timeline: [{ eventType: 'reserved', payload: { reserved: [{ itemId: 23, qty: 78, warehouseId: 2, unit: '件' }] } }],
  };
  assert.deepEqual(new Set(extractWarehouseIdsDeep({ payload: { data: { detail } } })), new Set([1, 2]));
  const result = await historyView({
    name: 'erp.get_document', input: { docType: 'sale', id: 7 }, marker: '合成旧仓预占78件', get: () => detail,
  });
  assert.deepEqual(new Set(result.meta.warehouseIds), new Set([1, 2]));
  assert.equal(result.same, true);
  assert.equal(result.reduced, false);
  assert.equal(result.replayed, false);
});

test('旧汇总、裁切预览、跨仓订单与缺少仓号的仓库名单不能用头仓或当前数据补作来源证明', async () => {
  for (const [name, input, payload] of [
    ['warehouse.ops_query', { action: 'task_stats' }, { ok: true, data: { action: 'task_stats', data: { picking: 17 } } }],
    ['master.list', { resource: 'warehouses' }, { ok: true, data: { resource: 'warehouses', data: [{ name: '合成旧仓' }] } }],
    ['inventory.inspect', { action: 'product_stock', productId: 7 }, { ok: true, data: {
      action: 'product_stock', onHand: 63, containers: Array.from({ length: 50 }, () => ({ warehouseId: 1, remainingQty: 1 })),
    } }],
    ['orders.query', { domain: 'sale' }, { ok: true, data: { domain: 'sale', list: [{ id: 7, warehouseId: 1, isMultiWarehouse: true }] } }],
    ['erp.get_document', { docType: 'sale', id: 7 }, { ok: true, truncated: true, preview: '{"ok":true,"data":{"detail":{"warehouseId":1,"timeline":[' }],
  ]) {
    const seen = await historyView({
      name, input, marker: '历史合成结果', get: () => assert.fail('旧范围不得通过现查补全'),
      legacy: { payload, metadata: { toolName: name, warehouseIds: [1] } },
    });
    assert.deepEqual([seen.reduced, seen.replayed, seen.summary], [false, false, null], name);
  }
});

test('工具列表总数采用后端分页口径，含零条、顶层旧契约与普通数组', async () => {
  for (const [name, input] of [['orders.query', { domain: 'sale' }], ['inventory.inspect', { action: 'containers' }]]) {
    for (const [data, total] of [
      [{ list: [{ id: 1 }], pagination: { total: 75 } }, 75],
      [{ list: [], pagination: { total: 0 } }, 0],
      [{ list: [{ id: 1 }], total: 27 }, 27],
      [[{ id: 1 }, { id: 2 }], 2],
    ]) assert.equal((await registry.get(name).run({ get: async () => data }, input, actor)).total, total, name);
  }
});

test('单据动态按已登记的接口类型读取，失败不伪装成空动态', async () => {
  const { getDefinition } = createRequire(import.meta.url)('../../backend/src/modules/document-activity/document-registry.js');
  const tool = registry.get('erp.get_document');
  for (const [docType, apiType] of Object.entries({
    sale: 'sale', purchase: 'purchase', transfer: 'transfer', sale_return: 'sale-return',
    purchase_return: 'purchase-return', stockcheck: 'stockcheck',
  })) {
    const input = { docType, id: 8, includeActivity: true };
    const fetch = async fail => tool.run({
      async get(path) {
        if (!path.includes('/document-activity/')) return { id: 8, warehouseId: 1 };
        if (fail) throw Object.assign(new Error('模拟访问失败'), { status: 403 });
        return { path, events: [] };
      },
    }, input, actor);
    const result = await fetch(false);
    assert.equal(result.activity.path, '/api/document-activity/' + apiType + '/8');
    assert.ok(getDefinition(apiType), '动态类型必须在后端注册');
    assert.equal(result.activityUnavailable, false);
    const unavailable = await fetch(true);
    assert.equal(unavailable.activity, null);
    assert.equal(unavailable.activityUnavailable, true);
  }
});

test('原来不限仓的汇总不能按收窄后的仓重新解释，合法单仓旧结果仍可按原证据查看', async () => {
  const shared = { name: 'warehouse.ops_query', marker: '合成仓库汇总', get: () => ({ picking: 7 }) };
  const global = await historyView({ ...shared, input: { action: 'task_stats' }, owner: { ...whOwner, warehouseIds: null } });
  assert.equal(global.meta.warehouseScopeSnapshot, 'ALL');
  assert.equal(global.reduced, false);
  assert.equal(global.replayed, false);
  for (const [name, input, data] of [
    [shared.name, { action: 'task_stats', warehouseId: 1 }, { action: 'task_stats', data: { picking: 7 } }],
    ['master.list', { resource: 'warehouses' }, { resource: 'warehouses', data: { list: [{ id: 1 }], pagination: { total: 1 } } }],
    ['erp.get_document', { docType: 'sale', id: 8 }, { docType: 'sale', detail: { warehouseId: 1, items: [{ warehouseId: 1 }] } }],
  ]) {
    const seen = await historyView({ ...shared, name, input, legacy: { payload: { ok: true, data } } });
    assert.equal(seen.reduced, true, name);
    assert.equal(seen.replayed, true, name);
    assert.equal(seen.noPermission, false, name);
  }
});

function peerRuntime(c, llmCall) {
  const runtime = createAgentRuntime({ store: c.store, llmCall, fastLlmCall: async () => null });
  const send = (pathname, body, signal) => runtime.dispatch({
    method: 'POST', pathname, body, actor, client: c.client, signal, emit: event => c.events.push(event),
  });
  return {
    turn: (message, signal) => send('/sessions/' + c.session.id + '/turns', { message }, signal),
    approve: p => send('/proposals/' + p.id + '/approve', { revision: p.revision }),
    recover: p => send('/proposals/' + p.id + '/recover', {}),
  };
}

test('多服务同时发言时只受理一次，忙碌提示不入库，员工手动重试可取消旧卡', async () => {
  const c = await context(1, 0);
  const started = Promise.withResolvers();
  const ready = Promise.withResolvers();
  const old = peerRuntime(c, async () => {
    started.resolve();
    await ready.promise;
    return { content: '', toolCalls: [{ id: 'old', function: { name: 'stockcheck__create_draft', arguments: JSON.stringify(args) } }] };
  });
  const request = old.turn('下发一张盘点任务');
  await started.promise;
  try {
    await assert.rejects(old.turn('取消'), { code: 'SESSION_BUSY', status: 409 });
    await assert.rejects(c.turn(), { code: 'SESSION_BUSY', status: 409 });
    assert.equal(c.runs.length, 0);
    assert.equal((await c.store.getLatestUserMessage(c.session.id, actor.id)).content, '下发一张盘点任务');
    const other = await c.store.createSession({ userId: actor.id });
    const peer = peerRuntime({ ...c, session: other }, async () => ({ content: '另一会话' }));
    assert.equal((await peer.turn('另一会话')).message.content, '另一会话');
  } finally {
    ready.resolve();
  }
  const { proposal } = await request;
  assert.equal(proposal.status, 'pending_confirm');
  await c.turn();
  assert.equal((await c.store.getProposal(proposal.id, actor.id)).status, 'rejected');
  await assert.rejects(old.approve(proposal), { code: 'PROPOSAL_ALREADY_CLOSED' });
  const rows = await c.store.listMessages(c.session.id, actor.id);
  assert.equal(rows.at(-3).metadata.proposalId, proposal.id);
  assert.equal(rows.at(-2).content, '接续模拟新指令');
  assert.equal(c.writes.length, 0);
});

test('多服务并行确认同一轮独立两卡分别写入，全部回执只触发一次接续', async t => {
  configuredModel(t);
  const c = await multiCardScenario();
  const cards = await c.store.listSessionProposals(c.session.id, actor.id);
  assert.equal(cards.length, 2);
  const both = Promise.withResolvers();
  const audit = c.store.recordToolAudit;
  let count = 0;
  c.store.recordToolAudit = async function (data) {
    await audit.call(this, data);
    if (data.status !== 'ok') return;
    if (++count === 2) both.resolve();
    await both.promise;
  };
  const peer = peerRuntime(c, async ({ messages }) => {
    c.runs.push(messages);
    return { content: '已核对' };
  });
  const results = await Promise.all([c.action('approve', cards[0]), peer.approve(cards[1])]);
  assert.deepEqual(results.map(r => r.status), ['succeeded', 'succeeded']);
  assert.deepEqual([...c.writes].sort(), cards.map(p => p.requestKey).sort());
  assert.equal((await c.results()).length, 2);
  assert.equal(results.filter(r => r.continued).length, 1);
  assert.equal(c.runs.length, 1);
  assert.equal(c.runs[0].filter(m => m.role === 'tool' && JSON.parse(m.content).status === 'succeeded').length, 2);
  assert.equal(await c.status(), 'idle');
  await Promise.all([c.action('recover', cards[0]), peer.approve(cards[1])]);
  assert.equal(c.writes.length, 2);
  assert.equal(c.runs.length, 1);
});

test('多服务超时恢复后旧模型、预检和异常收尾都不能改写新轮次', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  for (const stage of ['model', 'preflight', 'error']) {
    const c = await context(1, 0);
    const started = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const waiting = Promise.withResolvers();
    const end = Promise.withResolvers();
    const hold = async () => { started.resolve(); await resume.promise; };
    const get = c.client.get;
    c.client.get = async path => {
      if (stage === 'preflight' && path.includes('warehouses')) await hold();
      return get(path);
    };
    const a = peerRuntime(c, async () => {
      if (stage !== 'preflight') await hold();
      if (stage === 'error') throw new Error('模拟超时失败');
      return { toolCalls: [{ id: 'expired', function: { name: 'stockcheck__create_draft', arguments: JSON.stringify(args) } }] };
    });
    const b = peerRuntime(c, async () => { waiting.resolve(); await end.promise; return { content: '不再下发' }; });
    const old = a.turn('下发甲仓盘点').catch(e => e);
    await started.promise;
    t.mock.timers.tick(301_000);
    const current = b.turn('取消甲仓盘点');
    await waiting.promise;
    const before = await c.store.listMessages(c.session.id, actor.id);
    resume.resolve();
    const result = await old;
    try {
      if (stage !== 'error') assert.equal(result.code, 'SESSION_RUN_SUPERSEDED');
      assert.equal(await c.status(), 'running');
      assert.deepEqual(await c.store.listMessages(c.session.id, actor.id), before);
      assert.deepEqual(await c.store.listSessionProposals(c.session.id, actor.id), []);
      assert.ok(!c.events.includes('proposal_created'));
      await assert.rejects(c.turn(), { code: 'SESSION_BUSY' });
    } finally {
      end.resolve();
    }
    assert.equal((await current).message.content, '不再下发');
    assert.equal(await c.status(), 'idle');
    assert.equal(c.writes.length, 0);
  }
});

test('多服务长任务持续更新处理状态，运行超过恢复窗口仍拒绝抢占', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() });
  const c = await context(0, 0);
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const peer = peerRuntime(c, async () => { started.resolve(); await resume.promise; return { content: '原任务完成' }; });
  const work = peer.turn('等待多步分析');
  await started.promise;
  try {
    for (let i = 0; i < 8; i++) {
      t.mock.timers.tick(60_000);
      await new Promise(resolve => setImmediate(resolve));
    }
    await assert.rejects(c.turn(), { code: 'SESSION_BUSY' });
  } finally {
    resume.resolve();
  }
  assert.equal((await work).message.content, '原任务完成');
  assert.equal(await c.status(), 'idle');
  t.mock.timers.tick(60_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(await c.status(), 'idle');
});

test('会话短锁只借一次连接，核对本人和未删除，复用消息事务并在失败时释放', async () => {
  const require = createRequire(import.meta.url);
  const path = require.resolve('../../backend/src/config/db');
  const original = require.cache[path];
  const calls = [];
  let active = false;
  const conn = {
    async beginTransaction() { calls.push('begin'); },
    async query(sql, args) {
      if (sql.includes('FROM ai_sessions')) {
        assert.match(sql, /id = \? AND user_id = \? AND deleted_at IS NULL FOR UPDATE/);
        assert.equal(args[0], 'mock');
        if (args[1] !== actor.id) return [[]];
        calls.push('lock');
        return [[{ id: 'mock', status: 'running', quiet_seconds: 301 }]];
      }
      if (sql.includes('COALESCE(MAX(seq)')) return [[{ max_seq: 1 }]];
      if (sql.includes('INSERT INTO ai_session_messages')) {
        calls.push('insert');
        return [{ insertId: 2 }];
      }
      if (sql.includes('UPDATE ai_sessions')) return [{ affectedRows: 1 }];
      if (sql.includes('FROM ai_session_messages WHERE id = ?')) {
        return [[{ id: 2, session_id: 'mock', user_id: actor.id, seq: 2, role: 'user', content: '模拟指令' }]];
      }
      assert.fail('非预期的模拟查询');
    },
    async commit() { calls.push('commit'); },
    async rollback() { calls.push('rollback'); },
    release() { active = false; calls.push('release'); },
  };
  try {
    require.cache[path] = { exports: { pool: null } };
    const { createMysqlSessionStore } = require('../../backend/src/modules/assistant/session-store.mysql');
    const store = createMysqlSessionStore({
      async getConnection() { assert.equal(active, false); active = true; return conn; },
      async query() { assert.fail('事务内不得另借连接'); },
    });
    const row = await store.withSessionRunLock('mock', actor.id, async (locked, state) => {
      assert.equal(state.quietSeconds, 301);
      return locked.appendMessage('mock', actor.id, { role: 'user', content: '模拟指令' });
    });
    assert.equal(row.id, 2);
    assert.deepEqual(calls, ['begin', 'lock', 'insert', 'commit', 'release']);
    await assert.rejects(store.withSessionRunLock('mock', actor.id + 1, async () => assert.fail()), { code: 'SESSION_NOT_FOUND' });
    assert.deepEqual(calls.slice(-3), ['begin', 'rollback', 'release']);
    await assert.rejects(store.withSessionRunLock('mock', actor.id, async () => { throw new Error('模拟失败'); }), /模拟失败/);
    assert.deepEqual(calls.slice(-4), ['begin', 'lock', 'rollback', 'release']);
    assert.equal(active, false);
  } finally {
    if (original) require.cache[path] = original;
    else delete require.cache[path];
  }
});

test('多服务旧上下文读取迟到，不把新一轮消息交给旧模型', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const c = await context(1, 0);
  const oldInput = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const get = c.client.get;
  c.client.get = async path => {
    if (path.startsWith('/api/assistant/context?') && decodeURIComponent(path).includes('旧请求')) {
      oldInput.resolve();
      await resume.promise;
    }
    return get(path);
  };
  let oldCalls = 0;
  const a = peerRuntime(c, async () => { oldCalls++; return { content: '旧答复' }; });
  const pending = a.turn('旧请求').catch(e => e);
  await oldInput.promise;
  t.mock.timers.tick(301_000);
  await c.turn();
  resume.resolve();
  assert.equal((await pending).code, 'SESSION_RUN_SUPERSEDED');
  assert.equal(oldCalls, 0);
  assert.equal(c.runs.length, 1);
  assert.equal(await c.status(), 'idle');
});

test('多服务发送时连接退出立即复位，已取消卡不恢复，下一请求可接续', async () => {
  const c = await context();
  const runtime = createAgentRuntime({ store: c.store, llmCall: async () => assert.fail('不应启动模型') });
  await assert.rejects(runtime.dispatch({
    method: 'POST', pathname: '/sessions/' + c.session.id + '/turns', actor, client: c.client,
    body: { message: '取消旧卡' }, emit: () => { throw new Error('模拟推送中断'); },
  }), /模拟推送中断/);
  assert.equal(await c.status(), 'idle');
  assert.equal((await c.store.getProposal(c.cards[0].id, actor.id)).status, 'rejected');
  assert.equal((await c.turn()).message.content, '模拟回复');
  assert.equal(c.writes.length, 0);
});

for (const phase of ['工具回执前', '工具回执后']) {
  for (const action of ['approve', 'recover']) {
    test('多服务' + phase + '重放 ' + action + ' 不能抢先结束首次确认的接续', async t => {
      configuredModel(t);
      const c = await context();
      const ready = Promise.withResolvers();
      const resume = Promise.withResolvers();
      const pause = async () => { ready.resolve(); await resume.promise; };
      if (phase === '工具回执前') {
        const audit = c.store.recordToolAudit;
        c.store.recordToolAudit = async function (data) {
          await audit.call(this, data);
          if (data.status === 'ok') await pause();
        };
      } else {
        const append = c.store.appendMessage;
        c.store.appendMessage = async function (id, userId, msg) {
          const row = await append.call(this, id, userId, msg);
          if (msg.role === 'tool' && row) await pause();
          return row;
        };
      }
      const first = c.action('approve');
      await ready.promise;
      try {
        let peerCalls = 0;
        const peer = peerRuntime(c, async () => { peerCalls++; return { content: '不应被调用' }; });
        const replay = await peer[action](c.cards[0]);
        assert.equal(replay.status, 'succeeded');
        assert.ok(!replay.continued);
        assert.equal(peerCalls, 0);
      } finally {
        resume.resolve();
      }
      assert.equal((await first).continued?.message?.content, '模拟回复');
      assert.equal(c.runs.length, 1);
      assert.equal(c.writes.length, 1);
      assert.equal((await c.results()).length, 1);
      assert.equal(await c.status(), 'idle');
    });
  }
}

async function lateReceiptScenario() {
  const c = await context();
  c.client.post = async (_path, _body, { requestKey }) => {
    c.writes.push(requestKey);
    throw Object.assign(new Error('模拟原回复丢失'), { status: 503 });
  };
  assert.equal((await c.action('approve', c.cards[0], false)).status, 'result_unknown');
  const secondArgs = { ...args, warehouseId: 2 };
  const call = { id: 'second', function: { name: 'stockcheck__create_draft', arguments: JSON.stringify(secondArgs) } };
  await c.store.appendMessage(c.session.id, actor.id, { role: 'user', content: '另外下发第二仓的盘点' });
  const msg = await c.store.appendMessage(c.session.id, actor.id, { role: 'assistant', toolCalls: [call] });
  const next = await createR2Proposal({ store: c.store, client: c.client, actor, tool, args: secondArgs,
    sessionId: c.session.id, messageId: msg.id, toolCallId: call.id });
  await c.store.updateSession(c.session.id, actor.id, { status: 'awaiting_approval' });
  return { ...c, next };
}

test('旧卡晚到时列表和详情不再提示待确认，原键重查不重复写入', async () => {
  const c = await lateReceiptScenario();
  await c.action('reject', c.next, false);
  assert.equal(await c.status(), 'awaiting_approval');
  assert.equal((await c.action('recover')).proposal.verification.verified, true);
  await c.action('recover');
  const detail = await c.store.getSession(c.session.id, actor.id);
  const [list] = await c.store.listSessions(actor.id);
  for (const row of [detail, list]) {
    assert.equal(row.pendingProposals, 0);
    assert.equal(row.status, 'idle');
  }
  assert.deepEqual(c.writes, [c.cards[0].requestKey]);
  assert.equal((await c.results()).length, 2);
  assert.equal(c.runs.length, 0);
});

test('旧卡在新授权复核期间完成，读取列表不抢占新一轮续跑', async t => {
  configuredModel(t);
  const c = await lateReceiptScenario();
  let recovered = false;
  const runtime = createAgentRuntime({
    store: c.store, fastLlmCall: async () => null,
    llmCall: async ({ messages }) => {
      c.runs.push(messages.findLast(m => m.role === 'user')?.content);
      return { content: '已核对', toolCalls: [] };
    },
  });
  await runtime.dispatch({ method: 'POST', actor, client: c.client,
    pathname: '/proposals/' + c.next.id + '/reject', body: { revision: c.next.revision, resume: true },
    refreshActor: async () => {
      if (!recovered) {
        recovered = true;
        await c.action('recover');
        await c.store.listSessions(actor.id);
        await c.store.getSession(c.session.id, actor.id);
      }
      return actor;
    },
  });
  assert.ok(recovered);
  assert.deepEqual(c.runs, ['另外下发第二仓的盘点']);
  assert.deepEqual(c.writes, [c.cards[0].requestKey]);
  assert.equal((await c.results()).length, 2);
});

test('旧卡读状态时保留待确认、执行中、未明及旧版中断，不能只看待办数量', async () => {
  const c = await context();
  for (const status of ['pending_confirm', 'confirmed', 'executing', 'verifying', 'result_unknown', 'failed']) {
    await c.store.updateProposal(c.cards[0].id, actor.id, { status,
      error: status === 'failed' ? { code: 'REQUEST_IN_PROGRESS' } : null });
    const row = await c.store.getSession(c.session.id, actor.id);
    assert.equal(row.status, 'awaiting_approval', status);
    assert.equal(row.pendingProposals, ['pending_confirm', 'result_unknown', 'failed'].includes(status) ? 1 : 0);
  }
  await c.store.updateProposal(c.cards[0].id, actor.id, { status: 'failed', error: { kind: 'receipt_failure' } });
  assert.equal(await c.status(), 'idle');
  await c.store.updateSession(c.session.id, actor.id, { status: 'running' });
  assert.equal(await c.status(), 'running');
});

test('旧卡在 MySQL 列表和详情采用相同展示规则，读取不改调度状态', async () => {
  const require = createRequire(import.meta.url);
  const path = require.resolve('../../backend/src/config/db');
  const before = require.cache[path];
  try {
    require.cache[path] = { exports: { pool: null } };
    const { createMysqlSessionStore } = require('../../backend/src/modules/assistant/session-store.mysql');
    for (const [status, pending, active, expected] of [
      ['awaiting_approval', '0', 0, 'idle'], ['awaiting_approval', 1, 0, 'awaiting_approval'],
      ['awaiting_approval', 0, 1, 'awaiting_approval'], ['running', 0, 0, 'running'],
    ]) {
      const store = createMysqlSessionStore({ query: async sql => {
        assert.match(sql, /^\s*SELECT/);
        assert.match(sql, /p\.session_id = s\.id AND p\.user_id = s\.user_id\s+AND p\.status IN \('confirmed', 'executing', 'verifying'\)/);
        assert.match(sql, /AS has_active_execution/);
        assert.match(sql, /REQUEST_IN_PROGRESS/);
        return [[{ id: 'fixture', user_id: actor.id, status, pending_proposals: pending, has_active_execution: active }]];
      } });
      for (const row of [await store.getSession('fixture', actor.id), ...(await store.listSessions(actor.id))]) {
        assert.equal(row.status, expected);
        assert.equal(row.pendingProposals, Number(pending));
        assert.equal('has_active_execution' in row, false);
      }
    }
  } finally {
    if (before) require.cache[path] = before;
    else delete require.cache[path];
  }
});

test('员工重命名优先于自动标题，后台失败不重写，已返回的用量只计一次', async () => {
  for (const mode of ['ok', 'failure', 'early', 'during', 'late', 'late-failure']) {
    const gate = Promise.withResolvers();
    const store = createMemorySessionStore();
    const { id } = await store.createSession({ userId: actor.id });
    const manual = 'aBC 商品核对';
    let fastCalls = 0;
    const runtime = createAgentRuntime({
      store,
      async llmCall() {
        if (mode === 'during') await rename();
        return { content: '请补充仓库名称', toolCalls: [] };
      },
      async fastLlmCall() {
        fastCalls++;
        if (mode.endsWith('failure')) {
          await gate.promise;
          throw new Error('模拟标题生成失败');
        }
        return gate.promise;
      },
    });
    const rename = () => runtime.dispatch({
      method: 'PATCH', pathname: '/sessions/' + id + '/title', actor, body: { title: manual },
    });
    const message = 'ABC 商品核对';
    await runtime.dispatch({
      method: 'POST', pathname: '/chat', actor, body: { message, sessionId: id },
      client: { async get() { if (mode === 'early') await rename(); return {}; } },
    });
    if (mode.startsWith('late')) await rename();
    gate.resolve({ content: '整理模拟商品', usage: { inputTokens: 13, outputTokens: 3 } });
    await new Promise(resolve => setImmediate(resolve));
    const after = await store.getSession(id, actor.id);
    assert.equal(after.title, mode === 'ok' ? '整理模拟商品' : mode === 'failure' ? message : manual, mode);
    assert.equal(fastCalls, ['early', 'during'].includes(mode) ? 0 : 1, mode);
    const charged = fastCalls && !mode.endsWith('failure');
    assert.deepEqual([after.totalInputTokens, after.totalOutputTokens], charged ? [13, 3] : [0, 0], mode);
  }
});
