import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { registry } from '../src/tools.js';
import { createMemorySessionStore } from '../src/store.js';
import { createAgentRuntime } from '../src/runtime.js';
import { createR2Proposal } from '../src/policy.js';
import { config } from '../src/config.js';

const seller = {
  id: 41, companyId: 2, roleId: 7, username: 'synthetic', isSuper: false, warehouseIds: [1, 2],
  permissions: ['assistant.use', 'sale.order.create', 'sale.order.view', 'customer.view', 'warehouse.view', 'product.view', 'carrier.view'],
};
const narrowed = { ...seller, permissions: seller.permissions.filter(p => p !== 'carrier.view') };
const order = {
  customerId: 3, warehouseId: 1, carrierName: '合成承运',
  items: [{ productId: 4, qty: 2, unitPrice: 12, remark: '合成装箱备注' }],
};
const plain = { customerId: order.customerId, warehouseId: 1, items: [{ productId: 4, qty: 1, unitPrice: 12 }] };

async function fixture(requests = [order]) {
  const store = createMemorySessionStore();
  const session = await store.createSession({ userId: seller.id, title: '合成确认' });
  const state = { actor: seller, writes: [], receipts: [], events: [], deltas: [], models: 0, cards: [], refreshes: 0 };
  const client = {
    async get(path) {
      if (path.startsWith('/api/assistant/context?')) return {};
      if (path === '/api/carriers/active') return [{ id: 97, name: order.carrierName }];
      if (path.startsWith('/api/warehouses/')) return [{ id: 1, name: '合成一仓' }];
      if (path === '/api/customers/3') return { id: 3, name: '合成客户' };
      if (path === '/api/products/4') return { id: 4, code: 'C4', name: '合成商品', unit: '件' };
      if (path.startsWith('/api/sale/')) {
        const id = Number(path.split('/').at(-1));
        state.onRead?.();
        return { id, orderNo: 'SL' + id, warehouseId: 1, status: 1 };
      }
      throw new Error('未约定的读取');
    },
    async post(path, body, { requestKey } = {}) {
      if (path === '/api/assistant/order-check') {
        state.onCheck?.();
        return { alerts: [] };
      }
      assert.equal(path, '/api/sale/');
      state.writes.push(requestKey);
      const id = state.writes.length;
      state.onWrite?.(id);
      return { id, orderNo: 'SL' + id };
    },
    async requestStatus(key, action) {
      state.receipts.push({ key, action });
      return { status: 'success', resourceId: 1 };
    },
  };
  await store.appendMessage(session.id, seller.id, { role: 'user', content: '合成指令' });
  const calls = requests.map((args, i) => ({
    id: 'sale-' + i, function: { name: 'sale__create_draft', arguments: JSON.stringify(args) },
  }));
  const message = await store.appendMessage(session.id, seller.id, { role: 'assistant', toolCalls: calls });
  for (const [i, args] of requests.entries()) {
    state.cards.push(await createR2Proposal({
      store, client, actor: seller, args, tool: registry.get('sale.create_draft'),
      sessionId: session.id, messageId: message.id, toolCallId: calls[i].id, previousInBatch: state.cards,
    }));
  }
  await store.updateSession(session.id, seller.id, { status: 'awaiting_approval' });
  const runtime = createAgentRuntime({
    store, fastLlmCall: async () => null,
    llmCall: async ({ onTextDelta }) => {
      state.models++;
      state.onModel?.();
      const content = '已核对合成承运的原单。';
      onTextDelta(content);
      return { content, toolCalls: [] };
    },
  });
  const refreshActor = async () => {
    state.refreshes++;
    if (state.actor instanceof Error) throw state.actor;
    return state.actor;
  };
  const emit = (event, data) => {
    if (event === 'proposal_updated') state.events.push(data);
    if (event === 'text_delta') state.deltas.push(data.delta);
  };
  const post = (pathname, body) => runtime.dispatch({ method: 'POST', pathname, body, actor: seller, client, emit, refreshActor });
  const action = (name, p = state.cards[0], body = {}) => post('/proposals/' + p.id + '/' + name, {
    revision: 1, resume: false, ...body,
  });
  const batch = () => post('/proposals/batch-approve', {
    items: state.cards.map(p => ({ proposalId: p.id, revision: 1, acknowledgeRepeat: true })), resume: false,
  });
  const raw = (p = state.cards[0]) => store.getProposal(p.id, seller.id);
  const sessionStatus = async () => (await store.getSession(session.id, seller.id)).status;
  const results = async () => (await store.listMessages(session.id, seller.id)).filter(m => m.role === 'tool');
  const read = () => runtime.dispatch({
    method: 'GET', pathname: '/sessions/' + session.id, actor: state.actor, client, refreshActor,
  });
  return Object.assign(state, { store, client, raw, action, batch, sessionStatus, results, read });
}

function hidden(response, status) {
  const p = response.proposal;
  assert.equal(p.status, status);
  assert.equal(p.redacted, true);
  assert.equal(p.exportable, false);
  assert.equal(p.verification, null);
  assert.equal(p.result, null);
  assert.equal(p.error, null);
  assert.equal(p.preview.table, null);
  assert.deepEqual(p.preview.summaryFields, []);
  assert.doesNotMatch(JSON.stringify(response), /合成承运|合成装箱备注|SL1|SL2/);
  if (['succeeded', 'result_unknown'].includes(status)) assert.match(JSON.stringify(p.preview), /勿重复/);
}

function syntheticModel(t) {
  const original = { ...config.model };
  Object.assign(config.model, { baseUrl: 'http://fixture.invalid', name: 'mock', apiKey: randomUUID() });
  t.after(() => Object.assign(config.model, original));
}

test('确认已落单后收窄承运商权限，更新帧和最终响应隐藏明细，恢复后仍是一笔', async t => {
  syntheticModel(t);
  const c = await fixture();
  c.onWrite = () => { c.actor = narrowed; };
  const result = await c.action('approve', c.cards[0], { resume: true });
  hidden(result, 'succeeded');
  hidden(c.events[0], 'succeeded');
  assert.equal(c.models, 0);
  assert.equal(await c.sessionStatus(), 'idle');
  assert.equal((await c.raw()).verification.verified, true);
  const current = await c.read();
  assert.equal(current.proposals[0].redacted, true);
  assert.doesNotMatch(JSON.stringify(current), /合成承运|合成装箱备注|SL1/);
  c.actor = seller;
  assert.equal((await c.action('recover')).proposal.result.orderNo, 'SL1');
  assert.equal((await c.action('approve')).proposal.verification.verified, true);
  assert.deepEqual(c.writes, [c.cards[0].requestKey]);
  assert.equal((await c.results()).length, 1);
});

test('审批后续跑期间改仓，已发的授权更新帧不回收，尚未发送的回复与最终结果按新权限处理', async t => {
  syntheticModel(t);
  for (const withdraw of [false, true]) {
    const c = await fixture();
    if (withdraw) c.onModel = () => { c.actor = { ...seller, warehouseIds: [2] }; };
    const result = await c.action('approve', c.cards[0], { resume: true });
    assert.equal(c.models, 1);
    assert.equal(c.events[0].proposal.result.orderNo, 'SL1');
    if (withdraw) {
      hidden(result, 'succeeded');
      assert.equal(result.continued, null);
      assert.deepEqual(c.deltas, []);
      assert.doesNotMatch(JSON.stringify(await c.read()), /合成承运|合成装箱备注|SL1/);
    } else {
      assert.ok(result.continued);
      assert.match(c.deltas.join(''), /合成承运/);
    }
    assert.deepEqual(c.writes, [c.cards[0].requestKey]);
    assert.equal(await c.sessionStatus(), 'idle');
  }
});

test('普通会话查询不增加授权读取，不续跑时单卡至多复核两次，原键再次核对只复核一次', async () => {
  const c = await fixture();
  await c.read();
  assert.equal(c.refreshes, 0);
  await c.action('approve');
  assert.equal(c.refreshes, 2);
  await c.action('recover');
  assert.equal(c.refreshes, 3);
  await c.read();
  assert.equal(c.refreshes, 3);
});

test('预检结束时收窄权限或改仓，保留原待确认卡和原键，恢复后本人可确认', async () => {
  for (const [actor, code] of [[narrowed, 'PERMISSION_DENIED'], [{ ...seller, warehouseIds: [2] }, 'WAREHOUSE_SCOPE_DENIED']]) {
    const c = await fixture();
    c.onCheck = () => { c.actor = actor; };
    await assert.rejects(() => c.action('approve'), { code });
    assert.deepEqual(c.writes, []);
    assert.equal((await c.raw()).status, 'pending_confirm');
    c.actor = seller;
    c.onCheck = null;
    assert.equal((await c.action('approve')).proposal.result.orderNo, 'SL1');
    assert.deepEqual(c.writes, [c.cards[0].requestKey]);
  }
});

test('回包中断时仍待核对，原键回查中改仓也不能返回原单明细', async () => {
  const c = await fixture();
  c.onWrite = () => {
    c.actor = narrowed;
    throw Object.assign(new Error('模拟提交后断线'), { name: 'AbortError' });
  };
  hidden(await c.action('approve'), 'result_unknown');
  hidden(c.events[0], 'result_unknown');
  assert.equal((await c.raw()).status, 'result_unknown');
  c.actor = seller;
  c.onRead = () => { c.actor = { ...seller, warehouseIds: [2] }; };
  hidden(await c.action('recover'), 'succeeded');
  hidden(c.events[1], 'succeeded');
  c.actor = seller;
  assert.equal((await c.action('recover')).proposal.verification.verified, true);
  assert.deepEqual(c.receipts, [{ key: c.cards[0].requestKey, action: 'sale.create' }]);
  assert.deepEqual(c.writes, [c.cards[0].requestKey]);
});

test('旧版结果兼容回查中收窄权限，不泄漏旧明细，不补写承运商或重开销售单', async () => {
  const c = await fixture();
  const p = c.cards[0];
  // 模拟既有的销售卡，只存有承运商文字，首笔回执按旧版格式暂记为失败。
  await c.store.updateProposal(p.id, seller.id, {
    status: 'failed', error: { kind: 'business', code: 'RECEIPT_NOT_FOUND' },
    preview: { ...p.preview, summaryFields: p.preview.summaryFields.filter(f => f.label !== '承运商') },
  });
  c.onRead = () => { c.actor = narrowed; };
  hidden(await c.action('recover'), 'succeeded');
  assert.deepEqual(c.receipts, [{ key: p.requestKey, action: 'sale.create' }]);
  c.actor = seller;
  assert.equal((await c.action('recover')).proposal.verification.id, 1);
  assert.equal((await c.raw()).args.carrierId, undefined);
  assert.deepEqual(c.writes, []);
});

test('回包前收窄权限，批次最终结果再次裁剪先前已办的卡，无承运商卡仍可核对', async () => {
  const c = await fixture([order, plain]);
  c.onWrite = id => { if (id === 2) c.actor = narrowed; };
  const response = await c.batch();
  assert.equal(c.events[0].proposal.result.orderNo, 'SL1');
  hidden(response.results[0], 'succeeded');
  assert.equal(response.results[1].proposal.result.orderNo, 'SL2');
  assert.equal(response.results[1].proposal.verification.verified, true);
  assert.equal(c.refreshes, 4);
  assert.deepEqual(c.writes, c.cards.map(p => p.requestKey));
});

test('批次第一张提交后撤权，后续同类卡保持待确认，恢复后仍可明确分别办理', async () => {
  const c = await fixture([order, order]);
  assert.equal(c.cards[1].preview.similarInBatch, true);
  c.onWrite = () => { c.actor = narrowed; };
  await assert.rejects(c.batch, { code: 'PERMISSION_DENIED' });
  hidden(c.events[0], 'succeeded');
  assert.deepEqual(c.writes, [c.cards[0].requestKey]);
  assert.equal((await c.raw(c.cards[1])).status, 'pending_confirm');
  c.actor = seller;
  c.onWrite = null;
  const { results } = await c.batch();
  assert.deepEqual(results.map(r => r.proposal.result.orderNo), ['SL1', 'SL2']);
  assert.deepEqual(c.writes, c.cards.map(p => p.requestKey));
  assert.equal((await c.results()).length, 2);
});

test('本人取消旧卡不依赖已收回的承运商权限，取消与版本冲突均不带无权明细', async () => {
  const c = await fixture();
  c.actor = narrowed;
  await assert.rejects(() => c.action('approve', c.cards[0], { revision: 7 }), err => {
    assert.ok(!err.proposal || err.proposal.redacted);
    assert.doesNotMatch(JSON.stringify(err), /合成承运|合成装箱备注/);
    return true;
  });
  hidden(await c.action('reject'), 'rejected');
  hidden(c.events[0], 'rejected');
  assert.equal((await c.raw()).status, 'rejected');
  assert.deepEqual(c.writes, []);
});

test('已保存单据遇会话停用或授权复核失败，不丢回执、不误报业务失败，恢复后重看原卡', async () => {
  for (const status of [401, 503]) {
    const c = await fixture();
    c.onWrite = () => { c.actor = Object.assign(new Error('复核中断'), { status }); };
    await assert.rejects(() => c.action('approve'), { status });
    assert.equal(c.events.length, 0);
    assert.equal((await c.raw()).status, 'succeeded');
    assert.equal((await c.results()).length, 1);
    assert.equal(await c.sessionStatus(), 'idle');
    c.actor = seller;
    assert.equal((await c.action('approve')).proposal.verification.verified, true);
    assert.deepEqual(c.writes, [c.cards[0].requestKey]);
  }
});

test('生产服务每次分派独立重读当前账号、会话族、角色和仓域，普通读取不增加复核查询', async t => {
  const require = createRequire(import.meta.url);
  const first = randomUUID();
  const second = randomUUID();
  const db = { permissions: seller.permissions, warehouseIds: [1, 2], version: 1, family: first, active: true, reads: 0 };
  const pool = {
    async query(sql, params) {
      db.reads++;
      if (db.fail) throw new Error('模拟授权数据暂时不可读');
      if (sql.includes('FROM sys_users')) {
        assert.equal(params[0], seller.id);
        return [[{ id: seller.id, role_id: seller.roleId, role_code: 'seller', username: seller.username,
          is_active: db.active, token_version: db.version }]];
      }
      if (sql.includes('FROM auth_session_families')) {
        assert.equal(params[1], seller.id);
        return [params[0] === db.family ? [{ family_id: db.family }] : []];
      }
      if (sql.includes('FROM user_warehouse_scope')) return [db.warehouseIds.map(warehouse_id => ({ warehouse_id }))];
      if (sql.includes('FROM sys_role_permissions')) return [db.permissions.map(permission => ({ permission }))];
      throw new Error('未约定的读取');
    },
  };
  // 只替换这组测试的数据库和审计出口，实际身份、仓域和角色规则均取项目代码。
  for (const name of ['config/db', 'modules/auth/auth-audit.service', 'modules/auth/currentAuthUser',
    'modules/auth/sessionFamilies', 'middleware/loadRolePermissions', 'modules/assistant/session-store.mysql',
    'modules/assistant/assistant.service']) {
    const path = require.resolve('../../backend/src/' + name);
    const original = require.cache[path];
    t.after(() => { if (original) require.cache[path] = original; else delete require.cache[path]; });
    delete require.cache[path];
    if (name === 'config/db') require.cache[path] = { exports: { pool } };
    if (name === 'modules/auth/auth-audit.service') require.cache[path] = {
      exports: { recordAuthAudit() {}, AUTH_AUDIT_EVENT: { INACTIVE_USER_DENIED: 'disabled' } },
    };
  }
  const { createAssistantService } = require('../../backend/src/modules/assistant/assistant.service');
  const service = createAssistantService({
    loadRuntime: async () => ({
      FlowClient: class {},
      createAgentRuntime: () => ({ dispatch: ({ refreshActor }) => refreshActor }),
    }),
    storeFactory: createMemorySessionStore,
  });
  function dispatch(familyId, exp = Date.now() / 1000 + 300) {
    return service.dispatch({
      user: { ...seller, userId: seller.id, familyId, exp, tokenVersion: 1 },
      headers: { authorization: randomUUID(), 'x-company-id': '2' }, socket: { localPort: 1 },
    }, { method: 'POST', pathname: '/proposals/batch-approve' });
  }
  const oldSession = await dispatch(first);
  const currentSession = await dispatch(second);
  assert.equal(db.reads, 0);
  assert.equal((await oldSession()).companyId, 2);
  db.permissions = [...seller.permissions, 'report.view'];
  db.warehouseIds = [1, 2, 3];
  assert.deepEqual((await oldSession()).permissions, seller.permissions);
  assert.deepEqual((await oldSession()).warehouseIds, seller.warehouseIds);
  db.permissions = narrowed.permissions;
  db.warehouseIds = [2];
  const current = await oldSession();
  assert.deepEqual(current.permissions, narrowed.permissions);
  assert.deepEqual(current.warehouseIds, [2]);
  db.family = second;
  await assert.rejects(oldSession, { statusCode: 401 });
  assert.equal((await currentSession()).id, seller.id);
  await assert.rejects(await dispatch(second, 1), { statusCode: 401, code: 'AUTH_TOKEN_EXPIRED' });
  db.permissions = [];
  await assert.rejects(currentSession, { statusCode: 403 });
  db.permissions = seller.permissions;
  db.version++;
  await assert.rejects(currentSession, { statusCode: 401 });
  db.version--;
  db.fail = true;
  await assert.rejects(currentSession, err => {
    assert.equal(err.statusCode, 503);
    assert.match(err.message, /原确认卡.*勿重复/);
    return true;
  });
  db.fail = false;
  db.active = false;
  await assert.rejects(currentSession, { statusCode: 401 });
});
