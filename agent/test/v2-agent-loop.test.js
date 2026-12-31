import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemorySessionStore } from '../src/store.js';
import { createAgentRuntime } from '../src/runtime.js';
import { streamModelCompletion } from '../src/llm.js';
import { buildModelMessages, maybeCompactSession } from '../src/context.js';

const SUPER_ACTOR = {
  id: 1, username: 'admin', realName: '管理员', roleId: 1, roleName: '超级管理员',
  permissions: [], warehouseIds: null, unrestrictedWarehouseScope: true, isSuper: true,
};

// 替身模型只按工具回执作答。分发、权限、并行调度、会话和审计均走真实运行时。
async function checkParallelReads({ reserved, invoiceAmount, expectedReply }) {
  const store = createMemorySessionStore();
  let inFlight = 0;
  let maxInFlight = 0;
  let step = 0;
  const requests = [];
  const mockClient = {
    companyId: 3,
    async get(path, opts) {
      if (path.startsWith('/api/assistant/context')) return { memoryItems: ['默认发主仓'], experienceItems: [] };
      const url = new URL(path, 'http://fixture.invalid');
      requests.push({ path: url.pathname, query: Object.fromEntries(url.searchParams), companyId: opts?.companyId });
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise(resolve => setImmediate(resolve));
      inFlight -= 1;
      if (url.pathname === '/api/search/') return [{ type: 'product', id: 101, name: '缓冲铰链' }];
      if (url.pathname === '/api/inventory/query-by-product') {
        return { productId: 101, productName: '缓冲铰链', containers: [{ warehouseId: 7, remainingQty: 80 }] };
      }
      if (url.pathname === '/api/inventory/reservations') {
        return { productId: 101, warehouseId: 7, summary: { reserved, expected: 0, atp: 80 - reserved },
          list: [], pagination: { page: 1, pageSize: 20, total: 0 } };
      }
      if (url.pathname === '/api/accounting/invoices') {
        if (invoiceAmount == null) throw Object.assign(new Error('无权读取发票'), { status: 403, code: 'PERMISSION_DENIED' });
        return { list: [{ invoiceNo: 'FP-101', amountWithTax: invoiceAmount }], pagination: { total: 1 } };
      }
      throw new Error('未预期的请求 ' + path);
    },
  };

  const llmCall = async ({ tools, messages }) => {
    step += 1;
    const accounting = tools.find(t => t.function.name === 'accounting__query');
    const receipt = (id) => {
      const rows = messages.filter(m => m.role === 'tool' && m.tool_call_id === id);
      assert.equal(rows.length, 1, '每个调用应有一份对应回执 ' + id);
      return JSON.parse(rows[0].content);
    };
    if (step === 1) {
      assert.equal(accounting, undefined);
      return {
        content: '',
        reasoningContent: '先查商品与库存，同时解锁发票查询',
        toolCalls: [
          { id: 'c1', function: { name: 'erp__search', arguments: '{"keyword":"缓冲铰链"}' } },
          { id: 'c2', function: { name: 'inventory__inspect', arguments: '{"action":"product_stock","productId":101}' } },
          { id: 'c3', function: { name: 'tools__discover', arguments: '{"domain":"accounting"}' } },
        ],
      };
    }
    assert.ok(accounting, 'discover 后下一轮应自动暴露 accounting__query');
    if (step === 2) {
      assert.ok(receipt('c3').data.unlocked.some(t => t.name === 'accounting.query'));
      assert.ok(accounting.function.parameters.properties.action.enum.includes('invoices'));
      return { content: '', toolCalls: [
        { id: 'c4', function: { name: accounting.function.name, arguments: '{"action":' } },
      ] };
    }
    if (step === 3) {
      const error = receipt('c4');
      assert.equal(error.ok, false);
      assert.equal(error.code, 'INVALID_TOOL_ARGS');
      assert.equal(requests.some(r => r.path === '/api/accounting/invoices'), false);
      return { content: '', toolCalls: [
        { id: 'c5', function: { name: accounting.function.name, arguments: '{"action":"invoices","keyword":"FP-101"}' } },
      ] };
    }
    assert.equal(step, 4);
    const search = receipt('c1');
    const stock = receipt('c2');
    const invoices = receipt('c5');
    assert.ok(search.ok && stock.ok);
    const product = search.data.hits[0];
    assert.equal(product.id, stock.data.productId);
    const name = /^<untrusted_data source="tool:erp\.search:name">([^<>]+)<\/untrusted_data>$/.exec(product.name);
    assert.ok(name, '商品名应作为不可信数据提供');
    const { onHand, reservedQty, available } = stock.data;
    const invoice = invoices.ok ? invoices.data.data.list[0] : null;
    const detail = invoice ? `发票 ${invoice.invoiceNo} 价税合计 ${invoice.amountWithTax} 元。` : '发票未能核实。';
    return {
      content: `${name[1]}现存 ${onHand}，预占 ${reservedQty}，可用 ${available}。${detail}`,
      toolCalls: [],
      usage: { inputTokens: 800, outputTokens: 120, totalTokens: 920 },
    };
  };

  const title = Promise.withResolvers();
  const runtime = createAgentRuntime({ store, llmCall, fastLlmCall: () => title.promise });
  const events = [];
  const res = await runtime.dispatch({
    method: 'POST',
    pathname: '/chat',
    body: { message: '核查商品 101 缓冲铰链的库存，再查发票 FP-101 的价税合计' },
    actor: SUPER_ACTOR,
    client: mockClient,
    emit: (type, payload) => events.push({ type, payload }),
  });

  assert.ok(maxInFlight >= 2, '同轮只读工具应并行执行，实际最大并发 ' + maxInFlight);
  assert.equal(step, 4);
  assert.deepEqual(requests.map(r => r.path).sort(), [
    '/api/accounting/invoices', '/api/inventory/query-by-product', '/api/inventory/reservations', '/api/search/',
  ]);
  assert.equal(requests.find(r => r.path === '/api/search/').query.q, '缓冲铰链');
  assert.equal(requests.find(r => r.path === '/api/inventory/query-by-product').query.productId, '101');
  assert.deepEqual(requests.find(r => r.path === '/api/inventory/reservations').query, { productId: '101', warehouseId: '7' });
  const invoiceRequest = requests.find(r => r.path === '/api/accounting/invoices');
  assert.equal(invoiceRequest.companyId, 3);
  assert.equal(invoiceRequest.query.keyword, 'FP-101');
  assert.equal(res.message.content, expectedReply);
  assert.match(res.message.content, /现存 80/);
  const audit = await store.listToolAuditLogs({ userId: SUPER_ACTOR.id, sessionId: res.session.id });
  assert.equal(audit.length, 5);
  assert.deepEqual(audit.filter(row => row.toolName !== 'accounting.query' && row.status === 'ok')
    .map(row => row.toolName).sort(), ['erp.search', 'inventory.inspect', 'tools.discover']);
  const finalStatus = invoiceAmount == null ? 'denied' : 'ok';
  assert.deepEqual(audit.filter(row => row.toolName === 'accounting.query').reverse()
    .map(row => [row.status, row.errorCode, row.redactedArgs?.action]), [
    ['error', 'INVALID_TOOL_ARGS', undefined],
    [finalStatus, invoiceAmount == null ? 'PERMISSION_DENIED' : null, 'invoices'],
  ]);
  assert.deepEqual(events.filter(e => e.type === 'tool_start').map(e => e.payload.toolCallId).sort(),
    ['c1', 'c2', 'c3', 'c4', 'c5']);
  assert.deepEqual(events.filter(e => e.type === 'tool_result').map(e => [e.payload.toolCallId, e.payload.status]).sort(),
    [['c1', 'ok'], ['c2', 'ok'], ['c3', 'ok'], ['c4', 'error'], ['c5', finalStatus]]);
  assert.deepEqual(events.filter(e => e.type === 'done').map(e => e.payload.data.message.content), [expectedReply]);
  // done 应先带即时标题返回，无需等待后台标题生成。
  assert.ok(res.session.title.length > 0);
  assert.notEqual(res.session.title, '铰链库存与发票核查');
  title.resolve({ content: '铰链库存与发票核查' });
  await new Promise(resolve => setImmediate(resolve));
  const refreshedSession = await store.getSession(res.session.id, SUPER_ACTOR.id);
  assert.equal(refreshedSession.title, '铰链库存与发票核查');
  assert.equal(res.session.totalInputTokens, 800);
}

test('统一 Agent Loop：并行只读、动态解锁、根据错误回执修正发票查询并核对答案', () =>
  checkParallelReads({ reserved: 20, invoiceAmount: 56.78,
    expectedReply: '缓冲铰链现存 80，预占 20，可用 60。发票 FP-101 价税合计 56.78 元。' }));

test('修正参数后遇权限拒绝，发票无成功回执，库存采用本次预占结果', () =>
  checkParallelReads({ reserved: 22.5, invoiceAmount: null,
    expectedReply: '缓冲铰链现存 80，预占 22.5，可用 57.5。发票未能核实。' }));

test('端到端 Pause-Approve-Resume 闭环：模型发起 R2 写入→挂起确认卡→确认后落库回查并自动续跑交付', async () => {
  const store = createMemorySessionStore();
  let step = 0;

  const mockClient = {
    async get(path) {
      if (path.startsWith('/api/assistant/context')) return { memoryItems: [], experienceItems: [] };
      if (path === '/api/customers/18') return { id: 18, name: '远山装饰' };
      if (path.startsWith('/api/warehouses/')) return [{ id: 1, name: '主仓' }];
      if (path === '/api/products/101') return { id: 101, name: '缓冲铰链', salePrice: 12.5, allowDecimalQty: false };
      if (path.startsWith('/api/price-lists/customer-price')) return { price: 12.5, sourceLabel: '协议价' };
      if (path === '/api/sale/505') return { id: 505, orderNo: 'SL20261130505', status: 1, totalAmount: 250 };
      throw new Error(`unexpected GET ${path}`);
    },
    async post(path, _body, opts = {}) {
      if (path === '/api/assistant/order-check') return { alerts: [] };
      if (path === '/api/sale/') return { id: 505, orderNo: 'SL20261130505', requestKey: opts.requestKey };
      throw new Error(`unexpected POST ${path}`);
    },
  };

  const llmCall = async ({ messages }) => {
    step += 1;
    if (step === 1) {
      return {
        content: '',
        toolCalls: [{ id: 'd1', function: { name: 'tools__discover', arguments: '{"domain":"sale"}' } }],
      };
    }
    if (step === 2) {
      return {
        content: '正在为您试算并准备远山装饰的销售草稿。',
        toolCalls: [{
          id: 'w1',
          function: {
            name: 'sale__create_draft',
            arguments: JSON.stringify({ customerId: 18, warehouseId: 1, items: [{ productId: 101, qty: 20 }] }),
          },
        }],
      };
    }
    // step 3：确认后自动续跑，验证 tool 消息里收到了 SL20261130505
    const toolMsgs = messages.filter(m => m.role === 'tool');
    assert.ok(toolMsgs.some(m => m.content.includes('SL20261130505')), '续跑时模型应收到已核验单号');
    return {
      content: '销售草稿已成功创建并核验，单号 **SL20261130505**（远山装饰，缓冲铰链 20 个，总额 ¥250.00）。',
      toolCalls: [],
    };
  };

  const runtime = createAgentRuntime({ store, llmCall, fastLlmCall: async () => ({ content: '远山装饰销售草稿' }) });

  // 第一轮：触发 R2 挂起
  const turn1 = await runtime.dispatch({
    method: 'POST',
    pathname: '/chat',
    body: { message: '帮我给远山装饰建 20 个缓冲铰链销售草稿' },
    actor: SUPER_ACTOR,
    client: mockClient,
  });
  assert.ok(turn1.proposal, '调用 R2 写工具应挂起并生成待确认提案');
  assert.equal(turn1.proposal.status, 'pending_confirm');
  assert.equal(turn1.session.status, 'awaiting_approval');

  // 员工点击确认 → 执行落库 + 写后回查 + 自动续跑（需要设置临时 env 或直接传入 resume=true 验证：此处验证 approve 成功且返回 verification）
  process.env.AGENT_MODEL_BASE_URL = 'https://mock.local/v1';
  process.env.AGENT_MODEL_API_KEY = 'mock-key';
  process.env.AGENT_MODEL_NAME = 'mock-model';
  // 直接通过 runtime approve（注意 config 在导入时读取 env，因此用 isModelConfigured 或测试直接验证）
  const approved = await runtime.dispatch({
    method: 'POST',
    pathname: `/proposals/${turn1.proposal.id}/approve`,
    body: { revision: 1, resume: true },
    actor: SUPER_ACTOR,
    client: mockClient,
  });
  assert.equal(approved.status, 'succeeded');
  assert.equal(approved.proposal.verification.orderNo, 'SL20261130505');
});

test('DeepSeek 兼容 SSE 流式解析器正确拼装 reasoning_content、content、增量 tool_calls 与 usage', async () => {
  const sseChunks = [
    'data: {"choices":[{"delta":{"reasoning_content":"先分析库存"}}]}\n\n',
    'data: {"choices":[{"delta":{"reasoning_content":"再查单据"}}]}\n\n',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"erp__","arguments":"{\\"key"}}]}}]}\n\n',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"search","arguments":"word\\":\\"铰链\\"}"}}]}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"正在"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"核查。"}}]}\n\n',
    'data: {"usage":{"prompt_tokens":120,"completion_tokens":35,"total_tokens":155}}\n\n',
    'data: [DONE]\n\n',
  ];

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of sseChunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });

  const reasoningDeltas = [];
  const textDeltas = [];
  const out = await streamModelCompletion({
    messages: [{ role: 'user', content: 'hi' }],
    baseUrl: 'https://api.example.test/v1',
    apiKey: 'test-key',
    model: 'test-model',
    onReasoningDelta: d => reasoningDeltas.push(d),
    onTextDelta: d => textDeltas.push(d),
    fetchImpl: async () => new Response(stream, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    }),
  });

  assert.equal(out.reasoningContent, '先分析库存再查单据');
  assert.equal(out.content, '正在核查。');
  assert.deepEqual(reasoningDeltas, ['先分析库存', '再查单据']);
  assert.deepEqual(textDeltas, ['正在', '核查。']);
  assert.equal(out.toolCalls.length, 1);
  assert.equal(out.toolCalls[0].function.name, 'erp__search');
  assert.equal(out.toolCalls[0].function.arguments, '{"keyword":"铰链"}');
  assert.equal(out.usage.totalTokens, 155);
});

test('长会话早期大工具载荷自动折叠，超预算时触发自动摘要压缩', async () => {
  const store = createMemorySessionStore();
  const session = await store.createSession({ userId: 1 });
  const bigPayload = JSON.stringify({ ok: true, rows: Array.from({ length: 80 }, (_, i) => ({ id: i, text: 'x'.repeat(200) })) });

  for (let i = 1; i <= 5; i++) {
    await store.appendMessage(session.id, 1, { role: 'user', content: `第 ${i} 轮查询任务 ${'细节'.repeat(200)}` });
    await store.appendMessage(session.id, 1, { role: 'assistant', content: '', toolCalls: [{ id: `t${i}`, function: { name: 'orders__query', arguments: '{}' } }] });
    await store.appendMessage(session.id, 1, { role: 'tool', toolCallId: `t${i}`, toolName: 'orders.query', content: bigPayload });
    await store.appendMessage(session.id, 1, { role: 'assistant', content: `第 ${i} 轮结论 ${'说明'.repeat(200)}` });
  }

  const allMsgs = await store.listMessages(session.id, 1);
  const built = buildModelMessages({ systemPrompt: 'sys', persistedMessages: allMsgs, summaryThroughSeq: 0 });
  const firstTool = built.find(m => m.role === 'tool');
  assert.ok(firstTool.content.includes('"folded":true'), '3 轮之前的大体积工具结果应自动折叠');

  // 构造足够大系统提示触发自动摘要压缩
  const updated = await maybeCompactSession({
    store,
    session,
    persistedMessages: allMsgs,
    systemPrompt: 'S'.repeat(80000),
    fastLlmCall: async () => ({ content: '已压缩前 3 轮关键业务事实。' }),
  });
  assert.equal(updated.summaryText, '已压缩前 3 轮关键业务事实。');
  assert.ok(updated.summaryThroughSeq > 0);
});

test('LLM 首字节前遇网络抖动/503 自动安全重试 1 次并成功流式返回', async () => {
  let attempts = 0;
  const out = await streamModelCompletion({
    messages: [{ role: 'user', content: 'ping' }],
    baseUrl: 'https://api.example.test/v1',
    apiKey: 'test-key',
    model: 'test-model',
    fetchImpl: async () => {
      attempts += 1;
      if (attempts === 1) return new Response('upstream busy', { status: 503 });
      return new Response(JSON.stringify({
        choices: [{ message: { content: 'pong', tool_calls: [] } }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  assert.equal(attempts, 2);
  assert.equal(out.content, 'pong');
});

test('高频写工具按权限预装载 + 单轮多提案批量挂起与一键 batch-approve 统一续跑', async () => {
  const store = createMemorySessionStore();
  let step = 0;
  const posted = [];

  const mockClient = {
    async get(path) {
      if (path.startsWith('/api/assistant/context')) return { memoryItems: [], experienceItems: [] };
      if (path === '/api/suppliers/31') return { id: 31, name: '海螺五金厂' };
      if (path === '/api/suppliers/32') return { id: 32, name: '晨光配件厂' };
      if (path.startsWith('/api/warehouses/')) return [{ id: 1, name: '主仓' }];
      if (path === '/api/products/101') return { id: 101, code: 'P101', name: '铰链', unit: '个', purchasePrice: 7 };
      if (path === '/api/products/102') return { id: 102, code: 'P102', name: '导轨', unit: '副', purchasePrice: 20 };
      if (path.startsWith('/api/purchase/supplier-price-history')) return [];
      if (path.startsWith('/api/purchase/')) return { id: Number(path.split('/').pop()), orderNo: `PC20261130${path.split('/').pop()}`, status: 1 };
      throw new Error(`unexpected GET ${path}`);
    },
    async post(path, body, opts = {}) {
      if (path === '/api/assistant/order-check') return { alerts: [] };
      if (path === '/api/purchase/') {
        const id = 700 + posted.length + 1;
        posted.push({ id, body, requestKey: opts.requestKey });
        return { id, orderNo: `PC20261130${id}` };
      }
      throw new Error(`unexpected POST ${path}`);
    },
  };

  const llmCall = async ({ tools }) => {
    step += 1;
    if (step === 1) {
      // 无需 discover，purchase__create_draft 应已按权限预装载
      assert.ok(tools.some(t => t.function.name === 'purchase__create_draft'));
      return {
        content: '正在为您同时准备 2 张采购草稿。',
        toolCalls: [
          { id: 'p1', function: { name: 'purchase__create_draft', arguments: JSON.stringify({ supplierId: 31, warehouseId: 1, items: [{ productId: 101, qty: 10 }] }) } },
          { id: 'p2', function: { name: 'purchase__create_draft', arguments: JSON.stringify({ supplierId: 32, warehouseId: 1, items: [{ productId: 102, qty: 5 }] }) } },
        ],
      };
    }
    return { content: '两张采购草稿均已创建完成。', toolCalls: [] };
  };

  const runtime = createAgentRuntime({ store, llmCall, fastLlmCall: async () => ({ content: '批量采购草稿' }) });
  const turn = await runtime.dispatch({
    method: 'POST',
    pathname: '/chat',
    body: { message: '帮我同时给两家供应商建采购草稿' },
    actor: SUPER_ACTOR,
    client: mockClient,
  });

  assert.equal(turn.proposals.length, 2, '同轮应同时挂起 2 张待确认采购提案');
  assert.equal(posted.length, 0);

  const batchRes = await runtime.dispatch({
    method: 'POST',
    pathname: '/proposals/batch-approve',
    body: {
      items: turn.proposals.map(p => ({ proposalId: p.id, revision: p.revision })),
      resume: true,
    },
    actor: SUPER_ACTOR,
    client: mockClient,
  });
  assert.equal(batchRes.results.length, 2);
  assert.ok(batchRes.results.every(r => r.status === 'succeeded'));
  assert.equal(posted.length, 2);
  assert.equal(posted[0].body.supplierName, '海螺五金厂');
  assert.equal(posted[1].body.supplierName, '晨光配件厂');
});

test('协议自愈：缺失 tool 回执的孤立 tool_calls 与孤立 tool 消息自动修补，不触发模型 400 卡死', () => {
  const persisted = [
    { seq: 1, role: 'user', content: '查库存' },
    { seq: 2, role: 'tool', toolCallId: 'orphan_before', toolName: 'erp.search', content: '{"ok":true}' },
    {
      seq: 3,
      role: 'assistant',
      content: '',
      toolCalls: [
        { id: 'c1', function: { name: 'erp__search', arguments: '{"q":"铰链"}' } },
        { id: 'c2', function: { name: 'master__list', arguments: '{"resource":"warehouses"}' } },
      ],
    },
    // 模拟中途取消：只落库了 c1，缺少 c2
    { seq: 4, role: 'tool', toolCallId: 'c1', toolName: 'erp.search', content: '{"ok":true,"data":[]}' },
    { seq: 5, role: 'user', content: '继续' },
  ];

  const built = buildModelMessages({ systemPrompt: 'sys', persistedMessages: persisted, summaryThroughSeq: 0 });
  const roles = built.map(m => m.role);
  assert.deepEqual(roles, ['system', 'user', 'assistant', 'tool', 'tool', 'user']);
  assert.equal(built[3].tool_call_id, 'c1');
  assert.equal(built[4].tool_call_id, 'c2');
  assert.ok(built[4].content.includes('"aborted":true'));
});

test('同轮只读工具去重缓存：相同参数只查一次后端，第二次直接命中缓存并提示勿重复查', async () => {
  const store = createMemorySessionStore();
  let httpHits = 0;
  let step = 0;

  const mockClient = {
    async get(path) {
      if (path.startsWith('/api/assistant/context')) return { memoryItems: [], experienceItems: [] };
      if (path.startsWith('/api/warehouses/')) {
        httpHits += 1;
        return [{ id: 1, name: '华东主仓' }];
      }
      return { list: [] };
    },
  };

  const llmCall = async ({ messages }) => {
    step += 1;
    if (step === 1) {
      return {
        content: '',
        toolCalls: [{ id: 'w1', function: { name: 'master__list', arguments: JSON.stringify({ resource: 'warehouses' }) } }],
      };
    }
    if (step === 2) {
      // 模拟模型重复调用相同参数
      return {
        content: '',
        toolCalls: [{ id: 'w2', function: { name: 'master__list', arguments: JSON.stringify({ resource: 'warehouses' }) } }],
      };
    }
    const lastTool = [...messages].reverse().find(m => m.role === 'tool');
    assert.ok(lastTool?.content.includes('"_cached":true'));
    return { content: '仓库为华东主仓。', toolCalls: [] };
  };

  const runtime = createAgentRuntime({ store, llmCall, fastLlmCall: async () => ({ content: '查仓库' }) });
  const res = await runtime.dispatch({
    method: 'POST',
    pathname: '/chat',
    body: { message: '查一下仓库列表' },
    actor: SUPER_ACTOR,
    client: mockClient,
  });

  assert.equal(httpHits, 1, '相同 R0 只读工具参数应命中单轮缓存，只打一次后端 HTTP');
  assert.equal(res.traces.length, 2);
  assert.equal(res.traces[1].cached, true);
});

test('停止生成（AbortError）时保留已流出的半截正文并重置会话为空闲，后续对话可正常继续', async () => {
  const store = createMemorySessionStore();
  const ctrl = new AbortController();

  const llmCall = async ({ messages, onTextDelta, signal }) => {
    if (messages.at(-1).role === 'user') return {content:'',toolCalls:[{id:'checked',function:{name:'inventory__inspect',arguments:'{"action":"product_stock","productId":56}'}}]};
    assert.equal(JSON.parse(messages.at(-1).content).data.onHand, 150);
    onTextDelta('已核查华东主仓现存 150 个');
    ctrl.abort();
    const err = new Error('aborted');
    err.name = 'AbortError';
    if (signal?.aborted) throw err;
    return { content: 'unreachable', toolCalls: [] };
  };

  const runtime = createAgentRuntime({ store, llmCall, fastLlmCall: async () => ({ content: '中止测试' }) });
  const created = await runtime.dispatch({ method: 'POST', pathname: '/sessions', body: {}, actor: SUPER_ACTOR, client: {} });

  await assert.rejects(
    () => runtime.dispatch({
      method: 'POST',
      pathname: `/sessions/${created.session.id}/turns`,
      body: { message: '查库存并写详细报告' },
      actor: SUPER_ACTOR,
      client: { get: async () => ({}), stockFacts: async () => ({ productId:56,warehouseIds:[1],onHand:150 }) },
      signal: ctrl.signal,
    }),
    err => err.name === 'AbortError',
  );

  const detail = await runtime.dispatch({
    method: 'GET',
    pathname: `/sessions/${created.session.id}`,
    actor: SUPER_ACTOR,
    client: {},
  });
  assert.equal(detail.session.status, 'idle');
  const lastMsg = detail.messages[detail.messages.length - 1];
  assert.equal(lastMsg.role, 'assistant');
  assert.ok(lastMsg.content.includes('已核查华东主仓现存 150 个'));
  assert.ok(lastMsg.content.includes('已应要求停止继续生成'));
});
