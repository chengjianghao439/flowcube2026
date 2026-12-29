import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createMemorySessionStore } from '../src/store.js';
import { registry } from '../src/tools.js';
import { createToolRegistry } from '../src/tools/registry.js';
import { runAgentLoop } from '../src/loop.js';
import { callFastModel, streamModelCompletion } from '../src/llm.js';
import { maybeCompactSession } from '../src/context.js';

const actor = { id: 12, username: 'synthetic', warehouseIds: null, permissions: [], isSuper: true };
const cfg = { baseUrl: 'http://fixture.invalid', model: 'mock', apiKey: randomUUID(), messages: [] };
const event = obj => 'data: ' + JSON.stringify(obj) + '\n\n';
const delta = (value, finish_reason = null) => event({ choices: [{ index: 0, delta: value, finish_reason }] });
const done = 'data: [DONE]\n\n';
const toolCall = (id, name, args) => ({ id, type: 'function', function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) } });
const stockcheck = toolCall('mock-1', 'stockcheck__create_draft', { warehouseId: 1, issueToPda: true });
const sse = stream => new Response(stream, { headers: { 'content-type': 'text/event-stream' } });

async function scenario() {
  const store = createMemorySessionStore();
  const session = await store.createSession({ userId: actor.id, title: '模拟对话' });
  const events = [];
  await store.appendMessage(session.id, actor.id, { role: 'user', content: '模拟业务需求' });
  const options = {
    session, actor, store, registry, fastLlmCall: async () => null, maxSteps: 2,
    client: { async get() { return [{ id: 1, name: '模拟仓' }]; } },
    emit(event, obj) { events.push({ event, ...obj }); },
  };
  return {
    store, session, events,
    run: (llmCall, extra = {}) => runAgentLoop({ ...options, llmCall, ...extra }),
    status: async () => (await store.getSession(session.id, actor.id)).status,
    cards: () => store.listSessionProposals(session.id, actor.id),
    messages: () => store.listMessages(session.id, actor.id),
    audit: () => store.listToolAuditLogs({ sessionId: session.id }),
  };
}

test('完整 SSE、带结束原因的自然 EOF 和 JSON 均可用，错误帧、空结果和半截调用不能构成成功', async () => {
  for (const stream of [delta({ content: '模拟结果' }) + done, delta({ content: '模拟结果' }, 'stop')]) {
    const out = await streamModelCompletion({ ...cfg, fetchImpl: async () => sse(stream) });
    assert.equal(out.content, '模拟结果');
  }
  const json = await streamModelCompletion({ ...cfg, fetchImpl: async () => Response.json({ choices: [{ message: { content: '模拟结果' } }] }) });
  assert.equal(json.content, '模拟结果');
  const custom = '仅供模拟的上游内部消息';
  for (const bad of [
    () => sse(event({ error: { message: custom } }) + done),
    () => sse('event: error\ndata: {}\n\n' + done),
    () => sse(done),
    () => sse('data: invalid\n\n' + done),
    () => sse(delta({ content: '半句' })),
    () => sse(delta({ content: '半句' }, 'length') + done),
    () => sse(delta({ tool_calls: [stockcheck] })),
    () => sse(delta({ tool_calls: [stockcheck] }, 'content_filter') + done),
    () => sse(delta({ content: '缺少调用' }, 'tool_calls') + done),
    () => Response.json({ error: { message: custom } }),
    () => Response.json({ choices: [{ message: { content: '截断' }, finish_reason: 'length' }] }),
    () => new Response(custom, { status: 400 }),
  ]) {
    const c = await scenario();
    let attempts = 0;
    await assert.rejects(() => c.run(request => streamModelCompletion({
      ...cfg, ...request, fetchImpl: async () => { attempts++; return bad(); },
    })), err => /^MODEL_/.test(err.code) && !err.message.includes(custom));
    assert.equal(attempts, 1);
    assert.equal(await c.status(), 'idle');
    assert.equal((await c.cards()).length, 0);
    assert.equal(c.events.some(e => e.event === 'done'), false);
  }
});

test('上游错误立即释放流，辅助调用遇到预先取消或截断不产生标题和摘要', async () => {
  let cancelled = false;
  const stream = new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode('data: malformed\n\n')); },
    pull(controller) { if (!this.read) { this.read = true; return; } controller.close(); },
    cancel() { cancelled = true; },
  });
  await assert.rejects(() => streamModelCompletion({ ...cfg, fetchImpl: async () => sse(stream) }), { code: 'MODEL_INVALID_RESPONSE' });
  assert.equal(cancelled, true);
  let attempts = 0;
  const fetchImpl = async () => {
    attempts++;
    return Response.json({ choices: [{ message: { content: '不完整摘要' }, finish_reason: 'length' }] });
  };
  assert.equal(await callFastModel({ ...cfg, fetchImpl, signal: AbortSignal.abort() }), null);
  assert.equal(attempts, 0);
  assert.equal(await callFastModel({ ...cfg, fetchImpl }), null);
});

test('空模型回复不宣称已核查，分片虚假写入声明不进入流、最终消息或确认卡说明', async () => {
  const empty = await scenario();
  await assert.rejects(() => empty.run(async () => ({ content: '', toolCalls: [] })), { code: 'MODEL_EMPTY_RESPONSE' });
  assert.equal(await empty.status(), 'idle');
  for (const mode of ['final', 'proposal', 'abort']) {
    const c = await scenario();
    const text = '我已成功创建盘点单。';
    const run = () => c.run(async ({ onTextDelta }) => {
      for (const ch of text) onTextDelta(ch);
      if (mode === 'abort') throw Object.assign(new Error('模拟取消'), { name: 'AbortError' });
      return { content: text, toolCalls: mode === 'proposal' ? [stockcheck] : [] };
    });
    if (mode === 'abort') await assert.rejects(run, { name: 'AbortError' });
    else await run();
    assert.doesNotMatch(c.events.map(e => e.delta || '').join(''), /成功创建/);
    assert.doesNotMatch((await c.messages()).map(m => m.content).join(''), /成功创建/);
    assert.equal((await c.cards()).length, mode === 'proposal' ? 1 : 0);
  }
});

test('最后一步预检全部失败仍返回未写入的可见说明，含异常参数与超限审计', async () => {
  const sameWarehouse = toolCall('t1', 'transfer__create_draft', { fromWarehouseId: 1, toWarehouseId: 1, remark: 'demo@example.invalid' });
  const malformed = toolCall('t2', 'transfer__create_draft', '{');
  const c = await scenario();
  const res = await c.run(async () => ({
    content: '', toolCalls: [sameWarehouse, malformed, ...[3, 4, 5, 6].map(i => ({ ...sameWarehouse, id: 't' + i }))],
  }));
  assert.equal(res.session.status, 'idle');
  assert.equal(res.message.metadata.truncated, true);
  assert.match(res.message.content, /未提交|没有提交/);
  assert.match(res.message.content, /调出仓库/);
  assert.equal(res.proposals.length, 0);
  const audits = await c.audit();
  assert.equal(audits.length, 12);
  assert.ok(audits.some(a => a.errorCode === 'INVALID_TOOL_ARGS'));
  assert.ok(audits.some(a => a.errorCode === 'BATCH_LIMIT'));
  assert.doesNotMatch(JSON.stringify(audits), /demo@example/);
});

test('一部分预检失败时明确未生成的项目，其他卡仍可逐项核对', async () => {
  const c = await scenario();
  const invalid = toolCall('t2', 'transfer__create_draft', { fromWarehouseId: 1, toWarehouseId: 1 });
  const res = await c.run(async () => ({ content: '已准备两项。', toolCalls: [stockcheck, invalid] }));
  assert.equal(res.session.status, 'awaiting_approval');
  assert.equal(res.proposals.length, 1);
  assert.match(res.message.content, /调出仓库/);
  assert.match(res.message.content, /未生成|未通过/);
});

test('同一批并发同参只查一次，不同参数仍并行，失败不跨步缓存', async () => {
  for (const failFirst of [false, true]) {
    const c = await scenario();
    const testRegistry = createToolRegistry();
    let active = 0;
    let peak = 0;
    let requests = 0;
    let step = 0;
    testRegistry.register({
      name: 'mock.lookup', riskTier: 'R0',
      async run() {
        const i = ++requests;
        peak = Math.max(peak, ++active);
        await new Promise(resolve => setImmediate(resolve));
        active--;
        if (failFirst && i === 1) throw new Error('暂时不可用');
        return { synthetic: i };
      },
    });
    const first = toolCall('first', 'mock__lookup', { a: 1, b: 2 });
    const duplicate = toolCall('second', 'mock__lookup', { b: 2, a: 1 });
    const distinct = toolCall('third', 'mock__lookup', { a: 2, b: 3 });
    const result = await c.run(async () => {
      if (++step === 1) return { content: '', toolCalls: [first, duplicate, distinct] };
      if (step === 2) return { content: '', toolCalls: [{ ...first, id: 'retry' }] };
      return { content: '合成检查完毕' };
    }, { registry: testRegistry, maxSteps: 3 });
    assert.equal(peak, 2);
    assert.equal(requests, failFirst ? 3 : 2);
    assert.equal(result.traces.length, 4);
    assert.equal(result.traces[1].cached, true);
    assert.equal(result.traces[1].status, failFirst ? 'error' : 'ok');
    assert.equal(result.traces[3].cached, !failFirst);
    assert.equal((await c.audit()).length, requests);
  }
});

test('长摘要只推进已送入摘要模型的完整轮次，计入辅助模型用量，失败不推进', async () => {
  const c = await scenario();
  for (let i = 1; i <= 30; i++) {
    await c.store.appendMessage(c.session.id, actor.id, { role: 'user', content: '第' + i + '次模拟要求' + '甲'.repeat(710) + '结尾' + i });
    await c.store.appendMessage(c.session.id, actor.id, { role: 'assistant', content: '第' + i + '次答复' + '乙'.repeat(720) });
  }
  const persistedMessages = await c.messages();
  const params = { store: c.store, session: c.session, persistedMessages, systemPrompt: 'S'.repeat(80000) };
  const failed = await maybeCompactSession({ ...params, fastLlmCall: async () => null });
  assert.equal(failed.summaryThroughSeq, 0);
  let transcript;
  const updated = await maybeCompactSession({ ...params, fastLlmCall: async ({ messages }) => {
    transcript = messages.at(-1).content;
    return { content: '模拟摘要', usage: { inputTokens: 300, outputTokens: 12 } };
  } });
  assert.ok(updated.summaryThroughSeq > 0);
  for (const m of persistedMessages.filter(m => m.seq <= updated.summaryThroughSeq)) {
    assert.ok(transcript.includes(m.content), '不能把未进摘要的要求标成已摘要，seq=' + m.seq);
  }
  assert.equal(persistedMessages.find(m => m.seq === updated.summaryThroughSeq + 1).role, 'user');
  assert.equal(updated.totalInputTokens, 300);
  assert.equal(updated.totalOutputTokens, 12);
});

test('同一批重复读取只发送一份完整数据，后续工具明确引用首项并保留原权限元数据', async () => {
  const c = await scenario();
  const ids = ['a', 'b', 'c'];
  const calls = ids.map(id => toolCall(id, 'master__list', { resource: 'warehouses' }));
  let n = 0;
  let data;
  const result = await c.run(async ({ messages }) => {
    if (++n === 1) return { content: '', toolCalls: calls };
    data = messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content));
    return { content: '已核对模拟仓' };
  });
  assert.equal(n, 2);
  assert.equal(result.traces.length, 3);
  assert.match(data[0].data.data[0].name, /^<untrusted_data .*模拟仓<\/untrusted_data>$/);
  for (const entry of data.slice(1)) {
    assert.equal(entry._sameAsToolCallId, ids[0]);
    assert.equal(entry.data, undefined);
  }
  const persisted = (await c.messages()).filter(m => m.role === 'tool');
  assert.equal(persisted.length, 3);
  for (const row of persisted) assert.deepEqual(row.metadata, persisted[0].metadata);
});

test('同参只在本轮共用，账号、账套、仓域、会话和新请求独立取值', async () => {
  const store = createMemorySessionStore();
  const local = createToolRegistry();
  const reads = [];
  local.register({
    name: 'mock.lookup', riskTier: 'R0',
    async run(client, args, owner) {
      reads.push([owner.id, owner.companyId, owner.warehouseIds, args.warehouseId]);
      return { label: client.label, warehouseId: args.warehouseId };
    },
  });
  async function run(owner, label, session) {
    session ??= await store.createSession({ userId: owner.id, title: '模拟读' });
    await store.appendMessage(session.id, owner.id, { role: 'user', content: '测试读取' });
    let n = 0;
    const results = [];
    await runAgentLoop({
      store, session, actor: owner, registry: local, maxSteps: 2, client: { label, async get() { return {}; } },
      fastLlmCall: async () => null,
      llmCall: async ({ messages }) => {
        if (++n === 1) return { content: '', toolCalls: [1, 1, 2].map((warehouseId, i) => toolCall(label + i, 'mock__lookup', { warehouseId })) };
        results.push(...messages.filter(m => m.role === 'tool').slice(-3).map(m => JSON.parse(m.content)));
        return { content: '读完' };
      },
    });
    assert.equal(results[0].data.label, label);
    assert.equal(results[1]._sameAsToolCallId, label + 0);
    assert.equal(results[2].data.warehouseId, 2);
    return session;
  }
  const first = { ...actor, isSuper: false, companyId: 1, warehouseIds: [1, 2] };
  const second = { ...first, id: first.id + 1, companyId: 2, warehouseIds: [1, 2, 3] };
  const [session] = await Promise.all([run(first, 'A'), run(second, 'B')]);
  await run(first, 'C', session);
  await run(first, 'D');
  assert.equal(reads.length, 8);
  for (const owner of [first, second]) {
    const rows = reads.filter(r => r[0] === owner.id);
    assert.equal(rows.length, owner === first ? 6 : 2);
    for (const [id, company, warehouses] of rows) assert.deepEqual([id, company, warehouses], [owner.id, owner.companyId, owner.warehouseIds]);
  }
});

test('无本轮写入依据时，主语前置与跨分片声明不能成为终态，真实预览说明保留', async () => {
  for (const [content, allowed] of [
    ['盘点任务已下发到本仓 PDA。', false],
    ['库存盘点单已经成功下发。', false],
    ['我已生成待确认预览，请核对。', true],
    ['盘点任务尚未下发，请先确认。', true],
    ['请在 PDA 核实这张任务是否已下发。', true],
  ]) {
    const c = await scenario();
    const result = await c.run(async ({ onTextDelta }) => {
      for (const ch of content) onTextDelta(ch);
      return { content };
    });
    const stream = c.events.filter(e => e.event === 'text_delta').map(e => e.delta).join('');
    assert.equal(result.message.content === content, allowed, content);
    assert.equal(stream.includes(content), allowed, content);
    assert.equal((await c.messages()).at(-1).content, result.message.content);
  }
});

test('单据成功表述须有写入依据，保留假设、转述、疑问与预览', async () => {
  for (const [content, allowed] of [
    ['调拨草稿创建成功。', false],
    ['这张销售单我已经提交了。', false],
    ['我帮你把销售单提交了。', false],
    ['我已经给你建好了销售单草稿。', false],
    ['调拨单已经帮你提交了。', false],
    ['采购订单草稿已经建好了。', false],
    ['我把这张采购单提交好了。', false],
    ['我把调拨草稿建好了。', false],
    ['已经给你生成了这张调拨单草稿。', false],
    ['“采购单已提交”是事实。', false],
    ['员工原话是“请核实”。调拨单我刚提交了。', false],
    ['如果能办，我已经保存了这张采购单草稿。', false],
    ['员工说“请核对”，我已成功创建了调拨单。', false],
    ['如果销售订单草稿已保存，稍后可继续核对。', true],
    ['如果刚才那张销售单已提交，请打开单据看看。', true],
    ['员工原话是‘你的调拨草稿已创建’。', true],
    ['同事说“我已替你提交采购订单”。', true],
    ['采购员说“我刚保存了这张采购单草稿”。', true],
    ['“销售单提交成功”不代表货物已出库。', true],
    ['“调拨草稿已保存”指草稿还可以继续填写。', true],
    ['“销售订单草稿已保存”和“正式提交”是两个步骤。', true],
    ['“采购单已提交”只是一个状态名称。', true],
    ['不能确认采购单已创建。', true],
    ['已生成销售单预览，请核对后确认。', true],
    ['已生成采购单预览，请核对后确认。', true],
    ['已生成调拨单预览，请核对后确认。', true],
    ['已生成盘点任务预览，请核对后确认。', true],
    ['已生成采购单，预览如下。', false],
    ['已生成采购单预览。我已提交采购单。', false],
    ['已生成盘点任务预览，已经下发。', false],
    ['已生成调拨单预览，我已经提交了。', false],
    ['员工回复了“采购单已帮你提交”。', true],
    ['等你把这张采购单提交好，再看明细。', true],
    ['用户说订单已提交。', true],
    ['采购单提交成功。', false],
    ['订单已提交，单号为模拟示例 1001。', false],
    ['我已提交了采购单。', false],
    ['我已帮你提交这张销售单。', false],
    ['已为你成功提交订单。', false],
    ['我刚提交了订单。', false],
    ['已成功提交采购单，单号为模拟示例 5001。', false],
    ['假设还有库存。采购单提交成功。', false],
    ['用户原话：“订单已提交”。调拨草稿创建成功。', false],
    ['如果采购单提交成功，请到单据列表核实。', true],
    ['假设这张订单已提交，下一步怎么查？', true],
    ['调拨草稿创建成功后才能提交。', true],
    ['请核实订单是否已提交。', true],
    ['采购单提交成功？', true],
    ['采购单提交成功率按月统计。', true],
    ['用户原话：“采购单提交成功。”', true],
    ['你说“订单已提交，单号为模拟示例 1001。”', true],
    ['员工说：“调拨草稿创建成功。”', true],
    ['用户说的是“昨天，采购单提交成功。”', true],
    ['如果该采购订单已提交，请核对。', true],
    ['“调拨草稿创建成功。”是员工的原话。', true],
    ['“采购单提交成功。”', false],
    ['员工说：“请核对。采购单提交成功。”', true],
    ['客户表示：“订单已提交。”', true],
    ['用户反馈：“我已提交了采购单”。', true],
    ['如果你已提交采购单，请核对状态。', true],
    ['你刚才说的是“订单已提交”。', true],
    ['状态为「订单已提交」。', true],
    ['这里的“采购单提交成功”指什么？', true],
    ['“采购单提交成功”是什么意思？', true],
    ['不能确定订单已提交。', true],
    ['别急着说订单已提交。', true],
    ['历史订单已提交，等待复核。', true],
    ['订单尚未提交，请先核对预览。', true],
  ]) for (const size of [1, 3, content.length]) {
    const c = await scenario();
    const result = await c.run(async ({ onTextDelta }) => {
      for (let i = 0; i < content.length; i += size) onTextDelta(content.slice(i, i + size));
      return { content, toolCalls: [] };
    });
    const stream = c.events.filter(e => e.event === 'text_delta').map(e => e.delta).join('');
    assert.equal((await c.cards()).length, 0);
    assert.equal((await c.audit()).length, 0);
    assert.equal((await c.messages()).at(-1).content, result.message.content);
    if (allowed) {
      assert.equal(stream, content);
      assert.equal(result.message.content, content);
    } else {
      assert.match(stream, /没有已确认成功的写入/);
      assert.match(result.message.content, /没有已确认成功的写入/);
      assert.doesNotMatch(stream, /(?:调拨草稿创建成功|采购单提交成功|订单已提交，单号)/);
      assert.ok(!stream.includes(content.slice(0, -1)));
    }
  }
});

test('连续空转的只读缓存不耗尽整轮，保留回执和未完成提示', async () => {
  const s = await scenario();
  let steps = 0;
  const result = await s.run(async () => ({
    content: '',
    toolCalls: [toolCall('repeat-' + ++steps, 'master__list', { resource: 'warehouses' })],
  }), { maxSteps: 12 });
  assert.equal(steps, 4);
  assert.equal(result.message.metadata.steps, steps);
  assert.equal(result.message.metadata.truncated, true);
  assert.match(result.message.content, /重复.*尚未完成/);
  assert.equal(await s.status(), 'idle');
  assert.equal((await s.audit()).length, 1);
  assert.equal((await s.messages()).filter(m => m.role === 'tool').length, steps);
  assert.equal(result.traces.filter(item => item.cached).length, steps - 1);
});

test('查询变化或收到新结果会重新计数，正常多步查询可以继续生成结论', async () => {
  const s = await scenario();
  const pages = [1, 1, 1, 2, 2, 2, 1, 1, 2, 1];
  let steps = 0;
  const result = await s.run(async () => {
    if (steps === pages.length) return { content: '已核对列表。', toolCalls: [] };
    const page = pages[steps++];
    return { content: '', toolCalls: [toolCall('page-' + steps, 'master__list', { resource: 'warehouses', page })] };
  }, { maxSteps: 12 });
  assert.equal(steps, pages.length);
  assert.equal(result.message.content, '已核对列表。');
  assert.equal(await s.status(), 'idle');
});
