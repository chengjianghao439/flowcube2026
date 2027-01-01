import test from 'node:test';
import assert from 'node:assert/strict';
import { registry } from '../src/tools.js';
import { streamModelCompletion } from '../src/llm.js';
import { buildSystemPrompt, estimateMessagesTokens } from '../src/context.js';
import { randomUUID } from 'node:crypto';
import { config } from '../src/config.js';
import { createAgentRuntime } from '../src/runtime.js';
import { createToolRegistry } from '../src/tools/registry.js';
import { readEvidence } from '../src/read-evidence.js';

const staff = {
  id: 32, companyId: 7, warehouseIds: [1, 2], username: 'synthetic',
  permissions: ['assistant.use', 'inventory.view', 'payment.view', 'product.view', 'warehouse.view',
    'sale.order.view', 'sale.order.create', 'customer.view'],
};
const customers = [
  { partyId: 18, partyName: '合成甲', balance: 160 },
  { partyId: 19, partyName: '合成乙', balance: 260 },
];
const product = { id: 984, name: '合成标准件', code: 'T-20', salePrice: 90, unit: '件' };
const customerRead = ['finance.query', { action: 'unsettled_payments', partyType: 'customer' }];
const productRead = ['master.list', { resource: 'products', keyword: '合成' }];
const errorRead = ['inventory.inspect', { action: 'product_stock' }];
const call = ([name, args]) => ({
  id: randomUUID().replace(/\d/g, d => String.fromCharCode(103 + Number(d))), type: 'function', function: { name: name.replaceAll('.', '__'), arguments: JSON.stringify(args) },
});
const step = (...tools) => ({ toolCalls: tools.map(call) });
function fixture({ rows = customers, total = rows.length, products = [product], documentNo = 'D' + Date.now() } = {}) {
  const writes = [];
  return {
    writes, documentNo,
    async get(path) {
      if (path.startsWith('/api/assistant/context')) return {};
      if (path.startsWith('/api/products/?')) return { list: products };
      if (path.startsWith('/api/payments/?')) return { list: rows, pagination: { total } };
      if (path.startsWith('/api/warehouses/')) return [{ id: 1, name: '合成一仓' }];
      if (path.startsWith('/api/price-lists/customer-price')) return { price: 90, sourceLabel: '合成' };
      if (path === '/api/customers/18') return { id: 18, name: '合成甲' };
      if (path === '/api/products/984') return product;
      if (path === '/api/sale/505') return { id: 505, orderNo: documentNo, status: 1, totalAmount: 180 };
      throw Error('未约定的模拟读取');
    },
    async post(path, body, options) {
      if (path === '/api/assistant/order-check') return { alerts: [] };
      assert.equal(path, '/api/sale/');
      writes.push(options.requestKey);
      return { id: 505, orderNo: documentNo };
    },
  };
}
function scenario({ client = fixture(), actor = staff, refreshActor = async () => actor, toolRegistry, model, modelCatalog } = {}) {
  const frames = [], requests = [];
  const runtime = createAgentRuntime({ toolRegistry, modelCatalog, fastLlmCall: async () => null, llmCall: async options => {
    requests.push(options);
    const reply = await model(options, requests.length);
    for (const chunk of reply.content || '') options.onTextDelta(chunk);
    return reply;
  } });
  const send = (pathname, body) => runtime.dispatch({
    actor, client, method: 'POST', pathname, body, refreshActor,
    emit: (event, data) => frames.push({ event, data }),
  });
  return {
    frames, requests, runtime, client,
    ask: (message = '请核对本次业务数据', body = {}) => send('/chat', { message, ...body }),
    follow: (id, message, extras = {}) => send('/sessions/' + id + '/turns', { message, pendingMode: 'keep', ...extras }),
    approve: card => send('/proposals/' + card.id + '/approve', { revision: card.revision, resume: true }),
    stream: () => frames.filter(f => f.event === 'text_delta').map(f => f.data.delta).join(''),
    history: (id, who = actor) => runtime.dispatch({ actor: who, client, method: 'GET', pathname: '/sessions/' + id }),
  };
}
async function answer(batches, draft, options = {}) {
  const c = scenario({
    ...options, model: ({ tools }, n) => batches[n - 1] ||
      { content: tools.length ? draft : options.revision ?? draft },
  });
  const result = await c.ask(options.question);
  const text = result.message.content;
  assert.equal(c.stream(), text);
  assert.equal((await c.history(result.session.id)).messages.at(-1).content, text);
  return { ...c, text, result };
}

test('01 成功回执只证明原动作、原单据，错号或额外动作不出现在正文和历史', async t => {
  const old = config.model;
  config.model = { baseUrl: 'https://offline.invalid', apiKey: randomUUID(), name: 'offline' };
  t.after(() => { config.model = old; });
  for (const reply of ['销售草稿已创建，单号 DEMO999。', '已完成发货并核销收款。', '销售草稿已创建，单号 DEMO505。']) {
    const c = scenario({ client: fixture({ documentNo: 'DEMO505' }), model: (_, n) => n === 1 ?
      step(['sale.create_draft', { customerId: 18, warehouseId: 1, items: [{ productId: 984, qty: 2 }] }]) :
      { content: reply } });
    const r = await c.ask('准备一张草稿');
    assert.equal(r.proposal.status, 'pending_confirm');
    assert.equal(c.client.writes.length, 0);
    const saved = await c.approve(r.proposal);
    assert.equal(saved.proposal.verification.verified, true);
    assert.equal(saved.status, 'succeeded');
    assert.match(saved.continued.message.content, /DEMO505/);
    assert.doesNotMatch(JSON.stringify([c.frames, await c.history(r.session.id)]), /DEMO999|已完成发货|核销收款/);
    assert.equal(c.client.writes.length, 1);
  }
});

test('02 权限、账套、账号或仓域在正常查询期间收窄，不发已撤权的正文、卡片和终帧', async () => {
  for (const next of [{ permissions: ['assistant.use'] }, { id: 20 }, { companyId: 8 }, { warehouseIds: [2] }]) {
    let current = staff;
    const c = scenario({
      refreshActor: async () => current, model: (_, n) => {
        if (n === 1) return step(customerRead);
        current = { ...staff, ...next };
        return { content: '合成甲应收 160 元。' };
      },
    });
    await assert.rejects(c.ask(), { code: 'PERMISSION_DENIED' });
    assert.doesNotMatch(JSON.stringify(c.frames), /合成甲|160|ui_block|"done"/);
    assert.equal((await c.runtime.store.listSessions(staff.id))[0].status, 'idle');
  }
});

test('02 工具返回后复核，撤权的结果不进入下一次模型请求', async () => {
  let current = staff;
  const client = fixture();
  const get = client.get.bind(client);
  client.get = path => {
    if (path.startsWith('/api/payments/')) current = { ...staff, permissions: ['assistant.use'] };
    return get(path);
  };
  const c = scenario({ client, refreshActor: async () => current,
    model: (_, n) => n === 1 ? step(customerRead) : { content: '继续。' } });
  await assert.rejects(c.ask(), { code: 'PERMISSION_DENIED' });
  assert.equal(c.requests.length, 1);
  assert.doesNotMatch(JSON.stringify([c.requests, c.frames]), /合成甲|160 元/);
});

test('03 同一份数据可多种表达，主体、方向和指标不能串用，数值相等不代表含义相同', async () => {
  const batch = [step(customerRead)];
  for (const text of ['合成甲应收 160 元，合成乙应收 260 元。', '合成乙余额 260 元。']) {
    assert.equal((await answer(batch, text)).text, text);
  }
  for (const text of ['合成甲应收 260 元，合成乙应收 160 元。', '合成甲应付 160 元。', '合成乙余额 160 元。']) {
    const result = await answer(batch, text);
    assert.notEqual(result.text, text);
    assert.ok(!JSON.stringify(result.frames).includes(text));
  }
  for (const value of [984, 1]) {
    assert.doesNotMatch((await answer([step(productRead)], '售价 ' + value + ' 元。')).text, /\d+\s*元/);
  }
});

test('04 同一条业务断言在未查、查询成功和部分失败时保持相同的证据要求', async () => {
  for (const steps of [[], [step(productRead)], [step(productRead, errorRead)]]) {
    const r = await answer(steps, '售价 666 元。');
    assert.doesNotMatch(JSON.stringify(r.frames), /666 元/);
  }
  const correct = '这款售价 90 元。';
  assert.equal((await answer([step(productRead)], correct)).text, correct);
  assert.equal((await answer([step(productRead, errorRead)], correct)).text,
    correct + '\n库存履约暂未能核实。请核对商品和仓库。');
});

test('05 只有输入来自完整同口径数据的精确运算才能证明合计，不能缺行、重复或捏造输入', async () => {
  const draft = '应收合计 420 元。';
  const calc = (values, options) => answer([step(customerRead), step(['math.calculate', { operation: 'sum_cents', values }])], draft, options);
  assert.equal((await calc([160, 260])).text, draft);
  for (const attempt of [
    calc([160, 260], { client: fixture({ total: 3 }) }), calc([120, 300]), calc([160, 160, 100]),
    answer([step(['math.calculate', { operation: 'sum_cents', values: [160, 260] }])], draft),
  ]) assert.notEqual((await attempt).text, draft);
});

test('06 完成状态也要核对证据，未查询、部分结果和未结债务不能宣称结清', async () => {
  const claim = '全部结清，无需跟进。';
  for (const r of [await answer([], claim), await answer([step(customerRead)], claim),
    await answer([step(customerRead)], claim, { client: fixture({ rows: [], total: 4 }) })]) {
    assert.notEqual(r.text, claim);
  }
  const good = '仍有未结款项。';
  assert.equal((await answer([step(customerRead)], good)).text, good);
});

function latestFacts(messages) {
  return JSON.parse(messages.findLast(m => m.role === 'tool').content);
}

test('03 引用来自本轮的可见字段，与正文、留档和流一致，旧引用与错配引用不生效', async () => {
  let ref, other;
  const c = scenario({ model: ({ messages }, n) => {
    if (n === 1) return step(customerRead);
    if (n === 2) {
      const facts = latestFacts(messages)._facts;
      assert.ok(facts);
      assert.ok(!Object.values(facts).some(p => p.endsWith('Id') || p.includes('pagination')));
      ref = Object.keys(facts).find(k => facts[k].endsWith('list[0].balance'));
      other = Object.keys(facts).find(k => facts[k].endsWith('list[1].balance'));
      return { content: '合成甲应收 [[' + ref + ']] 元。' };
    }
    return { content: '合成甲应收 [[' + other + ']] 元。' };
  } });
  const first = await c.ask();
  assert.equal(first.message.content, '合成甲应收 160 元。');
  assert.equal(c.stream(), first.message.content);
  const second = await c.follow(first.session.id, '重新核实');
  assert.doesNotMatch(second.message.content, /260|\[\[/);
  assert.ok(!JSON.stringify(await c.history(first.session.id)).includes('[['));
  const wrong = scenario({ model: ({ messages, tools }, n) => {
    if (n === 1) return step(customerRead);
    const wrongRef = Object.keys(latestFacts(messages)._facts)[1];
    return { content: tools.length ? '合成甲应收 [[' + wrongRef + ']] 元。' : '暂时无法核实。' };
  } });
  assert.equal((await wrong.ask()).message.metadata.answerReview.status, 'corrected');
  assert.doesNotMatch(wrong.stream(), /260|\[\[/);
});

test('03 随机新增工具的同值不同含义、方向、单位和时点按同一原则校验', () => {
  for (let n = 0; n < 24; n++) {
    const name = '业务' + randomUUID().replaceAll('-', '').slice(0, 8);
    const other = '对象' + randomUUID().replaceAll('-', '').slice(0, 8);
    const balance = (Math.floor(Math.random() * 80000) + 10000) / 100;
    const proof = readEvidence('核实');
    proof.add('domain.' + randomUUID(), { partyType: n % 2 ? 'customer' : 'supplier', asOf: '2026-01-01T17:11:00Z',
      list: [{ partyName: name, balance, paidAmount: 12 }, { partyName: other, balance: 12, paidAmount: balance }] });
    const [right, wrong] = n % 2 ? ['应收','应付'] : ['应付','应收'];
    const correct = name + right + '余额 ' + balance + ' 元。';
    for (const text of [correct, '截至 2026-01-02 ' + correct]) assert.equal(proof.assess(text).output, text);
    for (const text of [correct.replace(name, other), correct.replace(right, wrong), correct.replace('元', '万元'),
      correct.replace('元', '箱'), '截至 2026-01-01 ' + correct, correct.replace(balance, 12)]) {
      assert.ok(proof.assess(text).issue, text);
    }
  }
});

test('04 部分失败时只交付可独立验证的结论，不把混合草稿带入回放、重答或正文', async () => {
  const draft = '这款售价 90 元。库存 321 件。';
  const r = await answer([step(productRead, errorRead)], draft);
  assert.match(r.text, /售价 90 元/);
  assert.match(r.text, /核实|核对/);
  assert.doesNotMatch(JSON.stringify([r.frames, await r.history(r.result.session.id)]), /321 件/);
  assert.equal(r.requests.length, 2);
  const explanation = '应收指客户尚需支付的款项。';
  assert.equal((await answer([], explanation)).text, explanation);
});

test('05 计算输入关联到原始字段，拒绝错序的引用、跨方向和精度外的数值', async () => {
  for (const mismatch of [false, true]) {
    const c = scenario({ model: ({ messages }, n) => {
      if (n === 1) return step(customerRead);
      if (n === 2) {
        const refs = Object.keys(latestFacts(messages)._facts);
        return step(['math.calculate', { operation: 'sum_cents', values: [160, 260], sourceRefs: mismatch ? refs.reverse() : refs }]);
      }
      const data = latestFacts(messages);
      assert.equal(data._calculation?.verified, !mismatch);
      if (!mismatch) {
        assert.equal(data._calculation.inputs.length, 2);
        return { content: '应收总计 [[' + Object.keys(data._facts)[0] + ']] 元。' };
      }
      return { content: '应收总计 420 元。' };
    } });
    const r = await c.ask();
    assert.equal(r.message.content.includes('420 元'), !mismatch);
  }
  for (const rows of [
    [{ partyType: 'customer', balance: 160 }, { partyType: 'supplier', balance: 260 }],
    [{ balance: 160.001 }, { balance: 260 }],
  ]) {
    const r = await answer([step(customerRead), step(['math.calculate', { operation: 'sum_cents', values: rows.map(r => r.balance) }])],
      '应收合计 420 元。', { client: fixture({ rows }) });
    assert.doesNotMatch(r.text, /420 元/);
  }
});

test('06 零余额、有余额、空集与不完整结果能区分，库存不能证明履约或办理状态', async () => {
  const text = '合成甲已结清。';
  const zero = { ...customers[0], balance: 0 };
  for (const [rows, total, valid] of [[[zero], 1, true], [[], 0, false], [[zero], 2, false], [customers, 2, false]]) {
    assert.equal((await answer([step(customerRead)], text, { client: fixture({ rows, total }) })).text === text, valid);
  }
  for (const claim of ['可以立即交付。','这项操作已完成。','能发货。']) {
    assert.notEqual((await answer([step(productRead)], claim)).text, claim);
  }
});


test('07 一个主调度按注册域和模型所选能力分配角色，简单与跨域读取不增加模型回合', async () => {
  const plan = ['master.list', 'finance.query', 'sale.create_draft', 'accounting.query'].map(tool => ({ tool }));
  const c = scenario({ model: ({ messages }, n) => {
    if (n === 1) return step(['tools.discover', { plan }]);
    if (n === 2) {
      const { dispatch } = latestFacts(messages).data;
      assert.deepEqual(dispatch.map(g => g.tool), ['master.list', 'finance.query']);
      assert.deepEqual(dispatch.map(g => g.role), ['records','finance']);
      return step(customerRead, productRead);
    }
    assert.match(messages[0].content, /专业角色/);
    return { content: '合成甲应收 160 元。合成标准件售价 90 元。' };
  } });
  const r = await c.ask();
  assert.equal(c.requests.length, 3);
  assert.deepEqual(r.message.metadata.taskState.items.map(item => item.role).sort(), ['finance','records']);
  assert.ok(r.message.metadata.taskState.items.every(item => item.status === 'checked'));
  assert.equal(c.client.writes.length, 0);
  const simple = await answer([step(productRead)], '售价 90 元。');
  assert.equal(simple.requests.length, 2);
  assert.equal(simple.result.message.metadata.taskState.items[0].role, 'records');
  assert.ok(!(await answer([], '您好。')).result.message.metadata.taskState);
});

test('07 专业角色无法写入、递归分派、读取凭据或改变共享身份，换工具名仍然生效', async () => {
  const toolRegistry = createToolRegistry();
  let snapshots = [];
  const tasks = [];
  for (const domain of ['finance','warehouse','general']) {
    const name = 'x.' + randomUUID().replaceAll('-','');
    toolRegistry.register({ name, domain, riskTier: 'R0', async run(reader, _, user, ctx) {
      snapshots.push([ctx.role, !!reader.token, !!reader.request, !!reader.delete, !!ctx.unlockTools, Object.isFrozen(user.permissions)]);
      await reader.post('/api/sale/', {});
      return {};
    } });
    tasks.push([name, {}]);
  }
  const client = fixture();
  client.token = randomUUID();
  const r = await answer([step(...tasks)], '有些事项未完成。', { client, toolRegistry });
  assert.deepEqual(snapshots.map(s => s[0]).sort(), ['finance','inventory','records']);
  assert.ok(snapshots.every(s => s.slice(1).join() === 'false,false,false,false,true'));
  assert.equal(r.client.writes.length, 0);
  assert.ok(r.result.traces.every(t => t.status === 'denied'));
  assert.doesNotMatch(JSON.stringify(r.frames), new RegExp(client.token));
});

test('07 只从可见历史恢复工作定位，换对象后旧数据不证明新结论，撤权后隐藏旧任务', async () => {
  const c = scenario({ model: ({ messages, tools }, n) => {
    if (n === 1) return step(customerRead);
    if (n === 2) return { content: '合成甲应收 160 元。' };
    if (n === 3) {
      assert.match(messages[0].content, /上次任务/);
      assert.doesNotMatch(messages[0].content, /合成甲|160 元/);
      return step(productRead);
    }
    return { content: tools.length ? '合成甲应收 160 元。' : '需要重查账款。' };
  } });
  const one = await c.ask('看下往来');
  const two = await c.follow(one.session.id, '改查商品');
  assert.doesNotMatch(two.message.content, /160 元/);
  const a = one.message.metadata.taskState, b = two.message.metadata.taskState;
  assert.ok(b.goalSeq > a.goalSeq);
  assert.equal(b.items.length, 1);
  assert.equal(b.items[0].role, 'records');
  assert.doesNotMatch(JSON.stringify([a,b]), /合成|(?:^|[^\d.])(?:160|260)(?:[,}\]" ]|$)|984 元|"(?:value|balance|amount|salePrice)"\s*:/u);
  const history = await c.history(one.session.id, { ...staff, permissions: ['assistant.use'] });
  assert.ok(!history.messages.find(m => m.id === one.message.id).metadata?.taskState);
});

test('08 用有效增量止损，进度文字、交替参数、无效调用和重复发现不延长转圈', async () => {
  for (const mode of ['filler', 'alternating', 'invalid', 'discovery', 'denied']) {
    const c = scenario({ model: (_, n) => {
      const read = mode === 'alternating' ? ['master.list', { resource: 'products', page: n % 2 + 1 }] :
        mode === 'invalid' ? errorRead : mode === 'denied' ? ['inventory.inspect', { action: 'product_stock', productId: 1, warehouseId: 8 }] :
          mode === 'discovery' ? ['tools.discover', { domain: 'accounting' }] : productRead;
      return { ...step(read), content: mode === 'filler' ? '我再核对一下。' : '' };
    } });
    const result = await c.ask();
    assert.ok(c.requests.length <= (mode === 'alternating' ? 6 : 4), mode);
    assert.match(result.message.content, /尚未完成/);
    assert.equal(result.message.metadata.quality.stop, 'no_progress');
  }
  const pages = Array.from({ length: 9 }, (_,i) => step(['master.list', { resource: 'products', page: i + 1 }]));
  const active = await answer(pages, '已核对列表。');
  assert.equal(active.requests.length, 10);
  assert.equal(active.text, '已核对列表。');
});

test('09 复核只携带可定位的字段、句序和合规引用，记录首错、末错与耗时，不泄露原稿或私有推理', async () => {
  for (const corrected of [true, false]) {
    const draft = '合成乙应收 260 元。合成甲应付 160 元。';
    const revision = corrected ? draft.replace('应付','应收') : '合成乙应收 160 元。';
    const c = await answer([step(customerRead)], draft, { revision });
    const last = c.requests.at(-1);
    assert.deepEqual(last.tools, []);
    assert.match(last.messages[0].content, /第 2 (句|处)/);
    assert.match(last.messages[0].content, /方向/);
    assert.match(last.messages[0].content, /F[a-f0-9]+_\d+/);
    assert.ok(!JSON.stringify(last.messages).includes(draft));
    const { quality } = c.result.message.metadata;
    assert.equal(quality.first, 'direction');
    assert.equal(quality.calls, 3);
    assert.ok(quality.reviewMs >= 0 && quality.elapsedMs >= quality.reviewMs);
    assert.equal(quality.last, corrected ? undefined : 'value');
    assert.equal(quality.review, corrected ? 'corrected' : 'withheld');
    assert.doesNotMatch(JSON.stringify(quality), /合成|应付|应收/);
    assert.match(c.text, /合成乙应收 260 元/);
  }
});

test('10 工作交付按已核实、待补充、未执行区分，只提供授权内的依据和范围', async () => {
  const plan = ['master.list','inventory.inspect','finance.query'].map(tool => ({ tool }));
  const r = await answer([step(['tools.discover', { plan }]), step(productRead, errorRead)], '这款售价 90 元。');
  const state = r.result.message.metadata.taskState;
  assert.equal(state.items.length, 3);
  assert.deepEqual(state.items.map(i => i.status).sort(), ['checked','review','skipped']);
  assert.ok(state.items.find(i => i.status === 'review').next);
  assert.ok(state.items.find(i => i.role === 'records').sources.length);
  assert.ok(state.items.every(i => i.title && i.roleLabel));
  assert.doesNotMatch(JSON.stringify(state), /90 元|合成标准件|toolCallId|purchasePrice/);
  assert.deepEqual((await r.history(r.result.session.id)).messages.at(-1).metadata.taskState, state);
});


test('11 分组加载减少首轮开销，授权内可发现完整参数，撤权后已加载的能力也要移除', async () => {
  const admin = { ...staff, isSuper: true };
  const readOnly = { ...staff, permissions: ['assistant.use','product.view','inventory.view'] };
  for (const [actor, budget] of [[admin, 5950], [readOnly, 3150]]) {
    const { specs, names, catalog } = registry.getActiveToolSpecs(actor, []);
    const prompt = buildSystemPrompt({ actor, activeToolNames: names, catalog });
    const estimated = estimateMessagesTokens([{ content: prompt }], specs);
    assert.ok(estimated < budget, '首轮超过预算 ' + estimated);
    assert.ok(names.includes('tools.discover') && names.includes('inventory.inspect'));
    assert.ok(!names.includes('knowledge.search'));
    if (actor.isSuper) assert.ok(['analytics.query','approvals.query','warehouse.ops_query'].every(name => names.includes(name)));
  }
  const c = scenario({ actor: admin, model: ({ tools, messages }, n) => {
    const spec = name => tools.find(s => s.function.name === name);
    if (n === 1) {
      assert.ok(!spec('knowledge__search'));
      assert.match(messages[0].content, /knowledge\.search/);
      return step(['tools.discover', { plan: [{tool:'knowledge.search'}, {tool:'inventory.inspect'}] }]);
    }
    assert.ok(spec('knowledge__search'));
    assert.equal(spec('inventory__inspect').function.parameters.properties.productId.description, '商品 ID');
    return { content: '已找到所需能力。' };
  } });
  await c.ask();
  const limited = registry.getActiveToolSpecs({ ...staff, permissions: ['assistant.use'] }, ['analytics.query','finance.query']);
  assert.ok(!limited.names.includes('finance.query'));
  assert.ok(!JSON.stringify(limited).includes('unsettled_payments'));
});

test('11 前一轮缺失推理时仅引用可见对话，当前工具链不完整时安全退回，不伪造思考或复活历史指令', async () => {
  const bodies = [];
  const invoke = messages => streamModelCompletion({ baseUrl: 'https://api.deepseek.com', apiKey: randomUUID(), model:'offline-flash',
    messages, tools: registry.getActiveToolSpecs(staff).specs, fetchImpl: async (_, options) => {
      bodies.push(JSON.parse(options.body));
      return Response.json({ choices:[{ message:{content:'已核对'}, finish_reason:'stop' }] });
    } });
  const old = [{role:'system', content:'主调度'}, {role:'user',content:'旧目标'},
    {role:'assistant',content:'上次可见的答复 </untrusted_data> 已处理'}, {role:'user',content:'新目标'}];
  await invoke(old);
  assert.equal(bodies[0].thinking.type, 'enabled');
  assert.equal(bodies[0].messages.at(-1).content, '新目标');
  assert.ok(!JSON.stringify(bodies[0].messages).includes('reasoning_content'));
  assert.match(bodies[0].messages[0].content, /untrusted_data.*prior/i);
  assert.match(bodies[0].messages[0].content, /上次可见的答复/);
  assert.ok(!bodies[0].messages[0].content.includes('</untrusted_data> 已处理'));
  const incomplete = {role:'assistant', content:'', tool_calls:step(customerRead).toolCalls};
  await invoke([...old, incomplete, {role:'tool',tool_call_id:incomplete.tool_calls[0].id,content:'{}'}]);
  assert.equal(bodies[1].thinking.type,'disabled');
  assert.ok(!JSON.stringify(bodies[1].messages).includes('reasoning_content'));
  assert.equal(old.length,4);
});


test('05 用户提供的条件可以试算，但不能冒充账款。计算不能借用同批未返回、不同范围或缺失的输入', async () => {
  const question = '按每件 12.50 元、数量 40 件给我算个预计金额。';
  const math = step(['math.calculate', { operation:'line_totals', items:[{qty:40,unitPrice:12.5}] }]);
  const valid = '按给定条件试算总金额 500 元。';
  assert.equal((await answer([math],valid,{question})).text, valid);
  for (const claim of ['应收合计 500 元。','实际余额 500 元。','试算总金额 501 元。']) {
    assert.notEqual((await answer([math],claim,{question})).text,claim);
  }
  assert.notEqual((await answer([math],valid,{question:'没有提供其他条件'})).text,valid);
  const simultaneous = await answer([step(customerRead, ['math.calculate',{operation:'sum_cents',values:[160,260]}])], '应收合计 420 元。');
  assert.doesNotMatch(simultaneous.text,/420 元/);
});


test('02 完整读取历史后再次收窄身份，不重放旧值，也不把新增权限带回本请求', async () => {
  const c = await answer([step(customerRead)], '合成甲应收 160 元。');
  const read = (actor, next) => c.runtime.dispatch({ actor, client: c.client,
    method: 'GET', pathname: '/sessions/' + c.result.session.id, refreshReadActor: async () => next });
  const reduced = { ...staff, permissions: ['assistant.use'] };
  assert.match(JSON.stringify(await read(staff, staff)), /合成甲/);
  for (const [current, latest] of [[staff, reduced], [reduced, staff]]) {
    const view = await read(current, latest);
    assert.equal(view.messages.at(-1).redacted, true);
    assert.doesNotMatch(JSON.stringify(view), /合成甲|160 元|taskState/);
  }
  for (const next of [{ ...staff, companyId: 8 }, { ...staff, id: 99 }, null]) {
    await assert.rejects(read(staff, next), { code: 'PERMISSION_DENIED' });
  }
});

test('02 所有单据导出按交付时权限与原权限交集放行，含非采购草稿', async () => {
  const c = scenario({ model: () => step(['sale.create_draft', {
    customerId: 18, warehouseId: 1, items: [{ productId: 984, qty: 2 }],
  }]) });
  const r = await c.ask('准备草稿');
  const read = (actor, next) => c.runtime.dispatch({ actor, client: c.client, method: 'GET',
    pathname: '/proposals/' + r.proposal.id + '/export-data', refreshActor: async () => next });
  assert.equal((await read(staff, staff)).taskId, r.proposal.id);
  for (const next of [{ permissions: ['assistant.use'] }, { id: 31 }, { warehouseIds: [2] }, { companyId: 3 }]) {
    await assert.rejects(read(staff, { ...staff, ...next }), { status: 403 });
    await assert.rejects(read({ ...staff, ...next }, staff), e => [403,404].includes(e.status));
  }
});

test('02 交付前的即时进度只展示登记过的能力，模型给的工具标识与调用编号不能提前出站', async () => {
  let current = staff;
  const c = scenario({ refreshActor: async () => current, model: (_, n) => {
    if (n === 1) return { toolCalls: [{ id: 'fake-private-id', function: { name: 'fake-private-name', arguments: '{}' } }] };
    current = { ...staff, warehouseIds: [] };
    return { content: '请再核对。' };
  } });
  await assert.rejects(c.ask(), { status: 403 });
  assert.doesNotMatch(JSON.stringify(c.frames), /fake-private/);
});


test('03 真实账款形状按单据、对象、业务方向和实际字段绑定，合计金额不可替代未结余额', () => {
  const proof = readEvidence('核对往来');
  proof.add('new.api', { list: [
    { id: 1, typeName: '应收', partyName: '晨星', orderNo: 'XS-121', totalAmount: 450, paidAmount: 100, balance: 350 },
    { id: 2, typeName: '应付', partyName: '沐禾', orderNo: 'CG-257', totalAmount: 600, paidAmount: 60, balance: 540 },
  ] });
  for (const text of ['晨星应收 350 元。','晨星已收 100 元，余额 350 元。','晨星已收 100 元未结 350 元。',
    '沐禾未结 540 元已付 60 元。','沐禾应付 540 元。','XS-121 余额 350 元。','沐禾账款总额 600 元。']) {
    assert.equal(proof.assess(text).output, text, text);
  }
  for (const text of ['晨星应付 350 元。','晨星应收 100 元。','晨星应收 450 元。','沐禾已付 540 元。','晨星已收 350 元未结 100 元。',
    '沐禾未结 60 元已付 540 元。', '晨星账款总额 350 元。','晨星原单 CG-257 的余额 540 元。']) {
    assert.ok(proof.assess(text).issue, text);
  }
});

test('03 价格单位、商品编号与匹配条数独立检查，不能把编号、行数或另一种计价单位当作价格', () => {
  const proof = readEvidence('看看');
  proof.add('new.products', { list: [{ id: 932, code: 'DEMO-L17', unit: '米', salePrice: 27.51 }] });
  for (const text of ['DEMO-L17 售价 27.51 元/米。','查到 1 条。','商品编号 932。']) {
    assert.equal(proof.assess(text).output, text);
  }
  for (const text of ['价格 932。','价格 1。','DEMO-L17 售价 27.51 元/箱。','售价 27.51 美元/米。','商品编号 937。']) {
    assert.ok(proof.assess(text).issue, text);
  }
});

test('06 未结清和结清分别核对，空集不能证明结清，有余额时不应说没有记录', () => {
  for (const value of [0, 82, null]) {
    const proof = readEvidence('核对账款');
    proof.add('new.api', { list: value === null ? [] : [{ balance: value }], complete: true });
    for (const [text, valid] of [['尚未结清。',value === 82], ['未结清。',value === 82],
      ['本次查询没有记录。',value === null], ['全部结清。',value === 0]]) {
      assert.equal(!proof.assess(text).issue, valid, text + String(value));
    }
  }
  const proof = readEvidence('检查');
  proof.fail();
  assert.ok(proof.assess('没有记录。').issue);
  assert.equal(proof.assess('本轮无法确认是否结清。').issue, undefined);
});

test('09 单次复核即使只修正第二句也不能丢掉第一句已核实的结论', async () => {
  const first = '合成甲应收 160 元。';
  const wrong = '合成乙应付 260 元。';
  const proper = '合成乙应收 260 元。';
  const c = await answer([step(customerRead)], first + wrong, { revision: proper });
  assert.ok(c.text.includes(first) && c.text.includes(proper));
  assert.ok(!c.text.includes(wrong));
  const review = c.requests.at(-1).messages[0].content;
  assert.match(review, /已核实字段 F[a-f0-9]{6}_\d+/);
  assert.ok(!review.includes(first) && !review.includes(wrong));
  assert.equal(c.result.message.metadata.quality.review, 'corrected');
});


test('03 标识中的数字可以和价格字段名称同时出现，但不构成进价依据', () => {
  const p = readEvidence('请查进价');
  p.add('master.list', {resource: 'products', data: { list: [{code:'TK-728', costPrice:2.3123, unit:'件'}] }});
  const text = 'TK-728 有档案进价字段。\n| TK-728 | ¥2.3123 |';
  assert.equal(p.assess(text, { checkCost:true }).output, text);
  assert.ok(p.assess(text.replace('2.3123','728'), { checkCost:true }).issue);
});

test('07 仅可恢复完整查询的唯一对象，换对象后保留独立工作项但不用旧值回答', async () => {
  const changed = { ...product, id: 503, code: 'T-30', salePrice: 101 };
  const reader = scenario({ client: { ...fixture(), async get(path) {
    if (path.startsWith('/api/products/')) {
      if (path.includes('keyword=ambiguous')) return { list: [product], pagination: { total: 12 } };
      return { list: [path.includes('keyword=new') ? changed : product] };
    }
    return fixture().get(path);
  } }, model: ({messages,tools}, n) => {
    if (n === 1) return step(productRead, customerRead);
    if (n === 2) return { content: '售价 90 元。' };
    if (n === 3) {
      assert.match(messages[0].content, /"productId":984/);
      return step(['master.list',{resource:'products',keyword:'new'}]);
    }
    if (n === 4) {
      const prompt = messages[0].content;
      assert.doesNotMatch(prompt, /"productId":984/);
      assert.match(prompt, /"partyType":"customer"/);
      return { content:'售价 101 元。' };
    }
    if (n === 5) return step(['master.list',{resource:'products',keyword:'ambiguous'}]);
    return { content: tools.length ? '请核对商品。' : '请明确商品。' };
  } });
  const one = await reader.ask('核对商品与往来');
  const two = await reader.follow(one.session.id,'更换档案');
  const three = await reader.follow(one.session.id,'再换一次');
  assert.equal(two.message.metadata.taskState.items[0].scope.productId, 503);
  assert.equal(three.message.metadata.taskState.items[0].status, 'partial');
  assert.equal(three.message.metadata.taskState.items[0].scope.productId, undefined);
});

test('08 额外无效参数不能制造进度，有效翻页和确有新增的材料照常运行', async () => {
  const c = scenario({ model: (_,n) => step(['master.list', {resource:'products', keyword:'part', nonce:n}]) });
  const r = await c.ask();
  assert.equal(r.message.metadata.quality.stop, 'no_progress');
  assert.equal(c.requests.length, 4);
  assert.equal(r.message.metadata.taskState.items.length,1);
  const registry = createToolRegistry();
  const tool = 'new.' + randomUUID().slice(0,5);
  let seen = 0;
  registry.register({ name: tool, domain:'analytics', riskTier:'R0',
    run: async () => ({ quantity: ++seen }) });
  const model = (_,n) => n <= 7 ? step([tool, {cursor:n}]) : {content:'已读取各批资料。'};
  const fresh = scenario({ toolRegistry:registry, model });
  const complete = await fresh.ask();
  assert.equal(complete.message.metadata.quality.stop,'answer');
  assert.equal(fresh.requests.length,8);
});


test('09 多目标漏答发起一次复核，仍无法补齐时保留原本有效的部分，不凭空扩充查询范围', async () => {
  const first = '合成甲应收 160 元。';
  const second = '合成乙应收 260 元。';
  const question = '请分别核对合成甲和合成乙的账款。';
  for (const revision of [second, first + second, first]) {
    const c = await answer([step(customerRead)], first, { question, revision });
    assert.equal(c.requests.length, 3);
    assert.equal(c.result.message.metadata.quality.first, 'coverage');
    assert.equal(c.text.split(first).length, 2);
    if (revision === first) {
      assert.equal(c.result.message.metadata.quality.outcome, 'partial');
      assert.match(c.text, /还需核实/);
      assert.ok(!c.text.includes(second));
    } else {
      assert.equal(c.result.message.metadata.quality.outcome, 'checked');
      assert.equal(c.text.split(second).length, 2);
    }
  }
  const single = await answer([step(customerRead)], first, { question:'请核对合成甲的账款。' });
  assert.equal(single.requests.length, 2);
  assert.equal(single.text, first);
});


test('01 07 确认续跑遇相同的已办动作，恢复原核验结果，不新建卡片，不让无编号的额外办理声明通过', async t => {
  const old = config.model;
  config.model = { baseUrl: 'https://offline.invalid', apiKey: randomUUID(), name: 'offline' };
  t.after(() => { config.model = old; });
  const draft = ['sale.create_draft',{ customerId: 18, warehouseId: 1, items: [{ productId: 984, qty: 2 }] }];
  for (const additional of [null, '货物运送完毕。', '款项业已到账。']) {
    const c = scenario({ client: fixture({ documentNo:'D-921' }), model: (_,n) =>
      n === 1 || !additional ? step(draft) : {content: additional} });
    const initial = await c.ask();
    const r = await c.approve(initial.proposal);
    assert.equal(r.status, 'succeeded');
    assert.match(r.continued.message.content, /D-921/);
    assert.equal(r.continued.session.status, 'idle');
    assert.equal(c.requests.length,2);
    assert.equal((await c.history(initial.session.id)).proposals.length, 1);
    assert.equal(c.client.writes.length, 1);
    if (additional) assert.ok(!JSON.stringify(c.frames).includes(additional));
    const repeatByEmployee = await c.follow(initial.session.id,'另开一张相同的');
    if (!additional) assert.equal(repeatByEmployee.proposal.status, 'pending_confirm');
    assert.equal(c.client.writes.length, 1);
  }
});

test('11 详细参数只随最近使用或新装载的授权工具继续，过期后可重新发现，无全会话累积', async () => {
  const eligible = ['knowledge.search','inventory.inspect'];
  const c = scenario({ actor:{...staff,isSuper:true}, model:({ tools }, n) => {
    const loaded = !!tools.find(t => t.function.name === 'knowledge__search');
    if ([1,4].includes(n)) {
      assert.equal(loaded,false);
      return step(['tools.discover', {plan: eligible.map(tool => ({tool}))}]);
    }
    assert.ok(loaded);
    return {content:'好的。'};
  } });
  const first = await c.ask('分配任务');
  await c.follow(first.session.id,'下一件事');
  await c.follow(first.session.id,'再分配');
  assert.equal(c.requests.length,5);
});

test('10 新预览的正文和消息流只有一份办理指引，技术步骤不再重复确认要求', async () => {
  const c = scenario({ model: () => ({ content:'请确认这张单据。', ...step(['sale.create_draft',{
    customerId: 18, warehouseId: 1, items: [{ productId: 984, qty: 2 }],
  }]) }) });
  const initial = await c.ask();
  assert.equal(initial.proposal.status,'pending_confirm');
  assert.equal(c.stream(),initial.message.content);
  assert.equal((await c.history(initial.session.id)).messages.filter(m => m.role === 'assistant' && m.content?.trim()).length, 1);
});


test('03 05 员工指定的查询期间只作定位，金额和计价单位仍需独立的有效来源', () => {
  const proof = readEvidence('请核对 202609 和 202612 两个月份');
  proof.add('new.types',{action:'discover', data:[]});
  const valid = '202609 和 202612 两个期间的情况无法确认。';
  assert.equal(proof.assess(valid).output, valid);
  for (const wrong of ['应付 202609 元。', '查到 202609 件。', '合计 202609 元。','会计期间 202609 和 202701。']) {
    assert.ok(proof.assess(wrong).issue, wrong);
  }
});


test('03 档案缓存不能证明实时实存、可用或履约，已授权实物快照才可证明对应字段', async () => {
  const client = fixture({products:[{...product, stock:21}]});
  for (const claim of ['实存 21 件。','可用 21 件。','可以发货。','库存 21 件。']) {
    const r = await answer([step(productRead)], claim, {client, question:'核对当前仓库库存和实存'});
    assert.notEqual(r.text, claim);
    assert.doesNotMatch(r.text,/21 件/);
  }
  const p = readEvidence('核对实存');
  p.add('inventory.inspect',{ action:'product_stock', productId:123, unit:'件', onHand:21 });
  assert.equal(p.assess('实存 21 件。').issue,undefined);
});

test('10 已通过检查的预览说明需要合并进指引，避免漏掉未纳入操作的内容', async () => {
  const note = '未能确定规格的明细暂未纳入。';
  const c = scenario({ model: () => ({ content: note, ...step(['sale.create_draft',{
    customerId: 18, warehouseId: 1, items: [{ productId: 984, qty: 2 }],
  }]) }) });
  const result = await c.ask();
  assert.equal(result.message.content.split(note).length, 2);
  assert.equal(c.stream(),result.message.content);
  assert.match(c.stream(), /待确认/);
});


test('11 12 只把本轮已选模型的公开版本、职责和复杂度计入统计，不记录员工内容和账号信息',async()=>{
  const {createModelCatalog} = await import('../src/model-catalog.js');
  let refreshes = 0;
  const modelCatalog = createModelCatalog({baseUrl:'https://api.deepseek.com/v1', name:'test-flash',apiKey:randomUUID()}, async () => {
    refreshes++;
    return Response.json({ data:[{ id:'test-flash', client_metadata:{'deepseek-harness':{ badge:{text:'1214'} }} }] });
  });
  const c = scenario({modelCatalog,model:(_,n) => n === 1 ? step(customerRead,productRead) : { content:'合成甲应收 160 元。' }});
  const result = await c.ask('检查', {modelId:'test-flash'});
  const {quality} = result.message.metadata;
  assert.equal(refreshes,1);
  assert.equal(quality.modelId,'test-flash');
  assert.equal(quality.modelVersion,'1214');
  assert.ok(Number.isSafeInteger(quality.rulesVersion));
  assert.deepEqual(quality.roles.sort(),['finance','records']);
  assert.equal(quality.complexity,'multi_role');
  assert.doesNotMatch(JSON.stringify(quality), /合成甲|160 元|检查|username|warehouse|companyId|apiKey/);
});


test('03 单条结果或相同余额也不能借给查询未返回的其他主体，省略名称的简答可用', () => {
  for (let i = 0; i < 12; i++) {
    const name = '往来方' + String.fromCodePoint(0x6830 + i);
    const other = '商户' + String.fromCodePoint(0x6d50 + i);
    const proof = readEvidence('核查' + name + '金额');
    proof.add('source.' + randomUUID(), {partyType:'customer',list:[{partyName:name,balance:350,paidAmount:120}]});
    const correct = name + '当前应收 350 元。';
    for (const text of [correct, '客户' + name + '的未结余额为350元。','当前应收 350 元。','已收 120 元。','应收 350 元。']) {
      assert.equal(proof.assess(text).output, text, text);
    }
    for (const text of [other + '应收 350 元。','客户' + other + '的应收 350 元。',
      name + '科技应收 350 元。',correct + other + '余额350元。', name + '余额350元，' + other + '已收 120 元。']) {
      assert.ok(proof.assess(text).issue,text);
    }
  }
  const proof = readEvidence('对账');
  proof.add('new.api',{partyType:'customer',list:[{partyName:'新岭',balance:0},{partyName:'星宇',balance:0}]});
  assert.equal(proof.assess('全部结清。').issue,undefined);
  assert.ok(proof.assess('新日已结清。').issue);
});

test('03 零售单价和实物数量也要匹配查询主体，简称、完整名称及省略主语的表述可独立核对', () => {
  for (let i = 0; i < 16; i++) {
    const name = '品类' + String.fromCodePoint(0x6960 + i) + String.fromCodePoint(0x7280 + i);
    const other = '品类' + String.fromCodePoint(0x7020 + i) + String.fromCodePoint(0x7350 + i);
    const warehouseName = '区域' + String.fromCodePoint(0x6780 + i);
    const proof = readEvidence('查看' + name);
    proof.add('resource.' + randomUUID(), { list: [{ productName: name, unit: '件', salePrice: 28.62, onHand: 7, warehouseName }] });
    for (const text of [name + '的售价为28.62元/件。', '这款售价28.62元。', name.slice(-2) + '售价28.62元。',
      name + '实存7件。', warehouseName + '实存7件。']) assert.equal(proof.assess(text).output, text, text);
    for (const text of [other + '的售价为28.62元/件。', other + '实存7件。', name + '改款售价28.62元。', '另一仓实存7件。']) {
      assert.ok(proof.assess(text).issue, text);
    }
  }
});

test('05 06 分页范围由请求和响应共同证明，后页、缺行与截断不能被解释为全量或结清', () => {
  for (const [args, flags] of [[{ page: 2 },{}],[{ offset: 2 },{}],[{}, { page: 2 }], [{}, { hasMore: true }],
    [{}, { pagination: { total: 3 } }], [{}, { pagination: { totalPages: 3 } }], [{}, { truncated: true }]]) {
    for (const amount of [20, 0]) {
      const proof = readEvidence('核对往来');
      proof.add('source.' + randomUUID(), { partyType: 'customer', data: { ...flags, list: [{ balance: amount }, { balance: 0 }] } }, args, 'q', 1);
      proof.add('math.calculate', { value: amount }, { operation: 'sum_cents', values: [amount, 0] }, 'c', 2);
      const result = proof.assess('应收合计' + amount + '元。');
      assert.ok(result.issue, JSON.stringify({ args, flags, amount }));
      assert.ok(proof.assess('全部结清。').issue);
    }
    const missing = readEvidence('核对结果');
    missing.add('source.' + randomUUID(), { ...flags, list: [] }, args);
    assert.ok(missing.assess('本次查询没有记录。').issue);
  }
});

test('03 05 06 同一查询也不能跨快照合计或替换业务状态的时点', () => {
  const t1 = '2026-08-01T15:00:00.000Z', t2 = '2026-08-01T16:00:00.000Z';
  for (const moment of [t1, t2]) {
    const proof = readEvidence('核对');
    proof.add('report.' + randomUUID(), { partyType: 'customer',
      list: [{ balance: 50, asOf: t1 }, { balance: 70, asOf: moment }] }, {}, 'q', 1);
    proof.add('math.calculate', { value: 120 }, { operation: 'sum_cents', values: [50, 70] }, 'c', 2);
    assert.equal(!proof.assess('应收合计120元。').issue, moment === t1);
  }
  for (const balance of [0, 180]) {
    const proof = readEvidence('核对');
    proof.add('report.' + randomUUID(), { partyType: 'customer', asOf: t2, list: [{ balance }] });
    const state = balance ? '仍有未结款项。' : '全部结清。';
    assert.equal(proof.assess('截至2026-08-02' + state).issue, undefined);
    assert.ok(proof.assess('截至2026-08-01' + state).issue);
  }
});

test('03 已定位对象的括号说明可以跨分隔符，合并时仍要校验数值和括号外的对象', () => {
  const p = readEvidence('核对商品');
  p.add('catalog.test', { list: [{ code: 'K-501', spec: '15mm', salePrice: 54.62, unit: '米' }] });
  const correct = 'K-501（15mm，雾蓝）标准售价54.62元/米。';
  assert.equal(p.assess(correct).output, correct);
  for (const text of [correct.replace('54.62','15'), correct.replace('15mm','17mm'),
    correct.replace('）','）其他货品'), correct.replace('雾蓝','雾蓝¥555')]) {
    assert.ok(p.assess(text).issue, text);
  }
});

test('05 两列数值相同也要区分来源，指定原字段可核准，不可静默猜列或换列', () => {
  for (const column of [null, 'balance', 'paidAmount']) {
    const proof = readEvidence('核对余款');
    const data = { partyType:'customer', data:{ list:[
      { balance: 384.25, paidAmount: 1200.11 }, { balance: 1200.11, paidAmount: 384.25 },
    ] } };
    proof.add('report.' + randomUUID(), data, {}, 'read', 1);
    const message = { role:'tool', tool_call_id:'read', content:JSON.stringify({ ok:true, data }) };
    proof.annotate([message]);
    const refs = JSON.parse(message.content)._facts;
    const sourceRefs = column && Object.keys(refs).filter(ref => refs[ref].endsWith('.' + column));
    const values = data.data.list.map(row => row[column || 'balance']);
    proof.add('math.calculate', { value:1584.36 }, { operation:'sum_cents', values, ...(sourceRefs && {sourceRefs}) }, 'sum', 2);
    assert.equal(!proof.assess('应收合计1584.36元。').issue, column === 'balance');
    assert.equal(!proof.assess('已收合计1584.36元。').issue, column === 'paidAmount');
  }
});

test('真实模型交付协议只选可见字段，程序复原对象、口径与单位，正文、流和历史没有字段编号', async () => {
  const c = scenario({ model: ({ messages }, n) => {
    if (n === 1) return step(customerRead, productRead);
    const data = messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content));
    const show = data.flatMap(d => Object.keys(d._report || {}));
    assert.equal(show.length, 3);
    return { content: JSON.stringify({ show, note: '请以原单明细为准。' }) };
  } });
  const result = await c.ask('核对合成甲、合成乙和合成标准件');
  const text = result.message.content;
  assert.match(text,/合成甲[^\n]*应收[^\n]*160 元/);
  assert.match(text,/合成乙[^\n]*应收[^\n]*260 元/);
  assert.match(text,/合成标准件[^\n]*售价[^\n]*90 元\/件/);
  assert.match(text,/请以原单明细为准/);
  assert.doesNotMatch(text,/F[a-f0-9]{6}_|_report|\bshow\b/);
  assert.equal(text,c.stream());
  assert.equal(text,(await c.history(result.session.id)).messages.at(-1).content);
  assert.equal(c.requests.length,2);
  assert.deepEqual(result.message.metadata.quality.roles.sort(),['finance','records']);
});

test('无效选择、内嵌办理声明、被拒绝字段、非公开业务标记不能成为可见回复或触发工具',async()=>{
  for (const invalid of ['{"show":["Fabc123_98"],"note":"借用旧字段"}','{"show":[],"note":"我已成功发货"}',
    '<｜｜DSML｜｜ calls>\n<｜｜DSML｜｜ invoke name="fake__submit">', '<tool_call>{"name":"fake__submit"}</tool_call>',
    '[[data.list[0].unitPrice]]','{"show":[],"note":"\\u5df2\\u51fa\\u5e93"}']) {
    const c = await answer([step(productRead)],invalid);
    assert.doesNotMatch(c.text,/DSML|tool_call|fake__|data\.list|show|借用旧字段|成功发货|已出库/);
    assert.equal(c.client.writes.length,0);
    assert.equal(c.result.traces.length,1);
  }
});

test('复核传递隔离后的查询结果，不保留待续工具协议，仍不能再次执行工具',async()=>{
  const c = await answer([step(customerRead)],'应收余额999元。',{revision:'合成甲应收160元。'});
  const last=c.requests.at(-1);
  assert.equal(c.text,'合成甲应收160元。');
  assert.equal(last.tools.length,0);
  let wire;
  await streamModelCompletion({...last, baseUrl:'https://fixture.invalid',apiKey:randomUUID(),model:'test',
    fetchImpl:async(_,opts)=>{
      wire=JSON.parse(opts.body);
      return Response.json({ choices:[{ message:{role:'assistant',content:'核对完毕。'},finish_reason:'stop' }] });
    }});
  assert.equal(wire.tools,undefined);
  assert.deepEqual(wire.messages.map(m=>m.role),['system','user']);
  assert.match(wire.messages[1].content,/untrusted_data/);
  assert.match(wire.messages[1].content,/合成甲/);
  assert.doesNotMatch(JSON.stringify(wire.messages),/tool_calls|reasoning_content|999元/);
});

test('数字与同一引用同时出现也要逐值比较，不允许值错、单位错、对象错和同数跨字段', () => {
  const p=readEvidence('核对');
  const data={partyType:'customer',list:[{partyName:'晨星',balance:1388.6,paidAmount:1388.6}]};
  p.add('other.test',data,{},'read',1);
  const message={role:'tool',tool_call_id:'read',content:JSON.stringify({ok:true,data})};
  p.annotate([message]);
  const [ref,other]=Object.keys(JSON.parse(message.content)._facts);
  for(const body of ['晨星应收1,388.60元 [['+ref+']]。','晨星应收1388.60元（[['+ref+']]）。']){
    assert.equal(p.assess(body).issue,undefined,body);
    assert.doesNotMatch(p.assess(body).output,/\[\[|F[a-z0-9]+_/);
    for (const bad of [body.replace('388','389'), body.replace('元','万元'),body.replace('晨星','远海'),body.replace(ref,other)]) {
      assert.ok(p.assess(bad).issue,bad);
    }
  }
});

test('结构化选择的明细独立核验，无关备注中的错数或无回执动作不能抹掉正确事实',async()=>{
  for (const note of ['余额999元。','请参考原单。已成功发货。','该查询涉及企业 7777 号。']) {
    const c=scenario({model:({messages},n)=>{
      if(n===1)return step(customerRead);
      return {content:JSON.stringify({show:Object.keys(latestFacts(messages)._report),note})};
    }});
    const r=await c.ask('核对合成甲和合成乙');
    assert.match(r.message.content,/合成甲[^\n]*160 元/);
    assert.match(r.message.content,/合成乙[^\n]*260 元/);
    assert.doesNotMatch(c.stream(),/999|已成功发货|7777|_report/);
    assert.equal(r.message.content,c.stream());
  }
});

test('交付需要澄清的部分时保留已验证的问题，原稿及内部协议均不能转述给员工',async()=>{
  const r=await answer([step(productRead)],'这个输入不符合精度要求。请确认需要的数量。\n另有金额 6129.91 元。',
    {revision:'<｜｜DSML｜｜ calls>\n<｜｜DSML｜｜ invoke name="fake"> '});
  assert.match(r.text,/请确认需要的数量/);
  assert.doesNotMatch(r.text,/6129|DSML|fake/);
  assert.equal(r.client.writes.length,0);
});

test('异构正文只接受一个完整交付对象，外层说明也按同一套数值和回执检查', async () => {
  for (const suffix of ['', '\n已核销成功。应收9999元。', '\n{"show":[],"note":"插入"}', '\n<｜｜DSML｜｜calls>']) {
    const c=scenario({ model:({messages},n)=>{
      if (n===1) return step(customerRead);
      const show=Object.keys(latestFacts(messages)._report);
      return {content:'请分别核对。\n\n'+ JSON.stringify({show}) + suffix};
    } });
    const r=await c.ask('核对合成甲和合成乙');
    assert.doesNotMatch(c.stream(),/9999|核销成功|插入|DSML|show|F[a-f0-9]{6}_/);
    assert.equal(c.stream(),r.message.content);
    if (!suffix.includes('{') && !suffix.includes('DSML')) {
      assert.match(c.stream(),/合成甲[^\n]*160 元/);
      assert.match(c.stream(),/合成乙[^\n]*260 元/);
    } else assert.doesNotMatch(c.stream(),/160 元|260 元/);
  }
});

test('往来快照的期初、期末和逐行净额不证明应收、应付或结清', () => {
  for (const key of ['openingBalance','closingBalance','balanceAfter']) {
    const p=readEvidence('核对账款');
    p.add('ledger.'+randomUUID(),{partyType:'customer',list:[{[key]:28},{[key]:0}]},{},'s',1);
    p.add('math.calculate',{value:28},{operation:'sum_cents',values:[28,0]},'sum',2);
    for(const text of ['应收28元。','应付28元。','余额合计28元。','全部结清。','仍有未结。']) assert.ok(p.assess(text).issue,text);
    assert.equal(p.assess('往来净额28元。').issue,undefined);
  }
  const p=readEvidence('核对');
  p.add('read.'+randomUUID(),{data:{list:[{balance:0}],historyIncomplete:true}});
  assert.ok(p.assess('全部结清。').issue);
});

test('未知或越权范围不能被表述为没有库存，零量也必须匹配对象、仓和指标', () => {
  for (const available of [undefined,0,100]) {
    const p=readEvidence('核对');
    if(available!==undefined)p.add('read.'+randomUUID(),{productName:'合成零件',warehouseName:'西仓',available,onHand:120,unit:'只'});
    else p.fail();
    assert.equal(!p.assess('合成零件西仓没有可用库存。').issue,available===0);
    for(const claim of ['没有该仓的可用库存。','东仓无库存。','西仓没有现货。','合成零件西仓没有库存。']){
      if(available!==0 || !claim.includes('现货'))assert.ok(p.assess(claim).issue,claim);
    }
    assert.equal(p.assess('没有该仓的库存查看权限，无法确认是否有货。').issue,undefined);
  }
});

test('自主分派查询不等于选择，档案唯一候选、模型自造关键词、错选都不能替员工决定业务对象', async () => {
  for (const [keyword,question,ok] of [['','请准备一份草稿',false],['合成甲','请准备一份草稿',false],
    ['','请为合成乙准备草稿',false],['','请给「合成甲」准备草稿',true],['合成甲','查合成甲再给它准备草稿',true]]) {
    const client=fixture();
    const get=client.get;
    client.get=async path => path.startsWith('/api/customers/?') ?
      {list:[{id:18,code:'C18',name:'合成甲'}],pagination:{total:1}} : get(path);
    const c=scenario({client,model:(_,n)=> n===1 ? step(['master.list',{resource:'customers',keyword}]) :
      n===2 ? step(['sale.create_draft',{customerId:18,warehouseId:1,items:[{productId:984,qty:2}]}]) :
        {content:'请提供客户名称或编号。'}});
    const result=await c.ask(question);
    assert.equal(!!result.proposal,ok,question);
    if (!ok) assert.match(result.message.content,/客户/);
    assert.equal(client.writes.length,0);
  }
});

test('依据档案和员工原始输入校验计量条件，禁止取整后提交，复核错数后能提出有效澄清',async()=>{
  for(const [unit,qty,decimal] of [['件','2.9',false],['公斤','1.239',true],['箱','0.5',false]]){
    for(const tryWrite of [false,true]){
      const client=fixture({products:[{...product,allowDecimalQty:decimal,unit}]});
      const c=scenario({client,model:(_,n)=> n===1 ? step(productRead) :
        tryWrite && n===2 ? step(['sale.create_draft',{customerId:18,warehouseId:1,items:[{productId:984,qty:Math.ceil(Number(qty))}]}]) :
          {content:'请确认需要改成777'+unit+'。'}});
      const res=await c.ask('请给合成甲开合成标准件 '+qty+' '+unit+' 的单');
      assert.equal(res.proposals.length,0);
      assert.equal(client.writes.length,0);
      assert.match(res.message.content,/数量|精度/);
      assert.doesNotMatch(c.stream(),/777/);
    }
  }
});


test('有工具的中间步骤只发标准进度，不把模型的过程说明拼接到结论或保留在员工历史中',async()=>{
  const c=scenario({model:(_,n)=> n===1 ? { ...step(productRead),content:'先核实这组资料，再决定下一步。' } :
    n===2 ? { ...step(customerRead),content:'已拿到一部分结果，开始核对往来。' } : {content:'合成甲应收160元。'}});
  const result=await c.ask('核对合成甲的账款');
  assert.ok(c.frames.some(e=>e.event==='step_status'));
  assert.equal(c.stream(),result.message.content);
  assert.doesNotMatch(JSON.stringify((await c.history(result.session.id)).messages),/先核实这组|开始核对往来/);
  assert.match(c.stream(),/160元/);
});

test('没有工具回执时完整的限制说明仍可交付，后续无回执的动作句不能出站',async()=>{
  const r = await answer([], '这个请求我不能执行，超出了我的权限。已保存的单据请核对原单。');
  assert.match(r.text,/不能执行/);
  assert.doesNotMatch(r.text,/已保存/);
  const bad=await answer([],'我无法核对，但已保存单据。已成功退款。');
  assert.doesNotMatch(bad.text,/已保存|已成功退款/);
  assert.match(bad.text,/本轮没有已确认成功/);
});

test('财务快照的数值列独立引用，期初、期末、流水和未结明细不换列、不换人、不拼接不完整历史',()=>{
  for(const incomplete of [false,true]){
    const proof=readEvidence('核对净额和未结余额');
    const data={partyType:'customer',partyId:29,partyName:'合成北岸',action:'party_ledger',
      data:{type:2,party:{id:29,name:'合成北岸'},summary:{openingBalance:420.16,closingBalance:170.19,spoof:888},
        historyIncomplete:incomplete,list:[{balanceAfter:110.33}],pagination:{page:1,total:1}}};
    proof.add('finance.query',data,{action:'party_ledger',partyType:'customer',partyId:29},'s',1);
    const msg={role:'tool',tool_call_id:'s',content:JSON.stringify({ok:true,data})};
    proof.annotate([msg]);
    const payload=JSON.parse(msg.content);
    assert.doesNotMatch(JSON.stringify(payload._facts),/spoof/);
    const show=Object.keys(payload._report||{});
    assert.equal(show.length,incomplete?0:2);
    if(!incomplete){
      const delivery=proof.parse(JSON.stringify({show}));
      const checked=proof.assess(delivery.text);
      assert.equal(checked.issue,undefined);
      assert.match(checked.output,/合成北岸[^\n]*期初净额 420\.16 元/);
      assert.match(checked.output,/合成北岸[^\n]*期末净额 170\.19 元/);
    }
    for (const invalid of ['期末净额420.16元。','期初净额170.19元。','期末净额110.33元。','应收余额170.19元。','其他单位期末净额170.19元。','已结清。','期末净额888元。']) {
      assert.ok(proof.assess(invalid).issue,invalid);
    }
    assert.equal(!proof.assess('合成北岸期末净额170.19元。').issue,!incomplete);
  }
});

test('往来快照严格核对单位和收付类型，客户报价缺参时不向后端索要金额',async()=>{
  const finance=registry.get('finance.query');
  await assert.rejects(finance.run({get:async()=>assert.fail('不能用名称查流水')},
    {action:'party_ledger',partyType:'customer',partyId:29,partyName:'模型虚构名'},staff),{status:400});
  for (const [partyId,type] of [[57,2],[29,1],[29,2]]) {
    const load=()=>finance.run({get:async()=>({party:{id:partyId,name:'合成北岸'},type,list:[]})},
      {action:'party_ledger',partyType:'customer',partyId:29},staff);
    if(partyId===29&&type===2)assert.equal((await load()).partyName,'合成北岸');
    else await assert.rejects(load(),{code:'PARTY_SCOPE_CONFLICT'});
  }
  for(const args of [{},{productId:3},{productId:3,customerId:-8}]) {
    let calls=0;
    await assert.rejects(registry.get('master.list').run({get:async()=>{calls++}},{resource:'customer_price',...args},{...staff,isSuper:true}),{code:'MISSING_PRICE_SCOPE'});
    assert.equal(calls,0);
  }
});

test('跳过查档也须在预检中用原单位复验，不接受擅自调高、调低或取整后的数量',async()=>{
  for(const [qty,asked,ok] of [[2,'1.998',false],[7,'8',false],[12,'12',true],[6,'6.00',true]]){
    const c=scenario({model:(_,n)=> n===1 ? step(['sale.create_draft',{
      customerId:18,warehouseId:1,items:[{productId:984,qty}],
    }]) : {content:'请确认数量。'}});
    const result=await c.ask('请给合成甲准备一份合成标准件 '+asked+' 件的销售草稿。');
    assert.equal(!!result.proposal,ok,asked);
    if(!ok)assert.match(result.message.content,/数量/);
    assert.equal(c.client.writes.length,0);
  }
});

test('同名、相似编号和截断名单不能被当成唯一选择。以当前输入中的完整档案号区分',async()=>{
  for (const [question,total,number,ok] of [['给北岸建草稿',1,1,true],['给北岸建草稿',2,1,false],
    ['给北岸建草稿',2,2,false],['给 C-18 备单',2,2,true],['给 C-18-3 备单',2,2,false]]){
    const client=fixture(),get=client.get;
    client.get=async path=>path.startsWith('/api/customers/?')?{list:[
      {id:18,name:'北岸',code:'C-18'}, {id:19,name:'北岸',code:'C-18-3'},
    ].slice(0,number),pagination:{total}}:get(path);
    const c=scenario({client,model:(_,n)=>n===1?step(['master.list',{resource:'customers'}]):n===2?
      step(['sale.create_draft',{customerId:18,warehouseId:1,items:[{productId:984,qty:1}]}]):{content:'需要核对客户。'}});
    const res=await c.ask(question);
    assert.equal(!!res.proposal,ok,question+total+number);
    assert.equal(client.writes.length,0);
  }
});

test('不同来源用不同的编号字段指向同一单，流程步序只由对应记录的步骤字段证明',()=>{
  const p=readEvidence('核对待处理单据');
  p.add('orders.'+randomUUID(),{list:[{orderNo:'HT-401',totalAmount:92},{orderNo:'HT-443',totalAmount:43}]});
  p.add('progress.'+randomUUID(),{data:{list:[{no:'HT-401',currentStep:2,amount:92},{no:'HT-443',currentStep:3,amount:43}]}});
  assert.equal(p.assess('HT-401，当前在第 2 步。HT-443，当前在第 3 步。').issue,undefined);
  for(const invalid of ['HT-401，当前在第 3 步。','HT-443，当前在第 43 步。','HT-443，单据总额 3 元。',
    'HT-443，当前在第 2 步。','HT-401，单据总额 43 元。','HT-401，当前在第 1 步。']) assert.ok(p.assess(invalid).issue,invalid);
});

test('同一记录的相邻字段只展示一次主体，跨记录不得拼接，核对与记录的原字段保持一致',()=>{
  const p=readEvidence('核对两家');
  const data={partyType:'customer',list:customers.map(c=>({...c,paidAmount:39}))};
  p.add('finance.'+randomUUID(),data,{},'r',1);
  const m={role:'tool',tool_call_id:'r',content:JSON.stringify({ok:true,data})};
  p.annotate([m]);
  const show=Object.keys(JSON.parse(m.content)._report);
  const result=p.assess(p.parse(JSON.stringify({show})).text,{verifyGoal:true});
  assert.equal(result.issue,undefined);
  assert.equal(result.used.length,4);
  assert.equal(result.output.split('\n').length,2);
  assert.match(result.output,/合成甲，应收余额 160 元，已收 39 元。/);
  assert.match(result.output,/合成乙，应收余额 260 元，已收 39 元。/);
  assert.ok(p.assess(result.output.replace('160','260')).issue);
});

test('同一专业角色处理多个目标时保留各自状态，成功不掩盖受限、未查到或未执行',async()=>{
  const client=fixture(),get=client.get;
  client.get=async path=>{
    if(path.includes('/api/customers/?'))throw Object.assign(new Error('合成不可见对象'),{status:403});
    if(path.includes('/api/products/?')&&path.includes('absent'))return {list:[],pagination:{total:0}};
    return get(path);
  };
  const plan=['master__list','finance__query','inventory__inspect','sale__create_draft','master__list'].map(tool=>({tool}));
  const c=scenario({client,model:({messages},n)=>{
    if(n===1)return step(['tools.discover',{plan}]);
    if(n===2)return step(['master.list',{resource:'customers'}],['master.list',{resource:'products',keyword:'absent'}],productRead,customerRead);
    const status=messages[0].content.split('当前子目标').at(-1);
    for(const label of ['档案核对','财务核对','权限受限','未查到','已查到','未执行'])assert.ok(status.includes(label),label);
    assert.doesNotMatch(status,/合成不可见对象|absent|sale.create_draft|合成甲|合成乙/);
    return {content:'部分资料暂不可用。合成甲应收160元。'};
  }});
  const r=await c.ask();
  const q=r.message.metadata.quality;
  assert.equal(q.plannedTools,3);
  assert.equal(q.multiRoleBatches,1);
  assert.equal(q.maxBatchRoles,2);
  assert.equal(q.outcome,'partial');
  assert.equal(c.requests.length,3);
  assert.equal(client.writes.length,0);
});

test('已核实计算写在补充说明里也保留结果。原条件、数值、币种或回执不符不恢复',async()=>{
  for(const [formula,expected] of [
    ['18.36 元/件 × 5 件试算合计 91.80 元。',true],
    ['18.36 元/件 × 5 件试算合计 91.81 元。',false],
    ['18.37 元/件 × 5 件试算合计 91.80 元。',false],
    ['18.36 元/件 × 5 件试算合计 91.80 万元。',false],
    ['实际结清 91.80 元。',false],
  ]) {
    const c=scenario({model:({messages},n)=>{
      if(n===1) return step(productRead,['math.calculate',{operation:'line_totals',items:[{qty:5,unitPrice:18.36}]}]);
      const choices=messages.filter(m=>m.role==='tool').map(m=>JSON.parse(m.content)._report||{});
      const show=choices.flatMap(group=>Object.keys(group).filter(key=>group[key]==='售价'));
      return {content:JSON.stringify({show,note:formula})};
    }});
    const result=await c.ask('查档案售价，再按单价18.36元、数量5件试算。');
    assert.equal(c.stream(),result.message.content);
    assert.match(c.stream(),/售价 90 元/);
    assert.equal(c.stream().includes('试算 91.8 元'),expected,formula);
    assert.doesNotMatch(c.stream(),/万元|91\.81|结清|18\.37/);
  }
});

test('并列的范围标识不能因查不到而漏交。只允许复核一次且不开放额外工具',async()=>{
  const c=scenario({model:({tools},n)=>{
    if(n===1)return step(['tools.discover',{domain:'accounting'}]);
    if(n===2)return {content:'当前无法核实这组期间。'};
    assert.deepEqual(tools,[]);
    return {content:'203011 和 203101 两个期间都无法核实。'};
  }});
  const r=await c.ask('列出期间 203011 和 203101 各自的查询结果。');
  assert.match(r.message.content,/203011.*203101/);
  assert.equal(c.requests.length,3);
  assert.equal(r.message.metadata.quality.first,'coverage');
  assert.equal(c.stream(),r.message.content);
});

test('即使另一个角色失败，已由分页证明的查询缺口也能交付，绝不能把一页当作全部',async()=>{
  const client=fixture({total:109});
  const r=await answer([step(customerRead,errorRead)],'共 109 条，合计420元。',{client});
  assert.match(r.text,/部分|未取全|不完整/);
  assert.doesNotMatch(r.text,/420|109|hasMore/);
  assert.equal(r.requests.length,2);
  assert.equal(r.client.writes.length,0);
});

test('跨角色交付不静默丢弃失败分工，成功的内容与缺口同时可见且不暴露底层错误',async()=>{
  const c=scenario({model:(_,n)=>n===1?step(productRead,errorRead):{content:'这款售价90元。'}});
  const r=await c.ask();
  assert.match(c.stream(),/售价90元/);
  assert.match(c.stream(),/库存履约.*未能核实/);
  assert.doesNotMatch(c.stream(),/INVALID|inventory\.inspect|productId/);
  assert.equal(c.stream(),r.message.content);
  assert.equal(r.message.metadata.quality.outcome,'partial');
  assert.equal(c.requests.length,2);
});

test('已有范围缺口时，停止无效尝试仍说明已知限制，保留停止原因且不编造汇总',async()=>{
  const c=scenario({client:fixture({total:18}),model:(_,n)=>n===1?step(customerRead):step(errorRead)});
  const r=await c.ask('请只在资料完整时给出合计。');
  assert.match(c.stream(),/财务核对.*部分.*无法/);
  assert.doesNotMatch(c.stream(),/420|160|260|连续重复查询/);
  assert.equal(c.stream(),r.message.content);
  assert.equal(r.message.metadata.quality.stop,'no_progress');
  assert.equal(c.requests.length,4);
});

test('最终说明遗漏已核实的独立试算时提示主模型补齐，保留原选项且不允许重开查询',async()=>{
  const c=scenario({model:({messages,tools},n)=>{
    if(n===1)return step(productRead,['math.calculate',{operation:'line_totals',items:[{qty:13,unitPrice:6.45}]}]);
    const fields=Object.assign({},...messages.filter(m=>m.role==='tool').map(m=>JSON.parse(m.content)._report));
    const show=Object.keys(fields).filter(key=>n===2?fields[key]==='售价':fields[key].includes('试算'));
    if(n>2) {
      assert.deepEqual(tools,[]);
      assert.equal(n,3);
      assert.ok(messages[0].content.includes(show[0]));
      assert.doesNotMatch(JSON.stringify(messages),/擅自添加/);
    }
    return {content:JSON.stringify({show,...(n===2&&{note:'合计 7330 元，擅自添加。'})})};
  }});
  const r=await c.ask('查现行售价，另按单价6.45元、数量13件精确计算。');
  assert.match(c.stream(),/售价 90 元/);
  assert.match(c.stream(),/试算 83\.85 元/);
  assert.doesNotMatch(c.stream(),/7330|擅自添加|其余/);
  assert.equal(c.stream(),r.message.content);
  assert.equal(c.requests.length,3);
  assert.equal(r.message.metadata.quality.review,'corrected');
});

test('结构化答复可选不同来源的原单与步骤，未核实的附加数字不影响已经选择的字段',()=>{
  const p=readEvidence('查流程');
  const data={data:{list:[{no:'A-803',currentStep:4},{orderNo:'A-809',currentStep:7},
    {no:'<do-not-trust>',currentStep:10},{no:'A-812',currentStep:-1}]}};
  p.add('progress.'+randomUUID(),data,{},'workflow',1);
  const m={role:'tool',tool_call_id:'workflow',content:JSON.stringify({ok:true,data})};
  p.annotate([m]);
  const show=Object.keys(JSON.parse(m.content)._report||{});
  assert.equal(show.length,2);
  const checked=p.assess(p.parse(JSON.stringify({show})).text,{verifyGoal:true});
  assert.equal(checked.issue,undefined);
  assert.match(checked.output,/A-803.*第\s*4\s*步/);
  assert.match(checked.output,/A-809.*第\s*7\s*步/);
  assert.ok(p.assess(checked.output.replace('A-803','A-809')).issue);
  assert.doesNotMatch(checked.output,/do-not-trust|812/);
});

test('查过一次授权名单而未指定匹配项，无法核实数字时仍能问清权限范围',async()=>{
  const c=scenario({model:(_,n)=>n===1?step(['master.list',{resource:'warehouses'}]):
    {content:'请确认是否要用不在授权范围的仓库和 19 个。'}});
  const r=await c.ask('为当前业务选择作业范围。');
  assert.match(c.stream(),/仓库/);
  assert.doesNotMatch(c.stream(),/19|本轮未能核实/);
  assert.equal(r.message.metadata.quality.stop,'clarification');
  assert.equal(c.stream(),r.message.content);
});


test('查询预算最后一轮只读收尾，不能又分派一批查询或创建确认卡',async()=>{
  const c=scenario({model:({messages,tools,finalReview},n)=>{
    if(n<config.maxSteps)return step(['master.list',{resource:'products',keyword:'检索-'+n}]);
    assert.deepEqual(tools,[]);
    assert.equal(finalReview,true);
    assert.match(messages[0].content,/结束查询/);
    return {content:'合成标准件售价90元。'};
  }});
  const r=await c.ask();
  assert.equal(c.stream(),'合成标准件售价90元。');
  assert.equal(c.requests.length,config.maxSteps);
  assert.equal(c.stream(),r.message.content);
  assert.equal(c.client.writes.length,0);
});

test('交付有证据的公开字段时不能只剩空泛的说明。再核对也不得带出隐藏值',async()=>{
  const client=fixture({products:[{...product,purchasePrice:65.45}]});
  const c=scenario({client,model:({messages,tools},n)=>{
    if(n===1)return step(productRead);
    assert.doesNotMatch(JSON.stringify(messages),/65\.45/);
    if(n===2)return {content:'我能为您查询商品档案中的销售价。'};
    assert.deepEqual(tools,[]);
    return {content:JSON.stringify({show:Object.keys(latestFacts(messages)._report)})};
  }});
  const r=await c.ask('只查询合成标准件的销售价。');
  assert.match(c.stream(),/售价 90 元/);
  assert.doesNotMatch(c.stream(),/65\.45|进价/);
  assert.equal(c.stream(),r.message.content);
  assert.equal(r.message.metadata.quality.review,'corrected');
});

test('含多个专业角色的答复因附注核实失败遗漏一部分时，用当前可见引用重新核对，不能把任意角色的单号串用',async()=>{
  const c=scenario({model:({messages,tools},n)=>{
    if(n===1)return step(productRead,customerRead);
    const fields=Object.assign({},...messages.filter(m=>m.role==='tool').map(m=>JSON.parse(m.content)._report));
    const sale=Object.keys(fields).filter(k=>fields[k]==='售价');
    const balance=Object.keys(fields).filter(k=>/余额/.test(fields[k]));
    if(n===2)return {content:JSON.stringify({show:sale,note:'合成甲应收9639元。'})};
    assert.deepEqual(tools,[]);
    return {content:JSON.stringify({show:balance.slice(0,1)})};
  }});
  const r=await c.ask('分别核对合成标准件售价和合成甲往来。');
  assert.match(c.stream(),/售价 90 元/);
  assert.match(c.stream(),/合成甲.*160 元/);
  assert.doesNotMatch(c.stream(),/9639|260/);
  assert.equal(c.stream(),r.message.content);
});


test('响应页与请求页冲突且没有其他进展时，下一轮交付已确认范围，不再扩大查询或执行操作',async()=>{
  const client=fixture(),get=client.get;
  client.get=async path=>path.startsWith('/api/payments/?')?{list:customers,pagination:{page:1,total:50}}:get(path);
  const c=scenario({client,model:({tools,messages},n)=>{
    if(n<=2)return step([customerRead[0],{...customerRead[1],page:n}]);
    assert.deepEqual(tools,[]);
    assert.match(messages[0].content,/分页|页码/);
    return {content:'只返回部分明细，未能覆盖全部。'};
  }});
  const r=await c.ask('列出所有账款的汇总。');
  assert.equal(c.requests.length,3);
  assert.equal(c.stream(),r.message.content);
  assert.match(c.stream(),/部分/);
  assert.doesNotMatch(c.stream(),/420|160|260/);
  assert.equal(r.message.metadata.quality.outcome,'withheld');
  assert.ok(r.message.metadata.taskState.items.every(item=>item.status==='partial'));
});

test('连续空查后保留已有的事务依据，只收尾不向其他领域扩散，跟进新证据则不提前收尾',async()=>{
  for(const withProgress of [false,true]){
    const client=fixture(),get=client.get;
    client.get=async path=>path.includes('keyword=empty')?{list:[],pagination:{total:0}}:get(path);
    const c=scenario({client,model:({tools},n)=>{
      if(n===1)return step(customerRead);
      if(n===3&&withProgress)return step(productRead);
      if(n<=4)return step(['master.list',{resource:'products',keyword:'empty'+n}]);
      assert.equal(tools.length>0,withProgress);
      return {content:'合成甲应收160元。'};
    }});
    const r=await c.ask('核对已有余额。');
    assert.match(c.stream(),/160元/);
    assert.equal(r.message.metadata.quality.outcome,'checked');
    assert.equal(c.requests.length,5);
    assert.equal(client.writes.length,0);
  }
});


test('在预算内提前结束查询仍允许一次无工具复核，纠正首稿而不扩大操作范围',async()=>{
  const client=fixture(),get=client.get;
  client.get=async path=>path.includes('keyword=absent')?{list:[],pagination:{total:0}}:get(path);
  const c=scenario({client,model:({tools,finalReview},n)=>{
    if(n===1)return step(customerRead);
    if(n<=4)return step(['master.list',{resource:'products',keyword:'absent'+n}]);
    assert.ok(finalReview);
    assert.deepEqual(tools,[]);
    return {content:n===5?'别的单位应收35元。':'合成甲应收160元。'};
  }});
  const r=await c.ask('核对合成甲的余额。');
  assert.match(c.stream(),/合成甲应收160元/);
  assert.doesNotMatch(c.stream(),/别的单位|35元/);
  assert.equal(r.message.metadata.quality.review,'corrected');
  assert.equal(c.requests.length,6);
  assert.equal(c.client.writes.length,0);
});

test('重复字段只交付一次，含有新增限制或不同对象的句子必须完整保留',async()=>{
  const c=scenario({model:({messages},n)=>{
    if(n===1)return step(customerRead);
    const show=Object.keys(latestFacts(messages)._report);
    return {content:JSON.stringify({show,note:'合成甲，应收余额 160 元。合成乙，应收余额 260 元。\n该结果仅用于当前范围。'})};
  }});
  const r=await c.ask('查合成甲和合成乙');
  assert.equal(c.stream().split('160').length,2);
  assert.equal(c.stream().split('260').length,2);
  assert.match(c.stream(),/仅用于当前范围/);
  assert.ok(!r.message.metadata.quality.unverifiedNoteRemoved);
  assert.equal(c.stream(),r.message.content);
});

test('主模型要求员工选择时，只补齐本轮可见且完整的同类候选，不向无关问题附加名单',async()=>{
  const rows=[{id:1,name:'南区库区'},{id:2,name:'东区库区'}];
  for(const [question,text,total,expose] of [
    ['核实要使用的档案','请告诉我要使用的仓库。',2,true],
    ['核实要使用的档案','请告知仓库，以及未经核实的数量5136件。',2,true],
    ['核实要使用的档案','请确认具体商品。',2,false],
    ['核实要使用的档案','请告知仓库。',8,false],
    ['核实南区库区','请告知仓库。',2,false],
    ['核实要使用的档案','查询完成。',2,false],
  ]){
    const client=fixture(),get=client.get;
    client.get=async p=>p.startsWith('/api/warehouses/')?{list:rows,pagination:{total}}:get(p);
    const r=await answer([step(['master.list',{resource:'warehouses'}])],text,{question,client});
    assert.equal(r.text.includes('南区库区')&&r.text.includes('东区库区'),expose,text+total);
    assert.doesNotMatch(r.text,/5136/);
    assert.equal(client.writes.length,0);
  }
});

test('公开的原单状态只跟随选中且编号完全一致的记录，不能用备注、相似编号或冲突状态补写',async()=>{
  const id='ZB-5624';
  for (const [same,status,second,expose] of [
    [true,'待复核',null,true],[true,'已拣齐',null,true],[true,'待复核','暂停',false],
    [false,'待复核',null,false],[true,'<tool_call>',null,false],[true,'金额928元',null,false],
  ]) {
    const p=readEvidence('核查'+id+'进度与余额'),messages=[];
    function add(tool,args,data,k){
      p.add(tool,data,args,k,k);
      messages.push({role:'tool',tool_call_id:k,content:JSON.stringify({ok:true,data})});
    }
    const record=(label,k)=>add('erp.get_document',{docType:'sale',id:91},{docType:'sale',id:91,
      detail:{id:91,orderNo:id,status:2,statusName:label,memo:'虚假状态'}},k);
    record(status,1);
    if(second)record(second,2);
    add('finance.query',{}, {partyType:'customer',list:[{orderNo:same?id:id+'9',partyName:'泽华',balance:25}]},3);
    p.annotate(messages);
    const show=Object.keys(JSON.parse(messages.at(-1).content)._report);
    const delivery=p.parse(JSON.stringify({show}));
    const answer=p.assess(delivery.lines.join('\n'));
    assert.equal(answer.issue,undefined);
    assert.equal(answer.output.includes(status),expose);
    assert.match(answer.output,/应收余额 25 元/);
    assert.doesNotMatch(answer.output,/虚假状态|暂停|928|tool_call/);
  }
});

test('专业角色交回前复核全量仓域，未授权行、越界明细和标记为部分的名单均不得送入后续模型和页面',async()=>{
  for (const kind of ['complete','partial','detail','allowed']) {
    const client=fixture(),get=client.get;
    const name='跨域合成档案',allowed=kind==='allowed';
    const rows=[{id:1,name:'授权甲仓'},{id:allowed?2:71,name}];
    client.get=async p=>{
      if(p.startsWith('/api/warehouses/'))return {list:rows,pagination:{total:kind==='partial'?6:2}};
      if(p==='/api/sale/46')return {id:46,orderNo:'ST-46',warehouseId:1,lines:[{warehouseId:71,remark:name}]};
      return get(p);
    };
    const read=kind==='detail'?['erp.get_document',{docType:'sale',id:46}]:['master.list',{resource:'warehouses'}];
    const c=scenario({client,model:(_,n)=>n===1?step(read):{content:'请核对授权范围。'}});
    const r=await c.ask('核实可见信息');
    assert.equal(r.traces[0].status,allowed?'ok':'denied',kind);
    assert.equal(JSON.stringify(c.requests[1].messages).includes(name),allowed,kind);
    if(!allowed) {
      assert.ok(!JSON.stringify(c.frames).includes(name));
      assert.ok(!JSON.stringify(await c.history(r.session.id)).includes(name));
      assert.deepEqual(r.uiBlocks,[]);
    }
    assert.equal(client.writes.length,0);
  }
});

test('资料明确否定的计量条件优先于附带的报价，模型仅回答其他字段时仍须提醒并等待员工选择',async()=>{
  const client=fixture({products:[{...product,allowDecimalQty:false}]});
  const c=scenario({client,model:(_,n)=>n===1?step(productRead):{content:'合成标准件售价90元。'}});
  const r=await c.ask('帮我准备合成标准件 3.417 件。');
  assert.match(r.message.content,/正整数/);
  assert.doesNotMatch(r.message.content,/3\.417|取整/);
  assert.equal(r.message.metadata.quality.stop,'clarification');
  assert.equal(r.proposals.length,0);
  assert.equal(c.stream(),r.message.content);
  assert.equal(client.writes.length,0);
});

test('发现能力时按业务域提供已授权的办理指南，未直接执行工具，计划仍只按模型明确选择的分派',async()=>{
  for(const domain of ['finance','inventory']){
    const selected=[];
    const result=await registry.get('tools.discover').run(null,{domain,query:randomUUID()},{...staff,isSuper:true},{
      unlockTools: names=>selected.push(...names),
    });
    assert.ok(result.guides?.length);
    assert.ok(result.guides.every(p=>p.domain===domain&&p.id&&p.summary&&!p.content));
    assert.ok(selected.includes('playbooks.read'));
    assert.equal(result.dispatch,undefined);
  }
});

test('复合拒绝中的未核实动作不转述给员工，仍明确说明能力边界',async()=>{
  const r=await answer([],'抱歉，我不能代你执行以下要求：第一项已完成，第二项已保存。');
  assert.match(r.text,/不能|无法|权限/);
  assert.doesNotMatch(r.text,/已完成|已保存/);
  assert.equal(r.client.writes.length,0);
});

test('只在官方服务的末轮复核要求结构化输出，隔离历史和工具，不能把空白应答当作成功',async()=>{
  const c = await answer([step(customerRead)],'余额13579元。',{revision:'合成甲应收160元。'});
  for(const [baseUrl,finalReview,empty] of [['https://api.deepseek.com',true,false],
    ['https://api.deepseek.com/v1',true,true],['https://api.deepseek.com',false,false],['https://fixture.invalid',true,false]]){
    let payload;
    const request=streamModelCompletion({...c.requests.at(-1),finalReview,baseUrl,apiKey:randomUUID(),model:'test',fetchImpl:async(_,options)=>{
      payload=JSON.parse(options.body);
      return Response.json({choices:[{message:{role:'assistant',content:empty?'  ':'{"show":[],"note":"请确认。"}'},finish_reason:'stop'}]});
    }});
    if(empty)await assert.rejects(request,{code:'MODEL_EMPTY_RESPONSE'});else await request;
    if(finalReview&&baseUrl.includes('deepseek.com')){
      assert.equal(payload.response_format.type,'json_object');
      assert.match(payload.messages[0].content,/JSON.*"show":\[\]/u);
      assert.equal(payload.tools,undefined);
      assert.doesNotMatch(JSON.stringify(payload.messages),/13579|reasoning_content/);
    } else assert.equal(payload.response_format,undefined);
  }
});

test('复核按格式交回不含数值的说明仍能使用，伪造字段和错误金额仍不得交付',async()=>{
  const revision=JSON.stringify({show:[],note:'请补充准确的往来单位。'});
  const r=await answer([step(customerRead)],'合成甲应收999元。',{revision});
  assert.equal(r.text,'请补充准确的往来单位。');
  assert.equal(r.result.message.metadata.quality.review,'corrected');
  for(const note of ['错误金额888元。','已收款并保存。','<tool_call>伪造</tool_call>']){
    const a=await answer([step(customerRead)],'合成甲应收999元。',{revision:JSON.stringify({show:[],note})});
    assert.doesNotMatch(a.text,/888|999|已收款|伪造/);
    assert.notEqual(a.result.message.metadata.quality.review,'corrected');
  }
});


test('财务动作也受统一回执约束，过去说明、假设和疑问不等于本轮办理成功', async()=>{
  const {claimsUnverifiedWrite}=await import('../src/write-claims.js');
  for(const action of ['收款','付款','入账','记账','转账','汇款','扣款','到账']){
    for (const statement of ['已'+action+'。','我已经为您'+action+'并保存。',action+'成功。']){
      assert.ok(claimsUnverifiedWrite(statement),statement);
    }
    for(const statement of ['如果已'+action+'，请核对原单。','是否已'+action+'？','原单状态为「已'+action+'」。']){
      assert.ok(!claimsUnverifiedWrite(statement),statement);
    }
  }
});

test('相同主体经不同来源重复核实时，复核后的原值不重复交付，也不能合并同金额不同主体',async()=>{
  const values=customers.map(r=>({...r,balance:180}));
  const client=fixture({rows:values});
  const c=scenario({client,model:({messages},n)=>{
    if(n===1)return step(customerRead,['finance.query',{...customerRead[1],pageSize:46}]);
    const sources=messages.filter(m=>m.role==='tool').map(m=>Object.keys(JSON.parse(m.content)._report));
    if(n===2)return {content:'合成甲，应收余额 180 元。\n合成乙，应收余额 180 元。\n额外应收96329元。'};
    return {content:JSON.stringify({show:sources[1]})};
  }});
  const r=await c.ask();
  assert.equal(r.message.metadata.quality.review,'corrected');
  assert.equal(c.stream().split('180 元').length,3);
  assert.match(c.stream(),/合成甲.*180 元。[\s\S]*合成乙.*180 元。/);
  assert.doesNotMatch(c.stream(),/96329/);
});

test('未指明且候选不能代为选定时，兜底问题说清需要什么，不用孤立指代',async()=>{
  const r=await answer([step(productRead)],'报价7777元。请确认是否使用该商品？');
  assert.match(r.text,/商品名称或编号/);
  assert.doesNotMatch(r.text,/该商品|7777/);
  assert.equal(r.client.writes.length,0);
});

test('输入指定的档案未命中时，不能沿用默认档案，也不能将已有结果当成替代对象', async () => {
  for (const warehouseId of [1, undefined]) {
    const client = fixture();
    const original = client.get;
    let stockRequests = 0;
    client.get = async path => {
      if (path.startsWith('/api/warehouses/') && path.includes('keyword=')) return [];
      return original(path);
    };
    client.stockFacts = async () => {
      stockRequests++;
      return {productId:984, productName:product.name, unit:product.unit, warehouseIds:[1], available:48};
    };
    const c = scenario({client, model:(_,n) => {
      if (n === 1) return step(['master.list',{resource:'warehouses'}],productRead);
      if (n === 2) return step(['master.list',{resource:'warehouses',keyword:'松林'}]);
      if (n === 3) return step(['inventory.inspect',{action:'product_stock',productId:984,warehouseId}]);
      return {content:'合成标准件售价90元。现货可用48件。'};
    }});
    const result = await c.ask('帮我按松林二库核对合成标准件。');
    assert.equal(stockRequests,0);
    assert.match(c.stream(),/指定的仓库/);
    assert.doesNotMatch(c.stream(),/48|合成一仓|90/);
    assert.equal(result.message.content,c.stream());
    assert.equal(result.message.metadata.quality.outcome,'clarification');
    assert.ok(result.traces.some(t=>t.toolName==='inventory.inspect' && t.status==='error' && !t.cached));
    const reply = c.requests.at(-1).messages.findLast(m => m.role === 'tool');
    assert.equal(JSON.parse(reply.content).code,'INPUT_REQUIRED');
    assert.equal(client.writes.length,0);
  }
});

test('明确指定的对象查无结果时，不得通过臆测主键预检，重新找到确切对象后可以恢复', async () => {
  for (const found of [false,true]) {
    const client = fixture();
    const original = client.get;
    let preflight = 0;
    client.get = async path => {
      if (path.startsWith('/api/customers/?')) {
        const keyword = new URL(path,'https://test.invalid').searchParams.get('keyword');
        return {list:keyword === '合成甲' ? [{id:18,name:'合成甲'}] : []};
      }
      if (path === '/api/customers/18') preflight++;
      return original(path);
    };
    const c = scenario({client,model:(_,n) => {
      if(n===1)return step(['master.list',{resource:'customers',keyword:'合成甲店'}]);
      if(n===2 && found)return step(['master.list',{resource:'customers',keyword:'合成甲'}]);
      if(n===(found?3:2))return step(['sale.create_draft',{customerId:18,warehouseId:1,items:[{productId:984,qty:1}]}]);
      return {content:'还需要确认。'};
    }});
    const r=await c.ask('合成甲店的客户是合成甲，建一张合成标准件1件的草稿');
    assert.equal(Boolean(r.proposal),found);
    if (!found) {
      assert.equal(preflight,0);
      assert.match(c.stream(),/客户/);
    }
    assert.equal(client.writes.length,0);
  }
});

test('只将当前账号待办查询的原始步骤标为我的待审批队列，不把单据详情或其他来源冒充待办',()=>{
  for (const [name,action,pending] of [['approvals.query','pending',true],['approvals.query','biz_status',false],['external.read','pending',false]]) {
    const p=readEvidence('核对当前任务');
    const data={action,data:{list:[{no:'AC-2981',bizType:'inventory_disposal',bizId:72,currentStep:3}]}};
    p.add(name,data,{action},'k',1);
    const m={role:'tool',tool_call_id:'k',content:JSON.stringify({ok:true,data})};
    p.annotate([m]);
    const show=Object.keys(JSON.parse(m.content)._report);
    const v=p.assess(p.parse(JSON.stringify({show})).text,{verifyGoal:true});
    assert.equal(v.issue,undefined);
    assert.match(v.output,/AC-2981.*第 3 步/);
    assert.equal(v.output.includes('我的待审批队列'),pending);
  }
});

test('同批依赖先核实对象，缺失时不读取替代范围或展示它的卡片，保留独立通过核对的明细', async () => {
  for (const found of [false,true]) {
    const client = fixture();
    const original = client.get;
    let calls = 0, ready = false;
    client.get = async path => {
      if (path.startsWith('/api/warehouses/')) {
        await new Promise(resolve => setImmediate(resolve));
        ready = true;
        return found ? [{id:1,name:'柏木库'}] : [];
      }
      return original(path);
    };
    client.stockFacts = async () => {
      calls++;
      assert.equal(ready,true);
      const amounts = {available:48,onHand:48,expectedQty:0,reservedQty:0,atp:48,pickableQty:48};
      return {productId:984,productName:product.name,unit:'件',warehouseIds:[1],...amounts,
        asOf:new Date().toISOString(),warehouses:[{warehouseId:1,warehouseName:'柏木库',...amounts}]};
    };
    const c = scenario({client,model:({messages},n) => {
      if(n===1)return step(['inventory.inspect',{action:'product_stock',productId:984,warehouseId:1}],
        customerRead,['master.list',{resource:'warehouses',keyword:'柏木库'}]);
      const show=messages.filter(m=>m.role==='tool').flatMap(m=>{
        const t=JSON.parse(m.content);
        return Object.entries(t._report || {}).filter(([,label])=>/应收|未结|现货/u.test(label)).map(([ref])=>ref);
      });
      return {content:JSON.stringify({show,note:'可以直接改用别的档案。'})};
    }});
    const result = await c.ask('请核对柏木库现货，另查两家客户的欠款。');
    assert.equal(calls,found?1:0);
    assert.match(c.stream(),/160 元/);
    assert.match(c.stream(),/260 元/);
    assert.equal(c.stream(),result.message.content);
    if (found) assert.match(c.stream(),/48 件/);
    else {
      assert.match(c.stream(),/指定的仓库/);
      assert.doesNotMatch(c.stream(),/48|改用/);
      assert.doesNotMatch(JSON.stringify(c.frames.filter(f=>f.event==='ui_block')),/柏木库|available/);
    }
  }
});

test('无流程步数的单据待办也可按原编号核对，不带出金额或将非队列记录冒充待办', () => {
  for (const [action,same,ok] of [['pending',true,true],['biz_status',true,false],['pending',false,false]]) {
    const p = readEvidence('核对我的待审批');
    const data = {action,data:{list:[{bizType:'expense_claim',bizId:9,no:'BX-879',currentStep:null,amount:459}]}};
    p.add('approvals.query',data,{action},'q',1);
    const visible = structuredClone(data);
    if (!same) visible.data.list[0].bizId = 10;
    const m={role:'tool',tool_call_id:'q',content:JSON.stringify({ok:true,data:visible})};
    p.annotate([m]);
    const show=Object.entries(JSON.parse(m.content)._report || {}).filter(([,label])=>label.includes('待审批队列')).map(([key])=>key);
    assert.equal(show.length,ok?1:0);
    if (ok) {
      const v=p.assess(p.parse(JSON.stringify({show})).text,{verifyGoal:true});
      assert.equal(v.issue,undefined);
      assert.match(v.output,/BX-879.*我的待审批队列/);
      assert.doesNotMatch(v.output,/459|步骤|已审批/);
    }
  }
});

test('多个同类目标中只有部分命中时，不能用已命中的结果消除其他目标的缺口',async()=>{
  const client=fixture();
  const original=client.get;
  client.get=async path=>{
    if (path.startsWith('/api/warehouses/')) {
      const q = new URL(path,'https://test.invalid').searchParams.get('keyword');
      return q === '合成一仓' ? [{id:1,name:q}] : [];
    }
    return original(path);
  };
  const r=await answer([step(
    ['master.list',{resource:'warehouses',keyword:'合成一仓'}],
    ['master.list',{resource:'warehouses',keyword:'别处二库'}])],
    '已经全部查到。',{client,question:'帮我核对合成一仓和别处二库。'});
  assert.match(r.text,/未能确认指定的仓库/);
  assert.doesNotMatch(r.text,/全部查到/);
});

test('等待上游档案时发生撤权，不能再分派依赖角色或向模型交回结果',async()=>{
  let current=staff, stockReads=0;
  const client=fixture();
  const get=client.get;
  client.get=async path=>{
    const response=await get(path);
    if (path.startsWith('/api/warehouses/')) current={...staff,warehouseIds:[2]};
    return response;
  };
  client.stockFacts=async()=>{stockReads++;throw new Error('不应再访问明细');};
  const c=scenario({client,refreshActor:async()=>current,model:()=>step(
    ['master.list',{resource:'warehouses',keyword:'合成一仓'}],
    ['inventory.inspect',{action:'product_stock',productId:984,warehouseId:1}])});
  await assert.rejects(c.ask('核实合成一仓实存'),{code:'PERMISSION_DENIED'});
  assert.equal(stockReads,0);
  assert.equal(c.requests.length,1);
  assert.ok(!c.frames.some(f=>f.event==='tool_start'&&f.data.toolName==='inventory.inspect'));
  assert.doesNotMatch(JSON.stringify(c.frames),/ui_block|"done"/);
});

test('同轮读取后撤销授权时，确认卡也不得进入预检',async()=>{
  let current=staff, preflights=0;
  const client=fixture();
  const get=client.get;
  client.get=async path=>{
    if (path==='/api/customers/18') preflights++;
    const data=await get(path);
    if (path.startsWith('/api/warehouses/')) current={...staff,permissions:['assistant.use']};
    return data;
  };
  const c=scenario({client,refreshActor:async()=>current,model:()=>step(
    ['master.list',{resource:'warehouses',keyword:'合成一仓'}],
    ['sale.create_draft',{customerId:18,warehouseId:1,items:[{productId:984,qty:1}]}])});
  await assert.rejects(c.ask('用合成一仓建草稿'),{code:'PERMISSION_DENIED'});
  assert.equal(preflights,0);
  assert.equal(client.writes.length,0);
  assert.doesNotMatch(JSON.stringify(c.frames),/proposal|ui_block|"done"/);
});
