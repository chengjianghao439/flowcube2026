import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { config } from '../src/config.js';
import { createAgentRuntime } from '../src/runtime.js';

const actor = {
  id: 18, username: 'synthetic-18', permissions: ['assistant.use', 'purchase.order.create', 'purchase.order.view'],
  warehouseIds: [3],
};
const creator = { ...actor, permissions: ['assistant.use', 'purchase.order.create'] };
const noPrice = value => assert.doesNotMatch(JSON.stringify(value), /31\.4276|62\.86|:6286\b|33\.4521/);

async function prepare() {
  const events = [];
  const inputs = [];
  const writes = [];
  const doc = { id: 97, orderNo: 'SYNTH-97', unitPrice: 31.4276, totalAmount: 62.86 };
  const client = {
    async get(path) {
      if (path.startsWith('/api/assistant/context')) return {};
      if (path.startsWith('/api/warehouses/')) return [{ id: 3, name: '合成仓' }];
      if (path === '/api/suppliers/7') return { id: 7, name: '合成供应商' };
      if (path === '/api/products/56') return { id: 56, name: '合成滑轨', unit: '副', costPrice: 31.4276 };
      if (path.startsWith('/api/purchase/supplier-price-history')) return [];
      if (path === '/api/purchase/97') return doc;
      throw Error('意外读取');
    },
    async post(path, payload) {
      if (path === '/api/assistant/order-check') return { alerts: [
        { severity: 'warning', title: '合成滑轨单价较历史偏低 24%', detail: '上次采购价为 33.4521' },
      ] };
      assert.equal(path, '/api/purchase/');
      writes.push(payload);
      return doc;
    },
  };
  const runtime = createAgentRuntime({
    fastLlmCall: async () => null,
    llmCall: async ({ messages }) => {
      inputs.push(messages);
      if (inputs.length > 1) return { content: '请在采购单中核对详情。' };
      return { content: '准备采购单。', toolCalls: [{ id: 'make', function: {
        name: 'purchase__create_draft',
        arguments: JSON.stringify({ supplierId: 7, warehouseId: 3, items: [{ productId: 56, qty: 2 }] }),
      } }] };
    },
  });
  const dispatch = (pathname, params = {}) => runtime.dispatch({
    actor, client, method: 'GET', pathname, emit: (name, data) => events.push({ name, data }), ...params,
  });
  const result = await dispatch('/chat', { method: 'POST', body: { message: '采购两副滑轨，准备草稿' } });
  const { proposal } = result;
  assert.equal(proposal?.status, 'pending_confirm');
  const raw = () => runtime.store.getProposal(proposal.id, actor.id);
  const detail = user => dispatch('/sessions/' + result.session.id, { actor: user });
  const request = (action, params) => dispatch('/proposals/' + proposal.id + '/' + action, params);
  const review = (params = {}) => request('purchase-prices', { query: { revision: String(proposal.revision) }, ...params });
  return { result, proposal, detail, request, review, raw, events, inputs, writes };
}

test('采购卡默认无进价、金额及历史比价。本人明确展开只返回当前版预览，不改变草稿', async () => {
  const s = await prepare();
  const raw = await s.raw();
  assert.equal(raw.preview.table.rows[0].unitPrice, 31.4276);
  assert.equal(raw.preview.totalCents, 6286);
  noPrice([s.result, s.events, s.inputs, await s.detail(actor)]);
  const card = s.proposal;
  assert.equal(card.purchasePriceReview, 'available');
  assert.equal(card.preview.table.rows[0].qty, 2);
  assert.ok(!card.preview.table.columns.some(col => col.key === 'unitPrice'));
  assert.ok(!card.preview.summaryFields.some(field => field.label.includes('总额')));
  const reviewed = await s.review();
  assert.deepEqual(Object.keys(reviewed).sort(), ['id', 'preview', 'revision']);
  assert.equal(reviewed.revision, card.revision);
  assert.equal(reviewed.preview.table.rows[0].unitPrice, 31.4276);
  assert.equal(reviewed.preview.totalCents, 6286);
  assert.deepEqual(await s.raw(), raw);
  assert.equal(s.writes.length, 0);
  noPrice(await s.detail(actor));
});

test('查看进价需同时具备原操作、成本与仓库权限，不允许跨账号、旧版、撤权和无权导出', async () => {
  const s = await prepare();
  const restricted = await s.detail(creator);
  noPrice(restricted);
  assert.equal(restricted.proposals[0].purchasePriceReview, 'denied');
  assert.equal(restricted.proposals[0].exportable, false);
  for (const user of [creator, { ...actor, permissions: ['assistant.use','report.view'] }, { ...actor, warehouseIds: [6] }]) {
    await assert.rejects(s.review({ actor: user }), { status: 403 });
    await assert.rejects(s.request('export-data', { actor: user }), { status: 403 });
  }
  await assert.rejects(s.review({ actor: { ...actor, id: 19 } }), { status: 404 });
  await assert.rejects(s.review({ refreshActor: async () => creator }), { status: 403 });
  await assert.rejects(s.review({ query: {} }), { status: 400 });
  await assert.rejects(s.review({ query: { revision: String(s.proposal.revision + 1) } }), { status: 409 });
  await assert.rejects(s.request('export-data'), { status: 409 });
  const exported = await s.request('export-data', { query: { revision: String(s.proposal.revision) } });
  assert.match(JSON.stringify(exported), /31\.4276/);
});

test('原价执行仅一次。版本冲突、写后核验、审批续跑、后续对话均不携带采购金额', async t => {
  const original = { ...config.model };
  Object.assign(config.model, { baseUrl: 'http://fixture.invalid', name: 'offline', apiKey: randomUUID() });
  t.after(() => Object.assign(config.model, original));
  const s = await prepare();
  const revision = s.proposal.revision;
  await assert.rejects(s.request('approve', { method: 'POST', body: { revision: revision + 1 } }), err => {
    assert.equal(err.status, 409);
    noPrice(err.proposal || {});
    return true;
  });
  const confirmed = await s.request('approve', { method: 'POST', body: { revision, resume: true } });
  assert.equal(confirmed.status, 'succeeded');
  assert.equal(s.writes.length, 1);
  assert.equal(s.writes[0].items[0].unitPrice, 31.4276);
  assert.equal(s.inputs.length, 2);
  noPrice([confirmed, s.inputs[1], s.events, await s.detail(actor)]);
  assert.match(JSON.stringify(confirmed), /SYNTH-97/);
});
