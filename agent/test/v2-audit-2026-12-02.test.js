// F01, F02, F03, F04, F05, F07, F10, F12 专项回归测试（对应 docs/system-audit-2026-12-02.md）
import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentRuntime } from '../src/runtime.js';
import { createMemorySessionStore } from '../src/store.js';
import { registry } from '../src/tools.js';
import { createR2Proposal, approveProposal } from '../src/policy.js';

function makeActor(overrides = {}) {
  return {
    id: 42,
    username: 'auditor',
    realName: '复核专员',
    roleId: 2,
    roleName: '业务员',
    companyId: 1,
    permissions: [
      'assistant.use',
      'sale.order.view',
      'sale.order.create',
      'sale.order.reserve',
      'price.list.view',
      'return.order.view',
      'return.order.create',
      'finance.period.backfill',
      'finance.period.backfill.approve',
      'accounting.ledger.view',
      'warehouse.view',
    ],
    warehouseIds: [1, 2],
    unrestrictedWarehouseScope: false,
    isSuper: false,
    ...overrides,
  };
}

// ─── F01 ──────────────────────────────────────────────────────────────────────
test('F01: 撤回权限或移除原仓后，会话详情、取消提案响应与后续模型输入得出一致脱敏结论并保留状态痕迹', async () => {
  const store = createMemorySessionStore();
  let capturedModelMessages = null;
  const llmCall = async ({ messages }) => {
    capturedModelMessages = messages;
    return { content: '已收到，请告知当前有权限的新任务。', toolCalls: [], usage: { inputTokens: 10, outputTokens: 5 } };
  };
  const rt = createAgentRuntime({ store, toolRegistry: registry, llmCall });
  const initialActor = makeActor({ warehouseIds: [1, 2] });

  const session = await store.createSession({ userId: initialActor.id, title: '销售跟进' });
  await store.appendMessage(session.id, initialActor.id, { role: 'user', content: '帮我看一下仓2的销售单并建草稿' });
  const stepMsg = await store.appendMessage(session.id, initialActor.id, {
    role: 'assistant',
    content: '',
    reasoningContent: '先查仓2销售单 SO-SECRET-2026，客户保密大客户A，金额 ¥99999.00',
    toolCalls: [{
      id: 'tc-read-1',
      type: 'function',
      function: { name: 'orders__query', arguments: JSON.stringify({ orderType: 'sale', warehouseId: 2 }) },
    }, {
      id: 'tc-write-1',
      type: 'function',
      function: { name: 'sale__create_draft', arguments: JSON.stringify({ customerId: 9, warehouseId: 2, items: [{ productId: 1, qty: 2 }] }) },
    }],
  });
  await store.appendMessage(session.id, initialActor.id, {
    role: 'tool',
    toolCallId: 'tc-read-1',
    toolName: 'orders.query',
    content: JSON.stringify({ ok: true, data: { orderType: 'sale', list: [{ orderNo: 'SO-SECRET-2026', warehouseId: 2, customerName: '保密大客户A', totalAmount: 99999 }] } }),
  });
  await store.appendMessage(session.id, initialActor.id, {
    role: 'assistant',
    content: '已为您查到仓2销售单 SO-SECRET-2026（客户：保密大客户A，金额 ¥99,999.00），并准备好新建销售草稿。',
    reasoningContent: '内部推理包含保密大客户A',
    uiBlocks: [{ type: 'entity_links', items: [{ label: '打开销售单', route: '/sale/1', permission: 'sale.order.view' }] }],
  });
  await store.updateSession(session.id, initialActor.id, {
    summaryText: '【历史摘要】员工查询了仓2销售单 SO-SECRET-2026，客户保密大客户A，总额 99999 元。',
    summaryThroughSeq: 3,
  });

  const prop = await store.createProposal({
    sessionId: session.id,
    messageId: stepMsg.id,
    toolCallId: 'tc-write-1',
    userId: initialActor.id,
    toolName: 'sale.create_draft',
    riskTier: 'R2',
    args: { customerId: 9, warehouseId: 2, items: [{ productId: 1, qty: 2 }] },
    preview: { title: '新建销售草稿 · 保密大客户A', summaryFields: [{ label: '客户', value: '保密大客户A' }], table: { columns: [], rows: [{ customer: '保密大客户A' }] } },
    preflightHash: 'hash-1',
    warehouseIdsSnapshot: [2],
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
  });

  // 场景 A：移除仓库 2（保留仓库 1 和销售权限）
  const narrowedActor = makeActor({ warehouseIds: [1] });
  const detailA = await rt.dispatch({ method: 'GET', pathname: `/sessions/${session.id}`, actor: narrowedActor, client: { get: async () => [] } });
  assert.equal(detailA.session.summaryText, null, '移除原仓后旧摘要必须脱敏');
  assert.equal(detailA.session.summaryRedacted, true);
  assert.equal(detailA.proposals[0].redacted, true);
  assert.equal(detailA.proposals[0].status, 'pending_confirm', '保留必要操作状态');
  assert.ok(!JSON.stringify(detailA).includes('保密大客户A'), '会话详情任何字段（含正文、推理、表格、摘要、提案）均不得泄露原仓明细');
  assert.ok(!JSON.stringify(detailA).includes('SO-SECRET-2026'));

  // 取消提案响应也必须走同一脱敏规则且保留状态与审计痕迹
  const rejectRes = await rt.dispatch({
    method: 'POST',
    pathname: `/proposals/${prop.id}/reject`,
    body: { reason: '换岗取消', resume: false },
    actor: narrowedActor,
    client: { get: async () => [] },
  });
  assert.equal(rejectRes.status, 'rejected');
  assert.equal(rejectRes.proposal.redacted, true);
  assert.ok(!JSON.stringify(rejectRes.proposal).includes('保密大客户A'), '取消提案响应不得返回原敏感预览');
  const audits = await store.listToolAuditLogs({ sessionId: session.id });
  assert.ok(audits.some(a => a.proposalId === prop.id && a.status === 'rejected'), '保留拒绝审计痕迹');

  // 后续继续同一旧会话时，模型输入（含 systemPrompt 摘要和历史消息）同样不得包含旧业务明细
  await rt.dispatch({
    method: 'POST',
    pathname: `/sessions/${session.id}/turns`,
    body: { message: '继续帮我查一下今天的工作' },
    actor: narrowedActor,
    client: { get: async () => ({ items: [] }) },
  });
  assert.ok(Array.isArray(capturedModelMessages) && capturedModelMessages.length >= 2);
  const serializedInput = JSON.stringify(capturedModelMessages);
  assert.ok(!serializedInput.includes('保密大客户A'), '续聊模型输入不得泄露原仓客户名');
  assert.ok(!serializedInput.includes('SO-SECRET-2026'), '续聊模型输入不得泄露原仓单号');
  assert.ok(!serializedInput.includes('99999'), '续聊模型输入不得泄露原仓金额');

  // 场景 B：撤销业务权限（保留仓 1、2 但撤销 sale.order.view 与 sale.order.create）
  const revokedPermActor = makeActor({
    warehouseIds: [1, 2],
    permissions: ['assistant.use', 'warehouse.view'],
  });
  const detailB = await rt.dispatch({ method: 'GET', pathname: `/sessions/${session.id}`, actor: revokedPermActor, client: { get: async () => [] } });
  assert.equal(detailB.session.summaryText, null);
  assert.equal(detailB.proposals[0].redacted, true);
  assert.ok(!JSON.stringify(detailB).includes('保密大客户A'));
});

// ─── F02 ──────────────────────────────────────────────────────────────────────
test('F02: 默认占库按部分可用、多行混合缺货、全部缺货及禁止部分占库严格对齐确认卡与提交体', async () => {
  const tool = registry.get('sale.reserve');
  const makeClient = sim => ({
    async get(path) {
      if (path === '/api/sale/10') return { id: 10, orderNo: 'SO-F02', customerName: '测试客户', warehouseId: 1, status: 1 };
      if (path === '/api/sale/10/reserve-preview') return sim;
      if (path.startsWith('/api/warehouses/')) return [{ id: 1, name: '主仓' }];
      return {};
    },
  });

  // 1) 单行部分可用：待占 10、可用 4 → 确认卡显示拟占 4、缺口 6，且提交体显式传 items=[{id:101, warehouseId:1, qty:4}]
  const partialRes = await tool.preflight(makeClient({
    reserveFingerprint: 'fp-1',
    reservationEventId: 12,
    items: [{
      itemId: 101, productId: 501, productName: '标准件A', allowDecimalQty: false,
      remainToReserve: 10, currentWarehouseId: 1, currentWarehouseName: '主仓',
      warehouses: [{ warehouseId: 1, warehouseName: '主仓', available: 4 }],
    }],
  }), { saleOrderId: 10 });
  assert.equal(partialRes.preview.table.rows[0].reserveQty, 4);
  assert.equal(partialRes.preview.table.rows[0].shortageQty, 6);
  assert.deepEqual(partialRes.payload.items, [{ id: 101, warehouseId: 1, warehouseName: '主仓', qty: 4 }]);

  // 2) 多行混合缺货：行1 满额、行2 部分、行3 为0 → 提交体仅包含行1(5)与行2(3)，不包含0可用行3
  const mixedRes = await tool.preflight(makeClient({
    reserveFingerprint: 'fp-2',
    reservationEventId: 13,
    items: [
      { itemId: 201, productId: 1, productName: '商品1', remainToReserve: 5, currentWarehouseId: 1, warehouses: [{ warehouseId: 1, available: 8 }] },
      { itemId: 202, productId: 2, productName: '商品2', remainToReserve: 6, currentWarehouseId: 1, warehouses: [{ warehouseId: 1, available: 3 }] },
      { itemId: 203, productId: 3, productName: '商品3', remainToReserve: 4, currentWarehouseId: 1, warehouses: [{ warehouseId: 1, available: 0 }] },
    ],
  }), { saleOrderId: 10 });
  assert.equal(mixedRes.preview.table.rows.length, 3);
  assert.deepEqual(mixedRes.payload.items, [
    { id: 201, warehouseId: 1, warehouseName: '主仓', qty: 5 },
    { id: 202, warehouseId: 1, warehouseName: '主仓', qty: 3 },
  ]);

  // 3) 全部缺货 → 生成确认卡前即报错阻止提交
  await assert.rejects(
    () => tool.preflight(makeClient({
      reserveFingerprint: 'fp-3',
      items: [{ itemId: 301, productId: 1, productName: '缺货商品', remainToReserve: 5, currentWarehouseId: 1, warehouses: [{ warehouseId: 1, available: 0 }] }],
    }), { saleOrderId: 10 }),
    err => err.code === 'STOCK_SHORTAGE' && err.status === 409,
  );

  // 4) 明确不允许部分占库且存在缺口 → 阻止提交并说明
  await assert.rejects(
    () => tool.preflight(makeClient({
      reserveFingerprint: 'fp-4',
      allowPartialReserve: false,
      items: [{ itemId: 401, productId: 1, productName: '部分缺货商品', remainToReserve: 10, currentWarehouseId: 1, warehouses: [{ warehouseId: 1, available: 4 }] }],
    }), { saleOrderId: 10 }),
    err => err.code === 'PARTIAL_RESERVE_NOT_ALLOWED' && err.status === 409,
  );
});

// ─── F03 ──────────────────────────────────────────────────────────────────────
test('F03: 销售草稿区分有效报价、成功无报价、无查看权限与报价服务超时', async () => {
  const tool = registry.get('sale.create_draft');
  const actor = makeActor();
  const baseClient = priceHandler => ({
    async get(path) {
      if (path === '/api/customers/1') return { id: 1, name: '客户A' };
      if (path.startsWith('/api/warehouses/')) return [{ id: 1, name: '主仓' }];
      if (path === '/api/products/10') return { id: 10, code: 'P10', name: '商品X', unit: '个', salePrice: 10, allowDecimalQty: false };
      if (path.startsWith('/api/price-lists/customer-price')) return priceHandler();
      return {};
    },
    async post() { return { alerts: [] }; },
  });

  // 1) 有效客户报价 8 元 → 合计 16 元
  const okQuote = await tool.preflight(baseClient(async () => ({ salePrice: 8, priceLevelName: 'VIP 协议价' })), {
    customerId: 1, warehouseId: 1, items: [{ productId: 10, qty: 2 }],
  }, actor);
  assert.equal(okQuote.payload.items[0].unitPrice, 8);
  assert.equal(okQuote.preview.totalCents, 1600);

  // 2) 成功查到无客户定价（返回 null）→ 回退商品标准价 10 元并标明无客户专属价
  const noQuote = await tool.preflight(baseClient(async () => null), {
    customerId: 1, warehouseId: 1, items: [{ productId: 10, qty: 2 }],
  }, actor);
  assert.equal(noQuote.payload.items[0].unitPrice, 10);
  assert.equal(noQuote.preview.table.rows[0].priceSource, '商品标准售价（无客户专属价）');

  // 3) 无价格表查看权限（403）→ 拒绝静默回退标准价，明确标出价格待核
  await assert.rejects(
    () => tool.preflight(baseClient(async () => {
      throw Object.assign(new Error('缺少权限 price.list.view'), { status: 403, kind: 'auth', code: 'PERMISSION_DENIED' });
    }), { customerId: 1, warehouseId: 1, items: [{ productId: 10, qty: 2 }] }, actor),
    err => err.code === 'CUSTOMER_PRICE_QUERY_FORBIDDEN' && err.data?.priceStatus === 'unverified',
  );

  // 4) 报价接口超时 / 服务异常 → 拒绝静默回退标准价，明确标出价格待核
  await assert.rejects(
    () => tool.preflight(baseClient(async () => {
      throw Object.assign(new Error('网络异常（AbortError），结果未知'), { status: 0, kind: 'unknown' });
    }), { customerId: 1, warehouseId: 1, items: [{ productId: 10, qty: 2 }] }, actor),
    err => err.code === 'CUSTOMER_PRICE_UNAVAILABLE' && err.data?.priceStatus === 'unverified',
  );
});

// ─── F04 & F05 ────────────────────────────────────────────────────────────────
test('F04 & F05: 销售退货拦截同商品多来源行歧义与商品不匹配，普通折扣退货按提交后核定口径展示并在回查取正式净额', async () => {
  const tool = registry.get('returns.sale_create_draft');
  const makeClient = src => ({
    async get(path) {
      if (path === '/api/sale/50') return { id: 50, orderNo: 'SO-50' };
      if (path.startsWith('/api/returns/sale/source-order')) return src;
      if (path.startsWith('/api/warehouses/')) return [{ id: 1, name: '主仓' }, { id: 2, name: '二仓' }];
      if (path === '/api/returns/sale/901') return { id: 901, returnNo: 'SR-901', status: 1, totalAmount: 85.5, cashPolicy: 'cash_cents_v1' };
      return {};
    },
  });

  // F04-1: 同商品在不同仓/不同成交价存在多条可退来源行，未指定 sourceItemId 时必须拒绝并列出候选
  const multiSrc = {
    id: 50, orderNo: 'SO-50', customerId: 2, customerName: '客户B', warehouseId: 1,
    items: [
      { sourceItemId: 701, productId: 8, productName: '同SKU', warehouseId: 1, warehouseName: '主仓', unitPrice: 100, remainingQty: 3 },
      { sourceItemId: 702, productId: 8, productName: '同SKU', warehouseId: 2, warehouseName: '二仓', unitPrice: 95, remainingQty: 2 },
    ],
  };
  await assert.rejects(
    () => tool.preflight(makeClient(multiSrc), { saleOrderId: 50, warehouseId: 1, items: [{ productId: 8, quantity: 1 }] }),
    err => err.code === 'SALE_RETURN_AMBIGUOUS_SOURCE_ITEM' && err.data?.candidates?.length === 2,
  );

  // F04-2: 显式传入 sourceItemId=700（对应商品 7）但请求商品 8 → 预检前即拒绝，绝不偷换成商品 7
  const mismatchSrc = {
    id: 50, orderNo: 'SO-50', customerId: 2, customerName: '客户B', warehouseId: 1,
    items: [
      { sourceItemId: 700, productId: 7, productName: '商品7', unitPrice: 50, remainingQty: 5 },
      { sourceItemId: 701, productId: 8, productName: '商品8', unitPrice: 100, remainingQty: 3 },
    ],
  };
  await assert.rejects(
    () => tool.preflight(makeClient(mismatchSrc), { saleOrderId: 50, warehouseId: 1, items: [{ sourceItemId: 700, productId: 8, quantity: 1 }] }),
    err => err.code === 'SALE_RETURN_PRODUCT_MISMATCH' && err.status === 400,
  );

  // F05: ordinary-net-v1 + save_to_determine → 不显示“退货总额 ¥100.00”，标明原价参考与“提交后核定”，保存后 verify 读正式净额
  const discountSrc = {
    id: 50, orderNo: 'SO-50', customerId: 2, customerName: '客户B', warehouseId: 1,
    moneyModel: 'ordinary-net-v1', moneyPrecision: 2, cashPolicy: 'cash_cents_v1', netAmountStatus: 'save_to_determine',
    items: [{ sourceItemId: 701, productId: 8, productName: '折扣商品', unitPrice: 100, remainingQty: 3 }],
  };
  const discClient = makeClient(discountSrc);
  const discPreview = await tool.preflight(discClient, { saleOrderId: 50, warehouseId: 1, items: [{ sourceItemId: 701, productId: 8, quantity: 1 }] });
  assert.ok(!discPreview.preview.summaryFields.some(f => f.label === '退货总额'), '折扣退货不应将原价小计标成确定退货总额');
  assert.ok(discPreview.preview.summaryFields.some(f => f.label === '净冲减金额' && f.value === '提交后核定'));
  assert.ok(discPreview.preview.summaryFields.some(f => f.label === '原价小计（参考）' && f.value === '¥100.00'));
  assert.equal(discPreview.preview.table.rows[0].lineAmountYuan, '提交后核定');
  assert.equal(discPreview.preview.table.rows[0].lineReferenceAmountYuan, '100.00');
  const verified = await tool.verify(discClient, { id: 901 });
  assert.equal(verified.totalAmount, 85.5);
  assert.equal(verified.cashPolicy, 'cash_cents_v1');
});

// ─── F07 ──────────────────────────────────────────────────────────────────────
test('F07: 跨期补录在两套账套下保持一致 X-Company-Id，切换账套时触发重新核对', async () => {
  const store = createMemorySessionStore();
  const financeRead = registry.get('finance.query');
  const backfillTool = registry.get('finance.backfill_action');
  const seenCalls = [];
  const makeCompanyClient = companyId => ({
    companyId,
    async get(path, opts = {}) {
      const cid = opts.companyId ?? companyId;
      seenCalls.push({ method: 'GET', path, companyId: cid });
      if (path.startsWith('/api/accounting/backfills?')) {
        return { list: [{ id: 800 + cid, companyId: cid, status: 0 }] };
      }
      if (path === '/api/accounting/backfills/802') {
        if (cid !== 2) throw Object.assign(new Error('补录申请不存在'), { status: 404 });
        return { id: 802, companyId: 2, companyName: '二号账套', applicationNo: 'BF-C2-802', bizType: 'expense_pay', businessDate: '2026-10-01', status: 0 };
      }
      return {};
    },
    async post(path, body, opts = {}) {
      const cid = opts.companyId ?? companyId;
      seenCalls.push({ method: 'POST', path, companyId: cid, body });
      return { id: 802, companyId: cid, status: 1 };
    },
  });

  const actorC2 = makeActor({ companyId: 2 });
  const clientC2 = makeCompanyClient(2);
  const listRes = await financeRead.run(clientC2, { action: 'backfills' }, actorC2);
  assert.equal(listRes.companyId, 2);
  assert.equal(listRes.data.list[0].id, 802);

  const session = await store.createSession({ userId: actorC2.id });
  const proposal = await createR2Proposal({
    store, client: clientC2, actor: actorC2, sessionId: session.id, tool: backfillTool,
    args: { backfillId: 802, action: 'approve', companyId: 2 },
  });
  assert.equal(proposal.preview.companyId, 2);
  assert.ok(proposal.preview.summaryFields.some(f => f.label === '所属账套' && f.value.includes('#2')));

  // 员工切换界面到账套 1 后直接确认原提案 → preflightHash 变化触发 refreshed 重新核对，绝不静默提交
  const actorC1 = makeActor({ companyId: 1 });
  const clientC1 = makeCompanyClient(1);
  const switchedOutcome = await approveProposal({
    store, client: clientC1, actor: actorC1, proposalId: proposal.id, revision: proposal.revision, registry,
  });
  assert.equal(switchedOutcome.status, 'refreshed', '切换账套后必须触发重新核对');
  assert.ok(!seenCalls.some(c => c.method === 'POST'), '切账套漂移刷新阶段不得执行写提交');

  // 核对新版本后继续在已确认账套 2 提交并回查，全部步骤使用 companyId=2
  const approved = await approveProposal({
    store, client: clientC1, actor: actorC1, proposalId: proposal.id, revision: switchedOutcome.proposal.revision, registry,
  });
  assert.equal(approved.status, 'succeeded');
  const postCall = seenCalls.find(c => c.method === 'POST' && c.path === '/api/accounting/backfills/802/approve');
  assert.equal(postCall?.companyId, 2);
  assert.equal(approved.proposal.verification.companyId, 2);
});

// ─── F10 ──────────────────────────────────────────────────────────────────────
test('F10: 内存会话存储的待核计数与删除保护与 proposalStatus 语义一致，区分旧版误记 failed 与已确认失败', async () => {
  const store = createMemorySessionStore();
  const s1 = await store.createSession({ userId: 7, title: '旧版待核会话' });
  const p1 = await store.createProposal({
    sessionId: s1.id, userId: 7, toolName: 'sale.create_draft', riskTier: 'R2',
    args: {}, preview: {}, preflightHash: 'h1', expiresAt: new Date(Date.now() + 60_000).toISOString(),
  });
  await store.updateProposal(p1.id, 7, { status: 'failed', error: { code: 'RECEIPT_NOT_FOUND', message: '旧版误判' } });

  const loaded1 = await store.getSession(s1.id, 7);
  assert.equal(loaded1.pendingProposals, 1, '旧版 RECEIPT_NOT_FOUND 误记 failed 必须计入待核数量');
  await assert.rejects(() => store.deleteSession(s1.id, 7), err => err.code === 'SESSION_PROPOSAL_IN_FLIGHT');

  // 已确认失败（kind === 'receipt_failure'）不计入待核且允许删除会话
  const s2 = await store.createSession({ userId: 7, title: '已确认失败会话' });
  const p2 = await store.createProposal({
    sessionId: s2.id, userId: 7, toolName: 'sale.create_draft', riskTier: 'R2',
    args: {}, preview: {}, preflightHash: 'h2', expiresAt: new Date(Date.now() + 60_000).toISOString(),
  });
  await store.updateProposal(p2.id, 7, { status: 'failed', error: { kind: 'receipt_failure', code: 'RECEIPT_NOT_FOUND', message: '确认失败' } });

  const loaded2 = await store.getSession(s2.id, 7);
  assert.equal(loaded2.pendingProposals, 0);
  const del = await store.deleteSession(s2.id, 7);
  assert.equal(del.deleted, true);
});

// ─── F12 ──────────────────────────────────────────────────────────────────────
test('F12: 小满人事工具使用正式权限 accounting.ledger.view 且工资单走复数路由 /api/hr/payrolls', async () => {
  const tool = registry.get('operations.extended_query');
  const actor = makeActor({
    permissions: ['assistant.use', 'accounting.ledger.view'], // 不含未登记的 hr.employee.view / hr.payroll.view
  });
  const paths = [];
  const client = {
    async get(path) {
      paths.push(path);
      return { list: [] };
    },
  };
  await tool.run(client, { resource: 'hr_employees' }, actor);
  await tool.run(client, { resource: 'hr_payroll' }, actor);
  assert.ok(paths[0].startsWith('/api/hr/employees?'));
  assert.ok(paths[1].startsWith('/api/hr/payrolls?'), `工资路由应为复数 /api/hr/payrolls，实际为 ${paths[1]}`);
});
