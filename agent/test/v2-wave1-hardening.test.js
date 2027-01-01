import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import { buildModelMessages, buildSystemPrompt, estimateMessagesTokens } from '../src/context.js';
import { FlowClient } from '../src/flow.js';
import { approveProposal, createR2Proposal } from '../src/policy.js';
import { createMemorySessionStore } from '../src/store.js';
import { registry } from '../src/tools.js';
import {
  EXTENDED_RESOURCE_PERMS,
  MASTER_RESOURCE_PERMS,
  evaluateToolActionAuthorization,
} from '../src/tools/action-permissions.js';

function makeActor(overrides = {}) {
  return {
    id: 101,
    username: 'tester',
    realName: '测试员',
    roleName: '业务员',
    isSuper: false,
    warehouseIds: [1],
    permissions: [
      'assistant.use',
      'sale.order.view',
      'sale.order.create',
      'purchase.order.view',
      'purchase.order.create',
      'product.view',
      'customer.view',
      'supplier.view',
      'warehouse.view',
      'category.view',
      'carrier.view',
      'price.list.view',
      'dashboard.view',
      'sale.credit.view',
      'print.job.view',
      'print.printer.view',
      'finance.period.backfill.approve',
    ],
    ...overrides,
  };
}

test('Wave1: buildSystemPrompt 仅输出北京日期（无秒级时间戳），保证多步前缀缓存命中', () => {
  const actor = makeActor();
  const prompt = buildSystemPrompt({ actor, activeToolNames: ['erp.search'] });
  assert.match(prompt, /当前北京日期：\d{4}-\d{2}-\d{2} \(UTC\+8\)/);
  assert.doesNotMatch(prompt, /当前北京时间：\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/);
});

test('Wave1: approveProposal 在 withProposalLock 之外执行 tool.preflight（彻底杜绝连接池自锁），同时保留删会话并发保护', async () => {
  const baseStore = createMemorySessionStore();
  let lockDepth = 0;
  let preflightObservedLockDepth = -1;
  const wrappedStore = {
    ...baseStore,
    async withProposalLock(proposalId, userId, handler) {
      lockDepth += 1;
      try {
        return await baseStore.withProposalLock(proposalId, userId, handler);
      } finally {
        lockDepth -= 1;
      }
    },
  };

  const session = await wrappedStore.createSession({ userId: 101, title: '审批测试' });
  const fakeTool = {
    name: 'mock.write_op',
    riskTier: 'R2',
    requires: 'sale.order.create',
    async preflight() {
      preflightObservedLockDepth = lockDepth;
      return {
        preview: { title: '测试单', summary: 'ok', lines: [], alerts: [] },
        preflightHash: 'hash-v1',
        warehouseIdsSnapshot: [1],
        exportModel: null,
      };
    },
    async execute(_client, _args, requestKey) {
      return { ok: true, requestKey };
    },
  };
  const customRegistry = new Map([['mock.write_op', fakeTool]]);
  const actor = makeActor();

  const proposal = await createR2Proposal({
    store: wrappedStore,
    client: {},
    actor,
    sessionId: session.id,
    tool: fakeTool,
    args: { demo: 1 },
  });

  const out = await approveProposal({
    store: wrappedStore,
    client: {},
    actor,
    proposalId: proposal.id,
    revision: proposal.revision,
    registry: customRegistry,
  });

  assert.equal(preflightObservedLockDepth, 0, 'tool.preflight 必须在释放 DB 锁之后执行');
  assert.equal(out.status, 'succeeded');

  // 并发场景：preflight 期间所属会话被删除，第三阶段短锁必须拦回 409 PROPOSAL_SESSION_DELETED
  const session2 = await wrappedStore.createSession({ userId: 101, title: '删会话竞态测试' });
  let deleteDuringPreflight = false;
  const racingTool = {
    ...fakeTool,
    name: 'mock.write_race',
    async preflight() {
      if (deleteDuringPreflight) {
        await wrappedStore.deleteSession(session2.id, 101);
      }
      return fakeTool.preflight();
    },
  };
  const racingRegistry = new Map([['mock.write_race', racingTool]]);
  const p2 = await createR2Proposal({
    store: wrappedStore,
    client: {},
    actor,
    sessionId: session2.id,
    tool: racingTool,
    args: { demo: 2 },
  });
  deleteDuringPreflight = true;
  await assert.rejects(
    () => approveProposal({ store: wrappedStore, client: {}, actor, proposalId: p2.id, revision: p2.revision, registry: racingRegistry }),
    err => err?.code === 'PROPOSAL_SESSION_DELETED' && err?.status === 409,
  );
});

test('Wave1: sale.create_draft / purchase.create_draft / order.habit_check 均按 order-check.service 契约传递 partyId 与 carrier', async () => {
  const actor = makeActor();
  const capturedOrderChecks = [];
  const client = {
    async get(path) {
      if (path === '/api/carriers/active') return [{ id: 78, code: 'TEST78', name: '顺丰' }];
      if (path.startsWith('/api/customers/')) return { id: 12, name: '测试客户' };
      if (path.startsWith('/api/suppliers/')) return { id: 34, name: '测试供应商' };
      if (path.startsWith('/api/warehouses/')) return { items: [{ id: 1, name: '主仓' }] };
      if (path.startsWith('/api/products/')) return { id: 56, code: 'P56', name: '商品A', unit: '个', sale_price: 20, purchase_price: 10, allow_decimal_qty: 0 };
      if (path.startsWith('/api/price-lists/customer-price')) return { salePrice: 18 };
      if (path.startsWith('/api/purchase/supplier-price-history')) return { items: [] };
      return {};
    },
    async post(path, body) {
      if (path === '/api/assistant/order-check') {
        capturedOrderChecks.push(body);
        return { alerts: [] };
      }
      return {};
    },
  };

  const sale = await registry.get('sale.create_draft').preflight(client, {
    customerId: 12,
    warehouseId: 1,
    carrierName: '顺丰',
    remark: '按箱分装',
    items: [{ productId: 56, qty: 2 }],
  }, actor);

  assert.equal(sale.exportModel.sections[0].title, '销售订单');
  assert.equal(sale.exportModel.sections[0].remark, '按箱分装');
  assert.equal(sale.payload.carrierId, 78);
  assert.equal(sale.payload.carrier, '顺丰');

  const purchase = await registry.get('purchase.create_draft').preflight(client, {
    supplierId: 34,
    warehouseId: 1,
    expectedDate: '2026-12-20',
    remark: '核对型号',
    items: [{ productId: 56, qty: 3 }],
  }, actor);

  assert.equal(purchase.exportModel.sections[0].title, '采购订单');
  assert.equal(purchase.exportModel.sections[0].remark, '核对型号');
  assert.equal(purchase.exportModel.sections[0].expectedDate, '2026-12-20');

  await registry.get('order.habit_check').run(client, {
    orderType: 'sale',
    customerId: 12,
    warehouseId: 1,
    carrierName: '德邦',
    items: [{ productId: 56, qty: 1, unitPrice: 18 }],
  }, actor);

  assert.equal(capturedOrderChecks.length, 3);
  for (const check of capturedOrderChecks.slice(0, 2)) {
    assert.equal(check.items[0].unit, '个');
    assert.equal(check.items[0].entryUnit, '个');
    assert.equal(check.items[0].conversionRate, 1);
  }
  assert.equal(capturedOrderChecks[0].partyId, 12);
  assert.equal(capturedOrderChecks[0].carrier, '顺丰');
  assert.equal(capturedOrderChecks[0].customerId, undefined);
  assert.equal(capturedOrderChecks[0].carrierName, undefined);

  assert.equal(capturedOrderChecks[1].partyId, 34);
  assert.equal(capturedOrderChecks[1].supplierId, undefined);

  assert.equal(capturedOrderChecks[2].partyId, 12);
  assert.equal(capturedOrderChecks[2].carrier, '德邦');
});

test('Wave1: action-permissions 与 core-read 路由/权限/历史脱敏严格对齐后端', async () => {
  assert.equal(evaluateToolActionAuthorization(makeActor(), 'finance.backfill_action', { action: 'execute' }).allowed, false);
  assert.equal(MASTER_RESOURCE_PERMS.categories, 'category.view');
  assert.equal(MASTER_RESOURCE_PERMS.carriers, 'carrier.view');
  assert.equal(EXTENDED_RESOURCE_PERMS.price_changes, 'product.view');

  const requestedPaths = [];
  const client = {
    async get(path) {
      requestedPaths.push(path);
      return { items: [] };
    },
  };
  const actor = makeActor();
  await registry.get('master.list').run(client, { resource: 'categories' }, actor);
  assert.deepEqual(requestedPaths, ['/api/categories/flat']);

  // 无 sale.credit.view 时，dashboard_briefing 不得盲发 /api/dashboard/credit-warning；
  // 有 sale.credit.view 返回数据后，收回该权限时历史回放必须拒绝展示
  const noCreditActor = makeActor({ permissions: ['assistant.use', 'dashboard.view'] });
  const pathsNoCredit = [];
  const briefNoCredit = await registry.get('analytics.query').run(
    { async get(p) { pathsNoCredit.push(p); return { ok: true }; } },
    { action: 'dashboard_briefing' },
    noCreditActor,
  );
  assert.ok(!pathsNoCredit.includes('/api/dashboard/credit-warning'));
  assert.equal(briefNoCredit.sections.creditWarning.data, null);

  const briefWithCredit = await registry.get('analytics.query').run(
    { async get() { return { count: 2 }; } },
    { action: 'dashboard_briefing' },
    actor,
  );
  assert.equal(evaluateToolActionAuthorization(actor, 'analytics.query', { action: 'dashboard_briefing' }, briefWithCredit).allowed, true);
  assert.equal(evaluateToolActionAuthorization(noCreditActor, 'analytics.query', { action: 'dashboard_briefing' }, briefWithCredit).allowed, false);

  // 无 print.printer.view 时，print_diagnose 不得盲发 /api/printer-bindings/；
  // 有 bindings 数据时，收回 print.printer.view 必须拒绝历史回放
  const noPrinterActor = makeActor({ permissions: ['assistant.use', 'print.job.view'] });
  const pathsNoPrinter = [];
  const diagNoPrinter = await registry.get('warehouse.ops_query').run(
    { async get(p) { pathsNoPrinter.push(p); return { list: [] }; } },
    { action: 'print_diagnose' },
    noPrinterActor,
  );
  assert.ok(!pathsNoPrinter.some(p => p.startsWith('/api/printer-bindings/')));
  assert.equal(diagNoPrinter.bindings, null);

  const diagWithPrinter = await registry.get('warehouse.ops_query').run(
    { async get() { return { list: [{ id: 1 }] }; } },
    { action: 'print_diagnose' },
    actor,
  );
  assert.equal(evaluateToolActionAuthorization(actor, 'warehouse.ops_query', { action: 'print_diagnose' }, diagWithPrinter).allowed, true);
  assert.equal(evaluateToolActionAuthorization(noPrinterActor, 'warehouse.ops_query', { action: 'print_diagnose' }, diagWithPrinter).allowed, false);
});

test('Wave2: buildModelMessages 在单轮多步超预算时折叠更早步骤的大工具结果，且 estimateMessagesTokens 计入 toolSpecs', () => {
  const bigPayload = JSON.stringify({ rows: 'x'.repeat(24000) });
  const persistedMessages = [
    { seq: 1, role: 'user', content: '查全部库存与历史单据' },
    { seq: 2, role: 'assistant', content: '', toolCalls: [{ id: 'tc1', type: 'function', function: { name: 'erp__search', arguments: '{}' } }] },
    { seq: 3, role: 'tool', toolCallId: 'tc1', toolName: 'erp.search', content: bigPayload },
    { seq: 4, role: 'assistant', content: '', toolCalls: [{ id: 'tc2', type: 'function', function: { name: 'erp__search', arguments: '{}' } }] },
    { seq: 5, role: 'tool', toolCallId: 'tc2', toolName: 'erp.search', content: bigPayload },
    { seq: 6, role: 'assistant', content: '', toolCalls: [{ id: 'tc3', type: 'function', function: { name: 'erp__search', arguments: '{}' } }] },
    { seq: 7, role: 'tool', toolCallId: 'tc3', toolName: 'erp.search', content: bigPayload },
    { seq: 8, role: 'assistant', content: '', toolCalls: [{ id: 'tc4', type: 'function', function: { name: 'erp__search', arguments: '{}' } }] },
    { seq: 9, role: 'tool', toolCallId: 'tc4', toolName: 'erp.search', content: bigPayload },
  ];
  const fakeSpecs = [{ type: 'function', function: { name: 'demo', description: 'y'.repeat(12000) } }];
  assert.ok(
    estimateMessagesTokens([{ role: 'user', content: 'hi' }], fakeSpecs) > estimateMessagesTokens([{ role: 'user', content: 'hi' }]),
    'estimateMessagesTokens 必须计入 toolSpecs 估算开销',
  );
  const built = buildModelMessages({ systemPrompt: 'sys', persistedMessages, summaryThroughSeq: 0, toolSpecs: fakeSpecs });
  const toolMsgs = built.filter(m => m.role === 'tool');
  assert.equal(toolMsgs.length, 4);
  assert.ok(JSON.parse(toolMsgs[0].content).folded === true, '单轮早期步骤的大工具载荷应被折叠');
  assert.ok(JSON.parse(toolMsgs[1].content).folded === true, '单轮早于最近2步的大工具载荷应被折叠');
  assert.equal(toolMsgs[2].content, bigPayload, '最近 2 步工具载荷应保持完整');
  assert.equal(toolMsgs[3].content, bigPayload, '最后一步工具载荷应保持完整');
});

test('Wave2: FlowClient 在外部 signal 中止时立即抛出 AbortError 停止在途回环请求', async () => {
  const ctrl = new AbortController();
  ctrl.abort(new Error('USER_STOPPED'));
  const client = new FlowClient('http://127.0.0.1:1', 'tok', { signal: ctrl.signal });
  await assert.rejects(
    () => client.get('/api/health'),
    err => err?.name === 'AbortError',
  );
});

test('FuncAudit-P0: 小满导出路径与单据跳转路由均指向真实有效端点', async () => {
  const { EXPORT_ALLOWLIST, DOC_ENDPOINT_MAP } = await import('../src/tools/action-permissions.js');
  assert.equal(EXPORT_ALLOWLIST.inventory_stock.path, '/export/stock');
  assert.equal(DOC_ENDPOINT_MAP.procurement_plan.route(42), '/procurement/42');
  assert.equal(DOC_ENDPOINT_MAP.stockcheck.route(42), '/stockcheck');
  assert.equal(DOC_ENDPOINT_MAP.disposal.route(42), '/disposals');
  assert.equal(DOC_ENDPOINT_MAP.warehouse_task.route(42), '/picking-waves');
});

test('Stage2-PR-A: listToolAuditLogs 支持 days 时间窗过滤并排除超期历史明细', async () => {
  const store = createMemorySessionStore();
  await store.recordToolAudit({
    userId: 1, userName: '测试员', toolName: 'erp.search', riskTier: 'R0', status: 'ok', durationMs: 12,
    createdAt: new Date(Date.now() - 40 * 86400 * 1000).toISOString(),
  });
  await store.recordToolAudit({
    userId: 1, userName: '测试员', toolName: 'erp.search', riskTier: 'R0', status: 'ok', durationMs: 15,
  });
  assert.equal((await store.listToolAuditLogs({ days: 7 })).length, 1);
  assert.equal((await store.listToolAuditLogs({ days: 60 })).length, 2);
});

test('Round2-PR1: inventory.inspect(product_stock) 正确累加 summary.reserved 与 reservationQuantity，不再恒报 0 预占', async () => {
  const actor = { id: 1, isSuper: true, permissions: ['*'], warehouseIds: null, unrestrictedWarehouseScope: true };
  const client = {
    async get(p) {
      if (p.startsWith('/api/inventory/query-by-product')) {
        return {
          productId: 10,
          productName: '封箱胶带',
          unit: '卷',
          containers: [
            { warehouseId: 1, remainingQty: 100 },
            { warehouseId: 2, remainingQty: 50 },
          ],
        };
      }
      if (p.includes('warehouseId=1')) {
        return {
          summary: { activeQuantity: 100, reserved: 80, available: 20, expected: 10, atp: 30 },
          list: [{ saleOrderId: 1, reservationQuantity: 80 }],
        };
      }
      return {
        list: [{ saleOrderId: 2, reservationQuantity: 20 }],
      };
    },
  };
  const out = await registry.get('inventory.inspect').run(client, { action: 'product_stock', productId: 10 }, actor);
  assert.equal(out.onHand, 150);
  assert.equal(out.reservedQty, 100);
  assert.equal(out.available, 50);
  assert.equal(out.expectedQty, 10);
  assert.equal(out.atp, 30);
});

test('Round2-PR1: buildModelMessages 跨过 proposalGuide 收集紧随其后的真实 tool 回执，绝不伪造 aborted:true', () => {
  const persistedMessages = [
    { seq: 1, role: 'user', content: '给客户A建销售草稿' },
    { seq: 2, role: 'assistant', content: '', toolCalls: [{ id: 'tc_r2', type: 'function', function: { name: 'sale__create_draft', arguments: '{}' } }] },
    { seq: 3, role: 'assistant', content: '已为您准备好待确认预览', metadata: { proposalGuide: true, proposalIds: ['p1'] } },
    { seq: 4, role: 'tool', toolCallId: 'tc_r2', toolName: 'sale.create_draft', content: JSON.stringify({ ok: true, status: 'succeeded', result: { id: 88, orderNo: 'SO20261204001' } }) },
  ];
  const built = buildModelMessages({ systemPrompt: 'sys', persistedMessages, summaryThroughSeq: 0 });
  const toolMsgs = built.filter(m => m.role === 'tool');
  assert.equal(toolMsgs.length, 1);
  assert.equal(toolMsgs[0].tool_call_id, 'tc_r2');
  const parsed = JSON.parse(toolMsgs[0].content);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.aborted, undefined);
  assert.equal(parsed.result.orderNo, 'SO20261204001');
  // proposalGuide 纯 UI 引导消息不应夹在 tool_calls 和 tool 之间
  assert.equal(built.filter(m => m.role === 'assistant').length, 1);
});

function orderCheckFixture({ failFirst = false } = {}) {
  const require = createRequire(import.meta.url);
  const source = require.resolve('../../backend/src/modules/assistant/order-check.service');
  const ready = Promise.withResolvers(), gate = Promise.withResolvers();
  let reads = 0, now = 1_700_000_000_000;
  const scopes = [];
  async function profile(id, options) {
    scopes.push(Array.from(options.scopeWarehouseIds || []));
    const seq = ++reads;
    assert.equal(options.skipLastOrder, true);
    assert.equal(options.skipReturnSummary, true);
    if (seq === 1) {
      ready.resolve();
      await gate.promise;
      if (failFirst) throw Error('模拟档案失败');
    }
    return { notes: seq === 1 ? [{ id, content: '合成旧备注', structuredValue: { avoidCarrier: '合成快递' } }] : [] };
  }
  const helper = require.resolve('../../backend/src/utils/cachedRead');
  const cacheModule = { exports: {} };
  runInNewContext(readFileSync(helper, 'utf8'), { module: cacheModule, Date: { now: () => now } }, { filename: helper });
  const mod = { exports: {} };
  runInNewContext(readFileSync(source, 'utf8'), {
    module: mod,
    process: { env: { NODE_ENV: 'cache-fixture' } },
    require(name) {
      if (name === '../../utils/cachedRead') return cacheModule.exports;
      if (name === '../../config/db') return { pool: {} };
      if (name === '../reports/reports.profile') return { getCustomerProfile: profile, getSupplierProfile: profile };
      if (name === './shared-text') return require('../../backend/src/modules/assistant/shared-text');
      if (name === './order-habit-rules') return require('../../backend/src/modules/assistant/order-habit-rules');
      if (name === './order-check-history') return { loadComparableHistory: () => { throw Error('空行不得读取历史'); } };
      throw Error('未声明的依赖 ' + name);
    },
  }, { filename: source });
  const run = (orderType = 'sale', partyId = 62, actor = {}) => mod.exports.checkOrderAgainstHabits(
    { orderType, partyId, carrier: '合成快递' }, makeActor({ warehouseIds: [6, 7], ...actor }),
  );
  return { run, scopes, ready: ready.promise, release: gate.resolve, reads: () => reads, advance: ms => { now += ms }, invalidate: mod.exports.invalidateOrderCheckCache };
}

for (const [kind, type] of [['customer', 'sale'], ['supplier', 'purchase']]) {
  test('往来习惯停用后原查询不能覆盖或继续复用，新查询按仓库与单据类型隔离 ' + kind, async () => {
    for (const failFirst of [false, true]) {
      const f = orderCheckFixture({ failFirst });
      const first = f.run(type);
      await f.ready;
      const other = type === 'sale' ? 'purchase' : 'sale';
      await f.run(other);
      await f.run(type, 621);
      f.invalidate(kind, 62);
      const renewed = f.run(type);
      await new Promise(resolve => setImmediate(resolve));
      const refreshed = f.reads();
      f.release();
      if (failFirst) await assert.rejects(first, /模拟档案失败/);
      else assert.equal((await first).notes.length, 1);
      assert.equal(refreshed, 4);
      assert.equal((await renewed).notes.length, 0);
      const warm = await f.run(type, 62, { warehouseIds: [7, 6] });
      assert.equal(warm.notes.length, 0);
      assert.equal(warm.alerts.length, 0);
      await f.run(other);
      await f.run(type, 621);
      assert.equal(f.reads(), 4);
      await f.run(type, 62, { warehouseIds: [7] });
      assert.equal(f.reads(), 5);
      f.invalidate(kind);
      await f.run(type, 62, { warehouseIds: [7] });
      await f.run(type, 621);
      await f.run(other);
      assert.equal(f.reads(), 7);
    }
  });
}

test('档案合并冷读前先检查权限，失败后能重试，缓存过期不复用未完成的旧请求', async () => {
  const f = orderCheckFixture({ failFirst: true });
  const first = f.run();
  await f.ready;
  const same = f.run('sale', 62, { warehouseIds: [7, 6] });
  const revoked = f.run('sale', 62, { permissions: ['sale.order.view'] });
  await new Promise(resolve => setImmediate(resolve));
  f.release();
  const outcomes = await Promise.allSettled([first, same, revoked]);
  assert.deepEqual(outcomes.map(x => x.status), ['rejected', 'rejected', 'fulfilled']);
  assert.equal(outcomes[2].value.notes.length, 0);
  assert.equal(f.reads(), 1);
  await f.run();
  assert.equal(f.reads(), 2);

  const g = orderCheckFixture();
  const old = g.run();
  await g.ready;
  g.advance(60_000);
  const latest = g.run();
  await new Promise(resolve => setImmediate(resolve));
  g.release();
  assert.equal((await old).notes.length, 1);
  assert.equal((await latest).notes.length, 0);
  assert.equal((await g.run()).notes.length, 0);
  assert.equal(g.reads(), 2);
});

test('读档案的仓库范围在生成缓存键时确定，不随之后的调用参数变化', async () => {
  const f = orderCheckFixture();
  const warehouseIds = [6];
  const pending = f.run('sale', 62, { warehouseIds });
  warehouseIds.push(7);
  await f.ready;
  f.release();
  await pending;
  assert.deepEqual(f.scopes, [[6]]);
  await f.run('sale', 62, { warehouseIds: [6] });
  assert.equal(f.reads(), 1);
  await f.run('sale', 62, { warehouseIds });
  assert.equal(f.reads(), 2);
});

const stockActor = makeActor({ permissions: ['assistant.use', 'inventory.view'], warehouseIds: [1, 2] });
const stockArgs = { action: 'product_stock', productId: 10 };
const queryStock = (client, args = stockArgs) => registry.get('inventory.inspect').run(client, args, stockActor);
function stockClient(readReservations) {
  return {
    async get(url) {
      if (url.startsWith('/api/assistant/context')) return { memoryItems: [], experienceItems: [] };
      const warehouseId = Number(new URL(url, 'http://fixture.invalid').searchParams.get('warehouseId'));
      if (url.startsWith('/api/inventory/query-by-product?')) {
        const containers = [{ warehouseId: 1, remainingQty: 100 }, { warehouseId: 2, remainingQty: 50 }];
        return { productId: 10, containers: containers.filter(row => !warehouseId || row.warehouseId === warehouseId) };
      }
      assert.ok(url.startsWith('/api/inventory/reservations?'));
      return readReservations(warehouseId);
    },
  };
}

test('查预占失败不把该仓当零预占，权限错误优先且不带回部分仓的明细', async () => {
  for (const warehouseId of [undefined, 2]) {
    for (const status of [403, 503]) {
      const code = status === 403 ? 'WAREHOUSE_SCOPE_DENIED' : 'SERVICE_UNAVAILABLE';
      const client = stockClient(id => {
        if (id === 1) return { summary: { reserved: 80, expected: 0, atp: 20 }, list: [{ orderNo: '其他仓合成单' }] };
        throw Object.assign(new Error('上游含合成单号'), { status, code, data: { customerName: '上游合成名称' } });
      });
      await assert.rejects(queryStock(client, { ...stockArgs, warehouseId }), error => {
        assert.equal(error.status, status);
        assert.equal(error.code, code);
        assert.equal(error.data, undefined);
        assert.doesNotMatch(error.message, /合成/);
        return true;
      });
    }
  }
  const both = stockClient(id => { throw Object.assign(new Error('模拟故障'), { status: id === 1 ? 503 : 403 }); });
  await assert.rejects(queryStock(both), err => err.status === 403);
});

test('查预占区分完整旧明细、合法零与缺失汇总，混合返回明确 ATP 覆盖仓库', async () => {
  const empty = await queryStock(stockClient(id => ({ summary: { reserved: 0, expected: 0, atp: id === 1 ? 100 : 50 }, list: [] })));
  assert.deepEqual([empty.reservedQty, empty.available, empty.atp], [0, 150, 150]);
  const legacy = await queryStock(stockClient(id => id === 1 ? [] : { list: [{ quantity: '0.25' }] }));
  assert.deepEqual([legacy.reservedQty, legacy.available, legacy.atp], [0.25, 149.75, undefined]);
  const mixed = await queryStock(stockClient(id => id === 1
    ? { summary: { reserved: 80, expected: 10, atp: 30 }, list: [] }
    : { list: [{ reservationQuantity: 20 }] }));
  assert.deepEqual([mixed.reservedQty, mixed.available, mixed.expectedQty, mixed.atp], [100, 50, 10, 30]);
  assert.deepEqual(mixed.atpWarehouseIds, [1]);
  assert.match(mixed.basis, /仅.*汇总/);
  for (const invalid of [
    null, undefined, {}, { summary: { reserved: '' }, list: [] }, { summary: {}, list: [] },
    { summary: { reserved: null }, list: [] }, { summary: { reserved: false }, list: [] },
    { summary: { reserved: '非法' } }, { list: [{}] }, { list: [], pagination: { page: 1, pageSize: 20, total: 1 } },
    { productId: 11, warehouseId: 2, summary: { reserved: 0 } },
    { productId: 10, warehouseId: 1, summary: { reserved: 0 } },
  ]) {
    await assert.rejects(queryStock(stockClient(() => invalid), { ...stockArgs, warehouseId: 2 }),
      error => error.code === 'INVENTORY_RESERVATIONS_INCOMPLETE');
  }
});

test('查预占以授权后的汇总为准，空容器和有在途无现存的商品保持原口径', async () => {
  const client = { async get(url) {
    if (url.startsWith('/api/inventory/query-by-product?')) return [];
    return { productId: 10, warehouseId: 2, summary: { reserved: 3, expected: 5, atp: 2 }, list: [], pagination: { total: 0 } };
  } };
  const current = await queryStock(client, { ...stockArgs, warehouseId: 2 });
  assert.deepEqual([current.onHand, current.reservedQty, current.available, current.expectedQty, current.atp], [0, 3, 0, 5, 2]);
  const empty = await queryStock(client);
  assert.deepEqual([empty.onHand, empty.available, empty.warehouseIds], [0, 0, []]);
});

test('仓库预占不完整时写失败审计且不缓存错误值，同一轮可重新核查', async () => {
  const { createAgentRuntime } = await import('../src/runtime.js');
  const store = createMemorySessionStore();
  let attempts = 0, step = 0;
  const client = stockClient(id => {
    if (id === 2 && ++attempts === 1) throw Object.assign(new Error('模拟服务故障'), { status: 503 });
    const available = id === 1 ? 20 : 30;
    return { summary: { reserved: id === 1 ? 80 : 20, expected: 0, atp: available }, list: [] };
  });
  const llmCall = async ({ messages }) => {
    step++;
    const tool = messages.findLast(m => m.role === 'tool');
    if (step === 2) {
      assert.equal(JSON.parse(tool.content).ok, false);
      assert.doesNotMatch(tool.content, /onHand|reservedQty|available|atp|remainingQty/);
    }
    if (step < 3) return { content: '', toolCalls: [
      { id: 'stock-' + step, type: 'function', function: { name: 'inventory__inspect', arguments: JSON.stringify(stockArgs) } },
    ] };
    const result = JSON.parse(tool.content);
    assert.equal(result.ok, true);
    assert.deepEqual([result.data.reservedQty, result.data.available, result.data.atp], [100, 50, 50]);
    return { content: '已重新核实库存。', toolCalls: [] };
  };
  const runtime = createAgentRuntime({ store, llmCall, fastLlmCall: async () => ({ content: '核查库存' }) });
  await runtime.dispatch({ method: 'POST', pathname: '/chat', body: { message: '核实商品库存' }, actor: stockActor, client });
  assert.equal(attempts, 2);
  const logs = await store.listToolAuditLogs({ userId: stockActor.id, toolName: 'inventory.inspect' });
  assert.deepEqual(logs.map(log => log.status).sort(), ['error', 'ok']);
});

test('库存来源读取不能把缺失响应当成空仓，也不应漏掉无法核实的仓', async () => {
  for (const data of [
    null, {}, { containers: [{ warehouseId: 1 }] },
    { containers: [{ warehouseId: 1, remainingQty: 8 }, { remainingQty: 6 }] },
  ]) {
    const client = { async get(url) {
      return url.startsWith('/api/inventory/query-by-product?') ? data : { summary: { reserved: 0 } };
    } };
    await assert.rejects(queryStock(client), error => error.code === 'INVENTORY_RESERVATIONS_INCOMPLETE');
  }
  const failure = Object.assign(new Error('合成异常'), { status: 403, data: { name: '合成记录' } });
  const client = { get(url) {
    if (url.startsWith('/api/inventory/query-by-product?')) return { containers: [{ warehouseId: 1, remainingQty: 8 }] };
    throw failure;
  } };
  await assert.rejects(queryStock(client), err => err.status === 403 && err.code === 'PERMISSION_DENIED' && err.data === undefined);
  const stopped = Object.assign(new Error('请求已取消'), { name: 'AbortError' });
  await assert.rejects(queryStock(stockClient(() => { throw stopped })), err => err === stopped);
});
