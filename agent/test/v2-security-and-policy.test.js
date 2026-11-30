import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { registry, getTool } from '../src/tools.js';
import { createMemorySessionStore } from '../src/store.js';
import { createAgentRuntime } from '../src/runtime.js';
import { createR2Proposal, approveProposal, recoverProposal, rejectProposal, verifyResponseGrounding } from '../src/policy.js';
import { validateQty, validateMoneyCents, calculatePrecise, amountCents } from '../src/guards.js';
import { FlowError } from '../src/flow.js';

const SUPER_ACTOR = {
  id: 1, username: 'admin', realName: '管理员', roleId: 1, roleName: '超级管理员',
  permissions: [], warehouseIds: null, unrestrictedWarehouseScope: true, isSuper: true,
};

const LIMITED_ACTOR = {
  id: 9, username: 'sales_a', realName: '销售甲', roleId: 3, roleName: '销售员',
  permissions: ['assistant.use', 'dashboard.view', 'sale.order.view', 'sale.order.create', 'inventory.view', 'customer.view', 'product.view', 'price.list.view'],
  warehouseIds: [2], unrestrictedWarehouseScope: false, isSuper: false,
};

test('工具注册表按 live RBAC 严格过滤 Tier-1 与 discover 解锁的 Tier-2 工具，且包含 R3 禁区清单', () => {
  const limitedCore = registry.getActiveToolSpecs(LIMITED_ACTOR, []).names;
  assert.ok(limitedCore.includes('erp.search'));
  assert.ok(limitedCore.includes('inventory.inspect'));
  assert.equal(limitedCore.includes('approvals.query'), false);
  assert.equal(limitedCore.includes('knowledge.search'), false);

  const discovered = registry.discover(LIMITED_ACTOR, { query: '销售 采购 退款 补录' });
  const names = discovered.map(d => d.name);
  assert.ok(names.includes('sale.create_draft'));
  assert.equal(names.includes('purchase.create_draft'), false);
  assert.equal(names.includes('refunds.execute'), false);
  assert.equal(names.includes('finance.backfill_action'), false);

  const caps = registry.getCapabilitiesForActor(LIMITED_ACTOR);
  assert.ok(caps.forbidden.length >= 5, '必须显式声明 R3 禁止清单');
  assert.ok(caps.totalCount > caps.allowedCount);
});

test('精度守卫拒绝超两位小数，精确计算器基于整数分无浮点误差', () => {
  assert.equal(validateQty(2.5, { allowDecimal: true }), null);
  assert.equal(validateQty(2.555, { allowDecimal: true })?.code, 'QTY_DECIMALS_EXCEEDED');
  assert.equal(validateQty(1.5, { allowDecimal: false })?.code, 'QTY_INTEGER_REQUIRED');
  assert.equal(validateMoneyCents(19.999)?.code, 'AMOUNT_DECIMALS_EXCEEDED');
  assert.equal(amountCents('0.1', '3'), 30);

  const lineRes = calculatePrecise({
    operation: 'line_totals',
    items: [
      { label: '铰链', qty: 3, unitPrice: 19.99 },
      { label: '导轨', qty: 2, unitPrice: 45.5 },
    ],
  });
  assert.equal(lineRes.totalCents, 15097);
  assert.equal(lineRes.totalYuan, '150.97');

  const diff = calculatePrecise({ operation: 'diff_cents', values: [100.1, 0.2] });
  assert.equal(diff.yuan, '99.90');
});

test('会话与提案严格按 user_id 隔离，彻底根除跨用户串话与越权确认', async () => {
  const store = createMemorySessionStore();
  const sA = await store.createSession({ userId: 1, title: '管理员财务核查' });
  await store.appendMessage(sA.id, 1, { role: 'user', content: '机密财务数据' });

  assert.equal(await store.getSession(sA.id, 9), null);
  assert.deepEqual(await store.listMessages(sA.id, 9), []);
  await assert.rejects(() => store.appendMessage(sA.id, 9, { role: 'user', content: '越权追加' }), { code: 'SESSION_NOT_FOUND' });

  const runtime = createAgentRuntime({ store });
  await assert.rejects(
    () => runtime.dispatch({ method: 'GET', pathname: `/sessions/${sA.id}`, actor: LIMITED_ACTOR, client: {} }),
    { code: 'SESSION_NOT_FOUND' },
  );
});

test('R2 写入提案完整生命周期：预检→数据漂移自动刷新→乐观锁冲突→稳定 X-Request-Key 执行→回查验证', async () => {
  const store = createMemorySessionStore();
  const session = await store.createSession({ userId: LIMITED_ACTOR.id });
  let currentPrice = 10;
  let postCalls = [];

  const mockClient = {
    async get(path) {
      if (path === '/api/customers/18') return { id: 18, name: '华东客户A' };
      if (path.startsWith('/api/warehouses/')) return [{ id: 2, name: '二仓' }, { id: 3, name: '三仓' }];
      if (path === '/api/products/101') return { id: 101, name: '缓冲铰链', code: 'P101', spec: '直弯', unit: '个', allowDecimalQty: false, salePrice: currentPrice };
      if (path.startsWith('/api/price-lists/customer-price')) return { price: currentPrice, sourceLabel: '客户协议价' };
      if (path === '/api/sale/888') return { id: 888, orderNo: 'SL20261130088', status: 1, totalAmount: 240 };
      throw new Error(`unexpected GET ${path}`);
    },
    async post(path, body, opts = {}) {
      if (path === '/api/assistant/order-check') return { alerts: [] };
      if (path === '/api/sale/') {
        postCalls.push({ body, requestKey: opts.requestKey });
        return { id: 888, orderNo: 'SL20261130088' };
      }
      throw new Error(`unexpected POST ${path}`);
    },
  };

  const saleTool = registry.get('sale.create_draft');

  // 1) 超出授权仓库范围（三仓 id=3）在 preflight 即被拦截
  await assert.rejects(
    () => createR2Proposal({
      store, client: mockClient, actor: LIMITED_ACTOR, sessionId: session.id, tool: saleTool,
      args: { customerId: 18, warehouseId: 3, items: [{ productId: 101, qty: 20 }] },
    }),
    { code: 'WAREHOUSE_SCOPE_DENIED' },
  );

  // 2) 合法仓库（二仓 id=2）生成待确认提案
  const proposal = await createR2Proposal({
    store, client: mockClient, actor: LIMITED_ACTOR, sessionId: session.id, tool: saleTool,
    args: { customerId: 18, warehouseId: 2, items: [{ productId: 101, qty: 20 }] },
  });
  assert.equal(proposal.status, 'pending_confirm');
  assert.equal(proposal.revision, 1);
  assert.equal(proposal.preview.totalCents, 20000);

  // 3) 版本号不匹配被 409 拒绝
  await assert.rejects(
    () => approveProposal({ store, client: mockClient, actor: LIMITED_ACTOR, proposalId: proposal.id, revision: 99, registry }),
    { code: 'PREVIEW_REVISION_CONFLICT' },
  );

  // 4) 提交前客户单价涨到 12 元 → 新鲜度校验拒绝盲目提交，自动刷新为 v2 预览
  currentPrice = 12;
  const refreshed = await approveProposal({ store, client: mockClient, actor: LIMITED_ACTOR, proposalId: proposal.id, revision: 1, registry });
  assert.equal(refreshed.status, 'refreshed');
  assert.equal(refreshed.proposal.revision, 2);
  assert.equal(refreshed.proposal.preview.totalCents, 24000);
  assert.equal(postCalls.length, 0, '价格漂移时绝不可向 ERP 提交写入');

  // 5) 核对 v2 后确认执行 → 带稳定 requestKey 提交并回查核验
  const approved = await approveProposal({ store, client: mockClient, actor: LIMITED_ACTOR, proposalId: proposal.id, revision: 2, registry });
  assert.equal(approved.status, 'succeeded');
  assert.equal(postCalls.length, 1);
  assert.equal(postCalls[0].requestKey, proposal.requestKey);
  assert.equal(approved.proposal.verification.orderNo, 'SL20261130088');

  // 6) 幂等二次确认不重复 POST
  const replay = await approveProposal({ store, client: mockClient, actor: LIMITED_ACTOR, proposalId: proposal.id, revision: 2, registry });
  assert.equal(replay.alreadyDone, true);
  assert.equal(postCalls.length, 1);
});

test('断网/5xx 进入 result_unknown 后通过原 requestKey 查询回执恢复，不换键重提交', async () => {
  const store = createMemorySessionStore();
  const session = await store.createSession({ userId: SUPER_ACTOR.id });
  const saleTool = registry.get('sale.create_draft');
  let seenRecoveryKey = null;

  const client = {
    async get(path) {
      if (path === '/api/customers/18') return { id: 18, name: '华东客户A' };
      if (path.startsWith('/api/warehouses/')) return [{ id: 1, name: '主仓' }];
      if (path === '/api/products/101') return { id: 101, name: '铰链', salePrice: 10, allowDecimalQty: false };
      if (path.startsWith('/api/price-lists/customer-price')) return { price: 10 };
      if (path === '/api/sale/901') return { id: 901, orderNo: 'SL20261130901', status: 1 };
      throw new Error(`unexpected GET ${path}`);
    },
    async post(path) {
      if (path === '/api/assistant/order-check') return { alerts: [] };
      if (path === '/api/sale/') throw new FlowError('unknown', { status: 504, message: '网关超时，结果未知' });
      throw new Error(`unexpected POST ${path}`);
    },
    async requestStatus(requestKey, action) {
      seenRecoveryKey = { requestKey, action };
      return { status: 'success', resourceId: 901, data: { id: 901, orderNo: 'SL20261130901' } };
    },
  };

  const proposal = await createR2Proposal({
    store, client, actor: SUPER_ACTOR, sessionId: session.id, tool: saleTool,
    args: { customerId: 18, warehouseId: 1, items: [{ productId: 101, qty: 5 }] },
  });

  const first = await approveProposal({ store, client, actor: SUPER_ACTOR, proposalId: proposal.id, revision: 1, registry });
  assert.equal(first.status, 'result_unknown');

  const recovered = await recoverProposal({ store, client, actor: SUPER_ACTOR, proposalId: proposal.id, registry });
  assert.equal(recovered.status, 'succeeded');
  assert.equal(recovered.recovered, true);
  assert.deepEqual(seenRecoveryKey, { requestKey: proposal.requestKey, action: 'sale.create' });
  assert.equal(recovered.proposal.verification.orderNo, 'SL20261130901');
});

test('取消待确认提案无自死锁（回归旧 cancelDraftTask 锁冲突 Bug）', async () => {
  const store = createMemorySessionStore();
  const session = await store.createSession({ userId: SUPER_ACTOR.id });
  const proposal = await store.createProposal({
    sessionId: session.id, userId: SUPER_ACTOR.id, toolName: 'sale.create_draft',
    args: {}, preview: { title: '测试草稿' }, preflightHash: 'a'.repeat(64),
    expiresAt: new Date(Date.now() + 60000),
  });
  const rejected = await rejectProposal({ store, actor: SUPER_ACTOR, proposalId: proposal.id, reason: '暂不下单' });
  assert.equal(rejected.status, 'rejected');
});

test('写操作宣称守卫与兼容契约句柄均生效，且代码未硬编码模型名', () => {
  const blocked = verifyResponseGrounding({ content: '我已经帮你创建了销售单 SL20261130001。', hasSucceededWrite: false });
  assert.equal(blocked.ok, false);
  const allowed = verifyResponseGrounding({ content: '我已经帮你创建了销售单 SL20261130001。', hasSucceededWrite: true });
  assert.equal(allowed.ok, true);

  assert.equal(typeof getTool('sale.create_draft').run, 'function');
  assert.equal(typeof getTool('payments.receipt_suggest').settle, 'function');

  const llmSrc = readFileSync(join(process.cwd(), 'src/llm.js'), 'utf8');
  const cfgSrc = readFileSync(join(process.cwd(), 'src/config.js'), 'utf8');
  for (const forbidden of ['deepseek-chat', 'deepseek-reasoner', 'deepseek-v4', 'gpt-4o', 'claude-3']) {
    assert.equal(llmSrc.toLowerCase().includes(forbidden), false, `llm.js 不应硬编码模型名 ${forbidden}`);
    assert.equal(cfgSrc.toLowerCase().includes(forbidden), false, `config.js 不应硬编码模型名 ${forbidden}`);
  }
});

test('并发双击确认在途提案（executing < 30s）返回 409 PROPOSAL_IN_PROGRESS，绝不抢跑恢复误判为 failed', async () => {
  const store = createMemorySessionStore();
  const session = await store.createSession({ userId: SUPER_ACTOR.id });
  const saleTool = registry.get('sale.create_draft');
  let postCount = 0;
  let releaseFirstPost;
  const firstPostStarted = new Promise(r => { releaseFirstPost = r; });
  let finishFirstPost;
  const firstPostGate = new Promise(r => { finishFirstPost = r; });

  const client = {
    async get(path) {
      if (path.startsWith('/api/customers/')) return { id: 18, name: '远山装饰' };
      if (path.startsWith('/api/warehouses/')) return [{ id: 1, name: '主仓' }];
      if (path.startsWith('/api/products/101')) return { id: 101, code: 'P101', name: '缓冲铰链', unit: '个', salePrice: 12.5 };
      if (path.startsWith('/api/price-lists/')) return { price: 12.5 };
      if (path === '/api/sale/955') return { id: 955, orderNo: 'SL20261130955', status: 1 };
      throw new Error(`unexpected GET ${path}`);
    },
    async post(path) {
      if (path === '/api/assistant/order-check') return { alerts: [] };
      if (path === '/api/sale/') {
        postCount += 1;
        releaseFirstPost();
        await firstPostGate;
        return { id: 955, orderNo: 'SL20261130955' };
      }
      throw new Error(`unexpected POST ${path}`);
    },
    async requestStatus() {
      throw new Error('在途保护窗口内绝不应抢跑调用 requestStatus');
    },
  };

  const proposal = await createR2Proposal({
    store, client, actor: SUPER_ACTOR, sessionId: session.id, tool: saleTool,
    args: { customerId: 18, warehouseId: 1, items: [{ productId: 101, qty: 10 }] },
  });

  const p1 = approveProposal({ store, client, actor: SUPER_ACTOR, proposalId: proposal.id, revision: 1, registry });
  await firstPostStarted;

  // 在第一次 POST /api/sale/ 尚未返回时发起第二次并发确认：必须 409 PROPOSAL_IN_PROGRESS
  await assert.rejects(
    () => approveProposal({ store, client, actor: SUPER_ACTOR, proposalId: proposal.id, revision: 1, registry }),
    err => err.status === 409 && err.code === 'PROPOSAL_IN_PROGRESS',
  );

  // 放行第一次写入，最终状态必须干净落为 succeeded 且只写一次
  finishFirstPost();
  const done = await p1;
  assert.equal(done.status, 'succeeded');
  assert.equal(postCount, 1);
});
