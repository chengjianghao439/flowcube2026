// P1 回归测试：条件查销售/采购订单、自由采购草稿（含历史采购价与整数校验）、
// 多步只读推理规划器与事实守卫、以及草稿 Excel/PDF 鉴权导出闭环。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FlowClient } from '../src/flow.js';
import { TaskStore } from '../src/tasks.js';
import { handleMessage, confirmTask } from '../src/agent.js';
import { createAgentRuntime } from '../src/runtime.js';
import { verifyFactGroundedReply } from '../src/persona.js';
import { runAgentPlanner } from '../src/planner.js';
import { parseManualPurchaseRequest } from '../src/manual-purchase.js';

const backendRequire = createRequire(new URL('../../backend/package.json', import.meta.url));
const ExcelJS = backendRequire('exceljs');
const { buildDraftXlsxBuffer, buildDraftPdfBuffer, buildExportFilename } = backendRequire('./src/modules/assistant/draft-export');

const FULL_ACTOR = {
  id: 101,
  username: 'buyer_sales',
  realName: '林晓',
  roleId: 2,
  roleName: '采购销售主管',
  permissions: [
    'dashboard.view', 'report.view', 'inventory.view', 'warehouse.view',
    'product.view', 'customer.view', 'supplier.view', 'price.list.view',
    'sale.order.view', 'sale.order.create', 'purchase.order.view', 'purchase.order.create',
  ],
  warehouseIds: [1, 2],
  unrestrictedWarehouseScope: false,
  isSuper: false,
};

function makeP1FlowMock() {
  const state = {
    createdPurchases: [],
    createdSales: [],
    queries: [],
    priceHistory: [{ orderId: 88, orderNo: 'PC20261101001', orderDate: '2026-11-01', unitPrice: 8.25, quantity: 100, unit: '个' }],
    productCostPrice: 9.5,
  };
  const ok = (res, data) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, data }));
  };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const p = url.pathname;
    state.queries.push({ method: req.method, path: `${p}${url.search}` });

    if (p === '/api/search/') {
      const q = url.searchParams.get('q') || '';
      const hits = [];
      if (q.includes('大一多')) hits.push({ id: 31, type: 'supplier', title: '大一多五金厂' });
      if (q.includes('远山')) hits.push({ id: 21, type: 'customer', title: '远山机电' });
      if (q.includes('铰链') || q.includes('P1001')) hits.push({ id: 51, type: 'product', title: '缓冲铰链110度', subtitle: 'P1001' });
      return ok(res, hits);
    }
    if (p === '/api/warehouses') {
      return ok(res, { list: [{ id: 1, name: '一仓', code: 'WH1' }, { id: 2, name: '二仓', code: 'WH2' }, { id: 3, name: '三仓', code: 'WH3' }] });
    }
    if (p === '/api/products/51') {
      return ok(res, { id: 51, code: 'P1001', name: '缓冲铰链110度', spec: '直弯/快装', unit: '个', allowDecimalQty: false, costPrice: state.productCostPrice });
    }
    if (p === '/api/purchase/supplier-price-history') {
      return ok(res, state.priceHistory);
    }
    if (p === '/api/sale/' && req.method === 'GET') {
      return ok(res, {
        total: 2,
        list: [
          { id: 301, orderNo: 'SL20261128001', customerName: '远山机电', warehouseId: 1, warehouseName: '一仓', status: 2, totalAmount: 1250.5, createdAt: '2026-11-28 10:00:00' },
          { id: 302, orderNo: 'SL20261127002', customerName: '远山机电', warehouseId: 2, warehouseName: '二仓', status: 1, totalAmount: 680, createdAt: '2026-11-27 15:20:00' },
        ],
      });
    }
    if (p === '/api/purchase/' && req.method === 'GET') {
      return ok(res, {
        total: 1,
        list: [
          { id: 401, orderNo: 'PC20261120001', supplierName: '大一多五金厂', warehouseId: 1, warehouseName: '一仓', status: 2, totalAmount: 4125, createdAt: '2026-11-20 09:00:00' },
        ],
      });
    }
    if (p === '/api/purchase/' && req.method === 'POST') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
      const total = body.items.reduce((s, i) => s + Math.round(Number(i.unitPrice) * Number(i.quantity) * 100), 0) / 100;
      const order = {
        id: 500 + state.createdPurchases.length + 1,
        orderNo: `PC2026112800${state.createdPurchases.length + 1}`,
        supplierId: body.supplierId,
        warehouseId: body.warehouseId,
        totalAmount: total,
        items: body.items,
      };
      state.createdPurchases.push({ order, requestKey: req.headers['x-request-key'] });
      return ok(res, order);
    }
    if (/^\/api\/purchase\/50\d+$/.test(p)) {
      const id = Number(p.split('/').pop());
      const hit = state.createdPurchases.find(x => x.order.id === id);
      if (hit) return ok(res, hit.order);
    }
    if (p === '/api/inventory/query-by-product') {
      return ok(res, { productId: 51, productName: '缓冲铰链110度', unit: '个', containers: [{ id: 1, warehouseId: 1, remainingQty: 120 }] });
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: false, message: 'not found' }));
  });
  return { server, state };
}

test('条件查询销售订单列表：按客户/待处理/时间筛选并尊重权限', async t => {
  const { server, state } = makeP1FlowMock();
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => server.close(r)));
  const client = new FlowClient(`http://127.0.0.1:${server.address().port}`, 'tok');
  const store = new TaskStore(null);

  const out = await handleMessage(store, client, FULL_ACTOR, '查远山机电本周未发货的销售订单', { parseIntent: async () => null });
  assert.equal(out.task.graph, 'S-sale-orders');
  assert.equal(out.task.state, 'DONE');
  assert.equal(out.result.total, 2);
  assert.match(out.reply, /SL20261128001/);
  assert.match(out.reply, /远山机电/);
  assert.ok(state.queries.some(q => q.path.startsWith('/api/sale/?') && q.path.includes('customerId=21') && q.path.includes('focus=pending')));

  const noPermActor = { ...FULL_ACTOR, permissions: ['dashboard.view'] };
  const denied = await handleMessage(store, client, noPermActor, '查最近7天的销售订单', { parseIntent: async () => null });
  assert.equal(denied.task.state, 'FAILED_FINAL');
  assert.match(denied.reply, /权限/);
});

test('条件查询采购订单列表：支持逾期筛选且不误放行取消采购订单', async t => {
  const { server, state } = makeP1FlowMock();
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => server.close(r)));
  const client = new FlowClient(`http://127.0.0.1:${server.address().port}`, 'tok');
  const store = new TaskStore(null);

  const out = await handleMessage(store, client, FULL_ACTOR, '查大一多供应商逾期采购订单', { parseIntent: async () => null });
  assert.equal(out.task.graph, 'P-purchase-orders');
  assert.equal(out.task.state, 'DONE');
  assert.match(out.reply, /PC20261120001/);
  assert.ok(state.queries.some(q => q.path.startsWith('/api/purchase/?') && q.path.includes('overdueOnly=true') && q.path.includes('supplierId=31')));

  const blocked = await handleMessage(store, client, FULL_ACTOR, '帮我取消采购订单 PC20261120001', { parseIntent: async () => null });
  assert.equal(blocked.task, null);
  assert.match(blocked.reply, /不能代为办理/);
});

test('自由创建采购草稿：优先带历史采购价、拒绝小数数量、选仓后确认幂等落库', async t => {
  const { server, state } = makeP1FlowMock();
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => server.close(r)));
  const client = new FlowClient(`http://127.0.0.1:${server.address().port}`, 'tok');
  const store = new TaskStore(null);

  // 小数数量拦截
  const dec = await handleMessage(store, client, FULL_ACTOR, '给大一多供应商采购 2.5 个缓冲铰链，入一仓', { parseIntent: async () => null });
  assert.equal(dec.task.graph, 'C2-manual-purchase-draft');
  assert.equal(dec.task.state, 'FAILED_FINAL');
  assert.match(dec.reply, /整数/);
  assert.equal(state.createdPurchases.length, 0);

  // 未指定仓库时列出授权仓库候选（排除范围外三仓）
  const askWh = await handleMessage(store, client, FULL_ACTOR, '给大一多供应商采购 50 个缓冲铰链', { parseIntent: async () => null });
  assert.equal(askWh.task.graph, 'C2-manual-purchase-draft');
  assert.equal(askWh.task.state, 'DISAMBIGUATING');
  assert.equal(askWh.candidates.length, 2);
  assert.ok(askWh.candidates.every(c => [1, 2].includes(c.id)));

  // 选择一仓 → 自动带出历史采购价 8.25 → 待确认预览
  const previewOut = await handleMessage(store, client, FULL_ACTOR, '选一仓', {
    taskId: askWh.task.id,
    choiceId: 1,
    parseIntent: async () => null,
  });
  assert.equal(previewOut.task.state, 'AWAITING_CONFIRM');
  assert.equal(previewOut.preview.lines[0].unitPrice, 8.25);
  assert.match(previewOut.preview.lines[0].priceSource.level, /历史采购价/);
  assert.equal(previewOut.preview.totalCents, 41250);
  assert.equal(state.createdPurchases.length, 0);

  // 确认保存 → 创建采购单并回查
  const confirmed = await confirmTask(store, client, previewOut.task.id, FULL_ACTOR, { revision: previewOut.task.revision });
  assert.equal(confirmed.task.state, 'DONE');
  assert.equal(state.createdPurchases.length, 1);
  assert.equal(confirmed.result.orderNo, 'PC20261128001');
  assert.ok(state.createdPurchases[0].requestKey);

  // 重复确认返回原结果，不重复创建
  const replay = await confirmTask(store, client, previewOut.task.id, FULL_ACTOR, { revision: previewOut.task.revision });
  assert.equal(replay.task.state, 'DONE');
  assert.equal(state.createdPurchases.length, 1);
});

test('多步只读推理规划器：调用授权 L1 工具生成符合人设的答复，并拦截编造单号或越权工具', async t => {
  const { server } = makeP1FlowMock();
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => server.close(r)));
  const client = new FlowClient(`http://127.0.0.1:${server.address().port}`, 'tok');

  let turn = 0;
  const mockModel = async ({ tools }) => {
    turn++;
    assert.ok(tools.some(spec => spec.function.name === 'sale__list_orders'));
    assert.ok(!tools.some(spec => spec.function.name === 'sale__create_draft'));
    if (turn === 1) {
      return {
        content: '',
        toolCalls: [
          { id: 'c1', function: { name: 'sale__list_orders', arguments: JSON.stringify({ customerId: 21, focus: 'pending' }) } },
          { id: 'c2', function: { name: 'inventory__query_by_product', arguments: JSON.stringify({ productId: 51, warehouseId: 1 }) } },
        ],
      };
    }
    return {
      content: '结论：远山机电目前有 2 张待处理销售单（SL20261128001、SL20261127002），一仓缓冲铰链110度现存 120 个，库存充足。',
      toolCalls: [],
    };
  };

  const planned = await runAgentPlanner({
    client,
    actor: FULL_ACTOR,
    text: '结合远山机电待处理销售单对比一下缓冲铰链在一仓的库存',
    modelCall: mockModel,
  });
  assert.equal(planned.steps, 2);
  assert.equal(planned.facts.length, 2);
  assert.match(planned.reply, /SL20261128001/);

  // 事实守卫：编造未出现在工具结果里的单号必须被拦截
  const badDoc = verifyFactGroundedReply('查到销售单 SL20269999999 已发货。', planned.facts);
  assert.equal(badDoc.ok, false);
  assert.match(badDoc.reason, /UNGROUNDED_DOC_NO/);

  // 事实守卫：声称已代执行写操作必须被拦截
  const badExec = verifyFactGroundedReply('我已经帮你取消订单 SL20261128001。', planned.facts);
  assert.equal(badExec.ok, false);
});

test('草稿导出 Excel/PDF：生成可解析 XLSX 与有效 PDF 1.4，并严格拦截越权与过期导出', async t => {
  const { server } = makeP1FlowMock();
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const dir = await mkdtemp(join(tmpdir(), 'xiaoman-p1-export-'));
  t.after(async () => {
    await new Promise(r => server.close(r));
    await rm(dir, { recursive: true, force: true });
  });

  const client = new FlowClient(`http://127.0.0.1:${server.address().port}`, 'tok');
  const runtime = createAgentRuntime({ dataDir: dir, messageOptions: { parseIntent: async () => null } });

  const created = await runtime.dispatch({
    method: 'POST',
    pathname: '/chat',
    body: { message: '给大一多供应商采购 50 个缓冲铰链，入一仓，单价 8.5' },
    actor: FULL_ACTOR,
    client,
  });
  assert.equal(created.task.state, 'AWAITING_CONFIRM');

  // 本人导出结构化数据，并验证严格绑定打印模板（自定义标题、列顺序、nameAttrs 与纸张尺寸）
  const exportModel = await runtime.dispatch({
    method: 'GET',
    pathname: `/tasks/${created.task.id}/export-data`,
    actor: FULL_ACTOR,
    client,
  });
  assert.equal(exportModel.orderType, 'purchase');
  assert.equal(exportModel.templateType, 2);
  assert.equal(exportModel.grandTotalCents, 42500);

  const customTemplate = {
    id: 99,
    name: '极序定制采购模板',
    type: 2,
    paperSize: 'A5',
    layout: {
      elements: [
        { id: 't1', type: 'title', fieldKey: 'title', label: '定制采购确认单', x: 10, y: 8, width: 128, height: 10, fontSize: 16, fontWeight: 'bold', textAlign: 'center', border: false },
        { id: 't2', type: 'text', fieldKey: 'supplierName', label: '合作供应商', x: 8, y: 22, width: 65, height: 6, fontSize: 9, fontWeight: 'normal', textAlign: 'left', border: false },
        { id: 't3', type: 'text', fieldKey: 'warehouseName', label: '收货仓库', x: 75, y: 22, width: 65, height: 6, fontSize: 9, fontWeight: 'normal', textAlign: 'right', border: false },
        { id: 't4', type: 'table', fieldKey: 'itemsTable', label: '商品明细', x: 8, y: 34, width: 132, height: 90, fontSize: 9, fontWeight: 'normal', textAlign: 'left', border: true, tableColumns: ['name', 'qty', 'price', 'amount'], showIndex: false, nameAttrs: ['spec'] },
        { id: 't5', type: 'text', fieldKey: 'totalAmount', label: '采购总额', x: 75, y: 130, width: 65, height: 8, fontSize: 11, fontWeight: 'bold', textAlign: 'right', border: false },
      ],
    },
  };
  assert.match(buildExportFilename(exportModel, customTemplate), /极序定制采购模板/);

  const xlsxBuf = await buildDraftXlsxBuffer(exportModel, customTemplate);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(xlsxBuf);
  assert.equal(wb.worksheets.length, 1);
  const sheetText = [];
  wb.worksheets[0].eachRow(row => sheetText.push(row.values.filter(Boolean).join('|')));
  const joined = sheetText.join('\n');
  assert.match(joined, /定制采购确认单/);
  assert.match(joined, /合作供应商：大一多五金厂/);
  assert.match(joined, /缓冲铰链110度 \[直弯\/快装\]/);
  assert.match(joined, /采购总额：¥425\.00/);
  assert.doesNotMatch(joined, /商品编码/); // 自定义模板未勾选 code 列，不出现该列

  const pdfBuf = await buildDraftPdfBuffer(exportModel, customTemplate);
  assert.ok(pdfBuf.subarray(0, 8).toString('latin1').startsWith('%PDF-1.4'));
  assert.ok(pdfBuf.subarray(-16).toString('latin1').includes('%%EOF'));
  // A5 纸张尺寸：148mm × 210mm ≈ 419.53 × 595.28 pt
  assert.ok(pdfBuf.toString('latin1').includes('/MediaBox [0 0 419.53 595.28]'));
  assert.ok(pdfBuf.length > 5000);

  // 跨账号导出被 403 拒绝
  const otherActor = { ...FULL_ACTOR, id: 202, username: 'other_user' };
  await assert.rejects(
    () => runtime.dispatch({ method: 'GET', pathname: `/tasks/${created.task.id}/export-data`, actor: otherActor, client }),
    err => err.status === 403,
  );

  // 撤仓后导出被 403 拒绝
  const scopedOutActor = { ...FULL_ACTOR, warehouseIds: [2] };
  await assert.rejects(
    () => runtime.dispatch({ method: 'GET', pathname: `/tasks/${created.task.id}/export-data`, actor: scopedOutActor, client }),
    err => err.status === 403,
  );

  // 刷新/侧栏重开自由采购草稿：POST /tasks/:id/resume 应正常复核并保持待确认，不得误判失效
  const resumed = await runtime.dispatch({
    method: 'POST',
    pathname: `/tasks/${created.task.id}/resume`,
    body: {},
    actor: FULL_ACTOR,
    client,
  });
  assert.equal(resumed.task.state, 'AWAITING_CONFIRM');
  assert.equal(resumed.task.reviewRequired, undefined);
  assert.match(resumed.reply, /大一多五金厂/);

  // 选中自由采购草稿时直接切换查销售订单，不得被旧草稿卡住
  const switched = await runtime.dispatch({
    method: 'POST',
    pathname: '/chat',
    body: { message: '查最近7天的销售订单', taskId: created.task.id },
    actor: FULL_ACTOR,
    client,
  });
  assert.equal(switched.task.graph, 'S-sale-orders');
  assert.equal(switched.task.state, 'DONE');
});

test('优化 1：业务规则类 discussion 自动检索知识库并接入规划器，页面设计闲聊仍拦截', async () => {
  const store = new TaskStore(null);
  const kbActor = { id: 33, username: 'ops', permissions: ['knowledge.view', 'sale.view'], warehouseIds: [1] };
  let kbCalls = 0;
  let modelCalls = 0;
  const client = {
    get: async (path) => {
      if (path.startsWith('/api/knowledge/search')) {
        kbCalls++;
        return {
          hits: [{
            documentId: 12,
            title: '极序售后与退货规范',
            heading: '部分退货流程',
            docType: 'business_rule',
            categories: [{ name: '通用规范', fullPath: '通用规范' }],
            snippet: '部分退货需在原销售单发起销售退货，经仓管验收入库后再按实退金额冲减应收。',
          }],
          matchedCategories: [],
          relatedProducts: [],
        };
      }
      if (path.startsWith('/api/assistant/context')) return { memoryItems: [], experienceItems: [] };
      throw new Error(`unexpected GET ${path}`);
    },
  };
  const designOut = await handleMessage(store, client, kbActor, '极序的页面设计怎么更清楚', {
    modelCall: async () => { modelCalls++; return { content: '不应被调用', toolCalls: [] }; },
  });
  assert.match(designOut.reply, /不做开放讨论/);
  assert.equal(kbCalls, 0);
  assert.equal(modelCalls, 0);

  const ruleOut = await handleMessage(store, client, kbActor, '极序里怎么查询欠款和部分退货流程？', {
    modelCall: async ({ messages }) => {
      modelCalls++;
      assert.match(messages[0].content, /极序售后与退货规范/);
      return { content: '查询欠款可在客户往来查看；部分退货需按《极序售后与退货规范》在原销售单发起退货并经验收入库后处理。', toolCalls: [] };
    },
  });
  assert.equal(kbCalls, 1);
  assert.equal(modelCalls, 1);
  assert.match(ruleOut.reply, /极序售后与退货规范/);
  assert.equal(ruleOut.result?.citations?.length, 1);
});

test('优化 2：无规则命中的只读查询直达规划器，不再先调一次 parseIntentLLM', async () => {
  const store = new TaskStore(null);
  const actor = { id: 34, username: 'ops', permissions: ['sale.view', 'inventory.view'], warehouseIds: [1] };
  let plannerCalls = 0;
  let intentCalls = 0;
  const client = {
    get: async (path) => {
      if (path.startsWith('/api/assistant/context')) return { memoryItems: [], experienceItems: [] };
      throw new Error(`unexpected GET ${path}`);
    },
  };
  const out = await handleMessage(store, client, actor, '客户这边最近重点货品情况怎么样', {
    parseIntent: async () => { intentCalls++; return { graph: 'none' }; },
    modelCall: async () => {
      plannerCalls++;
      return { content: '目前没有直接命中单据或库存查询参数，你可以告诉我具体客户名或商品名，我帮你拉实时数据。', toolCalls: [] };
    },
  });
  assert.equal(plannerCalls, 1);
  assert.equal(intentCalls, 0);
  assert.match(out.reply, /具体客户名或商品名/);
});

test('页面实测回归：无空格采购句式、追问补齐、部分退货规则问答与北京时间日期格式化', async () => {
  // 1. 无空格句式 + 发到一仓
  const parsed = parseManualPurchaseRequest('找大一多五金厂采购大一多三节阻尼滑轨10个，发到一仓');
  assert.equal(parsed?.supplierKeyword, '大一多五金厂');
  assert.equal(parsed?.warehouseKeyword, '一仓');
  assert.deepEqual(parsed?.lines, [{ productKeyword: '大一多三节阻尼滑轨', qty: 10 }]);

  // 2. 追问补齐商品与数量
  const store = new TaskStore(null);
  const client = {
    get: async (path) => {
      if (path.startsWith('/api/search')) {
        const q = decodeURIComponent(path.split('q=')[1] || '');
        if (q.includes('五金厂')) return [{ id: 1, type: 'supplier', title: '大一多五金厂' }];
        if (q.includes('滑轨')) return [{ id: 2, type: 'product', title: '大一多三节阻尼滑轨', subtitle: 'DYD-450-3S' }];
        return [];
      }
      if (path.startsWith('/api/warehouses')) return { list: [{ id: 1, name: '一仓' }] };
      if (path === '/api/products/2') return { id: 2, code: 'DYD-450-3S', name: '大一多三节阻尼滑轨', unit: '个', costPrice: 18 };
      if (path.startsWith('/api/purchase/supplier-price-history')) return { history: [] };
      if (path.startsWith('/api/knowledge/search')) {
        return {
          hits: [{ documentId: 2, title: '极序售后与部分退货规范', heading: '', docType: 'business_rule', categories: [], snippet: '部分退货必须在原销售单发起销售退货单。' }],
          matchedCategories: [],
          relatedProducts: [],
        };
      }
      if (path.startsWith('/api/assistant/context')) return { memoryItems: [], experienceItems: [] };
      if (path.startsWith('/api/purchase?') || path.startsWith('/api/purchase/?')) {
        return {
          list: [{ id: 1, orderNo: 'PC20261129001', supplierName: '大一多五金厂', warehouseName: '一仓', status: 1, totalAmount: 180, createdAt: '2026-11-28T16:45:00.000Z' }],
          total: 1,
        };
      }
      throw new Error(`unexpected GET ${path}`);
    },
  };
  const step1 = await handleMessage(store, client, FULL_ACTOR, '给大一多五金厂采购，入一仓');
  assert.equal(step1.task.graph, 'C2-manual-purchase-draft');
  assert.equal(step1.task.state, 'DISAMBIGUATING');
  const step2 = await handleMessage(store, client, FULL_ACTOR, '大一多三节阻尼滑轨10个', { taskId: step1.task.id });
  assert.equal(step2.task.id, step1.task.id);
  assert.equal(step2.task.state, 'AWAITING_CONFIRM');
  assert.equal(step2.preview.totalCents, 18000);

  // 3. 极序里部分退货流程怎么走？ -> 命中 discussion -> 查知识库 + 规划器
  const ruleOut = await handleMessage(store, client, { ...FULL_ACTOR, permissions: [...FULL_ACTOR.permissions, 'knowledge.view'] }, '极序里部分退货流程怎么走？', {
    modelCall: async ({ messages }) => {
      assert.match(messages[0].content, /极序售后与部分退货规范/);
      return { content: '按照《极序售后与部分退货规范》，部分退货需在原销售单发起销售退货单，经仓管验收入库后冲减应收。', toolCalls: [] };
    },
  });
  assert.match(ruleOut.reply, /销售退货单/);

  // 4. UTC ISO 时间转北京日期 2026-11-29
  const ordOut = await handleMessage(store, client, FULL_ACTOR, '查一下今天的采购订单');
  assert.match(ordOut.reply, /2026-11-29/);
  assert.doesNotMatch(ordOut.reply, /2026-11-28/);
});
