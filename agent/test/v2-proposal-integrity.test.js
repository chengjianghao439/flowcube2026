import test from 'node:test';
import assert from 'node:assert/strict';
import { FlowClient } from '../src/flow.js';
import { createMemorySessionStore } from '../src/store.js';
import { registry } from '../src/tools.js';
import { approveProposal, createR2Proposal, proposalStatus, recoverProposal, rejectProposal } from '../src/policy.js';
import { sanitizeProposalWithLiveAccess } from '../src/access.js';
import { computePreflightHash } from '../src/guards.js';

const actor = { id: 42, username: 'synthetic', isSuper: true, warehouseIds: null, permissions: [] };
const tool = registry.get('stockcheck.create_draft');
const args = { warehouseId: 1, issueToPda: true };
const warehouse = { id: 1, name: '模拟仓' };

async function setup(client, overrides = {}) {
  const store = createMemorySessionStore();
  const session = await store.createSession({ userId: actor.id });
  const group = { store, actor, client, sessionId: session.id, registry, tool, args, ...overrides };
  const proposal = await createR2Proposal(group);
  return { ...group, proposal, proposalId: proposal.id, revision: 1 };
}

test('已发出写请求后断开，原键回查一次，禁止取消或重复提交', async t => {
  const controller = new AbortController();
  const client = new FlowClient('http://fixture.invalid', null, { signal: controller.signal });
  const keys = [];
  const checks = [];
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    if (url.includes('/warehouses/')) return Response.json({ data: [warehouse] });
    if (opts.method === 'POST') {
      keys.push(opts.headers['X-Request-Key']);
      controller.abort(new Error('CLIENT_DISCONNECTED'));
      throw controller.signal.reason;
    }
    if (url.includes('/request-status/')) {
      checks.push(url);
      return Response.json({ data: { status: 'success', resourceId: 7, data: { id: 7 } } });
    }
    return Response.json({ data: { id: 7, checkNo: 'MOCK-7' } });
  });
  const ctx = await setup(client);
  const original = await approveProposal(ctx);
  assert.equal(original.status, 'result_unknown');
  assert.equal(original.error.kind, 'unknown');
  await assert.rejects(() => rejectProposal(ctx), { code: 'PROPOSAL_CANNOT_REJECT' });
  const retry = { ...ctx, client: new FlowClient('http://fixture.invalid') };
  assert.equal((await approveProposal(retry)).proposal.verification.checkNo, 'MOCK-7');
  assert.equal((await approveProposal(retry)).alreadyDone, true);
  assert.deepEqual(keys, [ctx.proposal.requestKey]);
  assert.deepEqual(checks, ['http://fixture.invalid/api/system/request-status/' + keys[0] + '?action=stockcheck.create']);
});

test('提交前取消不发出业务请求，不伪造失败或未知回执', async () => {
  for (const when of ['before', 'during']) {
    const controller = new AbortController();
    let reads = 0;
    let writes = 0;
    const client = {
      signal: controller.signal,
      async get() {
        reads++;
        if (when === 'during' && reads > 1) controller.abort();
        return [warehouse];
      },
      async post() { writes++; return { id: 7 }; },
    };
    const ctx = await setup(client);
    if (when === 'before') controller.abort();
    await assert.rejects(() => approveProposal(ctx), { name: 'AbortError' });
    assert.equal(writes, 0);
    assert.equal((await ctx.store.getProposal(ctx.proposalId, actor.id)).status, 'pending_confirm');
  }
});

test('旧版断开失败仅匹配历史中断签名，明确业务失败与回执失败仍然关闭', async () => {
  const error = { code: 'EXECUTION_FAILED', message: '请求已取消', kind: 'business', data: null };
  for (const variation of [{}, { kind: 'receipt_failure' }, { message: '数量不正确' }, { code: 'ORDER_CANCELLED' }]) {
    const legacy = { status: 'failed', error: { ...error, ...variation } };
    assert.equal(proposalStatus(legacy), Object.keys(variation).length ? 'failed' : 'result_unknown');
  }
  const ctx = await setup({ async get() { return [warehouse]; }, async requestStatus() { return { status: 'failed', code: 'NO_STOCK' }; } });
  await ctx.store.updateProposal(ctx.proposalId, actor.id, { status: 'failed', error });
  await assert.rejects(() => rejectProposal(ctx), { code: 'PROPOSAL_CANNOT_REJECT' });
  assert.equal((await recoverProposal(ctx)).proposal.error.code, 'NO_STOCK');
  await assert.rejects(() => rejectProposal(ctx), { code: 'PROPOSAL_CANNOT_REJECT' });
});

test('空创建响应和冲突回执不冒认成功，同键查到确定编号后才回查', async () => {
  for (const result of [null, {}, { id: -1 }, { id: '1.5' }, { id: true }]) {
    let writes = 0;
    const reads = [];
    let receipt = { status: 'success', resourceId: 7, data: { id: 9 } };
    const client = {
      async get(path) {
        if (path.includes('/warehouses/')) return [warehouse];
        reads.push(path);
        return { id: 7 };
      },
      async post() { writes++; return result; },
      async requestStatus() { return receipt; },
    };
    const ctx = await setup(client);
    assert.equal((await approveProposal(ctx)).status, 'result_unknown');
    assert.equal((await recoverProposal(ctx)).status, 'result_unknown');
    receipt = { status: 'success', data: {} };
    assert.equal((await recoverProposal(ctx)).status, 'result_unknown');
    assert.deepEqual(reads, []);
    receipt = { status: 'success', resourceId: 7, data: {} };
    const ok = await recoverProposal(ctx);
    assert.equal(ok.status, 'succeeded');
    assert.equal(ok.proposal.verification.verified, true);
    assert.deepEqual(reads, ['/api/stockcheck/7']);
    assert.equal(writes, 1);
  }
});

test('七种写工具只核验原单，拒绝空详情、异单和冲突单号；占库沿用订单编号', async () => {
  for (const spec of registry.listAll().filter(t => t.riskTier === 'R2')) {
    const reserve = spec.name === 'sale.reserve';
    const verify = doc => spec.verify({ async get() { return doc; } }, reserve ? null : { id: 7, orderNo: 'M-7' }, { saleOrderId: 7 });
    for (const doc of [null, {}, { id: 8 }, { id: false }]) {
      const invalid = await verify(doc);
      assert.equal(invalid.verified, false, spec.name);
      assert.equal(invalid.route, undefined);
    }
    assert.equal((await verify({ id: '7', orderNo: 'M-7' })).verified, true, spec.name);
    if (spec.name === 'sale.create_draft') assert.equal((await verify({ id: 7, orderNo: 'M-8' })).verified, false);
  }
});

test('已保存但回查未完成可只读重查，撤权后无法重查且不显示业务错误明细', async () => {
  for (const mode of ['offline', 'mismatch', 'empty']) {
    let writes = 0;
    let verificationReads = 0;
    const client = {
      async get(path) {
        if (path.includes('/warehouses/')) return [warehouse];
        if (++verificationReads === 1) {
          if (mode === 'offline') throw new Error('回查网络异常');
          return mode === 'empty' ? null : { id: 77 };
        }
        return { id: 7, checkNo: 'MOCK-7' };
      },
      async post() { writes++; return { id: 7 }; },
    };
    const ctx = await setup(client);
    const initial = await approveProposal(ctx);
    assert.equal(initial.status, 'succeeded');
    assert.equal(initial.proposal.verification.verified, false);
    const denied = { ...actor, isSuper: false, warehouseIds: [], permissions: [] };
    await assert.rejects(() => recoverProposal({ ...ctx, actor: denied }), { code: 'PERMISSION_DENIED' });
    const filtered = sanitizeProposalWithLiveAccess(denied, { ...initial.proposal, error: { message: '合成内部明细' } }, registry);
    assert.equal(filtered.redacted, true);
    assert.equal(filtered.error, null);
    const refreshed = await recoverProposal(ctx);
    assert.equal(refreshed.proposal.verification.verified, true);
    assert.equal(refreshed.proposal.verification.checkNo, 'MOCK-7');
    assert.equal((await recoverProposal(ctx)).proposal.verification.verified, true);
    assert.equal(writes, 1);
    assert.equal(verificationReads, 2);
  }
});

test('普通盘点只能下发；草稿意愿不产生提案，旧卡刷新后才接受明确下发', async () => {
  let writes = 0;
  const client = {
    async get(path) { return path.includes('/warehouses/') ? [warehouse] : { id: 7 }; },
    async post(path, body) { writes++; assert.equal(path, '/api/stockcheck/'); assert.deepEqual(body, { warehouseId: 1, warehouseName: '模拟仓' }); return { id: 7 }; },
  };
  for (const flag of [false, undefined, 'true']) {
    await assert.rejects(() => setup(client, { args: { warehouseId: 1, issueToPda: flag } }), { code: 'STOCKCHECK_ISSUE_REQUIRED' });
  }
  const ctx = await setup(client);
  assert.match(ctx.proposal.preview.actionLabel, /下发.*PDA/);
  assert.match(ctx.proposal.preview.alerts[0].detail, /进行中/);
  const old = await ctx.store.createProposal({
    sessionId: ctx.sessionId, userId: actor.id, toolName: tool.name, args: { warehouseId: 1 },
    preview: { title: '旧版草稿' }, preflightHash: computePreflightHash({ warehouseId: 1, warehouseName: '模拟仓' }),
    warehouseIdsSnapshot: [1], expiresAt: new Date(Date.now() + 60000),
  });
  const oldCtx = { ...ctx, proposalId: old.id };
  const refreshed = await approveProposal(oldCtx);
  assert.equal(refreshed.status, 'refreshed');
  assert.match(refreshed.proposal.preview.title, /下发/);
  assert.equal(writes, 0);
  await assert.rejects(() => approveProposal(oldCtx), { code: 'PREVIEW_REVISION_CONFLICT' });
  assert.equal((await approveProposal({ ...oldCtx, revision: 2 })).status, 'succeeded');
  assert.equal(writes, 1);
});

function orderClient() {
  return {
    product: { id: 101, name: '合成线材', code: 'M101', unit: '米', allowDecimalQty: true },
    warehouse,
    writes: [],
    async get(path) {
      if (path.includes('/warehouses/')) return [this.warehouse];
      if (path.includes('/products/')) return this.product;
      if (path.includes('/sale/7')) return { id: 7 };
      return { id: 9, name: '模拟主体' };
    },
    async post(path, payload) {
      if (path === '/api/assistant/order-check') return { alerts: [] };
      this.writes.push(payload);
      return { id: 7 };
    },
  };
}

const orderArgs = qty => ({
  supplierId: 9, customerId: 9, warehouseId: 1, fromWarehouseId: 1, toWarehouseId: 2,
  items: [{ productId: 101, qty, quantity: qty, unitPrice: 2.46 }],
});

for (const name of ['purchase.create_draft', 'sale.create_draft', 'transfer.create_draft']) {
  test(name + ' 按商品基本单位和数量开关预检，小数上限两位，缺失商品时不猜测', async () => {
    const spec = registry.get(name);
    const client = orderClient();
    const preview = qty => spec.preflight(client, orderArgs(qty), actor);
    for (const flag of [true, 1, '1', null]) {
      client.product.allowDecimalQty = flag;
      const fractional = await preview(0.75);
      assert.equal(fractional.payload.items[0].quantity, 0.75);
      assert.equal(fractional.preview.table.rows[0].unit, '米');
      assert.ok(fractional.preview.table.columns.some(c => c.key === 'unit'));
      if (name !== 'transfer.create_draft') assert.equal(fractional.preview.totalCents, 185);
      await assert.rejects(() => preview(0.123), { code: 'QTY_DECIMALS_EXCEEDED' });
    }
    for (const flag of [false, 0, '0']) {
      client.product.allowDecimalQty = flag;
      await assert.rejects(() => preview(0.75), { code: 'QTY_INTEGER_REQUIRED' });
      assert.equal((await preview(1)).payload.items[0].quantity, 1);
    }
    for (const product of [null, { id: 102, name: '其他商品' }]) {
      client.product = product;
      await assert.rejects(() => preview(1), { code: 'PRODUCT_DETAIL_MISMATCH' });
    }
  });
}

test('默认仓库与单位体现在预览，任一变动刷新仓库范围和版本，原仓权限不能提交新仓', async () => {
  const client = orderClient();
  const ctx = await setup(client, { tool: registry.get('sale.create_draft'), args: { ...orderArgs(2), warehouseId: undefined } });
  const table = ctx.proposal.preview.table;
  assert.ok(table.columns.some(c => c.key === 'warehouseName'));
  assert.equal(table.rows[0].warehouseName, '模拟仓');
  assert.equal(ctx.proposal.exportModel.sections[0].warehouseName, '模拟仓');
  client.product.unit = '卷';
  const unitChange = await approveProposal(ctx);
  assert.equal(unitChange.status, 'refreshed');
  assert.equal(unitChange.proposal.preview.table.rows[0].unit, '卷');
  client.warehouse = { id: 2, name: '另一个模拟仓' };
  const whChange = await approveProposal({ ...ctx, revision: 2 });
  assert.equal(whChange.status, 'refreshed');
  assert.deepEqual(whChange.proposal.warehouseIdsSnapshot, [2]);
  const oldScope = { ...actor, isSuper: false, permissions: [ctx.tool.requires], warehouseIds: [1] };
  await assert.rejects(() => approveProposal({ ...ctx, revision: 3, actor: oldScope }), { code: 'WAREHOUSE_SCOPE_DENIED' });
  assert.equal(client.writes.length, 0);
  const final = await approveProposal({ ...ctx, revision: 3 });
  assert.equal(final.proposal.verification.verified, true);
  assert.equal(client.writes.length, 1);
  assert.equal(client.writes[0].items[0].warehouseId, 2);
});

test('指定抽盘范围异常时不可变成全仓下发，调拨空行不可创建', async () => {
  const client = orderClient();
  for (const productIds of [[], '101', [0], [true]]) {
    await assert.rejects(() => setup(client, { args: { ...args, productIds } }), { code: 'STOCKCHECK_PRODUCT_SCOPE_REQUIRED' });
  }
  await assert.rejects(() => setup(client, { tool: registry.get('transfer.create_draft'), args: { ...orderArgs(1), items: [] } }), { code: 'INVALID_ITEMS' });
  assert.equal(client.writes.length, 0);
});

test('历史异单核验不能继续显示跳转，只读核对后恢复有效的原单号', async () => {
  let reads = 0;
  const ctx = await setup({ async get(path) {
    if (path.includes('warehouses')) return [warehouse];
    reads++;
    return { id: 7, checkNo: 'MOCK-7' };
  } });
  const stale = await ctx.store.updateProposal(ctx.proposalId, actor.id, {
    status: 'succeeded', result: { id: 7 },
    verification: { verified: true, id: 77, checkNo: 'MOCK-77', route: '/stockcheck' },
  });
  const view = sanitizeProposalWithLiveAccess(actor, stale, registry);
  assert.equal(view.verification.verified, false);
  assert.equal(view.verification.route, undefined);
  const fresh = await recoverProposal(ctx);
  assert.equal(fresh.proposal.verification.checkNo, 'MOCK-7');
  assert.equal(reads, 1);
});

test('旧卡未存仓库快照也须按提案原参数复核仓域，失去原仓权限时不发回执查询', async () => {
  let lookups = 0;
  const ctx = await setup({
    async get() { return [warehouse]; },
    async requestStatus() { lookups++; return null; },
  });
  await ctx.store.updateProposal(ctx.proposalId, actor.id, { status: 'result_unknown', warehouseIdsSnapshot: [] });
  const narrowed = { ...actor, isSuper: false, permissions: ['stockcheck.create'], warehouseIds: [2] };
  await assert.rejects(() => recoverProposal({ ...ctx, actor: narrowed }), { code: 'WAREHOUSE_SCOPE_DENIED' });
  await assert.rejects(() => approveProposal({ ...ctx, actor: narrowed }), { code: 'WAREHOUSE_SCOPE_DENIED' });
  assert.equal(lookups, 0);
});

test('销售占库成功允许空正文，回执带事件号时按原订单回查，资源号不符不得落定', async () => {
  for (const loseBody of [false, true]) {
    let writes = 0;
    let resourceId = 77;
    const client = {
      async get(path) {
        if (path.includes('warehouses')) return [warehouse];
        if (path === '/api/sale/7') return { id: 7, orderNo: 'MOCK-7', warehouseId: 1, status: writes ? 2 : 1 };
        if (path === '/api/sale/7/reserve-preview') return {
          orderId: 7, warehouseId: 1, reserveFingerprint: 'a'.repeat(64),
          items: [{ itemId: 12, productId: 101, remainToReserve: 2, currentWarehouseId: 1, warehouses: [{ warehouseId: 1, available: 3 }] }],
        };
        assert.fail(path);
      },
      async post() {
        writes++;
        if (loseBody) throw Object.assign(new Error('模拟中断'), { name: 'AbortError' });
        return null;
      },
      async requestStatus() { return { status: 'success', resourceId, data: { reservationEventId: 5 } }; },
    };
    const ctx = await setup(client, { args: { saleOrderId: 7 }, tool: registry.get('sale.reserve') });
    const initial = await approveProposal(ctx);
    if (loseBody) {
      assert.equal(initial.status, 'result_unknown');
      assert.equal((await recoverProposal(ctx)).status, 'result_unknown');
      resourceId = 7;
    } else assert.equal(initial.status, 'succeeded');
    const known = await recoverProposal(ctx);
    assert.equal(known.proposal.verification.route, '/sale/7');
    assert.equal(known.proposal.verification.verified, true);
    assert.equal(writes, 1);
  }
});

test('拒绝原因、回执异常和深层审计参数脱敏，保留业务字段与原因', async () => {
  const example = '模拟取消 fixture@example.invalid';
  const extra = { api_key: 'fixture-extra', detail: 'fixture@example.invalid' };
  const nested = Array.from({ length: 10 }).reduce(value => ({ next: value }), extra);
  const c = await setup({ async get() { return [warehouse]; } }, { args: { ...args, nested, ...extra } });
  const cancelled = await rejectProposal({ ...c, reason: example });
  const logs = await c.store.listToolAuditLogs();
  assert.match(cancelled.error.message, /模拟取消/);
  assert.match(logs[0].errorMessage, /模拟取消/);
  assert.equal(logs[1].redactedArgs.warehouseId, 1);
  assert.doesNotMatch(JSON.stringify([logs, cancelled.error]), /fixture-extra|fixture@example/);
  let status = 'exception';
  const unknown = await setup({
    async get() { return [warehouse]; },
    async post() { return null; },
    async requestStatus() {
      if (status === 'exception') throw new Error(example);
      return { status, message: example };
    },
  });
  await approveProposal(unknown);
  for (status of ['exception', 'pending', 'failed']) {
    const response = await recoverProposal(unknown);
    assert.match(response.proposal.error.message, /模拟取消/);
    assert.doesNotMatch(response.proposal.error.message, /fixture@example/);
  }
});

test('历史回执同时校验单据 ID、工具对应单号和跳转地址，嵌套销售单也不接受异单', async () => {
  const { verificationMatches } = await import('../src/policy.js');
  for (const [name, field, nested] of [
    ['sale.create_draft', 'orderNo', false], ['sale.create_draft', 'orderNo', true],
    ['purchase.create_draft', 'orderNo'], ['transfer.create_draft', 'orderNo'],
    ['stockcheck.create_draft', 'checkNo'], ['expense.create_draft', 'claimNo'], ['returns.sale_create_draft', 'returnNo'],
  ]) {
    const spec = registry.get(name);
    const original = { id: 7, [field]: 'SAME-7' };
    const result = nested ? { order: original } : original;
    const verification = await spec.verify({ get: async () => original }, result, {});
    const p = { toolName: name, args: {}, result, verification, status: 'succeeded' };
    assert.equal(verificationMatches(p, spec), true, name);
    const alias = field === 'orderNo' ? 'returnNo' : 'orderNo';
    for (const conflict of [{ id: 8 }, { [field]: 'OTHER-7' }, { [field]: null }, { [alias]: 'OTHER-7' }, { route: '/sale/8' }]) {
      const stale = { ...p, verification: { ...verification, ...conflict } };
      assert.equal(verificationMatches(stale, spec), false, name);
      assert.equal(sanitizeProposalWithLiveAccess(actor, stale, registry).verification.verified, false);
    }
    if (nested) {
      const conflict = { ...result, id: 7, orderNo: 'OTHER-7' };
      assert.equal((await spec.verify({ get: async () => original }, conflict, {})).verified, false);
    }
  }
});

test('历史销售单号冲突导致核验和导出失效，恢复只读正确原单，不信任旧导出快照中的单号', async () => {
  const { createAgentRuntime } = await import('../src/runtime.js');
  const store = createMemorySessionStore();
  const s = await store.createSession({ userId: actor.id });
  const p = await store.createProposal({
    userId: actor.id, sessionId: s.id, toolName: 'sale.create_draft', args: {}, warehouseIdsSnapshot: [1],
    exportModel: { orderNo: 'OLD-SHEET', orderType: 'sale', sections: [] },
    expiresAt: new Date(Date.now() + 60000),
  });
  const stale = { verified: true, id: 7, orderNo: 'OTHER-7', route: '/sale/7' };
  await store.updateProposal(p.id, actor.id, { status: 'succeeded', result: { order: { id: 7, orderNo: 'SAME-7' } }, verification: stale });
  await store.appendMessage(s.id, actor.id, {
    role: 'tool', toolName: p.toolName, toolCallId: 'historical', metadata: { proposalId: p.id },
    content: JSON.stringify({ status: 'succeeded', verification: stale }),
  });
  let reads = 0;
  const client = { async get(path) { assert.equal(path, '/api/sale/7'); reads++; return { id: 7, orderNo: 'SAME-7' }; } };
  const runtime = createAgentRuntime({ store });
  const request = (pathname, method = 'GET') => runtime.dispatch({ method, pathname, actor, client });
  const detail = () => request('/sessions/' + s.id);
  const exportDoc = () => request('/proposals/' + p.id + '/export-data');
  assert.equal((await detail()).proposals[0].exportable, false);
  assert.doesNotMatch(JSON.stringify(await detail()), /OTHER-7/);
  await assert.rejects(exportDoc, { code: 'PROPOSAL_EXPORT_NOT_READY' });
  const fixed = await request('/proposals/' + p.id + '/recover', 'POST');
  assert.equal(fixed.proposal.verification.orderNo, 'SAME-7');
  assert.equal((await exportDoc()).orderNo, 'SAME-7');
  assert.equal(reads, 1);
  assert.doesNotMatch(JSON.stringify(await detail()), /OTHER-7/);
});

test('原单复核成功仅记录实际转换，保留初次失败和原键恢复记录', async () => {
  for (const lost of [false, true]) for (const concurrent of [1, 4]) {
    let posts = 0, receipts = 0, reads = 0;
    let available = false;
    const ctx = await setup({
      async get(path) {
        if (path.includes('/warehouses/')) return [warehouse];
        assert.equal(path, '/api/stockcheck/7');
        reads++;
        if (!available) throw new Error('模拟详情不可用');
        return { id: 7, checkNo: 'MOCK-7' };
      },
      async post() {
        posts++;
        if (lost) throw Object.assign(new Error('模拟回包丢失'), { status: 503 });
        return { id: 7 };
      },
      async requestStatus(key, action) {
        assert.equal(key, ctx.proposal.requestKey);
        assert.equal(action, 'stockcheck.create');
        receipts++;
        return { status: 'success', resourceId: 7, data: { id: 7 } };
      },
    });
    const history = async () => {
      const events = await ctx.store.listToolAuditLogs({ sessionId: ctx.sessionId });
      assert.ok(events.every(e => e.proposalId === ctx.proposalId && e.userId === actor.id && e.toolName === tool.name));
      return events.reverse().map(e => [e.status, e.errorCode || null]);
    };
    await approveProposal(ctx);
    if (lost) await recoverProposal(ctx);
    assert.equal((await recoverProposal(ctx)).proposal.verification.verified, false);
    const before = await history();
    assert.deepEqual(before, lost
      ? [['proposed', null], ['error', 'RESULT_UNKNOWN'], ['recovered', 'VERIFICATION_INCOMPLETE']]
      : [['proposed', null], ['error', 'VERIFICATION_INCOMPLETE']]);
    available = true;
    const results = await Promise.all(Array.from({ length: concurrent }, () => recoverProposal(ctx)));
    assert.ok(results.every(r => r.proposal.verification.verified));
    const count = reads;
    assert.equal((await recoverProposal(ctx)).alreadyDone, true);
    assert.equal(reads, count);
    assert.deepEqual(await history(), [...before, ['ok', null]]);
    assert.equal(posts, 1);
    assert.equal(receipts, Number(lost));
  }
});

test('原单复核中并发确认原请求失败，保留初次异常且只补一次失败结论', async () => {
  const ctx = await setup({
    async get() { return [warehouse]; },
    async post() { throw Object.assign(new Error('模拟丢失响应'), { status: 503 }); },
    async requestStatus() { return { status: 'failed', message: '合成业务内容不进入审计' }; },
  });
  assert.equal((await approveProposal(ctx)).status, 'result_unknown');
  const results = await Promise.all([recoverProposal(ctx), recoverProposal(ctx)]);
  assert.ok(results.every(r => r.status === 'failed'));
  await recoverProposal(ctx);
  const history = await ctx.store.listToolAuditLogs({ sessionId: ctx.sessionId });
  assert.deepEqual(history.map(e => e.errorCode || e.status), ['ORIGINAL_FAILED', 'RESULT_UNKNOWN', 'proposed']);
  assert.doesNotMatch(JSON.stringify(history), /合成业务内容/);
});
